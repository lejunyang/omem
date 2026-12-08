import { spawnSync, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findPostgres } from "../scripts/sql-pg-check.ts";
import { inspectDriver } from "../src/core/sql-driver/dependencies.ts";

/**
 * A throwaway PostgreSQL cluster for the service-entry tests: TCP on 127.0.0.1, a free port and a random
 * password (scram-sha-256), on every platform. Replace with scripts/sql-pg-check.ts withPostgres once it
 * listens the same way on Windows.
 */
export type TestPostgres = { port: number; password: string; dir: string; createDatabase(name: string): void; psql(sql: string, database?: string): string; stop(): void };

export function postgresSkipReason(): string | undefined {
  if (!findPostgres()) return "PATH 或 OMEM_PG_BIN 里没有 initdb / pg_ctl / psql";
  if (process.getuid?.() === 0) return "initdb 不能以 root 运行";
  const dir = process.env.OMEM_SQL_DRIVER_DIR;
  if (!dir || !inspectDriver(dir).ready) return "没有装好的驱动；设置 OMEM_SQL_DRIVER_DIR 指向已安装的驱动目录";
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { const port = (server.address() as { port: number }).port; server.close(() => resolve(port)); });
  });
}

export async function startPostgres(): Promise<TestPostgres> {
  const tools = findPostgres()!;
  const dir = mkdtempSync(join(tmpdir(), "omem-pg-entry-")), data = join(dir, "data"), password = randomBytes(12).toString("hex");
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PG"))), PGPASSWORD: password, PGCLIENTENCODING: "UTF8" };
  writeFileSync(join(dir, "pw"), password);
  execFileSync(tools.initdb, ["-D", data, "--no-locale", "--encoding=UTF8", "-U", "postgres", "--auth=scram-sha-256", `--pwfile=${join(dir, "pw")}`], { stdio: "pipe", timeout: 60000, env });
  rmSync(join(dir, "pw"));
  const port = await freePort();
  writeFileSync(join(data, "postgresql.auto.conf"), [`listen_addresses = '127.0.0.1'`, `port = ${port}`, "fsync = off", "synchronous_commit = off", "full_page_writes = off",
    "max_connections = 20", "max_locks_per_transaction = 2048", "shared_buffers = '32MB'"].join("\n") + "\n");
  // stdio ignored: the server inherits pg_ctl's handles, and a pipe would never reach end of file.
  const started = spawnSync(tools.pg_ctl, ["-D", data, "-l", join(dir, "server.log"), "-w", "-t", "30", "start"], { stdio: "ignore", timeout: 40000, env });
  if (started.status !== 0) { rmSync(dir, { recursive: true, force: true }); throw new Error(`临时 PostgreSQL 没有启动（pg_ctl 退出 ${started.status}）`); }
  let stopped = false;
  const psql = (sql: string, database = "postgres") => execFileSync(tools.psql, ["-X", "-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", database, "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", sql], { encoding: "utf8", env, timeout: 30000 });
  return {
    port, password, dir, psql,
    createDatabase: name => { psql(`create database ${name}`); },
    stop() {
      if (stopped) return; stopped = true;
      if (existsSync(join(data, "postmaster.pid"))) spawnSync(tools.pg_ctl, ["-D", data, "-m", "fast", "-w", "-t", "30", "stop"], { stdio: "ignore", timeout: 40000, env });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
