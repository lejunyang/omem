import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { all, one, type Db } from "../../../../src/core/db.ts";
import { appendToSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { insertEntry, markRevoked } from "../../../../src/context/sources/shared/entries.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { cleanupFetched, mergeLibrary } from "../../../../src/kernel/peers/pull.ts";
import { copyForMerge } from "../../../../src/kernel/peers/pull-snapshot.ts";
import { prepareData, pullTables, rewriteLibrary, rewriteRefs } from "../../../../src/kernel/peers/pull-data.ts";
import { entry, pair, snapshot } from "./fixtures.ts";

afterEach(() => new Promise<void>(r => setImmediate(r)));

describe("材料条目准备副本", () => {
  it("声明条目拉取，以撤销时间比较；页面索引继续由文件重建", () => {
    expect(pullTables.find(t => t.name === "source_entries")).toEqual({ name: "source_entries", key: ["id"], newer: "coalesce(revoked_at, created_at)" });
    expect(pullTables.some(t => t.name === "page_cites")).toBe(false);
  });

  it.each([true, false])("保留较早条目，撤销另一条并改写正文；本机较早=%s", async localFirst => {
    const { local, remote } = await pair();
    const mine = await upsertSource(local, { spaceId: "personal", kind: "doc", uri: "note.md", title: "计划", text: "本机正文" });
    const theirs = await upsertSource(remote, { spaceId: "personal", kind: "doc", uri: "note.md", title: "计划", text: "对方正文" });
    await entry(local, "entry-local", mine.id, localFirst ? -20_000 : -10_000);
    await entry(remote, "entry-remote", theirs.id, localFirst ? -10_000 : -20_000);
    const fetched = await snapshot(remote), keep = localFirst ? "entry-local" : "entry-remote", drop = localFirst ? "entry-remote" : "entry-local";
    let db: Db | undefined;
    try {
      writeFileSync(join(fetched.libraryDir, "evidence.md"), `[依据](src:${drop})`);
      db = await copyForMerge(fetched.dbDir);
      const prepared = await prepareData(local.db, db, new Map());
      expect(await all(db, "select id,source_id from source_entries where revoked_at is null")).toEqual([{ id: keep, source_id: mine.id }]);
      expect(await one(db, "select revoked_at,revoked_by,revoke_reason from source_entries where id=?", drop)).toEqual({ revoked_at: expect.any(String), revoked_by: null, revoke_reason: `拉取合并：并到条目 ${keep}` });
      expect(await all(db, "select id from source_entries")).toHaveLength(2);
      expect(await prepared.entryIds.get(drop)).toBe(keep);
      expect(await prepared.ids.get(theirs.id)).toBe(mine.id);
      expect(await prepared.ids.get(drop)).toBeUndefined();
      await rewriteLibrary(fetched.libraryDir, prepared, new Map());
      expect(readFileSync(join(fetched.libraryDir, "evidence.md"), "utf8")).toBe(`[依据](src:${keep})`);
      expect(await one(local.db, "select revoked_at from source_entries where id='entry-local'")).toEqual({ revoked_at: null });
      expect(await one(remote.db, "select source_id,revoked_at from source_entries where id='entry-remote'")).toEqual({ source_id: theirs.id, revoked_at: null });
    } finally { db?.close(); cleanupFetched(fetched.dbDir); local.db.close(); remote.db.close(); }
  });

  it("别名目标撤销且原目标空间没有活条目时保留映射，不借用其他空间的条目", async () => {
    const { local, remote } = await pair();
    const input = { spaceId: "personal", kind: "doc" as const, uri: "note.md", title: "计划", text: "正文" };
    const mine = await upsertSource(local, input), theirs = await upsertSource(remote, input);
    await entry(local, "entry-local", mine.id, -20_000);
    await entry(remote, "entry-remote", theirs.id, -10_000);
    const fetched = await snapshot(remote);
    let db: Db | undefined;
    try {
      await mergeLibrary(local, fetched);
      expect(await markRevoked(local, "entry-local", "owner", "撤回分享")).toBe(true);
      await createSpace(local, { id: "shop-b", name: "示例项目 B", kind: "project" });
      await insertEntry(local, { spaceId: "shop-b", sourceId: mine.id, proposalId: null, createdBy: "owner" });
      db = await copyForMerge(fetched.dbDir);
      const prepared = await prepareData(local.db, db, new Map());
      expect(await prepared.entryIds.get("entry-remote")).toBe("entry-local");
      expect(await one(db, "select local_key from pull_pairs where table_name='source_entries' and remote_key='entry-remote'")).toEqual({ local_key: "entry-local" });
      expect(await rewriteRefs("src:entry-remote#L1", prepared)).toBe("src:entry-local#L1");
    } finally { db?.close(); cleanupFetched(fetched.dbDir); local.db.close(); remote.db.close(); }
  });

  it("条目引用复用原件行映射，旧原件引用与未知引用保持原结果", async () => {
    const { local, remote } = await pair();
    const mine = await appendToSource(local, { spaceId: "personal", kind: "chat", uri: "chat:demo", title: "讨论", lines: ["a", "本机记录", "b", "c", "d"] });
    const theirs = await appendToSource(remote, { spaceId: "personal", kind: "chat", uri: "chat:demo", title: "讨论", lines: ["a", "b", "c", "d", "e"] });
    await entry(local, "entry-local", mine.id, -20_000);
    await entry(remote, "entry-remote", theirs.id, -10_000);
    const fetched = await snapshot(remote);
    let db: Db | undefined;
    try {
      db = await copyForMerge(fetched.dbDir);
      const prepared = await prepareData(local.db, db, new Map());
      expect(await prepared.lines.range("entry-remote", 3, 5)).toEqual(await prepared.lines.range(theirs.id, 3, 5));
      expect(await rewriteRefs("src:entry-remote#L3-L5", prepared)).toBe("src:entry-local#L4-L6");
      const legacy = { ids: prepared.ids, lines: prepared.lines };
      expect(await rewriteRefs(`src:${theirs.id}#L3-L5`, prepared)).toBe(await rewriteRefs(`src:${theirs.id}#L3-L5`, legacy));
      expect(await rewriteRefs("src:unknown#L8-L8 src:unknown#L3-5", prepared)).toBe("src:unknown#L8-L8 src:unknown#L3-5");
      expect(await rewriteRefs("src:entry-local#L8-L8", prepared)).toBe("src:entry-local#L8-L8");
    } finally { db?.close(); cleanupFetched(fetched.dbDir); local.db.close(); remote.db.close(); }
  });

});
