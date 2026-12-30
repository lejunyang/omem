import { recordIncident } from "../../kernel/base/diagnostics/incidents.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { App } from "../../core/app.ts";
import { addRunEvent } from "../../kernel/agent/run/runs.ts";

export const searchRun = new AsyncLocalStorage<string>();
type Stage = { ms: number; rows?: number; status: "ok" | "timeout" | "error" };
export type Selection = {
  inspected: number; merged: number; capped: number; beforeLimit: number; returned: number;
  /** We stopped at the rerank window. Never infer absence beyond it. */
  windowFull: boolean;
};
export type SearchTrace = { id: string; query: string; queryHash: string; spaces: number | "all"; totalMs: number; stages: Record<string, Stage>; partial: boolean; selection?: Selection };
const current = new AsyncLocalStorage<SearchTrace>();
const recent = new WeakMap<App, SearchTrace[]>();

export async function searchStage<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const start = performance.now();
  const trace = current.getStore();
  try {
    const result = await fn();
    if (trace) trace.stages[name] = { ms: Math.round(performance.now() - start), status: "ok", ...(Array.isArray(result) ? { rows: result.length } : {}) };
    return result;
  } catch (e) {
    if (trace) {
      const status = (e as Error).name === "SearchTimeout" ? "timeout" : "error";
      trace.stages[name] = { ms: Math.round(performance.now() - start), status };
      trace.partial = true;
    }
    throw e;
  }
}

/** Worker phase times exclude its IPC/queue wait, kept separately by searchStage. */
export function searchPhases(phases: Record<string, Stage>) {
  const trace = current.getStore();
  if (trace) Object.assign(trace.stages, phases);
}

/** A search this long (or one with a lane that did not finish) is slow: logged, and counted apart. */
export const SLOW_SEARCH_MS = 3000;

/** Searches since the last `takeSearchWindow` (core/health.ts): all of them, the slow ones, and where the slow ones spent their time. */
type Window = { n: number; slow: number; partial: number; ms: number; maxMs: number; stages: Map<string, { n: number; ms: number }> };
const freshWindow = (): Window => ({ n: 0, slow: 0, partial: 0, ms: 0, maxMs: 0, stages: new Map() });
let window = freshWindow();
function count(trace: SearchTrace) {
  window.n++;
  window.ms += trace.totalMs;
  window.maxMs = Math.max(window.maxMs, trace.totalMs);
  if (trace.partial) window.partial++;
  if (trace.totalMs <= SLOW_SEARCH_MS && !trace.partial) return;
  window.slow++;
  for (const [name, stage] of Object.entries(trace.stages)) {
    const s = window.stages.get(name) ?? { n: 0, ms: 0 };
    s.n++;
    s.ms += stage.ms;
    window.stages.set(name, s);
  }
}
export function takeSearchWindow() {
  const w = window;
  window = freshWindow();
  return { n: w.n, slow: w.slow, partial: w.partial, ms: w.ms, maxMs: w.maxMs, stages: [...w.stages].map(([name, v]) => ({ name, ...v })) };
}

/** Counts start after the visibility checks, without keeping additional references or text. */
export function recordSelection(selection: Selection) {
  const trace = current.getStore();
  if (trace) trace.selection = selection;
}

export type TraceOptions = { observe?: (trace: SearchTrace) => void; isolated?: boolean };
export async function traceSearch<T>(app: App, query: string, spaces: string[] | undefined, fn: () => Promise<T>, options: TraceOptions = {}): Promise<T> {
  const trace: SearchTrace = { id: randomUUID(), query: query.slice(0, 160), queryHash: createHash("sha256").update(query).digest("hex").slice(0, 16), spaces: spaces?.length ?? "all", totalMs: 0, stages: {}, partial: false };
  const started = performance.now();
  try { return await current.run(trace, fn); }
  finally {
    trace.totalMs = Math.round(performance.now() - started);
    if (Object.values(trace.stages).some(stage => stage.status !== "ok")) trace.partial = true;
    options.observe?.(trace);
    if (!options.isolated) await publish(app, trace, spaces);
  }
}

async function publish(app: App, trace: SearchTrace, spaces: string[] | undefined) {
  const list = recent.get(app) ?? [];
  list.push(trace);
  if (list.length > 30) list.shift();
  recent.set(app, list);
  const runId = searchRun.getStore();
  for (const [stage, result] of Object.entries(trace.stages)) if (result.status !== "ok") {
    trace.partial = true;
    await recordIncident(app, { area: "search", code: `stage-${result.status}`, severity: "error", runId,
      spaceId: spaces?.length === 1 ? spaces[0] : undefined, message: `检索阶段 ${stage}：${result.status}`, fingerprint: stage,
      detail: { stage, ms: result.ms, queryHash: trace.queryHash } });
  }
  if (runId) await addRunEvent(app, runId, "search", trace);
  count(trace);
  if (trace.totalMs > SLOW_SEARCH_MS || trace.partial) console.warn(`[omem] 检索 ${trace.queryHash} 用了 ${trace.totalMs} ms${trace.partial ? "（部分通道未完成）" : ""}：${JSON.stringify(trace.stages)}`);
}

export function searchLatency(app: App) {
  return (recent.get(app) ?? []).map(({ query: _, ...trace }) => trace);
}
