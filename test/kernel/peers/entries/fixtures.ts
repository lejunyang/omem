import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../../../src/core/db.ts";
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

export async function snapshot(app: Awaited<ReturnType<typeof sqliteTestApp>>): Promise<Fetched> {
  const dir = mkdtempSync(join(tmpdir(), "omem-entry-pull-"));
  await run(app.db, "vacuum into ?", join(dir, "omem.db"));
  cpSync(app.libraryDir, join(dir, "library"), { recursive: true });
  cpSync(app.filesDir, join(dir, "files"), { recursive: true });
  return { dbDir: dir, libraryDir: join(dir, "library"), filesDir: join(dir, "files"), fetchedFiles: readdirSync(app.filesDir) };
}
