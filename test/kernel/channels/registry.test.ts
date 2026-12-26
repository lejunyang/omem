import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { createUser, identitiesOf, linkIdentity, resolveIdentity } from "../../../src/core/users.ts";
import { now } from "../../../src/core/util.ts";
import { boot } from "../../../src/main.ts";
import { deliverToThread } from "../../../src/kernel/agent/session/inbox.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { cancelAsk, createAsk, showSuggestions, type Ask, type ShownView } from "../../../src/kernel/asks/asks.ts";
import { notify, type Notification } from "../../../src/kernel/asks/notify.ts";
import type { ChannelInstance, ChatAddress } from "../../../src/kernel/channels/contract.ts";
import * as common from "../../../src/kernel/channels/common.ts";
import { channelList, channelOf, clearChannels, reach, receiveMessage, registerChannel, sendTo } from "../../../src/kernel/channels/registry.ts";
import { registerPluginChannel } from "../../../src/kernel/modules/plugins/catalog/channels.ts";
import type { LoadedPlugin } from "../../../src/kernel/modules/plugins/registry.ts";
import { readyHome, testApp } from "../../helpers.ts";

type App = Awaited<ReturnType<typeof testApp>>;
type Sent = { to: ChatAddress; text: string };

/** A text-only instance like a plugin channel's: the owner from owner(), members from identities. */
function textChannel(app: App, id: string, opts: { owner?: string; maxLength?: number } = {}) {
  const sent: Sent[] = [];
  const inst: ChannelInstance = {
    id, provider: "fake", label: "示例渠道", maxLength: opts.maxLength ?? 4000, caps: {},
    owner: () => opts.owner,
    send: async (to, text) => { sent.push({ to, text }); return { channel: id, chatId: to.chatId, messageId: `m${sent.length}` }; },
    direct: async (userId) => {
      const chatId = userId === "owner" ? opts.owner : (await identitiesOf(app, userId)).find((i) => i.channel === id)?.external_id;
      return chatId ? { channel: id, chatId, kind: "p2p" } : null;
    },
  };
  return { inst, sent };
}

const settle = () => new Promise((r) => setTimeout(r, 30));
const undos: (() => void)[] = [];
const register = (app: App, inst: ChannelInstance) => { const u = registerChannel(app, inst); undos.push(u); return u; };
afterEach(() => { for (const u of undos.splice(0)) u(); });
afterEach(() => vi.restoreAllMocks());

describe("渠道注册表", async () => {
  const app = await testApp();
  const other = await testApp();

  it("五处登记都接上，撤销后都撤掉，撤销函数调两次不出错", async () => {
    const shown: string[] = [], closed: string[] = [], views: string[] = [], notices: string[] = [];
    const { inst, sent } = textChannel(app, "fake-five", { owner: "owner-ext" });
    inst.asks = { show: async (a: Ask) => (shown.push(a.id), true), closed: async (a: Ask) => { closed.push(a.id); } };
    inst.view = async (v: ShownView) => (views.push(v.id), true);
    inst.notice = async (n: Notification) => { notices.push(n.title); };
    const undo = register(app, inst);
    expect(channelOf(app, "fake-five")).toBe(inst);
    expect(channelList(app)).toEqual([inst]);
    // registerChannelOwner
    expect(await resolveIdentity(app, "fake-five", "owner-ext")).toBe("owner");
    // registerThreadSender
    const thread = await createThread(app, { spaceId: "personal", channel: "fake-five", key: "room#t1", userId: "owner", settings: { group: true } });
    expect(await deliverToThread(app, thread.id, "后续结果")).toBe(true);
    expect(sent.at(-1)).toEqual({ to: { channel: "fake-five", chatId: "room", kind: "group", topicId: "t1" }, text: "后续结果" });
    // addAskSink
    const ask = await createAsk(app, { runId: null, userId: "owner", question: "选哪个方案？", options: [{ label: "方案 A" }, { label: "方案 B" }] });
    await settle();
    expect(shown).toEqual([ask.id]);
    await cancelAsk(app, ask.id, "不用了");
    await settle();
    expect(closed).toEqual([ask.id]);
    // addViewSink
    const viewRun = "run-view-1";
    await run(app.db, "insert into ui_views(id,run_id,conversation_id,user_id,title,components,created_at) values(?,?,?,?,?,?,?)", "view-1", viewRun, thread.id, "owner", "进度", "[]", now());
    await showSuggestions(app, viewRun);
    expect(views).toEqual(["view-1"]);
    // addNotificationSink
    await notify(app, { userId: "owner", title: "提醒", body: "项目 A", urgency: "urgent" });
    await settle();
    expect(notices).toEqual(["提醒"]);

    undo();
    expect(() => undo()).not.toThrow();
    expect(channelOf(app, "fake-five")).toBeNull();
    expect(await resolveIdentity(app, "fake-five", "owner-ext")).toBeNull();
    expect(await deliverToThread(app, thread.id, "撤销后不发")).toBe(false);
    await createAsk(app, { runId: null, userId: "owner", question: "撤销后的提问？", options: [{ label: "好" }] });
    await run(app.db, "insert into ui_views(id,run_id,conversation_id,user_id,title,components,created_at) values(?,?,?,?,?,?,?)", "view-2", "run-view-2", thread.id, "owner", "进度", "[]", now());
    await showSuggestions(app, "run-view-2");
    await notify(app, { userId: "owner", title: "撤销后通知", urgency: "urgent" });
    await settle();
    expect(shown).toHaveLength(1);
    expect(views).toHaveLength(1);
    expect(notices).toHaveLength(1);
    // The same id registers again once taken out; twice at once is refused.
    register(app, inst);
    expect(() => registerChannel(app, inst)).toThrow(/已经有渠道/);
  });

  it("没写 notice 的实例：非静默通知发到本人和绑了这个渠道的成员的私聊，静默的不发，替换通知发成新的一条，别的 App 的不进来", async () => {
    const { inst, sent } = textChannel(app, "fake-text", { owner: "owner-ext" });
    register(app, inst);
    await notify(app, { userId: "owner", title: "提醒", body: "项目 A", urgency: "urgent" });
    await settle();
    expect(sent.at(-1)).toEqual({ to: { channel: "fake-text", chatId: "owner-ext", kind: "p2p" }, text: "提醒\n项目 A" });
    const member = await createUser(app, { name: "小王" });
    await linkIdentity(app, member.id, "fake-text", "member-ext");
    await notify(app, { title: "成员提醒", body: "项目 A", userId: member.id, urgency: "urgent" });
    await settle();
    expect(sent.at(-1)).toMatchObject({ to: { chatId: "member-ext" }, text: "成员提醒\n项目 A" });
    const before = sent.length;
    const first = await notify(app, { userId: "owner", title: "原状态", body: "等你决定", urgency: "urgent" });
    await settle();
    await notify(app, { userId: "owner", title: "新状态", body: "已决定", urgency: "silent", replaces: first.id });
    await settle();
    expect(sent.slice(before).map((s) => s.text)).toEqual(["原状态\n等你决定"]);
    await notify(app, { userId: "owner", title: "再更新", body: "有变化", urgency: "urgent", replaces: first.id });
    await settle();
    expect(sent.slice(before).map((s) => s.text)).toEqual(["原状态\n等你决定", "再更新\n有变化"]);
    const n = sent.length;
    await notify(other, { userId: "owner", title: "另一个 App 的通知", urgency: "urgent" });
    await settle();
    expect(sent).toHaveLength(n);
  });

  it("notice: false 的实例收不到任何通知，即使 direct 找得到收件人", async () => {
    const { inst, sent } = textChannel(app, "fake-quiet", { owner: "owner-ext" });
    inst.notice = false;
    register(app, inst);
    expect(await inst.direct("owner")).not.toBeNull();
    await notify(app, { userId: "owner", title: "提醒", body: "项目 A", urgency: "urgent" });
    await settle();
    expect(sent).toEqual([]);
  });

  // 同名渠道 id 在两个 App 之间不隔离（会话补发和主人身份是按渠道 id 全局登记的表），见 registry.ts 开头。
  it("渠道 id 不同的两个 App 互不串：提问、展示、列表只给登记它的 App", async () => {
    const mine = textChannel(app, "fake-mine", { owner: "owner-a" });
    const theirs = textChannel(other, "fake-theirs", { owner: "owner-b" });
    const asked: string[] = [];
    mine.inst.asks = { show: async (a) => (asked.push(`mine:${a.id}`), true) };
    theirs.inst.asks = { show: async (a) => (asked.push(`theirs:${a.id}`), true) };
    const viewed: string[] = [];
    mine.inst.view = async (v) => (viewed.push(`mine:${v.id}`), true);
    theirs.inst.view = async (v) => (viewed.push(`theirs:${v.id}`), true);
    register(app, mine.inst);
    register(other, theirs.inst);
    expect(channelList(app)).toEqual([mine.inst]);
    expect(channelList(other)).toEqual([theirs.inst]);
    expect(channelOf(app, "fake-theirs")).toBeNull();
    const a = await createAsk(other, { runId: null, userId: "owner", question: "另一个 App 的提问？", options: [{ label: "好" }] });
    await settle();
    expect(asked).toEqual([`theirs:${a.id}`]);
    const thread = await createThread(other, { spaceId: "personal", channel: "fake-theirs", key: "room-b", userId: "owner", settings: {} });
    await run(other.db, "insert into ui_views(id,run_id,conversation_id,user_id,title,components,created_at) values(?,?,?,?,?,?,?)", "view-b", "run-view-b", thread.id, "owner", "进度", "[]", now());
    await showSuggestions(other, "run-view-b");
    expect(viewed).toEqual(["theirs:view-b"]);
    expect(await resolveIdentity(app, "fake-theirs", "owner-b")).toBeNull();
    expect(await resolveIdentity(other, "fake-theirs", "owner-b")).toBe("owner");
    expect(await sendTo(app, { channel: "fake-theirs", chatId: "x", kind: "p2p" }, "不该发出")).toBeNull();
    expect(theirs.sent).toEqual([]);
  });

  it("sendTo 按 maxLength 切分；reach 先看 prefer，再按登记顺序", async () => {
    const first = textChannel(app, "fake-first", { maxLength: 40 });
    const second = textChannel(app, "fake-second", { owner: "owner-2" });
    const third = textChannel(app, "fake-third", { owner: "owner-3" });
    register(app, first.inst); register(app, second.inst); register(app, third.inst);
    const ref = await sendTo(app, { channel: "fake-first", chatId: "room", kind: "group" }, "a".repeat(30) + "\n" + "b".repeat(30) + "\n" + "c".repeat(10));
    expect(first.sent.map((s) => s.text)).toEqual(["a".repeat(30), "b".repeat(30), "c".repeat(10)]);
    expect(ref).toEqual({ channel: "fake-first", chatId: "room", messageId: "m3" });
    expect(await reach(app, "owner")).toEqual({ channel: "fake-second", chatId: "owner-2", kind: "p2p" });
    expect(await reach(app, "owner", "fake-third")).toEqual({ channel: "fake-third", chatId: "owner-3", kind: "p2p" });
    expect((await reach(app, "owner", "fake-first"))?.channel).toBe("fake-second");
    expect(await reach(app, "u-nobody")).toBeNull();
  });

  it("长消息分段不会把表情或生僻字拆成两半", async () => {
    const { inst, sent } = textChannel(app, "fake-unicode", { maxLength: 4 });
    register(app, inst);
    const text = "资料见📚和𠀀字";
    await sendTo(app, { channel: inst.id, chatId: "room", kind: "group" }, text);
    expect(sent.map((s) => s.text)).toEqual(["资料见", "📚和", "𠀀字"]);
    expect(sent.map((s) => Buffer.from(s.text).toString()).join("")).toBe(text);
  });

  it("clearChannels 清空后能恢复，原来的撤销函数照样有效", async () => {
    const { inst, sent } = textChannel(app, "fake-reset", { owner: "owner-r" });
    const undo = register(app, inst);
    const restore = clearChannels();
    expect(channelOf(app, "fake-reset")).toBeNull();
    await notify(app, { userId: "owner", title: "清空时", urgency: "urgent" });
    await settle();
    expect(sent).toEqual([]);
    restore();
    expect(channelOf(app, "fake-reset")).toBe(inst);
    expect(await resolveIdentity(app, "fake-reset", "owner-r")).toBe("owner");
    undo();
    expect(channelOf(app, "fake-reset")).toBeNull();
  });

  it("声明 onSendError 时中途失败停止分段，默认异常仍抛出且 null 引用仍继续发送", async () => {
    for (const stop of [false, true]) {
      const { inst } = textChannel(app, `fake-failure-${stop}`, { maxLength: 4 });
      const parts: string[] = [];
      const error = new Error("示例发送失败");
      inst.send = async (_to, text) => { parts.push(text); if (parts.length === 2) throw error; return null; };
      if (stop) inst.onSendError = vi.fn();
      register(app, inst);
      const to: ChatAddress = { channel: inst.id, chatId: "room", kind: "p2p" };
      const sending = sendTo(app, to, "aaaabbbbcccc");
      if (stop) {
        await expect(sending).resolves.toBeNull();
        expect(inst.onSendError).toHaveBeenCalledWith(error);
      } else await expect(sending).rejects.toBe(error);
      expect(parts).toEqual(["aaaa", "bbbb"]);
      parts.length = 0;
      inst.send = async (_to, text) => { parts.push(text); return null; };
      expect(await sendTo(app, to, "aaaabbbbcccc")).toBeNull();
      expect(parts).toEqual(["aaaa", "bbbb", "cccc"]);
    }
  });

  it("插件实例的分段失败只记状态，会话补发仍返回成功，通知同样停止余下分段；下一次成功清除错误", async () => {
    const p = { manifest: { id: "fake-plugin", name: "示例插件" }, channels: [], env: { settings: () => ({}) } } as unknown as LoadedPlugin;
    const parts: string[] = [];
    const close = vi.fn();
    const channel = registerPluginChannel(app, p, {
      id: "chat", label: "示例渠道", maxLength: 4, owner: () => "owner-ext", close,
      send: async (_to, text) => { parts.push(text); if (parts.length === 2) throw new Error("示例发送失败"); },
    });
    undos.push(() => channel.stop());
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const to: ChatAddress = { channel: channel.state.id, chatId: "room", kind: "p2p" };
    await sendTo(app, to, "aaaabbbbcccc");
    expect(parts).toEqual(["aaaa", "bbbb"]);
    expect(channel.state.lastError).toBe("示例发送失败");
    parts.length = 0;
    const thread = await createThread(app, { spaceId: "personal", channel: to.channel, key: to.chatId, userId: "owner" });
    expect(await deliverToThread(app, thread.id, "aaaabbbbcccc")).toBe(true);
    expect(parts).toEqual(["aaaa", "bbbb"]);
    parts.length = 0;
    await notify(app, { userId: "owner", title: "aaaa", body: "bbbbcccc", urgency: "urgent" });
    await settle();
    expect(parts).toEqual(["aaaa", "bbbb"]);
    parts.length = 0;
    await sendTo(app, to, "恢复");
    expect(parts).toEqual(["恢复"]);
    expect(channel.state.lastError).toBeNull();
    channel.stop(); channel.stop();
    await settle();
    expect(close).toHaveBeenCalledTimes(1);
    expect(channelOf(app, to.channel)).toBeNull();
  });

  it("插件并发发送时，一条成功消息不会让另一条失败消息继续分段", async () => {
    const p = { manifest: { id: "fake-concurrent", name: "示例插件" }, channels: [], env: { settings: () => ({}) } } as unknown as LoadedPlugin;
    const parts: string[] = [];
    const channel = registerPluginChannel(app, p, {
      id: "chat", label: "示例渠道", maxLength: 4,
      send: async (_to, text) => { parts.push(text); if (text === "aaaa") throw new Error("示例发送失败"); },
    });
    undos.push(() => channel.stop());
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const to: ChatAddress = { channel: channel.state.id, chatId: "room", kind: "p2p" };
    await Promise.all([sendTo(app, to, "aaaabbbb"), sendTo(app, to, "恢复")]);
    expect(parts).toEqual(["aaaa", "恢复"]);
    expect(channel.state.lastError).toBeNull();
  });
});

describe("receiveMessage", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-channel-registry-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" } }] }, sessions: { mergeMs: 0 } }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(async () => { await releaseAll(); await server.close(); });
  const msg = (senderId: string, extra: Partial<Parameters<typeof receiveMessage>[2]> = {}) =>
    ({ address: { channel: "fake-in", chatId: senderId, kind: "p2p" as const }, senderId, text: "项目 A 进展", messageId: `m-${Math.random()}`, addressed: true, ...extra });

  it("空文本默认过滤，allowEmptyText 允许进入会话但仍检查点名、身份和实例存活", async () => {
    const answer = vi.spyOn(common, "answerFromChannel").mockResolvedValue(null);
    const { inst, sent } = textChannel(app, "fake-in", { owner: "owner-in" });
    const undo = register(app, inst);
    const empty = msg("owner-in", { text: "", address: { channel: inst.id, chatId: "room", kind: "group" } });
    await receiveMessage(app, inst, empty);
    expect(answer).not.toHaveBeenCalled();
    await receiveMessage(app, inst, { ...empty, allowEmptyText: true });
    expect(answer).toHaveBeenCalledExactlyOnceWith(app, expect.objectContaining({ text: "", isGroup: true, userId: "owner" }));
    await receiveMessage(app, inst, { ...empty, allowEmptyText: true, addressed: false });
    await receiveMessage(app, inst, { ...empty, allowEmptyText: true, senderId: "unknown" });
    undo();
    await receiveMessage(app, inst, { ...empty, allowEmptyText: true });
    expect(answer).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([]);
  });

  it("空回答默认发占位文字，emptyAnswer 为 null 时不发", async () => {
    vi.spyOn(common, "answerFromChannel").mockResolvedValue("");
    const { inst, sent } = textChannel(app, "fake-in", { owner: "owner-in" });
    register(app, inst);
    await receiveMessage(app, inst, msg("owner-in"));
    expect(sent.map((s) => s.text)).toEqual(["（没有回答）"]);
    inst.emptyAnswer = null;
    await receiveMessage(app, inst, msg("owner-in"));
    expect(sent).toHaveLength(1);
  });

  it("异常默认回聊天，onTurnError 可以接住异常并决定不发", async () => {
    const error = new Error("示例处理失败");
    vi.spyOn(common, "answerFromChannel").mockRejectedValue(error);
    const { inst, sent } = textChannel(app, "fake-in", { owner: "owner-in" });
    register(app, inst);
    await receiveMessage(app, inst, msg("owner-in"));
    expect(sent.map((s) => s.text)).toEqual(["处理失败：示例处理失败"]);
    inst.onTurnError = vi.fn(() => null);
    await receiveMessage(app, inst, msg("owner-in"));
    expect(inst.onTurnError).toHaveBeenCalledWith(error);
    expect(sent).toHaveLength(1);
  });

  it("没绑主人时陌生人的私聊回提示，群里不回，不开运行", async () => {
    const { inst, sent } = textChannel(app, "fake-in");
    inst.unboundHint = (id) => `请在设置里填主人的 id：${id}`;
    register(app, inst);
    await receiveMessage(app, inst, msg("stranger"));
    expect(sent).toEqual([{ to: { channel: "fake-in", chatId: "stranger", kind: "p2p" }, text: "请在设置里填主人的 id：stranger" }]);
    await receiveMessage(app, inst, msg("stranger", { address: { channel: "fake-in", chatId: "room", kind: "group" } }));
    expect(sent).toHaveLength(1);
    expect(await one(app.db, "select count(*) n from runs where kind='ask'")).toEqual({ n: 0 });
  });

  it("spaceId 和 context 原样交给这一轮：新会话建在指定空间，这一轮记下前文", async () => {
    const { inst, sent } = textChannel(app, "fake-in", { owner: "owner-in" });
    register(app, inst);
    const space = await createSpace(app, { name: "项目 A" });
    const context = "小王：项目 A 的接口改好了\n小林：明天联调";
    await receiveMessage(app, inst, msg("owner-in", { address: { channel: "fake-in", chatId: "room", kind: "group", topicId: "t1" }, spaceId: space.id, context }));
    const thread = (await one<{ id: string; space_id: string }>(app.db, "select id, space_id from conversations where channel='fake-in'"))!;
    expect(thread.space_id).toBe(space.id);
    const metas = (await all<{ meta: string }>(app.db, "select meta from messages where conversation_id=? and role='user'", thread.id)).map((m) => JSON.parse(m.meta));
    expect(metas.at(-1)).toMatchObject({ context });
    expect(sent.at(-1)?.to).toEqual({ channel: "fake-in", chatId: "room", kind: "group", topicId: "t1" });
    expect(JSON.parse(sent.at(-1)!.text).msgs).toEqual(["项目 A 进展"]);
  }, 60000);
});
