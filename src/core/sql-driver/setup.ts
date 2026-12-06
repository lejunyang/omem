import type { Config } from "../config.ts";
import { databaseSelection, postgresOptions } from "./config.ts";
import { driverDirectory, inspectDriver, installDriver } from "./dependencies.ts";
import { PostgresDriver } from "./index.ts";
import baselineCheck from "../../../drivers/postgres/baseline-check.json" with { type: "json" };

export const POSTGRES_DEVELOPMENT = "PostgreSQL 还在开发，服务不会用它；服务仍使用 SQLite";
export function driverStatus(config: Pick<Config, "database">, home: string) {
  if (databaseSelection(config.database).backend !== "postgres") return undefined;
  return inspectDriver(driverDirectory(home));
}
/** Only an explicitly selected backend may trigger networking during upgrade/setup. */
export function upgradeDriver(config: Pick<Config, "database">, home: string) {
  const status = driverStatus(config, home);
  if (!status || status.ready) return false;
  installDriver(driverDirectory(home)); return true;
}
export function checkPostgres(config: Pick<Config, "database">, home: string) {
  const { connection, deadlineMillis } = postgresOptions(config.database, home);
  const driver = new PostgresDriver({ dir: driverDirectory(home), connection, deadlineMillis });
  try {
    const version = driver.get("select version() as version")!.version as string;
    const tables = new Set(driver.all(`select tablename from pg_catalog.pg_tables where schemaname = 'public' and tablename in (${baselineCheck.tables.map(() => "?").join(",")}) limit ${baselineCheck.tables.length}`, ...baselineCheck.tables).map(row => row.tablename));
    const functions = new Set(driver.all(`select distinct p.proname from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace where n.nspname = 'omem_compat' and p.proname in (${baselineCheck.functions.map(() => "?").join(",")}) limit ${baselineCheck.functions.length}`, ...baselineCheck.functions).map(row => row.proname));
    const missingTables = baselineCheck.tables.filter(table => !tables.has(table));
    const missingFunctions = baselineCheck.functions.filter(name => !functions.has(name));
    return { version, missingTables, missingFunctions };
  } finally { driver.close(); }
}
