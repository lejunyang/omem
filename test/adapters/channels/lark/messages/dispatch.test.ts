import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import type { App } from "../../../../../src/core/app.ts";
import { dbAfter, dbTurn, one, run } from "../../../../../src/core/db.ts";
import * as channel from "../../../../../src/kernel/channels/events.ts";
import * as rules from "../../../../../src/loops/rules/engine.ts";
import { rulesJudging } from "../../../../../src/loops/rules/store.ts";
import * as situations from "../../../../../src/loops/situations/instances.ts";
import { setupLarkBot } from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import * as mentions from "../../../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import * as watch from "../../../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { dispatchLarkMessages, LARK_DISPATCH_ORDER } from "../../../../../src/adapters/channels/lark/messages/dispatch.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";

// 36603a5e5，行号相对 src/adapters/channels/lark/。
const before = {
  // bot/lark-bot.ts:185–202、413–464
  bot: [
    ["mention", "sync"], ["situation", "await"], ["groupAnswer", "await"],
    ["situationQuestion", "await"], ["direct", "sync"], ["rules", "start"], ["watch", "await"],
  ],
  // lark-personal.ts:206–220
  personal: [["watch", "await"], ["ruleEvents", "await"], ["rules", "start"], ["mention", "sync"]],
  // lark-member-capture.ts:92–105
  // 成员自己的“有人找你”排在关注后面，不挡关注。
  member: [["watch", "await"], ["mention", "await"]],
  // lark-personal.ts:309–315
  search: [["mention", "sync"]],
} as const;

it.each(["bot", "personal", "member", "search"] as const)("%s 沿用抽取前的入口顺序和等待方式", route => {
  expect(LARK_DISPATCH_ORDER[route]).toEqual(before[route]);
});

const app = {} as App;
const chatId = "oc_a", name = "项目 A", owner = "ou_self";
const message = {
  chatId, chatType: "group" as const, messageId: "om_1", senderId: "ou_wang", senderName: "小王",
  text: "进度如何", createTime: "100", topicId: "omt_1", mentionsBot: false, mentions: [owner],
};
const batch = {
  chatId, name, userId: "lin", messages: [
    { message_id: "om_1", msg_type: "text", create_time: "100", thread_id: "omt_1",
      sender: { id: "ou_wang", name: "小王" }, content: '{"text":"进度如何"}', mentions: [{ id: { open_id: owner } }] },
    { message_id: "om_2", msg_type: "system", create_time: "101", content: "群名已更新" },
  ],
};
const first = { id: "om_1", time: "100", sender: "小王", senderId: "ou_wang", text: "进度如何", topicId: "omt_1", mentions: [owner] };
const watched = [first, { id: "om_2", time: "101", sender: "?", senderId: undefined, text: "群名已更新", topicId: undefined, mentions: [] }];

afterEach(() => { vi.restoreAllMocks(); });

// 每个异步替身都到下一轮才完成。在此之前就调用了下一步或结束了分发，说明没有等它。
function record() {
  const calls: [string, string][] = [];
  let pending: [string, string] | undefined;
  function advance() {
    if (pending) pending[1] = "start";
    pending = undefined;
  }
  function sync(entry: string) {
    advance();
    calls.push([entry, "sync"]);
  }
  async function pause<T>(entry: string, value: T) {
    advance();
    const call: [string, string] = [entry, "await"];
    calls.push(call);
    pending = call;
    await setImmediate();
    if (pending === call) pending = undefined;
    return value;
  }
  const route = vi.spyOn(watch, "routeWatchedMessages").mockImplementation(() => pause("watch", 0));
  const emit = vi.spyOn(channel, "emitChannelEvents").mockImplementation(() => pause("rules", undefined));
  const queue = vi.spyOn(mentions, "queueMention").mockImplementation(async () => { sync("mention"); return null; });
  const personal = vi.spyOn(mentions, "queueMemberMention").mockImplementation(() => pause("mention", null));
  return { calls, advance, sync, pause, route, emit, queue, personal };
}

function bot(log: ReturnType<typeof record>) {
  const direct = vi.spyOn(watch, "answeredDirectly").mockResolvedValue(true);
  const input = {
    route: "bot" as const, message: { ...message, mentionsBot: true, mentions: ["ou_bot"] },
    result: { addressed: false, ruled: null }, keeps: true, main: true,
    asksBot: true, reviewCommand: false, botOpenId: "ou_bot", who: () => null, groupName: () => name,
    capture: () => log.sync("mention"), situation: () => log.pause("situation", undefined),
    groupAnswer: () => log.pause("groupAnswer", false), situationQuestion: () => log.pause("situationQuestion", false),
    supervisorTopic: () => { log.sync("direct"); return undefined; }, answersHumanGroupAsk: () => false, markAddressed: vi.fn(),
    rules: () => log.pause("rules", undefined),
  };
  return { input, direct };
}

it("机器人等持续跟进和提问认领，规则启动就交给关注", async () => {
  const log = record();
  const { input } = bot(log);
  await dispatchLarkMessages(app, input);
  log.advance();
  expect(log.calls).toEqual(LARK_DISPATCH_ORDER.bot);
  expect(log.route.mock.calls).toEqual([[app, chatId, name, [{ ...first, mentions: ["ou_bot"] }], { botOpenId: "ou_bot" }]]);
  expect(input.result.addressed).toBe(true);
  expect(input.result.ruled).toBeInstanceOf(Promise);
});

it("本人轮询等整批关注和规则事件构造，发出规则后立即排有人找你", async () => {
  const log = record();
  const events: channel.ChannelEvent[] = [{ key: "chat-new:oc_a", at: "100", kind: "chat-new", via: "capture" }];
  await dispatchLarkMessages(app, { ...batch, route: "personal", owner, kind: "topic", ruleEvents: () => log.pause("ruleEvents", events) });
  log.advance();
  expect(log.calls).toEqual(LARK_DISPATCH_ORDER.personal);
  expect(log.route.mock.calls).toEqual([[app, chatId, name, watched, { ownerId: owner }]]);
  expect(log.emit.mock.calls).toEqual([[app, events]]);
  expect(log.queue.mock.calls).toEqual([[app, { id: chatId, name, kind: "group" }, batch.messages, owner]]);
});

it("成员采集先等整批关注，沿用四个实参；再把存下的消息交给他自己的有人找你", async () => {
  const log = record();
  const kept = batch.messages.slice(0, 1);
  await dispatchLarkMessages(app, { ...batch, route: "member", kind: "group", kept, listened: true });
  log.advance();
  expect(log.calls).toEqual(LARK_DISPATCH_ORDER.member);
  expect(log.route.mock.calls).toEqual([[app, chatId, name, watched]]);
  expect(log.personal.mock.calls).toEqual([[app, "lin", { id: chatId, name, kind: "group" }, kept, true]]);
  // 没有人关注的群、私聊：不进关注，照样看是不是在找他。
  log.route.mockClear();
  await dispatchLarkMessages(app, { ...batch, route: "member", kind: "p2p", kept, listened: false });
  expect(log.route).not.toHaveBeenCalled();
  expect(log.personal).toHaveBeenLastCalledWith(app, "lin", { id: chatId, name, kind: "p2p" }, kept, true);
});

it("搜 @我同步排一条提前找到的消息", async () => {
  const log = record();
  const messages = batch.messages.slice(0, 1);
  expect(await dispatchLarkMessages(app, { ...batch, route: "search", messages, owner })).toBeUndefined();
  expect(log.calls).toEqual(LARK_DISPATCH_ORDER.search);
  expect(log.queue.mock.calls).toEqual([[app, { id: chatId, name, kind: "group" }, messages, owner, { ahead: true }]]);
});

it.each(["groupAnswer", "situationQuestion"] as const)("%s 接手后记下当场回答并停止分发", async claim => {
  const log = record();
  const { input, direct } = bot(log);
  input[claim] = () => log.pause(claim, true);
  await dispatchLarkMessages(app, input);
  const order = LARK_DISPATCH_ORDER.bot;
  expect(log.calls).toEqual(order.slice(0, order.findIndex(([entry]) => entry === claim) + 1));
  expect(input.markAddressed).toHaveBeenCalledWith(app, "lark:om_1");
  expect(direct).toHaveBeenCalledWith(app, chatId, "om_1");
  expect(input.result).toEqual({ addressed: false, ruled: null });
});

it("大批消息按顺序认领，中途允许另一会话写入，认领完才开始分发", async () => {
  const app = await testApp();
  testLarkConfig(app).replyClaim = "single";
  const messages = Array.from({ length: 70 }, (_, i) => ({ ...batch.messages[0], message_id: `om_${i}` }));
  const order: string[] = [];
  const marks: number[] = [];
  let seen = -1, writer: Promise<void> | undefined;
  vi.spyOn(watch, "watchReplyWindow").mockImplementation(async (app, _, __, m) => {
    await one(app.db, "select 1");
    order.push(m.id);
    writer ??= dbAfter(async () => {
      await run(app.db, "insert into kv(key,value) values(?,?)", "test-dispatch-writer", "ready");
      seen = order.length;
    });
    return null;
  });
  vi.spyOn(mentions, "mentionCandidate").mockResolvedValue(false);
  vi.spyOn(watch, "routeWatchedMessages").mockImplementation(async () => { marks.push(order.length); return 0; });
  vi.spyOn(channel, "emitChannelEvents").mockImplementation(async () => { marks.push(order.length); });
  vi.spyOn(mentions, "queueMention").mockResolvedValue(null);
  try {
    await dbTurn(() => dispatchLarkMessages(app, { ...batch, messages, userId: "owner", owner,
      kind: "group", route: "personal", ruleEvents: async () => [] }));
    await writer;
    expect(seen).toBeGreaterThan(0);
    expect(seen).toBeLessThan(messages.length);
    expect(order).toEqual(messages.map(m => m.message_id));
    expect(marks).toEqual([messages.length, messages.length]);
  } finally { app.db.close(); }
});

it("一条消息的认领失败仍会核对余下消息，并报出第一个错误", async () => {
  const app = await testApp();
  testLarkConfig(app).replyClaim = "single";
  const check = vi.spyOn(watch, "watchReplyWindow").mockRejectedValueOnce(new Error("首条失败")).mockRejectedValueOnce(new Error("另一条失败"));
  try {
    await expect(dispatchLarkMessages(app, { ...batch, userId: "owner", owner,
      kind: "group", route: "personal", ruleEvents: async () => [] })).rejects.toThrow("首条失败");
    expect(check).toHaveBeenCalledTimes(batch.messages.length);
  } finally { app.db.close(); }
});

it("本人采集构造规则事件失败仍给有人找你", async () => {
  const log = record();
  await dispatchLarkMessages(app, { ...batch, route: "personal", owner, kind: "p2p", ruleEvents: async () => { throw new Error("读取失败"); } });
  expect(log.emit).not.toHaveBeenCalled();
  expect(log.queue.mock.calls).toEqual([[app, { id: chatId, name, kind: "p2p" }, batch.messages, owner]]);
});

it("机器人收到 @ 本人的消息，采集时就按住分诊，关注结束后还等规则判断", async () => {
  const app = await testApp();
  testLarkConfig(app).ownerOpenId = owner;
  app.config.mentions.enabled = true;
  setLarkCliForTests(async () => ({ data: {} }));
  const client: any = new Proxy(() => {}, {
    get: (_, key) => key === "then" ? undefined : client,
    apply: () => Promise.resolve({ code: 0, bot: { open_id: "ou_bot" }, data: { name, user: { name: "小王" } } }),
  });
  const bot = await setupLarkBot(app, "main", client);
  const key = "lark:om_hold";
  const calls: string[] = [];
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const queue = vi.spyOn(mentions, "queueMention").mockImplementation(async () => {
    calls.push(rulesJudging(key) ? "held" : "free");
    return null;
  });
  vi.spyOn(situations, "endSituationSignal").mockImplementation(async () => { calls.push("signal"); return new Set(); });
  vi.spyOn(watch, "routeWatchedMessages").mockImplementation(async () => { calls.push("watch"); return 0; });
  const rule = vi.spyOn(rules, "dispatchRuleEvent").mockReturnValue(pending);
  try {
    await bot.message({ sender: { sender_type: "user", sender_id: { open_id: message.senderId } }, message: {
      message_id: "om_hold", chat_id: chatId, chat_type: "group", message_type: "text", create_time: String(Date.now()),
      content: JSON.stringify({ text: "@_user_1 进度如何" }), mentions: [{ key: "@_user_1", name: "小林", id: { open_id: owner } }],
    } });
    await bot.settled();
    expect(calls).toEqual(["held", "signal", "watch"]);
    expect(queue.mock.calls[0].slice(1)).toEqual([{ id: chatId, name, kind: "group" },
      [expect.objectContaining({ message_id: "om_hold", content: "@小林 进度如何" })], owner]);
    await vi.waitFor(() => expect(rule).toHaveBeenCalledOnce());
    expect(rulesJudging(key)).toBe(true);
    finish();
    await vi.waitFor(() => expect(rulesJudging(key)).toBe(false));
  } finally {
    finish();
    bot.stop();
    setLarkCliForTests(null);
    app.db.close();
  }
});
