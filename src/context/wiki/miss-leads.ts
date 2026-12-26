import type { App } from "../../core/app.ts";
import { all, one, run, stmt, withinTx } from "../../core/db.ts";
import { json, newId, now, truncate, zonedParts, zoneMidnight } from "../../core/util.ts";
import { relatedIds } from "../../core/spaces.ts";
import { scopeFor } from "../../core/users.ts";
import type { SearchResult } from "../search/search-log.ts";

const DAY = 86400_000;
export type MissQuery = { id: string; query: string; hash: string; at: string; eligible: boolean; results: { title: string; ref: string }[] };
export type MissTask = { id: string; title: string; outcome: string; corrections: number; supplements: number };
export type MissContext = { userId: string; at: string; queries: MissQuery[]; tasks: MissTask[]; wholeRun: boolean; repeated: number; bad: boolean };
export type MissCandidate = { runId: string; spaceId: string; object: string; context: MissContext };

/** 核查沿用原范围及当前权限；线索空间必须原本可读，相关空间不能补出这个资格。 */
export async function missReadAccess(app: App, userId: string, spaceId: string, scope: string | null) {
  const original = scope === null ? null : json<string[]>(scope, []);
  const readScope = original && !original.includes(spaceId) ? []
    : await scopeFor(app, userId, original === null ? null : [...original, ...await relatedIds(app, spaceId)]);
  return { readScope, readable: readScope === null || readScope.includes(spaceId) };
}

/** 已排线索失去读权限时直接结案，不消耗核查运行和失败重排次数。 */
export async function skipUnreadableMissLeads(app: App, ids: string[]) {
  await run(app.db, `update distill_leads set outcome='skipped',note='原提问人已读不到这个空间',settled_at=?
    where kind='miss' and outcome is null and id in (select value from json_each(?))`, now(), JSON.stringify(ids));
}

/** Exclude identifiers and requests for a particular message/file, using only the query's shape. */
export function knowledgeQuery(query: string): boolean {
  const q = query.trim();
  // 三字符字母数字术语也可核查；裸编号按长十六进制或连续数字识别，不误伤短数字术语。
  const word = !/[\s\p{Script=Han}]/u.test(q);
  return ([...q].length >= 4 || /^(?=.*[a-z])(?=.*\d)[a-z\d]{3}$/i.test(q))
    && !/^[\d\s\p{P}]+$/u.test(q)
    && !(word && ((q.length >= 7 && /^[a-f\d]+$/i.test(q) && /\d/.test(q)) || /\d{5,}/.test(q)))
    && !/^(?:(?:id|uid|订单号|编号)\s*[:：=]?\s*[a-z\d_-]*\d[a-z\d_-]*|(?=.*\d)[a-z\d]+(?:[-_][a-z\d]+)+)$/i.test(q)
    && !/^(?:src|msg|mem|run):\S+$/i.test(q)
    && !/\b[\da-f]{8}-[\da-f-]{27,}\b/i.test(q)
    && !/(?:找|查|搜|定位).{0,8}(?:那条|这条|某条|原始).{0,8}(?:消息|聊天|文件)|^(?:找|查|搜|定位).{0,4}具体(?:消息|聊天|文件)$|(?:消息|文件)(?:编号|id)\s*[:：=]?\s*[a-z\d_-]*\d[a-z\d_-]*|\b(?:message|file)\s+id\b\s*[:：=]?\s*[a-z\d_-]*\d[a-z\d_-]*|\b(?:message|file)\s+name\b\s+\S+/i.test(q)
    && !/^(?:(?:找|查找|搜索|搜|打开|定位)\s*)?[/\\]?(?:[\w\u4e00-\u9fff.:~-]+[/\\])*[\w\u4e00-\u9fff.-]+\.(?:md|txt|pdf|docx?|xlsx?|pptx?|json|csv|log|png|jpg|ts|js|vue)$/i.test(q);
}

export function missDayStart(app: App, at: string) {
  return zoneMidnight(zonedParts(at, app.config.timezone).date, app.config.timezone).toISOString();
}

/** Outcomes are swept after the answer: readers join the current tasks, never the queued snapshot. */
export async function missTasks(app: App, runIds: string[]): Promise<Map<string, MissTask[]>> {
  const tasks = new Map<string, MissTask[]>(runIds.map(id => [id, []]));
  const rows = await all<MissTask & { runId: string }>(app.db, `select distinct o.run_id runId,t.id,t.title,t.outcome,t.corrections,t.supplements
    from reply_outcomes o join reply_tasks t on t.id=o.task_id where o.run_id in (select value from json_each(?))
    order by o.run_id,t.id`, JSON.stringify(runIds));
  for (const { runId, ...task } of rows) tasks.get(runId)!.push(task);
  return tasks;
}

/** Indexed three/seven/thirty-day windows; no run bodies/events. The SQL limits candidates before hydration. */
export async function missCandidates(app: App, opts: { at?: string; limit?: number; spaceId?: string } = {}): Promise<MissCandidate[]> {
  const at = opts.at ?? now();
  const used = (await one<{ n: number }>(app.db, "select count(*) n from distill_leads where kind='miss' and created_at>=?", missDayStart(app, at)))!.n;
  const limit = Math.max(0, Math.min(opts.limit ?? 60, 60 - used));
  if (!limit) return [];
  const recent = new Date(Date.parse(at) - 3 * DAY).toISOString();
  const asking = (await all<{ id: string; query: string }>(app.db, `select id, query from search_log indexed by search_log_at
    where at>=? and at<? and purpose='answer' and opened='[]' and opened_other=0`, recent, at)).filter(s => knowledgeQuery(s.query)).map(s => s.id);
  if (!asking.length) return [];
  const rows = await stmt(app.db, `with
    recent as materialized (select s.*, r.space_id from search_log s indexed by search_log_at join runs r on r.id=s.run_id
      join spaces p on p.id=r.space_id where s.at>=:recent and s.at<:at and s.purpose='answer'
      and r.status not in ('queued','running') and p.kind<>'worktree' and (:space is null or r.space_id=:space)
      and (r.scope is null or r.space_id in (select value from json_each(r.scope)))),
    repeats as materialized (select s.query_hash, s.user_id, r.space_id, count(*) n from search_log s indexed by search_log_at
      join runs r on r.id=s.run_id where s.at>=:week and s.at<:at and s.purpose='answer'
      group by s.query_hash,s.user_id,r.space_id having count(*)>=2 and max(s.opened<>'[]' or s.opened_other>0)=0),
    cooled as materialized (select distinct json_extract(q.value,'$.hash') hash, l.space_id,
      json_extract(l.miss,'$.userId') user_id from distill_leads l, json_each(l.miss,'$.queries') q
      where l.kind='miss' and l.outcome in ('covered','nothing') and l.settled_at>=:month
      and json_extract(q.value,'$.eligible')=1),
    eligible as materialized (select s.*, coalesce(p.n,0) repeated,
      exists(select 1 from reply_outcomes o join reply_tasks t on t.id=o.task_id where o.run_id=s.run_id
        and (t.outcome='unfinished' or t.corrections>0 or t.supplements>0)) bad,
      not exists(select 1 from search_log x where x.run_id=s.run_id and (x.opened<>'[]' or x.opened_other>0)) whole
      from recent s left join repeats p on p.query_hash=s.query_hash and p.user_id=s.user_id and p.space_id=s.space_id
      where s.id in (select value from json_each(:asking))
      and not exists(select 1 from cooled c where c.hash=s.query_hash and c.space_id=s.space_id and c.user_id=s.user_id)
      and not exists(select 1 from distill_leads l where l.kind='miss' and l.ref_id=s.run_id))
    select run_id runId, space_id spaceId, user_id userId, min(at) at, max(bad) bad, max(whole) wholeRun, max(repeated) repeated,
      json_group_array(id) eligibleIds from eligible where bad or whole or repeated>=2
    group by run_id, space_id, user_id order by bad desc, repeated desc, at desc, run_id limit :limit`).all({
      recent, asking: JSON.stringify(asking), week: new Date(Date.parse(at) - 7 * DAY).toISOString(),
      month: new Date(Date.parse(at) - 30 * DAY).toISOString(), at, space: opts.spaceId ?? null, limit,
    }) as { runId: string; spaceId: string; userId: string; at: string; bad: number; wholeRun: number; repeated: number; eligibleIds: string }[];
  if (!rows.length) return [];
  const ids = JSON.stringify(rows.map(r => r.runId));
  // At most eight queries per run, with the qualifying queries first so a long run retains its signal.
  const logs = await all<{ id: string; run_id: string; query: string; query_hash: string; at: string; results: string }>(app.db,
    `with ranked as (select s.*, row_number() over(partition by run_id order by
      (id in (select value from json_each(?))) desc, at, id) n
      from search_log s where run_id in (select value from json_each(?)))
     select id,run_id,query,query_hash,at,results from ranked where n<=8 order by run_id,n`, JSON.stringify(rows.flatMap(r => json<string[]>(r.eligibleIds, []))), ids);
  const tasks = await missTasks(app, rows.map(r => r.runId));
  const refs = JSON.stringify([...new Set(logs.flatMap(l => json<SearchResult[]>(l.results, []).slice(0, 3).map(r => r.ref)))]);
  const titles = new Map((await all<{ ref: string; title: string }>(app.db, `with wanted as materialized (select value ref from json_each(?))
    select w.ref,p.title from wanted w join pages p on p.id=substr(w.ref,6) where w.ref like 'page:%'
    union all select w.ref, m.subject from wanted w join memories m on m.id=substr(w.ref,5) where w.ref like 'mem:%'
    union all select w.ref, s.title from wanted w join sources s on s.id=substr(w.ref,5) where w.ref like 'src:%'`, refs)).map(r => [r.ref, r.title]));
  return rows.map(r => {
    const eligible = new Set(json<string[]>(r.eligibleIds, []));
    const queries = logs.filter(l => l.run_id === r.runId).map(l => ({ id: l.id, query: l.query, hash: l.query_hash, at: l.at, eligible: eligible.has(l.id),
      results: json<SearchResult[]>(l.results, []).slice(0, 3).map(h => ({ ref: h.ref, title: titles.get(h.ref) || h.ref })) }));
    return { runId: r.runId, spaceId: r.spaceId, object: truncate(queries.filter(q => q.eligible).map(q => q.query).join(" / "), 120),
      context: { userId: r.userId, at: r.at, queries, tasks: tasks.get(r.runId)!,
        wholeRun: !!r.wholeRun, repeated: r.repeated, bad: !!r.bad } };
  });
}

export async function insertMissLead(app: App, c: MissCandidate, at: string) {
  const id = newId("dl");
  await run(app.db, `insert into distill_leads(id,kind,ref_id,space_id,object,created_at,miss)
    values(?,'miss',?,?,?,?,?)`, id, c.runId, c.spaceId, c.object, at, JSON.stringify(c.context));
  return id;
}

export async function queueMissLeads(app: App, opts: { at?: string; limit?: number; spaceId?: string } = {}) {
  return withinTx(app.db, async () => {
    const candidates = await missCandidates(app, opts);
    for (const c of candidates) await insertMissLead(app, c, opts.at ?? now());
    return candidates;
  });
}

/** One row per query hash and space; keep the latest note, count distinct leads, return at most 200 gaps. */
export async function knowledgeGaps(app: App, opts: { from: string; to: string; spaceId?: string }) {
  const gaps = await stmt(app.db, `with hits as materialized (
    select l.id leadId,l.ref_id runId,l.space_id spaceId,l.note,l.settled_at at,l.miss,
      json_extract(q.value,'$.query') query,json_extract(q.value,'$.hash') queryHash
    from distill_leads l, json_each(l.miss,'$.queries') q where l.kind='miss' and l.outcome='nothing'
      and l.settled_at>=:from and l.settled_at<:to and (:space is null or l.space_id=:space)
      and json_extract(q.value,'$.eligible')=1),
    counts as (select spaceId,queryHash,count(distinct leadId) occurrences from hits group by spaceId,queryHash),
    latest as (select *,row_number() over(partition by spaceId,queryHash order by at desc,leadId desc) n from hits)
    select h.leadId,h.runId,h.spaceId,h.query,h.queryHash,h.note,h.at latestAt,c.occurrences
      from latest h join counts c using(spaceId,queryHash) where h.n=1 order by occurrences desc,latestAt desc,queryHash limit 200`)
    .all({ from: opts.from, to: opts.to, space: opts.spaceId ?? null }) as { leadId: string; runId: string; spaceId: string; query: string; queryHash: string; note: string; latestAt: string; occurrences: number }[];
  const tasks = await missTasks(app, gaps.map(g => g.runId));
  return { from: opts.from, to: opts.to, gaps: gaps.map(g => ({ ...g, tasks: tasks.get(g.runId)! })) };
}
