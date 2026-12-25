import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../../src/core/app.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { setupLarkBot } from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { pollMembers } from "../../../../../src/adapters/channels/lark/lark-member-capture.ts";
import { pollLark, setChatSpace } from "../../../../../src/adapters/channels/lark/lark-personal.ts";
import { sourceMessages } from "../../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import * as mentions from "../../../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import * as watch from "../../../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { recover } from "../../../../../src/context/sources/filter/redo.ts";
import { checksOf, waiting } from "../../../../../src/kernel/identity/capture/checks.ts";
import { saveCaptureSetting } from "../../../../../src/kernel/identity/capture/rules.ts";
import * as events from "../../../../../src/kernel/channels/events.ts";
import { setChatCapture } from "../../../../../src/kernel/identity/connections/connections.ts";
import { scopesFor } from "../../../../../src/kernel/identity/features.ts";
import { storeConnection } from "../../../../../src/kernel/identity/vault.ts";
import * as rules from "../../../../../src/loops/rules/engine.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";
import { addFilter, salary } from "../../../../context/sources/filter/fixture.ts";

let app: App;
let filter: ReturnType<typeof addFilter>;
let messages: Record<string, unknown>[];
let n: number;
/** 规则、“有人找你”、关注各拿到了什么。 */
let got: { rules: string[]; mentions: string[]; watch: string[] };
const CHAT = "oc_group";

const say = (sender: string, content: string, extra: Record<string, unknown> = {}) => {
  const id = `om_${++n}`;
  messages.push({ message_id: id, chat_id: CHAT, msg_type: "text", content, create_time: String(Date.now() - 600_000 + n * 1000), sender: { id: `ou_${sender}`, name: sender }, ...extra });
  return id;
};
const text = async (space = "personal") => (await one<{ text: string }>(app.db, "select text from sources where uri = ? and space_id = ? and deleted_at is null", `lark:${CHAT}`, space))?.text ?? "";
const id = async (space = "personal") => (await one<{ id: string }>(app.db, "select id from sources where uri = ? and space_id = ?", `lark:${CHAT}`, space))!.id;
const row = async (message: string) => (await one<{ content: string }>(app.db, "select content from lark_messages where message_id = ?", message))?.content;

async function connect(user: string) {
  await createUser(app, { id: user, name: user });
  await linkIdentity(app, user, "lark", `ou_${user}`, { appId: "cli_omem" });
  await storeConnection(app, { userId: user, provider: "lark", accountId: `on_${user}`, accountName: user, scopes: scopesFor("lark", ["messages"]), accessToken: "at", refreshToken: "rt", expiresIn: 7200, refreshExpiresIn: 604800 });
  await setChatCapture(app, user, { group: true, policies: { group: "ingest" } });
}

beforeEach(async () => {
  app = await testApp();
  const cfg = testLarkConfig(app);
  Object.assign(cfg, { appId: "cli_omem", ownerOpenId: "ou_owner" });
  cfg.capture = { ...cfg.capture, mode: "all", attachments: false, docs: false, calendar: false, minutes: false, backfill: { days: 0, policies: [], pagesPerMinute: 60, concurrency: 4 } };
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  [messages, n, got] = [[], 0, { rules: [], mentions: [], watch: [] }];
  filter = addFilter(app, {}, { on: "all", before: true });
  vi.spyOn(events, "emitChannelEvents").mockImplementation(async (_app, list) => { for (const e of list) if (e.message) got.rules.push(e.message.text!); return undefined as never; });
  vi.spyOn(rules, "dispatchRuleEvent").mockImplementation(async (_app, e) => { got.rules.push(e.message!.text!); return undefined as never; });
  vi.spyOn(mentions, "queueMention").mockImplementation(async (_app, _chat, list) => { got.mentions.push(...list.map((m) => String(m.content))); return null; });
  vi.spyOn(watch, "routeWatchedMessages").mockImplementation(async (_app, _chat, _name, list) => { got.watch.push(...list.map((m) => m.text)); return 0; });
  setLarkCliForTests(async (args) => {
    if (args[0] === "auth") return { data: { identities: { user: { openId: "ou_owner" } } } };
    if (args.includes("+chat-list")) return { data: { chats: [{ chat_id: CHAT, name: "项目 A 群", chat_mode: "group" }] } };
    if (args.includes("+chat-messages-list")) {
      const time = (flag: string) => Date.parse(args[args.indexOf(flag) + 1]);
      return { data: { messages: messages.filter((m) => Number(m.create_time) >= time("--start") - 1000 && Number(m.create_time) <= time("--end") + 1000), has_more: false } };
    }
    if (args.includes("+messages-mget")) { const ids = args[args.indexOf("--message-ids") + 1].split(","); return { data: { messages: messages.filter((m) => ids.includes(String(m.message_id))) } }; }
    return { data: { items: [], results: [], messages: [], has_more: false } };
  });
});
afterEach(() => { filter.stop(); vi.restoreAllMocks(); setLarkCliForTests(null); app.db.close(); });

it("材料、逐条消息、规则和“有人找你”拿到的是同一个结果；不收的哪里都没有", async () => {
  filter.stop();
  filter = addFilter(app, { check: (i) => (i.text.includes("别存") ? { keep: "skip", reason: "写着别存" } : salary(i)) }, { on: "all", before: true });
  const paid = say("小王", "月薪 30000"), gone = say("小王", "别存这句"), plain = say("小林", "收到", { parent_id: paid });
  await pollLark(app);
  const masked = "月薪 ［已隐去：薪资］";
  expect((await text()).split("\n").map((l) => l.replace(/^\[[^\]]*\] /, ""))).toEqual([`小王: ${masked} (${paid})`, `小林 ↩ 回复 小王「${masked}」: 收到 (${plain})`]);
  expect([await row(paid), await row(gone), await row(plain)]).toEqual([masked, undefined, "收到"]);
  for (const list of [got.rules, got.mentions, got.watch]) expect(list).toEqual([masked, "收到"]);
  expect(JSON.stringify(await all(app.db, "select * from lark_messages"))).not.toContain("30000");
  expect((await checksOf(app, "owner", { limit: 10 })).map((r) => [r.messageId, r.checks.map((c) => [c.result, c.hits, c.reason])]).sort()).toEqual([[gone, [["skip", undefined, "写着别存"]]], [paid, [["mask", 1, "提到薪资"]]]].sort());
  expect(JSON.stringify(await all(app.db, "select * from material_decisions"))).not.toMatch(/30000|别存这句/);
});

it("中途没响应：这个群停住，读取位置不动；恢复后从原来的地方补齐，不漏不重", async () => {
  say("小王", "第一句");
  await pollLark(app);
  filter.state.fails = new Error("坏了");
  say("小王", "月薪 30000");
  await pollLark(app);
  say("小林", "第三句");
  await pollLark(app);
  expect((await text()).split("\n")).toHaveLength(1);
  expect(await row("om_2")).toBeUndefined();
  expect(got.rules).toEqual(["第一句"]);
  filter.state.fails = null;
  await recover(app);
  await pollLark(app);
  await pollLark(app);
  expect((await text()).split("\n").map((l) => /\((\w+)\)$/.exec(l)![1])).toEqual(["om_1", "om_2", "om_3"]);
  expect(got.rules).toEqual(["第一句", "月薪 ［已隐去：薪资］", "第三句"]);
  expect(await waiting(app)).toEqual([]);
});

it("设成先收下：先原样进来，恢复后补上", async () => {
  app.config.materials.filters[filter.key].onError = "pass";
  filter.state.fails = new Error("坏了");
  const paid = say("小王", "月薪 30000");
  await pollLark(app);
  expect(await text()).toContain("30000");
  filter.state.fails = null;
  await recover(app);
  expect(await text()).toContain(`月薪 ［已隐去：薪资］ (${paid})`);
  expect(await row(paid)).toBe("月薪 ［已隐去：薪资］");
  expect(await waiting(app)).toEqual([]);
});

it("几个人的副本要求不同：打码记在各自那份上，还有人能看原文时共用的那一行才留原文", async () => {
  await connect("ann");
  await connect("bob");
  const { chooseFilter } = await import("../../../../../src/kernel/identity/capture/filters.ts");
  app.config.materials.filters[filter.key].on = "off";
  await chooseFilter(app, "ann", filter.key, { on: true, before: true });
  const cfg = testLarkConfig(app);
  cfg.capture = { ...cfg.capture, mode: "off" };
  await saveCaptureSetting(app, "bob", "lark", { kind: "chat", target: CHAT, collect: "skip" });
  const paid = say("小王", "月薪 30000");
  await pollMembers(app);
  const shown = async (space: string) => (await sourceMessages(app, await id(space))).messages.map((m) => m.content);
  expect([await row(paid), await shown("personal-ann")]).toEqual(["月薪 ［已隐去：薪资］", ["月薪 ［已隐去：薪资］"]]);
  await saveCaptureSetting(app, "bob", "lark", { kind: "chat", target: CHAT, collect: "ingest" });
  await pollMembers(app);
  expect([await row(paid), await shown("personal-ann"), await shown("personal-bob")]).toEqual(["月薪 30000", ["月薪 ［已隐去：薪资］"], ["月薪 30000"]]);
  expect([(await text("personal-ann")).includes("30000"), (await text("personal-bob")).includes("30000")]).toEqual([false, true]);
  // 后来的消息小安再读一遍，共用的那一行不会被她的盖掉。
  await run(app.db, "delete from kv where key like 'lark_member_cursor:ann:%'");
  await pollMembers(app);
  expect([await row(paid), await shown("personal-ann")]).toEqual(["月薪 30000", ["月薪 ［已隐去：薪资］"]]);
});

it("单独设过、规则说过的，插件改不了；强制的可以更严", async () => {
  filter.stop();
  filter = addFilter(app, { check: () => ({ keep: "skip", scope: "private" }) });
  await saveCaptureSetting(app, "owner", "lark", { kind: "chat", target: CHAT, collect: "ingest", scope: "mine" });
  say("小王", "一句话");
  await pollLark(app);
  expect(await text()).toContain("一句话");
  app.config.materials.filters[filter.key].force = true;
  say("小王", "第二句");
  await pollLark(app);
  expect(await text()).not.toContain("第二句");
});

it("插件说仅私下：整个会话跟着变，以后别的消息也不会把它放开", async () => {
  filter.stop();
  filter = addFilter(app, { check: (i) => (i.text.includes("绩效") ? { scope: "private" } : {}) });
  say("小王", "聊聊绩效");
  await pollLark(app);
  const visibility = async () => (await one<{ visibility: string; meta: string }>(app.db, "select visibility, meta from sources where id = ?", await id()))!;
  expect(await visibility()).toMatchObject({ visibility: "private", meta: expect.stringContaining('"captureScope":"private"') });
  say("小王", "吃饭去");
  await pollLark(app);
  expect(await visibility()).toMatchObject({ visibility: "private", meta: expect.stringContaining('"captureScope":"private"') });
});

// ---- 机器人在的群 ----

async function withBot(work: (send: (content: string) => Promise<string>, readable: Set<string>) => Promise<void>) {
  const readable = new Set<string>(), sent = new Map<string, string>();
  const client: any = new Proxy(() => {}, {
    get: (_, key) => (key === "then" ? undefined : key === "request" ? async (r: { url: string }) => {
      const m = /messages\/(\w+)$/.exec(r.url)?.[1];
      if (!m) return { bot: { open_id: "ou_omem" }, data: {} };
      return readable.has(m) ? { data: { items: [{ message_id: m, chat_id: CHAT, msg_type: "text", create_time: String(Date.now()), sender: { id: "ou_wang", sender_type: "user" }, body: { content: JSON.stringify({ text: sent.get(m) }) } }] } } : { data: { items: [] } };
    } : client),
    apply: () => Promise.resolve({ code: 0, bot: { open_id: "ou_omem" }, data: { name: "项目 A 群", user: { name: "小王" } } }),
  });
  const bot = await setupLarkBot(app, "main", client);
  try {
    await work(async (content) => {
      const message_id = `om_b${++n}`;
      sent.set(message_id, content);
      await bot.message({ sender: { sender_type: "user", sender_id: { open_id: "ou_wang" } }, message: { message_id, chat_id: CHAT, chat_type: "group", message_type: "text", create_time: String(Date.now()), content: JSON.stringify({ text: content }), mentions: [] } });
      await bot.settled();
      return message_id;
    }, readable);
  } finally { bot.stop(); }
}

it("机器人实时收到的也一样；绑到团队空间的群，团队那份直接是打过码的", async () => {
  await setChatSpace(app, CHAT, "team");
  app.config.materials.filters[filter.key].before = false;
  await withBot(async (send) => {
    const paid = await send("月薪 30000");
    const masked = "月薪 ［已隐去：薪资］";
    expect(await text("team")).toContain(`${masked} (${paid})`);
    expect(await row(paid)).toBe(masked);
    await vi.waitFor(() => { for (const list of [got.rules, got.mentions, got.watch]) expect(list).toEqual([masked]); });
  });
});

it("机器人收到时没响应：记编号，恢复后按编号重读，规则也补上；读不回来的说一声", async () => {
  await withBot(async (send, readable) => {
    filter.state.fails = new Error("坏了");
    const back = await send("月薪 30000"), lost = await send("撤不回来的一句");
    readable.add(back);
    expect(await text()).toBe("");
    expect(got).toEqual({ rules: [], mentions: [], watch: [] });
    expect((await waiting(app)).filter((w) => w.kind === "heard").map((w) => w.messageId).sort()).toEqual([back, lost].sort());
    expect(JSON.stringify(await all(app.db, "select * from material_decisions"))).not.toContain("30000");
    await recover(app);
    expect(await text()).toBe("");
    filter.state.fails = null;
    await recover(app);
    expect((await text()).split("\n")).toHaveLength(1);
    expect(await text()).toContain(`月薪 ［已隐去：薪资］ (${back})`);
    expect(got.rules).toEqual(["月薪 ［已隐去：薪资］"]);
    expect(await waiting(app)).toEqual([]);
    expect((await one<{ title: string }>(app.db, "select title from notifications where title like '%没有采集%'"))?.title).toContain("1 条消息");
    await recover(app);
    expect((await text()).split("\n")).toHaveLength(1);
  });
});

it("什么都没打开：和原来一字不差，读一个群不多查一次库", async () => {
  filter.stop();
  app.config.materials.filters = {};
  say("小王", "第一句");
  await pollLark(app);
  const statements = async () => { say("小王", "再来一句"); const spy = vi.spyOn(app.db, "prepare"); await pollLark(app); const list = spy.mock.calls.map((c) => c[0]); spy.mockRestore(); return list; };
  await statements();
  const list = await statements();
  expect(list.filter((sql) => /material_decisions|copy_of (is not null|=)|material_holds|from users where settings/.test(sql))).toEqual([]);
  expect((await one<{ n: number }>(app.db, "select count(*) n from lark_message_lines where redactions is not null"))!.n).toBe(0);
  say("小王", "密码：Pr0d-9988");
  await pollLark(app);
  expect(await text()).toContain("密码：Pr0d-9988");
  expect((await one<{ meta: string }>(app.db, "select meta from sources where id = ?", await id()))!.meta).toContain('"labels":["含账号或密钥"]');
});
