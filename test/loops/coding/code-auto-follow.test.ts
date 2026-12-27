import { afterEach, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import type { App } from "../../../src/core/app.ts";
import { all, run } from "../../../src/core/db.ts";
import { autoFollowFor, ensureAutoFollow } from "../../../src/loops/supervise/auto-follow.ts";
import { backfillCodeFollow, followCodePlan } from "../../../src/loops/coding/code-auto-follow.ts";
import { itemFlow } from "../../../src/loops/flows/store.ts";
import { stopFlow } from "../../../src/loops/flows/engine.ts";
import { studyFixture } from "../studies/study-fixture.ts";
import { codeChainFor, queueNextCodeRound, trySettleCodeChain } from "../../../src/loops/coding/tasks/code-chain.ts";
import { queueCodeWork } from "../../../src/loops/coding/code-delegate.ts";
import { reviewAddress } from "../../../src/loops/coding/review-decisions.ts";
import { addTask, getTask, setWorkState, toAssistant } from "../../../src/loops/coding/tasks/code-tasks.ts";
import { createAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { followStudy } from "../../../src/loops/studies/auto-follow.ts";
import { createAgentWork, onWorkRunSettled, queueAgentRound } from "../../../src/context/work/agent-work.ts";
import { changeLongTask } from "../../../src/loops/supervise/long-tasks.ts";
import { __testHandlers, addRunEvent, createRun, runUser, getRun, queuedInLane, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { retryRun } from "../../../src/kernel/agent/run/retry.ts";
import { workNote } from "../../../src/loops/coding/code-loop.ts";
import { supervisorFacts, supervisorUsage } from "../../../src/loops/supervise/supervisor.ts";
import { createWorkerAsk, longTaskForRun } from "../../../src/loops/supervise/supervisor-code.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { conversationMessages, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { dispatchBoard, readBoard, settleBoardRun } from "../../../src/context/work/work-board.ts";

const apps: App[] = [];
// A new ask shows itself in the background (asks.ts `void show`, a few awaited imports deep): let it finish before the database closes.
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
afterEach(async () => { await settle(); for (const app of apps.splice(0)) app.db.close(); });
async function setup() {
  const app = await testApp();
  apps.push(app);
  app.config.agents.profiles.push({ id: "demo", transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000 });
  app.config.longTasks.supervisor = { profile: "demo" };
  const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  const ask = await createRun(app, { userId: "owner", spaceId: "personal", kind: "ask", title: "核对", input: { conversationId: thread.id } });
  const ctx: ToolContext = { app, userId: "owner", spaceId: "personal", spaces: ["personal"], actor: "agent", runId: ask.id, tools: null };
  const delegate = (maxRounds?: number) => queueCodeWork(app, { userId: "owner", spaceId: "personal", parentId: ask.id,
    title: "校对", input: { task: "校对说明并核实示例", maxRounds } });
  const startWork = () => createAgentWork(app, { askRunId: ask.id, rootConversationId: thread.id,
    spaceId: "personal", title: "核实示例", startMessage: "核实示例，保留出处" });
  return { app, ask, ctx, delegate, startWork };
}

it("编码按累计拆分项数或明确的轮数接管，保留同一会话里其他交办的归属", async () => {
  const { app, ctx, delegate } = await setup();
  const small = await delegate(), split = await delegate();
  const plan = async (n: number, rounds?: number) => {
    const result = await callTool({ ...ctx, runId: split.id }, "plan_tasks", {
      tasks: Array.from({ length: n }, (_, i) => ({ title: "校对章节 " + i })), rounds,
    });
    expect(result.isError, result.text).toBe(false);
  };
  await run(app.db, "update runs set status='running' where id=?", split.id);
  await plan(5);
  expect(await longTaskForRun(app, split.id)).toBeNull();
  await plan(1);
  const task = (await autoFollowFor(app, "code", split.id))!;
  expect(task.goal).toBe("校对说明并核实示例");
  expect(await longTaskForRun(app, small.id)).toBeNull();
  const helper = await createRun(app, { userId: await runUser(app, split.id), kind: "agent", title: "校对助手", parentId: split.id });
  expect((await longTaskForRun(app, helper.id))?.id).toBe(task.id);
  expect((await createWorkerAsk(app, { userId: "owner", runId: helper.id, question: "保留旧说明吗？" })).toName).toBe("助手");
  for (const worker of [small, split, helper]) await addRunEvent(app, worker.id, "usage", { input: 80, output: 20 });
  expect(await supervisorUsage(app, task)).toEqual([{ kind: "干活的", tokens: 200 }]);
  expect(await supervisorFacts(app, task)).toMatchObject({ rounds: 1, active: 2, total: 6, pendingQuestions: 1 });
  expect((await longTaskForRun(app, (await delegate(3)).id))?.sourceKind).toBe("code");
});

it("来自流程阶段或已挂需求点的交办在创建时接管，普通事项仍按门槛", async () => {
  const { app } = await setup();
  const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "核对需求" });
  const queue = (parentId?: string) => queueCodeWork(app, { userId: "owner", spaceId: item.spaceId, title: "核对", parentId, input: { itemId: item.id, task: "核对说明" } });
  expect(await longTaskForRun(app, (await queue()).id)).toBeNull();
  const stage = await createRun(app, { userId: "owner", kind: "flow-stage", title: "编码", spaceId: item.spaceId });
  expect((await longTaskForRun(app, (await queue(stage.id)).id))?.sourceKind).toBe("code");
  await run(app.db, "insert into item_materials(item_id,kind,ref,created_at) values(?,'req','demo',?)", item.id, item.createdAt);
  expect((await longTaskForRun(app, (await queue()).id))?.sourceKind).toBe("code");
});

it("接管前的编码轮计入预算，退出后继续原交办，重复补挂也不会重开", async () => {
  const { app, delegate } = await setup();
  const auto = app.config.longTasks.auto;
  auto.code = false;
  const root = await delegate(4);
  const chain = (await codeChainFor(app, root))!;
  await run(app.db, "update runs set status='done' where id=?", root.id);
  const sibling = await delegate();
  await codeChainFor(app, sibling);
  const next = (await queueNextCodeRound(app, chain, "第二轮", { manual: true }))!;
  expect(next.run.input.continueFrom).toBe(root.id);
  const ended = await delegate(4);
  await run(app.db, "update runs set status='done' where id=?", ended.id);
  auto.code = true;
  await backfillCodeFollow(app);
  await backfillCodeFollow(app);
  const task = (await autoFollowFor(app, "code", root.id))!;
  expect((await longTaskForRun(app, next.run.id))?.id).toBe(task.id);
  expect(await autoFollowFor(app, "code", ended.id)).toBeNull();
  expect(await all(app.db, "select id from long_tasks")).toHaveLength(1);
  expect(await supervisorFacts(app, task)).toMatchObject({ rounds: 2, active: 1 });
  await run(app.db, "update long_tasks set budget=json_set(budget,'$.codeRounds',2) where id=?", task.id);
  await run(app.db, "update runs set status='done' where id=?", next.run.id);
  await expect(() => queueNextCodeRound(app, next.chain, "第三轮", { manual: true })).rejects.toThrow(/已用完/);
  await changeLongTask(app, task.id, { action: "detach" });
  const resumed = (await queueNextCodeRound(app, next.chain, "第三轮", { manual: true }))!;
  await backfillCodeFollow(app);
  expect(await longTaskForRun(app, resumed.run.id)).toBeNull();
});

it.each(["awaiting-plan", "awaiting-review"])("达标交办等待评审决定（%s），连续启动两次只补挂一个跟进", async verdict => {
  const { app, ask, delegate } = await setup();
  app.config.longTasks.auto.code = false;
  const root = await delegate(3);
  await codeChainFor(app, root);
  const old = verdict === "awaiting-plan";
  const card = await createAsk(app, { ...await reviewAddress(app, root), question: old ? "按计划开始评审吗？" : "补审没查完的业务项吗？",
    options: [{ label: old ? "按计划开始评审" : "只重试业务" }], context: { handler: old ? "review-plan" : "review-retry", codeRunId: root.id } });
  expect(card.status).toBe("pending");
  await setRunOutput(app, root.id, { verdict, reviewAskId: card.id });
  await run(app.db, "update runs set status='done' where id in (?,?)", ask.id, root.id);
  expect(await trySettleCodeChain(app, root.id)).toBe(true);
  expect(await all(app.db, "select id from runs where status in ('queued','running')")).toHaveLength(0);

  app.config.longTasks.auto.code = true;
  await backfillCodeFollow(app);
  await backfillCodeFollow(app);
  expect(await all(app.db, "select source_id from long_tasks")).toEqual([{ source_id: root.id }]);
  expect((await conversationMessages(app, String(ask.input.conversationId))).filter(m => "autoFollowId" in m.meta)).toHaveLength(1);
});

it("只按当前轮的待答状态补挂，沿用原交办门槛", async () => {
  const { app, delegate } = await setup();
  app.config.longTasks.auto.code = false;
  const waiting = await delegate(3), small = await delegate(), completed = await delegate(3);
  for (const root of [waiting, small, completed]) {
    await addTask(app, root.id, { kind: "build", title: "确定示例范围", state: "owner", question: "保留旧示例吗？" }, "coder");
    await setRunOutput(app, root.id, { verdict: "awaiting-owner" });
    await run(app.db, "update runs set status='done' where id=?", root.id);
  }
  const next = (await queueNextCodeRound(app, (await codeChainFor(app, completed))!, "已答复", { manual: true }))!;
  await setRunOutput(app, next.run.id, { verdict: "approved" });
  await run(app.db, "update runs set status='done' where id=?", next.run.id);

  app.config.longTasks.auto.code = true;
  await backfillCodeFollow(app);
  expect(await all(app.db, "select source_id from long_tasks")).toEqual([{ source_id: waiting.id }]);
});

const scope = { userId: "owner", spaces: ["personal"], denyTools: [], lark: { chats: [] } };
it("补挂工作 Agent 后报告与预算归跟进助手，退出后在原工作话题协调", async () => {
  const { app, startWork } = await setup();
  app.config.longTasks.auto.agentWork = false;
  const work = await startWork();
  const round = { agent: "assistant", task: "核实", assistantScope: scope };
  const worker = await queueAgentRound(app, work, round);
  app.config.longTasks.auto.agentWork = true;
  await backfillCodeFollow(app);
  const task = (await autoFollowFor(app, "agentWork", work.askRunId))!;
  expect(task.goal).toBe("核实示例，保留出处");
  expect(await conversationMessages(app, work.rootConversationId)).toContainEqual(expect.objectContaining({ meta: { command: true, autoFollowId: task.id } }));
  expect(await supervisorFacts(app, task)).toMatchObject({ rounds: 1, active: 1 });
  await run(app.db, "update long_tasks set budget=json_set(budget,'$.codeRounds',1) where id=?", task.id);
  await expect(() => queueAgentRound(app, work, round)).rejects.toThrow(/已用完/);
  await run(app.db, "update runs set status='done' where id=?", worker);
  expect((await getRun(app, (await onWorkRunSettled(app, await getRun(app, worker)))!.coordinateRunId!)).kind).toBe("supervise");
  await changeLongTask(app, task.id, { action: "detach" });
  const next = await queueAgentRound(app, work, round);
  await run(app.db, "update runs set status='done' where id=?", next);
  expect((await getRun(app, (await onWorkRunSettled(app, await getRun(app, next)))!.coordinateRunId!)).kind).toBe("ask");
});

it("仅剩排队协调轮时重启，原消息由跟进 AI 接手", async () => {
  const { app, startWork } = await setup();
  app.config.longTasks.auto.agentWork = false;
  const work = await startWork();
  const id = await queueAgentRound(app, work, { agent: "assistant", task: "核实出处", assistantScope: scope });
  await run(app.db, "update runs set status='done' where id=?", id);
  const pending = (await onWorkRunSettled(app, await getRun(app, id)))!.coordinateRunId!;
  app.config.longTasks.auto.agentWork = true;
  await backfillCodeFollow(app);
  const task = (await autoFollowFor(app, "agentWork", work.askRunId))!;
  await import("../../../src/kernel/agent/jobs.ts");
  const output = await __testHandlers.get("ask")!({ app, run: await getRun(app, pending), signal: new AbortController().signal,
    event() {}, output() {} });
  expect(output).toMatchObject({ quiet: true, supervisedBy: task.id });
  expect(JSON.stringify((await queuedInLane(app, "supervisor:" + task.id, "supervise"))!.input.events)).toContain(pending);
});

it("接管任务板后在必选块收齐时验收，未验收的块计入未完成项", async () => {
  const { app, ctx, startWork } = await setup();
  const work = await startWork();
  const task = (await autoFollowFor(app, "agentWork", work.askRunId))!;
  const ids = await dispatchBoard(app, work, ["示例", "用法"].map(title => ({ title, goal: title, accept: "核实出处", scope })), work.askRunId);
  for (const t of (await readBoard(app, work.askRunId)).tasks) {
    await run(app.db, "update runs set status='done' where id=?", t.attempts[0].runId);
    await settleBoardRun(app, await getRun(app, t.attempts[0].runId));
  }
  const lead = (await queuedInLane(app, "supervisor:" + task.id, "supervise"))!;
  expect(JSON.stringify(lead.input.events)).toContain("必选块已收齐");
  expect(await supervisorFacts(app, task)).toMatchObject({ openItems: 2, total: 2, rounds: 2 });
  const result = await callTool({ ...ctx, role: "supervisor", runId: lead.id }, "work_review",
    { work_id: work.askRunId, decisions: ids.map(task => ({ task, decision: "accept" })) });
  expect(result.isError, result.text).toBe(false);
  expect(await supervisorFacts(app, task)).toMatchObject({ openItems: 0, done: 2 });
});

it("检出前失败的编码轮重试仍受原跟进的预算限制", async () => {
  const { app, delegate } = await setup();
  const root = await delegate(3);
  const task = (await autoFollowFor(app, "code", root.id))!;
  await run(app.db, "update runs set status='failed' where id=?", root.id);
  await run(app.db, "update long_tasks set budget=json_set(budget,'$.codeRounds',1) where id=?", task.id);
  await expect(retryRun(app, root.id)).rejects.toThrow(/已用完/);
  await setRunOutput(app, root.id, { checkoutPending: true });
  await expect(retryRun(app, root.id)).rejects.toThrow(/已用完/);
  expect((await getRun(app, root.id)).status).toBe("failed");
  expect((await supervisorFacts(app, task)).rounds).toBe(1);
});

it("有待做项但跟进的轮次用完时，交代说明是预算用完，不说没有待做项", async () => {
  const { app, delegate } = await setup();
  const root = await delegate(3);
  const task = (await autoFollowFor(app, "code", root.id))!;
  await run(app.db, "update runs set status='done',output=json_object('verdict','awaiting-assistant') where id=?", root.id);
  await addTask(app, root.id, { title: "补一条用例", kind: "fix" }, "assistant");
  await run(app.db, "update long_tasks set budget=json_set(budget,'$.codeRounds',1) where id=?", task.id);
  const text = await workNote(app, root.id, "接着做", "assistant");
  expect(text).toContain("已用完 1 个工作轮次");
  expect(text).not.toContain("没有待做的修改项");
});

it("网页发起的无会话交办完成时，把结果交回跟进助手", async () => {
  const { app } = await setup();
  const root = await queueCodeWork(app, { userId: "owner", spaceId: "personal", title: "校对", input: { task: "校对示例", maxRounds: 3 } });
  const task = (await autoFollowFor(app, "code", root.id))!;
  await run(app.db, "update runs set status='done',output=json_object('verdict','approved') where id=?", root.id);
  await trySettleCodeChain(app, root.id);
  expect(JSON.stringify((await queuedInLane(app, "supervisor:" + task.id, "supervise"))!.input.events)).toContain("approved");
});

it("研究里改缺陷的交办归研究的跟进，不另起一件；本人不让研究跟进时也不另起", async () => {
  const f = await studyFixture();
  try {
    f.app.config.agents.profiles.push({ id: "demo", transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000 });
    f.app.config.longTasks.supervisor = { profile: "demo" };
    await f.finishTrial(); await f.finding(); await f.beginFix();
    const fix = (await f.stage()).control.fixWorkId!;
    const study = (await ensureAutoFollow(f.app, { kind: "study", sourceId: f.item.id, userId: "owner", spaceId: "project", goal: "示例研究" }))!;
    expect((await longTaskForRun(f.app, fix))?.id).toBe(study.id);
    expect((await followCodePlan(f.app, fix))?.id).toBe(study.id);
    expect(await autoFollowFor(f.app, "code", fix)).toBeNull();
    await changeLongTask(f.app, study.id, { action: "detach" });
    expect(await followCodePlan(f.app, fix)).toBeNull();
    await backfillCodeFollow(f.app);
    expect(await all(f.app.db, "select id from long_tasks where source_kind='code'")).toEqual([]);

    // Without a follow-up a fix that kept failing went to the owner; handing the study over again gives it to the follow-up.
    const t = await addTask(f.app, fix, { kind: "build", title: "核对示例" }, "coder");
    await toAssistant(f.app, fix, t.seq, "改了 3 次，验证还是没通过");
    expect(await getTask(f.app, fix, t.seq)).toMatchObject({ state: "owner", options: ["按原来的要求再做一次"] });
    const card = await createAsk(f.app, { runId: fix, userId: "owner", question: "T1 需要你决定", options: [{ label: "按原来的要求再做一次" }], context: { handler: "code-task", workId: fix, seq: t.seq } });
    await setWorkState(f.app, fix, { asks: { [String(t.seq)]: card.id } });
    const again = await followStudy(f.app, f.item.id, "owner");
    expect(again.id).not.toBe(study.id);
    expect(await getTask(f.app, fix, t.seq)).toMatchObject({ state: "assistant", options: [] });
    expect((await getAsk(f.app, card.id)).status).toBe("cancelled");
    expect(JSON.stringify((await queuedInLane(f.app, "supervisor:" + again.id, "supervise"))!.input.events)).toContain("修改项问题");
  } finally {
    await f.app.events.emit("close");
    if (!(await itemFlow(f.app, f.item.id))?.endedAt) await stopFlow(f.app, f.item.id, "owner");
    await settle();
    f.app.db.close();
  }
});
