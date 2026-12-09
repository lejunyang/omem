import { parentPort, workerData } from "node:worker_threads";
import { openSqliteFile, walFileBytes } from "./db.ts";
import { sqliteCheckpoint } from "./sqlite-file.ts";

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
  /** …or this often while the WAL is bigger than `fastBytes`. */
  fastMs: number;
  fastBytes: number;
  /** A truncate checkpoint at most this often, and only while the WAL is bigger than `truncateBytes`. */
  truncateEveryMs: number;
  truncateBytes: number;
  /** How long a truncate checkpoint may wait for readers and writers before it gives up (busy). */
  busyTimeoutMs: number;
};
export type WalWorkerMessage =
  | { type: "checkpoint"; mode: "passive" | "truncate"; at: string; ms: number; busy: number; log: number; checkpointed: number; walBytes: number }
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
  let walBytes = before;
  try {
    const result = sqliteCheckpoint(db, mode);
    walBytes = walFileBytes(data.path);
    port.postMessage({ type: "checkpoint", mode, at: new Date().toISOString(), ms: Math.round(performance.now() - start), ...result, walBytes } satisfies WalWorkerMessage);
  } catch (error) {
    port.postMessage({ type: "error", mode, at: new Date().toISOString(), message: (error as Error).message } satisfies WalWorkerMessage);
  }
  timer = setTimeout(tick, walBytes > data.fastBytes ? data.fastMs : data.intervalMs);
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
