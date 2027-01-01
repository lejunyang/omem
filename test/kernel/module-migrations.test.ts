import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { all, exec, one, openDb, run, SCHEMA_VERSION, stopDbThreads, type Db } from "../../src/core/db.ts";
import { modules, setModulesForTests, syncModules } from "../../src/kernel/modules/host.ts";
import type { ModuleManifest } from "../../src/kernel/modules/manifest.ts";
import { App } from "../../src/core/app.ts";
import { loadConfig } from "../../src/core/config.ts";
import { postgresDriver } from "../../src/kernel/db/sql-driver/open.ts";
import { baselineModuleVersions, initSchema, migrateSchema, readSchemaState, schemaDir } from "../../src/kernel/db/sql-driver/schema.ts";
import { generateMigration } from "../../scripts/sql-pg-migration.ts";
import { generateBaseline, inspectSchema } from "../../scripts/sql-pg-schema.ts";
import { postgresSkipReason, startPostgres, type TestPostgres } from "../postgres-instance.ts";

const fixture: ModuleManifest = { id: "fixture", label: "测试模块", migrations: [
  "create table fixture_rows (id text primary key, value text not null);",
  "alter table fixture_rows add column extra text;",
] };
const homes: string[] = [], databases: Db[] = [];
function database(path?: string) {
  if (!path) { const home = mkdtempSync(join(tmpdir(), "omem-module-")); homes.push(home); path = join(home, "db.sqlite"); }
  const db = openDb(path); databases.push(db); return db;
}
afterEach(async () => {
  setModulesForTests(null); syncModules({});
  // Finish async connections before the synchronous psql teardown drops the databases.
  for (const db of databases.splice(0)) {
    if (db.isOpen) db.close();
    await stopDbThreads(db);
  }
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

it("generates module scripts against the complete core and excludes structure metadata from introspection", async () => {
  setModulesForTests([fixture]);
  const first = await generateMigration(1, "fixture"), second = await generateMigration(2, "fixture");
  expect(first.manual).toEqual([]); expect(second.manual).toEqual([]);
  expect(first.sql).toContain('create table "fixture_rows"');
  expect(second.sql).toContain('alter table "fixture_rows" add column "extra" text;');
  expect(first.sql).not.toContain("create table omem_module_versions");
  expect(first.sql).not.toContain('create table "spaces"');
  const db = database();
  expect((await inspectSchema(db)).tables.some(t => t.name === "omem_module_versions")).toBe(false);
  await expect(() => generateMigration(3, "fixture")).rejects.toThrow(/没有第 3 版/);
  await expect(() => generateMigration(1, "missing")).rejects.toThrow(/没有模块 missing/);
}, 60000);

const pgReason = postgresSkipReason();
describe.skipIf(!!pgReason)("PostgreSQL module migrations" + (pgReason ? `（${pgReason}）` : ""), () => {
  let pg: TestPostgres;
  let generated: Record<string, string>;
  beforeAll(async () => {
    pg = await startPostgres();
    expect(pg.psql("show server_version").trim()).toMatch(/^16\./);
    if (pg.password) vi.stubEnv("OMEM_POSTGRES_PASSWORD", pg.password);
    setModulesForTests([fixture]);
    generated = await generateBaseline(resolve("."));
    setModulesForTests(null);
  }, 120000);
  afterAll(() => { pg?.stop(); vi.unstubAllEnvs(); }, 60000);

  const home = (label: string) => {
    const dir = mkdtempSync(join(tmpdir(), "omem-module-pg-")); homes.push(dir);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ database: { backend: "postgres", postgres: { ...pg.connection, database: pg.createDatabase(label) } },
      embeddings: { provider: "none" }, modules: { disabled: ["fixture"] } }));
    return dir;
  };
  const scripts = () => {
    const dir = mkdtempSync(join(tmpdir(), "omem-module-sql-")); homes.push(dir);
    for (const name of ["compat.sql", "triggers.sql", "text-index-state.sql", "text-index.sql"]) copyFileSync(join(schemaDir(), name), join(dir, name));
    mkdirSync(join(dir, "modules", "fixture"), { recursive: true });
    return dir;
  };
  const open = async (home: string) => { const db = (await App.open(home)).db; databases.push(db); return db; };

  it("initializes the generated module baseline at version 2 and opens the disabled module's tables", async () => {
    setModulesForTests([fixture]);
    const dir = scripts(), target = home("baseline");
    writeFileSync(join(dir, "baseline.sql"), generated["baseline.sql"]);
    expect(baselineModuleVersions(dir)).toEqual({ fixture: 2 });
    const driver = postgresDriver(target, loadConfig(target));
    try { expect(await initSchema(driver, "ts_rank", dir)).toEqual({ version: SCHEMA_VERSION }); }
    finally { await driver.close(); }
    const db = await open(target);
    expect(await one(db, "select version from omem_schema_version")).toEqual({ version: SCHEMA_VERSION });
    expect(await one(db, "select version from omem_module_versions where module = 'fixture'")).toEqual({ version: 2 });
    await run(db, "insert into fixture_rows(id, value, extra) values ('a', 'kept', 'extra')");
    expect(await one(db, "select extra from fixture_rows")).toEqual({ extra: "extra" });
    db.close(); await expect(open(target)).resolves.toMatchObject({ isOpen: true });
  }, 60000);

  it("upgrades from module version 0 to 1, rolls back a failed version 2 and resumes with the generated script", async () => {
    const target = home("upgrade"), dir = scripts();
    const driver = postgresDriver(target, loadConfig(target));
    try {
      await initSchema(driver, "ts_rank");
      setModulesForTests([{ ...fixture, migrations: fixture.migrations!.slice(0, 1) }]);
      await expect(() => open(target)).rejects.toThrow(/模块 fixture 的结构版本是 0.*需要 1/);
      await expect(() => migrateSchema(driver, { dir })).rejects.toThrow(/缺少 PostgreSQL 模块升级脚本/);
      writeFileSync(join(dir, "modules/fixture/0001.sql"), (await generateMigration(1, "fixture")).sql);
      expect(await migrateSchema(driver, { dir })).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION, applied: [] });
      const first = await open(target);
      await run(first, "insert into fixture_rows(id, value) values ('a', 'kept')"); first.close();
      setModulesForTests([fixture]);
      await expect(() => open(target)).rejects.toThrow(/模块 fixture 的结构版本是 1.*需要 2/);
      writeFileSync(join(dir, "modules/fixture/0002.sql"), "alter table fixture_rows add column extra text; insert into missing_table values (1);");
      await expect(() => migrateSchema(driver, { dir })).rejects.toThrow(/missing_table/);
      expect(await readSchemaState(driver)).toMatchObject({ version: SCHEMA_VERSION, moduleVersions: { fixture: 1 } });
      expect((await driver.native("select column_name from information_schema.columns where table_name = 'fixture_rows' order by ordinal_position")).map(r => r.column_name)).toEqual(["id", "value", "rowid"]);
      writeFileSync(join(dir, "modules/fixture/0002.sql"), (await generateMigration(2, "fixture")).sql);
      await migrateSchema(driver, { dir });
      expect(await readSchemaState(driver)).toMatchObject({ version: SCHEMA_VERSION, moduleVersions: { fixture: 2 } });
      expect(await driver.native("select version from omem_schema_migrations")).toEqual([]);
      const db = await open(target);
      expect(await one(db, "select id, value, extra from fixture_rows")).toEqual({ id: "a", value: "kept", extra: null }); db.close();
      expect((await migrateSchema(driver, { dir })).applied).toEqual([]);
      await driver.native("update omem_module_versions set version = 3 where module = 'fixture'");
      await expect(() => open(target)).rejects.toThrow(/模块 fixture.*比这一版 omem.*新/);
      await expect(() => migrateSchema(driver, { dir })).rejects.toThrow(/模块 fixture.*比这一版 omem.*新/);
    } finally { await driver.close(); }
  }, 120000);

  it("checks baseline module versions before installing a mismatched package", async () => {
    const target = home("mismatch"), driver = postgresDriver(target, loadConfig(target));
    setModulesForTests([fixture]);
    try {
      await expect(() => initSchema(driver, "ts_rank")).rejects.toThrow(/模块 fixture 版本.*不符/);
      expect(await readSchemaState(driver)).toEqual({ kind: "empty" });
    } finally { await driver.close(); }
  });

  it("upgrades an existing database with no module version table without changing core versions", async () => {
    const target = home("existing"), driver = postgresDriver(target, loadConfig(target));
    try {
      const dir = scripts();
      await initSchema(driver, "ts_rank");
      await driver.nativeScript("drop table omem_module_versions");
      const old = await open(target); old.close();
      const before = await driver.native("select version, updated_at from omem_schema_version");
      expect(await migrateSchema(driver)).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION, applied: [] });
      expect(await driver.native("select version, updated_at from omem_schema_version")).toEqual(before);
      expect(await driver.native("select * from omem_module_versions")).toEqual([]);
      expect(await driver.native("select * from omem_schema_migrations")).toEqual([]);
      setModulesForTests([fixture]);
      await expect(() => open(target)).rejects.toThrow(/模块 fixture 的结构版本是 0/);
      for (const version of [1, 2]) writeFileSync(join(dir, "modules/fixture", `000${version}.sql`), (await generateMigration(version, "fixture")).sql);
      await migrateSchema(driver, { dir });
      expect(await driver.native("select version, updated_at from omem_schema_version")).toEqual(before);
      expect((await readSchemaState(driver))).toMatchObject({ moduleVersions: { fixture: 2 } });
      const reopened = await open(target);
      expect(await all(reopened, "select * from fixture_rows")).toEqual([]);
      reopened.close();
      expect((await migrateSchema(driver, { dir })).applied).toEqual([]);
    } finally { await driver.close(); }
  }, 60000);
});

describe("SQLite module migrations", () => {
  it("opens a new database at version 2 even when the module is disabled", async () => {
    setModulesForTests([fixture]); syncModules({ modules: { disabled: [fixture.id] } });
    const db = database();
    expect(await one(db, "pragma user_version")).toEqual({ user_version: SCHEMA_VERSION });
    expect(await all(db, "select module, version from omem_module_versions")).toEqual([{ module: "fixture", version: 2 }]);
    await run(db, "insert into fixture_rows(id, value, extra) values ('a', 'value', 'extra')");
    expect(await one(db, "select extra from fixture_rows")).toEqual({ extra: "extra" });
  });
  it("upgrades version 1 without changing core version or existing rows, and reopens idempotently", async () => {
    setModulesForTests([{ ...fixture, migrations: fixture.migrations!.slice(0, 1) }]);
    const db = database(), path = join(homes.at(-1)!, "db.sqlite");
    await run(db, "insert into fixture_rows(id, value) values ('a', 'kept')"); db.close();
    setModulesForTests([fixture]);
    expect(() => openDb(path, { worker: true })).toThrow(/模块 fixture 版本不一致/);
    expect(() => openDb(path, { readOnly: true })).toThrow(/状态查询.*模块 fixture 版本不一致/);
    const inspect = openDb(path, { through: SCHEMA_VERSION });
    try {
      expect(await one(inspect, "select version from omem_module_versions where module = 'fixture'")).toEqual({ version: 1 });
      expect(await one(inspect, "select * from fixture_rows")).toEqual({ id: "a", value: "kept" });
    } finally { inspect.close(); }
    const upgraded = database(path);
    expect(await one(upgraded, "pragma user_version")).toEqual({ user_version: SCHEMA_VERSION });
    expect(await one(upgraded, "select * from fixture_rows")).toEqual({ id: "a", value: "kept", extra: null });
    expect(await one(upgraded, "select version from omem_module_versions where module = 'fixture'")).toEqual({ version: 2 });
    upgraded.close(); expect(() => database(path)).not.toThrow();
  });
  it("keeps an empty module version table until the first module migrations are loaded", async () => {
    setModulesForTests([]);
    const db = database(), path = join(homes.at(-1)!, "db.sqlite");
    expect(modules().every(m => !m.migrations?.length)).toBe(true);
    expect(await all(db, "select * from omem_module_versions")).toEqual([]);
    db.close();
    const reopened = database(path);
    expect(await one(reopened, "pragma user_version")).toEqual({ user_version: SCHEMA_VERSION });
    expect(await all(reopened, "select * from omem_module_versions")).toEqual([]);
    reopened.close();
    setModulesForTests([fixture]);
    expect(() => openDb(path, { worker: true })).toThrow(/模块 fixture 版本不一致/);
    const loaded = database(path);
    expect(await one(loaded, "select version from omem_module_versions where module='fixture'")).toEqual({ version: 2 });
    expect(await all(loaded, "select * from fixture_rows")).toEqual([]);
    loaded.close();
    openDb(path, { worker: true }).close();
    const again = database(path);
    expect(await one(again, "pragma user_version")).toEqual({ user_version: SCHEMA_VERSION });
    expect(await all(again, "select * from fixture_rows")).toEqual([]);
  });
  it("drops the removed topics module's tables, version and schedule, and leaves the rest", async () => {
    const home = mkdtempSync(join(tmpdir(), "omem-module-")); homes.push(home);
    const path = join(home, "db.sqlite"), old = openDb(path, { through: 341 });
    await exec(old, `create table topic_heads(id text primary key);
      create table topic_revisions(id text primary key, topic_id text not null references topic_heads(id) on delete cascade);
      create table topic_subjects(id text primary key);
      create table topic_facts(id text primary key, subject_id text not null references topic_subjects(id) on delete cascade);
      create table topic_watches(id text primary key, topic_id text not null references topic_heads(id) on delete cascade);
      create table topic_checks(id text primary key, watch_id text not null references topic_watches(id) on delete cascade);
      insert into topic_heads values('t'); insert into topic_revisions values('r','t'); insert into topic_subjects values('s');
      insert into topic_facts values('f','s'); insert into topic_watches values('w','t'); insert into topic_checks values('c','w');
      insert into omem_module_versions values('topics',3,'2027-01-01'), ('fixture',0,'2027-01-01');
      insert into schedules(id,kind,cron,config,enabled) values('topic-checks','topic-checks','* * * * *','{}',1), ('digest','digest','* * * * *','{}',1);`);
    old.close();
    const db = database(path);
    expect(await all(db, "select name from sqlite_schema where name like 'topic\\_%' escape '\\'")).toEqual([]);
    expect((await all<{ module: string }>(db, "select module from omem_module_versions")).map(m => m.module)).toEqual(["fixture"]);
    expect((await all<{ id: string }>(db, "select id from schedules")).map(s => s.id)).toEqual(["digest"]);
  });
  it("rolls back a failed version with its data and retries that version on reopening", async () => {
    setModulesForTests([{ ...fixture, migrations: [fixture.migrations![0], "alter table fixture_rows add column extra text; insert into missing_table values (1);"] }]);
    const home = mkdtempSync(join(tmpdir(), "omem-module-")); homes.push(home);
    const path = join(home, "db.sqlite");
    expect(() => openDb(path)).toThrow(/missing_table/);
    setModulesForTests([{ ...fixture, migrations: fixture.migrations!.slice(0, 1) }]);
    const db = database(path);
    expect(await one(db, "select version from omem_module_versions")).toEqual({ version: 1 });
    expect((await all<{ name: string }>(db, "pragma table_info(fixture_rows)")).map(c => c.name)).toEqual(["id", "value"]);
    db.close(); setModulesForTests([fixture]); expect(() => database(path)).not.toThrow();
  });
  it("runs dependencies first and rejects a database newer than the module chain", async () => {
    setModulesForTests([{ id: "dependent", label: "依赖模块", requires: ["fixture"], migrations: ["insert into fixture_rows(id, value) values ('a', 'dependent');"] }, fixture]);
    const db = database(), path = join(homes.at(-1)!, "db.sqlite");
    expect(await one(db, "select value from fixture_rows")).toEqual({ value: "dependent" }); db.close();
    setModulesForTests([{ ...fixture, migrations: fixture.migrations!.slice(0, 1) }]);
    expect(() => openDb(path)).toThrow(/数据库版本 2.*新/);
  });
});
