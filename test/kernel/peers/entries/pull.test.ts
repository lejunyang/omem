import { execFileSync } from "node:child_process";
import { createWriteStream, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { afterEach, describe, expect, it } from "vitest";
import { all, one, openDb, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { insertEntry, markRevoked } from "../../../../src/context/sources/shared/entries.ts";
import { readEntry } from "../../../../src/context/sources/shared/access.ts";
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
      // The page index rebuilt here (P14b-2): the original by this device's id, the entry by the one kept.
      expect(all(local.db, "select source_id, entry_id, line_start from page_cites where page_id = 'shop/notes'")).toEqual([{ source_id: mine.id, entry_id: keep, line_start: 3 }]);
      cleanupFetched(fetched.dbDir);
      // A new page on a repeated pull still uses the peer's original entry identity.
      writePage(remote, "shop", "more", { meta: { title: "补充笔记" }, body: "[依据](src:entry-remote)" });
      fetched = await fetchSnapshot(remote, incremental);
      expect(mergeLibrary(local, fetched).source_entries).toMatchObject({ added: 0, updated: 0 });
      expect(readFileSync(join(local.libraryDir, "shop", "wiki", "more.md"), "utf8")).toContain(`[依据](src:${keep})`);
      expect(all(local.db, "select id from source_entries")).toHaveLength(2);
    } finally { if (fetched) cleanupFetched(fetched.dbDir); local.db.close(); remote.db.close(); }
  }, 60_000);

  it.each([false, true])("本机赢家撤销后重新分享，重复拉取更新别名并读到正文；增量=%s", async incremental => {
    const { local, remote } = pair();
    const input = { spaceId: "personal", kind: "doc" as const, uri: "note.md", title: "计划", text: "一\n二\n三\n四\n五" };
    const mine = upsertSource(local, input), theirs = upsertSource(remote, input);
    entry(local, "entry-local", mine.id, -20_000);
    entry(remote, "entry-remote", theirs.id, -10_000);
    writePage(remote, "shop", "notes", { meta: { title: "材料笔记" }, body: "[依据](src:entry-remote#L3-L5)" });
    let fetched: Fetched | undefined;
    try {
      fetched = await fetchSnapshot(remote, incremental);
      mergeLibrary(local, fetched);
      expect(one(local.db, "select local_key from pull_aliases where table_name='source_entries' and remote_key='entry-remote'"))
        .toEqual({ local_key: "entry-local" });
      cleanupFetched(fetched.dbDir);
      expect(markRevoked(local, "entry-local", "owner", "撤回分享")).toBe(true);
      const shared = insertEntry(local, { spaceId: "shop", sourceId: mine.id, proposalId: null, createdBy: "owner" });
      expect(shared.id).not.toBe("entry-local");
      writePage(remote, "shop", "more", { meta: { title: "补充笔记" }, body: "[依据](src:entry-remote#L3-L5)" });
      fetched = await fetchSnapshot(remote, incremental);
      mergeLibrary(local, fetched);
      expect(readFileSync(join(local.libraryDir, "shop", "wiki", "more.md"), "utf8")).toContain(`[依据](src:${shared.id}#L3-L5)`);
      expect(one(local.db, "select local_key from pull_aliases where table_name='source_entries' and remote_key='entry-remote'"))
        .toEqual({ local_key: shared.id });
      expect(all(local.db, "select id,source_id from source_entries where revoked_at is null")).toEqual([{ id: shared.id, source_id: mine.id }]);
      expect(await readEntry(local, "owner", shared.id, { from: 3, to: 5 })).toMatchObject({ state: "active", text: "三\n四\n五" });
      expect(await readEntry(local, "owner", "entry-local")).toMatchObject({ state: "revoked", text: null });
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

  it("创建时间相同时按条目 id 收敛，重复拉取沿用已记录的映射", () => {
    const { local, remote } = pair();
    const input = { spaceId: "personal", kind: "doc" as const, uri: "note.md", title: "计划", text: "正文" };
    const mine = upsertSource(local, input), theirs = upsertSource(remote, input);
    entry(local, "entry-b", mine.id, -20_000);
    entry(remote, "entry-a", theirs.id, -20_000);
    const created = new Date(Date.now() - 20_000).toISOString();
    for (const app of [local, remote]) run(app.db, "update source_entries set created_at=?", created);
    const fetched = snapshot(remote);
    try {
      mergeLibrary(local, fetched);
      expect(all(local.db, "select id from source_entries where revoked_at is null")).toEqual([{ id: "entry-a" }]);
      expect(one(local.db, "select local_key from pull_aliases where table_name='source_entries' and remote_key='entry-b'")).toEqual({ local_key: "entry-a" });
    } finally { cleanupFetched(fetched.dbDir); local.db.close(); remote.db.close(); }
  });

  it("不同目标空间保留各自条目，手写撤销理由不会成为引用映射", () => {
    const { local, remote } = pair();
    const input = { spaceId: "personal", kind: "doc" as const, uri: "note.md", title: "计划", text: "正文" };
    const mine = upsertSource(local, input), theirs = upsertSource(remote, input);
    createSpace(remote, { id: "shop-b", name: "示例项目 B", kind: "project" });
    entry(local, "entry-local", mine.id, -20_000);
    entry(remote, "entry-remote", theirs.id, -10_000, "shop-b");
    entry(remote, "entry-revoked", theirs.id, -30_000);
    markRevoked(remote, "entry-revoked", "owner", "拉取合并：并到条目 entry-revoked");
    writePage(remote, "shop-b", "notes", { meta: { title: "材料笔记" }, body: "[依据](src:entry-remote) [撤销](src:entry-revoked)" });
    const fetched = snapshot(remote);
    try {
      mergeLibrary(local, fetched);
      expect(all(local.db, "select id,space_id,source_id from source_entries where revoked_at is null order by id"))
        .toEqual([{ id: "entry-local", space_id: "shop", source_id: mine.id }, { id: "entry-remote", space_id: "shop-b", source_id: mine.id }]);
      expect(readFileSync(join(local.libraryDir, "shop-b", "wiki", "notes.md"), "utf8")).toContain("[依据](src:entry-remote) [撤销](src:entry-revoked)");
      expect(all(local.db, "select * from pull_aliases where table_name='source_entries'")).toEqual([]);
    } finally { cleanupFetched(fetched.dbDir); local.db.close(); remote.db.close(); }
  });
});
