import { all, iterate } from "../../core/db.ts";
import { personalSpaceId } from "../../core/users.ts";
import { now, truncate } from "../../core/util.ts";
import { teamLineResults } from "../../context/items/members/team-line-results.ts";
import { awaitingReview } from "../../context/memory/quality.ts";
import type { BatchResult, SkipReason } from "../../context/shared/batch-results.ts";
import { INGEST_SKIPPED } from "../../context/sources/intake/ingest-result.ts";
import { effectiveLevel, notesAwaitingReview } from "../../context/sources/intake/attention.ts";
import { readingPace } from "../../context/sources/intake/reading.ts";
import type { ReadingStoreChange } from "../../context/sources/intake/reading-store.ts";
import { getSource } from "../../context/sources/store.ts";
import { runFiltered } from "./filters.ts";
import { parseLineRef } from "../../context/sources/findings.ts";
import type { ReadingTier } from "../../context/sources/intake/reading-tier.ts";
import type { IngestInput } from "../../context/sources/jobs/ingest-schedule.ts";
import { KIND_LABEL } from "../../kernel/agent/run/run-scope.ts";
import type { MemberAccountUse } from "../../kernel/agent/accounts/accounts.ts";
import { runNotices } from "../../kernel/asks/notify-outcome.ts";
import type { SourcePassage } from "../../kernel/agent/runs/events.ts";
import { capabilityAccess } from "../../kernel/identity/capabilities.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { readableSourceIds, type SourceSummary } from "../../kernel/identity/visibility.ts";
import { classify } from "../../kernel/modules/context-classes.ts";
import { runTaskLabel } from "../../kernel/modules/model-tasks.ts";
import { proposalFromRow, type ProposalRow } from "../../kernel/proposals/repository.ts";
import { proposalVisible } from "../../kernel/proposals/service.ts";
import { replyCounts, singleReply, type Verdict, type VerdictEntry } from "../../kernel/runs/handling.ts";
import { ladderToday, sharedLadder } from "../../kernel/runs/ladder.ts";
import { aiOf, matchesFilters, metric, normalizeFilters, originOf, previousPeriod, ratio, refRun, refs, runsById, type Ctx } from "./counting.ts";
import { section } from "./meta.ts";
import type { RunRow } from "./slots.ts";
import { tokenUsage } from "./tokens.ts";
import type { RecordRef, Section } from "./types.ts";

const OUTPUT = {
  memories: "新记忆", findings: "整理结果", items: "事项更新", itemChanges: "事项变化", pages: "页面写入",
  nominations: "提名", notifications: "通知", watchNotices: "关注和等待事项的提醒", asks: "提问",
};
type RunTier = Exclude<ReadingTier, "store">;
const TIER_NAMES: Record<RunTier, string> = { follow: "跟", normal: "常规", digest: "汇总" };
type Output = keyof typeof OUTPUT;
const ingestRow = () => runTaskLabel("ingest") ?? KIND_LABEL.ingest;
const waited = (ms: number) => ms < 3600_000 ? `${Math.floor(ms / 60_000)} 分钟` : `${Math.floor(ms / 3600_000)} 小时`;
type Read = SourcePassage & { run: RunRow; at: string };

async function visibleRuns(c: Ctx, rows: RunRow[]) {
  if (!rows.length || c.canReadAllRuns) return rows;
  const access = await capabilityAccess(c.app, c.viewer);
  return rows.filter(r => !r.space_id || access.source("runs.view", r.space_id, r.user_id === c.viewer));
}

const backgrounds = new WeakMap<Ctx, RunRow[]>();
async function backgroundRuns(c: Ctx) {
  const cached = backgrounds.get(c);
  if (cached) return cached;
  const rows = await visibleRuns(c, c.runs.filter(r => (r.started_at !== null || r.status === "done") && originOf(r) === "background"));
  backgrounds.set(c, rows);
  return rows;
}

async function visibleMaterials(c: Ctx, ids: string[]) {
  const materials = new Map<string, SourceSummary>();
  const access = await capabilityAccess(c.app, c.viewer);
  await readableSourceIds(c.app, c.viewer, ids, c.f.space, materials);
  for (const s of materials.values()) {
    if (!access.source("sources.view", s.space_id) || classify("sources", s).some(k => k !== "chats")) materials.delete(s.id);
  }
  return materials;
}

// 只入库没有运行。比较时一次读两段，按本期起点分开，概览和明细也共用这份清单。
const storedByContext = new WeakMap<Ctx, { current: RecordRef[]; previous: RecordRef[] }>();
async function storedSources(c: Ctx): Promise<RecordRef[]> {
  if (runFiltered(c.f)) return [];
  const cached = storedByContext.get(c.current ?? c);
  if (cached) return c.current ? cached.previous : cached.current;
  const start = c.f.compare ? normalizeFilters(c.app, previousPeriod(c.f)).start : c.f.start;
  const stored = new Map<string, string>();
  type Stored = Parameters<typeof effectiveLevel>[0] & { id: string; updated_at: string; reading_tier: string | null };
  for await (const r of iterate<Stored>(c.app.db,
    `select s.id,s.updated_at,s.reading_tier,s.attention,s.attention_by,s.node_level,s.node_level_by
     from sources s join kv k on k.key='ingest_to:' || s.id
     where s.updated_at>=? and s.updated_at<? and s.deleted_at is null
     and (s.reading_tier='store' or s.attention in ('reference','ignore') or s.node_level in ('reference','ignore'))`, start, c.f.end)) {
    if (r.reading_tier === "store" || ["reference", "ignore"].includes(effectiveLevel(r).level)) stored.set(r.id, r.updated_at);
  }
  const current: RecordRef[] = [], previous: RecordRef[] = [];
  if (stored.size) for (const { id, title } of (await visibleMaterials(c, [...stored.keys()])).values()) {
    const at = stored.get(id)!;
    (at < c.f.start ? previous : current).push({ id, at, label: title, link: `#/sources/${encodeURIComponent(id)}` });
  }
  storedByContext.set(c, { current, previous });
  return current;
}

// 当前档位跟材料详情一致。待决定的会话要同时看得见材料和提议。
type Pace = { demoted: RecordRef[]; temporary: RecordRef[]; fixed: RecordRef[]; adopted: number; pending: RecordRef[] };
const paceByContext = new WeakMap<Ctx, Pace>();
async function currentPace(c: Ctx) {
  if (c.current || runFiltered(c.f)) return;
  const cached = paceByContext.get(c);
  if (cached) return cached;
  const pace: Pace = { demoted: [], temporary: [], fixed: [], adopted: 0, pending: [] };
  const threshold = c.app.config.ingest.tiers.demoteAfterEmpty;
  const candidates = await all<{ id: string; updated_at: string; pinned: string | null }>(c.app.db,
    `select id,updated_at,case when reading_tier='store' then reading_tier_by end as pinned from sources
     where (kind='chat' and ((? > 0 and reading_empty - reading_digest_empty >= ?) or reading_tier='store'))
     or id in (select source_id from source_reading_pace where expires_at > ? and cancelled_at is null)`, threshold, threshold, now());
  const pending = new Map<string, { at: string; link: string }>();
  for await (const row of iterate<ProposalRow>(c.app.db, "select * from proposals where kind='reading-store' and state='pending'")) {
    const p = proposalFromRow(row);
    if (!await proposalVisible(c.app, c.viewer, p)) continue;
    const link = `#/evolution?proposal=${encodeURIComponent(`${p.ref.kind}:${p.ref.id}`)}`;
    for (const chat of (p.change as ReadingStoreChange).chats) pending.set(chat.sourceId, { at: p.createdAt, link });
  }
  const visible = await visibleMaterials(c, [...candidates.map(s => s.id), ...pending.keys()]);
  for (const [id, proposal] of pending) {
    const chat = visible.get(id);
    if (chat?.kind === "chat") pace.pending.push({ id, label: chat.title, ...proposal });
  }
  for (const { id, updated_at, pinned } of candidates) {
    const chat = visible.get(id);
    if (!chat) continue;
    const record = { id, at: updated_at, label: chat.title, link: `#/sources/${encodeURIComponent(id)}` };
    if (chat.kind === "chat" && pinned) {
      if (pinned === "proposal") pace.adopted++;
      pace.fixed.push({ ...record, value: pinned === "proposal" ? "提议采纳" : "手动固定" });
      continue;
    }
    const source = await getSource(c.app, id);
    const choice = await readingPace(c.app, source, c.viewer);
    if (choice.fixed || choice.tier === "store") continue;
    if (choice.demoted.active) pace.demoted.push(record);
    if (choice.temporary) pace.temporary.push(record);
  }
  paceByContext.set(c, pace);
  return pace;
}

/** 决策模型用不了、先不读的批次：值是最早那份等了多久。 */
async function heldBatches(c: Ctx) {
  const since = new Map<string, number>();
  for await (const r of iterate<{ id: string; input: string }>(c.app.db, "select id, input from runs where kind = 'ingest' and status = 'queued'")) {
    const waits = Object.values((JSON.parse(r.input) as IngestInput).appendWindow?.held ?? {}).map(h => h.since);
    if (waits.length) since.set(r.id, Math.min(...waits));
  }
  const rows = await visibleRuns(c, [...(await runsById(c, [...since.keys()])).values()].filter(r => matchesFilters(c.f, r)));
  return rows.sort((a, b) => since.get(a.id)! - since.get(b.id)!).map(r => ({ ...refRun(r), value: `等了 ${waited(Date.now() - since.get(r.id)!)}` }));
}

// 巡检运行属于宿主。按空间筛选时，问进度这行看的是线所在的空间。
const lineResults = new WeakMap<Ctx, Awaited<ReturnType<typeof teamLineResults>>>();
async function lineAsks(c: Ctx) {
  if (!c.owner || c.app.config.work.teamLines.ask === "off") return;
  if (!lineResults.has(c)) {
    const filter = { ...c.f, space: undefined };
    const ids = new Set(c.base.filter(r => r.kind === "heartbeat" && matchesFilters(filter, r)).map(r => r.id));
    const lines = c.f.space && new Set((await all<{ id: string }>(c.app.db,
      "select id from items where space_id = ? and kind = 'line'", c.f.space)).map(i => i.id));
    lineResults.set(c, await teamLineResults(c.app, Date.parse(c.f.start), Date.parse(c.f.end),
      (line, _item, run) => ids.has(run) && (!lines || lines.has(line))));
  }
  const result = lineResults.get(c)!;
  if (result.asked.length || result.noChat.length) return result;
}

// 日期按台账写入时间算。成员和带筛选的查询只计入能对上可见运行的记录。
const verdictsByContext = new WeakMap<Ctx, Section["verdicts7d"]>();
async function verdicts7d(c: Ctx) {
  if (verdictsByContext.has(c)) return verdictsByContext.get(c);
  const limited = !c.canReadAllRuns || !c.owner || !!c.f.space || runFiltered(c.f);
  const at = Date.now(), start = new Date(at - 7 * 86400_000).toISOString(), end = new Date(at).toISOString();
  const rows = await all<{ actor: VerdictEntry; verdict: Verdict | null; visible_run: string | null; n: number }>(c.app.db,
    `select actor, verdict, case when ? = 1 then run_id end as visible_run, count(*) n from handled_messages
     where actor in ('rule','watch','situation','mention') and channel like 'handled:%' and at >= ? and at <= ?
     group by actor, verdict, visible_run`, Number(limited), start, end);
  let ids: Set<string> | undefined;
  if (limited) {
    const missing = [...new Set(rows.flatMap(r => r.visible_run && !c.ids.has(r.visible_run) ? [r.visible_run] : []))];
    const extra = [...(await runsById(c, missing)).values()].filter(r => matchesFilters(c.f, r));
    ids = new Set((await visibleRuns(c, c.runs.concat(extra))).map(r => r.id));
  }
  const empty = { quiet: 0, notify: 0, answered: 0, owner: 0, escalate: 0, unclassified: 0 };
  let counts: Section["verdicts7d"];
  for (const r of rows) {
    if (ids && (!r.visible_run || !ids.has(r.visible_run))) continue;
    counts ??= { rule: { ...empty }, watch: { ...empty }, situation: { ...empty }, mention: { ...empty } };
    counts[r.actor][r.verdict ?? "unclassified"] += r.n;
  }
  verdictsByContext.set(c, counts);
  return counts;
}

// 认领和每日总数跨空间，只有本人查看全部运行、没有限定空间或运行时才列出。
function showTotals(c: Ctx) {
  return c.owner && c.canReadAllRuns && !c.f.space && !runFiltered(c.f);
}

export async function hasYield(c: Ctx) {
  if (showTotals(c) && (singleReply(c.app) || await sharedLadder(c.app, c.viewer))) return true;
  if ((await backgroundRuns(c)).length || (await heldBatches(c)).length || (await storedSources(c)).length || await lineAsks(c)) return true;
  const pace = await currentPace(c);
  return !!(pace?.demoted.length || pace?.temporary.length || pace?.fixed.length || pace?.pending.length || await verdicts7d(c));
}

// 一个版本一批。聊天按行号排序，重叠的区间并在一起；只相邻的两次读取各算各的。
function repeatedReads(materials: Map<string, SourceSummary>, reads: Map<string, Read[]>, names: Map<string, string>) {
  const records: RecordRef[] = [];
  for (const [source, passages] of reads) {
    const s = materials.get(source);
    if (!s) continue;
    const chat = s.kind === "chat" || s.kind === "conversation";
    const batches: { from: number; to: number; version?: string; at: string; runs: Set<RunRow> }[] = [];
    if (chat) passages.sort((a, b) => a.from - b.from);
    else passages.sort((a, b) => (a.version ?? "").localeCompare(b.version ?? ""));
    for (const p of passages) {
      if (p.from > p.to || (!chat && !p.version)) continue;
      let batch = batches.at(-1);
      if (!batch || (chat ? p.from > batch.to : p.version !== batch.version)) {
        batch = { from: p.from, to: p.to, version: p.version, at: p.at, runs: new Set() };
        batches.push(batch);
      }
      batch.to = Math.max(batch.to, p.to);
      if (p.at > batch.at) batch.at = p.at;
      batch.runs.add(p.run);
    }
    for (const b of batches) {
      const counts = new Map<string, number>();
      for (const r of b.runs) counts.set(r.kind, (counts.get(r.kind) ?? 0) + 1);
      if (counts.size < 2) continue;
      const batch = chat ? `L${b.from}–L${b.to}` : b.version!;
      records.push({ id: `${source}:${batch}`, at: b.at, label: `${s.title} · ${batch}`, link: `#/sources/${encodeURIComponent(source)}`,
        value: [...counts].map(([kind, n]) => `${names.get(kind)} ${n} 次`).join("、") });
    }
  }
  return records;
}

/** 只读汇总所需的列。分开取各类产物，同一轮里的多条记忆、提问和通知不会相乘。 */
async function results(c: Ctx, runs: Map<string, RunRow>) {
  const db = c.app.db;
  const access = await capabilityAccess(c.app, c.viewer);
  const inSpace = (id: string) => !c.f.space || c.f.space === id;
  const writes = new Set<string>();
  const counts = new Map<string, Partial<Record<Output, number>>>();
  const add = (id: string, key: Output, amount = 1) => {
    const sum = counts.get(id) ?? {};
    sum[key] = (sum[key] ?? 0) + amount;
    counts.set(id, sum);
  };
  const reads = new Map<string, Read[]>();
  const findings: { run: string; sources: string[] }[] = [];
  const sources = new Set<string>();
  const range = [c.f.start, c.f.end];
  // 轻判跳过的批次也有档位。只有发过提示词的运行才算起了精读，每次运行里的重试只算一次。
  const tiers = new Map<RunTier, { source: string; run: RunRow; prompted: boolean }[]>();
  const follows: (RecordRef & { value: number })[] = [];
  // 通用查询的覆盖索引里没有付费人。这里一起取，只有精读和巡检需要读正文和查提示词。
  const owner = (await hostAccount(c.app)).userId;
  const accounts = new Map<string, MemberAccountUse>();
  const materialAgent: RecordRef[] = [], materialIngest: RecordRef[] = [];
  const watchItems = new Map<string, Set<string>>();
  for await (const r of iterate<{ id: string; payer_id: string | null; input: string | null; output: string | null; prompted: number | null }>(db,
    `select r.id, r.payer_id, case when r.kind in ('ingest','heartbeat') then r.input end input, case when r.kind in ('ingest','heartbeat') then r.output end output,
       case when r.kind in ('ingest','heartbeat') then exists(select 1 from run_events e where e.run_id = r.id and e.type = 'prompt') end prompted
     from runs r where r.created_at >= ? and r.created_at < ?`, ...range)) {
    const run = runs.get(r.id);
    if (!run) continue;
    if (aiOf(run).shared) accounts.set(r.id, "shared");
    else if (r.payer_id === owner) accounts.set(r.id, "owner");
    else if (r.payer_id && (r.payer_id === run.user_id || run.user_id === owner && run.space_id === personalSpaceId(r.payer_id))) accounts.set(r.id, "own");
    if (r.input === null) continue;
    const { followRuns, materialIngest: handed } = JSON.parse(r.output!) as { followRuns?: number; materialIngest?: boolean };
    if (run.kind === "heartbeat") {
      // 巡检只有新材料和补看才会起 Agent。混合批次两边各算一次。
      if (r.prompted) materialAgent.push(refRun(run));
      if (handed) materialIngest.push(refRun(run));
      continue;
    }
    if (run.status === "done" && followRuns) follows.push({ ...refRun(run), value: followRuns });
    const { readingTiers, watchItems: items } = JSON.parse(r.input) as {
      readingTiers?: Record<string, { tier: RunTier }>; watchItems?: { itemId: string }[];
    };
    if (r.prompted && items?.length) watchItems.set(run.id, new Set(items.map(i => i.itemId)));
    for (const [source, { tier }] of Object.entries(readingTiers ?? {})) {
      sources.add(source);
      if (!tiers.has(tier)) tiers.set(tier, []);
      tiers.get(tier)!.push({ source, run, prompted: !!r.prompted });
    }
  }
  // SQLite 要求这里的 type 条件和迁移 0332 的 run_yield_events 完全一致，包括四种事件的顺序。
  for await (const e of iterate<{ run_id: string; data: string | null; at: string }>(db,
    `select run_id, at, case when type in ('source-read','source-batch') then data end data
     from run_events where run_id in (select id from runs where created_at >= ? and created_at < ?)
       and type in ('tool-write','summary-written','source-read','source-batch')`, ...range)) {
    const run = runs.get(e.run_id);
    if (!run) continue;
    if (!e.data) { writes.add(run.id); continue; }
    const data = JSON.parse(e.data);
    const passages: SourcePassage[] = data.reads ?? [data];
    for (const p of passages) {
      const list = reads.get(p.source) ?? [];
      list.push({ ...p, run, at: e.at });
      reads.set(p.source, list);
      sources.add(p.source);
    }
  }
  for await (const f of iterate<{ run_id: string; source_id: string; refs: string }>(db,
    `select f.run_id, f.source_id, f.refs from runs r cross join source_findings f
     where r.created_at >= ? and r.created_at < ? and f.run_id = r.id`, ...range)) {
    if (!runs.has(f.run_id)) continue;
    const refs = JSON.parse(f.refs) as string[];
    const ids = [f.source_id, ...refs.map(ref => parseLineRef(ref)!.sourceId)];
    findings.push({ run: f.run_id, sources: ids });
    for (const id of ids) sources.add(id);
  }
  const materials = await visibleMaterials(c, [...sources]);
  for (const f of findings) if (f.sources.every(id => materials.has(id))) add(f.run, "findings");

  for await (const m of iterate<{ run_id: string; space_id: string; user_id: string | null; supersedes: string | null }>(db,
    `select m.run_id, m.space_id, m.user_id, m.supersedes from runs r cross join memories m
     where r.created_at >= ? and r.created_at < ? and m.run_id = r.id`, ...range)) {
    if (!runs.has(m.run_id) || !inSpace(m.space_id) || !access.source("memories.view", m.space_id) || (!c.owner && m.user_id && m.user_id !== c.viewer)) continue;
    if (m.supersedes) writes.add(m.run_id);
    else add(m.run_id, "memories");
  }
  // 事项更新按每轮涉及的事项去重，精读中跟进写下的变化另按台账条数统计。
  for await (const i of iterate<{ run_id: string; space_id: string; user_id: string; kind: string; changes: number }>(db,
    `with period as (select id from runs where created_at >= ? and created_at < ?), changed as (
       select run_id, item_id, 0 as followed from item_events where run_id in (select id from period)
       union all select x.run_id, x.item_id, case when x.origin = 'follow' then 1 else 0 end from period r cross join item_changes x where x.run_id = r.id
       union all select p.run_id, p.item_id, 0 from period r cross join item_update_proposals p where p.run_id = r.id and p.status = 'apply')
     select c.run_id, i.space_id, i.user_id, i.kind, sum(c.followed) as changes from changed c join items i on i.id = c.item_id
     group by c.run_id, c.item_id, i.space_id, i.user_id, i.kind`, ...range)) {
    if (!runs.has(i.run_id) || !inSpace(i.space_id) || (!c.owner && i.user_id !== c.viewer) || !access.source("items.view", i.space_id, i.user_id === c.viewer)) continue;
    if (classify("items", i).length) writes.add(i.run_id);
    else {
      add(i.run_id, "items");
      if (i.changes && runs.get(i.run_id)!.kind === "ingest") add(i.run_id, "itemChanges", i.changes);
    }
  }
  for await (const p of iterate<{ run_id: string; space_id: string; slug: string; kind: string | null }>(db,
    `select w.run_id, w.space_id, w.slug, p.kind from page_writes w left join pages p on p.id = w.space_id || '/' || w.slug
     where w.at >= ? and w.run_id is not null`, c.f.start)) {
    if (!runs.has(p.run_id) || !inSpace(p.space_id) || !access.source("wiki.view", p.space_id)) continue;
    if (classify("pages", p).length) writes.add(p.run_id);
    else add(p.run_id, "pages");
  }
  for await (const n of iterate<{ run_id: string; space_id: string }>(db,
    `select n.run_id, n.space_id from runs r cross join distill_nominations n
     where r.created_at >= ? and r.created_at < ? and n.run_id = r.id`, ...range)) {
    if (runs.has(n.run_id) && inSpace(n.space_id) && access.source("wiki.view", n.space_id)) add(n.run_id, "nominations");
  }
  for await (const a of iterate<{ run_id: string; user_id: string; kind: string }>(db,
    `select run_id, user_id, kind from asks where run_id in (select id from runs where created_at >= ? and created_at < ?)`, ...range)) {
    if (!runs.has(a.run_id) || (!c.owner && a.user_id !== c.viewer)) continue;
    if (a.kind === "question") add(a.run_id, "asks");
    else writes.add(a.run_id);
  }
  for (const n of await runNotices(c.app, { by: "run", start: c.f.start, end: c.f.end })) {
    if (!runs.has(n.run_id) || (!c.owner && n.user_id !== c.viewer)) continue;
    add(n.run_id, "notifications");
    if (n.entity_id && watchItems.get(n.run_id)?.has(n.entity_id)) add(n.run_id, "watchNotices");
  }
  return { counts, writes, reads, materials, tiers, follows, accounts, materialAgent, materialIngest, watchItems };
}

// 复核、存量整理和新材料精读按条记结果（context/shared/batch-results.ts），一条只算最近一次。等着的是现在的数，不随日期变。
const BATCHES = { "note-review": "材料标注复核", "memory-review": "记忆复核", digest: "整理存量材料", ingest: "新材料精读" };
const REVIEWED = { fine: "没问题", changed: "改了", withdrawn: "撤了", unsure: "拿不准" }, DIGESTED = { wrote: "记下了", nothing: "没什么可记" };
const SKIPPED: Partial<Record<SkipReason, string>> = { same: "内容和上次看过时一样", gone: "已经被取代或删掉", owner: "本人写的或改过的" };
// 并进下一批、先判断归属的还会读，不算筛掉。
const { judged, copy, moved } = INGEST_SKIPPED, NOT_READ: typeof SKIPPED = { judged, copy, moved };
async function itemResults(c: Ctx, s: Section) {
  const kinds = new Map((await visibleRuns(c, c.runs.filter(r => r.kind in BATCHES))).map(r => [r.id, r.kind as keyof typeof BATCHES]));
  const rows = kinds.size ? (await all<{ target: string; result: BatchResult | ""; skipped: SkipReason | ""; run_id: string; at: string }>(c.app.db,
    `select b.target, b.result, b.skipped, b.run_id, b.at from runs r cross join batch_results b
     where r.created_at >= ? and r.created_at < ? and b.run_id = r.id order by b.at desc, b.target`, c.f.start, c.f.end)).filter(b => kinds.has(b.run_id)) : [];
  const access = await capabilityAccess(c.app, c.viewer);
  const waiting: Partial<Record<keyof typeof BATCHES, RecordRef[]>> = runFiltered(c.f) ? {} : await (async () => {
    const notes = await notesAwaitingReview(c.app);
    const queued = (await all<{ at: string; input: string }>(c.app.db, "select created_at at, input from runs where kind = 'ingest' and status = 'queued'"))
      .flatMap(r => ((JSON.parse(r.input) as Partial<IngestInput>).sourceIds ?? []).map(id => ({ id, source_id: id, created_at: r.at })));
    const materials = await visibleMaterials(c, [...notes, ...queued].map(n => n.source_id));
    const listed = (rows: { id: string; source_id: string; created_at: string }[]) => rows.flatMap(n => {
      const m = materials.get(n.source_id);
      return m ? [{ id: n.id, at: n.created_at, label: m.title, link: `#/sources/${encodeURIComponent(m.id)}` }] : [];
    });
    return {
      "note-review": listed(notes),
      ingest: listed(queued),
      "memory-review": (await awaitingReview(c.app)).filter(m => (!c.f.space || m.space_id === c.f.space) && access.source("memories.view", m.space_id) && (c.owner || !m.user_id || m.user_id === c.viewer))
        .map(m => ({ id: m.id, at: m.created_at, label: truncate(m.content, 60), link: "#/memory" })),
    };
  })();
  for (const [kind, row] of Object.entries(BATCHES) as [keyof typeof BATCHES, string][]) {
    const mine = rows.filter(b => kinds.get(b.run_id) === kind), left = waiting[kind];
    if (!mine.length && !left?.length) continue;
    const reasons = kind === "ingest" ? NOT_READ : SKIPPED;
    const cell = (key: string, col: string, of: typeof mine, note?: string) =>
      s.metrics.push(metric(c, `yield:items:${kind}:${key}`, `${row} · ${col}`, of.length, of.map(b => ({ id: b.target, at: b.at, label: `${row} ${b.target}`, link: `#/runs/${b.run_id}`, ...(b.skipped ? { value: reasons[b.skipped] } : {}) })),
        "条", note, { table: "复核和整理的每一条", row, col }));
    if (left) s.metrics.push(metric(c, `yield:items:${kind}:waiting`, `${row} · 等着`, left.length, left, "条", undefined, { table: "复核和整理的每一条", row, col: "等着" }));
    const looked = mine.filter(b => !b.skipped), names: Record<string, string> = kind === "digest" || kind === "ingest" ? DIGESTED : REVIEWED;
    cell("looked", "看了", looked.filter(b => b.result in names));
    for (const [result, col] of Object.entries(names)) cell(result, col, looked.filter(b => b.result === result));
    cell("missed", "这次没轮到", looked.filter(b => b.result === "missed"));
    cell("gave-up", "没看成", looked.filter(b => b.result === "gave-up"));
    if (kind === "digest") continue;
    const skipped = mine.filter(b => b.skipped && reasons[b.skipped]);
    cell("skipped", "筛掉", skipped, skipped.length ? `${row}里${Object.entries(reasons).map(([why, words]) => `${words} ${skipped.filter(b => b.skipped === why).length} 条`).join("，")}。` : undefined);
  }
}

export async function yieldSection(c: Ctx): Promise<Section> {
  const s = section("yield");
  if (!c.current) s.verdicts7d = await verdicts7d(c);
  if (!c.current && showTotals(c)) {
    if (singleReply(c.app)) Object.assign(s, await replyCounts(c.app, c.viewer));
    if (await sharedLadder(c.app, c.viewer)) s.ladderToday = await ladderToday(c.app, c.viewer);
  }
  const groups = new Map<string, RunRow[]>();
  const names = new Map<string, string>();
  const runs = new Map<string, RunRow>();
  for (const r of await backgroundRuns(c)) {
    runs.set(r.id, r);
    if (!groups.has(r.kind)) {
      groups.set(r.kind, []);
      names.set(r.kind, runTaskLabel(r.kind) ?? KIND_LABEL[r.kind] ?? r.kind);
    }
    groups.get(r.kind)!.push(r);
  }
  const stored = await storedSources(c);
  const asks = await lineAsks(c);
  if (asks) {
    const row = "团队线问进度";
    for (const [key, col] of [["asked", "提问"], ["answered", "已答"], ["unanswered", "没回答"], ["noChat", "没处问"]] as const) {
      const records = asks[key].map(({ runId, itemId, at }) => ({ id: itemId, at, label: row, link: `#/runs/${runId}` }));
      s.metrics.push(metric(c, `yield:team-line:${key}`, `${row} · ${col}`, records.length, records,
        key === "noChat" ? "件" : "次", undefined, { table: "按运行种类", row, col }));
    }
  }
  if (stored.length) s.metrics.push(metric(c, "yield:tier:store:sources", "只入库 · 材料", stored.length, stored, "份",
    "所选日期内最后更新、当前只入库的追加材料。", { table: "按精读档位", row: "只入库", col: "材料" }));
  await itemResults(c, s);
  const pace = await currentPace(c);
  if (pace && await hasYield(c)) {
    s.metrics.push(metric(c, "yield:pace:demoted", "当前自动降档的会话", pace.demoted.length, pace.demoted, "个"),
      metric(c, "yield:pace:temporary", "生效中的临时设置", pace.temporary.length, pace.temporary, "个"));
  }
  // 固定以后就不再排精读。所选时段里没有精读运行时，也能查到当前设置和待决定的提议。
  const withStoreCounts = async () => {
    const held = await heldBatches(c);
    if (held.length) s.metrics.push(metric(c, "yield:ingest:held", `${ingestRow()} · 等决策模型恢复`, held.length, held, "批",
      `最久的${held[0].value}。决策模型都用不了时，常规和汇总档的新消息先不读，恢复后再判，满一天照常读。`, { table: "按运行种类", row: ingestRow(), col: "等决策模型恢复" }));
    if (pace && (groups.has("ingest") || pace.fixed.length || pace.pending.length)) {
      const table = "按运行种类", row = ingestRow();
      s.metrics.push(
        metric(c, "yield:pace:storeFixed", `${row} · 当前固定为只入库`, pace.fixed.length, pace.fixed, "个",
          `其中 ${pace.adopted} 个会话来自已采纳的提议。`, { table, row, col: "当前固定为只入库" }),
        metric(c, "yield:pace:storePending", `${row} · 待决定的只入库会话`, pace.pending.length, pace.pending, "个",
          "一条提议里有几个会话就算几个。", { table, row, col: "待决定的只入库会话" }));
    }
    return s;
  };
  if (!runs.size) return withStoreCounts();
  const { counts, writes, reads, materials, tiers, follows, accounts, materialAgent, materialIngest, watchItems } = await results(c, runs);
  const usage = await tokenUsage(c);
  for (const [kind, rows] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
    const row = names.get(kind)!;
    const cell = (key: string, col: string, value: number | null, records: RecordRef[], unit: string) =>
      s.metrics.push(metric(c, `yield:${kind}:${key}`, `${row} · ${col}`, value, records, unit, undefined, { table: "按运行种类", row, col }));
    const quiet = refs(rows.filter(r => r.status === "done" && !counts.has(r.id) && !writes.has(r.id)));
    const reported = rows.filter(r => usage.has(r.id)).map(r => ({ ...refRun(r), value: usage.get(r.id)!.input }));
    cell("runs", "启动", rows.length, refs(rows), "次");
    for (const [use, label] of [["shared", "共享后端"], ["own", "成员自己的账号"], ["owner", "本人的账号"]] as const) {
      const records = refs(rows.filter(r => accounts.get(r.id) === use));
      cell(use, label, records.length, records, "次");
    }
    cell("quiet", "安静结束", quiet.length, quiet, "次");
    cell("ratio", "安静占比", ratio(quiet.length, rows.length), quiet, "%");
    cell("input", "输入", reported.length ? reported.reduce((n, r) => n + r.value, 0) : null, reported, "token");
    cell("coverage", "用量覆盖率", ratio(reported.length, rows.length), reported, "%");
    if (kind === "heartbeat") {
      cell("materialAgent", "新材料起 Agent", materialAgent.length, materialAgent, "次");
      cell("materialIngest", "交给精读", materialIngest.length, materialIngest, "次");
    }
    if (kind === "ingest") {
      const batches = refs(rows.filter(r => watchItems.has(r.id)));
      cell("watchBatches", "带关注和等待事项", batches.length, batches, "批");
    }
    for (const key of Object.keys(OUTPUT) as Output[]) {
      const records: RecordRef[] = [];
      let total = 0;
      for (const r of rows) {
        const value = counts.get(r.id)?.[key];
        if (value) { records.push({ ...refRun(r), value }); total += value; }
      }
      if (total || (key === "watchNotices" && kind === "ingest")) cell(key, OUTPUT[key], total, records, "条");
    }
  }
  for (const tier of Object.keys(TIER_NAMES) as RunTier[]) {
    const sources = new Map<string, RecordRef>();
    const jobs = new Set<RunRow>();
    for (const { source, run, prompted } of tiers.get(tier) ?? []) {
      const material = materials.get(source);
      if (!material) continue;
      if (prompted) jobs.add(run);
      if (run.created_at > (sources.get(source)?.at ?? "")) {
        sources.set(source, { id: source, at: run.created_at, label: material.title, link: `#/sources/${encodeURIComponent(source)}` });
      }
    }
    if (!sources.size) continue;
    const row = TIER_NAMES[tier], table = "按精读档位";
    s.metrics.push(metric(c, `yield:tier:${tier}:sources`, `${row} · 材料`, sources.size, [...sources.values()], "份",
      "同一档里每份材料只算一次，含轻判跳过的材料。", { table, row, col: "材料" }));
    if (jobs.size) s.metrics.push(metric(c, `yield:tier:${tier}:runs`, `${row} · 精读`, jobs.size, refs([...jobs]), "次", "同一批里每档只算一次，按实际发给 Agent 的批次计数。", { table, row, col: "精读" }));
  }
  if (groups.has("ingest")) s.metrics.push(metric(c, "yield:ingest:followRuns", "精读顺手做掉的事项跟进",
    follows.reduce((n, r) => n + r.value, 0), follows, "次", "按每批原本要起的跟进次数统计，含预判跳过的批次。同群合读算一次。"));
  const repeated = repeatedReads(materials, reads, names);
  s.metrics.push(metric(c, "yield:repeated", "同一批新内容被几类任务读过", repeated.length, repeated, "份"));
  s.notes.push("按运行创建日期统计。做完时没有写入记录、也没发通知，算安静结束。占比和用量覆盖率都以启动次数为分母。",
    "输入只加每次运行最后一次报的分项用量。新记忆只算第一版，事项更新按每次运行改过的事项数，事项变化按精读跟进时新记的条数，页面按保存次数。",
    "至少两类后台任务读过同一份材料的同一版本才算一份。聊天按重叠的行合并，同一批里每次运行只算一次。");
  return withStoreCounts();
}
