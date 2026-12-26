import { describe, expect, it } from "vitest";
import { addRunEvent, createRun, runUser, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { answerAsk, createAsk, getAsk, listAsks, registerAskHandler } from "../../../src/kernel/asks/asks.ts";
import { getLongTask, startLongTask } from "../../../src/loops/supervise/long-tasks.ts";
import { checkSupervisorTimer, patchSupervisorState, wakeSupervisor } from "../../../src/loops/supervise/supervisor.ts";
import { deliveriesForOwner, submitSupervisorReport, supervisorProgressText } from "../../../src/loops/supervise/supervisor-report.ts";
import { reportSchema } from "../../../src/loops/supervise/supervisor-schema.ts";
import { all, run } from "../../../src/core/db.ts";
import { testApp } from "../../helpers.ts";

const report = reportSchema.parse({
  stage: "验收", status: "needs-owner", goalCheck: ["说明改好了"], progress: { done: [], doing: [], next: [] },
  decisions: [], actions: [], askOwner: [],
});

async function setup() {
  const app = await testApp();
  app.config.agents.profiles.push({ id: "stub", transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000 });
  const task = await startLongTask(app, { spaceId: "personal", userId: "owner", goal: "逐项核对说明。", ai: { profile: "stub" } });
  await run(app.db, "update long_tasks set status='active' where id=?", task.id);
  const round = (await wakeSupervisor(app, task.id, "交办结束", { immediate: true }))!;
  await run(app.db, "update runs set status='running' where id=?", round);
  return { app, task: await getLongTask(app, task.id), round };
}

const doneCard = (app: Awaited<ReturnType<typeof testApp>>, runId: string, title: string) => createAsk(app, {
  runId, userId: "owner", question: `**交办完成：${title}**\n\n改动已经按修改项提交在工作分支上；确认后推到 origin，归还工作区。`,
  options: [{ label: "确认并推送" }, { label: "丢弃改动" }], context: { handler: "review-done", codeRunId: runId },
});

describe("跟进和等本人推送的交付", () => {
  it("列出本任务评审通过的交付；本人在合成的问题上选确认，宿主逐个确认推送", async () => {
    // The real handler pushes the branch; here it only records which card was confirmed how.
    const pushed: { id: string; choice: number | null }[] = [];
    await import("../../../src/loops/coding/review/review-chain.ts");
    registerAskHandler("review-done", async (_app, ask) => { pushed.push({ id: ask.id, choice: ask.choice ?? null }); });
    const { app, task, round } = await setup();
    const mine = await createRun(app, { kind: "code", title: "改说明", input: { longTaskId: task.id }, userId: "owner" });
    const second = await createRun(app, { kind: "code", title: "改帮助", input: { longTaskId: task.id }, userId: "owner" });
    const other = await createRun(app, { kind: "code", title: "别的交办", input: {}, userId: "owner" });
    const a = await doneCard(app, mine.id, "改说明"), b = await doneCard(app, second.id, "改帮助"), c = await doneCard(app, other.id, "别的交办");
    expect((await deliveriesForOwner(app, task)).map(d => [d.id, d.title])).toEqual([[a.id, "改说明"], [b.id, "改帮助"]]);
    expect(await supervisorProgressText(app, task, report)).toContain("等你确认推送的交付");

    const ask = (deliveries: string[]) => ({ question: "两份交付都过了评审，推吗？", options: ["确认推送", "先不推"], prefer: "确认推送", why: "改动和评审都核对过", deliveries });
    await expect(submitSupervisorReport(app, round, { ...report, askOwner: [ask([a.id, c.id])] })).rejects.toThrow(/deliveries/);
    await submitSupervisorReport(app, round, { ...report, askOwner: [ask([a.id, b.id])] });
    const card = (await listAsks(app, { status: "pending" })).find(x => x.handler === "supervisor-questions")!;
    expect(card.ui?.fields?.[0].label).toContain("改说明");
    expect(card.ui?.fields?.[0].label).toContain("改帮助");

    // One of them was confirmed on its own card meanwhile: it is not answered twice.
    await answerAsk(app, b.id, { by: "owner", choice: 0 });
    await answerAsk(app, card.id, { by: "owner", value: { q0: "确认推送" } });
    expect(pushed).toEqual([{ id: b.id, choice: 0 }, { id: a.id, choice: 0 }]);
    expect((await getAsk(app, c.id)).status).toBe("pending");
    const said = (await getLongTask(app, task.id)).supplements.map(s => s.text).join("\n");
    expect(said).toContain("已确认推送：改说明");
    expect(said).toContain("改帮助（已经处理过）");
  });

  it("本人选别的选项时不推送", async () => {
    const pushed: string[] = [];
    await import("../../../src/loops/coding/review/review-chain.ts");
    registerAskHandler("review-done", async (_app, ask) => { pushed.push(ask.id); });
    const { app, task, round } = await setup();
    const mine = await createRun(app, { kind: "code", title: "改说明", input: { longTaskId: task.id }, userId: "owner" });
    const a = await doneCard(app, mine.id, "改说明");
    await submitSupervisorReport(app, round, { ...report, askOwner: [{ question: "推吗？", options: ["确认推送", "先不推"], prefer: "确认推送", why: "核对过", deliveries: [a.id] }] });
    const card = (await listAsks(app, { status: "pending" })).find(x => x.handler === "supervisor-questions")!;
    await answerAsk(app, card.id, { by: "owner", value: { q0: "先不推" } });
    expect(pushed).toEqual([]);
    expect((await getAsk(app, a.id)).status).toBe("pending");
  });
});

describe("跟进的定时检查", () => {
  it("工作停下来以后有新进展也叫醒；跟进交报告之前的变化它已经看过", async () => {
    const { app, task, round } = await setup();
    const worker = await createRun(app, { userId: await runUser(app, round), kind: "code", title: "编辑说明", parentId: round });
    await run(app.db, "update runs set status='done' where id in (?,?)", round, worker.id);
    await setRunOutput(app, round, { supervisorReport: report });
    await run(app.db, "delete from run_events where run_id=?", worker.id);
    await addRunEvent(app, worker.id, "status", { text: "自动推进的轮数用完了，暂停" });
    const queued = () => all<{ input: string }>(app.db, "select input from runs where kind='supervise' and status='queued'");
    const longAgo = new Date(Date.now() - 45 * 60_000).toISOString();
    await patchSupervisorState(app, task.id, { lastWake: longAgo, reportedAt: new Date(Date.now() + 1000).toISOString() });
    await checkSupervisorTimer(app, task.id, "check");
    expect(await queued()).toHaveLength(0);
    await patchSupervisorState(app, task.id, { reportedAt: new Date(Date.now() - 40 * 60_000).toISOString() });
    await checkSupervisorTimer(app, task.id, "check");
    expect(await queued()).toHaveLength(1);
    expect((await queued())[0].input).toContain("工作停下来了");
    expect((await getRun(app, worker.id)).status).toBe("done");
  });
});
