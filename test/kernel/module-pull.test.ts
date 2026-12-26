import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { all, run } from "../../src/core/db.ts";
import { pullTables } from "../../src/kernel/peers/pull-data.ts";
import { mergeLibrary, type Fetched } from "../../src/kernel/peers/pull.ts";
import { modules, setModulesForTests, syncModules } from "../../src/kernel/modules/host.ts";
import type { ModuleManifest } from "../../src/kernel/modules/manifest.ts";
import { sqliteOnly, testApp } from "../helpers.ts";

afterEach(() => { setModulesForTests(null); syncModules({}); });

it("keeps all seven design pull entries and their local fields when disabled and reenabled", () => {
  const before = structuredClone(pullTables);
  expect(pullTables.filter(t => t.name.startsWith("uidesign_"))).toEqual([
    { name: "uidesign_briefs", key: ["id"], newer: "updated_at" },
    { name: "uidesign_checks", key: ["id"] },
    { name: "uidesign_findings", key: ["id"], newer: "updated_at" },
    { name: "uidesign_protos", key: ["id"], newer: "updated_at", local: ["holder_run_id", "preview_id", "session_id"] },
    { name: "uidesign_proto_versions", key: ["id"], newer: "updated_at" },
    { name: "uidesign_comments", key: ["id"], newer: "updated_at" },
    { name: "uidesign_pairs", key: ["id"], newer: "updated_at" },
  ]);
  syncModules({ modules: { disabled: ["uidesign"] } }); expect(pullTables).toEqual(before);
  expect(modules().find(m => m.id === "uidesign")!.pull!.device).toEqual(["uidesign_spec_proposals", "uidesign_figma_plugins"]);
  syncModules({}); expect(pullTables).toEqual(before);
  expect(pullTables.some(t => t.name === "omem_module_versions")).toBe(false);
});

it.skipIf(sqliteOnly("设备拉取使用 SQLite 文件"))("merges disabled module data through the real pull entry and preserves this database's versions and device data", async () => {
  const fixture: ModuleManifest = { id: "fixture", label: "测试模块", migrations: [
    "create table fixture_records (id text primary key, value text not null, updated_at text not null); create table fixture_device (id text primary key);",
  ], pull: { tables: [{ name: "fixture_records", key: ["id"], newer: "updated_at" }], device: ["fixture_device"] } };
  setModulesForTests([...modules(), fixture]);
  const local = await testApp(), remote = await testApp();
  const library = mkdtempSync(join(tmpdir(), "omem-module-library-"));
  try {
    syncModules({ modules: { disabled: ["fixture"] } });
    await run(local.db, "insert into fixture_records values ('a', 'local', '2026-01-01')");
    await run(remote.db, "insert into fixture_records values ('a', 'remote', '2026-02-01'), ('b', 'added', '2026-02-01')");
    await run(remote.db, "insert into fixture_device values ('remote')");
    const versions = await all(local.db, "select * from omem_module_versions");
    // The snapshot's structure record is never allowed to overwrite this database's own version.
    await run(remote.db, "update omem_module_versions set updated_at = 'remote' where module = 'fixture'");
    const fetched: Fetched = { dbDir: remote.home, libraryDir: library, filesDir: remote.filesDir, fetchedFiles: [] };
    await mergeLibrary(local, fetched);
    expect(await all(local.db, "select id, value from fixture_records order by id")).toEqual([{ id: "a", value: "remote" }, { id: "b", value: "added" }]);
    expect(await all(local.db, "select * from fixture_device")).toEqual([]);
    expect(await all(local.db, "select * from omem_module_versions")).toEqual(versions);
  } finally { local.db.close(); remote.db.close(); rmSync(library, { recursive: true, force: true }); }
});
