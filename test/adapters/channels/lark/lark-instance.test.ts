import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../helpers.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, linkIdentity } from "../../../../src/core/users.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { writeWorkFile } from "../../../../src/context/sources/work.ts";
import { createAsk, getAsk } from "../../../../src/kernel/asks/asks.ts";
import { __testHandlers, createRun, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import "../../../../src/kernel/agent/jobs.ts";
import { createThread, updateThread } from "../../../../src/kernel/agent/session/threads.ts";
import { deliverToThread } from "../../../../src/kernel/agent/session/inbox.ts";
import { notify } from "../../../../src/kernel/asks/notify.ts";
import { channelOf, clearChannels, reach, sendTo } from "../../../../src/kernel/channels/registry.ts";
import type { ChatAddress } from "../../../../src/kernel/channels/contract.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { setupLarkBot, startLarkBot } from "../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { startLarkBots } from "../../../../src/adapters/channels/lark/bot/lark-bots.ts";
import { withBot } from "../../../../src/adapters/channels/lark/bot-context.ts";
import { larkChannelInstance, type LarkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import { pendingActions } from "../../../../src/context/items/pending.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { onLarkSent, sendLark, setLarkBotClient, setMentionResolver, setReplyFallback } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";

const sdk = vi.hoisted(() => ({ clients: new Map<string, unknown>(), sockets: [] as { close: ReturnType<typeof vi.fn> }[], notices: [] as (() => void)[], fail: false }));
vi.mock("../../../../src/kernel/asks/notify.ts", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/kernel/asks/notify.ts")>();
  return { ...actual, addNotificationSink: (sink: Parameters<typeof actual.addNotificationSink>[0]) => {
    const undo = actual.addNotificationSink(sink); sdk.notices.push(undo); return undo;
  } };
});
vi.mock("@larksuiteoapi/node-sdk", async importOriginal => ({
  ...await importOriginal<typeof import("@larksuiteoapi/node-sdk")>(),
  Client: class { constructor(opts: { appId: string }) { return sdk.clients.get(opts.appId) as never; } },
  WSClient: class {
    close = vi.fn();
    constructor() { sdk.sockets.push(this); }
    async start() { if (sdk.fail) throw new Error("test connection failed"); }
  },
}));

type Request = { method: string; args: any };
/** Record application-identity calls; unsupported endpoints are empty successes. */
function fakeClient(bot: string, requests: Request[], mentionedName?: string) {
  const post = (method: string, args: any) => {
    requests.push({ method, args });
    return { code: 0, data: { message_id: `om_${bot}_${requests.length}`, chat_id: args.data?.receive_id?.startsWith("ou_") ? `oc_${args.data.receive_id}` : "oc_demo",
      ...(args.data?.reply_in_thread ? { thread_id: "omt_demo" } : {}) } };
  };
  const overrides: Record<string, (...args: any[]) => Promise<unknown>> = {
    request: async () => ({ bot: { open_id: `ou_${bot}`, app_name: `演示${bot}` } }),
    "im.message.create": async args => post("create", args),
    "im.message.reply": async args => post("reply", args),
    "im.message.list": async args => ({ code: 0, data: { has_more: false, items: mentionedName ? [{ chat_id: args.params.container_id,
      mentions: [{ id: `ou_${bot}_mention`, id_type: "open_id", name: mentionedName }] }] : [] } }),
    "im.message.patch": async args => { requests.push({ method: "patch", args }); return { code: 0 }; },
    "im.messageReaction.create": async args => { requests.push({ method: "react", args }); return { code: 0, data: { reaction_id: "reaction_demo" } }; },
    "im.image.create": async () => ({ code: 0, data: { image_key: "image_demo" } }),
    "im.file.create": async () => ({ code: 0, data: { file_key: "file_demo" } }),
    "im.chat.get": async () => ({ code: 0, data: { name: "项目 A", chat_mode: "group" } }),
    "im.chatMembers.get": async () => ({ code: 0, data: { has_more: false, items: [{ member_id: "ou_member", name: "小林" }] } }),
  };
  const make = (path: string): any => new Proxy(function () {}, {
    get: (_t, key) => typeof key !== "string" || key === "then" ? undefined : make(path ? `${path}.${key}` : key),
    apply: (_t, _this, args) => (overrides[path] ?? (async () => ({ code: 0, data: {} })))(...args),
  });
  return make("");
}

let app: Awaited<ReturnType<typeof testApp>>;
let mainRequests: Request[];
let extraRequests: Request[];
let stops: (() => void)[];
let restoreChannels: () => void;
const to: ChatAddress = { channel: "lark", chatId: "oc_demo", kind: "group" };
const instance = () => channelOf(app, "lark") as LarkChannelInstance;
async function start(bot: string = "main") { const started = await startLarkBot(app, bot); stops.push(started.stop); return started; }

beforeEach(async () => {
  restoreChannels = clearChannels();
  app = await testApp(); mainRequests = []; extraRequests = []; stops = [];
  testLarkConfig(app).appId = "cli_demo";
  testLarkConfig(app).ownerOpenId = "ou_owner";
  testLarkConfig(app).bots = [{ id: "review-bot", appId: "cli_review", agent: "assistant", enabled: true, ownerOpenId: "ou_owner_review" }];
  sdk.clients.set("cli_demo", fakeClient("main", mainRequests));
  sdk.clients.set("cli_review", fakeClient("review", extraRequests));
  sdk.sockets.length = 0; sdk.fail = false;
  vi.stubEnv(testLarkConfig(app).appSecretEnv, "demo-secret");
  vi.stubEnv("OMEM_LARK_APP_SECRET_REVIEW_BOT", "demo-secret");
  setLarkCliForTests(async () => ({ data: {} }));
});
afterEach(() => {
  for (const stop of stops) stop();
  clearChannels(); restoreChannels();
  for (const undo of sdk.notices.splice(0)) undo();
  setLarkBotClient("main", null); setLarkBotClient("review-bot", null);
  onLarkSent(null); setMentionResolver(null); setReplyFallback(null); setLarkCliForTests(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs(); sdk.clients.clear(); app.db.close();
});

it("同一 App 重复设置主机器人不登记实例，正式启动后登记并在停止时撤销", async () => {
  const client = sdk.clients.get("cli_demo");
  const first = await setupLarkBot(app, "main", client);
  expect(channelOf(app, "lark")).toBeNull();
  const second = await setupLarkBot(app, "main", client);
  expect(channelOf(app, "lark")).toBeNull();
  first.stop(); second.stop();
  const main = await start();
  expect(channelOf(app, "lark")).not.toBeNull();
  main.stop();
  expect(channelOf(app, "lark")).toBeNull();
});

it("主实例和额外实例只识别各自的应用，机器人深链使用各自应用 id", async () => {
  await start(); await start("review-bot");
  const extra = channelOf(app, "lark:review-bot")!;
  expect(instance().isOwnApp!("cli_demo")).toBe(true);
  expect(instance().isOwnApp!("cli_review")).toBe(false);
  expect(extra.isOwnApp!("cli_review")).toBe(true);
  expect(extra.isOwnApp!("cli_demo")).toBe(false);
  expect(instance().botLink!()).toBe("https://applink.feishu.cn/client/bot/open?appId=cli_demo");
  expect(extra.botLink!()).toBe("https://applink.feishu.cn/client/bot/open?appId=cli_review");
});

it("网页应用未启用时，待处理草稿仍打开已启动的主机器人", async () => {
  testLarkConfig(app).webApp = false;
  app.config.webUrl = undefined;
  await start(); await start("review-bot");
  await run(app.db, "insert into card_interactions(id,purpose,created_at) values('draft-link','draft',?)", new Date().toISOString());
  expect((await pendingActions(app, "owner")).find(a => a.via === "draft")?.href)
    .toBe("https://applink.feishu.cn/client/bot/open?appId=cli_demo");
});

it("各实例网页入口补齐 lark 路径，任一配置缺失时返回 null", () => {
  const path = "#/ui/ask%201";
  for (const bot of ["main", "review-bot"] as const) {
    Object.assign(testLarkConfig(app), { webApp: true, appId: "cli_demo" });
    testLarkConfig(app).bots[0].appId = "cli_review";
    app.config.webUrl = "https://omem.example.test/";
    const own = larkChannelInstance(app, bot);
    const url = new URL(own.workLink!(path)!);
    expect(url.origin + url.pathname).toBe("https://applink.feishu.cn/client/web_app/open");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      appId: bot === "main" ? "cli_demo" : "cli_review", mode: "sidebar",
      lk_target_url: `https://omem.example.test/lark/${path}`,
    });
    testLarkConfig(app).webApp = false;
    expect(own.workLink!(path)).toBeNull();
    testLarkConfig(app).webApp = true;
    app.config.webUrl = undefined;
    expect(own.workLink!(path)).toBeNull();
    app.config.webUrl = "https://omem.example.test";
    if (bot === "main") testLarkConfig(app).appId = undefined;
    else testLarkConfig(app).bots[0].appId = "";
    const missing = larkChannelInstance(app, bot);
    expect(missing.workLink!(path)).toBeNull();
    expect(missing.botLink!()).toBeNull();
    expect(missing.isOwnApp!("cli_demo")).toBe(false);
    expect(missing.isOwnApp!("")).toBe(false);
  }
});

it("登记实例后，会话的后续结果仍由机器人原来的发送函数发出", async () => {
  // The bot's own sender (bot/replies.ts) records what the result became in Feishu; the registry's generic one does not.
  const t = await createThread(app, { channel: "lark", key: "oc_demo", spaceId: "personal", userId: "owner" });
  await start();
  await deliverToThread(app, t.id, "交办做完了：项目 A");
  expect(mainRequests.filter(r => r.method === "create" || r.method === "reply")).toHaveLength(1);
  const meta = JSON.parse((await one<{ meta: string }>(app.db, "select meta from messages where conversation_id=? order by rowid desc limit 1", t.id))!.meta);
  expect(meta.larkMessageId).toMatch(/^om_main_/);
});

it("会后回复把本轮草稿的行内代码链接还原成引用，飞书打开个人材料页", async () => {
  app.config.webUrl = "https://omem.example.test";
  const dm = await createThread(app, { channel: "lark", key: "oc_demo", spaceId: "personal", userId: "owner" });
  await start();
  const job = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "会后整理", input: {
    spec: "assistant", task: "整理会议，起草方案", rule: { id: "rule_demo", name: "项目 A" }, meetingId: "m_demo",
    threadId: dm.id, topLevel: true, assistantScope: { userId: "owner" },
  } });
  const file = await writeWorkFile(app, { spaceId: "personal", path: "会议/方案", text: "方案初稿", runId: job.id });
  const link = `[方案草稿](src:${file.id})`;
  const text = "已经写好 `" + link + "`。";
  vi.spyOn(runner, "runRole").mockResolvedValue({ text, profileId: "fake", ai: { profile: "fake" }, agent: "fake", stopReason: "end_turn" });
  const out = await __testHandlers.get("agent")!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  const sent = JSON.parse(mainRequests[0].args.data.content).body.elements[0].content;
  expect(sent).toBe(`已经写好 [方案草稿](https://omem.example.test/#/sources/${file.id})。`);
  expect(out).toMatchObject({ answer: `已经写好 ${link}。` });
  expect(await one(app.db, "select text from messages where conversation_id = ?", dm.id)).toEqual({ text: `已经写好 ${link}。` });
  expect(await one(app.db, "select 1 from shares")).toBeUndefined();
});

it("sendTo 的请求与 sendLark 相同，并保留发送记录", async () => {
  await start();
  const markdown = "项目 A 的**检查结果**";
  await sendLark({ chatId: to.chatId }, { markdown });
  const ref = await sendTo(app, to, markdown);
  expect(mainRequests[1]).toEqual(mainRequests[0]);
  expect(ref).toMatchObject({ channel: "lark", chatId: "oc_demo", messageId: "om_main_2" });
  expect(await one(app.db, "select bot,purpose from lark_sent where message_id=?", ref!.messageId)).toEqual({ bot: "main", purpose: "answer" });
});

it.each([
  { label: "引用", ids: { parent_id: "om_ask" }, atBot: true },
  { label: "同话题接话", ids: { parent_id: "om_ask", root_id: "om_ask", thread_id: "omt_demo" }, atBot: false },
])("团队线提问收到成员的$label，按原话记进时间线且不再向机器人提问", async ({ ids, atBot }) => {
  const bot = await setupLarkBot(app, "main", sdk.clients.get("cli_demo"));
  stops.push(bot.stop);
  const member = await createUser(app, { name: "小林", id: "member" });
  await linkIdentity(app, member.id, "lark", "ou_member");
  await createSpace(app, { id: "proj", name: "项目 A" });
  await addMember(app, "proj", member.id, "contributor");
  const line = await upsertItem(app, undefined, { spaceId: "proj", userId: "owner", kind: "line", title: "项目 A" }, "user");
  const item = await upsertItem(app, undefined, { spaceId: "proj", userId: member.id, kind: "todo", title: "联调" }, "user");
  await run(app.db, "update items set parent_id = ? where id = ?", line.id, item.id);
  const ask = await createAsk(app, { runId: null, userId: member.id, question: "联调到哪了？", allowText: true,
    context: { noCard: true, handler: "member-progress", teamLineId: line.id, progressItem: item.id, title: item.title,
      group: { channel: "lark", chatId: "oc_demo", messageId: "om_ask" } } });
  const send = async (messageId: string, text: string, atBot: boolean, at = Date.now()) => {
    const mentions = atBot ? [{ key: "@_user_1", id: { open_id: "ou_main" }, name: "小助手" }] : [];
    await bot.message({ sender: { sender_id: { open_id: "ou_member" }, sender_type: "user" }, message: {
      chat_id: "oc_demo", chat_type: "group", message_id: messageId, message_type: "text", ...ids, mentions,
      content: JSON.stringify({ text }), create_time: String(at),
    } });
    await bot.settled();
  };
  await send("om_disabled", "开关关着", false);
  expect((await getAsk(app, ask.id)).status).toBe("pending");
  app.config.work.teamLines.ask = "group";
  if (!atBot) {
    await send("om_late", "另一件事", false, Date.now() + 25 * 3600_000);
    expect((await getAsk(app, ask.id)).status).toBe("pending");
  }
  await send("om_reply", atBot ? "@_user_1 联调已结束" : "联调已结束", atBot);
  expect(await getAsk(app, ask.id)).toMatchObject({ status: "answered", answer: "联调已结束", answeredBy: member.id });
  expect(await one(app.db, "select detail from item_changes where item_id = ? and source_key = ?", item.id, `ask:${ask.id}`))
    .toEqual({ detail: "联调已结束" });
  expect(mainRequests).toEqual([]);
  expect(await one(app.db, "select id from runs where kind = 'ask'")).toBeUndefined();
});

async function ruleReply(bot?: string) {
  const replyAt = { chatId: "oc_demo", messageId: "om_trigger", inThread: false };
  const lark = { chats: [replyAt.chatId], ...(bot ? { bot } : {}) };
  const job = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "规则回复", input: {
    spec: "assistant", task: "回复触发消息", rule: { id: "rule_demo", name: "项目 A" }, replyAt, lark,
    assistantScope: { userId: "owner" },
  } });
  const invoke = () => __testHandlers.get("agent")!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  return { job, lark, replyAt, invoke };
}

it.each([
  { bot: "review-bot", caller: "main", sentBy: "review", name: "值班机器人" },
  { bot: undefined, caller: "main", sentBy: "main", name: "协作机器人" },
  { bot: "main", caller: "review-bot", sentBy: "review", name: "构建机器人" },
])("规则回复的正文 @ 沿用正确的应用身份（指定 $bot，调用方 $caller）", async ({ bot, caller, sentBy, name }) => {
  sdk.clients.set("cli_demo", fakeClient("main", mainRequests, name));
  sdk.clients.set("cli_review", fakeClient("review", extraRequests, name));
  const larkCli = vi.fn(async () => ({ data: {} }));
  setLarkCliForTests(larkCli);
  await start(); await start("review-bot");
  const { job, lark, replyAt, invoke } = await ruleReply(bot);
  await run(app.db, "insert into lark_messages(message_id,chat_id,create_ms) values(?,?,?)", replyAt.messageId, replyAt.chatId, 1);
  const text = `@${name} 请确认项目 A 的发布窗口。`;
  const model = vi.spyOn(runner, "runRole").mockResolvedValue({ text, profileId: "fake", ai: { profile: "fake" }, agent: "fake", stopReason: "end_turn" });
  await expect(withBot(caller, invoke)).resolves.toMatchObject({ answer: text });

  const sending = sentBy === "main" ? mainRequests : extraRequests;
  const other = sentBy === "main" ? extraRequests : mainRequests;
  expect(other).toEqual([]);
  expect(sending).toEqual([{ method: "reply", args: { path: { message_id: replyAt.messageId }, data: {
    msg_type: "interactive", content: expect.any(String), reply_in_thread: false,
  } } }]);
  expect(JSON.parse(sending[0].args.data.content).body.elements[0].content).toBe(`<at id=ou_${sentBy}_mention></at> 请确认项目 A 的发布窗口。`);
  expect(model).toHaveBeenCalledExactlyOnceWith(app, expect.objectContaining({ runId: job.id, lark }));
  expect(await one(app.db, "select bot,chat_id,run_id,purpose from lark_sent where message_id=?", `om_${sentBy}_1`))
    .toEqual({ bot: sentBy === "main" ? "main" : "review-bot", chat_id: replyAt.chatId, run_id: job.id, purpose: "answer" });
  expect(larkCli.mock.calls).toEqual([]);
});

it("同一群里两个机器人先后回复时，正文 @ 各用自己的 open_id", async () => {
  const name = "发布机器人";
  sdk.clients.set("cli_demo", fakeClient("main", mainRequests, name));
  sdk.clients.set("cli_review", fakeClient("review", extraRequests, name));
  await start(); await start("review-bot");
  const main = await ruleReply();
  const review = await ruleReply("review-bot");
  const { messageId, chatId } = main.replyAt;
  await run(app.db, "insert into lark_messages(message_id,chat_id,create_ms) values(?,?,?)", messageId, chatId, 1);
  const body = "请确认项目 A 的发布窗口。";
  vi.spyOn(runner, "runRole").mockResolvedValue({ text: `@${name} ${body}`, profileId: "fake", ai: { profile: "fake" }, agent: "fake", stopReason: "end_turn" });

  await withBot("main", main.invoke);
  await withBot("main", review.invoke);

  expect(JSON.parse(mainRequests[0].args.data.content).body.elements[0].content).toBe(`<at id=ou_main_mention></at> ${body}`);
  expect(JSON.parse(extraRequests[0].args.data.content).body.elements[0].content).toBe(`<at id=ou_review_mention></at> ${body}`);
});

it("飞书模块关闭时，指定机器人的规则回复仍按渠道未连接报告失败", async () => {
  syncModules({ modules: { disabled: ["lark"] } });
  try {
    const { job, invoke } = await ruleReply("review-bot");
    vi.spyOn(runner, "runRole").mockResolvedValue({ text: "项目 A 的发布窗口在周四。", profileId: "fake", ai: { profile: "fake" }, agent: "fake", stopReason: "end_turn" });
    await expect(invoke()).rejects.toThrow(/未连接/);
    expect((await getRun(app, job.id)).output.ruleFailure).toMatchObject({ to: "owner", summary: expect.stringMatching(/未连接/) });
    expect(mainRequests).toEqual([]);
    expect(extraRequests).toEqual([]);
  } finally {
    syncModules({ modules: { disabled: [] } });
  }
});

it("reach 按指定用户和机器人找私聊，不把未知用户发给安装者", async () => {
  await start(); await start("review-bot");
  const member = await createUser(app, { name: "小林", id: "member" });
  await linkIdentity(app, member.id, "lark", "ou_member", { appId: "cli_demo" });
  await linkIdentity(app, member.id, "lark:review-bot", "ou_member_review", { appId: "cli_review" });
  expect(await reach(app, "owner")).toEqual({ channel: "lark", chatId: "ou_owner", kind: "p2p" });
  expect(await reach(app, member.id)).toEqual({ channel: "lark", chatId: "ou_member", kind: "p2p" });
  const direct = (await reach(app, member.id, "lark:review-bot"))!;
  expect(direct).toEqual({ channel: "lark:review-bot", chatId: "ou_member_review", kind: "p2p" });
  await sendTo(app, direct, "检查结果");
  expect(extraRequests[0].args).toMatchObject({ params: { receive_id_type: "open_id" }, data: { receive_id: "ou_member_review" } });
  expect(mainRequests).toHaveLength(0);
  expect(await reach(app, "unknown-user")).toBeNull();
  await run(app.db, "insert into kv(key,value) values('lark_owner_chat','oc_owner')");
  expect((await reach(app, "owner"))?.chatId).toBe("oc_owner");
});

it("主机器人接上提问、展示和通知，额外机器人配置本人时 urgent 仍只发主机器人一张卡", async () => {
  await start();
  await startLarkBots(app);
  const extra = channelOf(app, "lark:review-bot")!;
  expect([instance().notice, extra.notice]).toEqual([expect.any(Function), false]);
  expect([instance().asks?.show, instance().view, extra.asks, extra.view]).toEqual([expect.any(Function), expect.any(Function), undefined, undefined]);
  await notify(app, { userId: "owner", title: "需要检查", body: "请确认项目 A 的结果", urgency: "urgent", plain: true });
  await expect.poll(() => mainRequests.length).toBe(1);
  expect(mainRequests[0]).toMatchObject({ method: "create", args: { data: { receive_id: "ou_owner", msg_type: "interactive" } } });
  expect(mainRequests[0].args.data.content).toContain("请确认项目 A 的结果");
  expect(extraRequests).toHaveLength(0);
});

it("停止时关闭连接并撤销主机器人和额外机器人实例，重复停止无副作用", async () => {
  const main = await start(); const extra = await start("review-bot");
  main.stop(); main.stop(); extra.stop();
  expect(sdk.sockets[0].close).toHaveBeenCalledWith({ force: true });
  expect(channelOf(app, "lark")).toBeNull();
  expect(channelOf(app, "lark:review-bot")).toBeNull();
  expect(await sendTo(app, to, "停止后的消息")).toBeNull();
  expect(mainRequests).toHaveLength(0);
});

it("连接启动失败时撤销已经登记的实例", async () => {
  sdk.fail = true;
  await expect(start()).rejects.toThrow("test connection failed");
  expect(channelOf(app, "lark")).toBeNull();
});

it("话题、编辑、表情和文件继续用对应机器人的应用身份", async () => {
  await start("review-bot");
  const extra = channelOf(app, "lark:review-bot") as LarkChannelInstance;
  const ref = { channel: extra.id, chatId: "oc_demo", messageId: "om_root" };
  const topic = await extra.openTopic!(ref, "项目 A 检查");
  expect(topic).toMatchObject({ channel: extra.id, topicId: "omt_demo", replyTo: "om_review_1" });
  await sendTo(app, topic, "话题里的结果");
  expect(extraRequests[1]).toMatchObject({ method: "reply", args: { path: { message_id: topic.replyTo }, data: { reply_in_thread: true } } });
  await extra.edit!(ref, "修改后的结果"); await extra.react(ref, "DONE");
  const file = join(app.home, "demo.txt"); writeFileSync(file, "演示文件");
  await extra.upload!({ ...to, channel: extra.id }, { path: file, kind: "file" }, {});
  expect(extraRequests.slice(2).map(r => r.method)).toEqual(["patch", "react", "create"]);
  expect(extraRequests[4].args.data).toMatchObject({ msg_type: "file", content: JSON.stringify({ file_key: "file_demo" }) });
  expect(mainRequests).toHaveLength(0);
});

it("成员自己的机器人按配置找该成员，私聊话题保持私聊类型", async () => {
  const member = await createUser(app, { name: "小林", id: "member" });
  testLarkConfig(app).bots[0].userId = member.id;
  testLarkConfig(app).bots[0].ownerOpenId = "ou_member_review";
  await start("review-bot");
  const extra = channelOf(app, "lark:review-bot")!;
  expect(await extra.owner!()).toBeUndefined();
  expect(await extra.direct("owner")).toBeNull();
  expect(await extra.direct(member.id)).toEqual({ channel: extra.id, chatId: "ou_member_review", kind: "p2p" });
  await run(app.db, "insert into kv(key,value) values('lark_owner_chat:review-bot','oc_member')");
  const topic = await extra.openTopic!({ channel: extra.id, chatId: "oc_member", messageId: "om_private" }, "检查结果");
  expect(topic.kind).toBe("p2p");
  expect(mainRequests).toHaveLength(0);
});

it("已读和反馈按已知状态返回，群成员映射到指定用户", async () => {
  await start();
  const member = await createUser(app, { name: "小林", id: "member" }); await linkIdentity(app, member.id, "lark", "ou_member");
  setLarkCliForTests(async () => ({ data: { items: [{ message_id: "om_instance_read", is_read: true }] } }));
  const ref = { channel: "lark", chatId: "oc_demo", messageId: "om_instance_read" };
  expect(await instance().readState!([ref], "owner")).toEqual({ om_instance_read: true });
  expect(await instance().readState!([ref], member.id)).toEqual({ om_instance_read: null });
  await run(app.db, `insert into feedback(id,channel,message_id,bot,on_bot,actor_id,actor_kind,emoji,polarity,at)
    values('fb_instance','lark',?,'main',1,'ou_member','member','DONE','positive',?)`, ref.messageId, new Date().toISOString());
  expect(await instance().reactionsBy!(ref, member.id)).toEqual(["DONE"]);
  expect(await instance().reactionsBy!(ref, "owner")).toBeNull();
  expect(await instance().chat!("oc_demo")).toEqual({ name: "项目 A", kind: "group", members: [{ userId: member.id, externalId: "ou_member", name: "小林", bot: false }] });
});

it("进度更新同一张卡，结束后清除运行进度并记录最终回答", async () => {
  await start();
  const task = await createRun(app, { userId: "owner", kind: "ask", title: "检查" });
  const progress = await instance().progress!({ ...to, replyTo: "om_question" }, task.id);
  await progress.update("检查结果"); await progress.close(true);
  expect(mainRequests.filter(r => r.method === "reply")).toHaveLength(1);
  expect(mainRequests.filter(r => r.method === "patch").map(r => r.args.path.message_id)).toEqual(["om_main_2", "om_main_2"]);
  expect(await one(app.db, "select json_extract(output,'$.larkTurnCard') card from runs where id=?", task.id)).toEqual({ card: null });
  expect(await one(app.db, "select purpose from lark_sent where message_id='om_main_2'")).toEqual({ purpose: "answer" });
});

it("线程范围沿用 session.ts 的成员约束和群聊提示", async () => {
  await start();
  const member = await createUser(app, { name: "小林", id: "member" });
  const t = await createThread(app, { channel: "lark", key: "oc_demo", spaceId: "personal", userId: "owner" });
  const group = await updateThread(app, t.id, { settings: { group: true } });
  expect(instance().thread!.scope(group, member.id)).toEqual({ chats: ["oc_demo"] });
  expect(await instance().thread!.notes!(group, true)).toContain("在群或话题里回答时");
});
