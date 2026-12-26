import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PostgresDriver } from "../src/kernel/db/sql-driver/index.ts";

/**
 * `OMEM_TEST_DATABASE=postgres`: the whole vitest run shares one temporary PostgreSQL cluster
 * (test/global-postgres.ts starts it and stops it at the end). Every testApp() home gets a database of its
 * own, copied from a template with the baseline installed (`omem setup database --init`); reopening the
 * same home (App.open(home)) reaches the same database. Unset: everything stays on SQLite.
 *
 * Copying the template takes seconds on Windows, so databases are pooled: a test process holds the ones it
 * uses with an advisory lock on its admin connection, the lock goes away with the process (a killed fork
 * cannot clean up after itself), and the next process to take the database resets it with
 * `omem_test.reset()` (test/global-postgres.ts). A database whose structure a test changed is copied anew.
 */
export const pgMode = process.env.OMEM_TEST_DATABASE === "postgres";

/** How the test processes reach the shared cluster; global-postgres.ts puts it in OMEM_TEST_PG. The password is in OMEM_POSTGRES_PASSWORD. */
export type SharedPostgres = { host: string; port?: number; user: string; template: string; psql: string };
export const TEMPLATE_DATABASE = "omem_template";
/** Pooled databases: `omem_t_<pid of the process that copied it>_<random>`. */
const POOL = "omem_t_";
/** First key of the advisory locks that mark a pooled database as taken ("omtd"). */
const POOL_LOCK = 0x6f6d7464;

export function sharedPostgres(): SharedPostgres | undefined {
  const raw = process.env.OMEM_TEST_PG;
  return raw ? JSON.parse(raw) as SharedPostgres : undefined;
}

/**
 * Tests of what only a SQLite file has (pulling between devices, vacuum, FTS5 virtual tables, dbstat, opening
 * the file directly): `describe.skipIf(sqliteOnly("…"))`. The reason says which SQLite feature it is; it is
 * printed once per reason when the run is on PostgreSQL.
 */
const noted = new Set<string>();
export function sqliteOnly(reason: string): boolean {
  if (pgMode && !noted.has(reason)) { noted.add(reason); console.log(`[PostgreSQL 跳过] ${reason}`); }
  return pgMode;
}

let admin: PostgresDriver | undefined;
export function adminDriver(pg = sharedPostgres()): PostgresDriver {
  if (admin) return admin;
  if (!pg) throw new Error("没有共享的临时 PostgreSQL（OMEM_TEST_PG）；用 OMEM_TEST_DATABASE=postgres 运行 vitest");
  const dir = process.env.OMEM_SQL_DRIVER_DIR;
  if (!dir) throw new Error("OMEM_TEST_DATABASE=postgres 需要 OMEM_SQL_DRIVER_DIR 指向已安装的驱动");
  const password = process.env.OMEM_POSTGRES_PASSWORD;
  admin = new PostgresDriver({ dir, deadlineMillis: 120000, connection: { host: pg.host, ...(pg.port ? { port: pg.port } : {}), user: pg.user, database: "postgres", connectionTimeoutMillis: 10000, ...(password ? { password } : {}) } });
  return admin;
}
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
/** Databases this process holds; the advisory lock is reentrant, so it must not take one twice. */
const held = new Set<string>();

/** Takes a pooled database: `fresh` when just copied from the template, otherwise it still has the last user's rows. */
export async function claimTestDatabase(pg = sharedPostgres()): Promise<{ name: string; fresh: boolean }> {
  const driver = adminDriver(pg);
  const lock = async (name: string) => Boolean((await driver.native(`select pg_try_advisory_lock(${POOL_LOCK}, hashtext($1)) as ok`, [name]))[0].ok);
  for (const row of await driver.native(`select datname from pg_database where starts_with(datname, $1) order by oid`, [POOL])) {
    const name = String(row.datname);
    if (held.has(name) || !await lock(name)) continue;
    held.add(name);
    // Its last holder is gone, but a search process it started may still be connected. The reset reads which
    // tables got rows from the statistics, which a backend flushes as it exits: wait until all have.
    await driver.native("select pg_terminate_backend(pid) from pg_stat_activity where datname = $1", [name]);
    for (let n = 0; n < 500 && Number((await driver.native("select count(*) as n from pg_stat_activity where datname = $1", [name]))[0].n) > 0; n++) await driver.native("select pg_sleep(0.02)");
    await driver.native("select pg_sleep(0.05)");
    return { name, fresh: false };
  }
  const name = `${POOL}${process.pid}_${randomBytes(4).toString("hex")}`;
  await lock(name); held.add(name);
  await copyTemplate(name, pg);
  return { name, fresh: true };
}
async function copyTemplate(name: string, pg = sharedPostgres()!) {
  await adminDriver(pg).native(`create database ${quote(name)} template ${quote(pg.template)} strategy file_copy`);
}
/** A pooled database whose structure a test changed: copied from the template again, under the same name and lock. */
export async function recopyTestDatabase(name: string) {
  const driver = adminDriver();
  await driver.native(`drop database if exists ${quote(name)} with (force)`);
  await copyTemplate(name);
}

/** The `database` section a home uses for a database of the shared cluster. */
export function postgresDatabaseConfig(name: string, pg = sharedPostgres()!) {
  return { backend: "postgres" as const, postgres: { host: pg.host, ...(pg.port ? { port: pg.port } : {}), user: pg.user, database: name, connectionTimeoutMillis: 10000 } };
}

/**
 * Points a test home at a database of its own, keeping whatever else the test already wrote into
 * config.json. Returns the database to reset before use, or undefined when the home already had one
 * (reopening keeps the data) or the copy is fresh.
 */
export async function usePostgresHome(home: string): Promise<string | undefined> {
  const path = join(home, "config.json");
  const raw = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Record<string, any> : {};
  if (raw.database?.backend === "postgres" && raw.database.postgres?.database) return undefined;
  const { name, fresh } = await claimTestDatabase();
  raw.database = postgresDatabaseConfig(name);
  writeFileSync(path, JSON.stringify(raw, null, 2));
  return fresh ? undefined : name;
}
