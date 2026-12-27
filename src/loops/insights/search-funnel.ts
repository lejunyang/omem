import type { App } from "../../core/app.ts";
import { all, dbBackend, one } from "../../core/db.ts";
import { mysqlSearchRefs } from "../../context/search/mysql/mysql-text-index.ts";
import { missTasks, type MissTask } from "../../context/wiki/miss-leads.ts";
import { RUN_DATA_DAYS } from "../../kernel/base/retention.ts";
import { runPredicate, type RunAudience } from "../../kernel/identity/run-scope.ts";

type LogRange = { from: string; to: string; userId?: string; audience?: RunAudience };
export type SearchRange = LogRange & { spaces: string[] | null };
export type FunnelKind = "page" | "memory" | "definition";
export type FunnelCounts = { total: number; found: number; opened: number; cited: number; neverFound: number };
export type NeverFound = { kind: FunnelKind; ref: string; title: string; writtenAt: string };
export type SearchFunnel = { from: string; to: string; byKind: Record<FunnelKind, FunnelCounts>; neverFound: NeverFound[]; observation: { firstAt: string | null; retentionDays: number } };

// Inventory metadata only: no source bodies, run events, or filesystem reads; what is kept 仅私下 is not counted, its title least of all. Definitions are work-file originals.
const INVENTORY = `inventory as materialized (
  select 'page' kind, 'page:' || id ref, title, created_at writtenAt, space_id from pages where created_at < :to and visibility <> 'private'
  union all select 'memory', 'mem:' || id, case when subject = '' then substr(content,1,100) else subject end, created_at, space_id
    from memories where status = 'active' and created_at < :to and visibility <> 'private'
  union all select 'definition', 'src:' || id, title, captured_at, space_id from sources indexed by sources_definitions
    where kind = 'work' and deleted_at is null and uri like 'work/数据/口径/%' and captured_at < :to and visibility <> 'private'
), visible as materialized (select * from inventory where (:spaces is null or space_id in (select value from json_each(:spaces))))`;

// 搜索词可能带着运行能读到的任一空间的内容。先核对整次运行，再做计数和分页。
function logWindow(audience?: RunAudience) {
  const filter = audience && runPredicate(audience);
  const window = "l.at >= :from and l.at < :to and l.purpose = 'answer' and (:user is null or l.user_id = :user)";
  return { sql: filter ? `${window} and exists (select 1 from runs where runs.id=l.run_id and ${filter.sql})` : window, args: filter?.params ?? [] };
}

/** Counts distinct extant objects, with activity during [from,to), and lifetime first-hit observations. */
export async function searchFunnel(app: App, o: SearchRange): Promise<SearchFunnel> {
  const params = { from: o.from, to: o.to, spaces: o.spaces === null ? null : JSON.stringify(o.spaces), user: o.userId ?? null, old: new Date(Date.parse(o.to) - 14 * 86400_000).toISOString() };
  const { sql: window, args } = logWindow(o.audience);
  const mysql = dbBackend(app.db) === "mysql";
  const refs = (column: "results" | "opened" | "cited") => {
    const where = column === "results" ? window : `${window} and l.${column} != '[]'`;
    if (mysql) return mysqlSearchRefs(column, where);
    const ref = column === "results" ? "json_extract(h.value,'$.ref')" : "h.value";
    return `select distinct ${ref} ref from search_log l, json_each(l.${column}) h where ${where}`;
  };
  const rows = await all(app.db, `with ${INVENTORY},
    hits as materialized (${refs("results")}),
    opens as materialized (${refs("opened")}),
    cites as materialized (${refs("cited")})
    select v.kind, count(*) total, count(hits.ref) found, count(opens.ref) opened, count(cites.ref) cited,
      sum(v.writtenAt < :old and s.ref is null) neverFound
    from visible v left join hits on hits.ref=v.ref left join opens on opens.ref=v.ref left join cites on cites.ref=v.ref
    left join search_seen s on s.ref = v.ref and s.first_at < :to group by v.kind`, params, ...args, ...args, ...args) as (FunnelCounts & { kind: FunnelKind })[];
  const byKind = Object.fromEntries((["page", "memory", "definition"] as const).map(k => [k, { total: 0, found: 0, opened: 0, cited: 0, neverFound: 0 }])) as Record<FunnelKind, FunnelCounts>;
  for (const { kind, ...counts } of rows) byKind[kind] = counts;
  const neverFound = await all(app.db, `with ${INVENTORY} select v.kind, v.ref, v.title, v.writtenAt from visible v
    left join search_seen s on s.ref = v.ref and s.first_at < :to where v.writtenAt < :old and s.ref is null
    order by v.writtenAt, v.ref limit 50`, { to: params.to, spaces: params.spaces, old: params.old }) as NeverFound[];
  const firstAt = (await one<{ at: string | null }>(app.db, "select min(first_at) at from search_seen"))!.at;
  return { from: o.from, to: o.to, byKind, neverFound, observation: { firstAt, retentionDays: RUN_DATA_DAYS } };
}

const missRuns = (window: string) => `logs as materialized (select id, at, run_id, query, opened, opened_other from search_log l where ${window}),
  miss_runs as materialized (select distinct logs.run_id from logs where not exists
    (select 1 from search_log s where s.run_id = logs.run_id and (s.opened != '[]' or s.opened_other > 0)))`;
export type SearchMissSummary = { searches: number; unopened: number; unopenedRate: number | null; runs: number; unopenedRuns: number; tasks: { total: number; unfinished: number; corrected: number; supplement: number } };

/** A missed run opened nothing in any retained search, including searches just outside the selected period. */
export async function searchMissSummary(app: App, o: LogRange): Promise<SearchMissSummary> {
  const params = { from: o.from, to: o.to, user: o.userId ?? null };
  const { sql, args } = logWindow(o.audience);
  type Counts = Omit<SearchMissSummary, "unopenedRate" | "tasks"> & SearchMissSummary["tasks"];
  const { total, unfinished, corrected, supplement, ...counts } = (await one<Counts>(app.db, `with ${missRuns(sql)},
    searches_by_run as (select count(*) searches, coalesce(sum(opened = '[]' and opened_other = 0),0) unopened,
      count(distinct run_id) runs, (select count(*) from miss_runs) unopenedRuns from logs),
    task_counts as (select count(*) total, coalesce(sum(outcome = 'unfinished'),0) unfinished,
      coalesce(sum(corrections > 0),0) corrected, coalesce(sum(supplements > 0),0) supplement from reply_tasks
      where id in (select task_id from reply_outcomes where run_id in (select run_id from miss_runs)))
    select * from searches_by_run cross join task_counts`, params, ...args))!;
  return { ...counts, unopenedRate: counts.searches ? counts.unopened / counts.searches : null, tasks: { total, unfinished, corrected, supplement } };
}

export type SearchMiss = { id: string; runId: string; query: string; at: string; wholeRun: boolean; tasks: MissTask[] };
export async function searchMisses(app: App, o: LogRange & { limit?: number }) {
  const limit = Math.min(o.limit ?? 50, 200);
  const { sql, args } = logWindow(o.audience);
  const rows = await all(app.db, `with ${missRuns(sql)} select id, run_id runId, query, at, run_id in (select run_id from miss_runs) wholeRun
    from logs where opened = '[]' and opened_other = 0 order by at desc, id limit :limit`, { from: o.from, to: o.to, user: o.userId ?? null, limit }, ...args) as (Omit<SearchMiss, "tasks" | "wholeRun"> & { wholeRun: number })[];
  const byRun = await missTasks(app, [...new Set(rows.map(r => r.runId))]);
  return { from: o.from, to: o.to, summary: await searchMissSummary(app, o), candidates: rows.map(r => ({ ...r, wholeRun: !!r.wholeRun, tasks: byRun.get(r.runId) ?? [] })) };
}
