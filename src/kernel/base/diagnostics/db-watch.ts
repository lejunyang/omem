import { threadWatch, type Spent } from "../../db/threads.ts";
import { heldTurn, turnWatch, type TurnSeen } from "../../db/turn.ts";
import { sqlName } from "./loop-monitor.ts";

/**
 * Where time goes at the database now that its queries run on threads (kernel/db/threads.ts): a slow one no longer
 * stops the main thread, so nothing in loop-monitor.ts tells of it. Four things take time:
 *
 * - a query that takes long keeps its thread;
 * - with every thread busy, the next one waits for a free one;
 * - a turn (kernel/db/turn.ts) whose queries take long keeps every other writer waiting;
 * - what only shows something starts over when it comes to a write (dbRead): what writes each time should have a turn of its own.
 *
 * Each is counted for diag and the hourly health figures, and said in the log when it is long.
 */
const SLOW_MS = 200, LONG_MS = 3000;
/** The same query or turn is written down once in this time. */
const AGAIN_MS = 10 * 60_000;

type Slow = { n: number; totalMs: number; maxMs: number; lastAt: string };
const fresh = () => ({ queries: 0, workMs: 0, slow: 0, waitMs: 0, maxWaitMs: 0, turns: 0, turnWaitMs: 0, maxTurnWaitMs: 0, maxTurnMs: 0 });
let window = fresh();
const slow = new Map<string, Slow>(), again = new Map<string, number>(), said = new Map<string, number>();

function say(name: string, text: string) {
  const now = performance.now();
  if (now - (said.get(name) ?? -Infinity) < AGAIN_MS) return;
  if (said.size > 500) said.clear();
  said.set(name, now);
  console.warn(`[omem] ${text}`);
}
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} 秒`;
const LANES = { read: "读", write: "写", scan: "逐行读" } as const;

function query(s: Spent) {
  const waited = Math.max(0, s.line) + Math.max(0, s.thread);
  window.queries++;
  window.workMs += s.work;
  window.waitMs += waited;
  window.maxWaitMs = Math.max(window.maxWaitMs, waited);
  if (s.work < SLOW_MS) return;
  window.slow++;
  const name = sqlName(s.sql), of = slow.get(name) ?? { n: 0, totalMs: 0, maxMs: 0, lastAt: "" };
  slow.set(name, { n: of.n + 1, totalMs: of.totalMs + Math.round(s.work), maxMs: Math.max(of.maxMs, Math.round(s.work)), lastAt: new Date().toISOString() });
  if (slow.size > 300) for (const [k] of [...slow].sort((a, b) => a[1].totalMs - b[1].totalMs).slice(0, 100)) slow.delete(k);
  if (s.work >= LONG_MS) say(name, `一条查询跑了 ${seconds(s.work)}（${LANES[s.lane]}线程，主线程没有停）：${name}`);
}
function turn(t: TurnSeen) {
  window.turns++;
  window.turnWaitMs += t.waited;
  window.maxTurnWaitMs = Math.max(window.maxTurnWaitMs, t.waited);
  window.maxTurnMs = Math.max(window.maxTurnMs, t.held);
  if (t.held >= LONG_MS) say(`turn ${sqlName(t.last)}`, `有一段连着查库占了 ${seconds(t.held)}，别的写都在等它；最后在跑：${sqlName(t.last)}；起头的：${startedBy(t.from)}`);
}

/** The first places in our own code above the turn itself, without the folder it is installed in. */
function startedBy(stack = "") {
  const at = [...stack.matchAll(/(?:at (?:async )?([\w.$<>]+) \(?)?[^()\n]*?[\\/]((?:src|plugins)[\\/][^():\n]+):(\d+):\d+/g)].map((m) => `${m[1] ? m[1] + " " : ""}${m[2].replaceAll("\\", "/")}:${m[3]}`);
  return at.filter((x) => !/src\/kernel\/db\//.test(x)).slice(0, 3).join(" ← ") || "不清楚";
}

// A diagnostic HTTP request can itself be queued. Keep the warning independent of
// the request path and the database. The first sample requests a single call site.
const REPORT_MS = 10_000, REPEAT_MS = 30_000;
let monitor: NodeJS.Timeout | undefined;
let lastSince = -1, nextAt = 0;
function holding(current = heldTurn(REPORT_MS)) {
  if (!current) return;
  const { from, site, since: _since, ...counts } = current;
  return { ...counts, entry: startedBy(from), ...(site ? { sample: startedBy(site) } : {}) };
}
function reportHolding() {
  const t = heldTurn(REPORT_MS, true);
  if (!t || t.since === lastSince && t.heldMs < nextAt) return;
  lastSince = t.since;
  nextAt = t.heldMs + REPEAT_MS;
  const h = holding(t)!;
  console.warn(`[omem] 连续占用数据库 ${seconds(h.heldMs)}，发起 ${h.started} 次，返回 ${h.settled} 次，排队 ${h.waiting}，最近 ${h.latest}，${h.transaction ? "事务中" : "无事务"}，入口 ${h.entry}${h.sample ? "，采样位置 " + h.sample : ""}`);
}

export function startDbWatch() {
  monitor ??= setInterval(reportHolding, REPORT_MS / 2).unref();
  threadWatch.spent = query;
  turnWatch.seen = turn;
  turnWatch.again = (write) => { const name = sqlName(write); again.set(name, (again.get(name) ?? 0) + 1); if (again.size > 200) again.delete(again.keys().next().value!); };
}
const rounded = (w: ReturnType<typeof fresh>) => Object.fromEntries(Object.entries(w).map(([k, v]) => [k, Math.round(v)])) as ReturnType<typeof fresh>;
/** For diag: since the last health window, and the slowest queries since start. */
export const dbStats = () => ({ ...rounded(window), holding: holding(), slowest: [...slow].map(([name, s]) => ({ name, ...s })).sort((a, b) => b.totalMs - a.totalMs).slice(0, 15),
  startedOver: [...again].map(([write, n]) => ({ write, n })).sort((a, b) => b.n - a.n).slice(0, 10) });
/** The figures since the last call (health.ts, every few minutes). */
export function takeDbWindow() { const w = rounded(window); window = fresh(); return w; }
/** Tests. */
export function resetDbStats() {
  clearInterval(monitor);
  monitor = undefined;
  lastSince = -1;
  nextAt = 0;
  window = fresh(); slow.clear(); again.clear(); said.clear();
}
