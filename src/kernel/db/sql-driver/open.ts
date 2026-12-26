import { sqlDriverDb, type Db } from "../../../core/db.ts";
import type { Config } from "../../../core/config.ts";
import { databaseSelection, postgresOptions } from "./config.ts";
import { driverDirectory, inspectDriver } from "./dependencies.ts";
import { PostgresDriver } from "./index.ts";
import { checkSchemaVersion, readSchemaState, DatabaseVersionError } from "./schema.ts";

/** The selected external database cannot be used: the service stops instead of falling back to SQLite. */
export class DatabaseStartError extends Error {
  constructor(message: string) {
    super(`${message}。omem 不会改用 SQLite（那样数据会分成两份）`);
    this.name = "DatabaseStartError";
  }
}

/**
 * An engine for the data directory's PostgreSQL database, without opening a connection yet. `readOnly`:
 * every transaction starts read-only (a startup setting, so a reconnect keeps it); a step that must take
 * a row lock opens its own `set transaction read write` (context/search/read-worker.ts).
 */
export function postgresDriver(home: string, config: Pick<Config, "database">, opts: { readOnly?: boolean } = {}): PostgresDriver {
  const dir = driverDirectory(home), check = inspectDriver(dir);
  if (!check.ready) throw new DatabaseStartError(`选了 PostgreSQL，但驱动依赖没有装好：${check.message}`);
  let options: ReturnType<typeof postgresOptions>;
  try { options = postgresOptions(config.database, home); }
  catch (error) { throw new DatabaseStartError(`PostgreSQL 连接设置有误：${(error as Error).message}；改好后运行 omem setup database --check`); }
  const connection = opts.readOnly ? { ...options.connection, options: "-c default_transaction_read_only=on" } : options.connection;
  return new PostgresDriver({ dir, connection, deadlineMillis: options.deadlineMillis, single: opts.readOnly });
}

/**
 * Open the selected PostgreSQL database for the service or one of its worker processes: connect once,
 * and check the structure version. Nothing is created or changed here.
 */
export async function openPostgresDb(home: string, config: Pick<Config, "database">, opts: { readOnly?: boolean } = {}): Promise<Db> {
  return (await openPostgres(home, config, opts)).db;
}
/** openPostgresDb, keeping the driver for native statements (`set transaction`, statement_timeout). */
export async function openPostgres(home: string, config: Pick<Config, "database">, opts: { readOnly?: boolean } = {}): Promise<{ db: Db; driver: PostgresDriver }> {
  const driver = postgresDriver(home, config, opts);
  try {
    let state: Awaited<ReturnType<typeof readSchemaState>>;
    try { state = await readSchemaState(driver); }
    catch (error) { throw new DatabaseStartError(`连不上 PostgreSQL：${(error as Error).message}；检查连接设置和数据库是否在运行，再运行 omem setup database --check`); }
    try { checkSchemaVersion(state); }
    catch (error) { throw error instanceof DatabaseVersionError ? new DatabaseStartError(error.message) : error; }
    return { db: sqlDriverDb(driver), driver };
  } catch (error) { await driver.close(); throw error; }
}

export function selectedBackend(config: Pick<Config, "database">) { return databaseSelection(config.database).backend; }
