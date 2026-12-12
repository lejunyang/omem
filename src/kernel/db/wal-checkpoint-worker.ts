import { parentPort, workerData } from "node:worker_threads";
import { openSqliteFile, walFileBytes, walFrameBytes } from "../../core/db.ts";
import { sqliteCheckpoint } from "../../core/sqlite-file.ts";

/**
 * The WAL checkpointer's thread (started by core/wal-checkpoint.ts). Its own connection to the
 * service's database file, used for checkpoints only: no migrations, no application SQL. A
 * checkpoint copies the WAL's pages into the database file and syncs it; done here, the main
 * thread's commits no longer pay for it.
 */
export type WalWorkerData = {
  path: string;
  /** Passive checkpoint this often… */
  intervalMs: number;
  /** …or this often while more than `fastBytes` of the WAL is in use. */
  fastMs: number;
  fastBytes: number;
  /** A truncate checkpoint at most this often, and only while the WAL file is bigger than `truncateBytes`. */
  truncateEveryMs: number;
  truncateBytes: number;
  /** How long a truncate checkpoint may wait for readers and writers before it gives up (busy). */
  busyTimeoutMs: number;
};
export type WalWorkerMessage =
  /** `walBytes`: the file's size; `usedBytes`: the frames in it (`log`); `pendingBytes`: those not yet copied back. */
  | { type: "checkpoint"; mode: "passive" | "truncate"; at: string; ms: number; busy: number; log: number; checkpointed: number; walBytes: number; usedBytes: number; pendingBytes: number }
  | { type: "error"; mode: "passive" | "truncate"; at: string; message: string };

const data = workerData as WalWorkerData;
const port = parentPort!;
const db = openSqliteFile(data.path, { timeout: data.busyTimeoutMs });
let lastTruncate = Date.now();
let timer: ReturnType<typeof setTimeout> | null = null;

function tick() {
  timer = null;
  const before = walFileBytes(data.path);
  // Truncate waits for every reader and blocks new writers while it waits: only now and then, only
  // when the WAL has grown past its limit, and with a short busy timeout (busy = it is skipped).
  const mode = before > data.truncateBytes && Date.now() - lastTruncate >= data.truncateEveryMs ? "truncate" : "passive";
  if (mode === "truncate") lastTruncate = Date.now();
  const start = performance.now();
  // The file keeps its size between resets (journal_size_limit): how much of it is in use is what counts.
  let usedBytes = before;
  try {
    const result = sqliteCheckpoint(db, mode);
    const walBytes = walFileBytes(data.path);
    const frame = walFrameBytes(data.path) ?? 0;
    // `log` is -1 when the database is not in WAL mode.
    usedBytes = Math.max(0, result.log) * frame;
    const pendingBytes = Math.max(0, result.log - Math.max(0, result.checkpointed)) * frame;
    port.postMessage({ type: "checkpoint", mode, at: new Date().toISOString(), ms: Math.round(performance.now() - start), ...result, walBytes, usedBytes, pendingBytes } satisfies WalWorkerMessage);
  } catch (error) {
    port.postMessage({ type: "error", mode, at: new Date().toISOString(), message: (error as Error).message } satisfies WalWorkerMessage);
  }
  timer = setTimeout(tick, usedBytes > data.fastBytes ? data.fastMs : data.intervalMs);
}

port.on("message", (message: unknown) => {
  if (message !== "stop") return;
  if (timer) clearTimeout(timer);
  timer = null;
  db.close();
  // Nothing left to wait for: the thread ends on its own (exit code 0).
  port.close();
});

tick();
