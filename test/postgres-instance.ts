import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { findPostgres, startPostgres as startCluster } from "../scripts/sql-pg-check.ts";
import { inspectDriver } from "../src/kernel/db/sql-driver/dependencies.ts";
import { pgMode, sharedPostgres } from "./postgres-test-db.ts";

/**
 * PostgreSQL for the tests that manage databases themselves (service entry, init, versions). Under
 * OMEM_TEST_DATABASE=postgres it is the run's shared cluster (test/global-postgres.ts) and `stop` leaves
 * it running; otherwise a cluster of its own (scripts/sql-pg-check.ts startPostgres: loopback TCP and a
 * random password on Windows, a private Unix socket elsewhere, a watchdog on Windows).
 */
export type TestPostgres = {
  connection: { host: string; port?: number; user: string };
  password?: string;
  /** A new empty database; the name is unique in the cluster (`label` only helps reading logs). */
  createDatabase(label: string): string;
  psql(sql: string, database?: string): string;
  stop(): void;
};

export function postgresSkipReason(): string | undefined {
  if (pgMode && sharedPostgres()) return undefined;
  if (!findPostgres()) return "PATH 或 OMEM_PG_BIN 里没有 initdb / pg_ctl / psql";
  if (process.getuid?.() === 0) return "initdb 不能以 root 运行";
  const dir = process.env.OMEM_SQL_DRIVER_DIR;
  if (!dir || !inspectDriver(dir).ready) return "没有装好的驱动；设置 OMEM_SQL_DRIVER_DIR 指向已安装的驱动目录";
}

function client(psqlPath: string, connection: TestPostgres["connection"], password: string | undefined) {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PG"))), PGCLIENTENCODING: "UTF8", ...(password ? { PGPASSWORD: password } : {}) };
  return (sql: string, database = "postgres") => execFileSync(psqlPath, ["-X", "--no-password", "-h", connection.host, ...(connection.port ? ["-p", String(connection.port)] : []), "-U", connection.user, "-d", database, "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", sql],
    { encoding: "utf8", env, timeout: 60000, windowsHide: true }).replaceAll("\r\n", "\n");
}

export async function startPostgres(): Promise<TestPostgres> {
  const shared = pgMode ? sharedPostgres() : undefined;
  if (shared) {
    const connection = { host: shared.host, ...(shared.port ? { port: shared.port } : {}), user: shared.user }, password = process.env.OMEM_POSTGRES_PASSWORD;
    const psql = client(shared.psql, connection, password), created: string[] = [];
    return {
      connection, password, psql,
      // Not pooled (omem_e_, not omem_t_): these hold whatever the test made of them; stop() drops them.
      createDatabase: label => { const name = `omem_e_${process.pid}_${label}_${randomBytes(3).toString("hex")}`; psql(`create database "${name}"`); created.push(name); return name; },
      stop: () => { for (const name of created.splice(0)) try { psql(`drop database if exists "${name}" with (force)`); } catch { /* the cluster goes away at the end of the run */ } },
    };
  }
  const tools = findPostgres()!;
  const pg = await startCluster(tools, { settings: ["max_connections = 40", "shared_buffers = '32MB'"] });
  const { host, port, user, password } = pg.connection;
  const connection = { host, ...(port ? { port } : {}), user }, psql = client(tools.psql, connection, password);
  return { connection, password, psql, createDatabase: label => { const name = `${label}_${randomBytes(3).toString("hex")}`; psql(`create database "${name}"`); return name; }, stop: () => pg.stop() };
}
