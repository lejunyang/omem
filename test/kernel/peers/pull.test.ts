import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { cleanupFetched, fetchRemote, mergeLibrary, overwriteLocal } from "../../../src/kernel/peers/pull.ts";
import { createSpace, ensurePersonalSpace, getSpace } from "../../../src/core/spaces.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { remember, supersede } from "../../../src/context/memory/store.ts";
import { search } from "../../../src/context/search/search.ts";
import { appendToSource, upsertSource } from "../../../src/context/sources/store.ts";
import { CHAT_CUT } from "../../../src/context/sources/chunk.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { sqliteOnly, testApp } from "../../helpers.ts";

/** A "fetched" copy of a library, the way fetchRemote leaves it: omem.db + library/ + files/. */
function snapshot(app: App) {
  const dir = mkdtempSync(join(tmpdir(), "omem-snap-"));
  app.db.prepare("vacuum into ?").run(join(dir, "omem.db"));
  execFileSync("cp", ["-R", app.libraryDir, join(dir, "library")]);
  execFileSync("cp", ["-R", app.filesDir, join(dir, "files")]);
  return dir;
}

describe.skipIf(sqliteOnly("设备间拉取按 SQLite 文件打包、合并"))("pulling a library from another machine", () => {
  // Merging reindexes sources and memories; allow more than the 20s default under load.
  vi.setConfig({ testTimeout: 60_000 });
  it("merges both sides: newer wins, chats grow, history is unioned, nothing runs twice", async () => {
    const local = await testApp();
    const remote = await testApp();
    // Same document on both sides; remote edited later.
    await upsertSource(local, { spaceId: "personal", kind: "doc", uri: "plan.md", title: "计划", text: "预算 100" });
    await new Promise((r) => setTimeout(r, 5));
    await upsertSource(remote, { spaceId: "personal", kind: "doc", uri: "plan.md", title: "计划", text: "预算 120" });
    // A chat that only grew on the remote.
    await appendToSource(local, { spaceId: "personal", kind: "chat", uri: "lark:oc_1", title: "群", lines: ["a"] });
    await appendToSource(remote, { spaceId: "personal", kind: "chat", uri: "lark:oc_1", title: "群", lines: ["a", "b", "[2026-12-30 10:03] 小王: c"] });
    // Remote-only things.
    await createSpace(remote, { id: "proj", name: "项目", kind: "repo", rootPath: mkdtempSync(join(tmpdir(), "omem-repo-")) });
    // The repository sits under a business space made after it: the pull has to place that one first.
    await createSpace(remote, { id: "shop", name: "商城", kind: "project" });
    await run(remote.db, "update spaces set parent_id = 'shop' where id = 'proj'");
    const m1 = await remember(remote, { spaceId: "personal", kind: "fact", content: "周四和小王同步" });
    await supersede(remote, m1.id, { content: "周五和小王同步", reason: "改期" });
    const item = await upsertItem(remote, undefined, { title: "交报销单", kind: "todo" }, "user");
    await upsertItem(remote, item.id, { detail: "附发票" }, "user");
    await createRun(remote, { userId: "owner", kind: "heartbeat", spaceId: "personal", title: "巡检" }); // queued over there
    await writePage(remote, "personal", "notes", { meta: { title: "笔记" }, body: "远端写的页面" });
    writeFileSync(join(remote.filesDir, "abc.pdf"), "pdf");
    // Local-only memory stays.
    const mine = await remember(local, { spaceId: "personal", kind: "preference", content: "回复用中文" });

    const snapDir = snapshot(remote);
    const fetched = { dbDir: snapDir, libraryDir: join(snapDir, "library"), filesDir: join(snapDir, "files"), fetchedFiles: [] };
    // The remote repo path does not exist on this machine.
    const db = new (await import("node:sqlite")).DatabaseSync(join(fetched.dbDir, "omem.db"));
    db.prepare("update spaces set root_path = '/nowhere/proj' where id = 'proj'").run();
    db.close();

    const dry = await mergeLibrary(local, fetched, { dryRun: true });
    expect(dry.sources.updated).toBe(2);
    expect((await one<{ n: number }>(local.db, "select count(*) n from memories"))!.n).toBe(1); // dry run wrote nothing

    const r = await mergeLibrary(local, fetched);
    expect(r.sources).toMatchObject({ updated: 2 });
    const text = async (uri: string) => (await one<{ text: string }>(local.db, "select text from sources where uri = ?", uri))!.text;
    expect(await text("plan.md")).toBe("预算 120");
    expect((await text("lark:oc_1")).split("\n")).toHaveLength(3);
    // Its segments are made here, the present way, with the time of what was said last.
    expect(await all(local.db, "select c.line_end, c.at, s.chat_cut from chunks c join sources s on s.id = c.source_id where s.uri = 'lark:oc_1'")).toEqual([{ line_end: 3, at: "2026-12-30T10:03:00.000Z", chat_cut: CHAT_CUT }]);
    // Indexes were rebuilt: the merged text is searchable.
    expect((await search(local, "预算 120", { userId: "owner" })).some((h) => h.snippet.includes("120"))).toBe(true);
    // Memories: the supersede chain and the local-only one.
    const mems = await all<{ content: string; status: string }>(local.db, "select content, status from memories order by created_at");
    expect(mems.map((m) => `${m.status}:${m.content}`).sort()).toEqual(["active:周五和小王同步", "active:回复用中文", "superseded:周四和小王同步"].sort());
    expect((await search(local, "小王", { userId: "owner" })).some((h) => h.type === "memory")).toBe(true);
    expect(await all(local.db, "select 1 from memories where id = ?", mine.id)).toHaveLength(1);
    // Item and its whole timeline.
    expect((await all(local.db, "select * from item_events where item_id = ?", item.id)).length).toBeGreaterThanOrEqual(2);
    // The remote's queued run does not run here.
    expect((await one<{ status: string }>(local.db, "select status from runs where kind = 'heartbeat'"))!.status).toBe("cancelled");
    // Repo space without a local path: kept, path remembered for re-linking.
    const proj = await getSpace(local, "proj");
    expect(proj.rootPath).toBeNull();
    expect((await one<{ parent_id: string }>(local.db, "select parent_id from spaces where id = 'proj'"))?.parent_id).toBe("shop");
    expect(proj.settings.remoteRootPath).toBe("/nowhere/proj");
    // Wiki and files.
    expect(readFileSync(join(local.libraryDir, "personal", "wiki", "notes.md"), "utf8")).toContain("远端写的页面");
    expect(await one(local.db, "select 1 from pages where id = 'personal/notes'")).toBeTruthy();
    expect(existsSync(join(local.filesDir, "abc.pdf"))).toBe(true);

    // Merging the same snapshot again changes nothing.
    const againDir = snapshot(remote);
    const again = await mergeLibrary(local, { dbDir: againDir, libraryDir: join(againDir, "library"), filesDir: join(againDir, "files"), fetchedFiles: [] });
    expect(again.sources.updated + again.sources.added).toBe(0);
    expect(again.memories.added + again.memories.updated).toBe(0);
    expect(again.item_events.added).toBe(0);
    cleanupFetched(againDir);
  });

  it("merges only the chosen parts when the other side sent everything (an older device)", async () => {
    const local = await testApp();
    const remote = await testApp();
    await remember(remote, { spaceId: "personal", kind: "fact", content: "差旅住宿按城市分档" });
    await writePage(remote, "personal", "travel", { meta: { title: "差旅" }, body: "远端写的页面" });
    writeFileSync(join(remote.filesDir, "0123456789abcdef.pdf"), "pdf");
    const snapDir = snapshot(remote);
    await mergeLibrary(local, { dbDir: snapDir, libraryDir: join(snapDir, "library"), filesDir: join(snapDir, "files"), fetchedFiles: ["0123456789abcdef.pdf"], parts: ["repos"] });
    expect((await all<{ content: string }>(local.db, "select content from memories")).map((m) => m.content)).toContain("差旅住宿按城市分档");
    expect(await all(remote.db, "select slug from pages where slug = 'travel'")).toHaveLength(1);
    expect(await all(local.db, "select slug from pages where slug = 'travel'")).toHaveLength(0);
    expect(existsSync(join(local.filesDir, "0123456789abcdef.pdf"))).toBe(false);
  });

  it("keeps the local page on a wiki conflict and saves the remote one beside it", async () => {
    const local = await testApp();
    const remote = await testApp();
    await writePage(local, "personal", "same", { meta: { title: "同名" }, body: "本地版本" });
    await writePage(remote, "personal", "same", { meta: { title: "同名" }, body: "远端版本" });
    // A restored library uses Git's default quoting of non-ASCII paths.
    execFileSync("git", ["-C", local.libraryDir, "config", "core.quotepath", "true"]);
    const skill = "_skills/差旅报销";
    for (const app of [local, remote]) {
      mkdirSync(join(app.libraryDir, skill), { recursive: true });
      writeFileSync(join(app.libraryDir, skill, "SKILL.md"), app === local ? "本机做法" : "对方做法");
    }
    const f = snapshot(remote);
    const r = await mergeLibrary(local, { dbDir: f, libraryDir: join(f, "library"), filesDir: "", fetchedFiles: [] });
    expect(r.wiki?.conflicts).toEqual([`${skill}/SKILL.md`, "personal/wiki/same.md"]);
    expect(readFileSync(join(local.libraryDir, skill, "SKILL.md"), "utf8")).toBe("本机做法");
    expect(readFileSync(join(local.libraryDir, skill, "SKILL.remote.md"), "utf8")).toBe("对方做法");
    expect(readFileSync(join(local.libraryDir, "personal/wiki/same.md"), "utf8")).toContain("本地版本");
    expect(readFileSync(join(local.libraryDir, "personal/wiki/same.remote.md"), "utf8")).toContain("远端版本");
  });

  it("takes the other side's page on a conflict when the directory is its backup, and rewrites no citation that maps to itself", async () => {
    const local = await testApp();
    const remote = await testApp();
    const doc = await upsertSource(remote, { spaceId: "personal", kind: "doc", uri: "rules.md", title: "制度", text: "一\n二\n三" });
    await writePage(local, "personal", "same", { meta: { title: "同名" }, body: "本地版本" });
    await writePage(remote, "personal", "same", { meta: { title: "同名" }, body: "远端版本" });
    // Written with a one-line range: the same on both sides after a pull, not shortened to `#L2`.
    await writePage(remote, "personal", "cites", { meta: { title: "引用" }, body: `见 [制度](src:${doc.id}#L2-L2)。` });
    const f = snapshot(remote);
    const r = await mergeLibrary(local, { dbDir: f, libraryDir: join(f, "library"), filesDir: "", fetchedFiles: [] }, { preferRemote: true });
    expect(r.wiki?.conflicts).toEqual(["personal/wiki/same.md"]);
    expect(readFileSync(join(local.libraryDir, "personal/wiki/same.md"), "utf8")).toContain("远端版本");
    expect(readFileSync(join(local.libraryDir, "personal/wiki/same.local.md"), "utf8")).toContain("本地版本");
    expect(readFileSync(join(local.libraryDir, "personal/wiki/cites.md"), "utf8")).toContain(`(src:${doc.id}#L2-L2)`);
  });

  it("overwrite replaces data, keeps config and a backup, and defuses queued runs", async () => {
    const remote = await testApp();
    await createRun(remote, { userId: "owner", kind: "dream", spaceId: "personal", title: "整理" });
    await remember(remote, { spaceId: "personal", kind: "fact", content: "来自服务器" });
    await appendToSource(remote, { spaceId: "personal", kind: "chat", uri: "lark:oc_1", title: "群", lines: ["[2026-12-30 10:03] 小王: 能退吗"] });
    const local = await testApp();
    await remember(local, { spaceId: "personal", kind: "fact", content: "本地旧数据" });
    writeFileSync(join(local.home, "config.json"), JSON.stringify({ port: 5555 }));
    const home = local.home;
    local.db.close();
    const f = snapshot(remote);
    const fetched = { dbDir: f, libraryDir: join(f, "library"), filesDir: join(f, "files"), fetchedFiles: [] };
    // A file present at download time was removed before the overwrite. Keep the original data.
    const attachment = "1111111111111111.pdf";
    await expect(overwriteLocal(home, { ...fetched, reused: [attachment] })).rejects.toThrow(/附件/);
    writeFileSync(join(local.filesDir, attachment), "pdf");
    const backup = await overwriteLocal(home, { ...fetched, reused: [attachment] });
    expect(readFileSync(join(local.filesDir, attachment), "utf8")).toBe("pdf");
    const after = await App.open(home);
    await ensurePersonalSpace(after);
    expect((await all<{ content: string }>(after.db, "select content from memories")).map((m) => m.content)).toEqual(["来自服务器"]);
    expect((await one<{ status: string }>(after.db, "select status from runs"))!.status).toBe("cancelled");
    // Segments come along as they are there, and the way they were cut with them.
    expect(await all(after.db, "select c.at, s.chat_cut from chunks c join sources s on s.id = c.source_id where s.uri = 'lark:oc_1'")).toEqual([{ at: "2026-12-30T10:03:00.000Z", chat_cut: CHAT_CUT }]);
    expect(after.config.port).toBe(5555);
    const original = await App.open(backup);
    try { expect(await one(original.db, "select content from memories")).toMatchObject({ content: "本地旧数据" }); }
    finally { original.db.close(); }
    await run(after.db, "select 1");
  });
});
