import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { all, migrations, openDb, run, sqliteAll } from "../../../../src/core/db.ts";
import { v284 } from "../../../../src/kernel/db/migrations/0284.ts";
import { findPostgres, withPostgres } from "../../../../scripts/sql-pg-check.ts";
import { generateMigration } from "../../../../scripts/sql-pg-migration.ts";
import { inspectSchema } from "../../../../scripts/sql-pg-schema.ts";

afterEach(() => new Promise<void>(r => setImmediate(r)));
const version = migrations.indexOf(v284[0]) + 1;

describe("页面引用条目列迁移", () => {
  it("新库有可空 entry_id，source_id 继续保存原件", () => {
    const db = openDb(":memory:");
    try {
      expect(sqliteAll(db, "pragma table_info(page_cites)")).toContainEqual(expect.objectContaining({ name: "entry_id", type: "TEXT", notnull: 0, dflt_value: null }));
      run(db, "insert into page_cites(page_id,source_id) values(?,?)", "shop/notes", "source-a");
      expect(all(db, "select source_id,entry_id from page_cites")).toEqual([{ source_id: "source-a", entry_id: null }]);
    } finally { db.close(); }
  });

  it("从上一版升级保留所有旧引用，entry_id 为 null", () => {
    const dir = mkdtempSync(join(tmpdir(), "omem-entry-migration-")), path = join(dir, "omem.db");
    let db = openDb(path, { through: version - 1 });
    try {
      expect(sqliteAll<{ name: string }>(db, "pragma table_info(page_cites)").map(c => c.name)).not.toContain("entry_id");
      run(db, "insert into page_cites(page_id,source_id,line_start,line_end,hash) values(?,?,?,?,?)", "shop/notes", "source-a", 3, 5, "hash-a");
      run(db, "insert into page_cites(page_id,source_id) values(?,?)", "shop/guide", "source-b");
      const before = all(db, "select * from page_cites order by page_id");
      db.close();
      db = openDb(path);
      expect(all(db, "select * from page_cites order by page_id")).toEqual(before.map(row => ({ ...row, entry_id: null })));
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("PostgreSQL 本版升级脚本与生成器一致，仅加可空列", () => {
    const generated = generateMigration(version);
    expect(generated.manual).toEqual([]);
    expect(readFileSync(resolve(`schema/postgres/migrations/${String(version).padStart(4, "0")}.sql`), "utf8")).toBe(generated.sql);
    expect(generated.sql).toContain('alter table "page_cites" add column "entry_id" text;');
    expect(generated.sql).not.toMatch(/\b(update|delete|insert)\b/i);
  }, 120_000);
});

const pg = findPostgres();
it.skipIf(!pg || process.getuid?.() === 0)("PostgreSQL 真实增量保留旧行，页面引用结构与基线一致", async () => {
  const old = openDb(":memory:", { through: version - 1 });
  let before: string;
  try { before = inspectSchema(old).objects.find(o => o.kind === "table" && o.name === "page_cites")!.sql; }
  finally { old.close(); }
  const baseline = readFileSync(resolve("schema/postgres/baseline.sql"), "utf8").match(/^create table "page_cites" .*$/m)![0];
  await withPostgres(pg!, async instance => {
    await instance.psql(`${before}; insert into page_cites(page_id,source_id) values('shop/notes','source-a');`, true);
    await instance.psql(readFileSync(resolve(`schema/postgres/migrations/${String(version).padStart(4, "0")}.sql`), "utf8"), true);
    expect((await instance.psql("select count(*),count(entry_id) from page_cites;", true)).stdout.trim()).toBe("1|0");
    const catalogue = "select column_name,data_type,is_nullable,column_default from information_schema.columns where table_name='page_cites' order by column_name;";
    const upgraded = (await instance.psql(catalogue, true)).stdout;
    await instance.psql(`drop table page_cites; ${baseline}`, true);
    expect((await instance.psql(catalogue, true)).stdout).toBe(upgraded);
  });
}, 120_000);
