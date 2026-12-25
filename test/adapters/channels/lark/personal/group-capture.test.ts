import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../../src/core/app.ts";
import { one, run } from "../../../../../src/core/db.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { listRuns } from "../../../../../src/kernel/agent/run/runs.ts";
import { chatContext } from "../../../../../src/adapters/channels/lark/bot/lark-bots.ts";
import { setupLarkBot } from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { readChatHistory } from "../../../../../src/adapters/channels/lark/bot/lark-bot-history.ts";
import { saveCaptureRule } from "../../../../../src/kernel/identity/capture/rules.ts";
import { setCapturePolicy, setChatSpace } from "../../../../../src/adapters/channels/lark/lark-personal.ts";
import * as mentions from "../../../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import * as watch from "../../../../../src/adapters/channels/lark/messages/lark-watch.ts";
import * as rules from "../../../../../src/loops/rules/engine.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";

let app: App;
let bot: Awaited<ReturnType<typeof setupLarkBot>>;
let n: number;
/** The images and files the bot downloaded. */
let downloads: string[];
const seen = { rules: [] as string[], watch: [] as string[], mentions: [] as string[] };

/** One group message as the bot's event brings it. */
async function hear(text: string, o: { sender?: string; at?: string; topic?: string; root?: string; image?: string } = {}) {
  const id = `om_${++n}`;
  await bot.message({ sender: { sender_type: "user", sender_id: { open_id: o.sender ?? "ou_wang" } }, message: {
    message_id: id, chat_id: "oc_team", chat_type: "group", message_type: o.image ? "image" : "text", create_time: String(Date.now()),
    content: JSON.stringify(o.image ? { image_key: o.image } : { text: o.at ? `@_user_1 ${text}` : text }), ...(o.topic ? { thread_id: o.topic, root_id: o.root, parent_id: o.root } : {}),
    mentions: o.at ? [{ key: "@_user_1", name: "某人", id: { open_id: o.at } }] : [],
  } });
  await bot.settled();
  return id;
}
const stored = async (id: string) => !!await one(app.db, "select 1 from lark_messages where message_id = ?", id);
/** How many times the group was handed to 整理 since the last look. */
async function digests() {
  const found = (await listRuns(app, { kind: "ingest" })).length;
  await run(app.db, "delete from runs");
  return found;
}

beforeEach(async () => {
  app = await testApp();
  Object.assign(testLarkConfig(app), { appId: "cli_omem", ownerOpenId: "ou_owner" });
  setLarkCliForTests(async () => ({ data: {} }));
  const client: any = new Proxy(() => {}, {
    get: (_, key) => (key === "then" ? undefined : client),
    apply: (_target, _this, [call]) => (call?.path?.file_key && downloads.push(call.path.file_key), Promise.resolve({ code: 0, bot: { open_id: "ou_omem" }, data: { name: "项目 A 群", user: { name: "小王" } }, writeFile: async (file: string) => (await import("node:fs/promises")).writeFile(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) })),
  });
  downloads = [];
  bot = await setupLarkBot(app, "main", client);
  [n, seen.rules, seen.watch, seen.mentions] = [0, [], [], []];
  vi.spyOn(rules, "dispatchRuleEvent").mockImplementation(async (_app, e) => { seen.rules.push(e.message!.id!); return undefined as never; });
  vi.spyOn(watch, "routeWatchedMessages").mockImplementation(async (_app, _chat, _name, m) => { seen.watch.push(...m.map((x) => x.id)); return 0; });
  vi.spyOn(mentions, "queueMention").mockImplementation(async (_app, _chat, m) => { seen.mentions.push(...m.map((x) => x.message_id)); return null; });
});
afterEach(() => { vi.restoreAllMocks(); bot.stop(); setLarkCliForTests(null); app.db.close(); });

it("默认“与我有关时整理”：无关的只存；本人说话、被 @、他开的或参与的话题有新消息才整理", async () => {
  expect(await stored(await hear("周会改到周三"))).toBe(true);
  expect(await digests()).toBe(0);
  await hear("进度如何", { at: "ou_owner" });
  expect(await digests()).toBe(1);
  const root = await hear("我来改", { sender: "ou_owner" });
  expect(await digests()).toBe(1);
  await hear("改完了吗", { topic: "omt_1", root });
  expect(await digests()).toBe(1);
  const other = await hear("另一件事");
  await hear("接着说", { topic: "omt_2", root: other });
  expect(await digests()).toBe(0);
  await hear("我看看", { topic: "omt_2", root: other, sender: "ou_owner" });
  await digests();
  await hear("好的", { topic: "omt_2", root: other });
  expect(await digests()).toBe(1);
  expect(JSON.parse((await one<{ meta: string }>(app.db, "select meta from sources where uri = 'lark:oc_team'"))!.meta)).toMatchObject({ chatMode: "group", chatKind: "group" });
});

it("设成只保存：存下来，不排整理，规则和关注照常收到", async () => {
  await setCapturePolicy(app, "oc_team", "store");
  const id = await hear("进度如何", { at: "ou_owner" });
  expect(await stored(id)).toBe(true);
  expect(await digests()).toBe(0);
  await expect.poll(() => seen).toEqual({ rules: [id], watch: [id], mentions: [id] });
});

it("设成不读取：不落库，也不下载图片，规则和关注照常收到", async () => {
  await setCapturePolicy(app, "oc_team", "skip");
  const id = await hear("进度如何", { at: "ou_owner" });
  const image = await hear("", { image: "img_1" });
  expect([await stored(id), await stored(image)]).toEqual([false, false]);
  expect(downloads).toEqual([]);
  expect(await one(app.db, "select 1 from sources where uri like 'lark:oc_team%'")).toBeUndefined();
  expect(await chatContext(app, "oc_team")).toBe("");
  expect(await digests()).toBe(0);
  await expect.poll(() => seen).toEqual({ rules: [id], watch: [id], mentions: [] });
  // The owner's own words there still settle the drafts waiting on them.
  const own = await hear("我来回", { sender: "ou_owner" });
  expect(seen.mentions).toEqual([own]);
});

it("群聊按类型不读取时，@ 本人的那条照样收下并整理", async () => {
  const cfg = testLarkConfig(app);
  cfg.capture = { ...cfg.capture, policies: { ...cfg.capture.policies, group: "skip" } };
  expect(await stored(await hear("周会改到周三"))).toBe(false);
  const id = await hear("进度如何", { at: "ou_owner" });
  expect(await stored(id)).toBe(true);
  expect(await digests()).toBe(1);
  expect(seen.mentions).toEqual([id]);
});

it("绑定到团队空间的群照旧整群收下并整理；绑到个人空间的不算", async () => {
  await createSpace(app, { id: "project-a", name: "项目 A" });
  await setChatSpace(app, "oc_team", "project-a");
  await hear("周会改到周三");
  expect(await digests()).toBe(1);
  await setChatSpace(app, "oc_team", "personal");
  await hear("地点不变");
  expect(await digests()).toBe(0);
});

it("只存的群里，图片照样存成材料，有人问起时读得到，但不排整理", async () => {
  await setCapturePolicy(app, "oc_team", "store");
  const id = await hear("", { image: "img_1" });
  const kept = async () => JSON.parse((await one<{ resources: string }>(app.db, "select resources from lark_messages where message_id = ?", id))?.resources ?? "{}").img_1;
  await expect.poll(async () => (await kept())?.sourceId).toBeTruthy();
  expect(await digests()).toBe(0);
});

it("本人的规则在机器人的群里只管存不存：含词的不落库，规则和关注照常收到；群里问起时读得到但不记进材料", async () => {
  await saveCaptureRule(app, "owner", { name: "不收薪资", conditions: { field: "text", op: "contains", value: "薪资" }, collect: "skip" });
  await saveCaptureRule(app, "owner", { name: "项目群仅私下", conditions: { field: "name", op: "contains", value: "项目 A" }, scope: "private" });
  const secret = await hear("薪资明细见附件", { at: "ou_owner" });
  const plain = await hear("周会改到周三");
  expect([await stored(secret), await stored(plain)]).toEqual([false, true]);
  await expect.poll(() => seen).toEqual({ rules: [secret, plain], watch: [secret, plain], mentions: [plain] });
  const kept = (await one<{ id: string; text: string; visibility: string }>(app.db, "select id, text, visibility from sources where uri = 'lark:oc_team'"))!;
  expect(kept).toMatchObject({ visibility: "private", text: expect.not.stringContaining("薪资") });
  const item = (id: string, text: string) => ({ message_id: id, msg_type: "text", create_time: String(Date.now()), sender: { id: "ou_wang", id_type: "open_id" }, body: { content: JSON.stringify({ text }) } });
  const page = await readChatHistory(app, { im: { message: { list: async () => ({ code: 0, data: { items: [item(secret, "薪资明细见附件"), item("om_older", "更早的一条")] } }) } } }, { chatId: "oc_team" });
  expect(page.lines.map((l) => [l.line === null, l.text.includes("薪资")])).toEqual([[false, false], [true, true]]);
  expect(await stored(secret)).toBe(false);
});
