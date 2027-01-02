import { fork, type ChildProcess } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { SQLInputValue } from "node:sqlite";
import type { App } from "../../core/app.ts";
import { dbBackend } from "../../core/db.ts";
import { databaseTarget, type DatabaseTarget } from "../../kernel/db/database.ts";
import { selectedBackend } from "../../kernel/db/sql-driver/open.ts";
import { rssOf } from "../../kernel/base/diagnostics/memory-watch.ts";
import type { Origins } from "../../kernel/base/message-origins.ts";
import type { Config } from "../../core/config.ts";
import { vectorChanges, type VectorChange } from "./vectors/vectors.ts";
import { onnxThreads } from "./local-models.ts";
import { searchPhases, searchStage } from "./trace.ts";
import type { BrowserContextJob } from "./browser/browser-context-worker.ts";

export type ReadJob =
  | { op: "tool-latency" }
  | { op: "sandbox-assets"; scope: import("../../kernel/agent/sandbox/sandbox-assets.ts").SandboxScope; folder: import("../../kernel/agent/sandbox/sandbox-assets.ts").AssetFolder }
  | { op: "text-query"; kind: import("./text-index.ts").TextKind; args: import("./text-index.ts").TextQuery; stage: string }
  | { op: "near-rows"; vector: Float32Array; query: import("./rows/near.ts").NearQuery; idleAt?: string }
  | { op: "near-passages"; vector: Float32Array; sources: readonly string[] }
  | BrowserContextJob
  | { op: "sql"; sql: string; params: SQLInputValue[]; stage?: string }
  | { op: "peer-sql"; sql: string; limit: number }
  | ({ op: "scan-lines"; sql: string; params: SQLInputValue[]; stage?: string } & import("./scan-lines.ts").ScanLinesJob)
  | { op: "watch-origins"; runId: string; granted?: readonly string[] }
  | { op: "prepare"; spaces?: string[] }
  | { op: "vector"; query: string; spaces?: string[]; limit: number; config: Pick<Config, "embeddings">; vector?: Float32Array; entryOriginals?: string[]; skip?: import("./context-off.ts").SkipRule[] }
  | { op: "embed"; texts: string[]; kind: "query" | "passage"; config: Pick<Config, "embeddings"> }
  | { op: "rerank"; query: string; passages: string[]; config: Pick<Config, "rerank">; timeoutMs: number; partial?: boolean }
  | { op: "rerank-load"; config: Pick<Config, "rerank"> };
/** What the process keeps in memory: passages (vectors/vectors.ts), the rows other things are found by (rows/held.ts), and what both take. */
type VectorStats = { spaces: number; vectors: number; rows: number; bytes: number };
const NOTHING_KEPT: VectorStats = { spaces: 0, vectors: 0, rows: 0, bytes: 0 };
type Reply = { id: number; ready?: boolean; result?: unknown; error?: string; timeout?: boolean; phases?: Parameters<typeof searchPhases>[0]; stats?: VectorStats };
export class SearchTimeout extends Error {
  constructor() { super("检索通道超时"); this.name = "SearchTimeout"; }
}
/** The process itself failed, whatever it was asked. */
export class ReadProcessGone extends Error {}

/** What a query gets when its caller names no limit, counted from the moment the process takes work. OMEM_READ_WAIT_MS: for tests on a busy machine. */
const QUERY_MS = Number(process.env.OMEM_READ_WAIT_MS) || 5000;
/** How long such a query waits for the process to start, and when a process that is still not up has hung. */
const START_MS = 15_000, START_HUNG_MS = 60_000;

/** A reusable read-only process; queue time counts towards the deadline. No shell or HTTP. */
export class ReadProcess {
  private child: ChildProcess | null = null;
  /** The process has opened the database and takes work. */
  private up = false;
  /** Requests waiting for that. */
  private onUp = new Set<() => void>();
  private tail: Promise<unknown> = Promise.resolve();
  private seq = 0;
  // Replaced on stop so queued work for the killed child cannot start its replacement.
  private queue = { waiting: 0 };
  private active: { id: number; since: number; reject: (e: Error) => void } | null = null;
  private unlisten: (() => void) | null = null;
  stats = NOTHING_KEPT;
  /** Reranking: the model loaded in the process now (rerankKey). */
  model: string | null = null;
  private kept = false;
  /** Times in a row it died or could not load its model, and when it may be started ahead of a question again. */
  private setbacks = 0;
  retryAt = 0;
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
    // MySQL 在服务器上按任务期限中止查询，保留进程里已载入的向量。
    this.killOnTimeout = opts.killOnTimeout ?? !(path.startsWith("{") && selectedBackend(JSON.parse(path) as DatabaseTarget) === "mysql");
    this.hungMs = opts.hungMs ?? 0;
  }

  private start() {
    if (this.child?.connected) return this.child;
    this.unlisten?.(); this.unlisten = null;
    const file = new URL(import.meta.url.endsWith(".ts") ? "./read-worker.ts" : "./read-worker.js", import.meta.url);
    const child = fork(fileURLToPath(file), [this.path, String(this.idleMs)], { serialization: "advanced", execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
    this.child = child;
    this.up = false;
    const hung = setTimeout(() => {
      if (this.child !== child) return;
      readCrashes.push({ at: Date.now(), why: `${START_HUNG_MS / 1000} 秒还没有启动完` });
      this.setback();
      this.active?.reject(new SearchTimeout());
      this.stop();
    }, START_HUNG_MS);
    hung.unref();
    const ready = (m: Reply) => {
      if (!m.ready) return;
      child.off("message", ready);
      clearTimeout(hung);
      if (this.child !== child) return;
      this.up = true;
      for (const go of [...this.onUp]) go();
    };
    child.on("message", ready);
    child.on("exit", () => clearTimeout(hung));
    child.on("error", () => { if (this.child === child) this.active?.reject(new ReadProcessGone("检索进程无法启动")); });
    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      // Not stopped by us (stop() lets go of the child first) and not its own idle exit: it died.
      if (code !== 0) {
        readCrashes.push({ at: Date.now(), why: signal ?? `exit ${code}` });
        this.setback();
      }
      this.active?.reject(new ReadProcessGone("检索进程已退出"));
      this.child = null;
      this.up = false;
      this.model = null;
      this.unlisten?.(); this.unlisten = null;
      this.stats = NOTHING_KEPT;
    });
    child.unref(); child.channel?.unref();
    if (this.kept) child.send({ op: "keep", on: true }, () => {});
    return child;
  }

  /** Whether the process stays when it has nothing to do, instead of exiting after its idle time. */
  keep(on: boolean) {
    if (this.kept === on) return;
    this.kept = on;
    if (this.child?.connected) this.child.send({ op: "keep", on }, () => {});
  }

  /** Waits 1, 2, 4… up to 30 minutes: a model that does not fit in memory must not be loaded over and over. */
  setback() {
    // It ran for an hour after the last one was over: counted from the start again.
    if (this.retryAt && Date.now() - this.retryAt > 60 * 60_000) this.setbacks = 0;
    this.retryAt = Date.now() + Math.min(30, 2 ** this.setbacks++) * 60_000;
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
  /** When it began what it is doing now. */
  get busySince() { return this.active?.since ?? Infinity; }

  /** Starts the process ahead of the first question. */
  warm() { this.start(); }

  /**
   * With `budgetMs` the caller waits that long and no longer. Without it, starting the process is not taken out of
   * the query's time: on a busy machine the start alone outlasted it, and the search came back as if nothing matched.
   */
  async request<T>(job: ReadJob, budgetMs?: number): Promise<T> {
    const id = ++this.seq;
    const queue = this.queue;
    queue.waiting++;
    let waiting = true;
    const dequeue = () => {
      if (!waiting) return;
      waiting = false;
      queue.waiting--;
    };
    // Not Date: the clock may be set, and tests hold it still.
    let deadline = 0, timer: ReturnType<typeof setTimeout>;
    const left = () => deadline - performance.now();
    let expire!: () => void;
    const arm = (ms: number) => { clearTimeout(timer); deadline = performance.now() + ms; timer = setTimeout(expire, ms); };
    const timeout = new Promise<never>((_, reject) => {
      expire = () => {
        dequeue();
        // A request still running is abandoned and the process stopped, unless its work is worth
        // finishing (loading vectors: killing it threw a 20-second load away, and the next search
        // started over and timed out again; loading the reranking model takes about as long as the
        // turn before a chat answer waits, so there every such turn started over).
        const abandon = () => {
          if (this.active?.id !== id) return;
          // Still starting: it has not seen this request, and the next one needs it as much.
          const starting = !this.up;
          this.active.reject(new SearchTimeout());
          if (!starting) this.stop();
        };
        if (this.killOnTimeout) abandon();
        else if (this.hungMs && this.active?.id === id) setTimeout(abandon, this.hungMs).unref();
        reject(new SearchTimeout());
      };
    });
    const counted = () => arm(QUERY_MS);
    if (budgetMs !== undefined) arm(budgetMs);
    else if (this.up) counted();
    else { arm(START_MS); this.onUp.add(counted); }
    const work = this.tail.then(() => {
      dequeue();
      if (queue !== this.queue) throw new SearchTimeout();
      if (left() <= 0) throw new SearchTimeout();
      const child = this.start();
      if (job.op === "vector" || job.op === "near-rows" || job.op === "prepare") this.listenForVectorChanges(child);
      return new Promise<Reply>((resolve, reject) => {
        // What is left of the time in whole milliseconds, not when it ends: the process counts from when the message arrives.
        const send = () => child.send({ id, job, left: Math.round(left()) }, (e) => { if (e) finish(new ReadProcessGone("检索进程通信失败")); });
        const finish = (e?: Error, value?: Reply) => {
          child.off("message", message);
          this.onUp.delete(send);
          if (this.active?.id === id) this.active = null;
          if (e) reject(e); else resolve(value!);
        };
        const message = (m: Reply) => {
          if (m.id !== id) return;
          if (m.stats) this.stats = m.stats;
          finish(m.timeout ? new SearchTimeout() : m.error ? new Error(m.error) : undefined, m);
        };
        this.active = { id, since: performance.now(), reject: (e) => finish(e) };
        child.on("message", message);
        // Sent once it is up, so that a request given up meanwhile is not run.
        if (this.up) send(); else this.onUp.add(send);
      });
    });
    this.tail = work.catch(() => {});
    try {
      const reply = await Promise.race([work, timeout]);
      if (reply.phases) searchPhases(reply.phases);
      return reply.result as T;
    }
    finally { clearTimeout(timer!); this.onUp.delete(counted); }
  }

  /** Whether it takes work right away. */
  get ready() { return this.up && !!this.child?.connected; }

  /** The process id while it runs. */
  get pid() { return this.child?.connected ? this.child.pid ?? null : null; }

  stop() {
    this.queue = { waiting: 0 };
    this.active?.reject(new ReadProcessGone("检索进程已停止"));
    this.child?.kill("SIGKILL");
    this.child = null;
    this.up = false;
    this.model = null;
    this.unlisten?.(); this.unlisten = null;
    this.stats = NOTHING_KEPT;
  }
}

type Lane = "sql" | "vector" | "rerank" | "embedding" | "sandbox" | "documents" | "diagnostics" | "background" | "peer-sql";
const cpus = availableParallelism();
// SQLite readers can run in parallel. Keep one copy of the vector matrices and one background
// embedding worker. Reranking takes its number from the settings (rerank.processes).
// Document imports and sandbox startup must not queue each other or interactive text queries. Upkeep over
// whole tables (background) and a query typed on another device (peer-sql) take minutes at worst: each has
// its own, since a request past its deadline stops the process with everything queued behind it.
const laneSizes = { sql: Math.min(4, Math.max(2, Math.floor(cpus / 16))), vector: 1, embedding: 1, sandbox: 1, documents: 1, diagnostics: 1, background: 2, "peer-sql": 1 };
/** How long loading the reranking model may take before it counts as failed; the first load can be a download. */
const RERANK_LOAD_MS = 10 * 60_000;
/** What a loaded reranking model depends on: with another key it is loaded again. */
export const rerankKey = (c: Config["rerank"]) => `${c.model}|${c.threads}|${c.maxTokens}`;
/** The settings as a process gets them: threads 0 becomes its share of the cores. */
const perProcess = (c: Config["rerank"]) => c.threads ? c : { ...c, threads: onnxThreads(0, c.processes) };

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
    if (job.op === "rerank") job = { ...job, config: { rerank: perProcess(job.config.rerank) } };
    const size = job.op === "rerank" ? job.config.rerank.processes : this.lane === "rerank" ? 1 : laneSizes[this.lane];
    const free = this.workers.filter(w => w.pending === 0);
    let worker = free.find(w => w.model !== null) ?? free.find(w => w.ready) ?? free.find(w => w.pid !== null) ?? free[0];
    if (!worker && this.workers.length < size) worker = this.add();
    // As many wait for either: behind the query that began last. One that has run for long is likely to run on until its
    // deadline. Not so scoring, which takes about as long each time.
    const late = this.lane !== "rerank";
    worker ??= this.workers.reduce((a, b) => b.pending < a.pending || late && b.pending === a.pending && b.busySince > a.busySince ? b : a);
    const result = await worker.request<T>(job, budgetMs);
    // Scored: the model is in there now, whether or not this pool loaded it ahead.
    if (job.op === "rerank" && result) worker.model = rerankKey(job.config.rerank);
    return result;
  }

  /** Starts all of this lane's processes: a search sends several queries at once. */
  warm() {
    if (this.lane === "rerank") return;
    while (this.workers.length < laneSizes[this.lane]) this.add();
    for (const worker of this.workers) worker.warm();
  }

  private add() {
    // Diagnostic reports, upkeep and queries from other devices are infrequent. Release the memory they took early.
    // A reranking request stops by itself at the first batch past its deadline (rerank.ts); ten minutes leave room for a first download.
    const options = this.lane === "vector" ? { idleMs: 30 * 60_000, killOnTimeout: false }
      : this.lane === "rerank" ? { killOnTimeout: false, hungMs: 10 * 60_000 }
      : this.lane === "diagnostics" || this.lane === "background" || this.lane === "peer-sql" ? { idleMs: 30_000 } : {};
    const worker = new ReadProcess(this.target, options);
    this.workers.push(worker);
    return worker;
  }

  /**
   * The reranking processes as the settings want them: those over the number stop, and with `keep` the missing ones
   * start and load the model, one after the other, and stay. A process that is scoring is left alone until the next
   * call. Throws the first load that failed, after trying the others.
   */
  async fitRerank(settings: Config["rerank"], keep: boolean) {
    const cfg = perProcess(settings), key = rerankKey(cfg);
    // The ones with nothing loaded go first.
    const spare = this.workers.filter(w => w.pending === 0).sort((x, y) => Number(!!x.model) - Number(!!y.model));
    for (const extra of spare.slice(0, Math.max(0, this.workers.length - cfg.processes))) {
      extra.stop();
      this.workers.splice(this.workers.indexOf(extra), 1);
    }
    for (const worker of this.workers) worker.keep(keep);
    if (!keep) return;
    let failed: unknown;
    for (let i = 0; i < cfg.processes && !this.closed; i++) {
      const worker = this.workers[i] ?? this.add();
      worker.keep(true);
      if (worker.pending || worker.model === key || Date.now() < worker.retryAt) continue;
      // Another model or thread count: a fresh process is sure to give the old copy's memory back.
      if (worker.model) worker.stop();
      try {
        await worker.request({ op: "rerank-load", config: { rerank: cfg } }, RERANK_LOAD_MS);
        worker.model = key;
      } catch (e) {
        if (this.closed) return;
        // A process that died has counted this itself.
        if (Date.now() >= worker.retryAt) worker.setback();
        failed ??= e;
      }
    }
    if (failed) throw failed;
  }

  /** Reranking processes with the model as set in memory, busy or not. */
  ready(settings: Config["rerank"]) {
    const key = rerankKey(perProcess(settings));
    return this.workers.filter(w => w.pid !== null && w.model === key).length;
  }

  /** Processes with the reranking model in memory. */
  get loaded() { return this.workers.filter(w => w.pid !== null && w.model !== null).length; }

  get pids() { return this.workers.flatMap(w => w.pid ?? []); }

  get stats() {
    const total = { ...NOTHING_KEPT };
    for (const worker of this.workers) {
      if (worker.pid === null) continue;
      const { stats } = worker;
      total.spaces += stats.spaces;
      total.vectors += stats.vectors;
      total.rows += stats.rows;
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
    const target = dbBackend(app.db) !== "sqlite" ? JSON.stringify(databaseTarget(app)) : join(app.home, "omem.db");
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

/** For the settings page: reranking processes with the model in memory, and what they all take (null where it cannot be read). */
export function rerankProcesses(app: App) {
  const pool = readers.get(app)?.get("rerank");
  const sizes = (pool?.pids ?? []).map(rssOf).filter(mb => mb !== null);
  return { loaded: pool?.loaded ?? 0, rssMb: sizes.length ? sizes.reduce((a, b) => a + b, 0) : null };
}

/** Without a grant filter the caller gets all known input spaces, to persist with derived material. */
export function readWatchOrigins(app: App, runId: string, granted?: readonly string[], timeoutMs?: number) {
  return readProcess(app).request<Origins | undefined>({ op: "watch-origins", runId, granted }, timeoutMs).catch(() => null);
}

/** How long an upkeep query may take, waiting included. Nobody waits for its answer; past it the job fails and runs again at its next time. */
export const BACKGROUND_MS = 5 * 60_000;
/**
 * A query over a whole table that no one is waiting for on the spot (nightly write-ups, hourly upkeep, counts for
 * a report), in a process of its own: on the main thread every request, message and timer stops until the disk
 * has answered. It sees what is committed, so never call it for rows the caller has just written in a transaction.
 */
export function backgroundRows<T>(app: App, stage: string, sql: string, params: SQLInputValue[], budgetMs = BACKGROUND_MS): Promise<T[]> {
  return readProcess(app, "background").request<T[]>({ op: "sql", stage, sql, params }, budgetMs);
}

export async function searchRows<T>(app: App, stage: string, sql: string, ...params: SQLInputValue[]): Promise<T[]> {
  try { return await searchStage(stage, () => readProcess(app).request<T[]>({ op: "sql", sql, params, stage })); }
  catch (e) { if ((e as Error).name === "SearchTimeout") return []; throw e; }
}
