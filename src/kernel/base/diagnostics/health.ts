import { seqFlatMap, seqMap } from "../../../core/seq.ts";
import { postgresTextStatus, postgresTextStatusLine } from "../../../context/search/postgres/postgres-text-status.ts";
import { recordIncident } from "./incidents.ts";
import { restartSummary } from "./service-restarts.ts";
import { emitTelemetry } from "../../modules/plugins/telemetry/telemetry.ts";
import { cleanupIncidents } from "./incidents.ts";
import { readFileSync } from "node:fs";
import { getHeapStatistics } from "node:v8";
import type { App } from "../../../core/app.ts";
import { all, dbBackend, one, run, setKv, oneAtATime, dbTurnAtFirstQuery } from "../../../core/db.ts";
import { takeDbWindow } from "./db-watch.ts";
import { LONG_STALL_MS, takeLoopWindow, timed, UNTIMED, type Parts } from "./loop-monitor.ts";
import { memoryNow, rssOf } from "./memory-watch.ts";
import { notifyHost, notifyHostRecurring, type NotifyInput } from "../../asks/notify.ts";
import { localStamp } from "../../../core/util.ts";
import { defineMetric, getMetric } from "../../../context/metrics/metrics.ts";
import { readCrashes, readProcessPids } from "../../../context/search/read-process.ts";
import { SLOW_SEARCH_MS, takeSearchWindow } from "../../../context/search/trace.ts";
import { rowAnswer } from "../../agent/run/runs.ts";
import { recentToolBugs, takeToolBugWindow, TOOL_BUGS_BAD } from "./tool-bugs.ts";
import { recentSetupFaults, setupFaultIsBad, setupFaultLines } from "../../runs/run-setup.ts";
import { driverStatus } from "../../db/sql-driver/setup.ts";
import { walHealth } from "../../db/wal-checkpoint.ts";
import { judgePolicy } from "./policy-health.ts";
import { runDataSince } from "../retention.ts";

/**
 * The service's own health, kept and watched (docs/v2/status.md “服务状态”). Every few minutes the
 * numbers since the last time are added to the hour they fall in and to the day: main-thread stalls
 * (core/loop-monitor.ts) and what they were under, searches and the slow ones' stages
 * (search/trace.ts), the main and search processes' memory, how long runs waited to start, how many
 * failed. They are metric points (source `omem`, ids `omem.health.*`; hourly points three months,
 * daily ones for good), so a restart loses at most the last few minutes and the data page can draw
 * them. When a number gets clearly worse than its own usual for hours, or something breaks outright,
 * the owner is told once; the same notification is updated while it lasts and says when it is over.
 * The host judges by the numbers alone: this is the service's own health, no model is asked.
 */

const FLUSH_MS = 5 * 60_000;
const TICK_MS = 60_000;
// ---- thresholds (constants on purpose: no settings; why each value is what it is) ----------------

/** Hours in a row a number must be bad before the owner hears of it: one bad hour is a busy hour (a pull, an import). */
export const BAD_HOURS = 3;
/** Hours in a row it must be fine again before the owner is told it is over. */
export const GOOD_HOURS = 2;
/** "Clearly worse than usual": this many times the median of the same hour over the week before. */
export const TIMES_USUAL = 3;
/** Days of the same hour on record before there is a usual to compare with. */
export const USUAL_DAYS = 3;
/**
 * Stalls in an hour below which no comparison counts: after the fix of 2026-12-03 a quiet hour has a
 * handful (startup, a nightly job); thirty is one every two minutes, which the owner feels on the page.
 */
export const MIN_STALLS = 30;
/**
 * Whatever the usual, an hour with this much of the main thread frozen is bad: five minutes in an hour
 * means one request in twelve waits for seconds (12-01 had about fifteen minutes an hour, unnoticed).
 */
export const STALL_MS_BAD = 5 * 60_000;
/** The loop's delay at the 99th percentile above this for the hour: one tick in a hundred came a second late. */
export const P99_BAD_MS = 1000;
/** Slow searches in an hour below which no comparison counts (a normal day has 40 to 60 an hour). */
export const MIN_SLOW_SEARCHES = 30;
/** Or half the searches of the hour slow, with at least this many searches. */
export const SLOW_SHARE_MIN_SEARCHES = 20;
/** Search processes dying on their own this often within an hour is a breakdown, not bad luck. */
export const CRASHES_BAD = 3;
/** The main V8 heap this full: the process is about to die of it (a leak, or a load too big). */
export const HEAP_FULL = 0.85;
/** The machine's available memory below this share of the total: the OOM killer is next. */
export const MEM_AVAILABLE_LOW = 0.05;

// ---- the series -------------------------------------------------------------------------------------

type Metric = { id: string; name: string; description: string; unit: string };
const METRICS: Metric[] = [
  { id: "omem.health.loop", name: "服务主线程卡顿", unit: "", description: "常驻服务的主线程每小时卡住几次、合计多久、最长一次、延迟的 p99（m 分：stalls、stall_ms、long、max_ms、p99_ms）；卡住的时间和全部时间里，查询、git、垃圾回收各占多少毫秒，主线程实际运行了多久（in_stalls_*、all_*）。" },
  { id: "omem.health.loop_source", name: "主线程卡顿的来源", unit: "", description: "每小时的卡顿按来源（最慢的同步步骤，或期间开始的请求、工具、定时任务）分：次数（m=n）和合计毫秒（m=ms）。" },
  { id: "omem.health.db", name: "数据库查询与等待", unit: "", description: "每小时在数据库线程上跑的查询数（queries）、合计用时（work_ms）和超过 0.2 秒的条数（slow），等空闲线程的合计与最长（query_wait_ms、max_query_wait_ms）；要写库的一段等别人写完的合计与最长（turn_wait_ms、max_turn_wait_ms），和占得最久的一段（max_turn_ms）。" },
  { id: "omem.health.search", name: "检索耗时", unit: "", description: "每小时的检索次数、慢检索次数（超过 3 秒或有通道没完成）、合计和最长耗时，以及慢检索各阶段的合计耗时（stage）。" },
  { id: "omem.health.memory", name: "服务内存", unit: "MB", description: "每小时主进程和检索进程的最高内存（RSS），主进程 V8 堆的最高值。" },
  { id: "omem.health.restarts", name: "服务重启", unit: "次", description: "常驻服务每次启动时，上一次是怎么停的（m 分：planned 正常停止或更新，crash 程序出错退出，killed 被强制结束，reboot 机器重启）。" },
  { id: "omem.health.runs", name: "运行排队与失败", unit: "", description: "每小时开始的运行数和它们排队等了多久（对话和后台分开），失败的运行数（按类型）。" },
];
const MAX_KEYS = new Set(["max_ms", "max_query_wait_ms", "max_turn_wait_ms", "max_turn_ms", "p99_ms", "rss_mb", "heap_mb", "max_wait_s"]);

type HealthSource = Pick<App, "db" | "config">;
type Point = { metric: string; dims: Record<string, string>; value: number };
const PART_KEYS: [keyof Parts, string][] = [["sqlMs", "sql_ms"], ["sqlN", "sql_n"], ["gitMs", "git_ms"], ["gcMs", "gc_ms"], ["cpuMs", "cpu_ms"]];

const hourKey = (t: number) => new Date(Math.floor(t / 3600_000) * 3600_000).toISOString();
function dayKey(app: HealthSource, t: number) {
  return new Date(t).toLocaleDateString("en-CA", { timeZone: app.config.timezone || "Asia/Shanghai" });
}
export const dimsKey = (dims: Record<string, string>) => JSON.stringify(Object.fromEntries(Object.entries(dims).sort(([a], [b]) => a.localeCompare(b))));

export async function ensureHealthMetrics(app: App) {
  for (const m of METRICS)
    if (!await getMetric(app, m.id))
      await defineMetric(app, { id: m.id, name: m.name, description: m.description, unit: m.unit, source: "omem", query: "omem 自己记的服务健康数字（宿主写入，不用取数）", schedule: "none", why: "服务卡不卡、检索慢不慢、内存够不够，变差时提醒本人" }, { by: "omem" });
}

/** Add the points to the hour of `at` and to its day: counts and sums add up, maxima keep the larger. */
export async function addPoints(app: App, at: number, points: Point[]) {
  if (!points.length) return;
  const created = new Date().toISOString();
  for (const key of [hourKey(at), dayKey(app, at)])
    for (const p of points) {
      const max = MAX_KEYS.has(p.dims.m ?? "");
      await run(app.db, `insert into metric_points(metric_id,at,value,dims,note,run_id,created_at) values(?,?,?,?,null,null,?)
        on conflict(metric_id,at,dims) do update set value = ${max ? "max(value, excluded.value)" : "value + excluded.value"}, created_at = excluded.created_at`,
        p.metric, key, p.value, dimsKey(p.dims), created);
    }
}

/** The machine's available memory as a share of the total (Linux), null elsewhere. */
function availableShare(): number | null {
  try {
    const t = readFileSync("/proc/meminfo", "utf8");
    const total = Number(/MemTotal:\s+(\d+)/.exec(t)?.[1]);
    const avail = Number(/MemAvailable:\s+(\d+)/.exec(t)?.[1]);
    return total && Number.isFinite(avail) ? avail / total : null;
  } catch { return null; }
}

/** Memory now: main process, RSS for every search worker and their sum, and machine headroom. */
export function memorySample(app: App) {
  const main = memoryNow();
  const lanes = readProcessPids(app).map((p) => ({ ...p, rssMb: rssOf(p.pid) }));
  const search = lanes.reduce((n, l) => n + (l.rssMb ?? 0), 0);
  const heap = getHeapStatistics();
  return { main, search: { rssMb: search, lanes }, heapShare: heap.used_heap_size / heap.heap_size_limit, availableShare: availableShare() };
}

/** The numbers since `from`: taken from the windows in memory, the runs from the database. */
async function collect(app: App, from: number, to: number, mem: { mainRss: number; heap: number; searchRss: number }): Promise<Point[]> {
  const points: Point[] = [];
  const loop = takeLoopWindow();
  const add = (metric: string, dims: Record<string, string>, value: number | null | undefined) => {
    if (value === null || value === undefined || !Number.isFinite(value)) return;
    points.push({ metric, dims, value });
  };
  add("omem.health.loop", { m: "stalls" }, loop.stalls);
  add("omem.health.loop", { m: "stall_ms" }, loop.stallMs);
  add("omem.health.loop", { m: "long" }, loop.long);
  if (loop.stalls) add("omem.health.loop", { m: "max_ms" }, loop.maxMs);
  add("omem.health.loop", { m: "p99_ms" }, loop.p99Ms);
  // Added up by the hour: how much of the stalls, and of the main thread altogether, goes to queries.
  for (const [where, p] of [["in_stalls", loop.parts], ["all", loop.all]] as const)
    for (const [key, name] of PART_KEYS) if (p[key]) add("omem.health.loop", { m: `${where}_${name}` }, p[key]);
  for (const s of loop.sources.slice(0, 12)) {
    add("omem.health.loop_source", { source: s.name, m: "n" }, s.n);
    add("omem.health.loop_source", { source: s.name, m: "ms" }, s.ms);
  }
  // Queries run off the main thread: what keeps others waiting is told here, not by the stalls.
  const db = takeDbWindow();
  for (const [m, v] of [["queries", db.queries], ["work_ms", db.workMs], ["slow", db.slow], ["query_wait_ms", db.waitMs], ["max_query_wait_ms", db.maxWaitMs],
    ["turns", db.turns], ["turn_wait_ms", db.turnWaitMs], ["max_turn_wait_ms", db.maxTurnWaitMs], ["max_turn_ms", db.maxTurnMs]] as const) if (v) add("omem.health.db", { m }, v);
  const search = takeSearchWindow();
  add("omem.health.search", { m: "n" }, search.n);
  add("omem.health.search", { m: "slow" }, search.slow);
  add("omem.health.search", { m: "partial" }, search.partial);
  add("omem.health.search", { m: "ms" }, search.ms);
  if (search.n) add("omem.health.search", { m: "max_ms" }, search.maxMs);
  for (const s of search.stages) {
    add("omem.health.search", { stage: s.name, m: "stage_n" }, s.n);
    add("omem.health.search", { stage: s.name, m: "stage_ms" }, s.ms);
  }
  const crashes = readCrashes.splice(0).length;
  add("omem.health.search", { m: "crashes" }, crashes);
  add("omem.health.memory", { process: "main", m: "rss_mb" }, mem.mainRss);
  add("omem.health.memory", { process: "main", m: "heap_mb" }, mem.heap);
  if (mem.searchRss) add("omem.health.memory", { process: "search", m: "rss_mb" }, mem.searchRss);
  // Runs that started in the window: how long each waited since it could start (created, or its not-before).
  const fromIso = new Date(from).toISOString(), toIso = new Date(to).toISOString();
  // "chat": the answers someone waited on (agents/runs.ts rowAnswer), as the queue classes them.
  const started = (await all<{ kind: string; input: string; wait: number | null }>(app.db,
    `select kind, input, (julianday(started_at) - julianday(max(created_at, coalesce(not_before, created_at)))) * 86400 wait from runs
      where started_at >= ? and started_at < ?`, fromIso, toIso)).map((r) => ({ chat: rowAnswer(r), wait: r.wait }));
  for (const cls of ["chat", "background"] as const) {
    const waits = started.filter((r) => r.chat === (cls === "chat")).map((r) => Math.max(0, r.wait ?? 0));
    if (!waits.length) continue;
    add("omem.health.runs", { class: cls, m: "started" }, waits.length);
    add("omem.health.runs", { class: cls, m: "wait_s" }, Math.round(waits.reduce((a, b) => a + b, 0)));
    add("omem.health.runs", { class: cls, m: "max_wait_s" }, Math.round(Math.max(...waits)));
  }
  for (const r of await all<{ kind: string; n: number }>(app.db, "select kind, count(*) n from runs where status = 'failed' and finished_at >= ? and finished_at < ? group by kind", fromIso, toIso))
    add("omem.health.runs", { kind: r.kind, m: "failed" }, r.n);
  for (const [tool, n] of takeToolBugWindow()) add("omem.health.tools", { tool, m: "bugs" }, n);
  return points;
}

// ---- reading it back ----------------------------------------------------------------------------------

type Row = { at: string; dims: string; value: number };
async function rows(app: HealthSource, metric: string, fromKey: string, hourly: boolean): Promise<(Row & { d: Record<string, string> })[]> {
  return (await all<Row>(app.db, `select at, dims, value from metric_points where metric_id = ? and at >= ? and length(at) ${hourly ? "> 10" : "= 10"} order by at`, metric, fromKey))
    .map((r) => ({ ...r, d: JSON.parse(r.dims) as Record<string, string> }));
}

export type HealthBucket = {
  at: string; stalls: number; stallMs: number; long: number; maxMs: number; p99Ms: number | null;
  searches: number; slow: number; searchMs: number; crashes: number;
  mainRssMb: number | null; heapMb: number | null; searchRssMb: number | null;
  chatWaitS: number | null; backgroundWaitS: number | null; failed: number;
};

/** One bucket per hour (`hours` back) or day (`days` back), in order, with gaps filled as nothing recorded. */
export async function healthSeries(app: HealthSource, opts: { hours?: number; days?: number; now?: number }): Promise<HealthBucket[]> {
  const now = opts.now ?? Date.now();
  const hourly = !!opts.hours;
  const keys: string[] = [];
  if (hourly) for (let i = opts.hours! - 1; i >= 0; i--) keys.push(hourKey(now - i * 3600_000));
  else for (let i = (opts.days ?? 14) - 1; i >= 0; i--) keys.push(dayKey(app, now - i * 86400_000));
  const empty = (at: string): HealthBucket => ({ at, stalls: 0, stallMs: 0, long: 0, maxMs: 0, p99Ms: null, searches: 0, slow: 0, searchMs: 0, crashes: 0, mainRssMb: null, heapMb: null, searchRssMb: null, chatWaitS: null, backgroundWaitS: null, failed: 0 });
  const out = new Map(keys.map((k) => [k, empty(k)]));
  const waits = new Map<string, { chat: [number, number]; background: [number, number] }>();
  for (const metric of ["omem.health.loop", "omem.health.search", "omem.health.memory", "omem.health.runs"])
    for (const r of await rows(app, metric, keys[0], hourly)) {
      const b = out.get(r.at);
      if (!b) continue;
      const m = r.d.m;
      if (metric === "omem.health.loop") {
        if (m === "stalls") b.stalls = r.value; else if (m === "stall_ms") b.stallMs = r.value; else if (m === "long") b.long = r.value;
        else if (m === "max_ms") b.maxMs = r.value; else if (m === "p99_ms") b.p99Ms = r.value;
      } else if (metric === "omem.health.search" && !r.d.stage) {
        if (m === "n") b.searches = r.value; else if (m === "slow") b.slow = r.value; else if (m === "ms") b.searchMs = r.value; else if (m === "crashes") b.crashes = r.value;
      } else if (metric === "omem.health.memory") {
        if (r.d.process === "main" && m === "rss_mb") b.mainRssMb = r.value; else if (m === "heap_mb") b.heapMb = r.value; else if (r.d.process === "search") b.searchRssMb = r.value;
      } else if (metric === "omem.health.runs") {
        if (m === "failed") b.failed += r.value;
        else if (r.d.class === "chat" || r.d.class === "background") {
          const w = waits.get(r.at) ?? { chat: [0, 0], background: [0, 0] };
          if (m === "started") w[r.d.class][1] = r.value; else if (m === "wait_s") w[r.d.class][0] = r.value;
          waits.set(r.at, w);
        }
      }
    }
  for (const [at, w] of waits) {
    const b = out.get(at)!;
    b.chatWaitS = w.chat[1] ? Math.round(w.chat[0] / w.chat[1]) : null;
    b.backgroundWaitS = w.background[1] ? Math.round(w.background[0] / w.background[1]) : null;
  }
  return [...out.values()];
}

/** What a stall source is, in words the owner knows (the raw name stays beside it in the details). */
export function sourceLabel(name: string): string {
  const what = (s: string) => {
    if (s === "POST /mcp") return "外部 Agent 调 omem 的工具";
    if (/^tool /.test(s)) return `工具 ${s.slice(5)}`;
    if (/^(GET|POST|PUT|DELETE|PATCH) /.test(s)) return `网页或接口请求 ${s}`;
    if (/^(定时|事件)：/.test(s)) return s.replace(/^定时：/, "定时任务：").replace(/^事件：/, "事件处理：");
    if (/^schedule /.test(s)) return `定时任务 ${s.slice(9)}`;
    return s;
  };
  const started = /^没有计时的同步步骤（期间开始：(.+)）$/.exec(name);
  if (started) return `${what(started[1])}（期间没有计时的步骤）`;
  if (name === UNTIMED) return "说不出名字的同步步骤";
  if (name.startsWith("sql ")) return `数据库查询：${name.slice(4, 60)}${name.length > 60 ? "…" : ""}`;
  if (name.startsWith("git ")) return `Git 命令：${name}`;
  return what(name);
}

export type StallSource = { name: string; label: string; n: number; ms: number; avgMs: number };
/** Where the stalls of the last `hours` came from, the heaviest first. */
export async function stallSources(app: HealthSource, hours = 24, now = Date.now()): Promise<StallSource[]> {
  const by = new Map<string, { n: number; ms: number }>();
  for (const r of await rows(app, "omem.health.loop_source", hourKey(now - (hours - 1) * 3600_000), true)) {
    const s = by.get(r.d.source) ?? { n: 0, ms: 0 };
    if (r.d.m === "n") s.n += r.value; else if (r.d.m === "ms") s.ms += r.value;
    by.set(r.d.source, s);
  }
  return [...by].map(([name, s]) => ({ name, label: sourceLabel(name), n: s.n, ms: s.ms, avgMs: s.n ? Math.round(s.ms / s.n) : 0 }))
    .sort((a, b) => b.ms - a.ms).slice(0, 10);
}
/** The slow searches' stages over the last `hours`: average milliseconds per slow search that had the stage. */
export async function searchStages(app: App, hours = 24, now = Date.now()) {
  const by = new Map<string, { n: number; ms: number }>();
  for (const r of await rows(app, "omem.health.search", hourKey(now - (hours - 1) * 3600_000), true)) {
    if (!r.d.stage) continue;
    const s = by.get(r.d.stage) ?? { n: 0, ms: 0 };
    if (r.d.m === "stage_n") s.n += r.value; else if (r.d.m === "stage_ms") s.ms += r.value;
    by.set(r.d.stage, s);
  }
  return [...by].map(([stage, s]) => ({ stage, n: s.n, avgMs: s.n ? Math.round(s.ms / s.n) : 0 })).sort((a, b) => b.avgMs - a.avgMs);
}

// ---- judging -----------------------------------------------------------------------------------------

export type AlertKind = "loop" | "search" | "outside-check" | "crash" | "memory" | "collect" | "tool" | "run-setup" | "sql-driver" | "command-gate-bypass" | "page-probe" | "send-budget" | "sources" | "decision" | "backlog" | "quiet-rate";
type Open = { id: string; since: string; lastSeen?: string; good: number; last: string; lanes?: Verdict["lanes"] };
const ALERTS_KEY = "health_alerts";
const loadAlerts = async (app: HealthSource): Promise<Partial<Record<AlertKind, Open>>> => JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key = ?", ALERTS_KEY))?.value ?? "{}");
const saveAlerts = (app: App, a: Partial<Record<AlertKind, Open>>) =>
  setKv(app.db, ALERTS_KEY, JSON.stringify(a));

const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const minutes = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟` : `${Math.round(ms / 1000)} 秒`);
const seconds = (ms: number) => (ms >= 10_000 ? `${Math.round(ms / 1000)} 秒` : `${(ms / 1000).toFixed(1)} 秒`);

/** `at`: when it last happened, for one judged over a stretch of time: said again another day only when it happened again. */
export type Verdict = { kind: AlertKind; bad: boolean; title: string; body: string; at?: string; lanes?: Record<string, { day: string; perDay: number; held: number }> };

/**
 * The hourly numbers judged: the last `BAD_HOURS` complete hours against the same hours of the week
 * before (median), and the absolute limits. `now` is in the hour after the last complete one.
 */
export async function judgeHours(app: App, now = Date.now()): Promise<Verdict[]> {
  const hours = (await healthSeries(app, { hours: 24 * 8 + 1, now })).slice(0, -1); // complete hours only
  const recent = hours.slice(-BAD_HOURS);
  const sameHour = (b: HealthBucket) => {
    const hour = new Date(b.at).getUTCHours();
    return hours.slice(0, -BAD_HOURS).filter((h) => new Date(h.at).getUTCHours() === hour && h.searches + h.stalls > 0);
  };
  const usual = (b: HealthBucket, pick: (h: HealthBucket) => number) => median(sameHour(b).map(pick));
  // "Worse than usual" needs a usual: with fewer days of this hour on record (the first days, a new
  // data directory) only the absolute limits count, or the first busy afternoon would be an alert.
  const known = (b: HealthBucket) => sameHour(b).length >= USUAL_DAYS;
  const since = localStamp(recent[0]?.at ?? new Date(now).toISOString(), app.config.timezone, { short: true });
  const sources = await stallSources(app, BAD_HOURS, now - 3600_000);
  const top = sources.find((s) => s.name !== UNTIMED) ?? sources[0];
  const verdicts: Verdict[] = [];

  const loopBad = recent.length === BAD_HOURS && recent.every((h) =>
    h.stallMs >= STALL_MS_BAD || (h.p99Ms ?? 0) >= P99_BAD_MS || (known(h) && h.stalls >= MIN_STALLS && h.stalls >= TIMES_USUAL * Math.max(1, usual(h, (x) => x.stalls))));
  {
    const n = recent.reduce((a, h) => a + h.stalls, 0);
    const ms = recent.reduce((a, h) => a + h.stallMs, 0);
    const base = Math.round(median(recent.map((h) => usual(h, (x) => x.stalls))));
    verdicts.push({
      kind: "loop", bad: loopBad,
      title: "omem 服务最近经常卡住",
      body: [
        `从 ${since} 起的 ${BAD_HOURS} 小时，服务主线程卡了 ${n} 次、合计 ${minutes(ms)}${recent.some((h) => h.long) ? `，其中 ${recent.reduce((a, h) => a + h.long, 0)} 次超过 ${LONG_STALL_MS / 1000} 秒` : ""}；过去一周同一时段一般每小时 ${base} 次。卡住时网页打不开、机器人和工具调用都在等。`,
        top ? `卡得最多的是「${top.label}」：${top.n} 次，平均每次 ${seconds(top.avgMs)}。` : "",
        "走势和明细在 数据 → omem 自己 → 服务状态。",
      ].filter(Boolean).join("\n"),
    });
  }
  const searchBad = recent.length === BAD_HOURS && recent.every((h) =>
    (known(h) && h.slow >= MIN_SLOW_SEARCHES && h.slow >= TIMES_USUAL * Math.max(1, usual(h, (x) => x.slow))) || (h.searches >= SLOW_SHARE_MIN_SEARCHES && h.slow * 2 >= h.searches));
  {
    const slow = recent.reduce((a, h) => a + h.slow, 0);
    const n = recent.reduce((a, h) => a + h.searches, 0);
    const stage = (await searchStages(app, BAD_HOURS, now - 3600_000))[0];
    verdicts.push({
      kind: "search", bad: searchBad,
      title: "omem 检索最近明显变慢",
      body: [
        `从 ${since} 起的 ${BAD_HOURS} 小时，${n} 次检索里有 ${slow} 次超过 ${SLOW_SEARCH_MS / 1000} 秒或没查完；过去一周同一时段一般每小时 ${Math.round(median(recent.map((h) => usual(h, (x) => x.slow))))} 次。`,
        stage ? `慢的检索里最耗时的一步是 ${stage.stage}，平均 ${seconds(stage.avgMs)}。` : "",
        "走势和明细在 数据 → omem 自己 → 服务状态。",
      ].filter(Boolean).join("\n"),
    });
  }
  return verdicts;
}

/** Breakdowns judged every minute: search processes dying, memory about to run out. */
export function judgeNow(app: App, mem: ReturnType<typeof memorySample>, crashesLastHour: number): Verdict[] {
  const heapFull = mem.heapShare >= HEAP_FULL;
  const lowMem = mem.availableShare !== null && mem.availableShare < MEM_AVAILABLE_LOW;
  return [
    { kind: "crash", bad: crashesLastHour >= CRASHES_BAD, title: "omem 的检索进程反复崩溃",
      body: `最近一小时检索进程自己退出了 ${crashesLastHour} 次，检索会时好时坏。\n走势和明细在 数据 → omem 自己 → 服务状态。` },
    { kind: "memory", bad: heapFull || lowMem, title: "omem 的内存快用完了",
      body: [heapFull ? `服务主进程的 V8 堆已用到上限的 ${Math.round(mem.heapShare * 100)}%（${mem.main.heapUsedMb} MB），再涨进程会崩。` : "",
        lowMem ? `这台机器只剩 ${Math.round(mem.availableShare! * 100)}% 的内存可用，系统可能杀掉占内存最多的进程。` : "",
        `现在主进程 ${mem.main.rssMb} MB，检索进程合计 ${mem.search.rssMb} MB。`, "走势和明细在 数据 → omem 自己 → 服务状态。"].filter(Boolean).join("\n") },
  ];
}

/** The same fault in a tool, of omem's own, several times within the hour (core/tool-bugs.ts). */
export function judgeTools(now = Date.now()): Verdict {
  const groups = recentToolBugs(now);
  const bad = groups.some((g) => g.n >= TOOL_BUGS_BAD);
  return {
    kind: "tool", bad, title: "omem 的工具在出错",
    body: [
      ...groups.slice(0, 3).map((g) => `${g.tool} 最近一小时出错 ${g.n} 次${g.runs > 1 ? `（${g.runs} 次运行）` : ""}：${g.message.slice(0, 160)}`),
      "这是 omem 自己的问题：Agent 收到的是这句报错，只能绕开或放弃。服务的错误日志里有调用栈（搜“工具 … 出错”）。",
    ].join("\n"),
  };
}

/** Runs that failed before their agent started, for a reason in omem's own setup (core/run-setup.ts). */
export async function judgeRunSetup(app: App, now = Date.now()): Promise<Verdict> {
  const groups = await recentSetupFaults(app, now), bad = groups.filter(setupFaultIsBad);
  return {
    kind: "run-setup", bad: bad.length > 0, at: bad.map(g => g.last).sort().at(-1), title: "任务还没开始就失败（omem 的配置问题）",
    body: [...setupFaultLines(groups), "每一次都记在 数据 → omem 自己 → 服务状态 的“最近的错误”里，能点到那次运行。"].join(String.fromCharCode(10)),
  };
}

export function judgeSqlDriver(app: App): Verdict {
  const status = driverStatus(app.config, app.home);
  const ranking = postgresTextStatus(app);
  return { kind: "sql-driver", bad: !!status && !status.ready || !!ranking?.selection.fallback, title: ranking?.selection.fallback ? "PostgreSQL 全文排序已回退" : dbBackend(app.db) === "mysql" ? "MySQL 驱动依赖未就绪" : "PostgreSQL 驱动依赖未就绪", body: ranking?.selection.fallback ? postgresTextStatusLine(app)!
    // The running service already holds its connection; the packages are needed again at the next start.
    : status && !status.ready ? `${status.message}。现在的连接不受影响，但下次启动会因此失败` : "" };
}

const LINK = "#/insights?tab=omem&health=1";

/**
 * Open, update or close the owner's notification of each kind. A bad verdict opens one (once); while it
 * stays bad, the hourly verdict updates the same one; `goodFor` fine verdicts in a row close it with a
 * last update saying so. Never to members. `onceADay`: bad again within a day of the first time, the same
 * card is edited instead of a second one going out.
 */
export async function applyVerdicts(app: App, verdicts: Verdict[], goodFor: number, opts: { update?: boolean; repeatDaily?: boolean; onceADay?: boolean } = {}) {
  const open = await loadAlerts(app);
  const before = JSON.stringify(open);
  for (const v of verdicts) {
    const cur = open[v.kind], cause = opts.onceADay ? `health:${v.kind}` : undefined;
    const base: Omit<NotifyInput, "userId"> = { title: v.title, body: v.body, link: LINK, plain: true };
    try {
      if (v.bad) {
        const today = dayKey(app, Date.now());
        if (!cur || opts.repeatDaily && dayKey(app, Date.parse(cur.since)) !== today && (!v.at || dayKey(app, Date.parse(v.at)) === today)) {
          const n = cause && !cur ? await notifyHostRecurring(app, cause, { ...base, tone: "warning" }, { hours: 24 }) : await notifyHost(app, { ...base, tone: "warning", cause, ...(cur && { replaces: cur.id }) });
          open[v.kind] = { id: n.id, since: n.at, good: 0, last: v.body };
          await recordIncident(app, { area: "host", code: `health-${v.kind}`, severity: "warn", message: v.body, fingerprint: v.kind });
          if (!cur) emitTelemetry(app, "health.alert.opened", () => ({ fields: { metrics: { kind: v.kind }, meta: { title: v.title, message: v.body } } }));
        } else {
          cur.good = 0;
          // The hourly judgement words the newer state; the minute checks only keep it open.
          if (!opts.repeatDaily && opts.update !== false && cur.last !== v.body) {
            const n = await notifyHost(app, { ...base, body: `${v.body}\n（${localStamp(cur.since, app.config.timezone, { short: true })} 开始提醒，还没好）`, replaces: cur.id, tone: "warning", urgency: "silent" });
            open[v.kind] = { ...cur, id: n.id, last: v.body };
          }
        }
        if (v.kind === "command-gate-bypass") open[v.kind]!.lastSeen = new Date().toISOString();
        if (v.lanes) open[v.kind]!.lanes = v.lanes;
      } else if (cur && ++cur.good >= goodFor) {
        await notifyHost(app, { title: `已恢复：${v.title.replace(/^omem /, "")}`, body: `${localStamp(cur.since, app.config.timezone, { short: true })} 提醒的问题，最近 ${goodFor} 次检查都正常了。`, link: LINK, plain: true, replaces: cur.id, tone: "done", urgency: "silent", ...(cause && { cause, since: cur.since }) });
        emitTelemetry(app, "health.alert.closed", () => ({ fields: { metrics: { kind: v.kind, durationMs: Date.now() - Date.parse(cur.since) }, meta: { title: v.title } } }));
        delete open[v.kind];
      }
    } catch (e) {
      console.warn(`[omem] 服务状态提醒没有发出：${(e as Error).message}`);
    }
  }
  if (JSON.stringify(open) !== before) await saveAlerts(app, open);
}

export async function openAlerts(app: App) {
  return loadAlerts(app);
}

// ---- running it -----------------------------------------------------------------------------------

let stop: (() => void) | null = null;

/**
 * Start keeping the numbers (the long-running service only). `now` and `everyMs` are for tests.
 */
export async function startHealth(app: App, opts: { now?: () => number } = {}) {
  if (stop) return stop;
  const clock = opts.now ?? Date.now;
  await ensureHealthMetrics(app);
  let last = clock();
  let peak = { mainRss: 0, heap: 0, searchRss: 0 };
  let failures = 0;
  const flush = async (to: number) => {
    const points = await collect(app, last, to, peak);
    await addPoints(app, last, points);
    emitTelemetry(app, "health.sample", () => ({ fields: { metrics: { from: new Date(last).toISOString(), to: new Date(to).toISOString(),
      points: points.filter(p => !["omem.health.loop_source", "omem.health.tools"].includes(p.metric)) } } }));
    last = to;
    peak = { mainRss: 0, heap: 0, searchRss: 0 };
  };
  const tick = () => timed("定时：服务状态", async () => {
    const t = clock();
    try {
      const mem = memorySample(app);
      peak = { mainRss: Math.max(peak.mainRss, mem.main.rssMb), heap: Math.max(peak.heap, mem.main.heapUsedMb), searchRss: Math.max(peak.searchRss, mem.search.rssMb) };
      const newHour = hourKey(t) !== hourKey(last);
      if (newHour || t - last >= FLUSH_MS) await flush(t);
      if (newHour) {
        await cleanupIncidents(app, t);
        // Hourly points past their time go; the daily ones stay.
        await run(app.db, "delete from metric_points where metric_id >= 'omem.health.' and metric_id < 'omem.health/' and length(at) > 10 and at < ?", hourKey(Date.parse(runDataSince(t))));
        await applyVerdicts(app, await judgeHours(app, t), GOOD_HOURS);
        await applyVerdicts(app, await judgePolicy(app, t), 1, { repeatDaily: true, onceADay: true });
      }
      const crashes = (await one<{ n: number }>(app.db, "select coalesce(sum(value), 0) n from metric_points where metric_id = 'omem.health.search' and at = ? and dims = ?", hourKey(t), dimsKey({ m: "crashes" })))?.n ?? 0;
      await applyVerdicts(app, [...judgeNow(app, mem, crashes + readCrashes.length), judgeTools(t)], 30, { update: false });
      // Failing again the day after: said again, as a kind of task that never runs is easy to forget.
      await applyVerdicts(app, [await judgeRunSetup(app, t), judgeSqlDriver(app)], 30, { repeatDaily: true });
      failures = 0;
    } catch (e) {
      // The numbers themselves cannot be had: after a few minutes of that, the owner hears of it.
      failures++;
      await recordIncident(app, { area: "host", code: "health-collect", severity: "error", message: (e as Error).message });
      console.warn(`[omem] 记录服务状态失败：${(e as Error).message}`);
      if (failures === 5) await applyVerdicts(app, [{ kind: "collect", bad: true, title: "omem 记不下自己的服务状态", body: `最近 5 分钟每次记录服务状态都失败（${(e as Error).message.slice(0, 200)}），卡顿和慢检索暂时看不到。` }], 1);
      return;
    }
    if ((await loadAlerts(app)).collect) await applyVerdicts(app, [{ kind: "collect", bad: false, title: "omem 记不下自己的服务状态", body: "" }], 1);
  });
  const timer = setInterval(oneAtATime(tick), TICK_MS);
  timer.unref();
  const close = () => dbTurnAtFirstQuery(async () => { try { await flush(clock()); } catch {} });
  app.events.once("close", close);
  stop = () => { clearInterval(timer); app.events.off("close", close); stop = null; };
  return stop;
}

/** What the page and `omem status` show: whether it is fine now, the series, where the stalls came from. */
export async function healthReport(app: App, now = Date.now()) {
  const open = await loadAlerts(app);
  const alerts = await seqFlatMap(Object.entries(open), async ([kind, a]) => {
    // A missing receipt is an event, not a continuously probed condition. Keep the incident
    // and audit history, but do not mark the service degraded forever on one observation.
    if (kind === "command-gate-bypass" && now - Date.parse(a!.lastSeen ?? a!.since) >= 86400_000) return [];
    if (kind === "run-setup") {
      const current = await judgeRunSetup(app, now);
      return current.bad ? [{ kind, since: a!.since, title: current.title, body: current.body }] : [];
    }
    const n = await one<{ title: string; body: string }>(app.db, "select title, body from notifications where id = ?", a!.id);
    return { kind, since: a!.since, title: n?.title ?? "", body: n?.body ?? "" };
  });
  const hours = await healthSeries(app, { hours: 24, now });
  const days = await healthSeries(app, { days: 14, now });
  const mem = memorySample(app);
  const recorded = (await one<{ at: string | null }>(app.db, "select min(at) at from metric_points where metric_id = 'omem.health.loop' and length(at) > 10"))?.at ?? null;
  return {
    status: alerts.length ? "degraded" as const : "ok" as const,
    alerts,
    restarts: await restartSummary(app, now),
    since: recorded,
    hours,
    days,
    sources: await stallSources(app, 24, now),
    searchStages: await searchStages(app, 24, now),
    postgresTextRanking: postgresTextStatus(app),
    // SQLite only (null on PostgreSQL): the WAL's size and the background checkpointer (core/wal-checkpoint.ts).
    wal: walHealth(app, now),
    memory: { mainRssMb: mem.main.rssMb, heapUsedMb: mem.main.heapUsedMb, heapShare: Math.round(mem.heapShare * 100) / 100, searchRssMb: mem.search.rssMb, lanes: mem.search.lanes, availableShare: mem.availableShare === null ? null : Math.round(mem.availableShare * 100) / 100 },
    thresholds: { badHours: BAD_HOURS, timesUsual: TIMES_USUAL, minStalls: MIN_STALLS, stallMsBad: STALL_MS_BAD, p99BadMs: P99_BAD_MS, minSlowSearches: MIN_SLOW_SEARCHES, slowSearchMs: SLOW_SEARCH_MS },
  };
}

/** A few lines for `omem service status`: fine or what is wrong, and the last hour's numbers (from the database, no live process needed). */
export async function healthLines(app: HealthSource, now = Date.now()): Promise<string[]> {
  const open = await loadAlerts(app);
  const titles = (await seqMap(Object.values(open), async (a) => (await one<{ title: string }>(app.db, "select title from notifications where id = ?", a!.id))?.title)).filter(Boolean) as string[];
  const [prev, cur] = await healthSeries(app, { hours: 2, now });
  // From another process (omem service status) only the file's size is known; the checkpointer's state is the service's.
  const wal = walHealth(app, now)?.warn;
  const walLine = wal ? `  数据库 WAL：${wal}` : null;
  if (!titles.length && !prev.searches && !prev.stalls && !cur.searches && !cur.stalls && !prev.mainRssMb && !cur.mainRssMb) return ["服务状态：还没有记录（服务启动后每 5 分钟记一次）", ...[postgresTextStatusLine(app), walLine].filter((s): s is string => !!s)];
  const restarts = await restartSummary(app, now);
  const h = { stalls: prev.stalls + cur.stalls, stallMs: prev.stallMs + cur.stallMs, slow: prev.slow + cur.slow, searches: prev.searches + cur.searches };
  const top = (await stallSources(app, 2, now))[0];
  return [
    `服务状态：${titles.length ? `有问题：${titles.join("；")}` : "正常"}`,
    `  最近两小时：主线程卡了 ${h.stalls} 次（合计 ${seconds(h.stallMs)}），检索 ${h.searches} 次、其中慢的 ${h.slow} 次${top ? `；卡得最多的是「${top.label}」` : ""}`,
    ...(restarts.days14 ? [`  最近 14 天异常重启 ${restarts.days14} 次${restarts.last ? `，最近一次 ${localStamp(restarts.last.at, app.config.timezone, { short: true })}：${restarts.last.reason.slice(0, 80)}` : ""}`] : []),
    ...[postgresTextStatusLine(app), walLine].filter((s): s is string => !!s),
    "  走势和明细：网页 数据 → omem 自己 → 服务状态，或 omem diag",
  ];
}
