import type { App } from "../../../core/app.ts";
import { all, one, exec, sqlDriverDb } from "../../../core/db.ts";
import { postgresTextCapabilities, resolvePostgresTextRanking } from "../../../context/search/postgres/postgres-text-ranking.ts";
import { recordPostgresTextStatus } from "../../../context/search/postgres/postgres-text-status.ts";
import type { PostgresTextState } from "../../../context/search/postgres/postgres-text-state.ts";
import { recordIncident } from "../../base/diagnostics/incidents.ts";
import type { Config } from "../../../core/config.ts";
import { databaseSelection, postgresOptions } from "./config.ts";
import { driverDirectory, inspectDriver, installDriver, mysqlManifest, postgresManifest, type DriverCheck } from "./dependencies.ts";
import { PostgresDriver } from "./index.ts";
import { mysqlDriver, postgresDriver } from "./open.ts";
import { migrateMysql } from "./mysql-schema.ts";
import { initSchema, migrateSchema, readSchemaState, requiredVersion, type SchemaState } from "./schema.ts";
import { choosePostgresTextRanking } from "../../../context/search/postgres/postgres-text-ranking.ts";
import baselineCheck from "../../../../drivers/postgres/baseline-check.json" with { type: "json" };

export function driverStatus(config: Pick<Config, "database">, home: string): DriverCheck | undefined {
  const { backend } = databaseSelection(config.database);
  if (backend === "sqlite") return undefined;
  const manifest = backend === "mysql" ? mysqlManifest : postgresManifest;
  // Health asks this while the service runs: a broken installation is reported, never thrown.
  try { return inspectDriver(driverDirectory(home, process.env, manifest), manifest); }
  catch (error) { const message = (error as Error).message; return { ready: false, packages: [], problems: [message], message, command: "" }; }
}
/** Only an explicitly selected backend may trigger networking during upgrade/setup. */
export function upgradeDriver(config: Pick<Config, "database">, home: string) {
  const status = driverStatus(config, home);
  if (!status || status.ready) return false;
  const manifest = databaseSelection(config.database).backend === "mysql" ? mysqlManifest : postgresManifest;
  installDriver(driverDirectory(home, process.env, manifest), { manifest }); return true;
}
export async function migrateDatabase(config: Pick<Config, "database">, home: string) {
  if (databaseSelection(config.database).backend === "mysql") {
    const driver = mysqlDriver(home, config);
    try { return await migrateMysql(driver); } finally { await driver.close(); }
  }
  return migratePostgres(config, home);
}
export async function checkPostgres(config: Pick<Config, "database">, home: string) {
  const { connection, deadlineMillis } = postgresOptions(config.database, home);
  const driver = new PostgresDriver({ dir: driverDirectory(home), connection, deadlineMillis, single: true });
  try {
    const db = sqlDriverDb(driver);
    const capabilities = await postgresTextCapabilities(db);
    const version = (await one<{version: string}>(db,"select version() as version"))!.version;
    const tables = new Set((await all(db,`select tablename from pg_catalog.pg_tables where schemaname = 'public' and tablename in (${baselineCheck.tables.map(() => "?").join(",")}) limit ${baselineCheck.tables.length}`, ...baselineCheck.tables)).map(row => row.tablename));
    const functions = new Set((await all(db,`select distinct p.proname from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace where n.nspname = 'omem_compat' and p.proname in (${baselineCheck.functions.map(() => "?").join(",")}) limit ${baselineCheck.functions.length}`, ...baselineCheck.functions)).map(row => row.proname));
    const missingTables = baselineCheck.tables.filter(table => !tables.has(table));
    const missingFunctions = baselineCheck.functions.filter(name => !functions.has(name));
    return { version, missingTables, missingFunctions, capabilities, schema: await readSchemaState(driver), required: requiredVersion() };
  } finally { await driver.close(); }
}
export function describeSchemaState(state: SchemaState, required = requiredVersion()): string {
  if (state.kind === "empty") return "库是空的：运行 omem setup database --init 装表";
  if (state.kind === "importing") return "正在从 SQLite 搬入，或上次没有搬完：运行 omem setup database --import-sqlite 接着搬";
  if (state.kind === "foreign") return `库里有 ${state.tables} 张表，但没有 omem 的结构版本记录；初始化只在空库上做`;
  if (state.version < required) return `结构版本 ${state.version}，这一版需要 ${required}：运行 omem setup database --migrate`;
  if (state.version > required) return `结构版本 ${state.version}，比这一版 omem（${required}）新：先升级 omem`;
  return `结构版本 ${state.version}，和这一版 omem 一致`;
}
/**
 * Install the baseline into an empty database. The full-text ranking is chosen as the service would
 * (vectors counted as available when an embedding provider is configured); a different choice at the
 * first start rebuilds beside it.
 */
export async function initPostgres(config: Pick<Config, "database" | "embeddings">, home: string) {
  const driver = postgresDriver(home, config);
  try {
    const capabilities = await postgresTextCapabilities(sqlDriverDb(driver));
    const ranking = choosePostgresTextRanking(capabilities, config.embeddings.provider !== "none", config.database.postgres?.textRanking);
    return { ...await initSchema(driver, ranking.ranking), ranking };
  } finally { await driver.close(); }
}
/** Run the PostgreSQL scripts for the SQLite migrations after the database's version. */
export async function migratePostgres(config: Pick<Config, "database">, home: string) {
  const driver = postgresDriver(home, config);
  try { return await migrateSchema(driver); } finally { await driver.close(); }
}

/** Read-only startup probe for service status; no TextIndex or driver entry is installed. */
export async function probePostgresTextRanking(app: App) {
  let driver: PostgresDriver | undefined;
  try {
    const { connection, deadlineMillis } = postgresOptions(app.config.database, app.home);
    driver = new PostgresDriver({ dir: driverDirectory(app.home), connection, deadlineMillis, single: true });
    const db = sqlDriverDb(driver);
    await exec(db, "set default_transaction_read_only=on");
    const capabilities = await postgresTextCapabilities(db);
    const selection = await resolvePostgresTextRanking(app, capabilities);
    const state = (await one<{present:number}>(db, "select to_regclass('text_index_state') is not null present"))!.present
      ? await one<PostgresTextState>(db, "select active,building,kind,cursor from text_index_state where singleton=1") : undefined;
    await recordPostgresTextStatus(app, { selection, state });
  } catch (error) {
    await recordIncident(app, { area: "search", code: "postgres-text-probe", severity: "warn", message: `PostgreSQL 全文排序检测失败：${String(error)}`, fingerprint: "postgres-text-probe" });
  } finally { await driver?.close(); }
}
