import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { all, exec, migrations, one, openDb, run, type Db } from "../../src/core/db.ts";
import { modules, setModulesForTests, syncModules } from "../../src/kernel/modules/host.ts";
import type { ModuleManifest } from "../../src/kernel/modules/manifest.ts";

const fixture: ModuleManifest = { id: "fixture", label: "测试模块", migrations: [
  "create table fixture_rows (id text primary key, value text not null);",
  "alter table fixture_rows add column extra text;",
] };
const homes: string[] = [], databases: Db[] = [];
function database(path?: string) {
  if (!path) { const home = mkdtempSync(join(tmpdir(), "omem-module-")); homes.push(home); path = join(home, "db.sqlite"); }
  const db = openDb(path); databases.push(db); return db;
}
afterEach(() => {
  setModulesForTests(null); syncModules({});
  for (const db of databases.splice(0)) if (db.isOpen) db.close();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe("SQLite module migrations", () => {
  it("opens a new database at version 2 even when the module is disabled", () => {
    setModulesForTests([fixture]); syncModules({ modules: { disabled: [fixture.id] } });
    const db = database();
    expect(one(db, "pragma user_version")).toEqual({ user_version: migrations.length });
    expect(all(db, "select module, version from omem_module_versions")).toEqual([{ module: "fixture", version: 2 }]);
    run(db, "insert into fixture_rows(id, value, extra) values ('a', 'value', 'extra')");
    expect(one(db, "select extra from fixture_rows")).toEqual({ extra: "extra" });
  });
  it("upgrades version 1 without changing core version or existing rows, and reopens idempotently", () => {
    setModulesForTests([{ ...fixture, migrations: fixture.migrations!.slice(0, 1) }]);
    const db = database(), path = join(homes.at(-1)!, "db.sqlite");
    run(db, "insert into fixture_rows(id, value) values ('a', 'kept')"); db.close();
    setModulesForTests([fixture]);
    const upgraded = database(path);
    expect(one(upgraded, "pragma user_version")).toEqual({ user_version: migrations.length });
    expect(one(upgraded, "select * from fixture_rows")).toEqual({ id: "a", value: "kept", extra: null });
    expect(one(upgraded, "select version from omem_module_versions where module = 'fixture'")).toEqual({ version: 2 });
    upgraded.close(); expect(() => database(path)).not.toThrow();
  });
  it("adds the version table to an existing core database without creating module version rows", () => {
    const db = database(), path = join(homes.at(-1)!, "db.sqlite");
    expect(modules().every(m => !m.migrations?.length)).toBe(true);
    exec(db, "drop table omem_module_versions"); db.close();
    const upgraded = database(path);
    expect(one(upgraded, "pragma user_version")).toEqual({ user_version: migrations.length });
    expect(all(upgraded, "select * from omem_module_versions")).toEqual([]);
  });
  it("rolls back a failed version with its data and retries that version on reopening", () => {
    setModulesForTests([{ ...fixture, migrations: [fixture.migrations![0], "alter table fixture_rows add column extra text; insert into missing_table values (1);"] }]);
    const home = mkdtempSync(join(tmpdir(), "omem-module-")); homes.push(home);
    const path = join(home, "db.sqlite");
    expect(() => openDb(path)).toThrow(/missing_table/);
    setModulesForTests([{ ...fixture, migrations: fixture.migrations!.slice(0, 1) }]);
    const db = database(path);
    expect(one(db, "select version from omem_module_versions")).toEqual({ version: 1 });
    expect(all<{ name: string }>(db, "pragma table_info(fixture_rows)").map(c => c.name)).toEqual(["id", "value"]);
    db.close(); setModulesForTests([fixture]); expect(() => database(path)).not.toThrow();
  });
  it("runs dependencies first and rejects a database newer than the module chain", () => {
    setModulesForTests([{ id: "dependent", label: "依赖模块", requires: ["fixture"], migrations: ["insert into fixture_rows(id, value) values ('a', 'dependent');"] }, fixture]);
    const db = database(), path = join(homes.at(-1)!, "db.sqlite");
    expect(one(db, "select value from fixture_rows")).toEqual({ value: "dependent" }); db.close();
    setModulesForTests([{ ...fixture, migrations: fixture.migrations!.slice(0, 1) }]);
    expect(() => openDb(path)).toThrow(/数据库版本 2.*新/);
  });
});
