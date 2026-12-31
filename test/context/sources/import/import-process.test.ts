import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createSpace, getSpace } from "../../../../src/core/spaces.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { importDirectory, syncDirectorySpace } from "../../../../src/context/sources/import.ts";
import { listSources } from "../../../../src/context/sources/store.ts";
import { dbTurn, one, openDb, SCHEMA_VERSION, sqliteExec } from "../../../../src/core/db.ts";
import { pgMode, sqliteOnly, testApp } from "../../../helpers.ts";

// 总时限包含子进程启动和 120 个文件的索引写入。HTTP 响应仍限一秒。
const importTimeout = pgMode ? 90_000 : 30_000;

async function fixture() {
  const app = await testApp();
  const root = mkdtempSync(join(tmpdir(), "omem-import-process-"));
  await createSpace(app, { id: "example", name: "示例仓库", kind: "repo", rootPath: root });
  for (let i = 0; i < 120; i++) {
    const text = Array.from({ length: 60 }, (_, n) => `export function sample${n}(value: number) { return value + ${i}; }`).join("\n");
    writeFileSync(join(root, `sample${i}.ts`), text);
  }
  return { app, root };
}

it("keeps HTTP responsive during repository parsing and indexing, then syncs changes and tombstones", async () => {
  const { app, root } = await fixture();
  const server = await startServer(app, { port: 0, quiet: true });
  let announce!: () => void;
  const began = new Promise<void>((resolve) => { announce = resolve; });
  let finished = false;
  let changed = 0;
  app.events.on("event", e => { if (e.type === "changed" && e.entity === "source" && e.spaceId === "example") changed++; });
  try {
    const work = syncDirectorySpace(app, "example", () => announce(), "owner").then((r) => { finished = true; return r; });
    await began;
    expect(finished).toBe(false);
    const before = performance.now();
    expect((await fetch(`${app.baseUrl}/api/me`)).status).toBe(200);
    expect(performance.now() - before).toBeLessThan(1000);
    expect(finished).toBe(false);
    expect(await work).toMatchObject({ created: 120, updated: 0, removed: 0 });
    expect(changed).toBe(120);
    expect((await listSources(app, { spaceId: "example", limit: 200 })).total).toBe(120);
    expect((await getSpace(app, "example")).settings.lastSync).toBeTruthy();
    writeFileSync(join(root, "sample0.ts"), readFileSync(join(root, "sample0.ts"), "utf8") + "\nexport const changed = true;");
    rmSync(join(root, "sample1.ts"));
    expect(await syncDirectorySpace(app, "example", undefined, "owner")).toMatchObject({ created: 0, updated: 1, removed: 1 });
    expect((await listSources(app, { spaceId: "example", limit: 200 })).total).toBe(119);
  } finally { await server.close(); app.db.close(); }
}, importTimeout);

it("imports ordinary directories in the same isolated path and cancels work when the app closes", async () => {
  const { app, root } = await fixture();
  let closed = false;
  try {
    const report = await importDirectory(app, "personal", root, "owner");
    expect(report.created).toBe(120);
    let announce!: () => void;
    const began = new Promise<void>((resolve) => { announce = resolve; });
    const work = syncDirectorySpace(app, "example", () => announce(), "owner");
    const rejected = expect(work).rejects.toThrow(/导入取消/);
    await began;
    app.db.close();
    closed = true;
    await rejected;
    await expect(syncDirectorySpace(app, "example", undefined, "owner")).rejects.toThrow();
  } finally { if (!closed) app.db.close(); }
}, importTimeout);

it.skipIf(sqliteOnly("校验导入子进程不迁移 SQLite"))("旧服务拉起新版同步进程时不建库、不迁移、不写入材料", async () => {
  const app = await testApp();
  const root = mkdtempSync(join(tmpdir(), "omem-import-version-"));
  try {
    const missing = join(root, "missing.db");
    expect(() => openDb(missing, { worker: true })).toThrow(/找不到服务的数据库/);
    expect(existsSync(missing)).toBe(false);
    await createSpace(app, { id: "example", name: "示例仓库", kind: "repo", rootPath: root });
    writeFileSync(join(root, "example.md"), "等待核实服务版本");
    await dbTurn(() => sqliteExec(app.db, `pragma user_version = ${SCHEMA_VERSION - 1}`));
    await expect(syncDirectorySpace(app, "example", undefined, "owner")).rejects.toThrow(/子进程与数据库的结构版本不一致/);
    expect(await one(app.db, "pragma user_version")).toEqual({ user_version: SCHEMA_VERSION - 1 });
    expect((await listSources(app, { spaceId: "example" })).total).toBe(0);
    await dbTurn(() => sqliteExec(app.db, `pragma user_version = ${SCHEMA_VERSION + 1}`));
    expect(() => openDb(join(app.home, "omem.db"), { worker: true })).toThrow(/结构版本不一致/);
    expect(await one(app.db, "pragma user_version")).toEqual({ user_version: SCHEMA_VERSION + 1 });
  } finally {
    app.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
