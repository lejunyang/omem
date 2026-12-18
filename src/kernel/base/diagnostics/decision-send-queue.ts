import { Worker } from "node:worker_threads";
import type { App } from "../../../core/app.ts";
import { dbBackend, sqliteFilePath } from "../../../core/db.ts";
import { databaseTarget } from "../../db/database.ts";
import type { DecisionSample } from "./decision-send-store.ts";
import type { DecisionSendBatch, DecisionSendReceipt, DecisionSendTarget } from "./decision-send-worker.ts";

export const DECISION_SEND_PENDING_MAX = 512;
const BATCH_MAX = 32;
const FLUSH_MS = 30;
const BACKOFF_MS = 1000;
const WARN_MS = 600_000;
type Loss = { sends: number; updates: number; cleanups: number };
type State = {
  target: DecisionSendTarget | undefined;
  pending: Map<string, DecisionSample>;
  pruneAt?: number;
  worker?: Worker;
  timer?: ReturnType<typeof setTimeout>;
  flight?: DecisionSendBatch;
  stopped?: boolean;
  stop?: Promise<void>;
  loss: Loss;
  warnedAt?: number;
  reported: number;
};
const states = new WeakMap<App, State>();
const ended = new WeakSet<App>();

function stateFor(app: App) {
  if (ended.has(app)) return;
  let state = states.get(app);
  if (state || !app.db.isOpen) return state;
  const path = sqliteFilePath(app.db);
  const target: DecisionSendTarget | undefined = dbBackend(app.db) === "postgres" ? { ...databaseTarget(app), backend: "postgres" }
    : path ? { backend: "sqlite", path } : undefined;
  state = { target, pending: new Map(), loss: { sends: 0, updates: 0, cleanups: 0 }, reported: 0 };
  states.set(app, state);
  app.events.once("close", () => { void stopDecisionSendQueue(app); });
  return state;
}

function schedule(state: State, ms = FLUSH_MS) {
  if (state.timer || state.stopped) return;
  state.timer = setTimeout(() => { state.timer = undefined; pump(state); }, ms);
  state.timer.unref();
}
function warnLoss(state: State) {
  const { sends, updates, cleanups } = state.loss, total = sends + updates + cleanups;
  const now = Date.now();
  if (total <= state.reported || (state.warnedAt !== undefined && now - state.warnedAt < WARN_MS)) return;
  state.reported = total; state.warnedAt = now;
  console.warn(`[omem] 决策计量未写入（本进程累计）：发送 ${sends} 条，状态更新 ${updates} 条，清理 ${cleanups} 次；不影响决策请求。`);
}
function take(state: State) {
  const batch: DecisionSendBatch = { samples: [], pruneAt: state.pruneAt };
  state.pruneAt = undefined;
  for (const [key, sample] of state.pending) {
    batch.samples.push(sample);
    state.pending.delete(key);
    if (batch.samples.length >= BATCH_MAX) break;
  }
  return batch;
}
function lost(state: State, batch: DecisionSendBatch, receipt?: DecisionSendReceipt) {
  if (!receipt?.written) for (const sample of batch.samples) state.loss[sample.insert ? "sends" : "updates"]++;
  if (batch.pruneAt !== undefined && !receipt?.pruned) state.loss.cleanups++;
}
function spawn(state: State) {
  const url = new URL(`./decision-send-worker.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url);
  const worker = new Worker(url, { workerData: state.target });
  state.worker = worker;
  const died = () => {
    if (state.worker !== worker) return;
    state.worker = undefined;
    if (state.flight) { lost(state, state.flight); state.flight = undefined; }
    if (!state.stopped) schedule(state, BACKOFF_MS);
  };
  worker.on("message", (receipt: DecisionSendReceipt) => {
    const flight = state.flight;
    if (state.worker !== worker || !flight) return;
    state.flight = undefined;
    lost(state, flight, receipt);
    if (!state.stopped) schedule(state);
  });
  worker.on("error", died);
  worker.on("exit", died);
  worker.unref();
  return worker;
}
function pump(state: State) {
  if (state.stopped) return;
  warnLoss(state);
  if (state.flight || (!state.pending.size && state.pruneAt === undefined)) return;
  const batch = take(state);
  try {
    const worker = state.worker ?? spawn(state);
    state.flight = batch;
    worker.postMessage(batch);
  } catch {
    state.flight = undefined;
    lost(state, batch);
    const worker = state.worker; state.worker = undefined;
    if (worker) void worker.terminate().catch(() => {});
    schedule(state, BACKOFF_MS);
  }
}

/** Called on the transport callbacks: no opens, queries, worker launches or logs here. */
export function enqueueDecisionSample(app: App, sample: DecisionSample): boolean {
  const state = stateFor(app);
  if (!state?.target || state.stopped) return false;
  const older = state.pending.get(sample.key);
  if ((!older && state.pending.size >= DECISION_SEND_PENDING_MAX) || sample.detail.length > 2048) {
    state.loss[sample.insert ? "sends" : "updates"]++;
    schedule(state);
    return false;
  }
  state.pending.set(sample.key, older?.insert ? { ...sample, at: older.at, insert: true } : sample);
  schedule(state);
  return true;
}

export function enqueueDecisionCleanup(app: App, at = Date.now()) {
  const state = stateFor(app);
  if (!state?.target || state.stopped) return;
  state.pruneAt = at;
  schedule(state);
}

/** Process-only health, with no payloads or identities. Loss counts also surface in the service log. */
export function decisionSendQueueStatus(app: App) {
  const state = states.get(app);
  return { pending: (state?.pending.size ?? 0) + (state?.flight?.samples.length ?? 0), ...(state?.loss ?? { sends: 0, updates: 0, cleanups: 0 }) };
}

export async function stopDecisionSendQueue(app: App) {
  ended.add(app);
  const state = states.get(app);
  if (!state) return;
  if (state.stopped) return state.stop;
  state.stopped = true;
  if (state.timer) clearTimeout(state.timer);
  state.pending.clear();
  state.flight = undefined;
  const worker = state.worker; state.worker = undefined;
  if (!worker) return;
  // A normal close retires both connections; an unresponsive writer won't hold shutdown.
  return state.stop = new Promise<void>(resolve => {
    const done = () => { clearTimeout(timeout); resolve(); };
    const timeout = setTimeout(() => { void worker.terminate().then(done, done); }, 750);
    worker.once("exit", done);
    try { worker.postMessage("close"); } catch { void worker.terminate().then(done, done); }
  });
}
