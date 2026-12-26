import { monitorEventLoopDelay, performance, PerformanceObserver, type IntervalHistogram } from "node:perf_hooks";

/**
 * Who held the main thread. Every HTTP request, tool call, schedule, Agent reply and timer runs on
 * one event loop; a synchronous step that takes seconds (a big SQLite query, a `spawnSync` git, a
 * large JSON) stops all of them at once, and the symptom shows up somewhere else (a share page that
 * will not open, a tool call that "hangs"). A timer notices the gap; the names come from
 *
 * - spans: synchronous steps that time themselves (`syncSpan`, and the helpers that already go
 *   through one place: `all/one/run` in core/db.ts, `git()` in core/git.ts). One `performance.now()`
 *   before and after; only steps of `SPAN_MS` or more are kept.
 * - marks: what started running (`mark`: an HTTP route, a tool, a schedule). A stall that no span
 *   covers names what began just before it.
 *
 * Both are kept in small rings. What a stall adds up to is counted apart (`Parts`): most of the time the thread is
 * held goes to steps too short to be kept one by one, hundreds of small queries in a row above all.
 */

const TICK_MS = 100;
const SPAN_MS = 100;
let stallMs = 500;

type Span = { name: string; ms: number; end: number; detail?: string };
type Mark = { label: string; t: number };
/**
 * Where a stretch of the main thread's time went: queries and git, whatever their length, and collecting garbage
 * (part of it falls inside the other two). `cpu`: how long the thread really ran; the rest it waited for the disk, a
 * child process or its turn on a busy machine. Null where the runtime does not tell one thread's share.
 */
export type Parts = { sqlMs: number; sqlN: number; gitMs: number; gcMs: number; cpuMs: number | null };
export type Stall = { at: string; ms: number; spans: { name: string; ms: number; detail?: string }[]; started: string[]; parts: Parts; repeated?: { name: string; n: number; ms: number } };

const spans: Span[] = [];
const marks: Mark[] = [];
const stalls: Stall[] = [];
const byName = new Map<string, { n: number; totalMs: number; maxMs: number; lastAt: string }>();
/**
 * Stalls since the last `takeLoopWindow` (core/health.ts writes them away every few minutes): how
 * many, how long, and under which name. A stall is named by its slowest timed step, else by what
 * started just before it, else it is "没有计时的同步步骤".
 */
type Window = { stalls: number; stallMs: number; maxMs: number; long: number; sources: Map<string, { n: number; ms: number }>; parts: Parts; all: Parts };
const noParts = (): Parts => ({ sqlMs: 0, sqlN: 0, gitMs: 0, gcMs: 0, cpuMs: null });
const freshWindow = (): Window => ({ stalls: 0, stallMs: 0, maxMs: 0, long: 0, sources: new Map(), parts: noParts(), all: noParts() });
let window = freshWindow();
let windowSince = "";
/** A stall this long counts as a long one: the owner notices it as the page or the bot not answering. */
export const LONG_STALL_MS = 3000;
export const UNTIMED = "没有计时的同步步骤";
/** A stall with no slow step of its own whose time went, by half or more, to one of these. */
export const MANY_QUERIES = "一条接一条的短查询", GARBAGE = "垃圾回收", WAITING = "主线程在等（磁盘、子进程或 CPU）";
/** Since the last tick: what `Parts` adds up, and the queries by their text. */
let since = noParts();
const queries = new Map<string, { n: number; ms: number }>();
let gc: PerformanceObserver | null = null;
let cpuAt = 0;
// Node 23.9+; the whole process's time would count the garbage collector's helpers and the thread pool.
const threadCpu = (process as { threadCpuUsage?: () => { user: number; system: number } }).threadCpuUsage?.bind(process);
const cpuNow = () => { const c = threadCpu!(); return (c.user + c.system) / 1000; };
const addParts = (to: Parts, p: Parts) => {
  to.sqlMs += p.sqlMs; to.sqlN += p.sqlN; to.gitMs += p.gitMs; to.gcMs += p.gcMs;
  if (p.cpuMs !== null) to.cpuMs = (to.cpuMs ?? 0) + p.cpuMs;
};
const rounded = (p: Parts): Parts => ({ sqlMs: Math.round(p.sqlMs), sqlN: p.sqlN, gitMs: Math.round(p.gitMs), gcMs: Math.round(p.gcMs), cpuMs: p.cpuMs === null ? null : Math.round(p.cpuMs) });
let histogram: IntervalHistogram | null = null;
let timer: NodeJS.Timeout | null = null;
let startedAt = "";
let maxLagMs = 0;

const push = <T>(ring: T[], item: T, keep: number) => {
  ring.push(item);
  if (ring.length > keep) ring.shift();
};

/** Something started on the main thread (cheap: a label and a timestamp in a ring). */
export function mark(label: string) {
  push(marks, { label: label.slice(0, 120), t: performance.now() }, 64);
}

/**
 * A synchronous step finished `ms` after `start` (performance.now()); kept when slow. `detail` is
 * shown with the step in the stall line (e.g. the SQLite WAL size around a slow write) but is not
 * part of its name, so the same step still adds up under one name in diag and health.
 */
export function noteSync(name: string, start: number, detail?: string) {
  const end = performance.now();
  const ms = end - start;
  if (name.startsWith("sql ")) {
    since.sqlMs += ms;
    since.sqlN++;
    const q = queries.get(name);
    if (q) { q.n++; q.ms += ms; } else queries.set(name, { n: 1, ms });
  } else if (name.startsWith("git ")) since.gitMs += ms;
  if (ms < SPAN_MS) return;
  const label = name.replace(/\s+/g, " ").trim().slice(0, 160);
  push(spans, { name: label, ms: Math.round(ms), end, ...(detail && { detail }) }, 64);
  const s = byName.get(label) ?? { n: 0, totalMs: 0, maxMs: 0, lastAt: "" };
  s.n++;
  s.totalMs += Math.round(ms);
  s.maxMs = Math.max(s.maxMs, Math.round(ms));
  s.lastAt = new Date().toISOString();
  byName.set(label, s);
  if (byName.size > 300) {
    // Keep the heaviest names; a long tail of one-off queries is not what diag is for.
    const keep = [...byName].sort((a, b) => b[1].totalMs - a[1].totalMs).slice(0, 200);
    byName.clear();
    for (const [k, v] of keep) byName.set(k, v);
  }
}

/** Run a synchronous step under a name; slow ones are reported with any stall they cause. */
export async function syncSpan<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await fn();
  } finally {
    noteSync(name, start);
  }
}

/** SQL text as a span name: one line, literals kept (they are parameters anyway), shortened. */
export function sqlName(sql: string) {
  return "sql " + sql.replace(/\s+/g, " ").trim().slice(0, 120);
}

function schedule() {
  const expected = performance.now() + TICK_MS;
  timer = setTimeout(() => tick(expected), TICK_MS);
  timer.unref();
}

function tick(expected: number) {
  const now = performance.now();
  const lag = now - expected;
  if (lag > maxLagMs) maxLagMs = lag;
  // Collections of this stretch whose notice has not been delivered yet: the loop was held until now.
  for (const e of gc?.takeRecords() ?? []) since.gcMs += e.duration;
  if (threadCpu) { const c = cpuNow(); since.cpuMs = c - cpuAt; cpuAt = c; }
  const parts = since;
  addParts(window.all, parts);
  since = noParts();
  if (lag >= stallMs) {
    const from = expected - TICK_MS;
    const during = spans.filter((s) => s.end > from).sort((a, b) => b.ms - a.ms).slice(0, 3).map(({ name, ms, detail }) => ({ name, ms, ...(detail && { detail }) }));
    const started = [...new Set(marks.filter((m) => m.t > from).map((m) => m.label))].slice(-5);
    const top = [...queries].sort((a, b) => b[1].ms - a[1].ms)[0];
    const repeated = top && top[1].n > 1 && top[1].ms >= lag / 10 ? { name: top[0], n: top[1].n, ms: Math.round(top[1].ms) } : undefined;
    const stall: Stall = { at: new Date().toISOString(), ms: Math.round(lag), spans: during, started, parts: rounded(parts), ...(repeated && { repeated }) };
    push(stalls, stall, 30);
    addParts(window.parts, parts);
    // The stretch is the lag and the tick before it; the thread ran for less than half of the lag: it was waiting.
    const mostly = parts.sqlMs >= lag / 2 ? MANY_QUERIES : parts.gcMs >= lag / 2 ? GARBAGE : parts.cpuMs !== null && parts.cpuMs < lag / 2 && parts.gitMs < lag / 2 ? WAITING : null;
    const source = during[0]?.name ?? mostly ?? (started.length ? `${UNTIMED}（期间开始：${started[0]}）` : UNTIMED);
    window.stalls++;
    window.stallMs += stall.ms;
    window.maxMs = Math.max(window.maxMs, stall.ms);
    if (stall.ms >= LONG_STALL_MS) window.long++;
    const src = window.sources.get(source) ?? { n: 0, ms: 0 };
    src.n++;
    src.ms += stall.ms;
    window.sources.set(source, src);
    if (window.sources.size > 200) {
      const keep = [...window.sources].sort((a, b) => b[1].ms - a[1].ms).slice(0, 100);
      window.sources = new Map(keep);
    }
    const who = during.length ? during.map((s) => `${s.name}（${s.ms} ms${s.detail ? `，${s.detail}` : ""}）`).join("；") : mostly ?? UNTIMED;
    console.warn(`[omem] 事件循环卡了 ${stall.ms} ms：${who}；${partsText(stall)}${started.length ? `；期间开始的：${started.join("、")}` : ""}`);
  }
  if (queries.size) queries.clear();
  schedule();
}

/** “合计：查询 340 ms（215 条），…”: what the stall adds up to, for the log line. */
function partsText({ parts: p, repeated }: Stall) {
  const of = [`查询 ${p.sqlMs} ms（${p.sqlN} 条${repeated ? `，其中 ${repeated.n} 条是 ${repeated.name.slice(0, 90)}，${repeated.ms} ms` : ""}）`,
    ...(p.gitMs ? [`git ${p.gitMs} ms`] : []), ...(p.gcMs ? [`垃圾回收 ${p.gcMs} ms`] : []), ...(p.cpuMs === null ? [] : [`主线程实际运行 ${p.cpuMs} ms`])];
  return `合计：${of.join("，")}`;
}

/** Start watching (idempotent). `thresholdMs`: a gap this long is logged. */
export function startLoopMonitor(opts: { thresholdMs?: number } = {}) {
  if (opts.thresholdMs) stallMs = opts.thresholdMs;
  if (timer) return;
  startedAt = new Date().toISOString();
  histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  gc = new PerformanceObserver((list) => { for (const e of list.getEntries()) since.gcMs += e.duration; });
  gc.observe({ entryTypes: ["gc"] });
  if (threadCpu) cpuAt = cpuNow();
  since = noParts();
  queries.clear();
  schedule();
}

export function stopLoopMonitor() {
  if (timer) clearTimeout(timer);
  timer = null;
  histogram?.disable();
  histogram = null;
  gc?.disconnect();
  gc = null;
}

/** For diag: the loop's delay since start, recent stalls with their names, and the slowest synchronous steps. */
export function loopStats() {
  const h = histogram;
  const ms = (ns: number) => Math.round(ns / 1e6);
  return {
    since: startedAt || null,
    thresholdMs: stallMs,
    // Since the last health window (core/health.ts starts it over every few minutes), else since start.
    delay: h ? { since: windowSince || startedAt, p50Ms: ms(h.percentile(50)), p99Ms: ms(h.percentile(99)), maxMs: ms(h.max) } : null,
    maxLagMs: Math.round(maxLagMs),
    // Since the last health window: what the stalls add up to, and the main thread's whole time.
    parts: { stalls: rounded(window.parts), all: rounded(window.all) },
    stalls: [...stalls].reverse(),
    slowestSync: [...byName].map(([name, s]) => ({ name, ...s })).sort((a, b) => b.maxMs - a.maxMs).slice(0, 15),
    heaviestSync: [...byName].map(([name, s]) => ({ name, ...s })).sort((a, b) => b.totalMs - a.totalMs).slice(0, 10),
  };
}

/**
 * The stalls since the last call and the loop's delay over the same time (p99 of the histogram, which
 * starts over), then a new window. For core/health.ts.
 */
export function takeLoopWindow() {
  const w = window;
  window = freshWindow();
  windowSince = new Date().toISOString();
  const h = histogram;
  const p99Ms = h && h.count ? Math.round(h.percentile(99) / 1e6) : null;
  h?.reset();
  return {
    stalls: w.stalls, stallMs: w.stallMs, maxMs: w.maxMs, long: w.long, p99Ms, parts: rounded(w.parts), all: rounded(w.all),
    sources: [...w.sources].map(([name, v]) => ({ name, ...v })).sort((a, b) => b.ms - a.ms).slice(0, 20),
  };
}

/** Run a step started by a timer or an event under a name: marked as started, and timed when slow. */
export async function timed<T>(name: string, fn: () => T): Promise<T> {
  mark(name);
  return syncSpan(name, fn);
}

/** Tests. */
export function resetLoopStats() {
  window = freshWindow();
  spans.length = 0;
  marks.length = 0;
  stalls.length = 0;
  byName.clear();
  queries.clear();
  since = noParts();
  maxLagMs = 0;
}
