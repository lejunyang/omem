import { owner, fixture, planned, definition, setup, select, terminal, result, summary, ctx, configureFollow } from "./study-round-fixture.ts";
import { autoFollowFor, backfillAutoFollow } from "../../../src/loops/supervise/auto-follow.ts";
import { changeLongTask, getLongTask } from "../../../src/loops/supervise/long-tasks.ts";
import { supervisorFacts, supervisorHours } from "../../../src/loops/supervise/supervisor.ts";
import { submitSupervisorReport } from "../../../src/loops/supervise/supervisor-report.ts";
import { answerWorkerQuestion } from "../../../src/loops/supervise/supervisor-code.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { one, run } from "../../../src/core/db.ts";
import { now } from "../../../src/core/util.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { answerAsk, getAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { artifactPath, listArtifacts } from "../../../src/kernel/agent/run/artifacts.ts";
import { confirmProbe, probeCloud } from "../../../src/kernel/agent/backends/cloud-probe.ts";
import { cloudTurn, cloudRequest } from "../../../src/kernel/agent/backends/cloud-tools.ts";
import { fakeCloudReceipt } from "../../fake-cloud-probe.ts";
import { readSkill, seedBuiltinSkills } from "../../../src/kernel/agent/prompt/specs.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { writeWorkFile } from "../../../src/context/sources/work.ts";
import { parseFlow, describeStage, saveFlow, seedBuiltinFlows } from "../../../src/loops/flows/definitions.ts";
import { advance, followStudyNow, reportStage, startFlow, startRound, stopFlow } from "../../../src/loops/flows/engine.ts";
import { getStage, itemFlow, stageLog } from "../../../src/loops/flows/store.ts";
import { closeDirection, confirmDirection, direction, directions, findings, recordFinding, saveProposals, trial, trials } from "../../../src/loops/studies/store.ts";
import { coverage, capabilitiesPath, planningMaterials } from "../../../src/loops/studies/materials.ts";
import { proposeDirections, readLedger, recordFollowTrial } from "../../../src/loops/studies/service.ts";
import { git } from "../../../src/core/git.ts";
import { followStudy } from "../../../src/loops/studies/auto-follow.ts";

it.each([true, false])("结果确认关卡按研究当前是否有跟进选择答复人（跟进 %s）", async follow => {
  const app = await fixture();
  configureFollow(app);
  app.config.longTasks.auto.studies = follow;
  const item = await upsertItem(app, undefined, { spaceId: "personal", title: "核对清单", kind: "watch" }, "user");
  const flow = JSON.parse(definition());
  flow.stages.unshift({ id: "map", name: "整理清单", by: { run: {} }, done: "confirm", confirm: "supervisor" });
  await saveFlow(app, JSON.stringify(flow), "user");
  await startFlow(app, item.id, flow.id, owner);
  const stage = () => getStage(app, item.id, "map");
  const runId = (await stage()).control.runId!;
  await reportStage(app, item.id, "map", { state: "done", note: "清单已整理", evidence: [runId] }, { actor: "assistant", userId: "owner", runId });
  const ask = await getAsk(app, (await stage()).askId!);
  expect((await stage()).waitingOn).toBe(follow ? "跟进助手" : "owner");
  if (follow) {
    expect(ask.shownAt).toBeNull();
    await answerWorkerQuestion(app, (await autoFollowFor(app, "study", item.id))!.id, ask.id, "确认");
  } else await answerAsk(app, ask.id, { by: "owner", choice: 0 });
  expect((await stage()).state).toBe("done");
  expect((await getAsk(app, ask.id)).answeredBy).toBe(follow ? "supervisor" : "owner");
});

it("方向、预算内升档和本轮小结先交给同一个跟进，研究本人仍可选择", async () => {
  const f = await setup({ ai: "cheap", escalate: { to: "strong", max: 1 } }, "manual", true);
  const { app, item, s } = f, task = (await autoFollowFor(app, "study", item.id))!;
  expect(task.goal).toBe(item.title);
  const askId = async (stage: string) => (await s(stage)).askId!;
  await proposeDirections(app, { item: item.id, directions: [planned(1)] }, await f.by());
  expect(await listAsks(app, { status: "pending" })).toEqual([]);
  expect((await s("plan")).waitingOn).toBe("跟进助手");
  expect(await supervisorFacts(app, task)).toMatchObject({ active: 1, pendingQuestions: 1 });
  await expect(answerWorkerQuestion(app, "other", await askId("plan"), planned(1).goal)).rejects.toThrow();
  await answerWorkerQuestion(app, task.id, await askId("plan"), planned(1).goal);
  expect((await s("plan")).note).toContain("跟进助手确认方向");
  const t = (await s("try")).control.trialId!;
  await result(f, "unclear", true);
  await advance(app, item.id);
  expect((await trial(app, t)).attempts).toBe(1);
  expect((await s("try")).waitingOn).toBe("跟进助手");
  await answerWorkerQuestion(app, task.id, await askId("try"), "升档重跑");
  expect(await trial(app, t)).toMatchObject({ attempts: 2, escalated: 1 });
  await result(f);
  await summary(f);
  const next = await askId("summary");
  expect(await supervisorFacts(app, task)).toMatchObject({ active: 0, pendingQuestions: 1 });
  expect((await getAsk(app, next)).question).toContain("本轮核验结束");
  expect(await listAsks(app, { status: "pending" })).toEqual([]);
  await answerWorkerQuestion(app, task.id, next, "开始下一轮");
  expect((await itemFlow(app, item.id))!.round).toBe(2);
  expect((await autoFollowFor(app, "study", item.id))?.id).toBe(task.id);
});

it.each(["full", "label", "label-with-space"])("方向的目标比卡片选项长、截断处正好是空格时，跟进写回 %s 仍然选得上", async how => {
  const f = await setup({}, "manual", true);
  const { app, item, s } = f, task = (await autoFollowFor(app, "study", item.id))!;
  // The 40th character is a space, so the option kept for the card would end in one.
  const head = "核".repeat(39), goals = [`${head} 第一个方向的后半句`, `另${head.slice(1)} 第二个方向的后半句`];
  await proposeDirections(app, { item: item.id, directions: goals.map(goal => ({ ...planned(1), goal })) }, await f.by());
  const ask = await getAsk(app, (await s("plan")).askId!);
  expect(ask.options.map(o => o.label)).toEqual([head, `另${head.slice(1)}`, "这一轮不跑"]);
  await expect(answerWorkerQuestion(app, task.id, ask.id, "核")).rejects.toThrow("请按研究关卡的原选项回答");
  await answerWorkerQuestion(app, task.id, ask.id, how === "full" ? goals[1] : how === "label" ? ask.options[1].label : ask.options[1].label + " ");
  expect((await s("plan")).note).toContain(`跟进助手确认方向：${goals[1]}`);
  expect((await directions(app, item.id)).map(d => d.state)).toEqual(["dropped", "active"]);
});

it("研究正常完成后本人再来一轮，按新目标和预算把方向交给新的跟进", async () => {
  const f = await setup({}, "manual", true), { app, item, s } = f;
  const first = (await autoFollowFor(app, "study", item.id))!;
  await select(f, 1);
  await result(f);
  await summary(f);
  await answerWorkerQuestion(app, first.id, (await s("summary")).askId!, "停在这一轮");
  await changeLongTask(app, first.id, { action: "brief", brief: { doneWhen: ["完成第一个试验"] } });
  await changeLongTask(app, first.id, { action: "budget", budget: { hours: 1 } });
  const wake = (await one<{ id: string }>(app.db, "select id from runs where lane=? and kind='supervise'", "supervisor:" + first.id))!;
  await run(app.db, "update runs set status='running' where id=?", wake.id);
  await submitSupervisorReport(app, wake.id, { status: "done", stage: "小结", goalCheck: ["试验完成"], actions: [], decisions: [],
    progress: { done: ["完成第一轮"], doing: [], next: [] }, askOwner: [] });
  await backfillAutoFollow(app);
  expect(await autoFollowFor(app, "study", item.id)).toBeNull();

  const goal = "这一轮只核对配置文件";
  await startRound(app, item.id, owner, new Date(), goal);
  const next = await autoFollowFor(app, "study", item.id);
  expect(next).toMatchObject({ status: "active", goal, confirmedAt: null, budget: { hours: 8 }, notes: [] });
  expect(next!.id).not.toBe(first.id);
  expect(await getLongTask(app, first.id)).toMatchObject({ status: "done", goal: item.title, budget: { hours: 1 }, notes: [{ runId: wake.id }] });
  expect((await supervisorFacts(app, await getLongTask(app, first.id))).active).toBe(0);
  await proposeDirections(app, { item: item.id, directions: [{ ...planned(1), goal, trials: [{ object: "配置文件", check: "核对默认值" }] }] }, await f.by());
  expect((await s("plan")).waitingOn).toBe("跟进助手");
  const question = (await s("plan")).askId!;
  await answerWorkerQuestion(app, next!.id, question, goal);
  expect((await getAsk(app, question)).answeredBy).toBe("supervisor");

  await changeLongTask(app, next!.id, { action: "detach" });
  await result(f);
  await summary(f);
  await startRound(app, item.id, owner);
  await proposeDirections(app, { item: item.id, directions: [planned(1)] }, await f.by());
  expect(await autoFollowFor(app, "study", item.id)).toBeNull();
  expect((await s("plan")).waitingOn).toBe("owner");
});

it("跟进派普通运行补跑的试验记进研究，小结已写完就重开归并；只认本长任务结束的运行，一次只记一次", async () => {
  const f = await setup({}, "manual", true), { app, item, s } = f;
  const task = (await autoFollowFor(app, "study", item.id))!;
  await proposeDirections(app, { item: item.id, directions: [planned(1)] }, await f.by());
  await answerWorkerQuestion(app, task.id, (await s("plan")).askId!, planned(1).goal);
  await result(f);
  await summary(f);
  expect((await s("summary")).state).toBe("done");
  const sup = await createRun(app, { kind: "supervise", title: "跟进", input: { longTaskId: task.id }, userId: "owner" });
  const worker = await createRun(app, { kind: "agent", title: "assistant：补跑真实项目", input: { longTaskId: task.id, spec: "assistant", task: "补跑" }, userId: "owner" });
  const input = { run: worker.id, object: "真实项目 demo-shop", check: "按说明安装并构建", result: "failed" as const, summary: "条件：demo-cli 1.2；命令 demo-cli build；期望成功，实际退出 1" };
  const tool = async (role: string, a: object) => { const r = await callTool({ ...ctx(f, sup.id), role }, "record_follow_trial", a); if (r.isError) throw new Error(r.text); return r.text; };
  await expect(tool("assistant", input)).rejects.toThrow("只有跟进角色");
  await expect(tool("supervisor", input)).rejects.toThrow("还没结束");
  await run(app.db, "update runs set status='done',finished_at=? where id=?", now(), worker.id);
  const other = await createRun(app, { kind: "agent", title: "别的", input: { longTaskId: "lt-other" }, userId: "owner" });
  await run(app.db, "update runs set status='done' where id=?", other.id);
  await expect(tool("supervisor", { ...input, run: other.id })).rejects.toThrow("本长任务");

  expect(await tool("supervisor", input)).toContain("已重开");
  const filed = (await trials(app, item.id)).find((t) => t.run_id === worker.id)!;
  expect(filed).toMatchObject({ state: "reported", result: "failed", round: 1, object: "真实项目 demo-shop", direction_id: (await directions(app, item.id))[0].id });
  expect(filed.summary).toContain(worker.id);
  expect((await s("summary")).state).toBe("doing");
  expect((await stageLog(app, item.id)).some((l) => l.stageId === "summary" && l.toState === "pending" && l.note.includes(filed.id))).toBe(true);
  await expect(tool("supervisor", input)).rejects.toThrow("已经记成试验");

  // A second one filed before the summary read the record waits for it; one filed after it read starts it again.
  const late = async () => {
    const w = await createRun(app, { kind: "agent", title: "assistant：再补一个", input: { longTaskId: task.id }, userId: "owner" });
    await run(app.db, "update runs set status='done' where id=?", w.id);
    return { w, text: await tool("supervisor", { ...input, run: w.id, object: `样本 ${w.id}` }) };
  };
  const summaryRun = (await s("summary")).control.runId!;
  expect((await late()).text).toContain("写时会一起归并");
  expect((await s("summary")).control.runId).toBe(summaryRun);
  expect(await readLedger(app, { item: item.id, round: 1 }, summaryRun)).toContain(filed.id);
  const after = await late();
  expect(after.text).toContain("已经读过记录，重新开始");
  expect((await s("summary")).state).toBe("doing");
  expect((await s("summary")).control.runId).not.toBe(summaryRun);
  expect((await getRun(app, summaryRun)).status).not.toBe("running");
});

it("跟进选了这一轮不跑以后补记的试验，归到研究最近的方向，跳过的小结照样重开", async () => {
  const f = await setup({}, "manual", true), { app, item, s } = f;
  const task = (await autoFollowFor(app, "study", item.id))!;
  await proposeDirections(app, { item: item.id, directions: [planned(1)] }, await f.by());
  await answerWorkerQuestion(app, task.id, (await s("plan")).askId!, planned(1).goal);
  await result(f);
  await summary(f);
  const first = (await directions(app, item.id))[0];
  await closeDirection(app, first.id, "done", "一项跑完");
  await answerWorkerQuestion(app, task.id, (await s("summary")).askId!, "开始下一轮");
  await proposeDirections(app, { item: item.id, directions: [planned(1)] }, await f.by());
  await answerWorkerQuestion(app, task.id, (await s("plan")).askId!, "这一轮不跑");
  expect([(await s("try")).state, (await s("summary")).state]).toEqual(["skipped", "skipped"]);
  const sup = await createRun(app, { kind: "supervise", title: "跟进", input: { longTaskId: task.id }, userId: "owner" });
  const worker = await createRun(app, { kind: "agent", title: "assistant：补跑", input: { longTaskId: task.id }, userId: "owner" });
  await run(app.db, "update runs set status='done' where id=?", worker.id);
  const text = await recordFollowTrial(app, sup.id, { run: worker.id, object: "第 1 轮被挡住的样本", check: "换干净目录重跑", result: "passed", summary: "重跑通过" });
  expect(text).toContain("已重开");
  expect((await trials(app, item.id)).find((t) => t.run_id === worker.id)).toMatchObject({ round: 2, direction_id: first.id });
  expect((await s("summary")).state).toBe("doing");
  expect((await itemFlow(app, item.id))!.roundClosedAt).toBeNull();
});

it("跟进判定自己跟进的研究的发现：只改状态、要写依据；交给改受跟进的预算限制", async () => {
  const f = await setup({}, "manual", true), { app, item, s } = f;
  const task = (await autoFollowFor(app, "study", item.id))!;
  await run(app.db, "update long_tasks set status='active' where id=?", task.id);
  await proposeDirections(app, { item: item.id, directions: [planned(1)] }, await f.by());
  await answerWorkerQuestion(app, task.id, (await s("plan")).askId!, planned(1).goal);
  await result(f, "failed");
  const id = await recordFinding(app, { item: item.id, kind: "defect", title: "缺参时退出码是 0", repro: "一段话", trials: [(await trials(app, item.id))[0].id] });
  const sup = await createRun(app, { kind: "supervise", title: "跟进", lane: `supervisor:${task.id}`, input: { longTaskId: task.id }, userId: "owner" });
  await run(app.db, "update runs set status='running' where id=?", sup.id);
  const call = (name: string, a: object) => callTool({ ...ctx(f, sup.id), role: "supervisor" }, name, { item: item.id, ...a });
  expect((await call("revise_study_finding", { finding: id, title: "改个标题", state: "confirmed", reason: "复现过" })).text).toContain("只判定状态");
  expect((await call("revise_study_finding", { finding: id, state: "fixed", reason: "看着像改好了" })).isError).toBe(true);
  expect((await call("revise_study_finding", { finding: id, state: "confirmed" })).text).toContain("依据");
  expect((await call("revise_study_finding", { finding: id, state: "confirmed", reason: "按复现办法在空目录里重跑，退出码确实是 0" })).isError).toBe(false);
  expect((await findings(app, item.id))[0]).toMatchObject({ state: "confirmed", state_reason: expect.stringContaining("跟进判定：按复现办法") });
  const other = await upsertItem(app, undefined, { spaceId: "personal", title: "别的研究", kind: "watch" }, "user");
  expect((await callTool({ ...ctx(f, sup.id), role: "supervisor" }, "queue_study_fixes", { item: other.id, findings: [id] })).text).toContain("自己跟进的研究");
  await run(app.db, "update long_tasks set budget=json_set(budget,'$.hours',0) where id=?", task.id);
  expect((await call("queue_study_fixes", { findings: [id] })).text).toContain("工作时长");
  expect((await findings(app, item.id))[0].fix_queued_at).toBeNull();
});

it("本人说过不用跟进后可以再交给跟进，开关关着也行；等本人答的下一轮改问跟进，不留两张", async () => {
  const f = await setup({}, "manual", true), { app, item, s } = f;
  const first = (await autoFollowFor(app, "study", item.id))!;
  await proposeDirections(app, { item: item.id, directions: [planned(1)] }, await f.by());
  await answerWorkerQuestion(app, first.id, (await s("plan")).askId!, planned(1).goal);
  await result(f);
  await summary(f);
  const ownerCard = (await s("summary")).askId!;
  await changeLongTask(app, first.id, { action: "detach" });
  expect((await listAsks(app, { status: "pending" })).map(a => a.id)).toEqual([ownerCard]);
  app.config.longTasks.auto.studies = false;
  await expect(() => followStudy(app, item.id, "someone-else")).rejects.toThrow("只有研究本人");

  const view = await followStudyNow(app, item.id, "owner");
  const next = (await autoFollowFor(app, "study", item.id))!;
  expect(next).toMatchObject({ status: "active", sourceGeneration: 2 });
  expect(next.id).not.toBe(first.id);
  expect(view.supervisor).toMatchObject({ id: next.id, status: "active" });
  expect((await getAsk(app, ownerCard)).status).toBe("cancelled");
  const routed = (await s("summary")).askId!;
  expect(routed).not.toBe(ownerCard);
  expect(await listAsks(app, { status: "pending" })).toEqual([]);
  expect(await one(app.db, "select 1 from messages where conversation_id=? and text like '已按你的要求交给%'", next.threadId)).toBeTruthy();
  await followStudyNow(app, item.id, "owner");
  expect((await autoFollowFor(app, "study", item.id))!.id).toBe(next.id);
  await answerWorkerQuestion(app, next.id, routed, "开始下一轮");
  expect((await itemFlow(app, item.id))!.round).toBe(2);
});

it("任务书的必问事项按原选项发给本人，回答记在同一个方向上", async () => {
  const f = await setup({}, "manual", true), { app, item } = f;
  const task = (await autoFollowFor(app, "study", item.id))!, goal = "继续试验";
  // Long since the follow-up started, with nothing worked: still in budget. Out of work hours: the owner decides.
  await run(app.db, "update long_tasks set created_at=? where id=?", new Date(Date.now() - (task.budget.hours + 1) * 3_600_000).toISOString(), task.id);
  expect(await supervisorHours(app, await getLongTask(app, task.id))).toBe(0);
  await run(app.db, "update long_tasks set budget=json_set(budget,'$.hours',0) where id=?", task.id);
  await proposeDirections(app, { item: item.id, directions: [{ ...planned(1), goal }] }, await f.by());
  const questionId = (await f.s("plan")).askId!;
  await expect(answerWorkerQuestion(app, task.id, questionId, goal)).rejects.toThrow("工作时长");
  expect((await getAsk(app, questionId)).status).toBe("pending");
  const round = (await one<{ id: string }>(app.db, "select id from runs where lane=?", "supervisor:" + task.id))!;
  await run(app.db, "update runs set status='running' where id=?", round.id);
  await submitSupervisorReport(app, round.id, { status: "needs-owner", stage: "方向", goalCheck: [], actions: [], decisions: [],
    brief: { scope: ["原范围"], constraints: [], doneWhen: ["完成验证"], outOfScope: [] },
    progress: { done: [], doing: [], next: [] }, askOwner: [{ questionId, question: "已用完总时长预算，是否继续？", options: [goal, "这一轮不跑"], prefer: "这一轮不跑", why: "总时长预算已用完" }] });
  const [card] = await listAsks(app, { conversationId: task.threadId, status: "pending" });
  expect(card.handler).toBe("supervisor-questions");
  await answerAsk(app, card.id, { by: "owner", value: { q0: goal } });
  expect((await getAsk(app, questionId)).answeredBy).toBe("owner");
  expect((await f.s("plan")).note).toContain("本人确认方向");
});

it("只为进行中的研究补挂一次；退出时恢复待选方向，以后重启仍沿用本人选择", async () => {
  const f = await setup(), { app, item } = f;
  configureFollow(app);
  await proposeDirections(app, { item: item.id, directions: [planned(1)] }, await f.by());
  await backfillAutoFollow(app);
  expect(await autoFollowFor(app, "study", item.id)).toBeNull();
  const original = (await f.s("plan")).askId!;
  const ended = await upsertItem(app, undefined, { spaceId: item.spaceId, title: "已结束的研究", kind: "watch" }, "user");
  await startFlow(app, ended.id, "demo-study", owner);
  await stopFlow(app, ended.id, "owner");
  const ordinary = await upsertItem(app, undefined, { spaceId: item.spaceId, title: "普通事项", kind: "todo" }, "user");
  await saveFlow(app, JSON.stringify({ id: "ordinary", name: "普通流程", stages: [{ id: "do", name: "处理", by: "owner" }] }), "user");
  await startFlow(app, ordinary.id, "ordinary", owner);
  const code = await createRun(app, { userId: "owner", kind: "code", spaceId: item.spaceId, title: "核对文档", input: { task: "核对文档", maxRounds: 4 } });
  app.config.longTasks.auto.studies = true;
  await backfillAutoFollow(app);
  const codeTask = await autoFollowFor(app, "code", code.id);
  expect(codeTask?.goal).toBe("核对文档");
  expect(await autoFollowFor(app, "study", ended.id)).toBeNull();
  expect(await autoFollowFor(app, "study", ordinary.id)).toBeNull();
  const task = (await autoFollowFor(app, "study", item.id))!, routed = (await f.s("plan")).askId!;
  expect((await getAsk(app, original)).status).toBe("cancelled");
  await backfillAutoFollow(app);
  expect((await autoFollowFor(app, "code", code.id))?.id).toBe(codeTask!.id);
  expect((await f.s("plan")).askId).toBe(routed);
  expect((await getAsk(app, routed)).shownAt).toBeNull();
  await changeLongTask(app, task.id, { action: "detach" });
  expect((await f.s("plan")).waitingOn).toBe("owner");
  expect((await getAsk(app, routed)).shownAt).toBeTruthy();
  expect((await listAsks(app, { status: "pending" })).map(a => a.id)).toContain(routed);
  await expect(answerWorkerQuestion(app, task.id, routed, planned(1).goal)).rejects.toThrow();
  await answerAsk(app, routed, { by: "owner", choice: 0 });
  await backfillAutoFollow(app);
  expect(await autoFollowFor(app, "study", item.id)).toBeNull();
  expect((await f.s("try")).control.trialId).toBeTruthy();
});

it("HTTP 交试验、发现和阶段的正文保存为可追溯的运行产物", async () => {
  const f = await setup();
  await select(f, 1);
  const app = f.app;
  const profile = agentProfileSchema.parse({ id: "cloud-demo", transport: "doubao", command: "unused" });
  app.config.agents.profiles.push(profile);
  app.config.webUrl = "https://8.8.8.8";
  const tools = ["read_source", "trial_report", "record_finding", "stage_report"] as const;
  Object.assign(app.config.agents.cloudTools, { enabled: true, credentialIn: "message", backends: [profile.id], tools: [...tools] });
  const probe = await probeCloud(app, profile.id, async (_app, _profile, req) => ({
    text: fakeCloudReceipt(app, req.prompt.match(/challenge\/([\w-]+)/)![1], "header"), agent: "fake", stopReason: "end_turn",
  }), "owner");
  await confirmProbe(app, profile.id, probe.id, "owner");
  const turn = async (id: string, names: readonly string[], calls: (request: (name: string, args: unknown) => ReturnType<typeof cloudRequest>) => Promise<void>) => {
    await run(app.db, "update runs set status='running' where id=?", id);
    return cloudTurn(app, profile, { ...ctx(f, id), tools: new Set(names) }, { cwd: app.home, runId: id, prompt: "提交结果" }, () => {}, async req => {
      const secret = req.prompt.match(/oct_[\w-]+/)![0];
      await calls((name, args) => cloudRequest(app, secret, "header", name, args));
      return { text: "已交", agent: "fake", stopReason: "end_turn" };
    });
  };

  const attempt = (await f.s("try")).control.runId!, trialId = (await f.s("try")).control.trialId!;
  await turn(attempt, ["read_source", "trial_report"], async request => {
    const report = { trial: trialId, result: "failed", summary: "退出码与预期不同" };
    for (const evidence of [["artifacts/REPORT.md"], ["X:\\sandbox\\report.txt"]])
      expect(await request("trial_report", { ...report, evidence })).toMatchObject({ isError: true, text: expect.stringMatching(/沙箱.*evidence_text/) });
    expect(await request("read_source", { source: "artifacts/REPORT.md" })).toMatchObject({ isError: true, text: expect.stringMatching(/沙箱.*evidence_text/) });
    expect(await request("trial_report", { ...report, evidence_text: "a".repeat(4001) })).toMatchObject({ isError: true, text: expect.stringContaining("4000") });
    expect(await request("trial_report", { ...report, evidence_text: "预期退出码 1，实际退出码 0\n" })).toMatchObject({ isError: false });
  });
  const [trialFile] = await listArtifacts(app, attempt);
  expect(readFileSync(artifactPath(app, trialFile), "utf8")).toBe("预期退出码 1，实际退出码 0\n");
  expect(JSON.parse((await trial(app, trialId)).evidence)).toEqual([trialFile.id]);
  await terminal(f);

  const wrap = (await f.s("summary")).control.runId!;
  await turn(wrap, ["record_finding", "stage_report"], async request => {
    const finding = { item: f.item.id, kind: "defect", title: "退出码错误", trials: [trialId] };
    expect(await request("record_finding", { ...finding, repro: "artifacts/repro.md" })).toMatchObject({ isError: true, text: expect.stringMatching(/沙箱.*evidence_text/) });
    expect(await request("record_finding", { ...finding, repro: "执行示例命令", evidence_text: "stdout: 示例命令输出" })).toMatchObject({ isError: false });
    const stage = { item: f.item.id, stage: "summary", state: "done", note: "已核对退出码并记录发现。" };
    expect(await request("stage_report", { ...stage, evidence: ["sandbox/result.md"] })).toMatchObject({ isError: true, text: expect.stringMatching(/沙箱.*evidence_text/) });
    expect(await request("stage_report", { ...stage, evidence_text: "1 条试验复现，1 条发现" })).toMatchObject({ isError: false });
  });
  const artifacts = await listArtifacts(app, wrap);
  const findingFile = artifacts.find(a => a.caption === "发现证据")!, stageFile = artifacts.find(a => a.caption === "阶段证据")!;
  expect(readFileSync(artifactPath(app, findingFile), "utf8")).toBe("stdout: 示例命令输出");
  expect((await findings(app, f.item.id))[0].repro).toContain(findingFile.url);
  expect(readFileSync(artifactPath(app, stageFile), "utf8")).toBe("1 条试验复现，1 条发现");
  expect(await f.s("summary")).toMatchObject({ state: "done", evidence: [`run:${wrap}`], control: { links: [{ label: stageFile.caption, url: app.config.webUrl + stageFile.url }] } });
});

it("本机工具错误明确指出事项参数、试验 id、飞书 token 和无流程时的正确做法", async () => {
  const app = await fixture();
  const item = await upsertItem(app, undefined, { spaceId: "personal", title: "普通待办", kind: "todo" }, "user");
  const local: ToolContext = { userId: "owner", app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent" };
  const trialId = "st0mwxabcde123456abcd";
  expect(await callTool(local, "read_item", { item: item.id })).toMatchObject({ isError: false, text: expect.stringContaining("参数 item 按 item_id 理解了") });
  expect(await callTool(local, "read_item", { item_id: item.id })).toMatchObject({ isError: false });
  expect(await callTool(local, "read_run", { run_id: trialId })).toMatchObject({ isError: true, text: expect.stringMatching(/试验 id.*read_ledger/) });
  expect(await callTool(local, "read_page", { page: "DemoToken1234567890Abc" })).toMatchObject({ isError: true, text: expect.stringMatching(/飞书知识库节点 token.*lark_doc_fetch/) });
  expect(await callTool(local, "stage_report", { item: item.id, stage: "review", state: "done", note: "已经核对。" })).toMatchObject({ isError: true, text: expect.stringMatching(/没有进行中的流程.*upsert_item.*id 和 note/) });
  expect(await callTool(local, "record_finding", { item: item.id, kind: "gap", title: "示例", repro: "执行一条命令", trials: [trialId] })).toMatchObject({ isError: true, text: expect.stringMatching(/没有进行中的研究流程.*upsert_item/) });
});

describe("研究定义与内置材料", () => {
  it("阶段只授 study 工具，trials 支持档位、时间、预算和人话", async () => {
    const raw = definition({ ai: "cheap", at: "10:00", window: "23:00-06:00", escalate: { to: "strong", max: 2 }, tools: ["trial_report"] });
    const d = parseFlow(raw).stages[1];
    expect(d.by).toEqual({ object: "trials" });
    expect(await describeStage(d)).toMatchObject({ carrier: "按确认的方向逐个去试", budget: "最多 8 个试验、最多跑 240 分钟" });
    expect(() => parseFlow(definition({ tools: ["write_page"] }))).toThrow("study");
    expect(() => parseFlow(definition({ tools: ["delegate_code"] }))).toThrow("study");
    expect(parseFlow(definition({ by: { object: "trials", agent: "assistant", skill: "study-trial" } })).stages[1].by).toMatchObject({ skill: "study-trial" });
  });
  it("内置流程能解析，四个技能补缺播种，用户改动保留", async () => {
    const app = await fixture(), root = resolve(".");
    expect(seedBuiltinFlows(app, root)).toContain("study");
    const f = parseFlow(readFileSync(join(root, "flows/library/study.yaml"), "utf8"));
    expect(f.repeat).toEqual({ from: "plan", every: "manual" }); expect(f.stages.map((s) => s.id)).toEqual(["map", "plan", "try", "summary", "fix"]);
    const added = seedBuiltinSkills(app, root);
    for (const n of ["study-map", "study-plan", "study-trial", "study-summary"]) { expect(added).toContain(n); expect(readSkill(app, n).body).toContain("# "); }
    const path = join(app.libraryDir, "_skills/study-map/SKILL.md"); writeFileSync(path, "---\nname: study-map\ndescription: 自定\n---\n自定内容\n");
    expect(seedBuiltinSkills(app, root)).toEqual([]); expect(readSkill(app, "study-map").body).toContain("自定内容");
  });
  it("梳理任务指定 write_file 工作文件，定方向只带覆盖次数日期和提交标题", async () => {
    const app = await fixture(); seedBuiltinFlows(app, resolve("."));
    const item = await upsertItem(app, undefined, { spaceId: "personal", title: "demo-cli 研究", kind: "watch" }, "user");
    await startFlow(app, item.id, "study", owner);
    const task = String((await getRun(app, (await getStage(app, item.id, "map")).by!)).input.task);
    expect(task).toContain("write_file"); expect(task).toContain(capabilitiesPath(item.id)); expect(task).toContain("不要写 Wiki");
    const file = await writeWorkFile(app, { spaceId: "personal", path: capabilitiesPath(item.id), text: "# 功能\n## 安装工具\n示例\n## 执行任务\n示例\n## 没弄清的\n无" });
    const [d] = await saveProposals(app, { item: item.id, directions: [planned(1)] }, 1); await confirmDirection(app, d.id, "");
    await run(app.db, "update study_trials set object='安装工具：示例',state='reported',result='passed',summary='绝不能带进任务的旧结论' where direction_id=?", d.id);
    const c = await coverage(app, item); expect(c.ref).toBe(`src:${file.id}`); expect(c.features[0]).toMatchObject({ title: "安装工具", trials: 1 }); expect(c.features[1].trials).toBe(0);
    const m = await planningMaterials(app, item); expect(m).toContain("粗略"); expect(m).toContain("试过 1 次"); expect(m).not.toContain("旧结论"); expect(m).not.toContain("passed");
    const repo = join(app.home, "demo-cli"); mkdirSync(repo); git(repo, ["init", "-q"]); git(repo, ["config", "user.name", "test"]); git(repo, ["config", "user.email", "test@example.com"]); git(repo, ["commit", "--allow-empty", "-qm", "增加任务入口"]);
    await createSpace(app, { id: "demo-cli", name: "示例命令行", rootPath: repo, parentId: "personal" });
    expect(await planningMaterials(app, item)).toContain("增加任务入口");
  });
});

describe("提案对账与本人选择", () => {
  it("重复去掉并记以前的结果，同对象不同检查带 prior，不因通过删方向", async () => {
    const f = await setup();
    const [old] = await saveProposals(f.app, { item: f.item.id, directions: [planned(1)] }, 1); await confirmDirection(f.app, old.id, "");
    await run(f.app.db, "update study_trials set state='reported',result='passed',summary=? where direction_id=?", "没有问题\n第二行不能进简短对账", old.id);
    await closeDirection(f.app, old.id, "done", "试完了");
    const proposal = planned(1); proposal.trials = [{ object: "  功能 1  ", check: "执行帮助命令 " }, { object: "功能 1", check: "检查异常参数" }];
    await proposeDirections(f.app, { item: f.item.id, directions: [proposal] }, await f.by());
    const d = (await directions(f.app, f.item.id)).find((d) => d.state === "proposed")!;
    expect(JSON.parse(d.removed)).toMatchObject([{ prior: "以前试过：passed、没有问题" }]);
    expect(JSON.parse(d.plan)).toMatchObject([{ check: "检查异常参数", prior: expect.stringContaining("passed") }]);
    expect((await getAsk(f.app, (await f.s("plan")).askId!)).question).toContain("1 个以前做过并被去掉");
    expect(await trials(f.app, f.item.id)).toHaveLength(1);
    await answerAsk(f.app, (await f.s("plan")).askId!, { choice: 0, text: "只跑无网络用例", by: "owner" });
    expect((await direction(f.app, d.id)).note).toBe("只跑无网络用例");
    const t = (await trials(f.app, f.item.id)).find((t) => t.direction_id === d.id)!;
    expect(t.prior).toContain("没有问题"); expect((await getRun(f.app, t.run_id!)).input.task).toContain("只跑无网络用例");
  });
  it("英文大小写、首尾与连续空白被规范化，但没有结果的旧试验不去掉", async () => {
    const f = await setup(); const p = planned(1); p.trials = [{ object: "Demo   CLI", check: " RUN Help " }];
    const [d] = await saveProposals(f.app, { item: f.item.id, directions: [p] }, 1); await confirmDirection(f.app, d.id, "");
    const next = planned(1); next.trials = [{ object: "demo cli", check: "run help" }];
    expect(JSON.parse((await saveProposals(f.app, { item: f.item.id, directions: [next] }, 2))[0].plan)).toHaveLength(1);
    await run(f.app.db, "update study_trials set result='passed',state='reported' where direction_id=?", d.id);
    expect(JSON.parse((await saveProposals(f.app, { item: f.item.id, directions: [next] }, 2))[0].removed)).toHaveLength(1);
  });
  it("空提案也问本人，非本人回答在写答案前被拒；知道后跳过余下阶段", async () => {
    const f = await setup(); await proposeDirections(f.app, { item: f.item.id, directions: [], note: "暂时没有值得试的方向" }, await f.by());
    const ask = await getAsk(f.app, (await f.s("plan")).askId!); expect(ask.question).toContain("这一轮没有提出方向"); expect(ask.options.map((x) => x.label)).toEqual(["知道了"]);
    await expect(answerAsk(f.app, ask.id, { choice: 0, by: "another" })).rejects.toThrow("本人"); expect((await getAsk(f.app, ask.id)).status).toBe("pending");
    await answerAsk(f.app, ask.id, { choice: 0, by: "owner" }); expect((await f.s("try")).state).toBe("skipped"); expect((await f.s("summary")).state).toBe("skipped"); expect((await itemFlow(f.app, f.item.id))!.roundClosedAt).toBeTruthy();
  });
  it("选这一轮不跑不建立试验队列；自由文本不会代替选择", async () => {
    const f = await setup(); await proposeDirections(f.app, { item: f.item.id, directions: [planned()] }, await f.by());
    await answerAsk(f.app, (await f.s("plan")).askId!, { text: "再想一想", by: "owner" }); expect((await f.s("plan")).state).toBe("doing"); expect(await trials(f.app, f.item.id)).toEqual([]);
    await answerAsk(f.app, (await f.s("plan")).askId!, { choice: 1, by: "owner" }); expect(await trials(f.app, f.item.id)).toEqual([]); expect((await f.s("try")).note).toContain("这一轮不跑");
  });
  it("不能靠 stage_report 绕过方向选择，不能从别的运行交提案", async () => {
    const f = await setup(); await expect(proposeDirections(f.app, { item: f.item.id, directions: [] }, { actor: "assistant", userId: "owner" })).rejects.toThrow("运行");
    await expect(reportStage(f.app, f.item.id, "plan", { state: "done", note: "直接开始", evidence: [(await f.by()).runId!] }, await f.by())).rejects.toThrow("不能用 stage_report");
  });
});
