import { seqMap } from "../../../src/core/seq.ts";
import "../../../src/adapters/channels/lark/hooks/situations.ts";
import { expect, it, onTestFinished, vi } from "vitest";
import { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createUser, linkIdentity, unlinkIdentity } from "../../../src/core/users.ts";
import { createThread, addMessage, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { receive, registerThreadSender } from "../../../src/kernel/agent/session/inbox.ts";
import "../../../src/kernel/agent/jobs.ts";
import * as sessions from "../../../src/kernel/agent/session/sessions.ts";
import { stageResult } from "../../../src/loops/coding/tasks/stage-results.ts";
import { __testHandlers, createRun, getRun, queuedInLane, setRunOutput, type RunContext } from "../../../src/kernel/agent/run/runs.ts";
import { userBy } from "../../../src/kernel/runs/run-trigger.ts";
import { createAgentWork, MAX_AGENT_WORK_RUNS, onWorkRunSettled, queueAgentRound, refreshWork, saveWork, workContext, type AssistantScope } from "../../../src/context/work/agent-work.ts";
import { cancelBoard, dispatchBoard, maintainBoards, readBoard, reviewBoard, settleBoardRun, type TaskPlan } from "../../../src/context/work/work-board.ts";
import { coordinateWorkSupplement, supersededWorkReports, waitingWorkSupplements } from "../../../src/context/work/work-supplement.ts";
import { testApp } from "../../helpers.ts";

const channel = "lark", chatId = "oc_fixture", topicId = "omt_original", larkSenderId = "ou_fixture";
const scope: AssistantScope = { userId: "owner", spaces: null, denyTools: [], lark: { chats: [chatId] } };
const titles = ["核对付款接口", "核对退款接口", "核对消息页面"];

async function openWork(app: App, rootGiven?: Awaited<ReturnType<typeof createThread>>, second?: Pick<TaskPlan, "boardDevice" | "required">) {
  const root = rootGiven === undefined ? await createThread(app, { channel, key: `${chatId}#${topicId}`, spaceId: "personal", userId: "owner" }) : rootGiven;
  const externalId = `request-${crypto.randomUUID()}`;
  const m = await addMessage(app, root.id, "user", "核对三个模块", null, { externalId, larkSenderId, topicId });
  const r = await createRun(app, { kind: "ask", userId: "owner", lane: root.id, title: "项目 A", spaceId: "personal",
    input: { conversationId: root.id, messageIds: [m] }, trigger: { via: "chat", by: await userBy(app, "owner") } });
  await run(app.db, "update runs set status='done' where id=?", r.id);
  await run(app.db, "update messages set run_id=? where id=?", r.id, m);
  const work = await createAgentWork(app, { askRunId: r.id, rootConversationId: root.id, spaceId: "personal", title: "项目 A", startMessage: "核对三个模块" });
  const blocks = await dispatchBoard(app, work, titles.map((title, i) => ({
    title, goal: title, accept: "说明当前状态", scope, ...(i === 1 && second),
  })), r.id);
  const attempts = await seqMap(blocks, async id => (await one<{ run_id: string }>(app.db, "select run_id from agent_work_tasks where id=?", id))!.run_id);
  for (const id of attempts) await run(app.db, "update runs set status='running' where id=?", id);
  return { root, work, blocks, attempts, externalId };
}
const inbound = (overrides: Partial<Parameters<typeof receive>[1]> = {}) => ({
  userId: "owner", channel, chatId, topicId, nativeWorkTopic: topicId, larkSenderId, isGroup: true, addressedToBot: true,
  externalMessageId: "msg-extra", text: "核对退款接口：补查取消退款的场景。", ...overrides,
});
const coordinators = async (app: App, workId: string) => (await all<{ id: string }>(app.db,
  "select id from runs where lane=? and kind='ask'", `work-supplement:${workId}`)).map(x => x.id);
const context = async (app: App, id: string): Promise<RunContext> => ({ app, run: await getRun(app, id), signal: new AbortController().signal, event() {}, output() {} });

it("无引用的同话题补充只进入原工作一次；不向三个活跃块广播，重开后只补查受影响的块", async () => {
  let app = await testApp();
  const send = vi.fn(async (_thread: unknown, _text: string, _meta: Record<string, unknown>) => {});
  const unsub = registerThreadSender("lark", send);
  try {
    await linkIdentity(app, "owner", "lark", larkSenderId, { kind: "alias", verified: true });
    const { work, root, blocks, attempts } = await openWork(app);
    const first = await receive(app, inbound());
    expect(first.reply).toContain("原工作");
    expect(first.runId).toBeNull();
    expect((await receive(app, inbound())).reply).toBeNull();
    expect(await coordinators(app, work.askRunId)).toHaveLength(1);
    const coord = await context(app, (await coordinators(app, work.askRunId))[0]);
    await coordinateWorkSupplement(coord);
    await coordinateWorkSupplement(coord); // IO may resume a coordinator after restart.
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][2]).toMatchObject({ larkReplyTo: "msg-extra", larkInThread: true });
    expect(await seqMap(attempts, async id => (await waitingWorkSupplements(app, await getRun(app, id))).length)).toEqual([0, 1, 0]);
    expect(await supersededWorkReports(app, [attempts[1]])).toBe(true);
    expect(await supersededWorkReports(app, [attempts[0], attempts[2]])).toBe(false);
    expect(await workContext(app, work, attempts[0])).not.toContain("取消退款");
    const home = app.home;
    app.db.close();
    app = await App.open(home);
    await run(app.db, "update runs set status='done', output=? where id=?", JSON.stringify({ answer: "旧报告" }), attempts[1]);
    // Simulate an old assessor arriving before the settlement hook registers the replacement.
    await run(app.db, "update agent_work_tasks set status='done' where id=?", blocks[1]);
    await expect(() => reviewBoard(app, work.askRunId, [{ task: blocks[1], decision: "accept" }], coord.run.id)).rejects.toThrow(/早于发起人的补充/);
    await run(app.db, "update agent_work_tasks set status='running' where id=?", blocks[1]);
    await settleBoardRun(app, await getRun(app, attempts[1]));
    const updated = (await one<{ run_id: string; attempts: string }>(app.db, "select run_id,attempts from agent_work_tasks where id=?", blocks[1]))!;
    expect(updated.run_id).not.toBe(attempts[1]);
    expect((await getRun(app, updated.run_id)).input.task).toContain("取消退款");
    expect((await getRun(app, updated.run_id)).input.task).toContain("不要重复");
    expect(JSON.parse(updated.attempts)).toMatchObject([{ runId: attempts[1], status: "done", result: "旧报告" }, { runId: updated.run_id, status: "queued" }]);
    expect((await getRun(app, work.askRunId)).status).toBe("done");
    expect((await threadMessages(app, root.id)).some(m => m.meta.workSupplement)).toBe(false);
    expect((await threadMessages(app, work.workConversationId)).filter(m => m.meta.workSupplement)).toHaveLength(1);
    await settleBoardRun(app, await getRun(app, attempts[1]));
    expect((await one<{ run_id: string }>(app.db, "select run_id from agent_work_tasks where id=?", blocks[1]))?.run_id).toBe(updated.run_id);
    expect(await seqMap(blocks.filter((_, i) => i !== 1), async id => (await one<{ run_id: string }>(app.db, "select run_id from agent_work_tasks where id=?", id))?.run_id)).toEqual([attempts[0], attempts[2]]);
  } finally { unsub(); app.db.close(); }
});

async function openForSupplement(second?: Pick<TaskPlan, "boardDevice" | "required">) {
  const app = await testApp();
  const unsub = registerThreadSender("lark", async () => {});
  onTestFinished(() => { unsub(); app.db.close(); });
  app.config.longTasks.auto.agentWork = false;
  await linkIdentity(app, "owner", "lark", larkSenderId, { kind: "alias", verified: true });
  const { work, blocks, attempts } = await openWork(app, undefined, second);
  const board = () => readBoard(app, work.askRunId);
  const reports = async () => (await threadMessages(app, work.workConversationId)).filter(m => m.meta.board === work.askRunId);
  const classify = async () => coordinateWorkSupplement(await context(app, (await coordinators(app, work.askRunId))[0]));
  const finish = async (id: string, restart = false) => {
    await run(app.db, "update runs set status='done' where id=?", id);
    if (restart) await maintainBoards(app, true);
    else await settleBoardRun(app, await getRun(app, id));
  };
  return { app, work, blocks, attempts, board, reports, classify, finish };
}

it.each(["正常收尾", "交报告后重启", "执行时重启"])("%s，借后端的补查沿用原只读设备，收齐后只验收一次", async mode => {
  const device = { device: "lab", mode: "borrow", backend: "fake", access: "read" } as const;
  const { app, attempts, board, reports, classify, finish } = await openForSupplement({ boardDevice: device });
  await receive(app, inbound());
  await classify();
  await finish(attempts[0]);
  await finish(attempts[2]);
  if (mode === "执行时重启") await maintainBoards(app, true);
  else {
    await setRunOutput(app, attempts[1], { answer: "补充前的报告" });
    await finish(attempts[1], mode === "交报告后重启");
  }
  expect(await reports()).toHaveLength(0);
  const [first, second, third] = (await board()).tasks;
  expect([first.attempts.length, second.attempts.length, third.attempts.length]).toEqual([1, 2, 1]);
  expect(second.attempts[0].result).toBe(mode === "执行时重启" ? "服务重启" : "补充前的报告");
  expect(second.report).toBe("");
  const next = second.attempts[1].runId;
  expect((await getRun(app, next)).input).toMatchObject({ boardDevice: device, task: expect.stringContaining("取消退款") });
  await finish(next);
  await maintainBoards(app, true);
  expect(await reports()).toHaveLength(1);
});

it.each(["正常收尾", "重启恢复", "退回后重启"])("%s时，点名补查的可选块要等补查完成再验收", async mode => {
  const { app, work, blocks, attempts, board, reports, classify, finish } = await openForSupplement({ required: false });
  await finish(attempts[0]);
  await finish(attempts[2]);
  await reviewBoard(app, work.askRunId, [blocks[0], blocks[2]].map(task => ({ task, decision: "accept" as const })), work.askRunId);
  expect((await board()).status).toBe("summarized");
  let current = attempts[1];
  if (mode === "退回后重启") {
    await finish(current);
    await reviewBoard(app, work.askRunId, [{ task: blocks[1], decision: "redo" }], work.askRunId);
    current = (await board()).tasks[1].attempts[1].runId;
    await run(app.db, "update runs set status='running' where id=?", current);
  }
  await receive(app, inbound());
  await classify();
  await finish(current, mode !== "正常收尾");
  expect(await reports()).toHaveLength(1);
  const pending = await board();
  expect(pending.status).toBe("running");
  const next = pending.tasks[1].attempts.at(-1)!.runId;
  expect(next).not.toBe(current);
  await finish(next);
  expect(await reports()).toHaveLength(2);
  expect((await board()).status).toBe("review");
});

it("补充处理时旧验收已排队，新报告仍有可执行的验收回合", async () => {
  const { app, work, attempts, board, classify, finish } = await openForSupplement();
  await receive(app, inbound());
  for (const id of attempts) await finish(id);
  await classify();
  const next = (await board()).tasks[1].attempts[1].runId;
  await finish(next);
  const queued = await all<{ input: string }>(app.db,
    "select input from runs where lane=? and kind='ask' and status='queued'", work.workConversationId);
  const active: string[][] = [];
  for (const row of queued) {
    const ids = JSON.parse(row.input).coordinate.sourceRunIds;
    if (!await supersededWorkReports(app, ids)) active.push(ids);
  }
  expect(active).toEqual([[attempts[0], next, attempts[2]]]);
});

it.each(["取消", "重做次数用完", "先交完最后一次报告"])("%s，过期报告不挡其他块验收", async reason => {
  const { app, work, blocks, attempts, board, reports, classify, finish } = await openForSupplement();
  let current = attempts[1];
  if (reason !== "取消") {
    for (let count = 0; count < 2; count++) {
      await finish(current);
      await reviewBoard(app, work.askRunId, [{ task: blocks[1], decision: "redo" }], work.askRunId);
      current = (await board()).tasks[1].attempts.at(-1)!.runId;
    }
    await run(app.db, "update runs set status='running' where id=?", current);
  }
  await receive(app, inbound());
  if (reason !== "先交完最后一次报告") await classify();
  if (reason === "取消") await cancelBoard(app, work.askRunId, blocks[1]);
  else {
    await setRunOutput(app, current, { answer: "补充前的结论" });
    await finish(current);
  }
  await finish(attempts[0]);
  await finish(attempts[2]);
  if (reason === "先交完最后一次报告") await classify();
  expect(await supersededWorkReports(app, [current])).toBe(true);
  const turn = (await queuedInLane(app, work.workConversationId, "ask"))!;
  expect(turn.input.coordinate).toMatchObject({ sourceRunIds: [attempts[0], attempts[2]] });
  const message = (await reports()).at(-1)!;
  expect(message.text).not.toContain("补充前的结论");
  if (reason !== "取消") {
    expect(message.text).toContain("补查未完成");
    const task = (await board()).tasks[1];
    expect(task.report).toContain("重做次数已用完");
    expect(task.attempts).toHaveLength(3);
    expect(task.attempts[2].result).toBe("补充前的结论");
    await expect(reviewBoard(app, work.askRunId, [{ task: blocks[1], decision: "accept" }], turn.id)).rejects.toThrow("早于发起人的补充");
    await reviewBoard(app, work.askRunId, [{ task: blocks[1], decision: "block", note: "待补查" }], turn.id);
  }
  await reviewBoard(app, work.askRunId, [blocks[0], blocks[2]].map(task => ({ task, decision: "accept" as const })), turn.id);
  expect((await board()).status).toBe("summarized");
});

it("独立工作的补查保留原运行另外禁用的工具，不续借临时工具", async () => {
  const { app, work, classify } = await openForSupplement();
  const id = await queueAgentRound(app, work, { agent: "assistant", assistantScope: scope,
    task: "核对清单", denyTools: ["remember"], extraTools: ["search"] });
  await run(app.db, "update runs set status='running' where id=?", id);
  await receive(app, inbound({ text: `请让 ${id} 再核对一遍日期。` }));
  await classify();
  await run(app.db, "update runs set status='done' where id=?", id);
  await onWorkRunSettled(app, await getRun(app, id));
  const next = (await refreshWork(app, work.askRunId))!.rounds.at(-1)!;
  expect(next.runId).not.toBe(id);
  const { input } = await getRun(app, next.runId);
  expect(input.task).toContain("再核对一遍日期");
  expect(input.denyTools).toEqual(["remember"]);
  expect(input.extraTools).toBeUndefined();
});

it("点名补查还在排队的可选块，沿用第一次尝试，完成后验收一次", async () => {
  const { app, work, blocks, attempts, board, reports, classify, finish } = await openForSupplement({ required: false });
  await run(app.db, "update runs set status='queued' where id=?", attempts[1]);
  await finish(attempts[0]);
  await finish(attempts[2]);
  await reviewBoard(app, work.askRunId, [blocks[0], blocks[2]].map(task => ({ task, decision: "accept" as const })), work.askRunId);
  expect((await board()).status).toBe("summarized");
  await receive(app, inbound());
  await classify();
  expect((await getRun(app, attempts[1])).input.task).toContain("取消退款");
  expect((await board()).status).toBe("running");
  await finish(attempts[1]);
  await finish(attempts[1]);
  expect(await reports()).toHaveLength(2);
  expect((await board()).tasks[1].attempts).toHaveLength(1);
  expect((await board()).status).toBe("review");
});

function fakeCoordinator() {
  const response = { text: "协调结果", profileId: "fake", mode: "fresh", agent: "fake" } as Awaited<ReturnType<typeof sessions.threadTurn>>;
  const turn = vi.spyOn(sessions, "threadTurn").mockResolvedValue(response);
  onTestFinished(() => { turn.mockRestore(); });
  return { turn, response };
}

it.each(["本人追问", "另一份报告", "追问和报告", "补查先结束", "协调中收到补充", "从已生成的答复恢复"])("%s，补查只作废被点名的那份报告", async mode => {
  const { app, work, classify } = await openForSupplement();
  const { turn, response } = fakeCoordinator();
  const start = async (task: string) => {
    const id = await queueAgentRound(app, work, { agent: "assistant", assistantScope: scope, task });
    await run(app.db, "update runs set status='running' where id=?", id);
    return id;
  };
  const a = await start("核对金额");
  const b = mode === "本人追问" ? null : await start("核对日期");
  await receive(app, inbound({ text: `请让 ${a} 另查退款。` }));
  const finish = async (id: string, answer: string) => {
    await setRunOutput(app, id, { answer });
    await run(app.db, "update runs set status='done' where id=?", id);
    await onWorkRunSettled(app, await getRun(app, id));
  };
  await finish(a, "金额旧报告");
  if (b) await finish(b, "日期报告");
  const queued = (await queuedInLane(app, work.workConversationId, "ask"))!;
  const expected = b ? ["日期报告"] : [];
  if (mode !== "另一份报告") {
    const owner = await receive(app, { conversationId: work.workConversationId, userId: "owner", text: "先说一下进度" });
    expect(owner).toMatchObject({ runId: queued.id, merged: true });
    expected.push("先说一下进度");
  }
  expect((await getRun(app, queued.id)).input.coordinate).toMatchObject({ sourceRunIds: b ? [a, b] : [a] });
  if (mode === "协调中收到补充") {
    await run(app.db, "update runs set status='running' where id=?", queued.id);
    turn.mockImplementationOnce(async () => {
      await classify();
      return { ...response, text: "混有旧结论的回复" };
    });
    await __testHandlers.get("ask")!(await context(app, queued.id));
    await run(app.db, "update runs set status='done' where id=?", queued.id);
    // A recovered copy of the original turn must not start another answer.
    await expect(__testHandlers.get("ask")!(await context(app, queued.id))).resolves.toMatchObject({ quiet: true });
  } else {
    if (mode === "从已生成的答复恢复")
      await stageResult(await context(app, queued.id), "conversation/answer", "对话回答", async () => ({ ...response, text: "混有旧结论的回复" }));
    await classify();
    if (mode === "补查先结束") {
      const next = (await refreshWork(app, work.askRunId))!.rounds.at(-1)!.runId;
      await finish(next, "金额新报告");
      expected.push("金额新报告");
    }
  }
  const pending = await all<{ id: string }>(app.db, "select id from runs where lane=? and kind='ask' and status='queued'", work.workConversationId);
  expect(pending).toHaveLength(1);
  if (mode !== "另一份报告") expect((await getRun(app, pending[0].id)).input.answer).toBe(true);
  await __testHandlers.get("ask")!(await context(app, pending[0].id));
  expect(turn).toHaveBeenCalledTimes(mode === "协调中收到补充" ? 2 : 1);
  expect(turn.mock.calls.at(-1)![2].map(m => m.text)).toEqual(expected);
  const delivered = (await threadMessages(app, work.workConversationId)).filter(m => m.text === "协调结果");
  expect(delivered).toHaveLength(1);
  expect(delivered[0].meta.details ?? "").not.toContain("金额旧报告");
  if (b) expect(delivered[0].meta.details).toContain("日期报告");
});

it("合并进旧任务板验收的本人追问仍会被回答，不夹带已失效的整板报告", async () => {
  const { app, work, attempts, classify, finish } = await openForSupplement();
  const { turn } = fakeCoordinator();
  await receive(app, inbound());
  for (const id of attempts) await finish(id);
  const owner = await receive(app, { conversationId: work.workConversationId, userId: "owner", text: "还要多久？" });
  expect(owner.merged).toBe(true);
  await classify();
  await __testHandlers.get("ask")!(await context(app, owner.runId!));
  expect(turn).toHaveBeenCalledOnce();
  expect(turn.mock.calls[0][2].map(m => m.id)).toEqual([owner.messageId]);
  const reply = (await threadMessages(app, work.workConversationId)).find(m => m.text === "协调结果")!;
  expect(reply.meta.replyTo).toEqual([owner.messageId]);
  expect(reply.meta.details).toBeUndefined();
});

it.each(["独立工作", "任务板"])("%s已达工作轮数上限，补充仍能交给主助手说明阻塞", async mode => {
  const { app, work, attempts, classify, finish } = await openForSupplement();
  const { turn } = fakeCoordinator();
  const id = mode === "任务板" ? attempts[1] : await queueAgentRound(app, work, { agent: "assistant", assistantScope: scope, task: "核对金额" });
  await run(app.db, "update runs set status='running' where id=?", id);
  const current = (await refreshWork(app, work.askRunId))!;
  await saveWork(app, { ...current, runs: MAX_AGENT_WORK_RUNS }, [work.askRunId]);
  await receive(app, inbound({ text: `请让 ${mode === "任务板" ? "核对退款接口" : id} 另查退款。` }));
  await setRunOutput(app, id, { answer: "旧报告" });
  if (mode === "任务板") {
    for (const attempt of attempts) await finish(attempt);
    await classify();
  } else {
    await classify();
    await run(app.db, "update runs set status='done' where id=?", id);
    await onWorkRunSettled(app, await getRun(app, id));
  }
  const queued = (await queuedInLane(app, work.workConversationId, "ask"))!;
  await __testHandlers.get("ask")!(await context(app, queued.id));
  expect(turn).toHaveBeenCalledOnce();
  const text = turn.mock.calls[0][2].map(m => m.text).join("\n");
  expect(text).toContain("补查未完成");
  expect(text).toContain(`${MAX_AGENT_WORK_RUNS} 轮上限`);
  expect(text).not.toContain("旧报告");
  expect((await refreshWork(app, work.askRunId))!.runs).toBe(MAX_AGENT_WORK_RUNS);
});

it("同话题多项活跃要求澄清；授权的明确引用优先，错人、错群、错话题不接入", async () => {
  const app = await testApp();
  try {
    await linkIdentity(app, "owner", "lark", larkSenderId, { kind: "alias", verified: true });
    const a = await openWork(app);
    const b = await openWork(app, a.root);
    const many = await receive(app, inbound());
    expect(many.reply).toContain("不止一项");
    const member = await createUser(app, { name: "小周", id: "member-x" });
    const wrong = [
      { userId: member.id, larkSenderId: "ou_other" },
      { larkSenderId: "ou_unverified" },
      { chatId: "oc_wrong" },
      { nativeWorkTopic: "omt_wrong", topicId: "omt_wrong" },
    ];
    for (let i = 0; i < wrong.length; i++) await receive(app, inbound({ ...wrong[i], externalMessageId: `wrong-${i}` }));
    expect(await coordinators(app, a.work.askRunId)).toEqual([]);
    expect(await coordinators(app, b.work.askRunId)).toEqual([]);
    await setRunOutput(app, a.work.askRunId, { workProgress: { messageId: "progress-a" } });
    const accepted = await receive(app, inbound({ externalMessageId: "quoted", quote: { messageId: "progress-a", text: "工作进度" } }));
    expect(accepted.reply).toContain("原工作");
    expect(await coordinators(app, a.work.askRunId)).toHaveLength(1);
    expect(await coordinators(app, b.work.askRunId)).toEqual([]);
    // Revocation after arrival, before classification, also blocks the recorded round.
    await unlinkIdentity(app, "lark", larkSenderId);
    await linkIdentity(app, member.id, "lark", larkSenderId, { kind: "alias", verified: true });
    const result = await coordinateWorkSupplement(await context(app, (await coordinators(app, a.work.askRunId))[0]));
    expect(result).toMatchObject({ quiet: true });
    expect(await seqMap(a.attempts, async id => (await waitingWorkSupplements(app, await getRun(app, id))).length)).toEqual([0, 0, 0]);
  } finally { app.db.close(); }
});

it("已结束的同话题工作不挡普通新 @，旧历史不会稀释唯一活跃工作", async () => {
  const app = await testApp();
  try {
    await linkIdentity(app, "owner", "lark", larkSenderId, { kind: "alias", verified: true });
    const old = await openWork(app);
    for (const id of old.attempts) await run(app.db, "update runs set status='done' where id=?", id);
    const fresh = await receive(app, inbound({ externalMessageId: "ordinary-new", text: "这是一件新事" }));
    expect(fresh.reply).toBeNull();
    expect(fresh.runId).toBeTruthy();
    expect((await getRun(app, fresh.runId!)).input.workSupplement).toBeUndefined();
    // Old finished asks may be numerous; only the one with indexed live children is a candidate.
    for (let i = 0; i < 40; i++) {
      const id = (await createRun(app, { kind: "ask", title: "早已回答", userId: "owner", lane: old.root.id,
        spaceId: "personal", input: { conversationId: old.root.id } })).id;
      await run(app.db, "update runs set status='done' where id=?", id);
    }
    const active = await openWork(app, old.root);
    expect((await receive(app, inbound({ externalMessageId: "only-live" }))).reply).toContain("原工作");
    expect(await coordinators(app, old.work.askRunId)).toHaveLength(0);
    expect(await coordinators(app, active.work.askRunId)).toHaveLength(1);
  } finally { app.db.close(); }
});

it("补查已登记后飞书身份换绑，旧任务结束也不能消费这条补充", async () => {
  const app = await testApp();
  try {
    await linkIdentity(app, "owner", "lark", larkSenderId, { kind: "alias", verified: true });
    const { work, attempts, blocks } = await openWork(app);
    await receive(app, inbound({ externalMessageId: "before-alias-change" }));
    await coordinateWorkSupplement(await context(app, (await coordinators(app, work.askRunId))[0]));
    expect(await waitingWorkSupplements(app, await getRun(app, attempts[1]))).toHaveLength(1);
    const other = await createUser(app, { name: "小王", id: "member-y" });
    await unlinkIdentity(app, "lark", larkSenderId);
    await linkIdentity(app, other.id, "lark", larkSenderId, { kind: "alias", verified: true });
    await run(app.db, "update runs set status='done' where id=?", attempts[1]);
    await settleBoardRun(app, await getRun(app, attempts[1]));
    expect((await one<{ run_id: string }>(app.db, "select run_id from agent_work_tasks where id=?", blocks[1]))?.run_id).toBe(attempts[1]);
    expect(await waitingWorkSupplements(app, await getRun(app, attempts[1]))).toEqual([]);
  } finally { app.db.close(); }
});
