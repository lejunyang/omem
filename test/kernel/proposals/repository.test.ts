import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { all, exec, migrations, one, openDb, run } from "../../../src/core/db.ts";
import { testApp, pgMode } from "../../helpers.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { App } from "../../../src/core/app.ts";
import { postgresDriver } from "../../../src/kernel/db/sql-driver/open.ts";
import { initSchema, migrateSchema } from "../../../src/kernel/db/sql-driver/schema.ts";
import { startPostgres } from "../../postgres-instance.ts";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
function home() { const dir = mkdtempSync(join(tmpdir(), "omem-proposals-")); homes.push(dir); return dir; }

it("新库直接有提议表，只有两个业务索引", () => {
  const app = testApp();
  try {
    expect(all(app.db, "select * from proposals")).toEqual([]);
    if (pgMode) {
      expect(one(app.db, "select version from omem_schema_version")).toEqual({ version: migrations.length });
    } else {
      expect(one(app.db, "pragma user_version")).toEqual({ user_version: migrations.length });
      expect(all<{ name: string }>(app.db, "select name from sqlite_schema where type='index' and tbl_name='proposals' and sql is not null order by name")
        .map(row => row.name)).toEqual(["proposals_kind_time", "proposals_state_time"]);
    }
  } finally { app.db.close(); }
});

it("SQLite 从上一版升级，只新增提议表和索引，旧表及数据原样保留", () => {
  const path = join(home(), "old.sqlite");
  const old = openDb(path, { through: migrations.length - 1 });
  run(old, "insert into kv(key,value) values('proposal-fixture','kept')");
  const before = all(old, "select type,name,tbl_name,sql from sqlite_schema order by type,name");
  old.close();
  const upgraded = openDb(path);
  try {
    expect(all(upgraded, "select type,name,tbl_name,sql from sqlite_schema where tbl_name <> 'proposals' order by type,name")).toEqual(before);
    expect(one(upgraded, "select value from kv where key='proposal-fixture'")).toEqual({ value: "kept" });
    expect(all(upgraded, "select * from proposals")).toEqual([]);
    expect(one(upgraded, "pragma user_version")).toEqual({ user_version: migrations.length });
  } finally { upgraded.close(); }
  const reopened = openDb(path);
  try { expect(all(reopened, "select * from proposals")).toEqual([]); } finally { reopened.close(); }
});

describe.skipIf(!pgMode)("PostgreSQL 生成脚本", () => {
  it("基线可初始化，上一版通过真实升级入口只增加新表并保留旧结构和数据", async () => {
    const pg = await startPostgres(), target = home();
    writeFileSync(join(target, "config.json"), JSON.stringify({ database: { backend: "postgres", postgres: { ...pg.connection, database: pg.createDatabase("proposal_upgrade") } } }));
    const driver = postgresDriver(target, loadConfig(target));
    const catalogue = `select c.relname,a.attname,a.atttypid,a.attnotnull from pg_class c
      join pg_namespace n on n.oid=c.relnamespace join pg_attribute a on a.attrelid=c.oid
      where n.nspname='public' and c.relname <> 'proposals' and c.relname not like 'proposals_%'
      and a.attnum > 0 and not a.attisdropped order by c.relname,a.attnum`;
    try {
      expect(initSchema(driver, "ts_rank")).toEqual({ version: migrations.length });
      driver.nativeScript(`drop table proposals; update omem_schema_version set version=${migrations.length - 1};`);
      driver.native("insert into kv(key,value) values('proposal-fixture','kept')");
      const before = driver.native(catalogue);
      expect(() => App.open(target)).toThrow(/结构版本/);
      expect(migrateSchema(driver)).toEqual({ from: migrations.length - 1, to: migrations.length, applied: [migrations.length] });
      expect(driver.native(catalogue)).toEqual(before);
      expect(driver.native("select value from kv where key='proposal-fixture'")).toEqual([{ value: "kept" }]);
      const app = App.open(target);
      try { expect(all(app.db, "select * from proposals")).toEqual([]); } finally { app.db.close(); }
      expect(migrateSchema(driver).applied).toEqual([]);
    } finally { driver.close(); pg.stop(); }
  }, 120000);
});
