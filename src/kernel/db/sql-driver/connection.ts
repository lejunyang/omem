import { clearTimeout, setTimeout } from "node:timers";
import { threadWatch, type Lane } from "../engine.ts";
import type { PostgresOptions } from "./config.ts";
import { driverError, SqlDriverError } from "./errors.ts";
import { openPostgres } from "./postgres.ts";
import type { Transport } from "./types.ts";

export type ConnectionOptions = { dir: string; connection: PostgresOptions; deadlineMillis?: number };

/** One pg client at a time. A lost transaction stays pinned to the dead client until its caller rolls back. */
export class Connection {
  private readonly options: ConnectionOptions;
  private transport?: Transport;
  private pinned = false;
  private closed = false;
  private tail = Promise.resolve();
  load = 0;
  constructor(options: ConnectionOptions) { this.options = options; }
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
  async call<T>(send: (t: Transport) => Promise<T>, committing = false): Promise<T> {
    if (this.closed || this.pinned && !this.transport) throw new SqlDriverError("disconnected");
    const { dir, connection, deadlineMillis = 30000 } = this.options;
    const abort = this.transport ? undefined : new AbortController();
    let timer: NodeJS.Timeout;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { reject(new SqlDriverError("timeout")); abort?.abort(); }, deadlineMillis);
    });
    try {
      this.transport ??= await Promise.race([openPostgres(dir, connection, abort?.signal), deadline]);
      return await Promise.race([send(this.transport), deadline]);
    } catch (cause) {
      const error = driverError(cause, committing);
      if (error.category === "disconnected" || error.category === "unknown-result" || (error.category === "timeout" && !error.sqlState)) this.retire();
      throw error;
    } finally { clearTimeout(timer!); }
  }
  private retire() {
    this.transport?.destroy();
    this.transport = undefined;
  }
  async begin() {
    if (this.pinned) throw new SqlDriverError("sql");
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
