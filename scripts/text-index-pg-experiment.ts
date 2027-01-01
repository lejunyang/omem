import { readFileSync } from "node:fs";
import { findPostgres, withPostgres, type PgInstance } from "./sql-pg-check.ts";
import { inspectDriver } from "../src/kernel/db/sql-driver/dependencies.ts";
import { PostgresDriver } from "../src/kernel/db/sql-driver/index.ts";
import { sqlDriverDb, all, run, tx, type Db } from "../src/core/db.ts";
import { PostgresTextIndex } from "../src/context/search/postgres/postgres-text-index.ts";
import { textKinds } from "../src/context/search/text-index.ts";

export function textPostgresSkipReason(): string | undefined {
  if (!findPostgres()) return "PATH 没找到 initdb/pg_ctl/psql";
  if (process.getuid?.() === 0) return "initdb 不能以 root 运行";
  const dir = process.env.OMEM_SQL_DRIVER_DIR;
  if (!dir || !inspectDriver(dir).ready) return "临时驱动未安装；设置 OMEM_SQL_DRIVER_DIR 指向已安装驱动目录";
}
export async function withTextPostgres<T>(fn: (index: PostgresTextIndex, db: Db, pg: PgInstance) => Promise<T>): Promise<T> {
  const reason = textPostgresSkipReason();
  if (reason) throw new Error(reason);
  return withPostgres(findPostgres()!, async pg => {
    await pg.psql(readFileSync(new URL("../schema/postgres/compat.sql", import.meta.url), "utf8") + "\n" + readFileSync(new URL("../schema/postgres/baseline.sql", import.meta.url), "utf8"), true);
    const driver = new PostgresDriver({ dir: process.env.OMEM_SQL_DRIVER_DIR!, connection: { ...pg.connection, statement_timeout: 20000 }, deadlineMillis: 30000, single: true });
    try {
      const db = sqlDriverDb(driver), index = new PostgresTextIndex(db);
      for (const kind of textKinds) await index.create(kind);
      return await fn(index, db, pg);
    } finally { await driver.close(); }
  });
}
/** Public/fictional experiment data only; bounded keyset copy, never a service database. */
export async function copyTextMainTables(from: Db, to: Db): Promise<void> {
  for (const table of ["spaces", "sources", "chunks", "pages", "memories", "req_nodes", "search_rows"]) {
    let after: string | number = table === "chunks" || table === "search_rows" ? 0 : "";
    for (;;) {
      const rows = await all<Record<string, string | number | null>>(from, `select * from ${table} where id > ? order by id limit 200`, after);
      if (!rows.length) break;
      const columns = Object.keys(rows[0]);
      await tx(to, async () => { for (const row of rows) await run(to, `insert into ${table}(${columns.join(",")}) values(${columns.map(() => "?").join(",")}) on conflict(id) do update set ${columns.filter(c => c !== "id").map(c => `${c}=excluded.${c}`).join(",")}`, ...columns.map(c => row[c])); });
      after = rows.at(-1)!.id!;
    }
  }
}
