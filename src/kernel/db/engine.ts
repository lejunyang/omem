import type { Db, SqlParams } from "./sync.ts";

export type How = "all" | "get" | "run" | "exec";
export type WriteMode = "alone" | "tx" | "begin";
export interface DbEngine {
  readonly backend?: "postgres" | "mysql";
  /** `first`: for whoever holds the turn (turn.ts). All who want to write wait for it, so it does not wait for those who only read. */
  read(how: "all" | "get", sql: string, params: SqlParams, first?: boolean): Promise<unknown>;
  write(how: How, sql: string, params: SqlParams, as: WriteMode): Promise<unknown>;
  scan(sql: string, params: SqlParams): AsyncGenerator<unknown[]>;
  queued(): { reads: number; readers: number[]; writer: number };
  close(): Promise<void>;
}

export type Lane = "read" | "write" | "scan";
/** Milliseconds waiting for a reader, waiting on its thread and executing the statement. */
export type Spent = { lane: Lane; sql: string; line: number; thread: number; work: number };
export const threadWatch: { spent?: (s: Spent) => void } = {};
/** What a query gets after its database was closed: the same as from node:sqlite, whichever database it is. */
export const notOpen = () => Object.assign(new Error("database is not open"), { code: "ERR_INVALID_STATE" });

const READERS = 3, MOST_READERS = 8, PATIENCE_MS = 200, QUIET_MS = 60_000;
type Reader = { close(): Promise<void> };
type Slot<T> = { reader: T; busy: boolean; quiet?: NodeJS.Timeout };
type Waiting<T> = { go: (slot: Slot<T>) => void; fail: (error: Error) => void; first: boolean };

/**
 * A slow query occupies just its reader. The first idle reader takes the oldest request, `first` ones before all others.
 * When even `MOST_READERS` are all at something slow, a `first` one still gets a reader of its own.
 */
export class Readers<T extends Reader> {
  private readonly create: () => T;
  private readonly slots: Slot<T>[];
  private readonly line: Waiting<T>[] = [];
  private looking?: NodeJS.Timeout;
  private closed = false;

  constructor(create: () => T) {
    this.create = create;
    this.slots = Array.from({ length: READERS }, () => ({ reader: create(), busy: false }));
  }
  private look() {
    this.looking ??= setTimeout(() => {
      this.looking = undefined;
      if (!this.line.length || this.slots.length >= MOST_READERS + Number(this.line[0].first)) return;
      const slot = { reader: this.create(), busy: true };
      this.slots.push(slot);
      this.line.shift()!.go(slot);
      if (this.line.length) this.look();
    }, PATIENCE_MS).unref();
  }
  async use(fn: (reader: T, line: number) => Promise<unknown>, first = false) {
    if (this.closed) throw notOpen();
    let slot = this.slots.find(s => !s.busy), line = 0;
    if (slot) {
      slot.busy = true;
      clearTimeout(slot.quiet);
    } else {
      const asked = performance.now();
      slot = await new Promise<Slot<T>>((go, fail) => { this.line[first ? "unshift" : "push"]({ go, fail, first }); this.look(); });
      line = performance.now() - asked;
    }
    try { return await fn(slot.reader, line); }
    finally { this.release(slot); }
  }
  private release(slot: Slot<T>) {
    const next = this.line.shift();
    if (next) {
      if (!this.line.length) { clearTimeout(this.looking); this.looking = undefined; }
      return next.go(slot);
    }
    slot.busy = false;
    if (!this.closed && this.slots.length > READERS) {
      slot.quiet = setTimeout(() => {
        if (this.slots.length <= READERS) return;
        this.slots.splice(this.slots.indexOf(slot), 1);
        void slot.reader.close();
      }, QUIET_MS).unref();
    }
  }
  queued() { return { reads: this.line.length, readers: this.slots.map(s => Number(s.busy)) }; }
  async close() {
    this.closed = true;
    clearTimeout(this.looking);
    for (const w of this.line.splice(0)) w.fail(notOpen());
    await Promise.all(this.slots.map(s => { clearTimeout(s.quiet); return s.reader.close(); }));
  }
}

export type DbBackend = "sqlite" | "postgres" | "mysql";
const external = new WeakMap<Db, DbEngine>();
export const externalEngine = (db: Db) => external.get(db);
export function dbBackend(db: Db): DbBackend { return external.has(db) ? external.get(db)!.backend ?? "postgres" : "sqlite"; }
export class SqliteOnlyError extends Error {
  readonly statusCode = 409;
  constructor(what: string, backend: DbBackend = "postgres") { super(`${what}只在 SQLite 数据库上可用；当前数据库是 ${backend === "mysql" ? "MySQL" : "PostgreSQL"}`); this.name = "SqliteOnlyError"; }
}
export function requireSqlite(db: Db, what: string) { if (external.has(db)) throw new SqliteOnlyError(what, dbBackend(db)); }

/** External handles can only execute through the asynchronous entry. */
export function sqlDriverDb(engine: DbEngine): Db {
  let open = true;
  const db = {
    prepare() { throw new SqliteOnlyError("同步 prepare ", engine.backend); },
    exec() { throw new SqliteOnlyError("同步 exec ", engine.backend); },
    get isOpen() { return open; },
    close() { open = false; void engine.close(); },
    function(name: string) { throw new SqliteOnlyError(`应用注册的 SQL 函数 ${name} `, engine.backend); },
  } as unknown as Db;
  external.set(db, engine);
  return db;
}
