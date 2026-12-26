import { Worker } from "node:worker_threads";
import type { SQLInputValue } from "node:sqlite";
import type { SqlParams } from "./sync.ts";
import type { Answer, Order } from "./threads-worker.ts";

/**
 * The SQLite file on threads of its own (docs/v2/kernel/db/async-db.md §2): one that writes, some that read, one for
 * what is read row by row. The main thread only sends statements and takes in the rows.
 *
 * A few slow queries at once must not keep everybody's small ones waiting: a read that has waited `PATIENCE_MS` for a
 * free thread gets one more, up to `MOST_READERS`; what is above `READERS` goes again after a quiet minute.
 */
const READERS = 3, MOST_READERS = 8, PATIENCE_MS = 200, QUIET_MS = 60_000;
export type Lane = "read" | "write" | "scan";
/** Where one statement spent its time (ms). `line`: until it was sent; `thread`: until the thread got to it. */
export type Spent = { lane: Lane; sql: string; line: number; thread: number; work: number };
export const threadWatch: { spent?: (s: Spent) => void } = {};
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
  /** Called when it has nothing left to do. */
  idle?: () => void;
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
      for (const w of lost) w.done({ id: w.order.id, error: { name: "Error", message: this.closing ? "database is not open" : `数据库线程停了：${cause}`, props: {} }, began: 0, ended: 0 });
      this.idle?.();
    });
    worker.unref();
  }
  get load() { return this.waiting.size; }
  async ask(order: Omit<Order, "id">, line = 0): Promise<unknown> {
    if (this.closing) throw new Error("database is not open");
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
    if (!this.waiting.size) this.idle?.();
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

export class DbThreads {
  private readonly writer: Thread;
  private readonly readers: Thread[];
  private readonly scanner: Thread;
  private readonly reads: { go: (t: Thread) => void }[] = [];
  private readonly path: string;
  private looking: NodeJS.Timeout | null = null;
  private closed = false;
  constructor(path: string) {
    this.path = path;
    this.writer = new Thread(path, "write");
    this.scanner = new Thread(path, "scan");
    this.readers = Array.from({ length: READERS }, () => this.reader());
  }
  private reader(): Thread {
    const r = new Thread(this.path, "read");
    let quiet: NodeJS.Timeout | undefined;
    // Whichever reader is free takes the next one: nothing waits behind a slow query while another has nothing to do.
    r.idle = () => {
      const next = this.reads.shift();
      if (next) return next.go(r);
      clearTimeout(quiet);
      if (this.readers.length <= READERS) return;
      quiet = setTimeout(() => {
        const i = this.readers.indexOf(r);
        if (r.load || i < 0 || this.readers.length <= READERS) return;
        this.readers.splice(i, 1);
        void r.close();
      }, QUIET_MS);
      quiet.unref();
    };
    return r;
  }
  /** Still waiting after a while: every thread is at something slow. */
  private look() {
    this.looking ??= setTimeout(() => {
      this.looking = null;
      if (!this.reads.length || this.closed || this.readers.length >= MOST_READERS) return;
      const r = this.reader();
      this.readers.push(r);
      this.reads.shift()!.go(r);
      if (this.reads.length) this.look();
    }, PATIENCE_MS).unref();
  }
  read(how: "all" | "get", sql: string, params: SqlParams): Promise<unknown> {
    const order = { how, sql, params: params as SQLInputValue[] }, free = this.readers.find((r) => !r.load);
    if (free) return free.ask(order);
    const asked = now();
    return new Promise((done, fail) => { this.reads.push({ go: (r) => { r.ask(order, now() - asked).then(done, fail); } }); this.look(); });
  }
  /** `alone`: a write that belongs to no transaction, which may share a commit with those beside it. `tx`: part of the open one. */
  write(how: Order["how"], sql: string, params: SqlParams, as: "alone" | "tx" | "begin", line = 0): Promise<unknown> {
    return this.writer.ask({ how, sql, params: params as SQLInputValue[], ...(as === "begin" ? {} : { [as]: true }) }, line);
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
  queued() { return { reads: this.reads.length, readers: this.readers.map((r) => r.load), writer: this.writer.load }; }
  async close() { this.closed = true; await Promise.all([this.writer, this.scanner, ...this.readers].map((t) => t.close())); }
}
