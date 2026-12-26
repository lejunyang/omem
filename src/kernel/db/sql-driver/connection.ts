import { clearTimeout, setTimeout } from "node:timers";
import { threadWatch, type Lane } from "../engine.ts";
import { driverError, SqlDriverError } from "./errors.ts";
import type { QueryTransport, Transport } from "./types.ts";

/** One client at a time. A lost transaction stays pinned to the dead client until its caller rolls back. */
export class Connection<S extends QueryTransport = Transport> {
  private readonly open: (signal?: AbortSignal) => Promise<S>;
  private readonly deadlineMillis: number;
  private readonly backend: "PostgreSQL" | "MySQL";
  private transport?: S;
  private pinned = false;
  private closed = false;
  private tail = Promise.resolve();
  load = 0;
  constructor(open: (signal?: AbortSignal) => Promise<S>, deadlineMillis = 30000, backend: "PostgreSQL" | "MySQL" = "PostgreSQL") {
    this.open = open;
    this.deadlineMillis = deadlineMillis;
    this.backend = backend;
  }
  get inTransaction() { return this.pinned; }
  get connected() { return !!this.transport; }
  get transaction() { return this.transport?.transaction ?? "idle"; }

  /** Serialize the whole operation, including a BEGIN's lock and conversion of the returned rows. */
  ask<T>(lane: Lane, sql: string, fn: () => Promise<T>, line = 0): Promise<T> {
    const asked = performance.now();
    this.load++;
    const answer = this.tail.then(async () => {
      const start = performance.now();
      try { return await fn(); }
      finally {
        this.load--;
        threadWatch.spent?.({ lane, sql, line: line + start - asked, thread: 0, work: performance.now() - start });
      }
    });
    this.tail = answer.then(() => {}, () => {});
    return answer;
  }

  /** Each round trip has its own deadline. A server-side timeout has a SQLSTATE and leaves the socket usable. */
  async call<T>(send: (t: S) => Promise<T>, committing = false): Promise<T> {
    if (this.closed || this.pinned && !this.transport) throw new SqlDriverError("disconnected", {}, this.backend);
    const { deadlineMillis, backend } = this;
    const abort = this.transport ? undefined : new AbortController();
    let timer: NodeJS.Timeout;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { reject(new SqlDriverError("timeout", {}, this.backend)); abort?.abort(); }, deadlineMillis);
    });
    try {
      this.transport ??= await Promise.race([this.open(abort?.signal), deadline]);
      return await Promise.race([send(this.transport), deadline]);
    } catch (cause) {
      const error = driverError(cause, committing, backend === "MySQL");
      if (error.category === "disconnected" || error.category === "unknown-result" || (error.category === "timeout" && !error.sqlState)) this.retire();
      throw error;
    } finally { clearTimeout(timer!); }
  }
  private retire() {
    this.transport?.destroy();
    this.transport = undefined;
  }
  async begin() {
    if (this.pinned) throw new SqlDriverError("sql", {}, this.backend);
    await this.call(t => t.execute("BEGIN", []));
    this.pinned = true;
  }
  async commit() {
    try {
      const result = await this.call(t => t.execute("COMMIT", []), true);
      if (result.command !== "COMMIT") throw new SqlDriverError("failed-transaction", { sqlState: "25P02" });
    } finally { if (this.transaction === "idle") this.pinned = false; }
  }
  async rollback() {
    if (!this.pinned) return;
    try { await this.call(t => t.execute("ROLLBACK", [])); }
    catch (error) { this.retire(); throw error; }
    finally { this.pinned = false; }
  }
  async close() {
    await this.tail;
    this.closed = true;
    await this.transport?.close();
    this.transport = undefined;
  }
}
