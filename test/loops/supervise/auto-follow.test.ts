import { afterEach, expect, it, vi } from "vitest";
import { autoFollowFor, ensureAutoFollow } from "../../../src/loops/supervise/auto-follow.ts";
import { flushRecoveredReplies, receive } from "../../../src/kernel/agent/session/inbox.ts";
import { changeLongTask, getLongTask } from "../../../src/loops/supervise/long-tasks.ts";
import { editAutoBrief, submitSupervisorReport } from "../../../src/loops/supervise/supervisor-report.ts";
import { answerAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { settingsPatch } from "../../../src/kernel/identity/settings-sections.ts";
import type { App } from "../../../src/core/app.ts";
import { all, one, run, dbTurn } from "../../../src/core/db.ts";
import { conversationMessages, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { setupLarkBot } from "../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { onLarkSent, setLarkClient, setMentionResolver } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { setChatSettings } from "../../../src/kernel/agent/session/threads.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp, testLarkConfig, rested } from "../../helpers.ts";
import { planned, setup as study } from "../studies/study-round-fixture.ts";
import { proposeDirections } from "../../../src/loops/studies/service.ts";
import { followStudy } from "../../../src/loops/studies/auto-follow.ts";

const opened: App[] = [];
async function setup() {
  const app = await testApp();
  opened.push(app);
  app.config.agents.profiles.push({ id: "demo", transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000 });
  app.config.longTasks.supervisor = { profile: "demo" };
  const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  const source = { kind: "code" as const, sourceId: "work", userId: "owner", spaceId: "personal", threadId: thread.id, goal: "  检查入口\n保留目标原话。 " };
  return { app, thread, source };
}
afterEach(() => { for (const app of opened.splice(0)) app.db.close(); });

it("自动挂接只通知一次；首版报告生效，发起人可在进度卡修改必问清单", async () => {
  const { app, source, thread } = await setup();
  const task = (await ensureAutoFollow(app, source))!;
  expect((await ensureAutoFollow(app, source))?.id).toBe(task.id);
  expect(task).toMatchObject({ goal: source.goal, sourceKind: "code", sourceId: "work", status: "active" });
  const messages = await conversationMessages(app, thread.id);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({ text: expect.stringContaining("由 demo 跟进"), meta: { autoFollowId: task.id } });
  const round = (await one<{ id: string }>(app.db, "select id from runs where lane=?", "supervisor:" + task.id))!;
  await run(app.db, "update runs set status='running' where id=?", round.id);
  const brief = { doneWhen: ["能从原会话退出"], scope: ["src"], constraints: ["使用假数据"], outOfScope: [] };
  const report = await submitSupervisorReport(app, round.id, { stage: "核对", status: "on-track", brief,
    goalCheck: [], decisions: [], actions: [], askOwner: [], progress: { done: [], doing: [], next: [] } });
  const active = await getLongTask(app, task.id);
  expect(active).toMatchObject({ brief, confirmedAt: expect.any(String) });
  expect(report).toContain("必须问本人的事");
  expect(await listAsks(app, { conversationId: task.threadId })).toEqual([]);
  await editAutoBrief(app, active);
  const [ask] = await listAsks(app, { conversationId: task.threadId });
  await answerAsk(app, ask.id, { by: task.userId, value: { doneWhen: "原会话退出", outOfScope: "", scope: "src", constraints: "保持数据", mustAsk: "修改测试预算" } });
  expect((await getLongTask(app, task.id)).brief.mustAsk).toEqual(["修改测试预算"]);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const view = await server.inject("/api/long-tasks/" + task.id);
    expect(view.json().progressText).toContain("修改测试预算");
    expect(report).not.toContain("修改测试预算");
  } finally { await server.close(); }
});

it("原会话退出后保留历史，重启时相同来源也不会再接管", async () => {
  const { app, thread, source } = await setup();
  const task = (await ensureAutoFollow(app, source))!;
  const result = await receive(app, { userId: "owner", conversationId: thread.id, text: "别跟了！" });
  expect(result).toMatchObject({ runId: null, reply: expect.stringContaining("退出") });
  expect(await autoFollowFor(app, source.kind, source.sourceId)).toBeNull();
  expect(await ensureAutoFollow(app, source)).toBeNull();
  expect(await getLongTask(app, task.id)).toMatchObject({ status: "ended", goal: source.goal });
  expect((await conversationMessages(app, thread.id))[0].meta).not.toHaveProperty("autoFollowId");
  expect((await changeLongTask(app, task.id, { action: "detach" })).status).toBe("ended");
});

it("研究重新交给跟进后，旧的退出按钮不改变新一轮的确认人", async () => {
  const { app, item, s, by } = await study({}, "manual", true);
  const first = (await autoFollowFor(app, "study", item.id))!;
  await proposeDirections(app, { item: item.id, directions: [planned(1)] }, await by());
  await changeLongTask(app, first.id, { action: "detach" });
  expect((await s("plan")).waitingOn).toBe("owner");
  const next = await followStudy(app, item.id, first.userId);
  expect(next.id).not.toBe(first.id);
  const pending = await s("plan");
  expect(pending.waitingOn).toBe("跟进助手");
  await changeLongTask(app, first.id, { action: "detach" });
  expect(await s("plan")).toMatchObject({ waitingOn: "跟进助手", askId: pending.askId });
  expect(await listAsks(app, { status: "pending" })).toEqual([]);
  await changeLongTask(app, next.id, { action: "end" });
  expect((await s("plan")).waitingOn).toBe("owner");
  expect((await listAsks(app, { status: "pending" })).map(ask => ask.id)).toEqual([pending.askId]);
});

it("同一原会话内有多个自动跟进时按按钮对应的任务退出", async () => {
  const { app, thread, source } = await setup();
  const a = (await ensureAutoFollow(app, source))!;
  const b = (await ensureAutoFollow(app, { ...source, sourceId: "second" }))!;
  expect((await receive(app, { userId: "owner", conversationId: thread.id, text: "不用跟进" })).runId).toBeTruthy();
  await changeLongTask(app, a.id, { action: "detach" });
  expect((await getLongTask(app, b.id)).status).toBe("active");
});

it("各类开关独立，保存单项设置保留其余门槛和跟进 AI", async () => {
  const { app, source } = await setup();
  expect(app.config.longTasks.auto).toEqual({ code: true, studies: true, agentWork: true, minTasks: 6, minRounds: 3 });
  for (const kind of ["study", "code", "agentWork"] as const) {
    const key = kind === "study" ? "studies" : kind;
    app.config.longTasks.auto[key] = false;
    expect(await ensureAutoFollow(app, { ...source, kind })).toBeNull();
    app.config.longTasks.auto[key] = true;
  }
  expect(await all(app.db, "select id from long_tasks")).toEqual([]);
  expect(settingsPatch(app.config, { longTasks: { auto: { studies: false } } }).longTasks).toMatchObject({
    supervisor: { profile: "demo" }, auto: { studies: false, code: true, agentWork: true, minTasks: 6, minRounds: 3 },
  });
});

it("飞书原群的退出按钮核对发起人，也接受本人不带 @ 的明确退出词", async () => {
  const { app, source } = await setup();
  const config = testLarkConfig(app);
  config.appId = "cli_fixture";
  config.ownerOpenId = "ou_owner";
  const chatId = "oc_project";
  const thread = await createThread(app, { userId: "owner", spaceId: source.spaceId, channel: "lark", key: chatId, settings: { group: true } });
  await setChatSettings(app, "lark", chatId, { mode: "chat", spaceId: source.spaceId });
  const post = vi.fn(async () => ({ code: 0, data: { message_id: "om_notice" } }));
  const reply = vi.fn(async () => ({ code: 0, data: { message_id: "om_reply" } }));
  const bot = await setupLarkBot(app, "main", {
    request: async () => ({ bot: { open_id: "ou_bot" } }),
    im: { message: { create: post, reply }, chat: { get: async () => ({ data: { name: "项目群" } }) } },
  });
  try {
    const first = (await ensureAutoFollow(app, { ...source, threadId: thread.id }))!;
    await vi.waitFor(() => expect(post).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ content: expect.stringContaining('"action":"detach"') }),
    })));
    const click = (user: string) => handleCardAction(app, { operator: { open_id: user },
      context: { open_message_id: "om_notice" }, action: { value: { action: "detach" } } });
    await click("ou_visitor");
    expect((await getLongTask(app, first.id)).status).toBe("active");
    await click("ou_owner");
    expect((await getLongTask(app, first.id)).status).toBe("ended");
    const second = (await ensureAutoFollow(app, { ...source, sourceId: "second", threadId: thread.id }))!;
    await bot.message({ sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } }, message: {
      message_id: "om_opt_out", chat_id: chatId, chat_type: "group", create_time: String(Date.now()),
      message_type: "text", content: JSON.stringify({ text: "不用跟进" }), mentions: [],
    } });
    await bot.settled();
    expect((await getLongTask(app, second.id)).status).toBe("ended");
    expect(await all(app.db, "select id from runs where kind='ask'")).toEqual([]);
  } finally {
    onLarkSent(null);
    setMentionResolver(null);
    setLarkClient(null);
  }
});

it("跟进提示发出前任务已经结束：不发，留在原会话", async () => {
  const { app, source } = await setup();
  const thread = await createThread(app, { userId: "owner", spaceId: source.spaceId, channel: "lark", key: "oc_fixture", settings: { group: true } });
  const post = vi.fn(async () => ({ code: 0, data: { message_id: "om_card" } }));
  await setupLarkBot(app, "main", { request: async () => ({ bot: { open_id: "ou_fixture_bot" } }), im: { message: { create: post, reply: post } } });
  try {
    const task = await dbTurn(async () => {
      const made = (await ensureAutoFollow(app, { ...source, threadId: thread.id }))!;
      await run(app.db, "update long_tasks set status='ended' where id=?", made.id);
      return made;
    });
    await rested();
    await flushRecoveredReplies(app);
    expect(post).not.toHaveBeenCalled();
    expect((await conversationMessages(app, thread.id))[0].meta).toMatchObject({ autoFollowId: task.id });
    expect(await all(app.db, "select key from kv where key glob 'recovered-reply:*'")).toEqual([]);
  } finally { onLarkSent(null); setMentionResolver(null); setLarkClient(null); }
});
