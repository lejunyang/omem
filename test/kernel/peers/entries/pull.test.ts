import { execFileSync } from "node:child_process";
import { createWriteStream, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { afterEach, describe, expect, it } from "vitest";
import { all, one, openDb, run } from "../../../../src/core/db.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { markRevoked } from "../../../../src/context/sources/shared/entries.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { cleanupFetched, mergeLibrary, snapshotStream, type Fetched } from "../../../../src/kernel/peers/pull.ts";
import { sqliteOnly } from "../../../helpers.ts";
import { entry, pair, snapshot } from "./fixtures.ts";

afterEach(() => new Promise<void>(r => setImmediate(r)));

async function fetchSnapshot(app: ReturnType<typeof pair>["remote"], incremental: boolean): Promise<Fetched> {
  const dir = mkdtempSync(join(tmpdir(), "omem-entry-stream-")), archive = join(dir, "snapshot.tar");
  await pipeline(await snapshotStream(app, { parts: ["library", "files"], strip: incremental, since: incremental ? new Date().toISOString() : undefined }), createWriteStream(archive));
  execFileSync("tar", ["-xf", "snapshot.tar"], { cwd: dir });
  rmSync(archive);
  return { dbDir: dir, libraryDir: join(dir, "library"), filesDir: join(dir, "files"), fetchedFiles: readdirSync(join(dir, "files")) };
}

describe.skipIf(sqliteOnly("设备拉取使用 SQLite 快照"))("材料条目真实拉取", () => {
  it.each([[false, true], [false, false], [true, true], [true, false]])("正文指向保留条目，原件映到本机；增量=%s，本机较早=%s", async (incremental, localFirst) => {
    const { local, remote } = pair();
    const input = { spaceId: "personal", kind: "doc" as const, uri: "note.md", title: "计划", text: "一\n二\n三\n四\n五" };
    const mine = upsertSource(local, input), theirs = upsertSource(remote, input);
    entry(local, "entry-local", mine.id, localFirst ? -20_000 : -10_000);
    entry(remote, "entry-remote", theirs.id, localFirst ? -10_000 : -20_000);
    writePage(remote, "shop", "notes", { meta: { title: "材料笔记" }, body: "[依据](src:entry-remote#L3-L5)" });
    const keep = localFirst ? "entry-local" : "entry-remote", drop = localFirst ? "entry-remote" : "entry-local";
    let fetched: Fetched | undefined;
    try {
      fetched = await fetchSnapshot(remote, incremental);
      const db = openDb(join(fetched.dbDir, "omem.db"));
      try {
        expect(all(db, "select id from sources")).toHaveLength(incremental ? 0 : 1);
        if (incremental) expect(all(db, "select id from pull_source_keys")).toEqual([{ id: theirs.id }]);
      } finally { db.close(); }
      mergeLibrary(local, fetched, { dryRun: true });
      expect(one(local.db, "select revoked_at from source_entries where id='entry-local'")).toEqual({ revoked_at: null });
      mergeLibrary(local, fetched);
      expect(all(local.db, "select id,source_id from source_entries where revoked_at is null")).toEqual([{ id: keep, source_id: mine.id }]);
      expect(one(local.db, "select revoked_at,revoke_reason from source_entries where id=?", drop)).toEqual({ revoked_at: expect.any(String), revoke_reason: `拉取合并：并到条目 ${keep}` });
      expect(all(local.db, "select source_id from source_entries")).toEqual([{ source_id: mine.id }, { source_id: mine.id }]);
      expect(readFileSync(join(local.libraryDir, "shop", "wiki", "notes.md"), "utf8")).toContain(`[依据](src:${keep}#L3-L5)`);
      cleanupFetched(fetched.dbDir);
      // A new page on a repeated pull still uses the peer's original entry identity.
      writePage(remote, "shop", "more", { meta: { title: "补充笔记" }, body: "[依据](src:entry-remote)" });
      fetched = await fetchSnapshot(remote, incremental);
      expect(mergeLibrary(local, fetched).source_entries).toMatchObject({ added: 0, updated: 0 });
      expect(readFileSync(join(local.libraryDir, "shop", "wiki", "more.md"), "utf8")).toContain(`[依据](src:${keep})`);
      expect(all(local.db, "select id from source_entries")).toHaveLength(2);
    } finally { if (fetched) cleanupFetched(fetched.dbDir); local.db.close(); remote.db.close(); }
  }, 60_000);

  it("对方撤销同步覆盖本机未撤销条目，较旧快照不复活", () => {
    const { local, remote } = pair();
    const input = { spaceId: "personal", kind: "doc" as const, uri: "note.md", title: "计划", text: "正文" };
    const mine = upsertSource(local, input), theirs = upsertSource(remote, input);
    entry(remote, "entry-remote", theirs.id, -20_000);
    const old = snapshot(remote);
    let fetched = snapshot(remote);
    try {
      mergeLibrary(local, fetched);
      cleanupFetched(fetched.dbDir);
      expect(markRevoked(remote, "entry-remote", "owner", "撤回分享")).toBe(true);
      const revoked = one(remote.db, "select revoked_at,revoked_by,revoke_reason from source_entries where id='entry-remote'")!;
      fetched = snapshot(remote);
      expect(mergeLibrary(local, fetched).source_entries.updated).toBe(1);
      expect(one(local.db, "select source_id,revoked_at,revoked_by,revoke_reason from source_entries where id='entry-remote'")).toEqual({ source_id: mine.id, ...revoked });
      expect(mergeLibrary(local, old).source_entries.updated).toBe(0);
      expect(one(local.db, "select revoked_at,revoked_by,revoke_reason from source_entries where id='entry-remote'")).toEqual(revoked);
      expect(all(local.db, "select id from source_entries where revoked_at is null")).toEqual([]);
      expect(all(local.db, "select * from source_access")).toEqual([]);
      expect(all(local.db, "select * from asks")).toEqual([]);
    } finally { cleanupFetched(old.dbDir); cleanupFetched(fetched.dbDir); local.db.close(); remote.db.close(); }
  });
});
