import { threadWatch, type Spent } from "../../db/threads.ts";
import { turnWatch, type TurnSeen } from "../../db/turn.ts";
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

export function startDbWatch() {
  threadWatch.spent = query;
  turnWatch.seen = turn;
  turnWatch.again = (write) => { const name = sqlName(write); again.set(name, (again.get(name) ?? 0) + 1); if (again.size > 200) again.delete(again.keys().next().value!); };
}
const rounded = (w: ReturnType<typeof fresh>) => Object.fromEntries(Object.entries(w).map(([k, v]) => [k, Math.round(v)])) as ReturnType<typeof fresh>;
/** For diag: since the last health window, and the slowest queries since start. */
export const dbStats = () => ({ ...rounded(window), slowest: [...slow].map(([name, s]) => ({ name, ...s })).sort((a, b) => b.totalMs - a.totalMs).slice(0, 15),
  startedOver: [...again].map(([write, n]) => ({ write, n })).sort((a, b) => b.n - a.n).slice(0, 10) });
/** The figures since the last call (health.ts, every few minutes). */
export function takeDbWindow() { const w = rounded(window); window = fresh(); return w; }
/** Tests. */
export function resetDbStats() { window = fresh(); slow.clear(); again.clear(); said.clear(); }
