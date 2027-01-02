import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../../../../src/core/app.ts";
import { all, exec, openDb, run, sqliteExec } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import type { Fetched } from "../../../../src/kernel/peers/pull.ts";
import { sqliteTestApp } from "../../../helpers.ts";

export async function pair() {
  const local = await sqliteTestApp(), remote = await sqliteTestApp();
  for (const app of [local, remote]) await createSpace(app, { id: "shop", name: "示例商城", kind: "project" });
  return { local, remote };
}

export async function entry(app: Awaited<ReturnType<typeof sqliteTestApp>>, id: string, sourceId: string, offset: number, space = "shop") {
  await run(app.db, "insert into source_entries(id,space_id,source_id,created_by,created_at) values(?,?,?,?,?)",
    id, space, sourceId, "owner", new Date(Date.now() + offset).toISOString());
}

/** 程序还停在第 `version` 版的设备：库真按那一版建，内容照搬，两边都有的列才带。以后再加迁移也不用改。 */
export async function stayAt(app: App, version: number): Promise<App> {
  const path = join(app.home, "omem.db"), now = join(app.home, "now.db");
  await run(app.db, "vacuum into ?", now);
  app.db.close();
  for (const end of ["", "-wal", "-shm"]) rmSync(path + end, { force: true });
  const db = openDb(path, { through: version });
  await sqliteExec(db, "pragma foreign_keys = off");
  await run(db, "attach database ? as now", now);
  for (const { name } of await all<{ name: string }>(db, "select name from pragma_table_list where schema = 'main' and type = 'table' and name not like 'sqlite_%'")) {
    const columns = (await all<{ name: string }>(db, "select name from pragma_table_info(?, 'main') intersect select name from pragma_table_info(?, 'now')", name, name)).map(c => `"${c.name}"`).join(",");
    if (columns) await exec(db, `insert or replace into main."${name}"(${columns}) select ${columns} from now."${name}"`);
  }
  await run(db, "detach database now");
  await sqliteExec(db, "pragma foreign_keys = on");
  rmSync(now);
  return new App(app.home, app.config, db);
}

export async function snapshot(app: Awaited<ReturnType<typeof sqliteTestApp>>): Promise<Fetched> {
  const dir = mkdtempSync(join(tmpdir(), "omem-entry-pull-"));
  await run(app.db, "vacuum into ?", join(dir, "omem.db"));
  cpSync(app.libraryDir, join(dir, "library"), { recursive: true });
  cpSync(app.filesDir, join(dir, "files"), { recursive: true });
  return { dbDir: dir, libraryDir: join(dir, "library"), filesDir: join(dir, "files"), fetchedFiles: readdirSync(app.filesDir) };
}
