import { existsSync, readFileSync } from "node:fs";
import { setImmediate as drainNative } from "node:timers/promises";
import { isAsyncFunction } from "node:util/types";
import * as sync from "../kernel/db/sync.ts";
import { openSqliteFile, sqliteFilePath, sqliteFiles, type Db, type SqlChanges, type SqlColumn, type SqlParams, type SqlRow } from "../kernel/db/sync.ts";
import type { MysqlDriver } from "../kernel/db/sql-driver/mysql-driver.ts";
import type { WireValue } from "../kernel/db/sql-driver/types.ts";
import { externalEngine, requireSqlite, type DbEngine, type How } from "../kernel/db/engine.ts";
import { DbThreads } from "../kernel/db/threads.ts";
import { SQL_RECORDING, SQL_RESULT_RECORDING, recordSql, recordCall } from "../kernel/db/sql-record.ts";
import { currentTurn, inTurn, mayWrite, openTxOf, dbTurn, type OpenTx, type TxEnd } from "../kernel/db/turn.ts";
import { migrateModules, requireCurrentModules } from "../kernel/modules/migrations.ts";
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
import { v332 } from "../kernel/db/migrations/0322-0346/0332.ts";
import { v333 } from "../kernel/db/migrations/0322-0346/0333.ts";
import { v334 } from "../kernel/db/migrations/0322-0346/0334.ts";
import { v335 } from "../kernel/db/migrations/0322-0346/0335.ts";
import { v336 } from "../kernel/db/migrations/0322-0346/0336.ts";
import { v337 } from "../kernel/db/migrations/0322-0346/0337.ts";
import { v338 } from "../kernel/db/migrations/0322-0346/0338.ts";
import { v339 } from "../kernel/db/migrations/0322-0346/0339.ts";
import { v340 } from "../kernel/db/migrations/0322-0346/0340.ts";
import { v341 } from "../kernel/db/migrations/0322-0346/0341.ts";
import { v342 } from "../kernel/db/migrations/0322-0346/0342.ts";
import { v343 } from "../kernel/db/migrations/0322-0346/0343.ts";
import { v344 } from "../kernel/db/migrations/0322-0346/0344.ts";
import { v345 } from "../kernel/db/migrations/0322-0346/0345.ts";
import { v346 } from "../kernel/db/migrations/0322-0346/0346.ts";
import { v347 } from "../kernel/db/migrations/0347-0371/0347.ts";
import { v348 } from "../kernel/db/migrations/0347-0371/0348.ts";
import { v349 } from "../kernel/db/migrations/0347-0371/0349.ts";

export { dbBackend, requireSqlite, sqlDriverDb, SqliteOnlyError, type DbBackend } from "../kernel/db/engine.ts";
export { noteWalUse, openSqliteFile, sqliteFunction, sqliteFilePath, walFileBytes, walFrameBytes } from "../kernel/db/sync.ts";
export type { Db, SqlChanges, SqlColumn, SqlParams, SqlRow, WalSeen } from "../kernel/db/sync.ts";
export { apart, dbAfter, dbBegun, dbEvent, dbLater, dbRead, dbStart, dbTurn, dbTurnAtFirstQuery, oneAtATime } from "../kernel/db/turn.ts";

export const BASELINE_VERSION = 296;
/** Append core migrations in order. The first entry upgrades the baseline to version 297. */
export const migrations: readonly string[] = [...v297, ...v298, ...v299, ...v300, ...v301, ...v302, ...v303, ...v304, ...v305, ...v306, ...v307, ...v308, ...v309, ...v310, ...v311, ...v312, ...v313, ...v314, ...v315, ...v316, ...v317, ...v318, ...v319, ...v320, ...v321, ...v322, ...v323, ...v324, ...v325, ...v326, ...v327, ...v328, ...v329, ...v330, ...v331, ...v332, ...v333, ...v334, ...v335, ...v336, ...v337, ...v338, ...v339, ...v340, ...v341, ...v342, ...v343, ...v344, ...v345, ...v346, ...v347, ...v348, ...v349];
export const SCHEMA_VERSION = BASELINE_VERSION + migrations.length;

export function sqliteUpgradeMessage(version: number): string {
  return `这份库是第 ${version} 版，比基线（${BASELINE_VERSION}）旧；先用并基线之前的版本（dbece9793）打开一次升到 ${BASELINE_VERSION}`;
}

/** `through` is an absolute core version. A peer snapshot must already have a version, even if empty. */
type SqliteOpenOptions =
  | { through?: number; snapshot?: boolean; worker?: false; readOnly?: false }
  | ({ worker: true; readOnly?: false } | { readOnly: true; worker?: false }) & { through?: never; snapshot?: never };

export function openDb(path: string, options: SqliteOpenOptions = {}): Db {
  const reader = options.readOnly ? "状态查询" : options.worker ? "子进程" : null;
  if (reader && !existsSync(path)) throw new Error(`${reader}找不到服务的数据库，请先核实数据目录`);
  const db = openSqliteFile(path, { timeout: 5000, readOnly: !!options.readOnly });
  try {
    const version = sync.sqliteOne<{ user_version: number }>(db, "pragma user_version")!.user_version;
    if (reader) {
      if (version !== SCHEMA_VERSION)
        throw new Error(`${reader}与数据库的结构版本不一致（需要 ${SCHEMA_VERSION}，当前 ${version}），请先核实服务版本再重试`);
      requireCurrentModules(db, reader);
      // The service status command must not change journal mode or initialize a store.
      if (options.readOnly) {
        sqliteFiles.set(db, path);
        return db;
      }
    }
    // Changing journal_mode writes the file, so reject old databases first.
    if (version < BASELINE_VERSION && (version !== 0 || options.snapshot || sync.sqliteOne(db, "select 1 from sqlite_schema limit 1"))) {
      throw new Error(sqliteUpgradeMessage(version));
    }
    // synchronous = NORMAL: in WAL mode a commit no longer waits for fsync (the WAL is synced at
    // checkpoints); a power loss can drop the last commits but cannot corrupt the file.
    // wal_autocheckpoint: core/wal-checkpoint.ts checkpoints in a worker thread every few seconds; the
    // automatic checkpoint inside a commit (on this thread) is only the fallback that keeps the WAL
    // bounded when that worker is not running (about 40 MB of 4 KB pages, instead of SQLite's 1000).
    // journal_size_limit: a WAL that grew past 64 MB is cut back to it when it starts over.
    sync.exec(db, "pragma journal_mode = wal; pragma foreign_keys = on; pragma synchronous = normal; pragma wal_autocheckpoint = 10000; pragma journal_size_limit = 67108864;");
    sqliteFiles.set(db, path);
    return options.worker ? db : installSchema(db, version, options.through);
  } catch (error) {
    db.close();
    throw error;
  }
}

/** A private, encrypted working copy with the same trusted schema as this installation. */
export async function openScratchDb(directory: string): Promise<Db> {
  const { encryptedScratch } = await import("../kernel/db/encrypted-scratch.ts");
  const db = await encryptedScratch(directory);
  try {
    installSchema(db, 0);
    connOf(db).scratch = sync.scratchStatements(db);
    return db;
  } catch (error) { db.close(); throw error; }
}

function installSchema(db: Db, version: number, through?: number) {
  while (version < (through ?? SCHEMA_VERSION)) {
    const next = version === 0 ? BASELINE_VERSION : version + 1;
    const sql = version === 0
      ? readFileSync(new URL("../kernel/db/baseline.sql", import.meta.url), "utf8").replaceAll("\r\n", "\n")
      : migrations[version - BASELINE_VERSION];
    sync.tx(db, () => {
      sync.exec(db, sql);
      sync.exec(db, `pragma user_version = ${next}`);
    });
    version = next;
  }
  if (through === undefined) migrateModules(db);
  return db;
}

/**
 * SQLite services use DbThreads. External databases supply their engine when opened.
 * SQLite commands, migrations and reader processes execute locally.
 *
 * What reads and then writes what follows from it runs in a `turn` or a `tx` (kernel/db/turn.ts): others get in at every query.
 */
type Conn = { engine: DbEngine | null; scratch?: ReturnType<typeof sync.scratchStatements>; txOpen: boolean; line: (() => void)[] };
const conns = new WeakMap<Db, Conn>();
const connOf = (db: Db): Conn => { let c = conns.get(db); if (!c) conns.set(db, (c = { engine: externalEngine(db) ?? null, txOpen: false, line: [] })); return c; };

/** From here on the main thread only sends this database's queries. Off with OMEM_DB_THREADS=0: they run where they are asked, as before. */
export function startDbThreads(db: Db): boolean {
  const path = sqliteFilePath(db), c = connOf(db);
  if (!path || process.env.OMEM_DB_THREADS === "0") return false;
  c.engine ??= new DbThreads(path);
  return true;
}
/** Close after the last query. SQLite can keep using the original file handle. */
export async function stopDbThreads(db: Db): Promise<void> {
  const c = connOf(db), engine = c.engine;
  c.engine = externalEngine(db) ?? null;
  await engine?.close();
}
export const dbThreads = (db: Db) => connOf(db).engine;

const closeTx = (c: Conn) => { c.txOpen = false; for (const go of c.line.splice(0)) go(); };
/** Behind the open transaction: on its connection, everything would be part of it. */
const behindTx = async (c: Conn) => { while (c.txOpen) await new Promise<void>((go) => { c.line.push(go); }); };

const WRITES = /^\s*(?:insert|update|delete|replace|create|drop|alter|savepoint|release|rollback|vacuum|analyze|reindex|attach|detach|pragma)\b|^\s*with\b[\s\S]*\b(?:insert into|update|delete from)\b/i;
function here(db: Db, how: How, sql: string, params: SqlParams): unknown {
  return how === "all" ? sync.all(db, sql, ...params) : how === "get" ? sync.one(db, sql, ...params) : how === "run" ? sync.run(db, sql, ...params) : sync.exec(db, sql);
}
async function send(db: Db, how: How, sql: string, params: SqlParams, writes: boolean, first: boolean): Promise<unknown> {
  const c = connOf(db);
  const tx = openTxOf(db);
  if (c.scratch?.needsDrain(params)) await drainNative();
  if (!tx && c.txOpen && (writes || !c.engine)) await behindTx(c);
  if (c.scratch) return c.scratch.query(how, sql, params);
  if (!c.engine) return here(db, how, sql, params);
  const result = tx || writes ? c.engine.write(how, sql, params, tx ? "tx" : "alone") : c.engine.read(how as "all" | "get", sql, params, first);
  if (!SQL_RECORDING) return result;
  const entry = how === "get" ? "one" : how, frames = recordSql(entry, sql);
  return result.then(
    value => recordCall(db, entry, how, sql, params, () => value, frames),
    error => recordCall(db, entry, how, sql, params, () => { throw error; }, frames),
  );
}
function ask(db: Db, how: How, sql: string, params: SqlParams): Promise<unknown> {
  checkTxHook();
  const writes = how === "run" || how === "exec" || WRITES.test(sql), t = currentTurn();
  if (t) return inTurn(t, sql, () => send(db, how, sql, params, writes, true));
  if (writes) mayWrite(sql);
  return writes ? dbTurn(() => ask(db, how, sql, params)) : send(db, how, sql, params, writes, false);
}

/** 只读的 MySQL 原生查询，不占“这一轮”。在事务里走写连接，和 all 一样看得到这笔事务写的行。 */
export async function mysqlRead<T = SqlRow>(db: Db, sql: string, values: WireValue[]): Promise<T[]> {
  checkTxHook();
  const driver = externalEngine(db) as MysqlDriver, t = currentTurn();
  const read = () => openTxOf(db) ? driver.native(sql, values) : driver.nativeRead(sql, values, !!t);
  return (t ? inTurn(t, sql, read) : read()) as Promise<T[]>;
}
/** MySQL 全文和搬入的写入用驱动原生语句，和普通写入共用当前事务及写连接。 */
export async function mysqlRows<T = SqlRow>(db: Db, sql: string, values?: WireValue[]): Promise<T[]> {
  checkTxHook();
  const driver = externalEngine(db) as MysqlDriver;
  return dbTurn(() => inTurn(currentTurn()!, sql, () => driver.native(sql, values) as Promise<T[]>));
}

export function all<T = SqlRow>(db: Db, sql: string, ...params: SqlParams): Promise<T[]> { return ask(db, "all", sql, params) as Promise<T[]>; }
export function one<T = SqlRow>(db: Db, sql: string, ...params: SqlParams): Promise<T | undefined> { return ask(db, "get", sql, params) as Promise<T | undefined>; }
export function run(db: Db, sql: string, ...params: SqlParams): Promise<SqlChanges> { return ask(db, "run", sql, params) as Promise<SqlChanges>; }
/** Execute scripts and DDL; parameters belong in run/stmt. */
export function exec(db: Db, sql: string): Promise<void> { return ask(db, "exec", sql, []) as Promise<void>; }
/** With replace=false, reserve a durable key exactly once. */
export async function setKv(db: Db, key: string, value: string, replace = true): Promise<boolean> {
  return (await run(db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value where ?=1",
    key, value, Number(replace))).changes === 1;
}
/** One statement asked again and again. */
export interface SqlStatement {
  all(...params: SqlParams): Promise<SqlRow[]>;
  get(...params: SqlParams): Promise<SqlRow | undefined>;
  run(...params: SqlParams): Promise<SqlChanges>;
  iterate(...params: SqlParams): AsyncGenerator<SqlRow>;
}
export function stmt(db: Db, sql: string): SqlStatement {
  return { all: (...p) => all(db, sql, ...p), get: (...p) => one(db, sql, ...p), run: (...p) => run(db, sql, ...p), iterate: (...p) => iterate(db, sql, ...p) };
}
/** Row by row, for what is too much to hold at once: `for await (const row of iterate(…))`. */
export async function* iterate<T = SqlRow>(db: Db, sql: string, ...params: SqlParams): AsyncGenerator<T> {
  checkTxHook();
  const c = connOf(db);
  if (openTxOf(db) && c.engine) { yield* await all<T>(db, sql, ...params); return; }
  if (!c.engine) {
    if (c.txOpen && !openTxOf(db)) await behindTx(c);
    if (!c.scratch) { yield* sync.iterate<T>(db, sql, ...params); return; }
    for (const row of c.scratch.iterate(sql, params)) {
      if (c.scratch.needsDrain(Object.values(row))) {
        const t = currentTurn();
        await (t ? inTurn(t, sql, () => drainNative()) : drainNative());
      }
      yield row as T;
    }
    return;
  }
  const pieces = c.engine.scan(sql, params);
  const frames = SQL_RECORDING ? recordSql("stmt", sql) : undefined;
  const seen: unknown[] | undefined = SQL_RESULT_RECORDING ? [] : undefined;
  try {
    for (;;) {
      const t = currentTurn(), piece = await (t ? inTurn(t, sql, () => pieces.next()) : pieces.next());
      if (piece.done) return;
      if (seen) {
        for (const row of piece.value) { seen.push(row); yield row as T; }
      } else yield* piece.value as T[];
    }
  } finally {
    await pieces.return(undefined);
    if (seen) recordCall(db, "stmt", "iterate", sql, params, () => seen, frames);
  }
}

/** SQLite file management and catalogue reads, separate from portable SQL. Refused on other backends. */
export async function sqliteAll<T = SqlRow>(db: Db, sql: string, ...params: SqlParams): Promise<T[]> { requireSqlite(db, "SQLite 目录与文件查询"); return all<T>(db, sql, ...params); }
export async function sqliteOne<T = SqlRow>(db: Db, sql: string, ...params: SqlParams): Promise<T | undefined> { requireSqlite(db, "SQLite 目录与文件查询"); return one<T>(db, sql, ...params); }
export async function sqliteRun(db: Db, sql: string, ...params: SqlParams): Promise<SqlChanges> { requireSqlite(db, "SQLite 文件操作"); return run(db, sql, ...params); }
export async function sqliteExec(db: Db, sql: string): Promise<void> { requireSqlite(db, "SQLite 文件操作"); return exec(db, sql); }

export const inTx = (db: Db): boolean => !!openTxOf(db);
// 回调全程同步，没有别的任务能在这段时间进入。
let runningTxHook = false;
function checkTxHook() {
  if (runningTxHook) throw new Error("事务收尾时不能查询数据库、开启事务或登记回调");
}

/** 同步文件操作跟随当前事务。提交后按登记顺序收尾，回滚时反向恢复。回调里不能查库。 */
export function onTxEnd(db: Db, handlers: TxEnd): void {
  checkTxHook();
  const active = openTxOf(db);
  if (!active) throw new Error("onTxEnd 需要当前数据库有打开的事务");
  if (isAsyncFunction(handlers.rollback) || isAsyncFunction(handlers.committed)) throw new Error("事务收尾回调必须同步");
  (active.effects ??= []).push(handlers);
}

function finishEffects(effects: TxEnd[], action: "rollback" | "committed", from = 0) {
  const errors: unknown[] = [];
  const pending = action === "rollback" ? effects.splice(from).reverse() : effects;
  runningTxHook = true;
  try {
    for (const handlers of pending) {
      try {
        const result: unknown = handlers[action]?.();
        if (result instanceof Promise) {
          result.catch(() => {});
          throw new Error("事务收尾回调必须同步");
        }
      } catch (error) { errors.push(error); }
    }
  } finally { runningTxHook = false; pending.length = 0; }
  if (!errors.length) return;
  if (action === "committed") throw new AggregateError(errors, "数据库已提交，事务收尾失败");
  try { console.error("[omem] 事务回滚时恢复失败", errors); } catch { /* 日志也不能盖过事务原来的错误。 */ }
}

/** Join the caller's transaction when composing store operations. */
export async function withinTx<T>(db: Db, fn: () => T | Promise<T>): Promise<T> { return inTx(db) ? fn() : tx(db, fn); }

/**
 * All of `fn`'s writes, or none; its own queries only, nobody else's come in between. Inside another transaction it is a
 * part of that one: thrown out of `fn`, only its own writes are taken back, and whoever catches the error goes on
 * with the rest (`withinTx` leaves them in). Nothing but queries is waited for in here: others' writes wait for its end.
 */
export function tx<T>(db: Db, fn: () => T | Promise<T>, options: { mode?: "deferred" | "immediate" } = {}): Promise<T> {
  checkTxHook();
  if (options.mode !== "deferred") mayWrite("transaction");
  return dbTurn(async () => {
    const t = currentTurn()!, c = connOf(db), outer = openTxOf(db);
    if (outer) {
      const part = `part_${++outer.parts}`;
      await exec(db, `savepoint ${part}`);
      const mark = outer.effects?.length ?? 0;
      try {
        const result = await fn();
        await exec(db, `release savepoint ${part}`);
        return result;
      } catch (error) {
        // A full disk ends the whole transaction by itself: there is nothing left to go back to.
        await exec(db, `rollback to savepoint ${part}`).then(() => exec(db, `release savepoint ${part}`)).catch(() => {});
        if (outer.effects) finishEffects(outer.effects, "rollback", mark);
        throw error;
      }
    }
    const say = (what: "begin" | "commit" | "rollback") => inTurn(t, what, async () => {
      if (!c.engine) return what === "begin" ? sync.begin(db, options.mode) : what === "commit" ? sync.commit(db) : sync.exec(db, "rollback");
      await c.engine.write("exec", what === "begin" && options.mode !== "deferred" ? "begin immediate" : what, [], what === "begin" ? "begin" : "tx");
    });
    if (c.txOpen) await behindTx(c);
    c.txOpen = true;
    try {
      await say("begin");
      const active: OpenTx = { db, id: ++txs, parts: 0 };
      t.tx = active;
      let result: T;
      try {
        result = await fn();
        await say("commit");
      } catch (error) {
        await say("rollback").catch(() => {});
        t.tx = null;
        if (active.effects) finishEffects(active.effects, "rollback");
        throw error;
      }
      t.tx = null;
      if (active.effects) finishEffects(active.effects, "committed");
      return result;
    } finally { t.tx = null; closeTx(c); }
  });
}
let txs = 0;
