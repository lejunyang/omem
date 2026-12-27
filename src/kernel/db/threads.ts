import { Worker } from "node:worker_threads";
import type { SQLInputValue } from "node:sqlite";
import type { SqlParams } from "./sync.ts";
import type { Answer, Order } from "./threads-worker.ts";
import { notOpen, Readers, threadWatch, type DbEngine, type Lane, type How, type WriteMode } from "./engine.ts";
export { threadWatch, type Spent } from "./engine.ts";

const now = () => performance.timeOrigin + performance.now();

/** An error as the driver threw it, here: the codes callers look at, and a stack that says who asked. */
function revive(e: NonNullable<Answer["error"]>): Error {
  const error = new Error(e.message);
  return Object.assign(error, e.props, e.name === "Error" ? {} : { name: e.name });
}

type Asked = { order: Order; sent: number; line: number; done: (a: Answer) => void; rows?: unknown[] };
class Thread {
  private worker!: Worker;
  private n = 0;
  private waiting = new Map<number, Asked>();
  private batch: Order[] = [];
  private closing = false;
  private readonly path: string;
  readonly lane: Lane;
  constructor(path: string, lane: Lane) { this.path = path; this.lane = lane; this.start(); }

  private start() {
    const file = new URL(import.meta.url.endsWith(".ts") ? "./threads-worker.ts" : "./threads-worker.js", import.meta.url);
    const worker = (this.worker = new Worker(file, { workerData: { path: this.path, readOnly: this.lane !== "write" }, name: `omem-db-${this.lane}` }));
    worker.on("message", (answers: Answer[]) => { for (const a of answers) this.answered(a); });
    let cause = "";
    worker.on("error", (e) => { cause = e.message; });
    worker.on("exit", (code) => {
      if (worker !== this.worker) return;
      const lost = [...this.waiting.values()];
      this.waiting.clear();
      if (!this.closing) { console.error(`[omem] 数据库线程（${this.lane}）停了，重新起一个：${cause || `退出码 ${code}`}`); this.start(); }
      // An open transaction went with it: its next statement is refused, there is no transaction to run it in.
      for (const w of lost) w.done({ id: w.order.id, error: { name: "Error", message: this.closing ? "database is not open" : `数据库线程停了：${cause}`, props: this.closing ? { code: "ERR_INVALID_STATE" } : {} }, began: 0, ended: 0 });
    });
    worker.unref();
  }
  get load() { return this.waiting.size; }
  async ask(order: Omit<Order, "id">, line = 0): Promise<unknown> {
    if (this.closing) throw notOpen();
    const a = await new Promise<Answer>((done) => {
      const o = { ...order, id: ++this.n };
      this.waiting.set(o.id, { order: o, sent: now(), line, done });
      if (this.waiting.size === 1) this.worker.ref();
      // What is asked in one go travels together.
      if (this.batch.push(o) === 1) queueMicrotask(() => { const b = this.batch; this.batch = []; this.worker.postMessage(b); });
    });
    if (a.error) throw revive(a.error);
    return a.value;
  }
  private answered(a: Answer) {
    const w = this.waiting.get(a.id);
    if (!w) return;
    if (w.rows) { for (const r of a.value as unknown[]) w.rows.push(r); a.value = w.rows; }
    // The next piece after others had a chance on this thread.
    if (a.more) { w.rows ??= a.value as unknown[]; setImmediate(() => this.worker.postMessage({ more: a.id })); return; }
    this.waiting.delete(a.id);
    if (!this.waiting.size) this.worker.unref();
    if (a.began) threadWatch.spent?.({ lane: this.lane, sql: w.order.sql, line: w.line, thread: a.began - w.sent, work: a.ended - a.began });
    w.done(a);
  }
  /** After what it was sent. */
  async close() {
    if (this.closing) return;
    const last = this.ask({ how: "close", sql: "", params: [] }).catch(() => {});
    this.closing = true;
    await last;
    await this.worker.terminate();
  }
}

export class DbThreads implements DbEngine {
  private readonly writer: Thread;
  private readonly readers: Readers<Thread>;
  private readonly scanner: Thread;
  constructor(path: string) {
    this.writer = new Thread(path, "write");
    this.scanner = new Thread(path, "scan");
    this.readers = new Readers(() => new Thread(path, "read"));
  }
  read(how: "all" | "get", sql: string, params: SqlParams, first?: boolean): Promise<unknown> {
    return this.readers.use((r, line) => r.ask({ how, sql, params: params as SQLInputValue[] }, line), first);
  }
  /** `alone`: a write that belongs to no transaction, which may share a commit with those beside it. `tx`: part of the open one. */
  write(how: How, sql: string, params: SqlParams, as: WriteMode): Promise<unknown> {
    return this.writer.ask({ how, sql, params: params as SQLInputValue[], ...(as === "begin" ? {} : { [as]: true }) });
  }
  /** Row by row, on a connection of its own: a query left half read would keep that connection's others in the past. */
  async *scan(sql: string, params: SqlParams): AsyncGenerator<unknown[]> {
    const id = (await this.scanner.ask({ how: "open", sql, params: params as SQLInputValue[] })) as number;
    let over = false;
    try {
      while (!over) {
        const piece = (await this.scanner.ask({ how: "next", sql, params: [id] })) as { rows: unknown[]; over: boolean };
        over = piece.over;
        yield piece.rows;
      }
    } finally { if (!over) await this.scanner.ask({ how: "end", sql, params: [id] }).catch(() => {}); }
  }
  /** What waits now, for the diagnosis. */
  queued() { return { ...this.readers.queued(), writer: this.writer.load }; }
  async close() { await Promise.all([this.writer.close(), this.scanner.close(), this.readers.close()]); }
}
