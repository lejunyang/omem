import { seqMap } from "../../../../../src/core/seq.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../../src/core/app.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { listRuns } from "../../../../../src/kernel/agent/run/runs.ts";
import { setChatCapture } from "../../../../../src/kernel/identity/connections/connections.ts";
import { scopesFor } from "../../../../../src/kernel/identity/features.ts";
import { storeConnection } from "../../../../../src/kernel/identity/vault.ts";
import { notKept, orderCaptureRules, pruneNotKept, saveCaptureRule, saveCaptureSetting, type CaptureCondition } from "../../../../../src/kernel/identity/capture/rules.ts";
import { saveContext } from "../../../../../src/loops/intake/listen.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { captureForMember, pollMembers } from "../../../../../src/adapters/channels/lark/lark-member-capture.ts";
import { backfillTick, pollLark, requestBackfill } from "../../../../../src/adapters/channels/lark/lark-personal.ts";
import * as mentions from "../../../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import * as watch from "../../../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { cursor } from "../../../../../src/adapters/channels/lark/personal/messages.ts";
import { capturePolicyFor } from "../../../../../src/adapters/channels/lark/personal/chats.ts";
import * as channelEvents from "../../../../../src/kernel/channels/events.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";

type Chat = { chat_id: string; name: string; chat_mode: string; p2p_target_type?: string; p2p_target_id?: string; muted?: boolean; external?: boolean };
const GROUP: Chat = { chat_id: "oc_group", name: "项目 A 群", chat_mode: "group" };
const DUTY: Chat = { chat_id: "oc_duty", name: "值班群", chat_mode: "group", muted: true };
const CHAT: Chat = { chat_id: "oc_chat", name: "闲聊群", chat_mode: "group", muted: true };
const DM: Chat = { chat_id: "oc_dm", name: "小王", chat_mode: "p2p", p2p_target_type: "user", p2p_target_id: "ou_wang" };

let app: App;
let chats: Chat[];
let messages: Record<string, Record<string, unknown>[]>;
/** Every request for a chat's messages: whose login, the chat, and the time asked for. */
let asked: { who: string; chat: string; from: number; to: number }[];
let events: Record<string, unknown>[];
let commands: string[];
let n: number;
let pageSize: number;

const say = (chat: string, sender: string, text: string, extra: Record<string, unknown> = {}) => {
  const id = `om_${++n}`;
  (messages[chat] ??= []).push({ message_id: id, chat_id: chat, msg_type: "text", content: text, create_time: String(Date.now() - 600_000 + n * 1000), sender: { id: `ou_${sender}`, name: sender }, ...extra });
  return id;
};
const at = (...ids: string[]) => ({ mentions: ids.map((id) => ({ id, name: id })) });
const source = (chat: string, space: string) => one<{ id: string; text: string; visibility: string }>(app.db, "select id, text, visibility from sources where uri = ? and space_id = ? and deleted_at is null", `lark:${chat}`, space);
const digested = async () => new Set((await listRuns(app, { kind: "ingest" })).flatMap((r) => (r.input as { sourceIds: string[] }).sourceIds));
const read = (who = "ann") => asked.filter((a) => a.who === who).map((a) => a.chat);
const rule = (user: string, name: string, conditions: CaptureCondition, does: { collect?: "skip" | "store" | "involved" | "ingest"; scope?: "private" | "mine" | "shared" }) => saveCaptureRule(app, user, { name, conditions, ...does });
const stored = async (id: string) => !!await one(app.db, "select 1 from lark_messages where message_id = ?", id);
const MUTED = { field: "muted", op: "is", value: true } as const;

async function connect(id: string, name: string) {
  await createUser(app, { id, name });
  await linkIdentity(app, id, "lark", `ou_${id}`, { appId: "cli_omem" });
  await storeConnection(app, { userId: id, provider: "lark", accountId: `on_${id}`, accountName: name, scopes: scopesFor("lark", ["messages", "messages-p2p", "calendar"]), accessToken: `at_${id}`, refreshToken: "rt", expiresIn: 7200, refreshExpiresIn: 604800 });
  await setChatCapture(app, id, { group: true, p2p: true, policies: { group: "ingest" } });
}

beforeEach(async () => {
  app = await testApp();
  const cfg = testLarkConfig(app);
  Object.assign(cfg, { appId: "cli_omem", ownerOpenId: "ou_owner" });
  cfg.capture = { ...cfg.capture, mode: "all", attachments: false, docs: false, calendar: false, minutes: false, backfill: { days: 0, policies: [], pagesPerMinute: 60, concurrency: 4 } };
  await run(app.db, "insert into kv(key, value) values('lark_bot_open_id', 'ou_omem')");
  await connect("ann", "小安");
  pageSize = Infinity;
  [chats, messages, asked, events, commands, n] = [[], {}, [], [], [], 0];
  setLarkCliForTests(async (args, _cwd, who) => {
    commands.push(args.slice(0, 2).join(" "));
    if (args[0] === "auth") return { data: { identities: { user: { openId: "ou_owner" } } } };
    if (args.includes("+chat-list")) {
      const types = args[args.indexOf("--types") + 1].split(",");
      return { data: { chats: chats.filter((c) => types.includes(c.chat_mode === "p2p" ? "p2p" : "group") && !(args.includes("--exclude-muted") && c.muted)) } };
    }
    if (args.includes("+chat-messages-list")) {
      const chat = args[args.indexOf("--chat-id") + 1], time = (flag: string) => Date.parse(args[args.indexOf(flag) + 1]);
      asked.push({ who: who ?? "owner", chat, from: time("--start"), to: time("--end") });
      const said = (messages[chat] ?? []).filter((m) => Number(m.create_time) >= time("--start") - 1000 && Number(m.create_time) <= time("--end") + 1000);
      const from = args.includes("--page-token") ? Number(args[args.indexOf("--page-token") + 1]) : 0;
      const end = from + pageSize;
      const rows = args.includes("desc") ? [...said].reverse() : said;
      return { data: { messages: rows.slice(from, end), has_more: end < rows.length, page_token: String(end) } };
    }
    if (args.includes("+messages-search")) return { data: { messages: Object.values(messages).flat().filter((m) => JSON.stringify(m.mentions ?? "").includes("ou_owner")), has_more: false } };
    if (args.includes("+messages-mget")) {
      const ids = args[args.indexOf("--message-ids") + 1].split(",");
      return { data: { messages: Object.values(messages).flat().filter((m) => ids.includes(String(m.message_id))) } };
    }
    if (args.includes("+agenda")) return { data: { events } };
    return { data: { items: [], results: [], messages: [], has_more: false } };
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); setLarkCliForTests(null); app.db.close(); });

it.each(["owner", "ann"])("%s 的飞书采集在空轮后保留游标，同一毫秒跨页到达的消息只处理一次", async (user) => {
  chats = [GROUP];
  pageSize = 1;
  const dispatched: string[] = [];
  vi.spyOn(channelEvents, "emitChannelEvents").mockImplementation(async (_app, batch) => {
    dispatched.push(...batch.flatMap((e) => e.message?.id ?? []));
  });
  const poll = async () => user === "owner" ? (await pollLark(app)).messages : captureForMember(app, user);
  const position = async () => user === "owner" ? cursor(app, GROUP.chat_id)
    : JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key = ?", `lark_member_cursor:${user}:${GROUP.chat_id}`))!.value);
  const time = Date.now() - 600_000;
  const first = say(GROUP.chat_id, "小王", "接口已改", { create_time: String(time) });
  expect(await poll()).toBe(1);
  expect(await poll()).toBe(0);
  expect(await poll()).toBe(0);
  const second = say(GROUP.chat_id, "小林", "等联调", { create_time: String(time) });
  expect(await poll()).toBe(1);
  expect(await position()).toMatchObject({ lastTime: time, lastIds: [first, second] });
  expect(await poll()).toBe(0);
  const next = say(GROUP.chat_id, "小林", "已联调", { create_time: String(time + 1) });
  expect(await poll()).toBe(1);
  expect(await position()).toMatchObject({ lastTime: time + 1, lastIds: [next] });
  if (user === "owner") expect(dispatched).toEqual([first, second, next]);
});

it("设“不收”的群不向飞书要它的消息；记下是哪个会话、哪条规则，不记内容", async () => {
  chats = [GROUP, DM];
  say("oc_group", "小王", "方案定了");
  await saveCaptureSetting(app, "ann", "lark", { kind: "chat", target: "oc_group", collect: "skip" });
  const r = await rule("ann", "和小王的单聊", { field: "peer", op: "equals", value: "小王" }, { collect: "skip" });
  await pollMembers(app);
  await pollMembers(app);
  expect(read()).toEqual([]);
  expect(await source("oc_group", "personal-ann")).toBeUndefined();
  const rows = await notKept(app, "ann", "lark", { limit: 10 });
  expect(rows.map(({ target, messageId, name, by, rule }) => ({ target, messageId, name, by, rule })).sort((a, b) => a.target.localeCompare(b.target))).toEqual([
    { target: "oc_dm", messageId: "", name: "小王", by: "rule", rule: r.id },
    { target: "oc_group", messageId: "", name: "项目 A 群", by: "setting", rule: null },
  ]);
  expect(JSON.stringify(await all(app.db, "select * from material_decisions"))).not.toContain("方案定了");
});

it("免打扰的群不收，但名字带“值班”的照收；顺序换了结果跟着换", async () => {
  chats = [DUTY, CHAT];
  say("oc_duty", "小王", "有报警");
  const duty = await rule("ann", "值班的照收", { field: "name", op: "contains", value: "值班" }, { collect: "ingest" });
  const muted = await rule("ann", "免打扰的不收", MUTED, { collect: "skip" });
  await pollMembers(app);
  expect(read()).toEqual(["oc_duty"]);
  expect(await digested()).toEqual(new Set([(await source("oc_duty", "personal-ann"))!.id]));
  await orderCaptureRules(app, "ann", [muted.id, duty.id]);
  asked = [];
  await pollMembers(app);
  expect(read()).toEqual([]);
});

it("含某个词的消息三处都没有，被引用时也不带出来；同群另一位成员那份照旧", async () => {
  await connect("bob", "小波");
  chats = [GROUP];
  await saveContext(app, { kind: "place", userId: "ann", name: "小安关注的群", chats: ["oc_group"], knobs: { reply: "none" } });
  await rule("ann", "不收薪资", { field: "text", op: "contains", value: "薪资" }, { collect: "skip" });
  await rule("ann", "不收小李说的", { field: "sender", op: "equals", value: "小李" }, { collect: "skip" });
  const secret = say("oc_group", "小王", "薪资明细见附件"), li = say("oc_group", "小李", "随便说说");
  const plain = say("oc_group", "小王", "周会改到周三", { parent_id: secret });
  const heard: string[] = [];
  vi.spyOn(watch, "routeWatchedMessages").mockImplementation(async (_app, _chat, _name, m) => { heard.push(...m.map((x) => x.id)); return 0; });
  await captureForMember(app, "ann");
  expect(await seqMap([secret, li, plain], stored)).toEqual([false, false, true]);
  expect((await source("oc_group", "personal-ann"))!.text).toContain("周会改到周三");
  expect((await all<{ text: string }>(app.db, "select text from sources")).map((s) => s.text).join("\n")).not.toMatch(/薪资|随便说说/);
  expect(heard).toEqual([plain]);
  expect((await notKept(app, "ann", "lark", { limit: 10 })).map((r) => r.messageId).sort()).toEqual([secret, li].sort());

  await captureForMember(app, "bob");
  expect((await source("oc_group", "personal-bob"))!.text).toContain("薪资明细见附件");
  // The row is there for his copy now: her next message quoting it still leaves it out.
  say("oc_group", "小王", "接上一条", { parent_id: secret });
  await captureForMember(app, "ann");
  expect((await source("oc_group", "personal-ann"))!.text).toContain("接上一条");
  expect((await source("oc_group", "personal-ann"))!.text).not.toContain("薪资");
});

it("单独设的先于规则，规则先于默认；只填一个旋钮的规则不影响另一个", async () => {
  chats = [GROUP, DM];
  say("oc_group", "小王", "方案");
  say("oc_dm", "小王", "私下说");
  await rule("ann", "都只存", { field: "kind", op: "in", value: ["group", "p2p"] }, { collect: "store" });
  await rule("ann", "单聊仅私下", { field: "kind", op: "equals", value: "p2p" }, { scope: "private" });
  await saveCaptureSetting(app, "ann", "lark", { kind: "chat", target: "oc_group", collect: "ingest" });
  await pollMembers(app);
  expect(await digested()).toEqual(new Set([(await source("oc_group", "personal-ann"))!.id]));
  expect([(await source("oc_group", "personal-ann"))!.visibility, (await source("oc_dm", "personal-ann"))!.visibility]).toEqual(["space", "private"]);
  // Taken back, the chat goes by the rules again.
  await saveCaptureSetting(app, "ann", "lark", { kind: "chat", target: "oc_group", collect: null });
  expect(await capturePolicyFor(app, { chatId: "oc_group", name: "项目 A 群", kind: "group", muted: false }, "ann")).toBe("store");
});

it("一位成员的规则不影响别的成员和本人", async () => {
  await connect("bob", "小波");
  chats = [GROUP];
  say("oc_group", "owner", "我来看");
  await rule("ann", "群都不收", { field: "kind", op: "equals", value: "group" }, { collect: "skip" });
  await pollMembers(app);
  await pollLark(app);
  expect(asked.map((a) => a.who).sort()).toEqual(["bob", "owner"]);
  expect([await source("oc_group", "personal-ann"), await source("oc_group", "personal-bob"), await source("oc_group", "personal")].map(Boolean)).toEqual([false, true, true]);
});

it("本人的规则：@ 本人也不破例，历史回溯同样不落库；有外部成员按飞书列表里写的认", async () => {
  chats = [{ ...GROUP, external: true }, { ...GROUP, chat_id: "oc_in", name: "项目 B 群", external: false }];
  await rule("owner", "外部群不收", { field: "external", op: "is", value: true }, { collect: "skip" });
  await rule("owner", "不收体检", { field: "text", op: "contains", value: "体检" }, { collect: "skip" });
  const gone = [say("oc_group", "小王", "@本人 看一下", at("ou_owner")), say("oc_in", "小王", "@本人 体检报告出了", at("ou_owner"))];
  const kept = say("oc_in", "小王", "上线完成");
  const heard = { rules: [] as string[], watch: [] as string[], mentions: [] as string[] };
  vi.spyOn(channelEvents, "emitChannelEvents").mockImplementation(async (_app, batch) => { heard.rules.push(...batch.flatMap((e) => e.message?.id ?? [])); return undefined as never; });
  vi.spyOn(watch, "routeWatchedMessages").mockImplementation(async (_app, _chat, _name, m) => { heard.watch.push(...m.map((x) => x.id)); return 0; });
  vi.spyOn(mentions, "queueMention").mockImplementation(async (_app, _chat, m) => { heard.mentions.push(...m.map((x) => x.message_id)); return null; });
  await pollLark(app);
  await expect.poll(() => heard).toEqual({ rules: [kept], watch: [kept], mentions: [kept] });
  expect(read("owner")).toEqual(["oc_in"]);
  expect(await seqMap([...gone, kept], stored)).toEqual([false, false, true]);
  await requestBackfill(app, "oc_in", 0);
  await requestBackfill(app, "oc_group", 0);
  asked = [];
  await backfillTick(app);
  expect(read("owner")).toEqual(["oc_in"]);
  expect(await seqMap(gone, stored)).toEqual([false, false]);
});

it("工作时间以外：整段都在休息时间里就不去要，跨着的只要上班那段，按每条的发送时间丢", async () => {
  // Noon UTC yesterday, on a calendar whose working day is 08:00 to 10:00.
  const now = Math.floor(Date.now() / 86400_000) * 86400_000 - 43200_000, end = now - 2 * 3600_000;
  vi.useFakeTimers({ toFake: ["Date"], now });
  app.config.workHours = { default: "w", calendars: [{ id: "w", name: "上班", timeZone: "UTC", days: [1, 2, 3, 4, 5, 6, 7], hours: [{ from: "08:00", to: "10:00" }], breaks: [], holidays: { sources: [], add: [], remove: [] } }] };
  await rule("ann", "下班不收", { field: "offHours", op: "is", value: true }, { collect: "skip" });
  chats = [GROUP];
  const day = say("oc_group", "小王", "上班说的", { create_time: String(end - 10 * 60_000) }), night = say("oc_group", "小王", "下班说的", { create_time: String(end + 10 * 60_000) });
  await pollMembers(app);
  expect(asked.map((a) => a.to)).toEqual([end]);
  expect(await seqMap([day, night], stored)).toEqual([true, false]);
  await run(app.db, "update kv set value = json_set(value, '$.lastTime', ?) where key = 'lark_member_cursor:ann:oc_group'", end + 60_000);
  asked = [];
  await pollMembers(app);
  expect(asked).toEqual([]);
});

it("日程：整类不收就不去要；按名字不收的不落库，其余照常", async () => {
  events = [{ event_id: "e1", summary: "一对一", start_time: { date_time: "2026-12-01T10:00:00Z" } }, { event_id: "e2", summary: "需求评审", start_time: { date_time: "2026-12-01T11:00:00Z" } }];
  const one1 = await rule("ann", "一对一不收", { all: [{ field: "kind", op: "equals", value: "event" }, { field: "name", op: "contains", value: "一对一" }] }, { collect: "skip" });
  await pollMembers(app);
  expect((await all<{ title: string }>(app.db, "select title from sources where kind = 'event'")).map((s) => s.title)).toEqual(["日程：需求评审"]);
  await saveCaptureRule(app, "ann", { conditions: { field: "kind", op: "equals", value: "event" } }, one1.id);
  await run(app.db, "delete from kv where key = 'lark_calendar_at:ann'");
  commands = [];
  await pollMembers(app);
  expect(commands).not.toContain("calendar +agenda");
});

it("没收下的记录留 90 天", async () => {
  const add = (target: string, days: number) => run(app.db, "insert into material_decisions(user_id, channel, target_kind, target, result, decided_by, at) values('ann', 'lark', 'chat', ?, 'skip', 'setting', ?)", target, new Date(Date.now() - days * 86400_000).toISOString());
  await add("oc_old", 91);
  await add("oc_new", 89);
  expect(await pruneNotKept(app)).toBe(1);
  expect((await notKept(app, "ann", "lark", { limit: 10 })).map((r) => r.target)).toEqual(["oc_new"]);
});

it("成员只改自己连接内的采集，历史按月保存，不触发新消息，也不推进日常游标", async () => {
  const { callTool } = await import("../../../../../src/agents/tools.ts");
  const ctx = { app, userId: "ann", spaceId: "personal-ann", spaces: ["personal-ann"], runId: null, actor: "user" as const, tools: null };
  const tool = (name: string, args: object) => callTool(ctx, name, args);
  chats = [GROUP];
  expect((await tool("list_lark_chats", {})).text).toContain(GROUP.chat_id);
  const chat_id = GROUP.chat_id;
  expect((await tool("set_lark_capture_policy", { chat_id: "oc_else", policy: "store" })).isError).toBe(true);
  expect((await tool("set_lark_capture_policy", { chat_id, policy: "store" })).text).toContain("store");
  expect(await one(app.db, "select 1 from capture_settings where user_id='owner' and target=?", chat_id)).toBeFalsy();
  const subscribe = { chat_id, name: "项目 A", subscribe: true };
  expect((await tool("set_lark_subscription", { ...subscribe, space: "personal" })).isError).toBe(true);
  expect((await tool("set_lark_subscription", subscribe)).text).toContain("ingest");
  const history = { chat_ids: [chat_id], days: 1 };
  expect(await tool("set_lark_backfill", history)).toMatchObject({ deniedCapability: "lark.backfill" });
  await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values('ann','lark.backfill','global','','allow',?,'owner')", new Date().toISOString());
  for (const patch of [{ days: 0 }, { days: 32 }, { chat_ids: ["oc_else"] }, { files: true }, { concurrency: 2 }])
    expect((await tool("set_lark_backfill", { ...history, ...patch })).isError).toBe(true);
  expect(asked).toEqual([]);
  say(chat_id, "li", "历史消息");
  const result = await tool("set_lark_backfill", history);
  expect(result.isError, result.text).toBe(false);
  expect(result.text).toContain("更新 1 份历史材料");
  expect(asked.map(x => x.who)).toEqual(["ann"]);
  expect(await one(app.db, "select 1 from kv where key=?", `lark_member_cursor:ann:${chat_id}`)).toBeFalsy();
  expect(await all(app.db, "select space_id from sources where uri like ? and deleted_at is null", `lark:${chat_id}%`)).toEqual([{ space_id: "personal-ann" }]);
  expect(await listRuns(app, { kind: "mention" })).toHaveLength(0);
  expect((await tool("set_lark_subscription", { ...subscribe, subscribe: false })).text).toContain("skip");
  expect((await tool("set_lark_backfill", history)).text).toContain("跳过");
  expect(asked).toHaveLength(1);
});
