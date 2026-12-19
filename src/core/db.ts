import { closeSync, openSync, readSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { backfillPulledRepositories, PULLED_REPOSITORIES_MIGRATION } from "../kernel/peers/pull-repos.ts";
import { SITUATIONS_MIGRATION, SITUATION_CHAT_MIGRATION, SITUATION_RULE_NAME_MIGRATION, SITUATION_SPEAKER_MIGRATION, SITUATION_WATCH_MIGRATION } from "../loops/situations/schema.ts";
import { migrateItemProviders } from "../context/items/provider-schema.ts";
import { FILE_REFS_MIGRATION, FILE_REF_TOMBSTONES_MIGRATION } from "../kernel/db/file-refs.ts";
import { HOOK_BODY_HASH_MIGRATION, HOOK_INBOX_MIGRATION } from "../kernel/modules/plugins/hooks/hook-schema.ts";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type FunctionOptions } from "node:sqlite";
import { noteSync, sqlName } from "../kernel/base/diagnostics/loop-monitor.ts";
import { SQL_RECORDING, recordSql, recordCall, recordIterator } from "../kernel/db/sql-record.ts";
import { migrateModules } from "../kernel/modules/migrations.ts";
import { v1To25 } from "../kernel/db/migrations/0001-0025.ts";
import { FILL_WIKI_NODES, v26To65 } from "../kernel/db/migrations/0026-0065.ts";
import { v66To110 } from "../kernel/db/migrations/0066-0110.ts";
import { METRIC_ORIGIN_MIGRATION, v111To147 } from "../kernel/db/migrations/0111-0147.ts";
import { MEMBER_CAPABILITIES_MIGRATION, METRIC_SERIES_INDEX, CHANGE_LEDGER_MIGRATION, v150To183 } from "../kernel/db/migrations/0150-0183.ts";
import { v191To200 } from "../kernel/db/migrations/0191-0200.ts";
import { v202To221 } from "../kernel/db/migrations/0202-0221.ts";
import { v223To279 } from "../kernel/db/migrations/0223-0279.ts";
import { v282 } from "../kernel/db/migrations/0282.ts";
import { v283 } from "../kernel/db/migrations/0283.ts";
import { v284 } from "../kernel/db/migrations/0284.ts";
import { v285 } from "../kernel/db/migrations/0285.ts";
import { v286 } from "../kernel/db/migrations/0286.ts";
import { v287 } from "../kernel/db/migrations/0287.ts";
import { v288 } from "../kernel/db/migrations/0288.ts";
import { v289 } from "../kernel/db/migrations/0289.ts";
import { v290 } from "../kernel/db/migrations/0290.ts";
import { v291 } from "../kernel/db/migrations/0291.ts";
import { v292 } from "../kernel/db/migrations/0292.ts";
import { v293 } from "../kernel/db/migrations/0293.ts";
import { v294 } from "../kernel/db/migrations/0294.ts";
import { v295 } from "../kernel/db/migrations/0295.ts";
import { v296 } from "../kernel/db/migrations/0296.ts";

export { FILL_WIKI_NODES, METRIC_ORIGIN_MIGRATION };

/**
 * One SQLite file holds everything that is not a human-readable file:
 * sources and their chunks, the search index, memories, items, runs.
 * Wiki pages live as Markdown in the library (a Git repository); the
 * `pages` table is only their search projection.
 * Array positions are persisted in SQLite user_version and the PostgreSQL migration filenames.
 * Keep the existing order and append new core migrations at the end.
 */
export const migrations: readonly string[] = [
  ...v1To25,
  ...v26To65,
  ...v66To110,
  ...v111To147,
  FILE_REFS_MIGRATION,
  FILE_REF_TOMBSTONES_MIGRATION,
  ...v150To183,
  SITUATIONS_MIGRATION,
  `create table item_change_steps (
     id text primary key, change_id text not null references item_changes(id) on delete cascade,
     batch_id text not null, anchor text not null, item_id text not null, who text not null,
     step text not null, done_when text not null, waiting_for text, check_at text, state text not null,
     run_id text, ask_id text, result text, refs text, updated_at text not null);
   create index item_change_steps_change on item_change_steps(change_id,id);
   create index item_change_steps_batch on item_change_steps(batch_id,id);
   create index item_change_steps_ready on item_change_steps(check_at,batch_id) where state in ('pending','waiting');`,
  SITUATION_CHAT_MIGRATION,
  SITUATION_RULE_NAME_MIGRATION,
  HOOK_INBOX_MIGRATION,
  HOOK_BODY_HASH_MIGRATION,
  SITUATION_SPEAKER_MIGRATION,
  ...v191To200,
  PULLED_REPOSITORIES_MIGRATION,
  ...v202To221,
  SITUATION_WATCH_MIGRATION,
  ...v223To279,
  `alter table runs add column beneficiary_id text;
   alter table runs add column identity_id text;
   alter table runs add column payer_id text;`,
  `create table ask_other_recipients (user_id text not null, ask_id text not null references asks(id) on delete cascade,
    primary key(user_id,ask_id));
   create index ask_other_by_ask on ask_other_recipients(ask_id);`,
  ...v282,
  ...v283,
  ...v284,
  ...v285,
  ...v286,
  ...v287,
  ...v288,
  ...v289,
  ...v290,
  ...v291,
  ...v292,
  ...v293,
  ...v294,
  ...v295,
  ...v296,
];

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

/** `through` stops after that many migrations: only the PostgreSQL script generator (scripts/sql-pg-migration.ts) uses it. */
export function openDb(path: string, options: { through?: number } = {}): Db {
  const db = openSqliteFile(path);
  // synchronous = NORMAL: in WAL mode a commit no longer waits for fsync (the WAL is synced at
  // checkpoints); a power loss can drop the last commits but cannot corrupt the file.
  // wal_autocheckpoint: core/wal-checkpoint.ts checkpoints in a worker thread every few seconds; the
  // automatic checkpoint inside a commit (on this thread) is only the fallback that keeps the WAL
  // bounded when that worker is not running (about 40 MB of 4 KB pages, instead of SQLite's 1000).
  // journal_size_limit: a WAL that grew past 64 MB is cut back to it when it starts over.
  db.exec("pragma journal_mode = wal; pragma foreign_keys = on; pragma busy_timeout = 5000; pragma synchronous = normal; pragma wal_autocheckpoint = 10000; pragma journal_size_limit = 67108864;");
  sqliteFiles.set(db, path);
  let version = (db.prepare("pragma user_version").get() as { user_version: number }).user_version;
  // Plugin and operation branches used the first file-reference slot for their own schema.
  if (version === migrations.indexOf(FILE_REFS_MIGRATION) + 1 &&
      !db.prepare("select 1 from sqlite_schema where type='table' and name='stored_file_refs'").get()) {
    version--;
  }
  // The egress branch used the ledger's version for egress_runs. Replay the ledger
  // for those databases before applying the idempotent egress migration.
  if (version === migrations.indexOf(CHANGE_LEDGER_MIGRATION) + 1 &&
      !db.prepare("select 1 from sqlite_schema where type='table' and name='owner_choices'").get()) {
    version--;
  }
  for (let i = version; i < (options.through ?? migrations.length); i++) {
    db.exec("begin");
    try {
      // A capabilities database may already have migrated its observer role at the
      // version main used for the metric series index. Supply that missing index once.
      const fromCapabilitiesBranch = migrations[i] === MEMBER_CAPABILITIES_MIGRATION
        && db.prepare("select 1 from sqlite_schema where type='table' and name='member_capability_overrides'").get();
      db.exec(fromCapabilitiesBranch ? METRIC_SERIES_INDEX : migrations[i]);
      if (migrations[i] === PULLED_REPOSITORIES_MIGRATION) backfillPulledRepositories(db, dirname(path));
      db.exec(`pragma user_version = ${i + 1}`);
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  }
  exec(db, `create table if not exists omem_module_versions (
    module text primary key, version integer not null, updated_at text not null
  )`);
  if (options.through === undefined) try { migrateModules(db); } catch (error) { db.close(); throw error; } // no open handle left behind: the caller never got it
  migrateItemProviders(db);
  return db;
}

/** Join the caller's transaction when composing synchronous store operations. */
export function withinTx<T>(db: Db, fn: () => T): T {
  return inTx(db) ? fn() : tx(db, fn);
}

export function tx<T>(db: Db, fn: () => T, options: { mode?: "deferred" | "immediate" } = {}): T {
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
