import { afterEach, describe, expect, it, vi } from "vitest";
import { answerAsk, createAsk, getAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { ensureAutoFollow } from "../../../src/loops/supervise/auto-follow.ts";
import { changeLongTask, getLongTask, longTaskName, startLongTask, type LongTask } from "../../../src/loops/supervise/long-tasks.ts";
import { createRun, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { checkSupervisorTimer, patchSupervisorState, runSupervisor, supervisorState, wakeSupervisor } from "../../../src/loops/supervise/supervisor.ts";
import { flushSupervisorPush, submitSupervisorReport, sweepRepeatedQuestions, tellOwner } from "../../../src/loops/supervise/supervisor-report.ts";
import { reportSchema } from "../../../src/loops/supervise/supervisor-schema.ts";
import { resolveCitationsSync } from "../../../src/kernel/channels/citations.ts";
import { notificationCard } from "../../../src/adapters/channels/lark/cards/notification-cards.ts";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { larkNotificationOutlet } from "../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { askCard } from "../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { recordInteraction, setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import type { App } from "../../../src/core/app.ts";
import { all, run } from "../../../src/core/db.ts";
import { addNotificationSink, listNotifications, notificationHistory } from "../../../src/kernel/asks/notify.ts";
import { linkIdentity } from "../../../src/core/users.ts";
import { zonedParts } from "../../../src/core/util.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

const BRIEF = "把退款回调改成异步。\n\n## 背景\n" + "回调现在同步等下游，超时会重复入账。".repeat(40);
const base = reportSchema.parse({
  stage: "改回调", status: "on-track", goalCheck: ["回调改成异步"], progress: { done: ["读完了现有回调的入口"], doing: ["在改入账的幂等键"], next: ["补回归测试"] },
  decisions: [{ what: "先改入账", why: "重复入账的影响最大" }], actions: [], askOwner: [],
});
const question = { question: "回调失败后要不要自动重试三次？\n\n**现在** 失败只记日志。", options: ["重试", "不重试"], prefer: "重试", why: "下游偶发超时" };

const cleanups: (() => void)[] = [];
afterEach(() => { setLarkClient(null); for (const off of cleanups.splice(0)) off(); });

/** An auto-followed study whose first brief is in force already, unless `drafted` is false. */
async function setup(goal = BRIEF, drafted = true) {
  const app = await testApp();
  app.config.agents.profiles.push({ id: "stub", transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000 });
  // Quiet hours never cover the test's own hour unless a test sets them.
  app.config.notify.quietStart = app.config.notify.quietEnd = 0;
  const study = await upsertItem(app, undefined, { kind: "watch", title: "研究：退款回调改造（异步化、幂等、回归测试和上线前的对账核对）", spaceId: "personal", userId: "owner" }, "user");
  const task = await startLongTask(app, { spaceId: "personal", userId: "owner", goal, ai: { profile: "stub" } }, { kind: "study", id: study.id });
  if (drafted) await run(app.db, "update long_tasks set confirmed_at=created_at, brief=json_patch(brief,?) where id=?", JSON.stringify({ doneWhen: ["回调异步化并有回归测试"] }), task.id);
  return { app, task: await getLongTask(app, task.id) };
}
async function context(app: App, id: string) {
  await run(app.db, "update runs set status='running' where id=?", id);
  return { app, run: await getRun(app, id), signal: new AbortController().signal, event: () => {}, output: (data: Record<string, unknown>) => setRunOutput(app, id, data) };
}
let round = 0;
async function report(app: App, task: LongTask, patch: Partial<typeof base> = {}) {
  const id = (await wakeSupervisor(app, task.id, `新证据 ${++round}`, { immediate: true }))!;
  await run(app.db, "update runs set status='running' where id=?", id);
  await submitSupervisorReport(app, id, { ...base, ...patch });
  await run(app.db, "update runs set status='done' where id=?", id);
}
type Row = { id: string; title: string; body: string; replaces: string | null; view: string | null };
const notices = (app: App) => all<Row>(app.db, "select id, title, body, json_extract(context,'$.replaces') replaces, json_extract(context,'$.view') view from notifications order by at, rowid");
const pings = async (app: App) => (await notices(app)).filter(n => !n.replaces);
const timers = async (app: App) => (await all<{ lane: string }>(app.db, "select lane from runs where kind='wake' and status='queued'")).map(r => r.lane.split(":").at(-1));

describe("长任务发给本人的卡片", () => {
  it("名字取被跟进的研究的标题，不拿任务书硬截", async () => {
    const { app, task } = await setup();
    expect(await longTaskName(app, task)).toBe("研究：退款回调改造");
    expect(await longTaskName(app, { sourceKind: null, sourceId: null, goal: "## 把退款回调改成异步，做完前不推送\n\n细节……" })).toBe("把退款回调改成异步，做完前不推送");
    expect((await longTaskName(app, { sourceKind: null, sourceId: null, goal: "逐项核对说明文件里的每一个入口和示例是否仍然和代码一致，核对完再整理一份差异清单" })).length).toBeLessThanOrEqual(24);
  });

  it("第一轮发一张卡：标题带名字和现状，不贴任务书和完成条件，一屏能看完", async () => {
    const { app, task } = await setup(BRIEF, false);
    await report(app, task, { brief: { doneWhen: ["回调异步化并有回归测试"], outOfScope: ["发布"], scope: ["refund"] } });
    const [first, ...rest] = await notices(app);
    expect(rest).toEqual([]);
    expect(first).toMatchObject({ title: "长任务「研究：退款回调改造」：按计划推进", replaces: null, view: "long-task" });
    expect(first.body).toContain("**改回调**");
    expect(first.body).toContain("读完了现有回调的入口");
    expect(first.body).toContain("在改入账的幂等键");
    for (const absent of ["超时会重复入账", "完成条件", "回调异步化并有回归测试", "必须问本人的事", "用量待后端上报", "跟进的判断与依据"]) expect(first.body).not.toContain(absent);
    expect(first.body.length).toBeLessThan(400);
    // The round's full record stays in the timeline for the web.
    expect(String((await getRun(app, (await supervisorState(app, task.id)).lastReport!)).output.progressText)).toContain("完成条件");
  });

  it("没有变化不发；阶段变了、有新完成的只改原来那张卡；纠偏也不另发", async () => {
    const { app, task } = await setup();
    await report(app, task);
    await report(app, task);
    expect(await notices(app)).toHaveLength(1);
    await report(app, task, { stage: "补测试", status: "drifting", actions: ["收回范围外的改动"], progress: { ...base.progress, done: ["入账的幂等键改完了"] } });
    const all = await notices(app);
    expect(all).toHaveLength(2);
    expect(await pings(app)).toHaveLength(1);
    expect(all[1]).toMatchObject({ replaces: all[0].id, title: "长任务「研究：退款回调改造」：正在纠偏" });
    expect(all[1].body).toContain("入账的幂等键改完了");
    expect(all[1].body).toContain("纠偏：收回范围外的改动");
    expect((await supervisorState(app, task.id)).ownerCard).toBe(all[1].id);
    // The web list shows the card as it stands; what it said before is its history.
    expect((await listNotifications(app, "owner")).map(n => n.id)).toEqual([all[1].id]);
    expect(await notificationHistory(app, all[1].id, "owner")).toMatchObject({ earlierCount: 1, earlier: [{ id: all[0].id, title: "长任务「研究：退款回调改造」：按计划推进" }] });
    expect(await notificationHistory(app, all[1].id, "someone-else")).toEqual({ earlier: [], earlierCount: 0 });
  });

  it("要本人定的问题只发问题卡：状态卡原地改成“等你定”，不另发；还在等的时候重复问不再发卡，答完后的新问题才有新卡", async () => {
    const { app, task } = await setup();
    await report(app, task);
    await report(app, task, { status: "needs-owner", askOwner: [question] });
    // The question's own card is the message; the task's card says so where it is.
    expect(await pings(app)).toHaveLength(1);
    const waiting = (await notices(app)).at(-1)!;
    expect(waiting).toMatchObject({ title: "长任务「研究：退款回调改造」：等你定 1 件事", replaces: (await notices(app))[0].id });
    expect(waiting.body).toContain("回调失败后要不要自动重试三次？（倾向：重试）");
    expect(waiting.body).not.toContain("失败只记日志");
    const cards = () => listAsks(app, { conversationId: task.threadId, status: "pending" });
    expect(await cards()).toHaveLength(1);
    expect((await cards())[0].question).toBe("长任务「研究：退款回调改造」有 1 个问题要你定。");

    const before = (await notices(app)).length;
    for (let i = 0; i < 3; i++) await report(app, task, { status: "needs-owner", askOwner: [question] });
    expect(await cards()).toHaveLength(1);
    expect(await notices(app)).toHaveLength(before);

    await answerAsk(app, (await cards())[0].id, { by: "owner", value: { q0: "重试" } });
    // Answered: it leaves the card at once, edited in place.
    expect((await notices(app)).at(-1)).toMatchObject({ title: "长任务「研究：退款回调改造」：按计划推进", replaces: expect.any(String) });
    expect((await notices(app)).at(-1)!.body).not.toContain("等你");
    await report(app, task, { status: "needs-owner", askOwner: [{ ...question, question: "重试间隔用固定 5 秒还是退避？", options: ["固定", "退避"], prefer: "退避" }] });
    expect(await cards()).toHaveLength(1);
    expect((await notices(app)).at(-1)!.body).toContain("重试间隔用固定 5 秒还是退避？");
    expect((await notices(app)).at(-1)!.body).not.toContain("自动重试三次");
    expect(await pings(app)).toHaveLength(1);
    // Waiting on the owner with nothing asked on a card of its own is said as a message.
    await answerAsk(app, (await cards())[0].id, { by: "owner", value: { q0: "退避" } });
    await report(app, task, { stage: "等结论", status: "needs-owner" });
    expect((await pings(app)).map(n => n.title)).toEqual(["长任务「研究：退款回调改造」：按计划推进", "长任务「研究：退款回调改造」：等你决定"]);
  });

  it("问题卡上能直接暂停这件长任务，问题留着以后再答；按钮在表单外，不影响提交选择", async () => {
    const { app, task } = await setup();
    await report(app, task);
    await report(app, task, { status: "needs-owner", askOwner: [question] });
    const [ask] = await listAsks(app, { conversationId: task.threadId, status: "pending" });
    const card = await askCard(app, ask) as { body: { elements: { tag: string; elements?: unknown[] }[] } };
    const form = card.body.elements.find(e => e.tag === "form")!;
    expect(JSON.stringify(form)).not.toContain("long-task:");
    expect(JSON.stringify(card)).toContain("暂停这件长任务");
    expect(JSON.stringify(card)).toContain(`"action":"long-task:pause:${task.id}"`);

    testLarkConfig(app).ownerOpenId = "ou_owner";
    await linkIdentity(app, "owner", "lark", "ou_owner");
    await recordInteraction(app, { messageId: "om_ask_1", chatId: null, conversationId: task.threadId, runId: null, purpose: "ask", allowed: [], payload: { askId: ask.id } });
    const click = (open_id: string, action: string) => handleCardAction(app, { operator: { open_id }, context: { open_message_id: "om_ask_1" }, action: { value: { action } } });
    const other = (await setup()).task;
    expect((await click("ou_someone", `long-task:pause:${task.id}`)).toast.type).toBe("error");
    expect((await click("ou_owner", `long-task:pause:${other.id}`)).toast.type).toBe("error");
    expect((await getLongTask(app, task.id)).status).toBe("active");
    const r = await click("ou_owner", `long-task:pause:${task.id}`);
    expect(r).toEqual({ toast: { type: "success", content: "已暂停，不会再提醒" } });
    expect((await getLongTask(app, task.id)).status).toBe("paused");
    expect((await notices(app)).at(-1)!.title).toBe("长任务「研究：退款回调改造」：已暂停");
    // The question is still there, and answering it works as before.
    expect((await listAsks(app, { conversationId: task.threadId, status: "pending" })).map(a => a.id)).toEqual([ask.id]);
    await answerAsk(app, ask.id, { by: "owner", value: { q0: "不重试" } });
    expect(await listAsks(app, { conversationId: task.threadId, status: "pending" })).toEqual([]);
    expect(await pings(app)).toHaveLength(1);
  });

  it("启动时收掉重复的问题卡：同一个问题只留最新一张，再跑一遍什么也不动", async () => {
    const { app, task } = await setup();
    await report(app, task);
    const again = { ...question, question: "重试间隔用固定 5 秒还是退避？", options: ["固定", "退避"], prefer: "退避" };
    // Cards from before repeats were held back: the same question three times, one of them with another beside it.
    const post = async (questions: unknown[], at: string) => {
      const ask = await createAsk(app, { runId: null, userId: "owner", conversationId: task.threadId, question: "长任务有问题要你定。", allowText: false,
        ui: { fields: questions.map((_, i) => ({ id: `q${i}`, type: "choice" as const, label: "问题", options: ["a", "b"], required: true })) },
        context: { handler: "supervisor-questions", longTaskId: task.id, questions } });
      await run(app.db, "update asks set created_at=? where id=?", at, ask.id);
      return ask.id;
    };
    const old = await post([question], "2026-01-01T00:00:00.000Z"), both = await post([question, again], "2026-01-02T00:00:00.000Z"), newest = await post([question], "2026-01-03T00:00:00.000Z");
    expect(await sweepRepeatedQuestions(app)).toBe(1);
    const pending = async () => (await listAsks(app, { conversationId: task.threadId, status: "pending" })).map(a => a.id).sort();
    // The older card that also asks something nothing newer asks stays; the one that only repeats is closed.
    expect(await pending()).toEqual([both, newest].sort());
    expect(await getAsk(app, old)).toMatchObject({ status: "cancelled", result: expect.stringContaining("更新的卡片") });
    expect(await sweepRepeatedQuestions(app)).toBe(0);
    expect(await pending()).toEqual([both, newest].sort());
    expect(await pings(app)).toHaveLength(1);
  });

  it("卡住说一次，做完发一条；关掉“卡住或要你定”的提醒后只改卡", async () => {
    const { app, task } = await setup();
    await report(app, task);
    await report(app, task, { status: "stuck", progress: { ...base.progress, doing: ["下游沙箱一直 503，回归跑不了"] } });
    await report(app, task, { status: "stuck", progress: { ...base.progress, doing: ["下游沙箱还是 503"] } });
    expect((await pings(app)).map(n => n.title)).toEqual(["长任务「研究：退款回调改造」：按计划推进", "长任务「研究：退款回调改造」：卡住了"]);
    expect((await notices(app)).at(-1)!.body).toContain("**卡在哪**\n- 下游沙箱还是 503");
    await report(app, task, { status: "done", progress: { done: ["回归全部通过"], doing: [], next: [] } });
    expect((await getLongTask(app, task.id)).status).toBe("done");
    expect((await pings(app)).at(-1)).toMatchObject({ title: "长任务「研究：退款回调改造」：已完成" });
    expect((await pings(app)).at(-1)!.body).toContain("回归全部通过");

    const quiet = await setup();
    await run(quiet.app.db, "update long_tasks set notifications=? where id=?", JSON.stringify({ milestones: true, owner: false }), quiet.task.id);
    await report(quiet.app, quiet.task);
    await report(quiet.app, quiet.task, { status: "stuck" });
    expect(await pings(quiet.app)).toHaveLength(1);
    expect((await notices(quiet.app)).at(-1)!.title).toContain("卡住了");
  });

  it("暂停后彻底安静：卡片改成已暂停，定时器不再续、不再发、不再叫醒；继续时接上", async () => {
    const { app, task } = await setup();
    await report(app, task);
    expect(await timers(app)).toContain("check");
    await changeLongTask(app, task.id, { action: "pause" });
    const paused = (await notices(app)).at(-1)!;
    expect(paused).toMatchObject({ title: "长任务「研究：退款回调改造」：已暂停", replaces: (await notices(app))[0].id });
    expect(paused.body).toContain("不再提醒");

    const before = { notices: (await notices(app)).length, supervise: (await all(app.db, "select id from runs where kind='supervise' and status='queued'")).length };
    // Every timer the task had fires; work under it keeps producing facts; someone wakes it.
    await run(app.db, "update runs set status='done' where kind='wake'");
    for (const purpose of ["check", "push", "summary"]) expect(await checkSupervisorTimer(app, task.id, purpose)).toEqual({ quiet: true });
    await wakeSupervisor(app, task.id, "交办完成了一项");
    await flushSupervisorPush(app, await getLongTask(app, task.id));
    await expect(runSupervisor(await context(app, (await createRun(app, { kind: "supervise", title: "跟进", input: { longTaskId: task.id, events: [] }, userId: "owner" })).id))).resolves.toEqual({ quiet: true });
    expect(await timers(app)).toEqual([]);
    expect(await notices(app)).toHaveLength(before.notices);
    expect(await all(app.db, "select id from runs where kind='supervise' and status='queued'")).toHaveLength(before.supervise);
    expect((await supervisorState(app, task.id)).pausedEvents?.map(e => e.note)).toContain("交办完成了一项");

    await changeLongTask(app, task.id, { action: "resume" });
    expect(await timers(app)).toEqual(["check"]);
    expect((await all(app.db, "select id from runs where kind='supervise' and status='queued'")).length).toBeGreaterThan(before.supervise);
    expect((await notices(app)).at(-1)).toMatchObject({ title: "长任务「研究：退款回调改造」：按计划推进", replaces: paused.id });
    expect(await pings(app)).toHaveLength(1);
  });

  it("以前排着的定时摘要到点什么也不做", async () => {
    const { app, task } = await setup();
    await report(app, task);
    const before = (await notices(app)).length;
    expect(await checkSupervisorTimer(app, task.id, "summary")).toEqual({ quiet: true });
    expect(await notices(app)).toHaveLength(before);
    expect(await timers(app)).not.toContain("summary");
  });

  it("免打扰时段只攒着，结束后发一条，带上期间的纠偏", async () => {
    const { app, task } = await setup();
    const hour = zonedParts(Date.now(), app.config.timezone).hour;
    app.config.notify.quietStart = hour;
    app.config.notify.quietEnd = (hour + 1) % 24;
    for (const action of ["收回范围外的改动", "补齐目标对应关系"]) await report(app, task, { status: "drifting", actions: [action] });
    expect(await notices(app)).toHaveLength(0);
    expect(await timers(app)).toContain("push");
    app.config.notify.quietEnd = hour;
    await flushSupervisorPush(app, task);
    await flushSupervisorPush(app, task);
    expect(await notices(app)).toHaveLength(1);
    expect((await notices(app))[0].body).toContain("收回范围外的改动");
    expect((await notices(app))[0].body).toContain("补齐目标对应关系");
  });

  it("跟进的 AI 用不了：说一次就停下，不再排必然失败的跟进；宿主看得到恢复的自己接上，看不到的等本人", async () => {
    const { app, task } = await setup();
    await report(app, task);
    const profiles = app.config.agents.profiles;
    app.config.agents.profiles = [];
    const ctx = await context(app, (await wakeSupervisor(app, task.id, "交办完成了一项", { immediate: true }))!);
    await expect(runSupervisor(ctx)).rejects.toMatchObject({ at: expect.any(String) });
    await setRunOutput(app, ctx.run.id, { queueSince: Date.now() - 241 * 60_000 });
    await expect(runSupervisor(await context(app, ctx.run.id))).rejects.toThrow(/本轮停止/);
    await run(app.db, "update runs set status='failed' where id=?", ctx.run.id);
    const said = async () => (await all(app.db, "select id from messages where conversation_id=? and role='assistant' and text like '%本轮停止%'", task.threadId)).length;
    const queued = async () => (await all(app.db, "select id from runs where kind='supervise' and status='queued'")).length;
    expect(await said()).toBe(1);
    expect((await supervisorState(app, task.id)).stalled).toMatchObject({ watch: true });
    expect((await pings(app)).map(n => n.title)).toEqual(["长任务「研究：退款回调改造」：按计划推进", "长任务「研究：退款回调改造」：跟进停住了"]);
    expect((await pings(app))[1].body).toContain("现在用不了");
    expect((await pings(app))[1].body).toContain("恢复以后会自己接着跟进");
    expect((await pings(app))[1].body).toContain("再试一次");

    // While it lasts: what happens is kept, no round is queued to fail, the timed check only looks.
    const before = (await notices(app)).length;
    expect(await wakeSupervisor(app, task.id, "又完成了一项", { immediate: true })).toBeUndefined();
    for (let i = 0; i < 3; i++) {
      await run(app.db, "update runs set status='done' where kind='wake'");
      expect(await checkSupervisorTimer(app, task.id, "check")).toEqual({ quiet: true });
    }
    expect(await queued()).toBe(0);
    expect(await timers(app)).toEqual(["check"]);
    expect(await notices(app)).toHaveLength(before);
    expect(await said()).toBe(1);

    // The backend is back: the next check sees it, and the round gets everything that waited.
    app.config.agents.profiles = profiles;
    await run(app.db, "update runs set status='done' where kind='wake'");
    await checkSupervisorTimer(app, task.id, "check");
    expect((await supervisorState(app, task.id)).stalled).toBeUndefined();
    const resumed = await all<{ input: string }>(app.db, "select input from runs where kind='supervise' and status='queued'");
    expect(resumed).toHaveLength(1);
    expect(JSON.parse(resumed[0].input).events.map((e: { note: string }) => e.note)).toEqual(expect.arrayContaining(["交办完成了一项", "又完成了一项", "跟进的 AI 恢复可用，接着跟进"]));
    expect((await notices(app)).at(-1)).toMatchObject({ title: "长任务「研究：退款回调改造」：按计划推进", replaces: expect.any(String) });
    expect(await pings(app)).toHaveLength(2);
    expect(await timers(app)).toEqual(["check"]);

    // The same stall again later that day (a quota that keeps running out, a check that flips): the card is
    // edited, no second message.
    await run(app.db, "update runs set status='cancelled' where kind='supervise' and status='queued'");
    app.config.agents.profiles = [];
    const again = await context(app, (await wakeSupervisor(app, task.id, "又一项", { immediate: true }))!);
    await setRunOutput(app, again.run.id, { queueSince: Date.now() - 241 * 60_000 });
    await expect(runSupervisor(again)).rejects.toThrow(/本轮停止/);
    expect((await notices(app)).at(-1)).toMatchObject({ title: "长任务「研究：退款回调改造」：跟进停住了", replaces: expect.any(String) });
    expect(await pings(app)).toHaveLength(2);
    app.config.agents.profiles = profiles;
  });

  it("宿主看不出原因的停住：定时检查也停，本人点“再试一次”或换 AI 才再起一轮", async () => {
    const { app, task } = await setup();
    await report(app, task);
    // The turn kept breaking off: nothing in the host's records says when it will work again.
    await patchSupervisorState(app, task.id, { stalled: { why: "连接中断", watch: false } });
    await tellOwner(app, task.id);
    expect((await pings(app)).at(-1)!.body).toContain("不会自己再试");
    const queued = async () => (await all(app.db, "select id from runs where kind='supervise' and status='queued'")).length;
    await run(app.db, "update runs set status='done' where kind in ('wake','supervise')");
    expect(await checkSupervisorTimer(app, task.id, "check")).toEqual({ quiet: true });
    expect(await timers(app)).toEqual([]);
    await wakeSupervisor(app, task.id, "交办完成了一项", { immediate: true });
    expect(await queued()).toBe(0);

    await changeLongTask(app, task.id, { action: "resume" });
    expect((await supervisorState(app, task.id)).stalled).toBeUndefined();
    expect(await queued()).toBe(1);
    expect(await timers(app)).toEqual(["check"]);
    expect((await notices(app)).at(-1)).toMatchObject({ title: "长任务「研究：退款回调改造」：按计划推进", replaces: expect.any(String) });

    await run(app.db, "update runs set status='done' where kind in ('wake','supervise')");
    await patchSupervisorState(app, task.id, { stalled: { why: "连接中断", watch: false } });
    await changeLongTask(app, task.id, { action: "ai", ai: { profile: "stub" } });
    expect((await supervisorState(app, task.id)).stalled).toBeUndefined();
    expect(await queued()).toBe(1);
  });

  it("自己挂上的跟进第一张卡进当天的汇总：还没单独发出时新状态接着等，有要本人知道的事才发一条", async () => {
    const { app, task } = await setup();
    await patchSupervisorState(app, task.id, { quietStart: true });
    const held = () => all<{ id: string; title: string }>(app.db, "select id, title from notifications where json_extract(context,'$.held')=1 and read_at is null");
    let pushed = 0;
    cleanups.push(addNotificationSink((_n, target) => { if (target === app) pushed++; }));
    await report(app, task);
    expect(await notices(app)).toHaveLength(1);
    expect((await held()).map(n => n.title)).toEqual(["长任务「研究：退款回调改造」：按计划推进"]);
    // A newer state takes its place in the wait: still one line for the list, nothing sent.
    await report(app, task, { stage: "补测试", status: "drifting", actions: ["收回范围外的改动"] });
    expect((await held()).map(n => n.title)).toEqual(["长任务「研究：退款回调改造」：正在纠偏"]);
    expect(pushed).toBe(0);
    // Something the owner has to know: one message now, and the list no longer brings the old state.
    await report(app, task, { stage: "补测试", status: "stuck" });
    expect(pushed).toBe(1);
    expect(await held()).toEqual([]);
    expect((await notices(app)).at(-1)).toMatchObject({ title: "长任务「研究：退款回调改造」：卡住了" });

    // Gone out as a line of the list: later states are kept up for the web only, until there is a reason.
    const listed = await setup();
    await patchSupervisorState(listed.app, listed.task.id, { quietStart: true });
    let sent = 0;
    cleanups.push(addNotificationSink((_n, target) => { if (target === listed.app) sent++; }));
    await report(listed.app, listed.task);
    await run(listed.app.db, "update notifications set context=json_set(json_remove(context,'$.held'),'$.pushed',json_object('channel','bundle'))");
    await report(listed.app, listed.task, { stage: "补测试" });
    expect(await notices(listed.app)).toHaveLength(2);
    expect(sent).toBe(0);
    expect(await all(listed.app.db, "select id from notifications where json_extract(context,'$.held')=1")).toEqual([]);
    await report(listed.app, listed.task, { stage: "补测试", status: "stuck" });
    expect(sent).toBe(1);
  });

  it("本人明确要的跟进一开始就发一条；自己挂上的记成安静开始", async () => {
    const { app } = await setup();
    const start = async (id: string, explicit: boolean) => (await ensureAutoFollow(app, { kind: "code", sourceId: id, userId: "owner", spaceId: "personal", goal: "把退款回调改成异步", explicit }))!;
    const code = async (title: string) => (await createRun(app, { kind: "code", title, input: {}, userId: "owner" })).id;
    app.config.longTasks.supervisor = { profile: "stub" };
    expect((await supervisorState(app, (await start(await code("自己挂上的"), false)).id)).quietStart).toBe(true);
    expect((await supervisorState(app, (await start(await code("本人要的"), true)).id)).quietStart).toBeUndefined();
  });
});

describe("长任务卡片在飞书上", () => {
  async function onLark() {
    const { app, task } = await setup();
    testLarkConfig(app).ownerOpenId = "ou_owner";
    app.config.webUrl = "https://omem.example.com";
    await linkIdentity(app, "owner", "lark", "ou_owner");
    let sent = 0;
    const create = vi.fn(async (_request: { data: { content: string } }) => ({ code: 0, data: { message_id: `om_card_${++sent}` } }));
    const patch = vi.fn(async (_request: { path: { message_id: string }; data: { content: string } }) => ({ code: 0 }));
    setLarkClient({ im: { message: { create, patch } } });
    const outlet = larkNotificationOutlet(app);
    const pending: Promise<void>[] = [];
    cleanups.push(addNotificationSink((n, target) => { if (target === app) pending.push(outlet.push(n)); }));
    const settled = async () => { while (pending.length) await pending.shift(); };
    const click = (messageId: string, action: string) => handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: messageId }, action: { value: { action } } });
    return { app, task, create, patch, settled, click };
  }

  it("按钮是暂停、结束和打开页面，没有事项的“已处理 / 忽略”；点暂停真的暂停，卡片跟着变", async () => {
    const { app, task, create, patch, settled, click } = await onLark();
    await report(app, task);
    await settled();
    expect(create).toHaveBeenCalledOnce();
    const card = create.mock.calls[0][0].data.content;
    expect(card).toContain(`"action":"long-task:pause:${task.id}"`);
    expect(card).toContain(`"action":"long-task:detach:${task.id}"`);
    expect(card).toContain("不用跟进");
    expect(card).toContain(`https://omem.example.com/#/items/${task.itemId}`);
    expect(card).not.toContain("item:done");
    expect(card).not.toContain("item:cancel");

    const r = await click("om_card_1", `long-task:pause:${task.id}`);
    expect(r.toast).toMatchObject({ type: "success", content: "已暂停，不会再提醒" });
    expect((await getLongTask(app, task.id)).status).toBe("paused");
    const back = JSON.stringify(r.card);
    expect(back).toContain("已暂停");
    expect(back).toContain(`long-task:resume:${task.id}`);
    expect(back).not.toContain(`long-task:pause:${task.id}`);
    await settled();
    // The live card was edited in place: no second message.
    expect(create).toHaveBeenCalledOnce();
    expect(patch.mock.calls.at(-1)![0]).toMatchObject({ path: { message_id: "om_card_1" }, data: { content: expect.stringContaining("已暂停") } });

    expect((await click("om_card_1", `long-task:resume:${task.id}`)).toast.content).toBe("已继续跟进");
    expect((await getLongTask(app, task.id)).status).toBe("active");
    await settled();
    // A follow-up that attached itself hands the work back; the card of one the owner started says 结束.
    const ended = await click("om_card_1", `long-task:detach:${task.id}`);
    expect(ended.toast.content).toBe("已退出跟进");
    expect((await getLongTask(app, task.id)).status).toBe("ended");
    expect(JSON.stringify(ended.card)).toContain("已结束");
    expect(JSON.stringify(ended.card)).not.toContain('"tag":"button","text":{"tag":"plain_text","content":"暂停"}');
    expect(JSON.stringify(ended.card)).not.toContain("long-task:");
    await settled();
    expect(create).toHaveBeenCalledOnce();
    expect((await click("om_card_1", `long-task:pause:${task.id}`)).toast.type).toBe("info");
  });

  it("后面的进展改同一张卡；有问题要定时也只改这张卡，停住时卡上有“再试一次”", async () => {
    const { app, task, create, patch, settled, click } = await onLark();
    await report(app, task);
    await settled();
    await report(app, task, { stage: "补测试" });
    await settled();
    expect(create).toHaveBeenCalledOnce();
    expect(patch).toHaveBeenCalledOnce();
    expect(patch.mock.calls[0][0]).toMatchObject({ path: { message_id: "om_card_1" }, data: { content: expect.stringContaining("补测试") } });
    await report(app, task, { status: "needs-owner", askOwner: [question] });
    await settled();
    expect(create.mock.calls.map(c => c[0].data.content).filter(c => c.includes("long-task:pause"))).toHaveLength(1);
    expect(patch.mock.calls.at(-1)![0]).toMatchObject({ path: { message_id: "om_card_1" }, data: { content: expect.stringContaining("等你定 1 件事") } });

    // Its AI cannot run: a message of its own, with the button that starts it again.
    await patchSupervisorState(app, task.id, { stalled: { why: "连接中断", watch: false } });
    await tellOwner(app, task.id);
    await settled();
    const stalled = create.mock.calls.at(-1)![0].data.content;
    expect(stalled).toContain("跟进停住了");
    expect(stalled).toContain("再试一次");
    expect(stalled).toContain(`"action":"long-task:resume:${task.id}"`);
    expect((await click("om_card_2", `long-task:resume:${task.id}`)).toast.content).toBe("已继续跟进");
    expect((await supervisorState(app, task.id)).stalled).toBeUndefined();
    await click("om_card_1", `long-task:pause:${task.id}`);
    expect((await getLongTask(app, task.id)).status).toBe("paused");
  });

  it("本人自己开的长任务，卡上是“结束”", async () => {
    const { app, click, settled, create } = await onLark();
    const own = await startLongTask(app, { spaceId: "personal", userId: "owner", goal: "把退款回调改成异步，做完前不推送", ai: { profile: "stub" } });
    await run(app.db, "update long_tasks set status='active', confirmed_at=created_at, brief=json_patch(brief,?) where id=?", JSON.stringify({ doneWhen: ["回调异步化"] }), own.id);
    await report(app, own);
    await settled();
    const card = create.mock.calls.at(-1)![0].data.content;
    expect(card).toContain("长任务「把退款回调改成异步，做完前不推送」：按计划推进");
    expect(card).toContain(`"action":"long-task:end:${own.id}"`);
    expect(card).not.toContain("long-task:detach");
    expect((await click("om_card_1", `long-task:end:${own.id}`)).toast.content).toBe("已结束");
    expect((await getLongTask(app, own.id)).status).toBe("ended");
  });

  it("别人点不了，按钮也只对这张卡的长任务生效", async () => {
    const { app, task, settled } = await onLark();
    await report(app, task);
    await settled();
    const other = (await setup()).task;
    const by = (open_id: string, action: string) => handleCardAction(app, { operator: { open_id }, context: { open_message_id: "om_card_1" }, action: { value: { action } } });
    expect((await by("ou_someone", `long-task:pause:${task.id}`)).toast.type).toBe("error");
    expect((await by("ou_owner", `long-task:pause:${other.id}`)).toast.type).toBe("error");
    expect((await getLongTask(app, task.id)).status).toBe("active");
  });

  it("正文里的运行引用变成能点开的链接；没有网页地址时只留文字，不露出 run: 和 id", async () => {
    const { app, task } = await setup();
    const id = (await createRun(app, { kind: "code", title: "分步回放", input: {}, userId: "owner" })).id;
    const body = `回放的事件记录在[分步回放的交办](run:${id})里。核对通过。[取消记录](run:${id})`;
    expect(await resolveCitationsSync(app, body)).toBe("回放的事件记录在分步回放的交办里。核对通过。");
    expect(await resolveCitationsSync(app, `见 run:${id}。`)).not.toContain(id);
    app.config.webUrl = "https://omem.example.com";
    const linked = await resolveCitationsSync(app, body);
    expect(linked).toContain(`[分步回放的交办](https://omem.example.com/#/runs/${id})`);
    expect(linked).toContain(`[(1)](https://omem.example.com/#/runs/${id})`);
    expect(linked).not.toContain("run:");
    // Words that merely look like it (a script name) are left alone.
    expect(await resolveCitationsSync(app, "先跑 pnpm run:android 再看。")).toBe("先跑 pnpm run:android 再看。");

    const card = JSON.stringify(await notificationCard(app, { id: "n1", at: "", title: "长任务「示例」：按计划推进", body, link: `#/items/${task.itemId}`, readAt: null, userId: "owner", entity: "item", entityId: task.itemId, view: "long-task" }));
    expect(card).toContain(`https://omem.example.com/#/runs/${id}`);
    expect(card).not.toContain("run:r");
  });
});
