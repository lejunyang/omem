import { describe, expect, it } from "vitest";
import { all, exec, one, run } from "../../../../src/core/db.ts";
import { appendToSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { markRevoked } from "../../../../src/context/sources/shared/entries.ts";
import { addressOf } from "../../../../src/context/shared/addresses/address.ts";
import { resolveAddress } from "../../../../src/context/shared/addresses/resolve.ts";
import { readPage, writePage } from "../../../../src/context/wiki/store.ts";
import { cleanupFetched, mergeLibrary } from "../../../../src/kernel/peers/pull.ts";
import { sqliteOnly } from "../../../helpers.ts";
import { encryptedFixture } from "../secure/fixture.ts";
import { entry, pair, snapshot } from "./fixtures.ts";

describe.skipIf(sqliteOnly("设备拉取使用 SQLite 快照"))("拉取 Wiki 证据地址", () => {
  it.each([false, true])("沿用改名前的绑定，换算聊天行号和分享入口，加密暂存=%s", async encrypted => {
    const { local, remote } = await pair();
    const input = { spaceId: "personal", kind: "chat" as const, uri: "chat:example", title: "讨论" };
    const mine = await appendToSource(local, { ...input, lines: ["甲", "本机消息", "乙"] });
    const theirs = await appendToSource(remote, { ...input, lines: ["甲", "乙", "丙"] });
    await entry(local, "entry-local", mine.id, -20_000);
    await entry(remote, "entry-remote", theirs.id, -10_000);
    const direct = "omem://spaces/personal/sources/聊天/讨论.md";
    const shared = "omem://spaces/shop/sources/共享/讨论.md";
    const code = "`[代码](" + direct + "#L2)`";
    await writePage(remote, "personal", "direct", { meta: { title: "讨论记录" }, body: `[消息](${direct}#L2) ${code}` });
    await writePage(remote, "shop", "shared", { meta: { title: "摘录" }, body: `[分享](${shared}#L2-L3)` });
    await run(remote.db, "update sources set title='新标题' where id=?", theirs.id);
    await appendToSource(remote, { ...input, uri: "chat:other", lines: ["别的讨论"] });
    const fetched = encrypted ? await encryptedFixture(local, remote) : await snapshot(remote);
    try {
      expect((await mergeLibrary(local, fetched)).source_addresses.added).toBe(2);
      expect((await readPage(local, "personal", "direct")).body).toContain(`[消息](${direct}#L3) ${code}`);
      expect((await readPage(local, "shop", "shared")).body).toContain(`[分享](${shared}#L3-L4)`);
      expect(await all(local.db, "select source_id,entry_id,line_start,line_end from page_cites order by page_id")).toEqual([
        { source_id: mine.id, entry_id: null, line_start: 3, line_end: 3 },
        { source_id: mine.id, entry_id: "entry-local", line_start: 3, line_end: 4 },
      ]);
      await markRevoked(local, "entry-local", "owner", "撤回分享");
      expect(await resolveAddress(local, addressOf(shared)!, ["owner"])).toBeNull();
    } finally { cleanupFetched(fetched); local.db.close(); remote.db.close(); }
  });

  it("撤销后再分享同一原件，原地址仍是撤销的入口", async () => {
    const { local, remote } = await pair();
    const input = { spaceId: "personal", kind: "doc" as const, uri: "plan", title: "旧计划", text: "计划正文" };
    const mine = await upsertSource(local, input), theirs = await upsertSource(remote, input);
    await entry(remote, "entry-old", theirs.id, -20_000);
    const href = "omem://spaces/shop/sources/共享/旧计划.md";
    await writePage(remote, "shop", "old", { meta: { title: "计划" }, body: `[旧计划](${href})` });
    await markRevoked(remote, "entry-old", "owner", "撤回分享");
    await entry(local, "entry-new", mine.id, -10_000);
    await run(local.db, "insert into pull_aliases(table_name,remote_key,local_key) values('source_entries','entry-old','entry-new')");
    const fetched = await snapshot(remote);
    try {
      await mergeLibrary(local, fetched);
      expect(await one(local.db, "select source_id,entry_id from page_cites where page_id='shop/old'")).toEqual({ source_id: mine.id, entry_id: "entry-old" });
      expect(await resolveAddress(local, addressOf(href)!, ["owner"])).toBeNull();
    } finally { cleanupFetched(fetched); local.db.close(); remote.db.close(); }
  });

  it("同一地址绑定不同原件时回滚，保留本机页面和绑定", async () => {
    const { local, remote } = await pair();
    const input = { spaceId: "personal", kind: "doc" as const, title: "计划", text: "正文" };
    const mine = await upsertSource(local, { ...input, uri: "local" });
    await upsertSource(remote, { ...input, uri: "remote" });
    const page = { meta: { title: "计划" }, body: "[说明](omem://spaces/personal/sources/文档/计划.md)" };
    await writePage(local, "personal", "mine", page);
    await writePage(remote, "personal", "theirs", page);
    const fetched = await snapshot(remote);
    try {
      await expect(mergeLibrary(local, fetched)).rejects.toThrow("同一引用地址");
      expect(await one(local.db, "select id from sources where uri='remote'")).toBeUndefined();
      expect(await all(local.db, "select source_ref from source_addresses")).toEqual([{ source_ref: mine.id }]);
      expect(await all(local.db, "select page_id from page_cites")).toEqual([{ page_id: "personal/mine" }]);
    } finally { cleanupFetched(fetched); local.db.close(); remote.db.close(); }
  });

  it("旧快照没有绑定表时保留编号换算", async () => {
    const { local, remote } = await pair();
    const input = { spaceId: "personal", kind: "doc" as const, uri: "note", title: "计划", text: "正文" };
    const mine = await upsertSource(local, input), theirs = await upsertSource(remote, input);
    await writePage(remote, "personal", "old", { meta: { title: "计划" }, body: `[说明](src:${theirs.id}#L1)` });
    await exec(remote.db, "drop table source_addresses");
    const fetched = await snapshot(remote);
    try {
      expect((await mergeLibrary(local, fetched)).source_addresses.added).toBe(0);
      expect((await readPage(local, "personal", "old")).body).toContain(`[说明](src:${mine.id}#L1)`);
    } finally { cleanupFetched(fetched); local.db.close(); remote.db.close(); }
  });
});
