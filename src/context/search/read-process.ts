import { fork, type ChildProcess } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { SQLInputValue } from "node:sqlite";
import type { App } from "../../core/app.ts";
import { dbBackend } from "../../core/db.ts";
import { databaseTarget } from "../../kernel/db/database.ts";
import { rssOf } from "../../kernel/base/diagnostics/memory-watch.ts";
import type { Origins } from "../../kernel/base/message-origins.ts";
import type { Config } from "../../core/config.ts";
import { vectorChanges, type VectorChange } from "./vectors/vectors.ts";
import { onnxThreads } from "./local-models.ts";
import { searchPhases, searchStage } from "./trace.ts";
import type { BrowserContextJob } from "./browser/browser-context-worker.ts";

export type ReadJob =
  | { op: "tool-latency" }
  | { op: "sandbox-assets"; scope: import("../../kernel/agent/sandbox/sandbox-assets.ts").SandboxScope }
  | { op: "text-query"; kind: import("./text-index.ts").TextKind; args: import("./text-index.ts").TextQuery; stage: string }
  | { op: "ask-vectors"; vector: Float32Array; options: import("./asks/ask-vectors.ts").AskVectorOptions }
  | { op: "memory-vectors"; vector: Float32Array; sql: string; params: SQLInputValue[]; threshold: number; limit: number; exclude?: Set<string>; passiveAt?: string }
  | BrowserContextJob
  | { op: "sql"; sql: string; params: SQLInputValue[]; stage?: string }
  | ({ op: "scan-lines"; sql: string; params: SQLInputValue[]; stage?: string } & import("./scan-lines.ts").ScanLinesJob)
  | { op: "watch-origins"; runId: string; granted?: readonly string[] }
  | { op: "prepare"; spaces?: string[] }
  | { op: "vector"; query: string; spaces?: string[]; limit: number; config: Pick<Config, "embeddings">; vector?: Float32Array; entryOriginals?: string[]; excludeSources?: import("../../kernel/modules/context-classes.ts").ClassRule[] }
  | { op: "embed"; texts: string[]; kind: "query" | "passage"; config: Pick<Config, "embeddings"> }
  | { op: "rerank"; query: string; passages: string[]; config: Pick<Config, "rerank">; timeoutMs: number; partial?: boolean };
type VectorStats = { spaces: number; vectors: number; bytes: number };
type Reply = { id: number; result?: unknown; error?: string; timeout?: boolean; phases?: Parameters<typeof searchPhases>[0]; stats?: VectorStats };
export class SearchTimeout extends Error {
  constructor() { super("检索通道超时"); this.name = "SearchTimeout"; }
}

/** A reusable read-only process; queue time counts towards the deadline. No shell or HTTP. */
export class ReadProcess {
  private child: ChildProcess | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private seq = 0;
  // Replaced on stop so queued work for the killed child cannot start its replacement.
  private queue = { waiting: 0 };
  private active: { id: number; reject: (e: Error) => void } | null = null;
  private unlisten: (() => void) | null = null;
  stats = { spaces: 0, vectors: 0, bytes: 0 };
  /** The SQLite file, or a JSON DatabaseTarget for PostgreSQL (the process opens its own connection). */
  readonly path: string;
  /** Idle time before the process exits, and whether a timed-out request kills it. */
  private idleMs: number;
  private killOnTimeout: boolean;
  /** With killOnTimeout off: a request that still has not answered this long after its timeout has hung, and the process is stopped. */
  private hungMs: number;
  constructor(path: string, opts: { idleMs?: number; killOnTimeout?: boolean; hungMs?: number } = {}) {
    this.path = path;
    this.idleMs = opts.idleMs ?? 300_000;
    this.killOnTimeout = opts.killOnTimeout ?? true;
    this.hungMs = opts.hungMs ?? 0;
  }

  private start() {
    if (this.child?.connected) return this.child;
    this.unlisten?.(); this.unlisten = null;
    const file = new URL(import.meta.url.endsWith(".ts") ? "./read-worker.ts" : "./read-worker.js", import.meta.url);
    const child = fork(fileURLToPath(file), [this.path, String(this.idleMs)], { serialization: "advanced", execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
    this.child = child;
    child.on("error", () => { if (this.child === child) this.active?.reject(new Error("检索进程无法启动")); });
    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      // Not stopped by us (stop() lets go of the child first) and not its own idle exit: it died.
      if (code !== 0) readCrashes.push({ at: Date.now(), why: signal ?? `exit ${code}` });
      this.active?.reject(new Error("检索进程已退出"));
      this.child = null;
      this.unlisten?.(); this.unlisten = null;
      this.stats = { spaces: 0, vectors: 0, bytes: 0 };
    });
    child.unref(); child.channel?.unref();
    return child;
  }

  private listenForVectorChanges(child: ChildProcess) {
    if (this.unlisten) return;
    const invalidate = (change: VectorChange) => {
      if (child.connected) child.send({ op: "invalidate", change }, () => {});
    };
    vectorChanges.on("change", invalidate);
    this.unlisten = () => vectorChanges.off("change", invalidate);
  }

  get pending() { return this.queue.waiting + (this.active ? 1 : 0); }

  async request<T>(job: ReadJob, budgetMs = 5000): Promise<T> {
    const id = ++this.seq;
    const queue = this.queue;
    queue.waiting++;
    let waiting = true;
    const dequeue = () => {
      if (!waiting) return;
      waiting = false;
      queue.waiting--;
    };
    const deadline = Date.now() + budgetMs;
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        dequeue();
        // A request still running is abandoned and the process stopped, unless its work is worth
        // finishing (loading vectors: killing it threw a 20-second load away, and the next search
        // started over and timed out again; loading the reranking model takes about as long as the
        // turn before a chat answer waits, so there every such turn started over).
        const abandon = () => {
          if (this.active?.id !== id) return;
          this.active.reject(new SearchTimeout());
          this.stop();
        };
        if (this.killOnTimeout) abandon();
        else if (this.hungMs && this.active?.id === id) setTimeout(abandon, this.hungMs).unref();
        reject(new SearchTimeout());
      }, budgetMs);
    });
    const work = this.tail.then(() => {
      dequeue();
      if (queue !== this.queue) throw new SearchTimeout();
      if (Date.now() >= deadline) throw new SearchTimeout();
      const child = this.start();
      if (job.op === "vector" || job.op === "prepare") this.listenForVectorChanges(child);
      return new Promise<Reply>((resolve, reject) => {
        const finish = (e?: Error, value?: Reply) => {
          child.off("message", message);
          if (this.active?.id === id) this.active = null;
          if (e) reject(e); else resolve(value!);
        };
        const message = (m: Reply) => {
          if (m.id !== id) return;
          if (m.stats) this.stats = m.stats;
          finish(m.timeout ? new SearchTimeout() : m.error ? new Error(m.error) : undefined, m);
        };
        this.active = { id, reject: (e) => finish(e) };
        child.on("message", message);
        child.send({ id, job, deadline }, (e) => { if (e) finish(new Error("检索进程通信失败")); });
      });
    });
    this.tail = work.catch(() => {});
    try {
      const reply = await Promise.race([work, timeout]);
      if (reply.phases) searchPhases(reply.phases);
      return reply.result as T;
    }
    finally { clearTimeout(timer!); }
  }

  /** The process id while it runs. */
  get pid() { return this.child?.connected ? this.child.pid ?? null : null; }

  stop() {
    this.queue = { waiting: 0 };
    this.active?.reject(new Error("检索进程已停止"));
    this.child?.kill("SIGKILL");
    this.child = null;
    this.unlisten?.(); this.unlisten = null;
    this.stats = { spaces: 0, vectors: 0, bytes: 0 };
  }
}

type Lane = "sql" | "vector" | "rerank" | "embedding" | "sandbox" | "documents" | "diagnostics";
const cpus = availableParallelism();
// SQLite readers can run in parallel. Limit local reranking to two model instances and keep one
// copy of the vector matrices and one background embedding worker.
// Document imports and sandbox startup must not queue each other or interactive text queries.
const laneSizes = { sql: Math.min(4, Math.max(2, Math.floor(cpus / 16))), rerank: 2, vector: 1, embedding: 1, sandbox: 1, documents: 1, diagnostics: 1 };

class ReadPool {
  private readonly workers: ReadProcess[] = [];
  private closed = false;
  private readonly target: string;
  private readonly lane: Lane;

  constructor(target: string, lane: Lane) {
    this.target = target;
    this.lane = lane;
  }

  async request<T>(job: ReadJob, budgetMs?: number): Promise<T> {
    if (this.closed) throw new SearchTimeout();
    const size = laneSizes[this.lane];
    let worker = this.workers.find(w => w.pending === 0 && w.pid !== null) ?? this.workers.find(w => w.pending === 0);
    if (!worker && this.workers.length < size) {
      // Diagnostic reports are infrequent. Release the memory used to aggregate a day of events early.
      // A reranking request stops by itself at the first batch past its deadline (rerank.ts); ten minutes leave room for a first download.
      const options = this.lane === "vector" ? { idleMs: 30 * 60_000, killOnTimeout: false }
        : this.lane === "rerank" ? { killOnTimeout: false, hungMs: 10 * 60_000 }
        : this.lane === "diagnostics" ? { idleMs: 30_000 } : {};
      worker = new ReadProcess(this.target, options);
      this.workers.push(worker);
    }
    worker ??= this.workers.reduce((shortest, next) => next.pending < shortest.pending ? next : shortest);
    if (this.lane === "rerank" && job.op === "rerank" && job.config.rerank.threads === 0) {
      job = { ...job, config: { rerank: { ...job.config.rerank, threads: onnxThreads(0, size) } } };
    }
    return worker.request<T>(job, budgetMs);
  }

  get pids() { return this.workers.flatMap(w => w.pid ?? []); }

  get stats() {
    const total: VectorStats = { spaces: 0, vectors: 0, bytes: 0 };
    for (const worker of this.workers) {
      if (worker.pid === null) continue;
      const { stats } = worker;
      total.spaces += stats.spaces;
      total.vectors += stats.vectors;
      total.bytes += stats.bytes;
    }
    return total;
  }

  stop() {
    this.closed = true;
    for (const worker of this.workers) worker.stop();
  }
}

const readers = new WeakMap<App, Map<Lane, ReadPool>>();
export function readProcess(app: App, lane: Lane = "sql") {
  let lanes = readers.get(app);
  if (!lanes) {
    readers.set(app, lanes = new Map());
    app.events.once("close", () => closeReadProcess(app));
  }
  let reader = lanes.get(lane);
  if (!reader) {
    const target = dbBackend(app.db) === "postgres" ? JSON.stringify(databaseTarget(app)) : join(app.home, "omem.db");
    lanes.set(lane, reader = new ReadPool(target, lane));
  }
  return reader;
}
export function closeReadProcess(app: App) { for (const reader of readers.get(app)?.values() ?? []) reader.stop(); readers.delete(app); }
/** Search processes that died on their own (a crash, the OOM killer), for core/health.ts; it takes them. */
export const readCrashes: { at: number; why: string }[] = [];
/** The search processes running now, by lane. */
export function readProcessPids(app: App): { lane: string; pid: number }[] {
  return [...(readers.get(app) ?? [])].flatMap(([lane, reader]) => reader.pids.map(pid => ({ lane, pid })));
}
export function readProcessStats(app: App) {
  return Object.fromEntries([...(readers.get(app) ?? [])].map(([lane, reader]) => {
    const pids = reader.pids;
    const samples = pids.map(rssOf).filter(mb => mb !== null);
    return [lane, { ...reader.stats, pids, rssMb: samples.length ? samples.reduce((a, b) => a + b, 0) : pids.length ? null : 0 }];
  }));
}

/** Without a grant filter the caller gets all known input spaces, to persist with derived material. */
export function readWatchOrigins(app: App, runId: string, granted?: readonly string[], timeoutMs?: number) {
  return readProcess(app).request<Origins | undefined>({ op: "watch-origins", runId, granted }, timeoutMs).catch(() => null);
}

export async function searchRows<T>(app: App, stage: string, sql: string, ...params: SQLInputValue[]): Promise<T[]> {
  try { return await searchStage(stage, () => readProcess(app).request<T[]>({ op: "sql", sql, params, stage })); }
  catch (e) { if ((e as Error).name === "SearchTimeout") return []; throw e; }
}
