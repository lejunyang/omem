/** Owned PG 17+ instance for testing the optional pg_textsearch backend. */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { restartPostgres, withPostgres, type PgInstance } from "./sql-pg-check.ts";
import { PostgresDriver } from "../src/kernel/db/sql-driver/index.ts";
import { sqlDriverDb, exec, type Db } from "../src/core/db.ts";


export async function withPgTextsearch<T>(runtime: string, fn: (db: Db, pg: PgInstance) => Promise<T>, options: { autovacuum?: boolean } = {}): Promise<T> {
  const bin = resolve(runtime, "bin");
  const suffix = process.platform === "win32" ? ".exe" : "";
  const tools = { initdb: join(bin, "initdb" + suffix), pg_ctl: join(bin, "pg_ctl" + suffix), psql: join(bin, "psql" + suffix) };
  return withPostgres(tools, async pg => {
    await pg.psql("alter system set shared_preload_libraries='pg_textsearch'" + (options.autovacuum === false ? "; alter system set autovacuum=off" : ""), true);
    restartPostgres(tools, pg);
    await pg.psql(readFileSync(new URL("../schema/postgres/compat.sql", import.meta.url), "utf8") + "\n" +
      readFileSync(new URL("../schema/postgres/baseline.sql", import.meta.url), "utf8") + "\ncreate extension pg_textsearch; set default_text_search_config='simple';", true);
    const driver = new PostgresDriver({ dir: process.env.OMEM_SQL_DRIVER_DIR!, connection: { ...pg.connection, statement_timeout: 20000 }, deadlineMillis: 30000, single: true });
    try {
      const db = sqlDriverDb(driver);
      await exec(db, "set default_text_search_config='simple'; set max_parallel_maintenance_workers=0;");
      return await fn(db, pg);
    } finally { await driver.close(); }
  });
}
