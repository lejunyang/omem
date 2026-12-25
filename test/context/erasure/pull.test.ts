import { execFileSync } from "node:child_process";
import { createWriteStream, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { all, one } from "../../../src/core/db.ts";
import { confirm, erasure, eraseNow, goOn, undo } from "../../../src/context/erasure/service.ts";
import { remember, supersede } from "../../../src/context/memory/store.ts";
import { readPage, writePage } from "../../../src/context/wiki/store.ts";
import { liftBlock, listBlocks } from "../../../src/kernel/identity/capture/blocks.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { cleanupFetched, mergeLibrary, overwriteLocal, snapshotStream, type Fetched } from "../../../src/kernel/peers/pull.ts";
import { sqliteOnly, testApp } from "../../helpers.ts";
import { clock, NOON_ZONE, capture, filesWith, finishedRun, mei, member, message, tablesWith, textOf, wang } from "./fixture.ts";

const apps: App[] = [];
const open = async () => { const app = await testApp(); apps.push(app); return app; };
afterEach(async () => {
  for (const app of apps.splice(0)) { try { await goOn(app); app.db.close(); } catch {} }
  vi.useRealTimers();
  await new Promise<void>((r) => setImmediate(r));
});

async function snapshot(app: App): Promise<Fetched> {
  const dir = mkdtempSync(join(tmpdir(), "omem-snap-test-"));
  const archive = join(dir, "snapshot.tar");
  await pipeline(await snapshotStream(app), createWriteStream(archive));
  execFileSync("tar", ["-xf", "snapshot.tar"], { cwd: dir });
  rmSync(archive);
  return { dbDir: dir, libraryDir: join(dir, "library"), filesDir: join(dir, "files"), fetchedFiles: readdirSync(join(dir, "files")) };
}
const pull = async (to: App, from: App) => { const copy = await snapshot(from); try { await mergeLibrary(to, copy); } finally { cleanupFetched(copy.dbDir); } };
const sourceId = async (app: App, uri: string) => (await one<{ id: string }>(app.db, "select id from sources where uri = ?", uri))?.id;

describe.skipIf(sqliteOnly("设备间拉取按 SQLite 文件打包、合并"))("从别的设备拉取不把删掉的收回来", () => {
  it("整个会话、一篇文档、单条消息，对方那边后来又有更新也一样", async () => {
    const here = await open(), there = await open();
    await member(there, "mei", "小梅");
    const first = [message("oc_a", "a1", "周三把合同签掉，先别告诉别人", wang), message("oc_a", "a2", "知道了", mei)];
    const second = [message("oc_b", "b1", "午饭吃什么", wang), message("oc_b", "b2", "体检结果出来了，有一项要复查", wang), message("oc_b", "b3", "那中午聊", mei)];
    await capture(there, "mei", "oc_a", first);
    await capture(there, "mei", "oc_b", second);
    const doc = { spaceId: "personal-mei", kind: "doc" as const, uri: "https://tenant.larkoffice.com/docx/pay", title: "奖金分配", meta: { documentId: "pay", capturedBy: "mei" } };
    await upsertSource(there, { ...doc, text: "奖金按项目分，名单在后面" });
    await pull(here, there);
    const chat = (await sourceId(here, "lark:oc_b"))!;
    expect(await textOf(here, chat)).toContain("有一项要复查");

    await confirm(here, "mei", { scope: { kind: "chat", source: (await sourceId(here, "lark:oc_a"))! }, now: true });
    await confirm(here, "mei", { scope: { kind: "sources", sources: [{ id: (await sourceId(here, doc.uri))! }] }, now: true });
    await confirm(here, "mei", { scope: { kind: "messages", source: chat, messages: ["om_b2"] }, now: true });
    await goOn(here);
    // They go on over there.
    await capture(there, "mei", "oc_a", [message("oc_a", "a3", "合同已经签掉了", wang)]);
    await capture(there, "mei", "oc_b", [message("oc_b", "b4", "吃面吧", wang)]);
    await upsertSource(there, { ...doc, text: "奖金按项目分，名单在后面，周五发" });
    await pull(here, there);
    for (const word of ["合同", "奖金", "复查"]) expect(await tablesWith(here, word), word).toEqual([]);
    const lines = (await textOf(here, chat)).split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[1]).toBe("这条内容已删除 (om_b2)");
    expect(lines[3]).toContain("吃面吧");
  });

  it("反悔要用的原样和指纹不出这台设备，记录和“别再收”跟着走", async () => {
    const here = await open(), there = await open();
    await member(there, "mei", "小梅");
    await capture(there, "mei", "oc_a", [message("oc_a", "a1", "周三把合同签掉，先别告诉别人", wang)]);
    await confirm(there, "mei", { scope: { kind: "chat", source: (await sourceId(there, "lark:oc_a"))! } });
    await goOn(there);
    expect((await all(there.db, "select 1 from erasure_held")).length).toBeGreaterThan(0);
    await pull(here, there);
    expect(await tablesWith(here, "合同")).toEqual([]);
    const copy = await snapshot(there);
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(join(copy.dbDir, "omem.db"));
      const count = (t: string) => (db.prepare(`select count(*) n from ${t}`).get() as { n: number }).n;
      try {
        expect(["erasure_held", "erasure_prints"].map(count)).toEqual([0, 0]);
        expect(["erasures", "capture_blocks"].map(count)).toEqual([1, 1]);
      } finally { db.close(); }
    } finally { cleanupFetched(copy.dbDir); }
  });
});

/** One person's data on two devices: the same chat and document, and what was written from them on the first. */
async function two(): Promise<{ here: App; there: App; chat: string; doc: string }> {
  const here = await open(), there = await open();
  for (const app of [here, there]) app.config.timezone = NOON_ZONE;
  const space = await member(here, "mei", "小梅");
  await capture(here, "mei", "oc_a", [message("oc_a", "a1", SECRET, wang), message("oc_a", "a2", "值班改成两周一轮", wang)]);
  const chat = (await sourceId(here, "lark:oc_a"))!, doc = (await upsertSource(here, { spaceId: space, kind: "doc", uri: "note/duty", title: "值班", text: "值班两周一轮\n周一上午交接" })).id;
  await remember(here, { spaceId: space, kind: "fact", subject: "小王", content: `小王说${SECRET}`, sourceRefs: [`src:${chat}#L1`], userId: "mei" });
  await remember(here, { spaceId: space, kind: "fact", subject: "值班", content: "两周一轮，小王要走", sourceRefs: [`src:${chat}#L1-L2`, `src:${doc}#L1`], userId: "mei" });
  await writePage(here, space, "duty", { meta: { title: "值班" }, body: `两周一轮，小王调走以后由小林接。[聊天](src:${chat}#L1-L2) [值班](src:${doc}#L1)\n\n周一上午交接。[值班](src:${doc}#L2)` });
  await finishedRun(here, { kind: "ask", user: "mei", title: "谁值班", input: {}, events: [["tool", { id: "t", name: "read_source", input: { source: chat }, output: await textOf(here, chat) }], ["text", { text: `小王说：${SECRET}` }]] });
  await pull(there, here);
  expect((await tablesWith(there, SECRET)).length).toBeGreaterThan(4);
  return { here, there, chat, doc };
}
const SECRET = "下个月要调去别的城市，先别告诉大家";
const status = async (app: App, id: string) => (await one<{ status: string }>(app.db, "select status from erasures where id = ?", id))?.status;
const clean = async (app: App) => { expect(await tablesWith(app, SECRET, ["erasure_held"])).toEqual([]); expect(filesWith(app, SECRET)).toEqual([]); };
const forget = (app: App, chat: string, now = false) => confirm(app, "mei", { scope: { kind: "chat", source: chat }, now });
/** Three in the morning, some days from now. */
const night = (n: number) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(clock(3, n)); };
const days = (n: number) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() + n * 86400_000); };

describe.skipIf(sqliteOnly("设备间拉取按 SQLite 文件打包、合并"))("删除跟着人的几台设备走", () => {
  it("另一台拉过来以后各自执行：范围、别再收、到点擦掉都一样；离线过了时间的，连上直接擦", async () => {
    const { here, there, chat } = await two();
    const e = await forget(here, chat);
    await goOn(here);
    await pull(there, here);
    await goOn(there);
    expect(await status(there, e.id)).toBe("hidden");
    expect(await one(there.db, "select erase_at from erasures where id = ?", e.id)).toEqual({ erase_at: e.eraseAt });
    await clean(there);
    // Wiped there at the same time as here; written again by the device it was deleted on, unless that one stays away.
    expect((await erasure(there, "mei", e.id)).receipt.received).toBe(true);
    expect((await all(there.db, "select 1 from erasure_held")).length).toBeGreaterThan(0);
    expect(await capture(there, "mei", "oc_a", [message("oc_a", "a9", "又来了一句", wang)])).toMatchObject({ written: [] });
    expect((await readPage(there, "personal-mei", "duty")).body).toBe((await readPage(here, "personal-mei", "duty")).body);
    const queued = async () => (await all(there.db, "select kind from runs where kind in ('wiki-write', 'memory-review') order by kind")).length;
    night(2);
    await goOn(there);
    expect(await status(there, e.id)).toBe("erased");
    expect(await tablesWith(there, SECRET)).toEqual([]);
    expect(await queued()).toBe(0);
    night(6);
    await goOn(there);
    expect(await queued()).toBe(2);
    vi.useRealTimers();

    const late = await two(), f = await forget(late.here, late.chat);
    await goOn(late.here);
    days(2);
    await goOn(late.here);
    await pull(late.there, late.here);
    await goOn(late.there);
    expect(await status(late.there, f.id)).toBe("erased");
    expect(await tablesWith(late.there, SECRET)).toEqual([]);
    expect(filesWith(late.there, SECRET)).toEqual([]);
    expect(await all(late.there.db, "select 1 from erasure_held")).toEqual([]);
  });

  it("一台反悔，另一台跟着恢复；反悔时另一台已经擦掉的，从反悔的那台拿回来", async () => {
    const { here, there, chat } = await two(), page = (await readPage(here, "personal-mei", "duty")).body;
    const e = await forget(here, chat);
    await goOn(here);
    await pull(there, here);
    await goOn(there);
    await undo(here, "mei", e.id);
    await pull(there, here);
    expect(await status(there, e.id)).toBe("restored");
    for (const app of [here, there]) {
      expect(await textOf(app, chat)).toContain(SECRET);
      expect((await readPage(app, "personal-mei", "duty")).body).toBe(page);
      expect(await all(app.db, "select 1 from memories where content like ?", `%${SECRET}%`)).toHaveLength(1);
      expect((await capture(app, "mei", "oc_a", [message("oc_a", "a8", "接着说", wang)])).written).toHaveLength(1);
    }

    const far = await two(), f = await forget(far.here, far.chat);
    await goOn(far.here);
    await pull(far.there, far.here);
    await goOn(far.there);
    await undo(far.there, "mei", f.id);
    days(2);
    await goOn(far.here);
    expect(await status(far.here, f.id)).toBe("erased");
    await pull(far.here, far.there);
    expect(await status(far.here, f.id)).toBe("restored");
    expect(await textOf(far.here, far.chat)).toContain(SECRET);
    expect((await readPage(far.here, "personal-mei", "duty")).body).toContain("小王调走以后");
    expect((await capture(far.here, "mei", "oc_a", [message("oc_a", "a8", "接着说", wang)])).written).toHaveLength(1);
  });

  it("点过“现在就擦”以后，另一台更早的反悔不算数，跟着擦掉", async () => {
    const { here, there, chat } = await two(), e = await forget(here, chat);
    await goOn(here);
    await pull(there, here);
    await goOn(there);
    await undo(there, "mei", e.id);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60_000);
    await eraseNow(here, "mei", e.id);
    await goOn(here);
    await pull(there, here);
    await goOn(there);
    expect(await status(there, e.id)).toBe("erased");
    expect(await tablesWith(there, SECRET)).toEqual([]);
    await pull(here, there);
    await goOn(here);
    expect(await status(here, e.id)).toBe("erased");
    expect(await tablesWith(here, SECRET)).toEqual([]);
  });

  it("两台各自删了同一份：一次反悔了，另一次还算数", async () => {
    const { here, there, chat } = await two(), a = await forget(here, chat), b = await forget(there, chat);
    await goOn(here);
    await goOn(there);
    await pull(here, there);
    await pull(there, here);
    await goOn(here);
    await goOn(there);
    for (const app of [here, there]) { expect([await status(app, a.id), await status(app, b.id)]).toEqual(["hidden", "hidden"]); await clean(app); }
    expect((await listBlocks(here, "mei", { limit: 10, offset: 0 })).total).toBe(1);
    await undo(here, "mei", a.id);
    await goOn(here);
    await clean(here);
    expect(await textOf(here, chat)).toBe("");
    await undo(here, "mei", b.id);
    expect(await textOf(here, chat)).toContain(SECRET);
    await pull(there, here);
    expect(await textOf(there, chat)).toContain(SECRET);
  });

  it("从还没听说这次删除的设备拉取：带来的记忆、页面、运行记录里都没有它，解除的“别再收”也同步", async () => {
    const { here, there, chat, doc } = await two();
    const e = await forget(here, chat, true);
    await goOn(here);
    // There it goes on: read, written about and cited again.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60_000);
    await remember(there, { spaceId: "personal-mei", kind: "fact", subject: "小王", content: `又记了一遍：${SECRET}`, sourceRefs: [`src:${chat}#L1`], userId: "mei" });
    await writePage(there, "personal-mei", "people/wang", { meta: { title: "小王" }, body: `他${SECRET}。[聊天](src:${chat}#L1)\n\n值班两周一轮。[值班](src:${doc}#L1)` });
    await finishedRun(there, { kind: "ask", user: "mei", title: "小王去哪", input: {}, events: [["tool", { id: "t", name: "read_source", input: { source: chat }, output: await textOf(there, chat) }], ["text", { text: SECRET }]] });
    await capture(there, "mei", "oc_a", [message("oc_a", "a3", `对，${SECRET}`, wang)]);
    await pull(here, there);
    await goOn(here);
    await clean(here);
    expect(await textOf(here, chat)).toBe("");
    expect((await readPage(here, "personal-mei", "people/wang")).body).toMatch(/正在重写[^]*值班两周一轮/);
    expect((await erasure(here, "mei", e.id)).items.filter((i) => i.kind === "page").map((i) => i.id).sort()).toEqual(["personal-mei/duty", "personal-mei/people/wang"]);

    await pull(there, here);
    await goOn(there);
    expect(await tablesWith(there, SECRET)).toEqual([]);
    await liftBlock(here, "mei", (await listBlocks(here, "mei", { limit: 10, offset: 0 })).items[0].id);
    await pull(there, here);
    expect((await listBlocks(there, "mei", { limit: 10, offset: 0 })).total).toBe(0);
  });

  it("这台已经重写好的，另一台直接拿来，不留两份", async () => {
    const { here, there, chat, doc } = await two(), e = await forget(here, chat, true);
    await goOn(here);
    const [old] = await all<{ id: string }>(here.db, "select id from memories where subject = '值班'"), page = await readPage(here, "personal-mei", "duty");
    await writePage(here, "personal-mei", "duty", { meta: page.meta, body: `值班两周一轮。[值班](src:${doc}#L1)\n\n周一上午交接。[值班](src:${doc}#L2)` });
    await supersede(here, old.id, { content: "值班两周一轮", sourceRefs: [`src:${doc}#L1`] });
    await goOn(here);
    expect(await erasure(here, "mei", e.id)).toMatchObject({ toRewrite: 0, rewritten: 2 });
    await pull(there, here);
    await goOn(there);
    expect(await tablesWith(there, SECRET)).toEqual([]);
    expect(await all(there.db, "select slug from pages order by slug")).toEqual([{ slug: "duty" }]);
    expect((await readPage(there, "personal-mei", "duty")).body).toBe((await readPage(here, "personal-mei", "duty")).body);
    expect(await all(there.db, "select content from memories where status = 'active'")).toEqual([{ content: "值班两周一轮" }]);
    expect(await erasure(there, "mei", e.id)).toMatchObject({ status: "erased", toRewrite: 0 });
  });

  it("还能反悔的时候又从没听说的设备拉过来：页面先不合并，反悔以后那边的内容完好地回来", async () => {
    const { here, there, chat } = await two(), e = await forget(here, chat);
    await goOn(here);
    const more = await remember(there, { spaceId: "personal-mei", kind: "fact", subject: "小王", content: `又记了一遍：${SECRET}`, sourceRefs: [`src:${chat}#L1`], userId: "mei" });
    await writePage(there, "personal-mei", "people/wang", { meta: { title: "小王" }, body: `他${SECRET}。[聊天](src:${chat}#L1)` });
    await pull(here, there);
    await goOn(here);
    await clean(here);
    await undo(here, "mei", e.id);
    await pull(there, here);
    expect(await one(there.db, "select content, status from memories where id = ?", more.id)).toEqual({ content: more.content, status: "active" });
    expect((await readPage(there, "personal-mei", "people/wang")).body).toContain(SECRET);
    await pull(here, there);
    for (const app of [here, there]) {
      expect(await textOf(app, chat)).toContain(SECRET);
      expect(await one(app.db, "select content, status from memories where id = ?", more.id)).toEqual({ content: more.content, status: "active" });
      expect((await readPage(app, "personal-mei", "people/wang")).body).toContain(SECRET);
    }
  });

  it("只删一条消息：对方那边回复里带的引文也遮住，别的行号不动", async () => {
    const here = await open(), there = await open();
    await member(there, "mei", "小梅");
    await capture(there, "mei", "oc_b", [message("oc_b", "b1", "体检结果出来了，有一项要复查", wang), message("oc_b", "b2", "那中午聊", mei)]);
    await pull(here, there);
    const chat = (await sourceId(here, "lark:oc_b"))!;
    await confirm(here, "mei", { scope: { kind: "messages", source: chat, messages: ["om_b1"] }, now: true });
    await goOn(here);
    await capture(there, "mei", "oc_b", [message("oc_b", "b3", "几点去复查", mei, { reply_to: "om_b1" })]);
    expect(await textOf(there, chat)).toContain("「体检结果出来了，有一项要复查」: 几点去复查");
    await pull(here, there);
    await goOn(here);
    expect((await textOf(here, chat)).split("\n")).toHaveLength(3);
    expect(await textOf(here, chat)).toContain("↩ 回复「这条内容已删除」: 几点去复查");
    expect(await tablesWith(here, "体检结果")).toEqual([]);
  });

  it("整库换成另一台的以后，这台删过的还是删掉的", async () => {
    const { here, there, chat } = await two();
    const e = await forget(here, chat, true);
    await goOn(here);
    const copy = await snapshot(there), home = here.home;
    apps.splice(apps.indexOf(here), 1);
    here.db.close();
    try { await overwriteLocal(home, copy); } finally { cleanupFetched(copy.dbDir); }
    const again = await testApp(home);
    apps.push(again);
    await goOn(again);
    expect(await status(again, e.id)).toBe("erased");
    expect(await tablesWith(again, SECRET)).toEqual([]);
    expect((await capture(again, "mei", "oc_a", [message("oc_a", "a9", "又来了一句", wang)])).written).toEqual([]);
  });
});
