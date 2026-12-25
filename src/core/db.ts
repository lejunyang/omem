import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type FunctionOptions } from "node:sqlite";
import { noteSync, sqlName } from "../kernel/base/diagnostics/loop-monitor.ts";
import { SQL_RECORDING, recordSql, recordCall, recordIterator } from "../kernel/db/sql-record.ts";
import { migrateModules } from "../kernel/modules/migrations.ts";
import { v297 } from "../kernel/db/migrations/0297.ts";
import { v298 } from "../kernel/db/migrations/0298.ts";
import { v299 } from "../kernel/db/migrations/0299.ts";
import { v300 } from "../kernel/db/migrations/0300.ts";
import { v301 } from "../kernel/db/migrations/0301.ts";
import { v302 } from "../kernel/db/migrations/0302.ts";
import { v303 } from "../kernel/db/migrations/0303.ts";
import { v304 } from "../kernel/db/migrations/0304.ts";
import { v305 } from "../kernel/db/migrations/0305.ts";
import { v306 } from "../kernel/db/migrations/0306.ts";
import { v307 } from "../kernel/db/migrations/0307.ts";
import { v308 } from "../kernel/db/migrations/0308.ts";
import { v309 } from "../kernel/db/migrations/0309.ts";
import { v310 } from "../kernel/db/migrations/0310.ts";
import { v311 } from "../kernel/db/migrations/0311.ts";
import { v312 } from "../kernel/db/migrations/0312.ts";
import { v313 } from "../kernel/db/migrations/0313.ts";
import { v314 } from "../kernel/db/migrations/0314.ts";
import { v315 } from "../kernel/db/migrations/0315.ts";
import { v316 } from "../kernel/db/migrations/0316.ts";
import { v317 } from "../kernel/db/migrations/0317.ts";
import { v318 } from "../kernel/db/migrations/0318.ts";
import { v319 } from "../kernel/db/migrations/0319.ts";
import { v320 } from "../kernel/db/migrations/0320.ts";
import { v321 } from "../kernel/db/migrations/0321.ts";
import { v322 } from "../kernel/db/migrations/0322-0346/0322.ts";
import { v323 } from "../kernel/db/migrations/0322-0346/0323.ts";
import { v324 } from "../kernel/db/migrations/0322-0346/0324.ts";
import { v325 } from "../kernel/db/migrations/0322-0346/0325.ts";
import { v326 } from "../kernel/db/migrations/0322-0346/0326.ts";
import { v327 } from "../kernel/db/migrations/0322-0346/0327.ts";
import { v328 } from "../kernel/db/migrations/0322-0346/0328.ts";
import { v329 } from "../kernel/db/migrations/0322-0346/0329.ts";
import { v330 } from "../kernel/db/migrations/0322-0346/0330.ts";
import { v331 } from "../kernel/db/migrations/0322-0346/0331.ts";

export const BASELINE_VERSION = 296;
/** Append core migrations in order. The first entry upgrades the baseline to version 297. */
export const migrations: readonly string[] = [...v297, ...v298, ...v299, ...v300, ...v301, ...v302, ...v303, ...v304, ...v305, ...v306, ...v307, ...v308, ...v309, ...v310, ...v311, ...v312, ...v313, ...v314, ...v315, ...v316, ...v317, ...v318, ...v319, ...v320, ...v321, ...v322, ...v323, ...v324, ...v325, ...v326, ...v327, ...v328, ...v329, ...v330, ...v331];
export const SCHEMA_VERSION = BASELINE_VERSION + migrations.length;

export function sqliteUpgradeMessage(version: number): string {
  return `这份库是第 ${version} 版，比基线（${BASELINE_VERSION}）旧；先用并基线之前的版本（dbece9793）打开一次升到 ${BASELINE_VERSION}`;
}

/**
 * The application's database handle. SQLite is `DatabaseSync` itself; an external database (PostgreSQL)
 * is an adapter with the same members the SQL entry below uses (`prepare`, `exec`, `isTransaction`,
 * `isOpen`, `close`). Modules never call either directly: they go through the entry functions.
 */
export type Db = DatabaseSync;
export type DbBackend = "sqlite" | "postgres";
/** The synchronous facade an external backend provides (kernel/db/sql-driver/index.ts). */
type DriverExecution = {
  stmt(sql: string): SqlStatement; exec(sql: string): void;
  readonly inTx: boolean;
  begin(options?: { mode?: "deferred" | "immediate" }): void;
  commit(): void; rollback(): void;
  tx<T>(fn: () => T, options?: { mode?: "deferred" | "immediate" }): T;
  close?(): void;
};
const executionDrivers = new WeakMap<Db, DriverExecution>();
/** A feature that only exists for the SQLite file (vacuum, attach, dbstat, registered SQL functions). */
export class SqliteOnlyError extends Error {
  /** The HTTP answer when a route reaches it (app/http/server.ts reads statusCode). */
  readonly statusCode = 409;
  constructor(what: string) { super(`${what}只在 SQLite 数据库上可用；当前数据库是 PostgreSQL`); this.name = "SqliteOnlyError"; }
}
export function sqlDriverDb(driver: DriverExecution): Db {
  let open = true;
  const db = {
    prepare: (sql: string) => driver.stmt(sql),
    get isTransaction() { return driver.inTx; },
    get isOpen() { return open; },
    exec(sql: string) {
      if (/^begin(?: immediate)?$/i.test(sql)) driver.begin(/immediate/i.test(sql) ? { mode: "immediate" } : { mode: "deferred" });
      else if (/^commit$/i.test(sql)) driver.commit();
      else if (/^rollback$/i.test(sql)) driver.rollback();
      else driver.exec(sql);
    },
    close() { if (!open) return; open = false; driver.close?.(); },
    function(name: string) { throw new SqliteOnlyError(`应用注册的 SQL 函数 ${name} `); },
  } as unknown as Db;
  executionDrivers.set(db, driver);
  return db;
}
export function dbBackend(db: Db): DbBackend { return executionDrivers.has(db) ? "postgres" : "sqlite"; }
/** Refuse a SQLite-file feature on another backend with a readable reason, before any SQL runs. */
export function requireSqlite(db: Db, what: string) { if (executionDrivers.has(db)) throw new SqliteOnlyError(what); }
const sqliteOnly = requireSqlite;

/** Open a SQLite file without application migrations or connection pragmas. `timeout`: busy timeout in ms. */
export function openSqliteFile(path: string, options: { readOnly?: boolean; timeout?: number } = {}): Db {
  const start = performance.now();
  try { return new DatabaseSync(path, options); }
  finally { noteSync("sqlite open file", start); }
}

/**
 * The file each application connection opened (openDb), for the WAL size beside it. Only SQLite
 * connections are here; the PostgreSQL facade never is.
 */
const sqliteFiles = new WeakMap<Db, string>();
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

/** `through` is an absolute core version. A peer snapshot must already have a version, even if empty. */
export function openDb(path: string, options: { through?: number; snapshot?: boolean } = {}): Db {
  const db = openSqliteFile(path, { timeout: 5000 });
  try {
    let version = sqliteOne<{ user_version: number }>(db, "pragma user_version")!.user_version;
    // Changing journal_mode writes the file, so reject old databases first.
    if (version < BASELINE_VERSION && (version !== 0 || options.snapshot || sqliteOne(db, "select 1 from sqlite_schema limit 1"))) {
      throw new Error(sqliteUpgradeMessage(version));
    }
    // synchronous = NORMAL: in WAL mode a commit no longer waits for fsync (the WAL is synced at
    // checkpoints); a power loss can drop the last commits but cannot corrupt the file.
    // wal_autocheckpoint: core/wal-checkpoint.ts checkpoints in a worker thread every few seconds; the
    // automatic checkpoint inside a commit (on this thread) is only the fallback that keeps the WAL
    // bounded when that worker is not running (about 40 MB of 4 KB pages, instead of SQLite's 1000).
    // journal_size_limit: a WAL that grew past 64 MB is cut back to it when it starts over.
    exec(db, "pragma journal_mode = wal; pragma foreign_keys = on; pragma synchronous = normal; pragma wal_autocheckpoint = 10000; pragma journal_size_limit = 67108864;");
    sqliteFiles.set(db, path);
    while (version < (options.through ?? SCHEMA_VERSION)) {
      const next = version === 0 ? BASELINE_VERSION : version + 1;
      const sql = version === 0
        ? readFileSync(new URL("../kernel/db/baseline.sql", import.meta.url), "utf8").replaceAll("\r\n", "\n")
        : migrations[version - BASELINE_VERSION];
      tx(db, () => {
        exec(db, sql);
        exec(db, `pragma user_version = ${next}`);
      });
      version = next;
    }
    if (options.through === undefined) migrateModules(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Join the caller's transaction when composing synchronous store operations. */
export function withinTx<T>(db: Db, fn: () => T): T {
  return inTx(db) ? fn() : tx(db, fn);
}

/**
 * All of `fn`'s writes, or none. Inside another transaction it is a part of that one: thrown out of `fn`, only its
 * own writes are taken back, and whoever catches the error goes on with the rest (`withinTx` leaves them in).
 */
export function tx<T>(db: Db, fn: () => T, options: { mode?: "deferred" | "immediate" } = {}): T {
  if (inTx(db)) return txPart(db, fn);
  const driver = executionDrivers.get(db);
  // The facade times its own BEGIN (with the writer lock) and COMMIT (kernel/db/sql-driver/index.ts `timing`).
  if (driver) return driver.tx(fn, options);
  // Both can hold the main thread: waiting for another process's write lock (busy_timeout, up to
  // 5 s), and the commit's sync to disk. Timed so a stall names them.
  let start = performance.now();
  db.exec(options.mode === "deferred" ? "begin" : "begin immediate");
  noteSync(options.mode === "deferred" ? "sql begin" : "sql begin immediate（等写锁）", start);
  try {
    const result = fn();
    start = performance.now();
    db.exec("commit");
    noteSync("sql commit", start, walDetail(db, start));
    return result;
  } catch (error) {
    exec(db, "rollback");
    throw error;
  }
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
  let write = statement.run.bind(statement) as (...params: SqlParams) => SqlChanges;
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

// Each call is timed (core/loop-monitor.ts): a query that holds the main thread is named in the stall log.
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
    if (SQL_RECORDING) return recordCall(db, "run", "run", sql, params, () => (db.prepare(sql).run as (...params: SqlParams) => SqlChanges)(...params));
    const statement = db.prepare(sql); return (statement.run as (...params: SqlParams) => SqlChanges)(...params);
  }
  finally { noteSync(sqlName(sql), start, walDetail(db, start)); }
}

/** With replace=false, reserve a durable key exactly once. */
export function setKv(db: Db, key: string, value: string, replace = true) {
  return run(db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value where ?=1",
    key, value, Number(replace)).changes === 1;
}
