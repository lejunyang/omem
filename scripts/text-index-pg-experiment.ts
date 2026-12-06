import { readFileSync } from "node:fs";
import { findPostgres, withPostgres, type PgInstance } from "./sql-pg-check.ts";
import { inspectDriver } from "../src/core/sql-driver/dependencies.ts";
import { PostgresDriver } from "../src/core/sql-driver/index.ts";
import { sqlDriverDb, all, run, tx, type Db } from "../src/core/db.ts";
import { PostgresTextIndex } from "../src/search/postgres-text-index.ts";

export function textPostgresSkipReason(): string | undefined {
  if (!findPostgres()) return "PATH 没找到 initdb/pg_ctl/psql";
  if (process.platform === "win32") return "临时实例使用 Unix socket，Windows 跳过";
  if (process.getuid?.() === 0) return "initdb 不能以 root 运行";
  const dir = process.env.OMEM_SQL_DRIVER_DIR;
  if (!dir || !inspectDriver(dir).ready) return "临时驱动未安装；设置 OMEM_SQL_DRIVER_DIR 指向已安装驱动目录";
}
export async function withTextPostgres<T>(fn: (index: PostgresTextIndex, db: Db, pg: PgInstance) => Promise<T>): Promise<T> {
  const reason = textPostgresSkipReason();
  if (reason) throw new Error(reason);
  return withPostgres(findPostgres()!, async pg => {
    await pg.psql(readFileSync(new URL("../schema/postgres/compat.sql", import.meta.url), "utf8") + "\n" + readFileSync(new URL("../schema/postgres/baseline.sql", import.meta.url), "utf8"), true);
    const driver = new PostgresDriver({ dir: process.env.OMEM_SQL_DRIVER_DIR!, connection: { host: pg.dir, user: "postgres", database: "postgres", statement_timeout: 20000 }, deadlineMillis: 30000 });
    try {
      const db = sqlDriverDb(driver), index = new PostgresTextIndex(db);
      for (const kind of ["chunk", "page", "memory", "requirement"] as const) index.create(kind);
      return await fn(index, db, pg);
    } finally { driver.close(); }
  });
}
/** Public/fictional experiment data only; bounded keyset copy, never a service database. */
export function copyTextMainTables(from: Db, to: Db): void {
  for (const table of ["spaces", "sources", "chunks", "pages", "memories", "req_nodes"]) {
    let after: string | number = table === "chunks" ? 0 : "";
    for (;;) {
      const rows = all<Record<string, string | number | null>>(from, `select * from ${table} where id > ? order by id limit 200`, after);
      if (!rows.length) break;
      const columns = Object.keys(rows[0]);
      tx(to, () => { for (const row of rows) run(to, `insert into ${table}(${columns.join(",")}) values(${columns.map(() => "?").join(",")}) on conflict(id) do update set ${columns.filter(c => c !== "id").map(c => `${c}=excluded.${c}`).join(",")}`, ...columns.map(c => row[c])); });
      after = rows.at(-1)!.id!;
    }
  }
}
