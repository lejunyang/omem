import { seqMap } from "../../../src/core/seq.ts";
import "../../../src/adapters/channels/lark/hooks/situations.ts";
import { expect, it, vi } from "vitest";
import { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createUser, linkIdentity, unlinkIdentity } from "../../../src/core/users.ts";
import { createThread, addMessage, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { receive, registerThreadSender } from "../../../src/kernel/agent/session/inbox.ts";
import { createRun, getRun, setRunOutput, type RunContext } from "../../../src/kernel/agent/run/runs.ts";
import { userBy } from "../../../src/kernel/runs/run-trigger.ts";
import { createAgentWork, workContext, type AssistantScope } from "../../../src/context/work/agent-work.ts";
import { dispatchBoard, maintainBoards, readBoard, reviewBoard, settleBoardRun } from "../../../src/context/work/work-board.ts";
import type { BoardDevice } from "../../../src/context/work/work-device.ts";
import { coordinateWorkSupplement, supersededWorkReports, waitingWorkSupplements } from "../../../src/context/work/work-supplement.ts";
import { testApp } from "../../helpers.ts";

const channel = "lark", chatId = "oc_fixture", topicId = "omt_original", larkSenderId = "ou_fixture";
const scope: AssistantScope = { userId: "owner", spaces: null, denyTools: [], lark: { chats: [chatId] } };
const titles = ["核对付款接口", "核对退款接口", "核对消息页面"];

async function openWork(app: App, rootGiven?: Awaited<ReturnType<typeof createThread>>, boardDevice?: BoardDevice) {
  const root = rootGiven === undefined ? await createThread(app, { channel, key: `${chatId}#${topicId}`, spaceId: "personal", userId: "owner" }) : rootGiven;
  const externalId = `request-${crypto.randomUUID()}`;
  const m = await addMessage(app, root.id, "user", "核对三个模块", null, { externalId, larkSenderId, topicId });
  const r = await createRun(app, { kind: "ask", userId: "owner", lane: root.id, title: "项目 A", spaceId: "personal",
    input: { conversationId: root.id, messageIds: [m] }, trigger: { via: "chat", by: await userBy(app, "owner") } });
  await run(app.db, "update runs set status='done' where id=?", r.id);
  await run(app.db, "update messages set run_id=? where id=?", r.id, m);
  const work = await createAgentWork(app, { askRunId: r.id, rootConversationId: root.id, spaceId: "personal", title: "项目 A", startMessage: "核对三个模块" });
  const blocks = await dispatchBoard(app, work, titles.map((title, i) => ({
    title, goal: title, accept: "说明当前状态", scope, boardDevice: i === 1 ? boardDevice : undefined,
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

it.each(["正常收尾", "重启恢复"])("%s时，借后端的补查沿用原只读设备，收齐后只验收一次", async mode => {
  const app = await testApp();
  const unsub = registerThreadSender("lark", async () => {});
  try {
    app.config.longTasks.auto.agentWork = false;
    await linkIdentity(app, "owner", "lark", larkSenderId, { kind: "alias", verified: true });
    const device = { device: "lab", mode: "borrow", backend: "fake", access: "read" } as const;
    const { work, attempts } = await openWork(app, undefined, device);
    await receive(app, inbound());
    await coordinateWorkSupplement(await context(app, (await coordinators(app, work.askRunId))[0]));
    const reports = async () => (await threadMessages(app, work.workConversationId)).filter(m => m.meta.board === work.askRunId);
    for (const id of [attempts[0], attempts[2], attempts[1]]) {
      await run(app.db, "update runs set status='done' where id=?", id);
      if (id === attempts[1] && mode === "重启恢复") await maintainBoards(app, true);
      else await settleBoardRun(app, await getRun(app, id));
    }
    expect(await reports()).toHaveLength(0);
    const [first, second, third] = (await readBoard(app, work.askRunId)).tasks;
    expect([first.attempts.length, second.attempts.length, third.attempts.length]).toEqual([1, 2, 1]);
    const next = second.attempts[1].runId;
    expect((await getRun(app, next)).input).toMatchObject({ boardDevice: device, task: expect.stringContaining("取消退款") });
    await run(app.db, "update runs set status='done' where id=?", next);
    await settleBoardRun(app, await getRun(app, next));
    await maintainBoards(app, true);
    expect(await reports()).toHaveLength(1);
  } finally { unsub(); app.db.close(); }
});

it("补充处理时旧验收已排队，新报告仍有可执行的验收回合", async () => {
  const app = await testApp();
  const unsub = registerThreadSender("lark", async () => {});
  try {
    app.config.longTasks.auto.agentWork = false;
    await linkIdentity(app, "owner", "lark", larkSenderId, { kind: "alias", verified: true });
    const { work, attempts } = await openWork(app);
    await receive(app, inbound());
    const finish = async (id: string) => {
      await run(app.db, "update runs set status='done' where id=?", id);
      await settleBoardRun(app, await getRun(app, id));
    };
    for (const id of attempts) await finish(id);
    await coordinateWorkSupplement(await context(app, (await coordinators(app, work.askRunId))[0]));
    const next = (await readBoard(app, work.askRunId)).tasks[1].attempts[1].runId;
    await finish(next);
    const queued = await all<{ input: string }>(app.db,
      "select input from runs where lane=? and kind='ask' and status='queued'", work.workConversationId);
    const active: string[][] = [];
    for (const row of queued) {
      const ids = JSON.parse(row.input).coordinate.sourceRunIds;
      if (!await supersededWorkReports(app, ids)) active.push(ids);
    }
    expect(active).toEqual([[attempts[0], next, attempts[2]]]);
  } finally { unsub(); app.db.close(); }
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
