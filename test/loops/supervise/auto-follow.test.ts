import { afterEach, expect, it, vi } from "vitest";
import { autoFollowFor, ensureAutoFollow } from "../../../src/loops/supervise/auto-follow.ts";
import { flushRecoveredReplies, receive } from "../../../src/kernel/agent/session/inbox.ts";
import { changeLongTask, getLongTask } from "../../../src/loops/supervise/long-tasks.ts";
import { editAutoBrief, submitSupervisorReport } from "../../../src/loops/supervise/supervisor-report.ts";
import { answerAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { settingsPatch } from "../../../src/kernel/identity/settings-sections.ts";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../src/core/users.ts";
import { conversationMessages, createThread, updateThread } from "../../../src/kernel/agent/session/threads.ts";
import { setupLarkBot } from "../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { onLarkSent, setLarkClient, setMentionResolver } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { setChatSettings } from "../../../src/kernel/agent/session/threads.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

const opened: App[] = [];
function setup() {
  const app = testApp();
  opened.push(app);
  app.config.agents.profiles.push({ id: "demo", transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000 });
  app.config.longTasks.supervisor = { profile: "demo" };
  const thread = createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  const source = { kind: "code" as const, sourceId: "work", userId: "owner", spaceId: "personal", threadId: thread.id, goal: "  检查入口\n保留目标原话。 " };
  return { app, thread, source };
}
afterEach(() => { for (const app of opened.splice(0)) app.db.close(); });

it("自动挂接只通知一次；首版报告生效，发起人可在进度卡修改必问清单", async () => {
  const { app, source, thread } = setup();
  const task = ensureAutoFollow(app, source)!;
  expect(ensureAutoFollow(app, source)?.id).toBe(task.id);
  expect(task).toMatchObject({ goal: source.goal, sourceKind: "code", sourceId: "work", status: "active" });
  const messages = conversationMessages(app, thread.id);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({ text: expect.stringContaining("由 demo 跟进"), meta: { autoFollowId: task.id } });
  const round = one<{ id: string }>(app.db, "select id from runs where lane=?", "supervisor:" + task.id)!;
  run(app.db, "update runs set status='running' where id=?", round.id);
  const brief = { doneWhen: ["能从原会话退出"], scope: ["src"], constraints: ["使用假数据"], outOfScope: [] };
  const report = await submitSupervisorReport(app, round.id, { stage: "核对", status: "on-track", brief,
    goalCheck: [], decisions: [], actions: [], askOwner: [], progress: { done: [], doing: [], next: [] } });
  const active = getLongTask(app, task.id);
  expect(active).toMatchObject({ brief, confirmedAt: expect.any(String) });
  expect(report).toContain("必须问本人的事");
  expect(listAsks(app, { conversationId: task.threadId })).toEqual([]);
  editAutoBrief(app, active);
  const [ask] = listAsks(app, { conversationId: task.threadId });
  await answerAsk(app, ask.id, { by: task.userId, value: { doneWhen: "原会话退出", outOfScope: "", scope: "src", constraints: "保持数据", mustAsk: "修改测试预算" } });
  expect(getLongTask(app, task.id).brief.mustAsk).toEqual(["修改测试预算"]);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const view = await server.inject("/api/long-tasks/" + task.id);
    expect(view.json().progressText).toContain("修改测试预算");
    expect(report).not.toContain("修改测试预算");
  } finally { await server.close(); }
});

it("原会话退出后保留历史，重启时相同来源也不会再接管", async () => {
  const { app, thread, source } = setup();
  const task = ensureAutoFollow(app, source)!;
  const result = await receive(app, { userId: "owner", conversationId: thread.id, text: "别跟了！" });
  expect(result).toMatchObject({ runId: null, reply: expect.stringContaining("退出") });
  expect(autoFollowFor(app, source.kind, source.sourceId)).toBeNull();
  expect(ensureAutoFollow(app, source)).toBeNull();
  expect(getLongTask(app, task.id)).toMatchObject({ status: "ended", goal: source.goal });
  expect(conversationMessages(app, thread.id)[0].meta).not.toHaveProperty("autoFollowId");
  expect((await changeLongTask(app, task.id, { action: "detach" })).status).toBe("ended");
});

it("同一原会话内有多个自动跟进时按按钮对应的任务退出", async () => {
  const { app, thread, source } = setup();
  const a = ensureAutoFollow(app, source)!;
  const b = ensureAutoFollow(app, { ...source, sourceId: "second" })!;
  expect((await receive(app, { userId: "owner", conversationId: thread.id, text: "不用跟进" })).runId).toBeTruthy();
  await changeLongTask(app, a.id, { action: "detach" });
  expect(getLongTask(app, b.id).status).toBe("active");
});

it("各类开关独立，保存单项设置保留其余门槛和跟进 AI", () => {
  const { app, source } = setup();
  expect(app.config.longTasks.auto).toEqual({ code: true, studies: true, agentWork: true, minTasks: 6, minRounds: 3 });
  for (const kind of ["study", "code", "agentWork"] as const) {
    const key = kind === "study" ? "studies" : kind;
    app.config.longTasks.auto[key] = false;
    expect(ensureAutoFollow(app, { ...source, kind })).toBeNull();
    app.config.longTasks.auto[key] = true;
  }
  expect(all(app.db, "select id from long_tasks")).toEqual([]);
  expect(settingsPatch(app.config, { longTasks: { auto: { studies: false } } }).longTasks).toMatchObject({
    supervisor: { profile: "demo" }, auto: { studies: false, code: true, agentWork: true, minTasks: 6, minRounds: 3 },
  });
});

it("飞书原群的退出按钮核对发起人，也接受本人不带 @ 的明确退出词", async () => {
  const { app, source } = setup();
  const config = testLarkConfig(app);
  config.appId = "cli_fixture";
  config.ownerOpenId = "ou_owner";
  const chatId = "oc_project";
  const thread = createThread(app, { userId: "owner", spaceId: source.spaceId, channel: "lark", key: chatId, settings: { group: true } });
  setChatSettings(app, "lark", chatId, { mode: "chat", spaceId: source.spaceId });
  const post = vi.fn(async () => ({ code: 0, data: { message_id: "om_notice" } }));
  const reply = vi.fn(async () => ({ code: 0, data: { message_id: "om_reply" } }));
  const bot = await setupLarkBot(app, "main", {
    request: async () => ({ bot: { open_id: "ou_bot" } }),
    im: { message: { create: post, reply }, chat: { get: async () => ({ data: { name: "项目群" } }) },
      chatMembers: { get: async () => ({ data: { items: [{ member_id: "ou_owner" }], has_more: false } }) } },
  });
  try {
    const first = ensureAutoFollow(app, { ...source, threadId: thread.id })!;
    await vi.waitFor(() => expect(post).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ content: expect.stringContaining('"action":"detach"') }),
    })));
    const click = (user: string) => handleCardAction(app, { operator: { open_id: user },
      context: { open_message_id: "om_notice" }, action: { value: { action: "detach" } } });
    await click("ou_visitor");
    expect(getLongTask(app, first.id).status).toBe("active");
    await click("ou_owner");
    expect(getLongTask(app, first.id).status).toBe("ended");
    const second = ensureAutoFollow(app, { ...source, sourceId: "second", threadId: thread.id })!;
    await bot.message({ sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } }, message: {
      message_id: "om_opt_out", chat_id: chatId, chat_type: "group", create_time: String(Date.now()),
      message_type: "text", content: JSON.stringify({ text: "不用跟进" }), mentions: [],
    } });
    await bot.settled();
    expect(getLongTask(app, second.id).status).toBe("ended");
    expect(all(app.db, "select id from runs where kind='ask'")).toEqual([]);
  } finally {
    onLarkSent(null);
    setMentionResolver(null);
    setLarkClient(null);
  }
});


function noticeTarget(app: App, spaceId: string, settings: Parameters<typeof createThread>[1]["settings"]) {
  const config = testLarkConfig(app);
  config.appId = "cli_fixture";
  config.ownerOpenId = "ou_owner";
  return createThread(app, { userId: "owner", spaceId, channel: "lark", key: "oc_fixture", settings });
}
function noticeFixture(create = vi.fn(async () => ({ data: { message_id: "om_card" } })), get = vi.fn(async () =>
  ({ data: { items: [{ member_id: "ou_owner" }], has_more: false } }))) {
  return { request: async () => ({ bot: { open_id: "ou_fixture_bot" } }), im: { message: { create, reply: create }, chatMembers: { get } } };
}
function resetBot() { onLarkSent(null); setMentionResolver(null); setLarkClient(null); }

it("合成群不能证明当前成员时不发，也不会在后来重新入群后补发旧提示", async () => {
  const { app, source } = setup();
  const thread = noticeTarget(app, source.spaceId, { group: true });
  const post = vi.fn(async () => ({ data: { message_id: "om_card" } }));
  const members = vi.fn(async () => ({ data: { items: [] as { member_id: string }[], has_more: false } }));
  await setupLarkBot(app, "main", noticeFixture(post, members));
  try {
    const task = ensureAutoFollow(app, { ...source, threadId: thread.id })!;
    await vi.waitFor(() => expect(conversationMessages(app, thread.id)[0].meta).toMatchObject({ recoverSuppressed: "destination-not-authorized" }));
    expect(members).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
    members.mockResolvedValue({ data: { items: [{ member_id: "ou_owner" }], has_more: false } });
    expect(ensureAutoFollow(app, { ...source, threadId: thread.id })?.id).toBe(task.id);
    await flushRecoveredReplies(app);
    expect(post).not.toHaveBeenCalled();
  } finally { resetBot(); }
});

it.each(["话题变更", "任务已退出", "群绑定变更", "飞书帐号被绑定到另一人"] as const)("等待群成员核验时%s，原通知不外发", async reason => {
  const { app, source } = setup();
  const thread = noticeTarget(app, source.spaceId, { group: true, lastTopicId: "omt_one", lastMessageId: "om_one" });
  const post = vi.fn(async () => ({ data: { message_id: "om_card" } }));
  type Members = { data: { items: { member_id: string }[]; has_more: boolean } };
  let release!: (value: Members) => void;
  const members = vi.fn(() => new Promise<Members>(resolve => { release = resolve; }));
  await setupLarkBot(app, "main", noticeFixture(post, members));
  try {
    const task = ensureAutoFollow(app, { ...source, threadId: thread.id })!;
    await vi.waitFor(() => expect(members).toHaveBeenCalledTimes(1));
    if (reason === "话题变更") updateThread(app, thread.id, { settings: { ...thread.settings, lastTopicId: "omt_two", lastMessageId: "om_two" } });
    else if (reason === "群绑定变更") testLarkConfig(app).appId = "cli_changed";
    else if (reason === "飞书帐号被绑定到另一人") {
      const other = createUser(app, { name: "合成管理员", id: "fixture-admin", role: "admin" });
      linkIdentity(app, other.id, "lark", "ou_owner", { appId: "cli_fixture", verified: true });
    } else await changeLongTask(app, task.id, { action: "detach" });
    release({ data: { items: [{ member_id: "ou_owner" }], has_more: false } });
    await vi.waitFor(() => expect(conversationMessages(app, thread.id)[0].meta).toMatchObject({ recoverSuppressed: "destination-not-authorized" }));
    expect(post).not.toHaveBeenCalled();
  } finally { resetBot(); }
});

it.each(["结果未知", "锚点已撤回", "没有回执 ID"] as const)("合成话题回复原锚点遇到%s，不改投也不补投", async outcome => {
  const { app, source } = setup();
  const thread = noticeTarget(app, source.spaceId, { group: true, lastTopicId: "omt_one", lastMessageId: "om_one" });
  const fixture = noticeFixture();
  const reply = vi.fn(async () => {
    if (outcome === "没有回执 ID") return { code: 0, data: {} };
    throw new Error(outcome === "锚点已撤回" ? "230011 fixture recalled message" : "合成回复结果未知");
  });
  const post = fixture.im.message.create;
  await setupLarkBot(app, "main", { ...fixture, im: { ...fixture.im, message: { create: post, reply } } });
  try {
    const task = ensureAutoFollow(app, { ...source, threadId: thread.id })!;
    await vi.waitFor(() => expect(conversationMessages(app, thread.id)[0].meta).toMatchObject({
      recoverSuppressed: outcome === "锚点已撤回" ? "destination-not-authorized" : "host-notice-delivery-uncertain",
    }));
    expect(conversationMessages(app, thread.id)[0].meta).not.toHaveProperty("deliveredAt");
    expect(reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      path: { message_id: "om_one" },
      data: expect.objectContaining({ reply_in_thread: true, content: expect.stringContaining('"action":"detach"') }),
    }));
    expect(ensureAutoFollow(app, { ...source, threadId: thread.id })?.id).toBe(task.id);
    await flushRecoveredReplies(app);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
    expect(all(app.db, "select key from kv where key glob 'recovered-reply:*'")).toEqual([]);
  } finally { resetBot(); }
});

it("没有可验证的机器人绑定时只留历史，绑定补齐后不传旧卡", async () => {
  const { app, source } = setup();
  const thread = noticeTarget(app, source.spaceId, { group: true });
  const post = vi.fn(async () => ({ data: { message_id: "om_card" } }));
  testLarkConfig(app).appId = "";
  await setupLarkBot(app, "main", noticeFixture(post));
  try {
    const task = ensureAutoFollow(app, { ...source, threadId: thread.id })!;
    expect(conversationMessages(app, thread.id)[0].meta).toMatchObject({ autoFollowId: task.id });
    testLarkConfig(app).appId = "cli_fixture";
    await setupLarkBot(app, "main", noticeFixture(post));
    await flushRecoveredReplies(app);
    expect(post).not.toHaveBeenCalled();
    expect(conversationMessages(app, thread.id)[0].meta).not.toHaveProperty("deliveredAt");
  } finally { resetBot(); }
});
