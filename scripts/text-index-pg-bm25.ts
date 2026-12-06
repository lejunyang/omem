/** Owned PG 17+ instance for testing the optional pg_textsearch backend. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { withPostgres, type PgInstance } from "./sql-pg-check.ts";
import { PostgresDriver } from "../src/core/sql-driver/index.ts";
import { sqlDriverDb, exec, type Db } from "../src/core/db.ts";


export async function withPgTextsearch<T>(runtime: string, fn: (db: Db, pg: PgInstance) => Promise<T>, options: { autovacuum?: boolean } = {}): Promise<T> {
  const bin = resolve(runtime, "bin");
  const tools = { initdb: join(bin, "initdb"), pg_ctl: join(bin, "pg_ctl"), psql: join(bin, "psql") };
  return withPostgres(tools, async pg => {
    await pg.psql("alter system set shared_preload_libraries='pg_textsearch'" + (options.autovacuum === false ? "; alter system set autovacuum=off" : ""), true);
    execFileSync(tools.pg_ctl, ["-D", join(pg.dir, "data"), "-l", join(pg.dir, "server.log"), "-m", "fast", "-w", "restart"], { stdio: "pipe", timeout: 30000 });
    await pg.psql(readFileSync(new URL("../schema/postgres/compat.sql", import.meta.url), "utf8") + "\n" +
      readFileSync(new URL("../schema/postgres/baseline.sql", import.meta.url), "utf8") + "\ncreate extension pg_textsearch; set default_text_search_config='simple';", true);
    const driver = new PostgresDriver({ dir: process.env.OMEM_SQL_DRIVER_DIR!, connection: { host: pg.dir, user: "postgres", database: "postgres", statement_timeout: 20000 }, deadlineMillis: 30000 });
    try {
      const db = sqlDriverDb(driver);
      exec(db, "set default_text_search_config='simple'; set max_parallel_maintenance_workers=0;");
      return await fn(db, pg);
    } finally { driver.close(); }
  });
}
