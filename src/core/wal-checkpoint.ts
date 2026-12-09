import { Worker } from "node:worker_threads";
import type { App } from "./app.ts";
import { dbBackend, noteWalBytes, sqliteFilePath, walFileBytes } from "./db.ts";
import type { WalWorkerData, WalWorkerMessage } from "./wal-checkpoint-worker.ts";

/**
 * SQLite WAL checkpoints off the main thread. By default SQLite checkpoints inside the commit that
 * pushes the WAL past 1000 pages, on whichever connection made it: here that is the service's main
 * thread, and with the search processes' long reads holding the WAL back, one commit could end up
 * copying tens of MB and stall every request for seconds. So a worker thread with a connection of
 * its own checkpoints every few seconds (core/wal-checkpoint-worker.ts), and the main connection's
 * automatic checkpoint (core/db.ts openDb, wal_autocheckpoint) is raised to a fallback that only
 * fires when the worker is not keeping up or not running: the WAL stays bounded either way.
 *
 * The worker is restarted when it dies; after `maxFailures` exits in a row with no checkpoint in
 * between, it is left off and the fallback does the work (one warning). SQLite only: PostgreSQL and
 * in-memory databases start nothing.
 */

export type WalCheckpointOptions = Omit<WalWorkerData, "path"> & {
  /** Wait before starting a dead worker again (times the failures in a row). */
  restartMs: number;
  /** Exits in a row without a checkpoint after which the worker stays off. */
  maxFailures: number;
};
const MB = 2 ** 20;
export const WAL_CHECKPOINT_DEFAULTS: WalCheckpointOptions = {
  intervalMs: 5_000,
  fastMs: 1_000,
  fastBytes: 16 * MB,
  truncateEveryMs: 10 * 60_000,
  // The main connection's journal_size_limit (core/db.ts): a WAL above it is worth emptying.
  truncateBytes: 64 * MB,
  busyTimeoutMs: 50,
  restartMs: 2_000,
  maxFailures: 5,
};

export type WalCheckpointStatus = {
  startedAt: string;
  running: boolean;
  /** The worker stays off: only the main connection's automatic checkpoint keeps the WAL bounded. */
  fallback: boolean;
  restarts: number;
  /** Worker exits since the last checkpoint. */
  failures: number;
  /** The last checkpoint the worker finished (passive or truncate). */
  last: { at: string; mode: "passive" | "truncate"; ms: number; busy: number; log: number; checkpointed: number; walBytes: number } | null;
  /** The last passive checkpoint that ran (busy or not: passive never waits). */
  lastOkAt: string | null;
  lastTruncate: { at: string; busy: number } | null;
  lastError: { at: string; message: string } | null;
};

type State = {
  opts: WalCheckpointOptions;
  path: string;
  worker: Worker | null;
  restartTimer: ReturnType<typeof setTimeout> | null;
  stopping: boolean;
  status: WalCheckpointStatus;
  onClose: () => void;
};
const states = new WeakMap<App, State>();

const workerUrl = () => new URL(`./wal-checkpoint-worker.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url);

/** Start the checkpointer for the service's database (idempotent). Stops with the app's database. */
export function startWalCheckpoints(app: App, options: Partial<WalCheckpointOptions> = {}): () => Promise<void> {
  const stop = () => stopWalCheckpoints(app);
  // Closed already (the service stopping while this was being imported): its "close" has been and gone.
  if (states.has(app) || !app.db.isOpen) return stop;
  const path = dbBackend(app.db) === "sqlite" ? sqliteFilePath(app.db) : null;
  if (!path) return stop;
  const state: State = {
    opts: { ...WAL_CHECKPOINT_DEFAULTS, ...options }, path, worker: null, restartTimer: null, stopping: false,
    status: { startedAt: new Date().toISOString(), running: false, fallback: false, restarts: 0, failures: 0, last: null, lastOkAt: null, lastTruncate: null, lastError: null },
    onClose: () => { void stopWalCheckpoints(app); },
  };
  states.set(app, state);
  app.events.once("close", state.onClose);
  spawn(app, state);
  return stop;
}

function spawn(app: App, state: State) {
  const o = state.opts;
  const workerData: WalWorkerData = { path: state.path, intervalMs: o.intervalMs, fastMs: o.fastMs, fastBytes: o.fastBytes, truncateEveryMs: o.truncateEveryMs, truncateBytes: o.truncateBytes, busyTimeoutMs: o.busyTimeoutMs };
  const worker = new Worker(workerUrl(), { workerData });
  // Never what keeps the process (or a test run) alive.
  worker.unref();
  state.worker = worker;
  state.status.running = true;
  worker.on("message", (m: WalWorkerMessage) => {
    const s = state.status;
    if (m.type === "error") { s.lastError = { at: m.at, message: m.message }; return; }
    s.failures = 0;
    s.last = { at: m.at, mode: m.mode, ms: m.ms, busy: m.busy, log: m.log, checkpointed: m.checkpointed, walBytes: m.walBytes };
    if (m.mode === "passive") s.lastOkAt = m.at;
    else s.lastTruncate = { at: m.at, busy: m.busy };
    if (app.db.isOpen) noteWalBytes(app.db, m.walBytes, Date.parse(m.at));
  });
  worker.on("error", (error) => { state.status.lastError = { at: new Date().toISOString(), message: error.message }; });
  worker.on("exit", (code) => {
    if (state.worker === worker) state.worker = null;
    state.status.running = false;
    if (state.stopping) return;
    const s = state.status;
    s.failures++;
    if (s.failures >= state.opts.maxFailures) {
      s.fallback = true;
      console.warn(`[omem] 后台 WAL 检查点线程连续退出 ${s.failures} 次（最近一次退出码 ${code}${s.lastError ? `：${s.lastError.message}` : ""}），不再重启；之后只靠主连接的自动检查点（wal_autocheckpoint）限制 WAL 大小`);
      return;
    }
    const wait = state.opts.restartMs * s.failures;
    console.warn(`[omem] 后台 WAL 检查点线程退出了（退出码 ${code}${s.lastError ? `：${s.lastError.message}` : ""}），${Math.round(wait / 1000)} 秒后重启`);
    state.restartTimer = setTimeout(() => {
      state.restartTimer = null;
      if (state.stopping) return;
      s.restarts++;
      spawn(app, state);
    }, wait);
    state.restartTimer.unref();
  });
}

/** Stop the worker: it closes its connection and ends; terminated if it has not within a second. */
export async function stopWalCheckpoints(app: App): Promise<void> {
  const state = states.get(app);
  if (!state) return;
  states.delete(app);
  state.stopping = true;
  app.events.off("close", state.onClose);
  if (state.restartTimer) clearTimeout(state.restartTimer);
  const worker = state.worker;
  if (!worker) return;
  await new Promise<void>((resolve) => {
    const kill = setTimeout(() => { void worker.terminate().finally(resolve); }, 1000);
    kill.unref();
    worker.once("exit", () => { clearTimeout(kill); resolve(); });
    worker.postMessage("stop");
  });
}

export function walCheckpointStatus(app: App): WalCheckpointStatus | null {
  const state = states.get(app);
  return state ? { ...state.status } : null;
}

/** Tests: the running worker thread. */
export function walCheckpointWorkerForTests(app: App): Worker | null {
  return states.get(app)?.worker ?? null;
}

/** The WAL this large is a problem on its own: every read walks it, and its next checkpoint is long. */
export const WAL_BAD_BYTES = 256 * MB;
/** The checkpointer this long without a checkpoint: the WAL only has the fallback. */
export const WAL_CHECKPOINT_STALE_MS = 5 * 60_000;

/** For core/health.ts: the WAL's size, the checkpointer's state (this process's), and a warning when either is off. */
export function walHealth(app: App, now = Date.now()) {
  const path = sqliteFilePath(app.db);
  if (!path) return null;
  const bytes = walFileBytes(path);
  const checkpointer = walCheckpointStatus(app);
  const warns: string[] = [];
  if (bytes > WAL_BAD_BYTES) warns.push(`WAL 文件有 ${Math.round(bytes / MB)} MB，超过 ${WAL_BAD_BYTES / MB} MB`);
  if (checkpointer) {
    const since = checkpointer.lastOkAt ?? checkpointer.startedAt;
    if (now - Date.parse(since) > WAL_CHECKPOINT_STALE_MS)
      warns.push(`后台检查点 ${Math.round((now - Date.parse(since)) / 60_000)} 分钟没有成功${checkpointer.fallback ? "（线程已停，只靠主连接的自动检查点）" : ""}`);
  }
  return { walBytes: bytes, walMb: Math.round(bytes / MB * 10) / 10, checkpointer, warn: warns.length ? warns.join("；") : null };
}
