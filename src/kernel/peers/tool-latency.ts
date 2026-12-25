import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";

/** Above this p90 a tool call is slow enough that agents give up on omem and work around it. */
export const SLOW_TOOL_MS = 30_000;

/** Concurrent reports share one read. Cache only a successful summary, never the individual events. */
const TOOL_LATENCY_REUSE_MS = 10 * 60_000;
type Summary = Awaited<ReturnType<typeof toolLatency>>;
const toolLatencyCache = new WeakMap<App, { at: number; value: Summary }>();
const pending = new WeakMap<App, Promise<Summary>>();
export async function toolLatencyCached(app: App, read: () => Promise<Summary>) {
  const hit = toolLatencyCache.get(app);
  if (hit && Date.now() - hit.at < TOOL_LATENCY_REUSE_MS) return { ...hit.value, cachedAt: new Date(hit.at).toISOString() };
  const current = pending.get(app);
  if (current) return current;
  const request = read();
  pending.set(app, request);
  try {
    const value = await request;
    toolLatencyCache.set(app, { at: Date.now(), value });
    return value;
  } finally { pending.delete(app); }
}

/** Tool calls in runs of the last `hours`, overall and by tool (at least five calls each). */
export async function toolLatency(app: Pick<App, "db">, hours = 24) {
  const since = new Date(Date.now() - hours * 3600_000).toISOString();
  const name = (t: string | null) => (t ?? "?").replace(/^omem_call\s*→\s*/, "").replace(/^omem\s*·\s*/, "").replace(/^Tool:\s*omem\//, "").replace(/^mcp[._]omem[._]/, "").replace(/^mcp__\w+__/, "").split(/[\s(:：]/)[0].slice(0, 60) || "?";
  const events = (await all<{ run_id: string; type: string; title: string | null; ms: number }>(
    app.db,
    `select e.run_id, e.type, coalesce(json_extract(e.data, '$.name'), json_extract(e.data, '$.title')) title, json_extract(e.data, '$.ms') ms from run_events e
      where e.run_id in (select id from runs where created_at > ?) and e.type in ('tool', 'tool-call') and instr(e.data, '"ms":') > 0`,
    since,
  )).filter((r) => typeof r.ms === "number");
  // The host's completed call is authoritative; keep native file/shell tools from the same run.
  const host = new Set(events.filter((r) => r.type === "tool-call").map((r) => `${r.run_id}:${name(r.title)}`));
  const rows = events.filter((r) => r.type === "tool-call" || !host.has(`${r.run_id}:${name(r.title)}`));
  const pct = (xs: number[], p: number) => (xs.length ? xs[Math.min(xs.length - 1, Math.floor(p * xs.length))] : 0);
  const all_ = rows.map((r) => r.ms).sort((a, b) => a - b);
  const byTool = new Map<string, number[]>();
  // omem tools show as "omem · <name>" or "mcp__omem__<name>"; others by their title's first words.
  for (const r of rows) {
    const key = name(r.title);
    const list = byTool.get(key);
    if (list) list.push(r.ms); else byTool.set(key, [r.ms]);
  }
  const slowest = [...byTool]
    .filter(([, xs]) => xs.length >= 5)
    .map(([tool, xs]) => {
      xs.sort((a, b) => a - b);
      return { tool, n: xs.length, p90Ms: pct(xs, 0.9), maxMs: xs.at(-1)! };
    })
    .sort((a, b) => b.p90Ms - a.p90Ms)
    .slice(0, 5);
  const p90 = pct(all_, 0.9);
  return {
    hours,
    n: all_.length,
    p50Ms: pct(all_, 0.5),
    p90Ms: p90,
    maxMs: all_.at(-1) ?? 0,
    slowest,
    ...(p90 > SLOW_TOOL_MS ? { warning: `最近 ${hours} 小时工具调用的 p90 是 ${Math.round(p90 / 1000)} 秒，超过 ${SLOW_TOOL_MS / 1000} 秒：多半在排队（看 runsRunning 和存量整理），Agent 会绕开 omem 改读本地副本` } : {}),
  };
}
