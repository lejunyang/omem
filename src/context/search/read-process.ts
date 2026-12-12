import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { SQLInputValue } from "node:sqlite";
import type { App } from "../../core/app.ts";
import { dbBackend } from "../../core/db.ts";
import { databaseTarget } from "../../kernel/db/database.ts";
import type { Origins } from "../../kernel/base/message-origins.ts";
import type { Config } from "../../core/config.ts";
import { vectorChanges, type VectorChange } from "./vectors/vectors.ts";
import { searchPhases, searchStage } from "./trace.ts";
import type { BrowserContextJob } from "./browser/browser-context-worker.ts";

export type ReadJob =
  | { op: "text-query"; kind: import("./text-index.ts").TextKind; args: import("./text-index.ts").TextQuery; stage: string }
  | { op: "ask-vectors"; vector: Float32Array; options: import("./asks/ask-vectors.ts").AskVectorOptions }
  | { op: "memory-vectors"; vector: Float32Array; sql: string; params: SQLInputValue[]; threshold: number; limit: number }
  | BrowserContextJob
  | { op: "sql"; sql: string; params: SQLInputValue[]; stage?: string }
  | ({ op: "scan-lines"; sql: string; params: SQLInputValue[]; stage?: string } & import("./scan-lines.ts").ScanLinesJob)
  | { op: "watch-origins"; runId: string; granted?: readonly string[] }
  | { op: "prepare"; spaces?: string[] }
  | { op: "vector"; query: string; spaces?: string[]; limit: number; config: Pick<Config, "embeddings">; vector?: Float32Array }
  | { op: "embed"; texts: string[]; kind: "query" | "passage"; config: Pick<Config, "embeddings"> }
  | { op: "rerank"; query: string; passages: string[]; config: Pick<Config, "rerank">; timeoutMs: number };
type Reply = { id: number; result?: unknown; error?: string; timeout?: boolean; phases?: Parameters<typeof searchPhases>[0]; stats?: { spaces: number; vectors: number; bytes: number } };
export class SearchTimeout extends Error {
  constructor() { super("检索通道超时"); this.name = "SearchTimeout"; }
}

/** A reusable read-only process; queue time counts towards the deadline. No shell or HTTP. */
export class ReadProcess {
  private child: ChildProcess | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private seq = 0;
  private generation = 0;
  private active: { id: number; reject: (e: Error) => void } | null = null;
  private unlisten: (() => void) | null = null;
  stats = { spaces: 0, vectors: 0, bytes: 0 };
  /** The SQLite file, or a JSON DatabaseTarget for PostgreSQL (the process opens its own connection). */
  readonly path: string;
  /** Idle time before the process exits, and whether a timed-out request kills it. */
  private idleMs: number;
  private killOnTimeout: boolean;
  constructor(path: string, opts: { idleMs?: number; killOnTimeout?: boolean } = {}) {
    this.path = path;
    this.idleMs = opts.idleMs ?? 300_000;
    this.killOnTimeout = opts.killOnTimeout ?? true;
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
    const invalidate = (change: VectorChange) => {
      if (child.connected) child.send({ op: "invalidate", change }, () => {});
    };
    vectorChanges.on("change", invalidate);
    this.unlisten = () => vectorChanges.off("change", invalidate);
    child.unref(); child.channel?.unref();
    return child;
  }

  async request<T>(job: ReadJob, budgetMs = 5000): Promise<T> {
    const id = ++this.seq;
    const generation = this.generation;
    const deadline = Date.now() + budgetMs;
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // A request still running is abandoned and the process stopped, unless its work is worth
        // finishing (loading vectors: killing it threw a 20-second load away, and the next search
        // started over and timed out again).
        if (this.active?.id === id && this.killOnTimeout) {
          this.active.reject(new SearchTimeout());
          this.stop();
        }
        reject(new SearchTimeout());
      }, budgetMs);
    });
    const work = this.tail.then(() => {
      if (generation !== this.generation) throw new SearchTimeout();
      if (Date.now() >= deadline) throw new SearchTimeout();
      const child = this.start();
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

  /** The process id while it runs (core/health.ts reads its memory). */
  get pid() { return this.child?.connected ? this.child.pid ?? null : null; }

  stop() {
    this.generation++;
    this.active?.reject(new Error("检索进程已停止"));
    this.child?.kill("SIGKILL");
    this.child = null;
    this.unlisten?.(); this.unlisten = null;
    this.stats = { spaces: 0, vectors: 0, bytes: 0 };
  }
}

type Lane = "sql" | "vector" | "rerank" | "embedding";
const readers = new WeakMap<App, Map<Lane, ReadProcess>>();
export function readProcess(app: App, lane: Lane = "sql") {
  let lanes = readers.get(app);
  if (!lanes) {
    readers.set(app, lanes = new Map());
    app.events.once("close", () => closeReadProcess(app));
  }
  let reader = lanes.get(lane);
  if (!reader) {
    const target = dbBackend(app.db) === "postgres" ? JSON.stringify(databaseTarget(app)) : join(app.home, "omem.db");
    lanes.set(lane, reader = new ReadProcess(target, lane === "vector" ? { idleMs: 30 * 60_000, killOnTimeout: false } : {}));
  }
  return reader;
}
export function closeReadProcess(app: App) { for (const reader of readers.get(app)?.values() ?? []) reader.stop(); readers.delete(app); }
/** Search processes that died on their own (a crash, the OOM killer), for core/health.ts; it takes them. */
export const readCrashes: { at: number; why: string }[] = [];
/** The search processes running now, by lane. */
export function readProcessPids(app: App): { lane: string; pid: number }[] {
  return [...(readers.get(app) ?? [])].flatMap(([lane, reader]) => (reader.pid ? [{ lane, pid: reader.pid }] : []));
}
export function readProcessStats(app: App) { return Object.fromEntries([...(readers.get(app) ?? [])].map(([lane, reader]) => [lane, reader.stats])); }

/** Without a grant filter the caller gets all known input spaces, to persist with derived material. */
export function readWatchOrigins(app: App, runId: string, granted?: readonly string[], timeoutMs?: number) {
  return readProcess(app).request<Origins | undefined>({ op: "watch-origins", runId, granted }, timeoutMs).catch(() => null);
}

export async function searchRows<T>(app: App, stage: string, sql: string, ...params: SQLInputValue[]): Promise<T[]> {
  try { return await searchStage(stage, () => readProcess(app).request<T[]>({ op: "sql", sql, params, stage })); }
  catch (e) { if ((e as Error).name === "SearchTimeout") return []; throw e; }
}
