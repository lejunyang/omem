import { afterEach, beforeEach, expect, it } from "vitest";
import type { App } from "../../../../../src/core/app.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { createUser, findUser, linkIdentity, updateUser } from "../../../../../src/core/users.ts";
import { answerAsk, listAsks } from "../../../../../src/kernel/asks/asks.ts";
import { listRuns } from "../../../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { setChatCapture } from "../../../../../src/kernel/identity/connections/connections.ts";
import { scopesFor } from "../../../../../src/kernel/identity/features.ts";
import { storeConnection } from "../../../../../src/kernel/identity/vault.ts";
import { saveContext } from "../../../../../src/loops/intake/listen.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { pollMembers } from "../../../../../src/adapters/channels/lark/lark-member-capture.ts";
import { setCapturePolicy, setSubscribed } from "../../../../../src/adapters/channels/lark/lark-personal.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";

type Chat = { chat_id: string; name: string; chat_mode: string; p2p_target_type?: string; p2p_target_id?: string; muted?: boolean };
const GROUP: Chat = { chat_id: "oc_group", name: "项目 A 群", chat_mode: "group" };
const MUTED: Chat = { chat_id: "oc_muted", name: "闲聊群", chat_mode: "group", muted: true };
const NOTICE: Chat = { chat_id: "oc_notice", name: "发布系统", chat_mode: "p2p", p2p_target_type: "bot", p2p_target_id: "ou_release" };
const OMEM: Chat = { chat_id: "oc_omem", name: "助手", chat_mode: "p2p", p2p_target_type: "bot", p2p_target_id: "ou_omem" };
const DM: Chat = { chat_id: "oc_dm", name: "小王", chat_mode: "p2p", p2p_target_type: "user", p2p_target_id: "ou_wang" };

let app: App;
let chats: Chat[];
let messages: Record<string, Record<string, unknown>[]>;
/** Chats Feishu was asked the messages of, in order. */
let read: string[];
let commands: string[];
let n: number;

const say = (chat: string, sender: string, text: string, extra: Record<string, unknown> = {}) => {
  const id = `om_${++n}`;
  (messages[chat] ??= []).push({ message_id: id, chat_id: chat, msg_type: "text", content: text, create_time: String(Date.now() - 600_000 + n * 1000), sender: { id: sender, name: sender, ...(sender.startsWith("cli_") ? { sender_type: "app" } : {}) }, ...extra });
  return id;
};
const at = (...ids: string[]) => ({ mentions: ids.map((id) => ({ id, name: id })) });
const source = (chat: string) => one<{ id: string; text: string; meta: string }>(app.db, "select id, text, meta from sources where uri = ? and space_id = 'personal-ann' and deleted_at is null", `lark:${chat}`);
const digested = async () => new Set((await listRuns(app, { kind: "ingest" })).flatMap((r) => (r.input as { sourceIds: string[] }).sourceIds));

beforeEach(async () => {
  app = await testApp();
  Object.assign(testLarkConfig(app), { appId: "cli_omem", ownerOpenId: "ou_owner" });
  await createUser(app, { id: "ann", name: "小安" });
  await linkIdentity(app, "ann", "lark", "ou_ann", { appId: "cli_omem" });
  await run(app.db, "insert into kv(key, value) values('lark_bot_open_id', 'ou_omem')");
  await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "小安", scopes: scopesFor("lark", ["messages", "messages-p2p"]), accessToken: "at_ann", refreshToken: "rt", expiresIn: 7200, refreshExpiresIn: 604800 });
  await setChatCapture(app, "ann", { group: true, p2p: true });
  [chats, messages, read, commands, n] = [[], {}, [], [], 0];
  setLarkCliForTests(async (args) => {
    commands.push(args.slice(0, 2).join(" "));
    if (args.includes("+chat-list")) {
      const types = args[args.indexOf("--types") + 1].split(",");
      return { data: { chats: chats.filter((c) => types.includes(c.chat_mode === "p2p" ? "p2p" : "group") && !(args.includes("--exclude-muted") && c.muted)) } };
    }
    if (args.includes("+chat-messages-list")) {
      const chat = args[args.indexOf("--chat-id") + 1];
      read.push(chat);
      return { data: { messages: messages[chat] ?? [], has_more: false } };
    }
    if (args.includes("+agenda")) return { data: { events: [{ event_id: "evt", summary: "评审", start_time: { date_time: "2026-12-01T10:00:00Z" } }] } };
    return { data: { items: [], results: [] } };
  });
});
afterEach(() => { setLarkCliForTests(null); app.db.close(); });

it("默认口径和本人一样：免打扰的群不请求消息，机器人通知只存，和 omem 机器人的对话不收，单聊都整理", async () => {
  chats = [MUTED, OMEM, GROUP, NOTICE, DM];
  say("oc_muted", "ou_wang", "@小安 中午吃什么", at("ou_ann"));
  say("oc_omem", "cli_omem", "这是我的回答");
  say("oc_group", "ou_wang", "有人知道怎么配吗");
  say("oc_notice", "cli_release", "发布完成");
  say("oc_dm", "ou_wang", "方案发你了");
  await pollMembers(app);
  expect(read).toEqual(["oc_group", "oc_notice", "oc_dm"]);
  expect(await source("oc_muted")).toBeUndefined();
  expect(await source("oc_omem")).toBeUndefined();
  expect((await source("oc_group"))!.text).toContain("有人知道怎么配吗");
  expect((await source("oc_notice"))!.text).toContain("发布完成");
  expect([...await digested()]).toEqual([(await source("oc_dm"))!.id]);
});

it("和其他 omem 机器人的对话从它的会话认出来，也不收", async () => {
  chats = [{ ...OMEM, chat_id: "oc_helper", p2p_target_id: "ou_helper" }];
  await createThread(app, { spaceId: "personal-ann", channel: "lark:helper", userId: "ann", key: "oc_helper", settings: { group: false } });
  await pollMembers(app);
  expect(read).toEqual([]);
});

it("和他无关的一批只存不整理；他说话、被 @、参与过的话题有新消息时才整理", async () => {
  chats = [GROUP];
  say("oc_group", "ou_wang", "周会改到周三");
  // The bot's answer @s whoever asked it: nobody is looking for them.
  say("oc_group", "cli_omem", "@小安 查到了", at("ou_ann"));
  await pollMembers(app);
  expect((await source("oc_group"))!.text).toContain("周会改到周三");
  expect(await digested()).toEqual(new Set());

  say("oc_group", "ou_wang", "@小安 你看下", { ...at("ou_ann"), thread_id: "omt_1" });
  await pollMembers(app);
  expect(await digested()).toEqual(new Set([(await source("oc_group"))!.id]));

  await run(app.db, "delete from runs");
  say("oc_group", "ou_li", "另一件事", { thread_id: "omt_2" });
  await pollMembers(app);
  expect(await digested()).toEqual(new Set());
  say("oc_group", "ou_li", "话题里接着说", { thread_id: "omt_1" });
  await pollMembers(app);
  expect(await digested()).toEqual(new Set([(await source("oc_group"))!.id]));

  await run(app.db, "delete from runs");
  say("oc_group", "ou_ann", "我来改");
  await pollMembers(app);
  expect(await digested()).toEqual(new Set([(await source("oc_group"))!.id]));
});

it("个人按类型的选择盖过实例的；本人对单个会话的设置和订阅不影响成员", async () => {
  const cfg = testLarkConfig(app);
  cfg.capture = { ...cfg.capture, policies: { ...cfg.capture.policies, group: "store" } };
  await setSubscribed(app, { chatId: "oc_group", name: "项目 A 群" }, true);
  await setCapturePolicy(app, "oc_muted", "ingest");
  chats = [GROUP, MUTED];
  say("oc_group", "ou_ann", "我来改");
  say("oc_muted", "ou_wang", "闲聊");
  await pollMembers(app);
  expect(read).toEqual(["oc_group"]);
  expect(await digested()).toEqual(new Set());

  await setChatCapture(app, "ann", { policies: { group: "skip", muted: "ingest" } });
  read = [];
  await pollMembers(app);
  expect(read).toEqual(["oc_muted"]);
  expect(await digested()).toEqual(new Set([(await source("oc_muted"))!.id]));
});

it("刚出现的会话马上问清是不是免打扰：新群这一轮就读，免打扰的群还是不读", async () => {
  chats = [GROUP];
  await pollMembers(app);
  chats = [{ ...GROUP, chat_id: "oc_new" }, MUTED, GROUP];
  read = [];
  await pollMembers(app);
  expect(read).toEqual(["oc_new", "oc_group"]);
  commands = [];
  await pollMembers(app);
  expect(commands.filter((c) => c === "im +chat-list")).toHaveLength(1);
});

it("他自己的关注在看的免打扰群照样读，只存不整理", async () => {
  chats = [MUTED];
  say("oc_muted", "ou_wang", "闲聊");
  await saveContext(app, { kind: "place", userId: "owner", name: "本人关注的群", chats: ["oc_muted"], knobs: { reply: "none" } });
  await pollMembers(app);
  expect(read).toEqual([]);
  await saveContext(app, { kind: "place", userId: "ann", name: "小安关注的群", chats: ["oc_muted"], knobs: { reply: "none" } });
  await pollMembers(app);
  expect(read).toEqual(["oc_muted"]);
  expect(await digested()).toEqual(new Set());
});

it("停用后下一轮什么都不读，重新启用后接着读", async () => {
  await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "小安", scopes: scopesFor("lark", ["messages", "calendar", "minutes", "docs"]), accessToken: "at_ann", refreshToken: "rt", expiresIn: 7200, refreshExpiresIn: 604800 });
  chats = [GROUP];
  await updateUser(app, "ann", { disabled: true });
  expect(await pollMembers(app)).toBe(0);
  expect(commands).toEqual([]);
  await updateUser(app, "ann", { disabled: false });
  expect(await pollMembers(app)).toBe(1);
  expect(read).toEqual(["oc_group"]);
});

it("日程和妙记默认收，各自能关", async () => {
  await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "小安", scopes: scopesFor("lark", ["calendar", "minutes"]), accessToken: "at_ann", refreshToken: "rt", expiresIn: 7200, refreshExpiresIn: 604800 });
  await setChatCapture(app, "ann", { group: false, p2p: false, calendar: false });
  await pollMembers(app);
  expect(commands).not.toContain("calendar +agenda");
  expect(commands).toContain("minutes +search");
  await setChatCapture(app, "ann", { calendar: true, minutes: false });
  await run(app.db, "delete from kv where key = 'lark_minutes_at:ann'");
  commands = [];
  await pollMembers(app);
  expect(commands).toEqual(["calendar +agenda"]);
  await setChatCapture(app, "ann", { calendar: false });
  expect(await pollMembers(app)).toBe(0);
});

it("升级时已经打开聊天采集的成员收到一次说明，按“改回都整理”就改回去；之后才打开的不发", async () => {
  await createUser(app, { id: "bob", name: "小波" });
  await storeConnection(app, { userId: "bob", provider: "lark", accountId: "on_bob", accountName: "小波", scopes: scopesFor("lark", ["messages"]), accessToken: "at_bob", refreshToken: "rt", expiresIn: 7200, refreshExpiresIn: 604800 });
  await pollMembers(app);
  await pollMembers(app);
  await setChatCapture(app, "bob", { group: true });
  await pollMembers(app);
  const asks = await all<{ id: string; user_id: string }>(app.db, "select id, user_id from asks");
  expect(asks.map((a) => a.user_id)).toEqual(["ann"]);
  const [ask] = await listAsks(app, { userId: "ann" });
  expect(ask.question).toContain("你设了免打扰的会话：不采集");
  expect(ask.question).toContain("普通群：保存；你说过话、被 @");
  expect(ask.options.map((o) => o.label)).toEqual(["按新的来", "改回都整理"]);

  await setChatCapture(app, "ann", { policies: { p2p: "store" } });
  await answerAsk(app, ask.id, { choice: 1, by: "ann" });
  expect((await findUser(app, "ann"))!.settings.larkCapture).toEqual({ group: true, p2p: true, policies: { p2p: "store", group: "ingest", topic: "ingest", muted: "ingest", bot: "ingest" } });
  chats = [MUTED, OMEM];
  say("oc_muted", "ou_wang", "闲聊");
  await pollMembers(app);
  expect(read).toEqual(["oc_muted"]);
  expect(await digested()).toEqual(new Set([(await source("oc_muted"))!.id]));
});

it("材料写明会话类型，一对一里只有应用说话的记成机器人", async () => {
  chats = [GROUP, DM, { ...NOTICE, p2p_target_type: "user" }];
  say("oc_group", "ou_wang", "群里");
  say("oc_dm", "ou_wang", "私聊");
  say("oc_notice", "cli_release", "发布完成");
  await pollMembers(app);
  const form = async (chat: string) => { const { chatMode, chatKind } = JSON.parse((await source(chat))!.meta); return [chatMode, chatKind]; };
  expect(await form("oc_group")).toEqual(["group", "group"]);
  expect(await form("oc_dm")).toEqual(["p2p", "p2p"]);
  expect(await form("oc_notice")).toEqual(["p2p", "bot"]);
  expect(await digested()).toEqual(new Set([(await source("oc_dm"))!.id]));
});
