import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SCHEMA_VERSION } from "../../../core/db.ts";
import type { PostgresDriver } from "./index.ts";
import { WRITER_LOCK_KEY } from "./index.ts";
import { modules } from "../../modules/host.ts";
import { MODULE_VERSIONS_TABLE } from "../../modules/migrations.ts";
export { MODULE_VERSIONS_TABLE } from "../../modules/migrations.ts";
import type { TextRanking } from "../../../context/search/postgres/postgres-text-ranking.ts";

/**
 * PostgreSQL structure versions. A PostgreSQL database records which SQLite version its
 * structure corresponds to: a new database installs the current baseline (generated from a fully
 * migrated SQLite file by scripts/sql-pg-schema.ts), and an older one runs one script per later
 * SQLite migration from schema/postgres/migrations/<version>.sql. The service only reads the version.
 */
export const SCHEMA_TABLE = "omem_schema_version";
export const SCHEMA_MIGRATIONS_TABLE = "omem_schema_migrations";
/** Fixed upgrade floor. Every later SQLite migration needs a PostgreSQL script. */
export const POSTGRES_FIRST_VERSION = 296;
export const requiredVersion = () => SCHEMA_VERSION;
export const INIT_COMMAND = "omem setup database --init";
export const MIGRATE_COMMAND = "omem setup database --migrate";
export const MIGRATION_GENERATOR = "node scripts/sql-pg-migration.ts";
/** Progress of `omem setup database --import-sqlite` (kernel/db/sql-driver/import-sqlite.ts); present only while an import is unfinished. */
export const IMPORT_PROGRESS_TABLE = "omem_import_progress";
export const IMPORT_COMMAND = "omem setup database --import-sqlite";

/** Source checkout: <root>/schema/postgres; built package: dist/src/kernel/db/sql-driver → <root>/schema/postgres. */
export function schemaDir(backend: "postgres" | "mysql" = "postgres"): string {
  for (const url of [new URL(`../../../../schema/${backend}/`, import.meta.url), new URL(`../../../../../schema/${backend}/`, import.meta.url)]) {
    const dir = fileURLToPath(url);
    if (existsSync(join(dir, "baseline.sql"))) return dir;
  }
  throw new Error(`这份 omem 里没有 ${backend === "mysql" ? "MySQL" : "PostgreSQL"} 基线脚本（schema/${backend}/baseline.sql）`);
}
export function baselineVersion(dir = schemaDir()): number {
  const match = /SQLite 最终结构版本 (\d+)/.exec(readFileSync(join(dir, "baseline.sql"), "utf8").slice(0, 400));
  if (!match) throw new Error("schema/postgres/baseline.sql 缺少版本说明行");
  return Number(match[1]);
}
export function baselineModuleVersions(dir = schemaDir()): Record<string, number> {
  const text = /^-- 模块结构版本 (.*)$/m.exec(readFileSync(join(dir, "baseline.sql"), "utf8"))?.[1];
  return Object.fromEntries((text ? text.split(",") : []).map(entry => {
    const [id, version] = entry.split("="); return [id, Number(version)];
  }));
}
export const migrationName = (version: number) => `${String(version).padStart(4, "0")}.sql`;
export function migrationPath(version: number, dir = schemaDir()) { return join(dir, "migrations", migrationName(version)); }
/** Versions after the first baseline whose PostgreSQL script is missing. */
export function missingMigrationScripts(dir = schemaDir(), required = requiredVersion()): number[] {
  const present = new Set(existsSync(join(dir, "migrations")) ? readdirSync(join(dir, "migrations")) : []);
  const missing: number[] = [];
  for (let version = POSTGRES_FIRST_VERSION + 1; version <= required; version++) if (!present.has(migrationName(version))) missing.push(version);
  return missing;
}

export type SchemaState =
  | { kind: "empty" }
  | { kind: "foreign"; tables: number }
  /** An import from SQLite started and has not finished: the version row comes back when it does. */
  | { kind: "importing" }
  | { kind: "versioned"; version: number; baselineVersion: number; dialect: string; moduleVersions: Record<string, number> };
/** Catalog reads only; works on a read-only connection. */
export async function readSchemaState(driver: PostgresDriver): Promise<SchemaState> {
  const present = (await driver.native(`select to_regclass('${SCHEMA_TABLE}') is not null as present`))[0].present;
  if (present) {
    const row = (await driver.native(`select version, baseline_version, dialect from ${SCHEMA_TABLE} where singleton = 1`))[0];
    if (row) {
      const hasModules = (await driver.native(`select to_regclass('${MODULE_VERSIONS_TABLE}') is not null as present`))[0].present;
      const moduleVersions = Object.fromEntries(hasModules ? (await driver.native(`select module, version from ${MODULE_VERSIONS_TABLE}`)).map(r => [String(r.module), Number(r.version)]) : []);
      return { kind: "versioned", version: Number(row.version), baselineVersion: Number(row.baseline_version), dialect: String(row.dialect), moduleVersions };
    }
    if ((await driver.native(`select to_regclass('${IMPORT_PROGRESS_TABLE}') is not null as present`))[0].present) return { kind: "importing" };
  }
  const tables = Number((await driver.native(`select count(*) as n from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r','v','p') and (n.nspname = current_schema() or n.nspname = 'omem_compat')`))[0].n);
  const compat = (await driver.native("select count(*) as n from pg_catalog.pg_namespace where nspname = 'omem_compat'"))[0].n;
  return tables || Number(compat) ? { kind: "foreign", tables } : { kind: "empty" };
}

export class DatabaseVersionError extends Error {
  readonly command?: string;
  constructor(message: string, command?: string) { super(command ? `${message}。运行 ${command}` : message); this.name = "DatabaseVersionError"; this.command = command; }
}
/** What the service needs before it may use the database; it never changes the structure itself. */
export function checkSchemaVersion(state: SchemaState, required = requiredVersion()) {
  if (state.kind === "empty") throw new DatabaseVersionError("PostgreSQL 库是空的，还没有装 omem 的表", INIT_COMMAND);
  if (state.kind === "importing") throw new DatabaseVersionError("PostgreSQL 库正在从 SQLite 搬入，或上次没有搬完", IMPORT_COMMAND);
  if (state.kind === "foreign") throw new DatabaseVersionError(`PostgreSQL 库里已有 ${state.tables} 张表，但没有 omem 的结构版本记录（${SCHEMA_TABLE}）；换一个空库，或确认它是 omem 的库后联系部署方处理`);
  if (state.dialect !== "postgres") throw new DatabaseVersionError(`结构版本记录的方言是 ${state.dialect}，不是 postgres`);
  if (state.version < required) throw new DatabaseVersionError(`PostgreSQL 库的结构版本是 ${state.version}，这一版 omem 需要 ${required}`, MIGRATE_COMMAND);
  if (state.version > required) throw new DatabaseVersionError(`PostgreSQL 库的结构版本是 ${state.version}，比这一版 omem（${required}）新；先升级 omem`);
  checkModuleVersions(state.moduleVersions);
}

export function checkModuleVersions(versions: Record<string, number>, allowOlder = false, backend = "PostgreSQL") {
  for (const m of modules()) {
    const current = versions[m.id] ?? 0, required = m.migrations?.length ?? 0;
    if (!allowOlder && current < required) throw new DatabaseVersionError(`${backend} 模块 ${m.id} 的结构版本是 ${current}，这一版 omem 需要 ${required}`, MIGRATE_COMMAND);
    if (current > required) throw new DatabaseVersionError(`${backend} 模块 ${m.id} 的结构版本是 ${current}，比这一版 omem（${required}）新；先升级 omem`);
  }
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
/** The generated files open and close their own transaction; the installer runs them inside one. */
const body = (text: string) => text.replace(/^\s*begin;\s*$/gim, "").replace(/^\s*commit;\s*$/gim, "");
const textDdl: Record<TextRanking, string[]> = { ts_rank: ["text-index.sql"], bm25: ["text-index-bm25.sql"], pg_textsearch: ["text-index-pg-textsearch.sql"] };
/**
 * Rows the SQLite migrations insert into a new database (test/kernel/db/db-entry-postgres.test.ts compares them
 * with a freshly migrated SQLite file).
 */
export const POSTGRES_SEED = `insert into users(id, name, role, created_at) values ('owner', '本人', 'owner', omem_compat.now_ms());
insert into kv(key, value) values ('item_expiry_since', omem_compat.now_ms());
`;

/** Install the current baseline into an empty database, in one transaction. Refuses anything else. */
export async function initSchema(driver: PostgresDriver, ranking: TextRanking, dir = schemaDir()): Promise<{ version: number }> {
  const version = baselineVersion(dir), required = requiredVersion();
  if (version !== required) throw new DatabaseVersionError(`schema/postgres/baseline.sql 是第 ${version} 版，这一版 omem 需要 ${required}；安装包不完整，或开发时没有重新生成（node scripts/sql-pg-schema.ts）`);
  const moduleVersions = baselineModuleVersions(dir);
  for (const m of modules()) if ((moduleVersions[m.id] ?? 0) !== (m.migrations?.length ?? 0))
    throw new DatabaseVersionError(`schema/postgres/baseline.sql 的模块 ${m.id} 版本与这一版 omem 不符；重新生成（node scripts/sql-pg-schema.ts）`);
  const files = ["compat.sql", "baseline.sql", "triggers.sql", "text-index-state.sql", ...textDdl[ranking]];
  const texts = files.map(file => readFileSync(join(dir, file), "utf8"));
  const baseline = texts[1];
  await driver.nativeScript("begin");
  try {
    // Two installers at once: the second waits here, then sees a non-empty database.
    await driver.native(`select pg_advisory_xact_lock(${WRITER_LOCK_KEY})`);
    const state = await readSchemaState(driver);
    if (state.kind !== "empty") throw new DatabaseVersionError(state.kind === "versioned"
      ? `PostgreSQL 库已经初始化过（结构版本 ${state.version}）；要升级用 ${MIGRATE_COMMAND}` : state.kind === "importing" ? `PostgreSQL 库里有一次没搬完的 SQLite 导入；接着搬用 ${IMPORT_COMMAND}`
      : `PostgreSQL 库不是空的（已有 ${state.tables} 张表）；初始化只在空库上做`);
    if (ranking === "pg_textsearch") await driver.nativeScript("create extension if not exists pg_textsearch");
    await driver.nativeScript(texts.map(body).join("\n;\n"));
    await driver.nativeScript(POSTGRES_SEED);
    await driver.native("insert into text_index_state(singleton, active, building, kind, cursor) values (1, $1, null, 'chunk', '')", [ranking]);
    await driver.nativeScript(`create table ${SCHEMA_TABLE} (
      singleton integer primary key check (singleton = 1),
      dialect text not null,
      version integer not null,
      baseline_version integer not null,
      baseline_sha256 text not null,
      installed_at text not null,
      updated_at text not null
    );
    create table ${SCHEMA_MIGRATIONS_TABLE} (version integer primary key, sha256 text not null, applied_at text not null);
    create table ${MODULE_VERSIONS_TABLE} (module text primary key, version integer not null, updated_at text not null);`);
    await driver.native(`insert into ${SCHEMA_TABLE} values (1, 'postgres', $1, $1, $2, omem_compat.now_ms(), omem_compat.now_ms())`, [version, sha256(baseline)]);
    for (const [id, version] of Object.entries(moduleVersions)) if (version > 0)
      await driver.native(`insert into ${MODULE_VERSIONS_TABLE} values ($1, $2, omem_compat.now_ms())`, [id, version]);
    await driver.nativeScript("commit");
  } catch (error) {
    if (driver.inTx) try { await driver.nativeScript("rollback"); } catch { /* The connection is retired. */ }
    throw error;
  }
  return { version };
}

/**
 * Bring the omem_compat functions to this release's compat.sql, in one transaction: functions a
 * release added are created, changed bodies replaced. The schema versions count tables, not these
 * functions, so every upgrade runs it. A function whose arguments' names or result type changed cannot
 * be replaced in place; PostgreSQL refuses and the upgrade stops with its error.
 *
 * The JSON expression indexes are built from these functions (immutable, so PostgreSQL stores their
 * results), and replacing a body does not rebuild them: an index would keep the old function's values and
 * a lookup through it would miss rows. When any body changed, every index over an omem_compat function is
 * rebuilt in the same transaction. Every one, not only those naming the changed function: a SQL function's
 * body calls others (json_extract calls json_scalar and json_path) and PostgreSQL does not record that.
 */
export async function refreshCompat(driver: PostgresDriver, dir = schemaDir()): Promise<{ changed: string[]; reindexed: string[] }> {
  const script = body(readFileSync(join(dir, "compat.sql"), "utf8"))
    .replace(/^create schema omem_compat;/m, "create schema if not exists omem_compat;")
    .replace(/^create function /gm, "create or replace function ");
  const compat = "select p.oid from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace where n.nspname = 'omem_compat'";
  // `create or replace` keeps a function's oid; aggregates have no definition text and no index uses them.
  const definitions = async () => new Map((await driver.native(`select p.oid::text as oid, p.oid::regprocedure::text as name, md5(pg_catalog.pg_get_functiondef(p.oid)) as def
    from pg_catalog.pg_proc p where p.oid in (${compat}) and p.prokind in ('f', 'p')`)).map(row => [String(row.oid), { name: String(row.name), def: String(row.def) }]));
  await driver.nativeScript("begin");
  try {
    await driver.native(`select pg_advisory_xact_lock(${WRITER_LOCK_KEY})`);
    const before = await definitions();
    await driver.nativeScript(script);
    const after = await definitions();
    const changed = [...before].filter(([oid, { def }]) => after.has(oid) && after.get(oid)!.def !== def).map(([, { name }]) => name).sort();
    const reindexed = changed.length ? (await driver.native(`select distinct c.oid::regclass::text as name from pg_catalog.pg_depend d
        join pg_catalog.pg_class c on c.oid = d.objid and c.relkind = 'i'
      where d.classid = 'pg_catalog.pg_class'::regclass and d.refclassid = 'pg_catalog.pg_proc'::regclass and d.refobjid in (${compat})
      order by 1`)).map(row => String(row.name)) : [];
    for (const name of reindexed) await driver.nativeScript(`reindex index ${name}`);
    await driver.nativeScript("commit");
    return { changed, reindexed };
  } catch (error) {
    if (driver.inTx) try { await driver.nativeScript("rollback"); } catch { /* The connection is retired. */ }
    throw error;
  }
}

/** Refresh the compat functions, then run the scripts after the database's version, each in its own transaction with the version update. */
export async function migrateSchema(driver: PostgresDriver, options: { dir?: string; required?: number } = {}): Promise<{ from: number; to: number; applied: number[] }> {
  const dir = options.dir ?? schemaDir(), required = options.required ?? requiredVersion();
  const state = await readSchemaState(driver);
  if (state.kind !== "versioned") checkSchemaVersion(state, required);
  const from = (state as Extract<SchemaState, { kind: "versioned" }>).version;
  if (from > required) checkSchemaVersion(state, required);
  checkModuleVersions((state as Extract<SchemaState, { kind: "versioned" }>).moduleVersions, true);
  // Before the scripts, which may call a compat function this release added.
  await refreshCompat(driver, dir);
  const applied: number[] = [];
  for (let version = from + 1; version <= required; version++) {
    const file = migrationPath(version, dir);
    if (!existsSync(file)) throw new DatabaseVersionError(`缺少 PostgreSQL 升级脚本 schema/postgres/migrations/${migrationName(version)}；这份 omem 不完整`);
    const text = readFileSync(file, "utf8");
    await driver.nativeScript("begin");
    try {
      await driver.native(`select pg_advisory_xact_lock(${WRITER_LOCK_KEY})`);
      const current = Number((await driver.native(`select version from ${SCHEMA_TABLE} where singleton = 1 for update`))[0].version);
      if (current >= version) { await driver.nativeScript("rollback"); continue; }
      if (current !== version - 1) throw new DatabaseVersionError(`升级到第 ${version} 版前库的结构版本应为 ${version - 1}，实际是 ${current}`);
      await driver.nativeScript(body(text));
      await driver.native(`insert into ${SCHEMA_MIGRATIONS_TABLE}(version, sha256, applied_at) values ($1, $2, omem_compat.now_ms())`, [version, sha256(text)]);
      await driver.native(`update ${SCHEMA_TABLE} set version = $1, updated_at = omem_compat.now_ms() where singleton = 1`, [version]);
      await driver.nativeScript("commit");
      applied.push(version);
    } catch (error) {
      if (driver.inTx) try { await driver.nativeScript("rollback"); } catch { /* The connection is retired. */ }
      throw error;
    }
  }
  await driver.tx(() => driver.nativeScript(`create table if not exists ${MODULE_VERSIONS_TABLE} (module text primary key, version integer not null, updated_at text not null)`));
  for (const m of modules()) {
    const chain = m.migrations ?? [];
    const from = Number((await driver.native(`select version from ${MODULE_VERSIONS_TABLE} where module = $1`, [m.id]))[0]?.version ?? 0);
    for (let version = from + 1; version <= chain.length; version++) await driver.tx(async () => {
      const current = Number((await driver.native(`select version from ${MODULE_VERSIONS_TABLE} where module = $1 for update`, [m.id]))[0]?.version ?? 0);
      if (current >= version) return;
      if (current !== version - 1) throw new DatabaseVersionError(`模块 ${m.id} 升级到第 ${version} 版前应为 ${version - 1}，实际是 ${current}`);
      const file = join(dir, "modules", m.id, migrationName(version));
      if (!existsSync(file)) throw new DatabaseVersionError(`缺少 PostgreSQL 模块升级脚本 schema/postgres/modules/${m.id}/${migrationName(version)}；这份 omem 不完整`);
      await driver.nativeScript(body(readFileSync(file, "utf8")));
      await driver.native(`insert into ${MODULE_VERSIONS_TABLE}(module, version, updated_at) values ($1, $2, omem_compat.now_ms())
        on conflict(module) do update set version = excluded.version, updated_at = excluded.updated_at`, [m.id, version]);
    });
  }
  return { from, to: Math.max(from, required), applied };
}
