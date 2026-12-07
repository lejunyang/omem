import type { App } from "../app.ts";
import { all, one, exec, sqlDriverDb } from "../db.ts";
import { postgresTextCapabilities, resolvePostgresTextRanking } from "../../search/postgres-text-ranking.ts";
import { recordPostgresTextStatus } from "../../search/postgres-text-status.ts";
import type { PostgresTextState } from "../../search/postgres-text-state.ts";
import { recordIncident } from "../incidents.ts";
import type { Config } from "../config.ts";
import { databaseSelection, postgresOptions } from "./config.ts";
import { driverDirectory, inspectDriver, installDriver, type DriverCheck } from "./dependencies.ts";
import { PostgresDriver } from "./index.ts";
import baselineCheck from "../../../drivers/postgres/baseline-check.json" with { type: "json" };

export const POSTGRES_DEVELOPMENT = "PostgreSQL 还在开发，服务不会用它；服务仍使用 SQLite";
export function driverStatus(config: Pick<Config, "database">, home: string): DriverCheck | undefined {
  if (databaseSelection(config.database).backend !== "postgres") return undefined;
  // The service asks this at start while it still runs on SQLite: a broken installation is reported, never thrown.
  try { return inspectDriver(driverDirectory(home)); }
  catch (error) { const message = (error as Error).message; return { ready: false, packages: [], problems: [message], message, command: "" }; }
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
    const db = sqlDriverDb(driver);
    const capabilities = postgresTextCapabilities(db);
    const version = one<{version: string}>(db,"select version() as version")!.version;
    const tables = new Set(all(db,`select tablename from pg_catalog.pg_tables where schemaname = 'public' and tablename in (${baselineCheck.tables.map(() => "?").join(",")}) limit ${baselineCheck.tables.length}`, ...baselineCheck.tables).map(row => row.tablename));
    const functions = new Set(all(db,`select distinct p.proname from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace where n.nspname = 'omem_compat' and p.proname in (${baselineCheck.functions.map(() => "?").join(",")}) limit ${baselineCheck.functions.length}`, ...baselineCheck.functions).map(row => row.proname));
    const missingTables = baselineCheck.tables.filter(table => !tables.has(table));
    const missingFunctions = baselineCheck.functions.filter(name => !functions.has(name));
    return { version, missingTables, missingFunctions, capabilities };
  } finally { driver.close(); }
}

/** Read-only startup probe for service status; no TextIndex or driver entry is installed. */
export async function probePostgresTextRanking(app: App) {
  let driver: PostgresDriver | undefined;
  try {
    const { connection, deadlineMillis } = postgresOptions(app.config.database, app.home);
    driver = new PostgresDriver({ dir: driverDirectory(app.home), connection, deadlineMillis });
    const db = sqlDriverDb(driver);
    exec(db, "set default_transaction_read_only=on");
    const capabilities = postgresTextCapabilities(db);
    const selection = await resolvePostgresTextRanking(app, capabilities);
    const state = one<{present:number}>(db, "select to_regclass('text_index_state') is not null present")!.present
      ? one<PostgresTextState>(db, "select active,building,kind,cursor from text_index_state where singleton=1") : undefined;
    recordPostgresTextStatus(app, { selection, state });
  } catch (error) {
    recordIncident(app, { area: "search", code: "postgres-text-probe", severity: "warn", message: `PostgreSQL 全文排序检测失败：${String(error)}`, fingerprint: "postgres-text-probe" });
  } finally { driver?.close(); }
}
