import { closeSync, openSync, readSync, statSync } from "node:fs";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type FunctionOptions } from "node:sqlite";
import { requireSqlite as sqliteOnly, type How } from "./engine.ts";
import { noteSync, sqlName } from "../base/diagnostics/loop-monitor.ts";
import { SQL_RECORDING, recordSql, recordCall, recordIterator } from "./sql-record.ts";

/**
 * SQL on a connection, at once, on the thread that asks. For code that has a connection and a thread (or a start-up)
 * to itself: opening and migrating, the readers and scanners of kernel/db. Everything else goes through
 * core/db.ts, which has the same names and answers with promises.
 */

export type Db = DatabaseSync;

/** Open a SQLite file without application migrations or connection pragmas. `timeout`: busy timeout in ms. */
export function openSqliteFile(path: string, options: { readOnly?: boolean; timeout?: number } = {}): Db {
  const start = performance.now();
  try { return new DatabaseSync(path, options); }
  finally { noteSync("sqlite open file", start); }
}

/**
 * The file each application connection opened (openDb), for the WAL size beside it. Only SQLite
 * connections are here; a PostgreSQL handle never is.
 */
export const sqliteFiles = new WeakMap<Db, string>();
/** The application database file behind `db`; null for PostgreSQL, `:memory:` and other connections. */
export function sqliteFilePath(db: Db): string | null {
  const path = sqliteFiles.get(db);
  return path && path !== ":memory:" ? path : null;
}
/** Size of the `-wal` file beside the database (0 when there is none). */
export function walFileBytes(path: string): number {
  try { return statSync(`${path}-wal`).size; } catch { return 0; }
}
/**
 * Bytes one WAL frame takes (page size + 24-byte frame header), from the WAL file's own header (the
 * page size is at byte 8, big-endian; 1 means 65536). Null when there is no WAL or no header yet.
 */
export function walFrameBytes(path: string): number | null {
  let fd: number | null = null;
  try {
    fd = openSync(`${path}-wal`, "r");
    const head = Buffer.alloc(32);
    if (readSync(fd, head, 0, 32, 0) < 32) return null;
    const page = head.readUInt32BE(8);
    return (page === 1 ? 65536 : page) + 24;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
/**
 * What core/wal-checkpoint.ts saw at its last checkpoint: frames in the WAL (`used`) and frames not yet
 * copied into the database (`pending`), in bytes. The WAL file itself keeps its size between resets (up
 * to journal_size_limit), so its size says little about how much of it is in use.
 */
export type WalSeen = { usedBytes: number; pendingBytes: number; at: number };
const walSeen = new WeakMap<Db, WalSeen>();
export function noteWalUse(db: Db, seen: WalSeen) { walSeen.set(db, seen); }
/** A write or commit this slow gets the WAL size in its stall line: a checkpoint inside a commit shows as a full WAL. */
const WAL_NOTE_MS = 200;
const walMb = (bytes: number) => (bytes / 2 ** 20).toFixed(1);
/**
 * Only after a slow write: how much of the WAL was in use and not yet copied back at the checkpointer's
 * last look (a few seconds old at most while it runs), and one stat of the file now (none on the fast path).
 */
function walDetail(db: Db, start: number): string | undefined {
  if (performance.now() - start < WAL_NOTE_MS) return undefined;
  const path = sqliteFilePath(db);
  if (!path) return undefined;
  const file = `文件 ${walMb(walFileBytes(path))} MB`;
  const seen = walSeen.get(db);
  return seen
    ? `WAL 已用 ${walMb(seen.usedBytes)} MB、未写回 ${walMb(seen.pendingBytes)} MB（${Math.max(0, Math.round((Date.now() - seen.at) / 1000))} 秒前），${file}`
    : `WAL ${file}`;
}

/** Join the caller's transaction. */
export function withinTx<T>(db: Db, fn: () => T): T {
  return inTx(db) ? fn() : tx(db, fn);
}

/**
 * All of `fn`'s writes, or none. Inside another transaction it is a part of that one: thrown out of `fn`, only its
 * own writes are taken back, and whoever catches the error goes on with the rest (`withinTx` leaves them in).
 */
export function tx<T>(db: Db, fn: () => T, options: { mode?: "deferred" | "immediate" } = {}): T {
  if (inTx(db)) return txPart(db, fn);
  begin(db, options.mode);
  try {
    const result = fn();
    commit(db);
    return result;
  } catch (error) {
    exec(db, "rollback");
    throw error;
  }
}

// Both can hold the thread: waiting for another process's write lock (busy_timeout, up to 5 s), and the
// commit's sync to disk. Timed so a stall names them.
export function begin(db: Db, mode?: "deferred" | "immediate"): void {
  const start = performance.now();
  db.exec(mode === "deferred" ? "begin" : "begin immediate");
  noteSync(mode === "deferred" ? "sql begin" : "sql begin immediate（等写锁）", start);
}
export function commit(db: Db): void {
  const start = performance.now();
  db.exec("commit");
  noteSync("sql commit", start, walDetail(db, start));
}

let parts = 0;
function txPart<T>(db: Db, fn: () => T): T {
  const part = `part_${++parts}`;
  exec(db, `savepoint ${part}`);
  try {
    const result = fn();
    exec(db, `release savepoint ${part}`);
    return result;
  } catch (error) {
    // A full disk ends the whole transaction by itself: there is nothing left to go back to.
    if (inTx(db)) { exec(db, `rollback to savepoint ${part}`); exec(db, `release savepoint ${part}`); }
    throw error;
  }
}

export function inTx(db: Db): boolean {
  return db.isTransaction;
}

export type SqlRow = Record<string, SQLOutputValue>;
export type SqlParams = SQLInputValue[] | [Record<string, SQLInputValue>, ...SQLInputValue[]];
export type SqlChanges = { changes: number | bigint; lastInsertRowid: number | bigint };
const exactInteger = (value: number | bigint) =>
  typeof value === "bigint" && value >= Number.MIN_SAFE_INTEGER && value <= Number.MAX_SAFE_INTEGER ? Number(value) : value;

// Imports use SQLite3MC for their temporary database (encrypted-scratch.ts).
function readIntegers(statement: ReturnType<Db["prepare"]> | { safeIntegers(enabled: boolean): void }, enabled: boolean) {
  if ("setReadBigInts" in statement) statement.setReadBigInts(enabled);
  else statement.safeIntegers(enabled);
}

// SQLite returns the connection's last inserted rowid even on UPDATE and DELETE. An FTS
// index can leave a 64-bit rowid there. Converting it to Number may throw *after* the write.
export function runStatement(statement: ReturnType<Db["prepare"]>, params: SqlParams): SqlChanges {
  readIntegers(statement, true);
  try {
    const result = (statement.run as (...args: SqlParams) => SqlChanges)(...params);
    return { changes: exactInteger(result.changes), lastInsertRowid: exactInteger(result.lastInsertRowid) };
  } finally {
    // The same cached statement may next be used with get/all/iterate.
    readIntegers(statement, false);
  }
}

export type SqlColumn = { column: string | null; database: string | null; name: string; table: string | null; type: string | null };
/** A reusable statement owned by the SQL entry, with no driver methods exposed. */
export interface SqlStatement {
  all(...params: SqlParams): SqlRow[];
  get(...params: SqlParams): SqlRow | undefined;
  run(...params: SqlParams): SqlChanges;
  iterate(...params: SqlParams): IterableIterator<SqlRow>;
  columns(): SqlColumn[];
}

export function stmt(db: Db, sql: string): SqlStatement {
  const name = sqlName(sql);
  const start = performance.now();
  const statement = (() => {
    try { return db.prepare(sql); }
    finally { noteSync(name, start); }
  })();
  let readAll = statement.all.bind(statement) as (...params: SqlParams) => SqlRow[];
  let readOne = statement.get.bind(statement) as (...params: SqlParams) => SqlRow | undefined;
  let write = (...params: SqlParams) => runStatement(statement, params);
  let rows = statement.iterate.bind(statement) as (...params: SqlParams) => IterableIterator<SqlRow>;
  if (SQL_RECORDING) {
    recordSql("stmt", sql);
    const actualAll = readAll, actualOne = readOne, actualWrite = write, actualRows = rows;
    readAll = (...params) => recordCall(db, "stmt", "all", sql, params, () => actualAll(...params));
    readOne = (...params) => recordCall(db, "stmt", "get", sql, params, () => actualOne(...params));
    write = (...params) => recordCall(db, "stmt", "run", sql, params, () => actualWrite(...params));
    rows = (...params) => recordIterator(db, sql, params, actualRows(...params)) as IterableIterator<SqlRow>;
  }
  return {
    all(...params) {
      const start = performance.now();
      try { return readAll(...params); } finally { noteSync(name, start); }
    },
    get(...params) {
      const start = performance.now();
      try { return readOne(...params); } finally { noteSync(name, start); }
    },
    run(...params) {
      const start = performance.now();
      try { return write(...params); } finally { noteSync(name, start, walDetail(db, start)); }
    },
    iterate(...params) {
      const start = performance.now();
      let iterator: IterableIterator<SqlRow>;
      try { iterator = rows(...params); } finally { noteSync(name, start); }
      const timed: IterableIterator<SqlRow> = {
        [Symbol.iterator]() { return this; },
        next() {
          const start = performance.now();
          try { return iterator.next(); } finally { noteSync(name, start); }
        },
        return() {
          const start = performance.now();
          try { return iterator.return!(); } finally { noteSync(name, start); }
        },
      };
      return timed;
    },
    columns() {
      const start = performance.now();
      try { return statement.columns(); } finally { noteSync(name, start); }
    },
  };
}

/** N-API finalizers run on the event loop. Re-preparing the same UPDATE once per
 * message can leave hundreds of thousands of native statements pending while a
 * transaction runs through microtasks. Reuse only idle statements, with a small
 * per-import limit. The driver clears bound values after each execution. */
export function scratchStatements(db: Db) {
  const idle = new Map<string, SqlStatement>();
  let calls = 0, created = 0, bytes = 0;
  function take(sql: string) {
    const ready = idle.get(sql);
    if (ready) {
      idle.delete(sql);
      return ready;
    }
    created++;
    return stmt(db, sql);
  }
  function put(sql: string, statement: SqlStatement) {
    if (idle.size >= 32) idle.delete(idle.keys().next().value!);
    idle.set(sql, statement);
  }
  return {
    // Varied column combinations still evict statements. Give the native
    // finalizers time to release them even when the input is already on disk.
    // Include text and blobs: a few long event payloads can fill a young
    // generation well before the limit on the number of statements.
    needsDrain(values: unknown[]) {
      for (const value of values) {
        if (typeof value === "string") bytes += value.length * 2;
        else if (ArrayBuffer.isView(value)) bytes += value.byteLength;
      }
      if (++calls < 4096 && created < 64 && bytes < 512 * 1024) return false;
      calls = created = bytes = 0;
      return true;
    },
    query(how: How, sql: string, params: SqlParams) {
      if (how === "exec") {
        idle.clear();
        return exec(db, sql);
      }
      const statement = take(sql);
      const result = statement[how](...params);
      put(sql, statement);
      return result;
    },
    *iterate(sql: string, params: SqlParams) {
      const statement = take(sql);
      try { yield* statement.iterate(...params); }
      finally { put(sql, statement); }
    },
  };
}

export function iterate<T = SqlRow>(db: Db, sql: string, ...params: SqlParams): IterableIterator<T> {
  return stmt(db, sql).iterate(...params) as IterableIterator<T>;
}

/** Execute scripts and DDL; parameters belong in run/stmt. */
export function exec(db: Db, sql: string): void {
  const start = performance.now();
  try { if (SQL_RECORDING) recordCall(db,"exec","exec",sql,[],()=>db.exec(sql)); else db.exec(sql); } finally { noteSync(sqlName(sql), start, walDetail(db, start)); }
}

/** SQLite file management and catalogue reads, separate from portable SQL. Refused on other backends. */
export function sqliteAll<T = SqlRow>(db: Db, sql: string, ...params: SqlParams): T[] {
  sqliteOnly(db, "SQLite 目录与文件查询"); return all<T>(db, sql, ...params);
}
export function sqliteOne<T = SqlRow>(db: Db, sql: string, ...params: SqlParams): T | undefined {
  sqliteOnly(db, "SQLite 目录与文件查询"); return one<T>(db, sql, ...params);
}
export function sqliteRun(db: Db, sql: string, ...params: SqlParams): SqlChanges {
  sqliteOnly(db, "SQLite 文件操作"); return run(db, sql, ...params);
}
export function sqliteExec(db: Db, sql: string): void { sqliteOnly(db, "SQLite 文件操作"); exec(db, sql); }
export function sqliteFunction(db: Db, name: string, options: FunctionOptions, fn: (...args: SQLOutputValue[]) => SQLInputValue): void {
  sqliteOnly(db, `应用注册的 SQL 函数 ${name} `);
  const start = performance.now();
  try { db.function(name, options, fn); } finally { noteSync(`sqlite function ${name}`, start); }
}

// Each call is timed (base/diagnostics/loop-monitor.ts): a query that holds the main thread is named in the stall log.
export function all<T = SqlRow>(db: Db, sql: string, ...params: SqlParams): T[] {
  const start = performance.now();
  try {
    if (SQL_RECORDING) return recordCall(db, "all", "all", sql, params, () => (db.prepare(sql).all as (...params: SqlParams) => SqlRow[])(...params)) as T[];
    const statement = db.prepare(sql); return (statement.all as (...params: SqlParams) => SqlRow[])(...params) as T[];
  }
  finally { noteSync(sqlName(sql), start); }
}
export function one<T = SqlRow>(db: Db, sql: string, ...params: SqlParams): T | undefined {
  const start = performance.now();
  try {
    if (SQL_RECORDING) return recordCall(db, "one", "get", sql, params, () => (db.prepare(sql).get as (...params: SqlParams) => SqlRow | undefined)(...params)) as T | undefined;
    const statement = db.prepare(sql); return (statement.get as (...params: SqlParams) => SqlRow | undefined)(...params) as T | undefined;
  }
  finally { noteSync(sqlName(sql), start); }
}
export function run(db: Db, sql: string, ...params: SqlParams) {
  const start = performance.now();
  try {
    if (SQL_RECORDING) return recordCall(db, "run", "run", sql, params, () => runStatement(db.prepare(sql), params));
    return runStatement(db.prepare(sql), params);
  }
  finally { noteSync(sqlName(sql), start, walDetail(db, start)); }
}

/** With replace=false, reserve a durable key exactly once. */
export function setKv(db: Db, key: string, value: string, replace = true) {
  return run(db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value where ?=1",
    key, value, Number(replace)).changes === 1;
}
