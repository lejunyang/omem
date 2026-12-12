import { autoFollowFor, backfillAutoFollow } from "../../../src/agents/auto-follow.ts";
import { changeLongTask, getLongTask } from "../../../src/agents/long-tasks.ts";
import { supervisorFacts, supervisorHours } from "../../../src/agents/supervisor.ts";
import { submitSupervisorReport } from "../../../src/agents/supervisor-report.ts";
import { answerWorkerQuestion } from "../../../src/agents/supervisor-code.ts";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createWriteStream, readdirSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sqliteOnly, testApp } from "../../helpers.ts";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { now } from "../../../src/core/util.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { answerAsk, getAsk, listAsks } from "../../../src/agents/asks.ts";
import { createRun, getRun, trackAbort, __testHandlers } from "../../../src/agents/runs.ts";
import { artifactInbox, artifactPath, listArtifacts } from "../../../src/agents/artifacts.ts";
import { confirmProbe, probeCloud } from "../../../src/agents/cloud-probe.ts";
import { cloudTurn, cloudRequest } from "../../../src/agents/cloud-tools.ts";
import { fakeCloudReceipt } from "../../fake-cloud-probe.ts";
import { readSkill, seedBuiltinSkills } from "../../../src/agents/specs.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { upsertItem } from "../../../src/items/store.ts";
import { writeWorkFile } from "../../../src/sources/work.ts";
import { parseFlow, describeStage, saveFlow, seedBuiltinFlows } from "../../../src/loops/flows/definitions.ts";
import { advance, flowReminders, flowView, followStudyNow, ownerAction, reopenStage, reportStage, startFlow, startRound, stopFlow, updateStageBudget } from "../../../src/loops/flows/engine.ts";
import { getStage, itemFlow, stageLog } from "../../../src/loops/flows/store.ts";
import { closeDirection, confirmDirection, direction, directions, findings, idleRounds, recordFinding, saveProposals, trial, trials, reconcile, type Trial } from "../../../src/loops/studies/store.ts";
import { coverage, capabilitiesPath, planningMaterials } from "../../../src/loops/studies/materials.ts";
import { proposeDirections, readLedger, recordFollowTrial, reportTrial, studyView } from "../../../src/loops/studies/service.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { git } from "../../../src/core/git.ts";
import { cleanupFetched, mergeLibrary, snapshotStream, type Fetched } from "../../../src/core/pull.ts";
import { appendToSource } from "../../../src/sources/store.ts";
import * as runner from "../../../src/agents/runner.ts";
import { putScope, scopeView } from "../../../src/loops/studies/scope.ts";
import { followStudy } from "../../../src/loops/studies/auto-follow.ts";

const apps: App[] = [], servers: FastifyInstance[] = [];
const owner = { actor: "owner", userId: "owner" };
function fixture() { const a = testApp(); a.config.flows.autoAdvance = 20; apps.push(a); return a; }
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) { app.events.emit("close"); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});
const planned = (n = 3) => ({ goal: "逐项核验命令", approach: "用 demo-cli 逐个走入口", acceptance: `${n} 项跑完`, env: "local", estimate: "30 分钟", trials: Array.from({ length: n }, (_, i) => ({ object: `功能 ${i + 1}`, check: "执行帮助命令" })) });
function definition(extra: object = {}, every: unknown = "manual") {
  return JSON.stringify({ id: "demo-study", name: "示例研究", repeat: { from: "plan", every }, stages: [
    { id: "plan", name: "定方向", by: { run: {} }, tools: ["propose_directions"] },
    { id: "try", name: "试验", by: { object: "trials" }, budget: { trials: 8, minutes: 240 }, ...extra },
    { id: "summary", name: "小结", by: { run: {} }, tools: ["read_ledger", "record_finding", "close_direction"] },
  ] });
}
async function setup(extra: object = {}, every: unknown = "manual", follow = false) {
  const app = fixture(), item = upsertItem(app, undefined, { spaceId: "personal", title: "示例商城研究", kind: "watch" }, "user");
  app.config.longTasks.auto.studies = follow;
  if (follow) configureFollow(app);
  saveFlow(app, definition(extra, every), "user"); await startFlow(app, item.id, "demo-study", owner);
  const s = (id: string) => getStage(app, item.id, id);
  const by = () => ({ actor: "assistant", userId: "owner", runId: s("plan").control.runId });
  return { app, item, s, by };
}
async function select(f: Awaited<ReturnType<typeof setup>>, n = 3) {
  await proposeDirections(f.app, { item: f.item.id, directions: [planned(n)] }, f.by());
  await answerAsk(f.app, f.s("plan").askId!, { choice: 0, text: "仅用测试样本", by: "owner" });
}
async function terminal(f: Awaited<ReturnType<typeof setup>>, status = "done", error: string | null = null) {
  const r = f.s("try").control.runId!;
  run(f.app.db, "update runs set status=?,finished_at=?,error=? where id=?", status, now(), error, r);
  await advance(f.app, f.item.id);
}
async function result(f: Awaited<ReturnType<typeof setup>>, value: "passed" | "failed" | "blocked" | "unclear" = "passed", unsure = false) {
  const s = f.s("try");
  await reportTrial(f.app, { trial: s.control.trialId!, result: value, summary: "按步骤执行，关键输出可复现", unsure }, { actor: "assistant", runId: s.control.runId!, userId: "owner" });
  await terminal(f);
}
async function summary(f: Awaited<ReturnType<typeof setup>>) {
  const r = f.s("summary").control.runId!;
  await reportStage(f.app, f.item.id, "summary", { state: "done", note: "本轮核验结束，没有新发现", evidence: [r] }, { actor: "assistant", userId: "owner", runId: r });
}
const ctx = (f: Awaited<ReturnType<typeof setup>>, id?: string): ToolContext => ({ app: f.app, runId: id ?? null, spaceId: "personal", spaces: ["personal"], writable: ["personal"], tools: null, actor: "agent", userId: "owner", role: "assistant" });

function configureFollow(app: App) {
  app.config.agents.profiles.push(agentProfileSchema.parse({ id: "demo-follow", command: process.execPath, transport: "acp" }));
  app.config.longTasks.supervisor = { profile: "demo-follow" };
}

it.each([true, false])("结果确认关卡按研究当前是否有跟进选择答复人（跟进 %s）", async follow => {
  const app = fixture();
  configureFollow(app);
  app.config.longTasks.auto.studies = follow;
  const item = upsertItem(app, undefined, { spaceId: "personal", title: "核对清单", kind: "watch" }, "user");
  const flow = JSON.parse(definition());
  flow.stages.unshift({ id: "map", name: "整理清单", by: { run: {} }, done: "confirm", confirm: "supervisor" });
  saveFlow(app, JSON.stringify(flow), "user");
  await startFlow(app, item.id, flow.id, owner);
  const stage = () => getStage(app, item.id, "map");
  const runId = stage().control.runId!;
  await reportStage(app, item.id, "map", { state: "done", note: "清单已整理", evidence: [runId] }, { actor: "assistant", userId: "owner", runId });
  const ask = getAsk(app, stage().askId!);
  expect(stage().waitingOn).toBe(follow ? "跟进助手" : "owner");
  if (follow) {
    expect(ask.shownAt).toBeNull();
    await answerWorkerQuestion(app, autoFollowFor(app, "study", item.id)!.id, ask.id, "确认");
  } else await answerAsk(app, ask.id, { by: "owner", choice: 0 });
  expect(stage().state).toBe("done");
  expect(getAsk(app, ask.id).answeredBy).toBe(follow ? "supervisor" : "owner");
});

it("方向、预算内升档和本轮小结先交给同一个跟进，研究本人仍可选择", async () => {
  const f = await setup({ ai: "cheap", escalate: { to: "strong", max: 1 } }, "manual", true);
  const { app, item, s } = f, task = autoFollowFor(app, "study", item.id)!;
  expect(task.goal).toBe(item.title);
  const askId = (stage: string) => s(stage).askId!;
  await proposeDirections(app, { item: item.id, directions: [planned(1)] }, f.by());
  expect(listAsks(app, { status: "pending" })).toEqual([]);
  expect(s("plan").waitingOn).toBe("跟进助手");
  expect(supervisorFacts(app, task)).toMatchObject({ active: 1, pendingQuestions: 1 });
  await expect(answerWorkerQuestion(app, "other", askId("plan"), planned(1).goal)).rejects.toThrow();
  await answerWorkerQuestion(app, task.id, askId("plan"), planned(1).goal);
  expect(s("plan").note).toContain("跟进助手确认方向");
  const t = s("try").control.trialId!;
  await result(f, "unclear", true);
  await advance(app, item.id);
  expect(trial(app, t).attempts).toBe(1);
  expect(s("try").waitingOn).toBe("跟进助手");
  await answerWorkerQuestion(app, task.id, askId("try"), "升档重跑");
  expect(trial(app, t)).toMatchObject({ attempts: 2, escalated: 1 });
  await result(f);
  await summary(f);
  const next = askId("summary");
  expect(supervisorFacts(app, task)).toMatchObject({ active: 0, pendingQuestions: 1 });
  expect(getAsk(app, next).question).toContain("本轮核验结束");
  expect(listAsks(app, { status: "pending" })).toEqual([]);
  await answerWorkerQuestion(app, task.id, next, "开始下一轮");
  expect(itemFlow(app, item.id)!.round).toBe(2);
  expect(autoFollowFor(app, "study", item.id)?.id).toBe(task.id);
});

it("研究正常完成后本人再来一轮，按新目标和预算把方向交给新的跟进", async () => {
  const f = await setup({}, "manual", true), { app, item, s } = f;
  const first = autoFollowFor(app, "study", item.id)!;
  await select(f, 1);
  await result(f);
  await summary(f);
  await answerWorkerQuestion(app, first.id, s("summary").askId!, "停在这一轮");
  await changeLongTask(app, first.id, { action: "brief", brief: { doneWhen: ["完成第一个试验"] } });
  await changeLongTask(app, first.id, { action: "budget", budget: { hours: 1 } });
  const wake = one<{ id: string }>(app.db, "select id from runs where lane=? and kind='supervise'", "supervisor:" + first.id)!;
  run(app.db, "update runs set status='running' where id=?", wake.id);
  await submitSupervisorReport(app, wake.id, { status: "done", stage: "小结", goalCheck: ["试验完成"], actions: [], decisions: [],
    progress: { done: ["完成第一轮"], doing: [], next: [] }, askOwner: [] });
  await backfillAutoFollow(app);
  expect(autoFollowFor(app, "study", item.id)).toBeNull();

  const goal = "这一轮只核对配置文件";
  await startRound(app, item.id, owner, new Date(), goal);
  const next = autoFollowFor(app, "study", item.id);
  expect(next).toMatchObject({ status: "active", goal, confirmedAt: null, budget: { hours: 8 }, notes: [] });
  expect(next!.id).not.toBe(first.id);
  expect(getLongTask(app, first.id)).toMatchObject({ status: "done", goal: item.title, budget: { hours: 1 }, notes: [{ runId: wake.id }] });
  expect(supervisorFacts(app, getLongTask(app, first.id)).active).toBe(0);
  await proposeDirections(app, { item: item.id, directions: [{ ...planned(1), goal, trials: [{ object: "配置文件", check: "核对默认值" }] }] }, f.by());
  expect(s("plan").waitingOn).toBe("跟进助手");
  const question = s("plan").askId!;
  await answerWorkerQuestion(app, next!.id, question, goal);
  expect(getAsk(app, question).answeredBy).toBe("supervisor");

  await changeLongTask(app, next!.id, { action: "detach" });
  await result(f);
  await summary(f);
  await startRound(app, item.id, owner);
  await proposeDirections(app, { item: item.id, directions: [planned(1)] }, f.by());
  expect(autoFollowFor(app, "study", item.id)).toBeNull();
  expect(s("plan").waitingOn).toBe("owner");
});

it("跟进派普通运行补跑的试验记进研究，小结已写完就重开归并；只认本长任务结束的运行，一次只记一次", async () => {
  const f = await setup({}, "manual", true), { app, item, s } = f;
  const task = autoFollowFor(app, "study", item.id)!;
  await proposeDirections(app, { item: item.id, directions: [planned(1)] }, f.by());
  await answerWorkerQuestion(app, task.id, s("plan").askId!, planned(1).goal);
  await result(f);
  await summary(f);
  expect(s("summary").state).toBe("done");
  const sup = createRun(app, { kind: "supervise", title: "跟进", input: { longTaskId: task.id }, userId: "owner" });
  const worker = createRun(app, { kind: "agent", title: "assistant：补跑真实项目", input: { longTaskId: task.id, spec: "assistant", task: "补跑" }, userId: "owner" });
  const input = { run: worker.id, object: "真实项目 demo-shop", check: "按说明安装并构建", result: "failed" as const, summary: "条件：demo-cli 1.2；命令 demo-cli build；期望成功，实际退出 1" };
  const tool = async (role: string, a: object) => { const r = await callTool({ ...ctx(f, sup.id), role }, "record_follow_trial", a); if (r.isError) throw new Error(r.text); return r.text; };
  await expect(tool("assistant", input)).rejects.toThrow("只有跟进角色");
  await expect(tool("supervisor", input)).rejects.toThrow("还没结束");
  run(app.db, "update runs set status='done',finished_at=? where id=?", now(), worker.id);
  const other = createRun(app, { kind: "agent", title: "别的", input: { longTaskId: "lt-other" }, userId: "owner" });
  run(app.db, "update runs set status='done' where id=?", other.id);
  await expect(tool("supervisor", { ...input, run: other.id })).rejects.toThrow("本长任务");

  expect(await tool("supervisor", input)).toContain("已重开");
  const filed = trials(app, item.id).find((t) => t.run_id === worker.id)!;
  expect(filed).toMatchObject({ state: "reported", result: "failed", round: 1, object: "真实项目 demo-shop", direction_id: directions(app, item.id)[0].id });
  expect(filed.summary).toContain(worker.id);
  expect(s("summary").state).toBe("doing");
  expect(stageLog(app, item.id).some((l) => l.stageId === "summary" && l.toState === "pending" && l.note.includes(filed.id))).toBe(true);
  await expect(tool("supervisor", input)).rejects.toThrow("已经记成试验");

  // A second one filed before the summary read the record waits for it; one filed after it read starts it again.
  const late = async () => {
    const w = createRun(app, { kind: "agent", title: "assistant：再补一个", input: { longTaskId: task.id }, userId: "owner" });
    run(app.db, "update runs set status='done' where id=?", w.id);
    return { w, text: await tool("supervisor", { ...input, run: w.id, object: `样本 ${w.id}` }) };
  };
  const summaryRun = s("summary").control.runId!;
  expect((await late()).text).toContain("写时会一起归并");
  expect(s("summary").control.runId).toBe(summaryRun);
  expect(readLedger(app, { item: item.id, round: 1 }, summaryRun)).toContain(filed.id);
  const after = await late();
  expect(after.text).toContain("已经读过记录，重新开始");
  expect(s("summary").state).toBe("doing");
  expect(s("summary").control.runId).not.toBe(summaryRun);
  expect(getRun(app, summaryRun).status).not.toBe("running");
});

it("跟进选了这一轮不跑以后补记的试验，归到研究最近的方向，跳过的小结照样重开", async () => {
  const f = await setup({}, "manual", true), { app, item, s } = f;
  const task = autoFollowFor(app, "study", item.id)!;
  await proposeDirections(app, { item: item.id, directions: [planned(1)] }, f.by());
  await answerWorkerQuestion(app, task.id, s("plan").askId!, planned(1).goal);
  await result(f);
  await summary(f);
  const first = directions(app, item.id)[0];
  await closeDirection(app, first.id, "done", "一项跑完");
  await answerWorkerQuestion(app, task.id, s("summary").askId!, "开始下一轮");
  await proposeDirections(app, { item: item.id, directions: [planned(1)] }, f.by());
  await answerWorkerQuestion(app, task.id, s("plan").askId!, "这一轮不跑");
  expect([s("try").state, s("summary").state]).toEqual(["skipped", "skipped"]);
  const sup = createRun(app, { kind: "supervise", title: "跟进", input: { longTaskId: task.id }, userId: "owner" });
  const worker = createRun(app, { kind: "agent", title: "assistant：补跑", input: { longTaskId: task.id }, userId: "owner" });
  run(app.db, "update runs set status='done' where id=?", worker.id);
  const text = await recordFollowTrial(app, sup.id, { run: worker.id, object: "第 1 轮被挡住的样本", check: "换干净目录重跑", result: "passed", summary: "重跑通过" });
  expect(text).toContain("已重开");
  expect(trials(app, item.id).find((t) => t.run_id === worker.id)).toMatchObject({ round: 2, direction_id: first.id });
  expect(s("summary").state).toBe("doing");
  expect(itemFlow(app, item.id)!.roundClosedAt).toBeNull();
});

it("跟进判定自己跟进的研究的发现：只改状态、要写依据；交给改受跟进的预算限制", async () => {
  const f = await setup({}, "manual", true), { app, item, s } = f;
  const task = autoFollowFor(app, "study", item.id)!;
  run(app.db, "update long_tasks set status='active' where id=?", task.id);
  await proposeDirections(app, { item: item.id, directions: [planned(1)] }, f.by());
  await answerWorkerQuestion(app, task.id, s("plan").askId!, planned(1).goal);
  await result(f, "failed");
  const id = recordFinding(app, { item: item.id, kind: "defect", title: "缺参时退出码是 0", repro: "一段话", trials: [trials(app, item.id)[0].id] });
  const sup = createRun(app, { kind: "supervise", title: "跟进", lane: `supervisor:${task.id}`, input: { longTaskId: task.id }, userId: "owner" });
  run(app.db, "update runs set status='running' where id=?", sup.id);
  const call = (name: string, a: object) => callTool({ ...ctx(f, sup.id), role: "supervisor" }, name, { item: item.id, ...a });
  expect((await call("revise_study_finding", { finding: id, title: "改个标题", state: "confirmed", reason: "复现过" })).text).toContain("只判定状态");
  expect((await call("revise_study_finding", { finding: id, state: "fixed", reason: "看着像改好了" })).isError).toBe(true);
  expect((await call("revise_study_finding", { finding: id, state: "confirmed" })).text).toContain("依据");
  expect((await call("revise_study_finding", { finding: id, state: "confirmed", reason: "按复现办法在空目录里重跑，退出码确实是 0" })).isError).toBe(false);
  expect(findings(app, item.id)[0]).toMatchObject({ state: "confirmed", state_reason: expect.stringContaining("跟进判定：按复现办法") });
  const other = upsertItem(app, undefined, { spaceId: "personal", title: "别的研究", kind: "watch" }, "user");
  expect((await callTool({ ...ctx(f, sup.id), role: "supervisor" }, "queue_study_fixes", { item: other.id, findings: [id] })).text).toContain("自己跟进的研究");
  run(app.db, "update long_tasks set budget=json_set(budget,'$.hours',0) where id=?", task.id);
  expect((await call("queue_study_fixes", { findings: [id] })).text).toContain("工作时长");
  expect(findings(app, item.id)[0].fix_queued_at).toBeNull();
});

it("本人说过不用跟进后可以再交给跟进，开关关着也行；等本人答的下一轮改问跟进，不留两张", async () => {
  const f = await setup({}, "manual", true), { app, item, s } = f;
  const first = autoFollowFor(app, "study", item.id)!;
  await proposeDirections(app, { item: item.id, directions: [planned(1)] }, f.by());
  await answerWorkerQuestion(app, first.id, s("plan").askId!, planned(1).goal);
  await result(f);
  await summary(f);
  const ownerCard = s("summary").askId!;
  await changeLongTask(app, first.id, { action: "detach" });
  expect(listAsks(app, { status: "pending" }).map(a => a.id)).toEqual([ownerCard]);
  app.config.longTasks.auto.studies = false;
  expect(() => followStudy(app, item.id, "someone-else")).toThrow("只有研究本人");

  const view = await followStudyNow(app, item.id, "owner");
  const next = autoFollowFor(app, "study", item.id)!;
  expect(next).toMatchObject({ status: "active", sourceGeneration: 2 });
  expect(next.id).not.toBe(first.id);
  expect(view.supervisor).toMatchObject({ id: next.id, status: "active" });
  expect(getAsk(app, ownerCard).status).toBe("cancelled");
  const routed = s("summary").askId!;
  expect(routed).not.toBe(ownerCard);
  expect(listAsks(app, { status: "pending" })).toEqual([]);
  expect(one(app.db, "select 1 from messages where conversation_id=? and text like '已按你的要求交给%'", next.threadId)).toBeTruthy();
  await followStudyNow(app, item.id, "owner");
  expect(autoFollowFor(app, "study", item.id)!.id).toBe(next.id);
  await answerWorkerQuestion(app, next.id, routed, "开始下一轮");
  expect(itemFlow(app, item.id)!.round).toBe(2);
});

it("任务书的必问事项按原选项发给本人，回答记在同一个方向上", async () => {
  const f = await setup({}, "manual", true), { app, item } = f;
  const task = autoFollowFor(app, "study", item.id)!, goal = "继续试验";
  // Long since the follow-up started, with nothing worked: still in budget. Out of work hours: the owner decides.
  run(app.db, "update long_tasks set created_at=? where id=?", new Date(Date.now() - (task.budget.hours + 1) * 3_600_000).toISOString(), task.id);
  expect(supervisorHours(app, getLongTask(app, task.id))).toBe(0);
  run(app.db, "update long_tasks set budget=json_set(budget,'$.hours',0) where id=?", task.id);
  await proposeDirections(app, { item: item.id, directions: [{ ...planned(1), goal }] }, f.by());
  const questionId = f.s("plan").askId!;
  await expect(answerWorkerQuestion(app, task.id, questionId, goal)).rejects.toThrow("工作时长");
  expect(getAsk(app, questionId).status).toBe("pending");
  const round = one<{ id: string }>(app.db, "select id from runs where lane=?", "supervisor:" + task.id)!;
  run(app.db, "update runs set status='running' where id=?", round.id);
  await submitSupervisorReport(app, round.id, { status: "needs-owner", stage: "方向", goalCheck: [], actions: [], decisions: [],
    brief: { scope: ["原范围"], constraints: [], doneWhen: ["完成验证"], outOfScope: [] },
    progress: { done: [], doing: [], next: [] }, askOwner: [{ questionId, question: "已用完总时长预算，是否继续？", options: [goal, "这一轮不跑"], prefer: "这一轮不跑", why: "总时长预算已用完" }] });
  const [card] = listAsks(app, { conversationId: task.threadId, status: "pending" });
  expect(card.handler).toBe("supervisor-questions");
  await answerAsk(app, card.id, { by: "owner", value: { q0: goal } });
  expect(getAsk(app, questionId).answeredBy).toBe("owner");
  expect(f.s("plan").note).toContain("本人确认方向");
});

it("只为进行中的研究补挂一次；退出时恢复待选方向，以后重启仍沿用本人选择", async () => {
  const f = await setup(), { app, item } = f;
  configureFollow(app);
  await proposeDirections(app, { item: item.id, directions: [planned(1)] }, f.by());
  await backfillAutoFollow(app);
  expect(autoFollowFor(app, "study", item.id)).toBeNull();
  const original = f.s("plan").askId!;
  const ended = upsertItem(app, undefined, { spaceId: item.spaceId, title: "已结束的研究", kind: "watch" }, "user");
  await startFlow(app, ended.id, "demo-study", owner);
  await stopFlow(app, ended.id);
  const ordinary = upsertItem(app, undefined, { spaceId: item.spaceId, title: "普通事项", kind: "todo" }, "user");
  saveFlow(app, JSON.stringify({ id: "ordinary", name: "普通流程", stages: [{ id: "do", name: "处理", by: "owner" }] }), "user");
  await startFlow(app, ordinary.id, "ordinary", owner);
  const code = createRun(app, { kind: "code", spaceId: item.spaceId, title: "核对文档", input: { task: "核对文档", maxRounds: 4 } });
  app.config.longTasks.auto.studies = true;
  await backfillAutoFollow(app);
  const codeTask = autoFollowFor(app, "code", code.id);
  expect(codeTask?.goal).toBe("核对文档");
  expect(autoFollowFor(app, "study", ended.id)).toBeNull();
  expect(autoFollowFor(app, "study", ordinary.id)).toBeNull();
  const task = autoFollowFor(app, "study", item.id)!, routed = f.s("plan").askId!;
  expect(getAsk(app, original).status).toBe("cancelled");
  await backfillAutoFollow(app);
  expect(autoFollowFor(app, "code", code.id)?.id).toBe(codeTask!.id);
  expect(f.s("plan").askId).toBe(routed);
  expect(getAsk(app, routed).shownAt).toBeNull();
  await changeLongTask(app, task.id, { action: "detach" });
  expect(f.s("plan").waitingOn).toBe("owner");
  expect(getAsk(app, routed).shownAt).toBeTruthy();
  expect(listAsks(app, { status: "pending" }).map(a => a.id)).toContain(routed);
  await expect(answerWorkerQuestion(app, task.id, routed, planned(1).goal)).rejects.toThrow();
  await answerAsk(app, routed, { by: "owner", choice: 0 });
  await backfillAutoFollow(app);
  expect(autoFollowFor(app, "study", item.id)).toBeNull();
  expect(f.s("try").control.trialId).toBeTruthy();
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
  }));
  confirmProbe(app, profile.id, probe.id);
  const turn = (id: string, names: readonly string[], calls: (request: (name: string, args: unknown) => ReturnType<typeof cloudRequest>) => Promise<void>) => {
    run(app.db, "update runs set status='running' where id=?", id);
    return cloudTurn(app, profile, { ...ctx(f, id), tools: new Set(names) }, { cwd: app.home, runId: id, prompt: "提交结果" }, () => {}, async req => {
      const secret = req.prompt.match(/oct_[\w-]+/)![0];
      await calls((name, args) => cloudRequest(app, secret, "header", name, args));
      return { text: "已交", agent: "fake", stopReason: "end_turn" };
    });
  };

  const attempt = f.s("try").control.runId!, trialId = f.s("try").control.trialId!;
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
  expect(JSON.parse(trial(app, trialId).evidence)).toEqual([trialFile.id]);
  await terminal(f);

  const wrap = f.s("summary").control.runId!;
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
  expect(findings(app, f.item.id)[0].repro).toContain(findingFile.url);
  expect(readFileSync(artifactPath(app, stageFile), "utf8")).toBe("1 条试验复现，1 条发现");
  expect(f.s("summary")).toMatchObject({ state: "done", evidence: [`run:${wrap}`], control: { links: [{ label: stageFile.caption, url: app.config.webUrl + stageFile.url }] } });
});

it("本机工具错误明确指出事项参数、试验 id、飞书 token 和无流程时的正确做法", async () => {
  const app = fixture();
  const item = upsertItem(app, undefined, { spaceId: "personal", title: "普通待办", kind: "todo" }, "user");
  const local: ToolContext = { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent" };
  const trialId = "st0mwxabcde123456abcd";
  expect(await callTool(local, "read_item", { item: item.id })).toMatchObject({ isError: true, text: expect.stringContaining("item_id") });
  expect(await callTool(local, "read_item", { item_id: item.id })).toMatchObject({ isError: false });
  expect(await callTool(local, "read_run", { run_id: trialId })).toMatchObject({ isError: true, text: expect.stringMatching(/试验 id.*read_ledger/) });
  expect(await callTool(local, "read_page", { page: "DemoToken1234567890Abc" })).toMatchObject({ isError: true, text: expect.stringMatching(/飞书知识库节点 token.*lark_doc_fetch/) });
  expect(await callTool(local, "stage_report", { item: item.id, stage: "review", state: "done", note: "已经核对。" })).toMatchObject({ isError: true, text: expect.stringMatching(/没有进行中的流程.*upsert_item.*id 和 note/) });
  expect(await callTool(local, "record_finding", { item: item.id, kind: "gap", title: "示例", repro: "执行一条命令", trials: [trialId] })).toMatchObject({ isError: true, text: expect.stringMatching(/没有进行中的研究流程.*upsert_item/) });
});

describe("研究定义与内置材料", () => {
  it("阶段只授 study 工具，trials 支持档位、时间、预算和人话", () => {
    const raw = definition({ ai: "cheap", at: "10:00", window: "23:00-06:00", escalate: { to: "strong", max: 2 }, tools: ["trial_report"] });
    const d = parseFlow(raw).stages[1];
    expect(d.by).toEqual({ object: "trials" });
    expect(describeStage(d)).toMatchObject({ carrier: "按确认的方向逐个去试", budget: "最多 8 个试验、最多跑 240 分钟" });
    expect(() => parseFlow(definition({ tools: ["write_page"] }))).toThrow("study");
    expect(() => parseFlow(definition({ tools: ["delegate_code"] }))).toThrow("study");
    expect(parseFlow(definition({ by: { object: "trials", agent: "assistant", skill: "study-trial" } })).stages[1].by).toMatchObject({ skill: "study-trial" });
  });
  it("内置流程能解析，四个技能补缺播种，用户改动保留", () => {
    const app = fixture(), root = resolve(".");
    expect(seedBuiltinFlows(app, root)).toContain("study");
    const f = parseFlow(readFileSync(join(root, "flows/library/study.yaml"), "utf8"));
    expect(f.repeat).toEqual({ from: "plan", every: "manual" }); expect(f.stages.map((s) => s.id)).toEqual(["map", "plan", "try", "summary", "fix"]);
    const added = seedBuiltinSkills(app, root);
    for (const n of ["study-map", "study-plan", "study-trial", "study-summary"]) { expect(added).toContain(n); expect(readSkill(app, n).body).toContain("# "); }
    const path = join(app.libraryDir, "_skills/study-map/SKILL.md"); writeFileSync(path, "---\nname: study-map\ndescription: 自定\n---\n自定内容\n");
    expect(seedBuiltinSkills(app, root)).toEqual([]); expect(readSkill(app, "study-map").body).toContain("自定内容");
  });
  it("梳理任务指定 write_file 工作文件，定方向只带覆盖次数日期和提交标题", async () => {
    const app = fixture(); seedBuiltinFlows(app, resolve("."));
    const item = upsertItem(app, undefined, { spaceId: "personal", title: "demo-cli 研究", kind: "watch" }, "user");
    await startFlow(app, item.id, "study", owner);
    const task = String(getRun(app, getStage(app, item.id, "map").by!).input.task);
    expect(task).toContain("write_file"); expect(task).toContain(capabilitiesPath(item.id)); expect(task).toContain("不要写 Wiki");
    const file = writeWorkFile(app, { spaceId: "personal", path: capabilitiesPath(item.id), text: "# 功能\n## 安装工具\n示例\n## 执行任务\n示例\n## 没弄清的\n无" });
    const [d] = saveProposals(app, { item: item.id, directions: [planned(1)] }, 1); confirmDirection(app, d.id, "");
    run(app.db, "update study_trials set object='安装工具：示例',state='reported',result='passed',summary='绝不能带进任务的旧结论' where direction_id=?", d.id);
    const c = coverage(app, item); expect(c.ref).toBe(`src:${file.id}`); expect(c.features[0]).toMatchObject({ title: "安装工具", trials: 1 }); expect(c.features[1].trials).toBe(0);
    const m = await planningMaterials(app, item); expect(m).toContain("粗略"); expect(m).toContain("试过 1 次"); expect(m).not.toContain("旧结论"); expect(m).not.toContain("passed");
    const repo = join(app.home, "demo-cli"); mkdirSync(repo); git(repo, ["init", "-q"]); git(repo, ["config", "user.name", "test"]); git(repo, ["config", "user.email", "test@example.com"]); git(repo, ["commit", "--allow-empty", "-qm", "增加任务入口"]);
    createSpace(app, { id: "demo-cli", name: "示例命令行", rootPath: repo, parentId: "personal" });
    expect(await planningMaterials(app, item)).toContain("增加任务入口");
  });
});

describe("提案对账与本人选择", () => {
  it("重复去掉并记以前的结果，同对象不同检查带 prior，不因通过删方向", async () => {
    const f = await setup();
    const [old] = saveProposals(f.app, { item: f.item.id, directions: [planned(1)] }, 1); confirmDirection(f.app, old.id, "");
    run(f.app.db, "update study_trials set state='reported',result='passed',summary=? where direction_id=?", "没有问题\n第二行不能进简短对账", old.id);
    await closeDirection(f.app, old.id, "done", "试完了");
    const proposal = planned(1); proposal.trials = [{ object: "  功能 1  ", check: "执行帮助命令 " }, { object: "功能 1", check: "检查异常参数" }];
    await proposeDirections(f.app, { item: f.item.id, directions: [proposal] }, f.by());
    const d = directions(f.app, f.item.id).find((d) => d.state === "proposed")!;
    expect(JSON.parse(d.removed)).toMatchObject([{ prior: "以前试过：passed、没有问题" }]);
    expect(JSON.parse(d.plan)).toMatchObject([{ check: "检查异常参数", prior: expect.stringContaining("passed") }]);
    expect(getAsk(f.app, f.s("plan").askId!).question).toContain("1 个以前做过并被去掉");
    expect(trials(f.app, f.item.id)).toHaveLength(1);
    await answerAsk(f.app, f.s("plan").askId!, { choice: 0, text: "只跑无网络用例", by: "owner" });
    expect(direction(f.app, d.id).note).toBe("只跑无网络用例");
    const t = trials(f.app, f.item.id).find((t) => t.direction_id === d.id)!;
    expect(t.prior).toContain("没有问题"); expect(getRun(f.app, t.run_id!).input.task).toContain("只跑无网络用例");
  });
  it("英文大小写、首尾与连续空白被规范化，但没有结果的旧试验不去掉", async () => {
    const f = await setup(); const p = planned(1); p.trials = [{ object: "Demo   CLI", check: " RUN Help " }];
    const [d] = saveProposals(f.app, { item: f.item.id, directions: [p] }, 1); confirmDirection(f.app, d.id, "");
    const next = planned(1); next.trials = [{ object: "demo cli", check: "run help" }];
    expect(JSON.parse(saveProposals(f.app, { item: f.item.id, directions: [next] }, 2)[0].plan)).toHaveLength(1);
    run(f.app.db, "update study_trials set result='passed',state='reported' where direction_id=?", d.id);
    expect(JSON.parse(saveProposals(f.app, { item: f.item.id, directions: [next] }, 2)[0].removed)).toHaveLength(1);
  });
  it("空提案也问本人，非本人回答在写答案前被拒；知道后跳过余下阶段", async () => {
    const f = await setup(); await proposeDirections(f.app, { item: f.item.id, directions: [], note: "暂时没有值得试的方向" }, f.by());
    const ask = getAsk(f.app, f.s("plan").askId!); expect(ask.question).toContain("这一轮没有提出方向"); expect(ask.options.map((x) => x.label)).toEqual(["知道了"]);
    await expect(answerAsk(f.app, ask.id, { choice: 0, by: "another" })).rejects.toThrow("本人"); expect(getAsk(f.app, ask.id).status).toBe("pending");
    await answerAsk(f.app, ask.id, { choice: 0, by: "owner" }); expect(f.s("try").state).toBe("skipped"); expect(f.s("summary").state).toBe("skipped"); expect(itemFlow(f.app, f.item.id)!.roundClosedAt).toBeTruthy();
  });
  it("选这一轮不跑不建立试验队列；自由文本不会代替选择", async () => {
    const f = await setup(); await proposeDirections(f.app, { item: f.item.id, directions: [planned()] }, f.by());
    await answerAsk(f.app, f.s("plan").askId!, { text: "再想一想", by: "owner" }); expect(f.s("plan").state).toBe("doing"); expect(trials(f.app, f.item.id)).toEqual([]);
    await answerAsk(f.app, f.s("plan").askId!, { choice: 1, by: "owner" }); expect(trials(f.app, f.item.id)).toEqual([]); expect(f.s("try").note).toContain("这一轮不跑");
  });
  it("不能靠 stage_report 绕过方向选择，不能从别的运行交提案", async () => {
    const f = await setup(); await expect(proposeDirections(f.app, { item: f.item.id, directions: [] }, { actor: "assistant", userId: "owner" })).rejects.toThrow("运行");
    await expect(reportStage(f.app, f.item.id, "plan", { state: "done", note: "直接开始", evidence: [f.by().runId!] }, f.by())).rejects.toThrow("不能用 stage_report");
  });
});

describe("试验运行与预算", () => {
  it("一次只跑一个；自己的运行交结果，不带其他试验结果", async () => {
    const f = await setup(); await select(f);
    expect(trials(f.app, f.item.id).map((t) => t.state)).toEqual(["running", "queued", "queued"]);
    const first = f.s("try").control.runId!;
    await Promise.all([advance(f.app, f.item.id), advance(f.app, f.item.id)]);
    expect(all(f.app.db, "select id from runs where kind='study-trial'")).toHaveLength(1);
    const denied = await callTool(ctx(f, f.by().runId), "trial_report", { trial: f.s("try").control.trialId, result: "passed", summary: "伪造" }); expect(denied.isError).toBe(true);
    await result(f); expect(trials(f.app, f.item.id).map((t) => t.state)).toEqual(["reported", "running", "queued"]);
    expect(getRun(f.app, f.s("try").control.runId!).input.task).not.toContain("关键输出可复现"); expect(f.s("try").control.runId).not.toBe(first);
    await result(f, "failed"); await result(f, "blocked"); expect(f.s("try").state).toBe("done"); expect(f.s("try").note).toContain("通过 1 个"); expect(directions(f.app, f.item.id)[0].state).toBe("active");
  });
  it("没有方向时直接完成，无模型运行", async () => {
    const app = fixture(), item = upsertItem(app, undefined, { title: "无方向", spaceId: "personal" }, "user");
    saveFlow(app, JSON.stringify({ id: "empty", name: "无试验", stages: [{ id: "try", name: "试验", by: { object: "trials" } }] }), "user"); await startFlow(app, item.id, "empty", owner);
    expect(getStage(app, item.id, "try").state).toBe("done"); expect(stageLog(app, item.id).some((l) => l.note === "没有要做的试验")).toBe(true); expect(all(app.db, "select id from runs")).toEqual([]);
  });
  it("没交结果记 unclear，正常完成不升档也不卡住", async () => {
    const f = await setup(); await select(f, 1); await terminal(f);
    expect(trials(f.app, f.item.id)[0]).toMatchObject({ state: "reported", result: "unclear", summary: "运行结束了，没有交结果" }); expect(f.s("try").state).toBe("done");
  });
  it("没交结果升档同一试验一次，每轮升档上限有效", async () => {
    const f = await setup({ ai: "cheap", escalate: { to: "strong", max: 1 } }); await select(f, 2);
    const id = f.s("try").control.trialId; await terminal(f);
    expect(f.s("try").control).toMatchObject({ trialId: id, trialEscalated: true, escalations: 1 }); expect(trial(f.app, id!).attempts).toBe(2);
    expect(getRun(f.app, f.s("try").by!).input.task).toContain("上一次的摘要或错误");
    await terminal(f); expect(trial(f.app, id!).result).toBe("unclear"); await terminal(f);
    expect(all(f.app.db, "select id from runs where kind='study-trial'")).toHaveLength(3); expect(f.s("try").state).toBe("done");
  });
  it("unclear + unsure 重做一次，已提交结果不被宿主误判未交", async () => {
    const f = await setup({ ai: "cheap", escalate: { to: "strong", max: 5 } }); await select(f, 1);
    const id = f.s("try").control.trialId!; await result(f, "unclear", true); expect(trial(f.app, id).attempts).toBe(2);
    await result(f, "unclear", true); expect(trial(f.app, id).attempts).toBe(2); expect(f.s("try").state).toBe("done"); expect(f.s("try").control.escalations).toBe(1);
  });
  it("后端失败只重试一次，再失败记 blocked", async () => {
    const f = await setup({ ai: "cheap", escalate: { to: "strong", max: 5 } }); await select(f, 1);
    const id = f.s("try").control.trialId!; await terminal(f, "failed", "后端断开"); expect(trial(f.app, id).attempts).toBe(2);
    await terminal(f, "failed", "后端仍不可用"); expect(trial(f.app, id)).toMatchObject({ result: "blocked", summary: "后端仍不可用", attempts: 2 }); expect(f.s("try").state).toBe("done");
  });
  it("试验数到上限完成本轮，下一轮跳过定方向并继续队列", async () => {
    const f = await setup({ budget: { trials: 1 } }); await select(f, 3); await result(f);
    expect(f.s("try")).toMatchObject({ state: "done", note: expect.stringContaining("到了这一轮的预算，还剩 2 个留到下一轮") }); await summary(f);
    const before = all(f.app.db, "select id from runs where kind='flow-stage'").length;
    await startRound(f.app, f.item.id, owner); expect(f.s("plan")).toMatchObject({ state: "skipped", note: "继续「逐项核验命令」：还剩 2 个试验" }); expect(trials(f.app, f.item.id).filter((t) => t.state === "running")).toHaveLength(1);
    expect(all(f.app.db, "select id from runs where kind='flow-stage'")).toHaveLength(before);
    const [carried] = directions(f.app, f.item.id);
    const [section] = readLedger(f.app, { item: f.item.id }, null).split("\n\n## 试验", 1);
    expect(section).toContain(`${carried.id} 第 1 轮（active）${carried.goal}`);
    expect(section).toContain("未完成 2");
  });
  it("分钟累计用满完成，不把剩下的标成 skipped", async () => {
    const f = await setup({ budget: { minutes: 1 } }); await select(f, 3);
    const id = f.s("try").control.runId!;
    const controller = new AbortController(), untrack = trackAbort(id, controller);
    run(f.app.db, "update runs set status='running',started_at=? where id=?", new Date(Date.now() - 120000).toISOString(), id);
    await flowReminders(f.app); expect(f.s("try").state).toBe("done"); expect(f.s("try").control.usedMinutes).toBeGreaterThanOrEqual(1); expect(trials(f.app, f.item.id).filter((t) => t.state === "queued")).toHaveLength(2); expect(controller.signal.aborted).toBe(true); untrack();
  });
  it("分钟按多次运行累计，排队不计；重试也受分钟预算约束", async () => {
    const f = await setup({ budget: { minutes: 1 }, ai: "cheap", escalate: { to: "strong", max: 2 } }); await select(f, 2);
    const r = f.s("try").control.runId!; run(f.app.db, "update runs set started_at=?,finished_at=?,status='done' where id=?", new Date(Date.now() - 61000).toISOString(), now(), r);
    await advance(f.app, f.item.id); expect(f.s("try").state).toBe("done"); expect(trials(f.app, f.item.id).filter((t) => t.state === "queued")).toHaveLength(1); expect(trials(f.app, f.item.id)[0].result).toBe("unclear");
  });
  it("窗口外不开下一个，正在运行的让它做完", async () => {
    const f = await setup(); await select(f, 2);
    const raw = itemFlow(f.app, f.item.id)!; raw.definition.stages[1].window = "01:00-02:00"; run(f.app.db, "update item_flows set definition=? where item_id=?", JSON.stringify(raw.definition), f.item.id);
    const at = new Date("2026-12-01T03:00:00Z"); f.app.config.timezone = "UTC";
    await flowReminders(f.app, at); expect(getRun(f.app, f.s("try").by!).status).toBe("queued");
    const id = f.s("try").by!; run(f.app.db, "update runs set status='done',finished_at=? where id=?", now(), id);
    await flowReminders(f.app, at); expect(trials(f.app, f.item.id).filter((t) => t.state === "queued")).toHaveLength(1); expect(f.s("try").waitingOn).toBe("time");
    await flowReminders(f.app, new Date("2026-12-02T01:30:00Z")); expect(trials(f.app, f.item.id).filter((t) => t.state === "running")).toHaveLength(1);
  });
  it("停止流程取消当前试验，队列保留且旧运行不能再交", async () => {
    const f = await setup(); await select(f, 2); const id = f.s("try").by!, t = f.s("try").control.trialId!;
    await stopFlow(f.app, f.item.id); expect(getRun(f.app, id).status).toBe("cancelled"); expect(trials(f.app, f.item.id).map((t) => t.state)).toEqual(["queued", "queued"]);
    await expect(reportTrial(f.app, { trial: t, result: "passed", summary: "迟到的结果" }, { actor: "assistant", runId: id, userId: "owner" })).rejects.toThrow();
  });
  it("运行结束事件接着排下一个，不另起轮询器", async () => {
    const f = await setup(); await select(f, 2); const id = f.s("try").by!;
    run(f.app.db, "update runs set status='done',finished_at=? where id=?", now(), id);
    f.app.emit({ type: "run", runId: id, status: "done" });
    await vi.waitFor(() => expect(f.s("try").by).not.toBe(id));
    expect(trials(f.app, f.item.id).map((t) => t.state)).toEqual(["reported", "running"]);
  });
  it("重开试验阶段或本人手动跳过时，取消旧运行并把未做的保留在队列", async () => {
    const f = await setup(); await select(f, 2); const old = f.s("try").by!;
    await reopenStage(f.app, f.item.id, "try", "换一个测试环境", [], owner);
    expect(getRun(f.app, old).status).toBe("cancelled"); expect(trials(f.app, f.item.id).map((t) => t.state)).toEqual(["running", "queued"]); expect(f.s("try").by).not.toBe(old);
    const current = f.s("try").by!; await ownerAction(f.app, f.item.id, "try", "skip", "本轮先停下");
    expect(getRun(f.app, current).status).toBe("cancelled"); expect(trials(f.app, f.item.id).every((t) => t.state === "queued")).toBe(true);
  });
  it("零个试验预算直接完成并保留队列", async () => {
    const f = await setup({ budget: { trials: 0 } }); await select(f, 2);
    expect(f.s("try").state).toBe("done"); expect(f.s("try").note).toBe("做了 0 个；到了这一轮的预算，还剩 2 个留到下一轮"); expect(trials(f.app, f.item.id).every((t) => t.state === "queued")).toBe(true);
  });
  it("额度等待不换后端，恢复后继续同一试验", async () => {
    const f = await setup({ ai: { profile: "study-ai", model: "sample" } });
    const profile = agentProfileSchema.parse({ id: "study-ai", transport: "acp", command: "node", model: "sample" });
    f.app.config.agents.profiles.push(profile);
    await select(f, 1); const id = f.s("try").by!;
    const { markOutOfQuota } = await import("../../../src/agents/capacity.ts");
    markOutOfQuota(f.app, profile, "usage limit; try again tomorrow");
    await terminal(f, "failed", "额度用完"); expect(f.s("try").waitingOn).toBe("time"); expect(trials(f.app, f.item.id)[0].state).toBe("queued");
    expect(all(f.app.db, "select id from runs where kind='study-trial'")).toHaveLength(1); expect(getRun(f.app, id).input.execution).toMatchObject({ profile: "study-ai" });
    await flowReminders(f.app, new Date(Date.parse(f.s("try").control.waitUntil!) + 1));
    expect(f.s("try").by).not.toBe(id); expect(getRun(f.app, f.s("try").by!).input.execution).toMatchObject({ profile: "study-ai", model: "sample" });
  });
  it("worker 真正执行前重查窗口；带阶段 AI、技能、试验交结果工具和产物目录", async () => {
    const f = await setup({ by: { object: "trials", agent: "assistant", skill: "study-trial" }, ai: "cheap" });
    seedBuiltinSkills(f.app, resolve("."));
    f.app.config.agents.profiles.push(agentProfileSchema.parse({ id: "trial-ai", command: "node", transport: "acp", model: "small" }));
    f.app.config.agents.tiers.cheap = { profile: "trial-ai", model: "small", effort: "low" };
    await select(f, 1); const old = getRun(f.app, f.s("try").by!);
    const fake = vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
      expect(input.execution).toMatchObject({ profile: "trial-ai", model: "small", source: "flow" });
      expect(input.addTools).toEqual(["trial_report", "attach_artifact"]); expect(input.artifacts).toBe(true);
      for (const t of ["record_finding", "revise_study_finding", "close_direction"]) expect(input.denyTools).toContain(t);
      expect(input.task).toContain("# 做一个试验"); expect(input.task).toContain("仅用测试样本");
      const report = await callTool(ctx(f, input.runId!), "trial_report", { trial: f.s("try").control.trialId, result: "passed", summary: "假运行已按步骤检查" });
      expect(report.isError).toBe(false);
      return { text: "已交", profileId: "trial-ai", ai: { profile: "trial-ai" } } as Awaited<ReturnType<typeof runner.runRole>>;
    });
    await __testHandlers.get("study-trial")!({ app: f.app, run: old, signal: new AbortController().signal, event() {}, output() {} });
    expect(fake).toHaveBeenCalledOnce(); expect(trials(f.app, f.item.id)[0].result).toBe("passed"); await terminal(f); expect(f.s("try").state).toBe("done");
  });
  it("分钟用满的同时遇到额度错误仍完成本轮，不停在等待额度", async () => {
    const f = await setup({ ai: { profile: "study-ai", model: "sample" }, budget: { minutes: 1 } });
    const profile = agentProfileSchema.parse({ id: "study-ai", transport: "acp", command: "node", model: "sample" }); f.app.config.agents.profiles.push(profile);
    await select(f, 2); const id = f.s("try").by!;
    run(f.app.db, "update runs set started_at=? where id=?", new Date(Date.now() - 120000).toISOString(), id);
    (await import("../../../src/agents/capacity.ts")).markOutOfQuota(f.app, profile, "usage limit; try again tomorrow");
    await terminal(f, "failed", "usage limit reached");
    expect(f.s("try").state).toBe("done"); expect(trials(f.app, f.item.id).map((t) => t.state)).toEqual(["reported", "queued"]);
  });
  it("worker 排队后窗口关闭或额度变化时放回队列，不调用模型", async () => {
    const f = await setup(); await select(f, 1); const old = getRun(f.app, f.s("try").by!);
    const flow = itemFlow(f.app, f.item.id)!, hour = new Date().getUTCHours(); f.app.config.timezone = "UTC";
    const begin = (hour + 2) % 24, end = (hour + 3) % 24;
    flow.definition.stages[1].window = `${String(begin).padStart(2, "0")}:00-${String(end).padStart(2, "0")}:00`;
    run(f.app.db, "update item_flows set definition=? where item_id=?", JSON.stringify(flow.definition), f.item.id);
    const fake = vi.spyOn(runner, "runRole");
    await __testHandlers.get("study-trial")!({ app: f.app, run: old, signal: new AbortController().signal, event() {}, output() {} });
    expect(fake).not.toHaveBeenCalled(); expect(trials(f.app, f.item.id)[0]).toMatchObject({ state: "queued", attempts: 0 }); expect(f.s("try").control.runId).toBeUndefined();
  });
  it("定方向 worker 移除记录与历史运行工具；附加工具只从阶段副本读取", async () => {
    const f = await setup(), old = getRun(f.app, f.s("plan").by!);
    const flow = itemFlow(f.app, f.item.id)!; flow.definition.stages[0].tools!.push("read_ledger"); run(f.app.db, "update item_flows set definition=? where item_id=?", JSON.stringify(flow.definition), f.item.id);
    const fake = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
      expect(input.addTools).toContain("propose_directions"); expect(input.addTools).not.toContain("read_ledger");
      expect(input.denyTools).toContain("read_ledger"); expect(input.denyTools).toContain("read_item"); expect(input.task).toContain("覆盖情况");
      return { text: "没有方向", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
    });
    await __testHandlers.get("flow-stage")!({ app: f.app, run: old, signal: new AbortController().signal, event() {}, output() {} }); expect(fake).toHaveBeenCalledOnce();
  });
});

describe("记录、发现、证据和权限", () => {
  it("coach 不属于流程阶段，可读本次可读空间的记录，不能越过空间范围", async () => {
    const f = await setup(); await select(f, 1); await result(f, "unclear");
    const finding = recordFinding(f.app, { item: f.item.id, kind: "defect", title: "退款出口未检查", repro: "虚构样本中的复现步骤", trials: [trials(f.app, f.item.id)[0].id] });
    run(f.app.db, "update study_findings set state='rejected',state_reason='测试夹具缺少前置条件' where id=?", finding);
    const coach = createRun(f.app, { kind: "profile-review", title: "复盘研究技能", spaceId: "personal", input: { target: "assistant" } });
    const tools = runner.loadRole("coach", f.app).tools;
    expect(tools).toContain("read_ledger");
    const context: ToolContext = { ...ctx(f, coach.id), role: "coach", tools: new Set(tools) };
    const ledger = await callTool(context, "read_ledger", { item: f.item.id });
    expect(ledger.text).toContain("unclear"); expect(ledger.text).toContain("rejected"); expect(ledger.text).toContain("测试夹具缺少前置条件");
    expect(one<{ state: string }>(f.app.db, "select state from study_findings where id=?", finding)?.state).toBe("rejected");
    const other = createSpace(f.app, { name: "另一个研究空间" });
    const hidden = upsertItem(f.app, undefined, { spaceId: other.id, title: "不可读研究", kind: "watch" }, "user");
    const denied = await callTool(context, "read_ledger", { item: hidden.id });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain("不能访问");
    const member = createUser(f.app, { name: "示例成员" }); addMember(f.app, other.id, member.id);
    expect((await callTool({ ...context, userId: member.id, spaces: null }, "read_ledger", { item: f.item.id })).isError).toBe(true);
  });
  it("定方向即使误授 read_ledger 也拒绝；小结可读", async () => {
    const f = await setup(); const r = f.s("plan").by!;
    expect((await callTool(ctx(f, r), "read_ledger", { item: f.item.id })).isError).toBe(true);
    expect(() => readLedger(f.app, { item: f.item.id }, r)).toThrow("定方向");
    await select(f, 1); await result(f); expect((await callTool(ctx(f, f.s("summary").by!), "read_ledger", { item: f.item.id, round: 1 })).text).toContain("passed");
  });
  it("小结按轮次或方向读到试验归属和计数，并用读到的编号结束方向", async () => {
    const f = await setup({ budget: { trials: 2 } });
    const item = f.item.id;
    await select(f, 3);
    await result(f, "passed"); await result(f, "unclear");
    const [first] = directions(f.app, item);
    await closeDirection(f.app, first.id, "done", "第一轮验收结束\n第一轮结论的后续说明");
    await summary(f); await startRound(f.app, item, owner);

    const plan = planned(3);
    plan.goal = "核验无效参数";
    plan.acceptance = "覆盖三种无效参数";
    plan.trials = plan.trials.map((t) => ({ ...t, check: "执行带无效参数的命令" }));
    await proposeDirections(f.app, { item, directions: [plan] }, f.by());
    await answerAsk(f.app, f.s("plan").askId!, { choice: 0, by: "owner" });
    await result(f, "failed"); await result(f, "blocked");
    const [, second] = directions(f.app, item);
    const context = ctx(f, f.s("summary").by!);
    const read = async (filter: Omit<Parameters<typeof readLedger>[1], "item"> = {}) => (await callTool(context, "read_ledger", { item, ...filter })).text;
    const directionSection = (ledger: string) => ledger.split("\n\n## 试验")[0];

    const ledger = await read();
    expect(ledger).toContain("## 方向");
    const current = directionSection(ledger);
    expect(current).toContain(`${second.id} 第 2 轮（active）${plan.goal}`);
    expect(current).toContain(`验收：${plan.acceptance}`);
    expect(current).toContain("passed 0 / failed 1 / blocked 1 / unclear 0 / 未完成 1");
    expect(current).not.toContain(first.id);
    for (const t of trials(f.app, item)) {
      expect(ledger.split("\n").find((line) => line.startsWith(`${t.id} `))).toContain(`方向 ${t.direction_id}`);
    }

    const byDirection = await read({ direction: first.id });
    const historical = directionSection(byDirection);
    expect(historical).toContain(`${first.id} 第 1 轮（done）${first.goal}`);
    expect(historical).toContain("passed 1 / failed 0 / blocked 0 / unclear 1 / 未完成 0 / 跳过 1");
    expect(historical).toContain("结论：第一轮验收结束");
    expect(byDirection).not.toContain("第一轮结论的后续说明");
    expect(byDirection).not.toContain(second.id);
    const byRound = await read({ round: 2, result: "failed", limit: 1 });
    expect(directionSection(byRound)).toBe(current);
    expect(byRound).not.toContain(first.id);
    expect(await read({ direction: first.id, round: 2 })).not.toContain(first.id);

    const id = current.match(/^([^\s]+) 第 2 轮/m)?.[1];
    const conclusion = "已记下失败和阻塞，剩余样本不再执行";
    const closed = await callTool(context, "close_direction", { direction: id, state: "done", conclusion });
    expect(closed.isError).toBe(false);
    expect(direction(f.app, second.id)).toMatchObject({ state: "done", conclusion });
    expect(directionSection(await read())).toContain(`结论：${conclusion}`);
    const failed = await callTool(context, "close_direction", { direction: plan.goal, state: "done", conclusion });
    expect(failed.text).toContain("本轮没有可结束的方向");
  });
  it("小结传错方向编号时只提示本研究可结束的方向", async () => {
    const f = await setup(); await select(f, 1); await result(f);
    const [d] = directions(f.app, f.item.id);
    const other = upsertItem(f.app, undefined, { title: "另一个研究", spaceId: "personal" }, "user");
    const [unrelated] = saveProposals(f.app, { item: other.id, directions: [planned(1)] }, 1);
    confirmDirection(f.app, unrelated.id, "");
    const wrong = { direction: trials(f.app, f.item.id)[0].id, state: "done", conclusion: "验收完成" };
    const context = ctx(f, f.s("summary").by!);
    const failed = await callTool(context, "close_direction", wrong);
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain("没有这个方向");
    expect(failed.text).toContain(d.id);
    expect(failed.text).toContain(d.goal);
    expect(failed.text).not.toContain(unrelated.id);
    for (const restricted of [{ ...context, writable: [] }, ctx(f)]) {
      expect((await callTool(restricted, "close_direction", wrong)).text).not.toContain(d.id);
    }
  });
  it("产物入库，候选发现不自动成为正式发现，视图带试验依据", async () => {
    const f = await setup(); await select(f, 1); const r = f.s("try").by!, t = f.s("try").control.trialId!;
    const path = join(artifactInbox(f.app, r), "failure.log"); writeFileSync(path, "demo-cli --bad\nexpected: exit 1\nactual: exit 0");
    await reportTrial(f.app, { trial: t, result: "failed", summary: "异常参数返回成功", evidence: [path], findings: [{ kind: "defect", title: "异常参数返回成功", repro: "执行 demo-cli --bad，预期 1，实际 0" }] }, { actor: "assistant", runId: r, userId: "owner" });
    expect(findings(f.app, f.item.id)).toEqual([]); expect(JSON.parse(trial(f.app, t).evidence)[0]).toMatch(/^af/); await terminal(f);
    const id = recordFinding(f.app, { item: f.item.id, kind: "defect", title: "异常参数返回成功", repro: "执行 demo-cli --bad，预期 1，实际 0", trials: [t] });
    const v = studyView(f.app, f.item.id); expect(v.trials[0].artifacts).toHaveLength(1); expect(v.findings[0]).toMatchObject({ id, trials: [{ id: t, result: "failed", artifacts: [{ kind: "text" }] }] });
  });
  it("发现相近需明确区分，same_as 只合并依据；不能拿无结果或其他研究作依据", async () => {
    const f = await setup(); await select(f, 3); await result(f, "failed"); const t = trials(f.app, f.item.id);
    const input = { item: f.item.id, kind: "defect" as const, title: "帮助命令输出错误", repro: "运行 demo-cli help，预期显示帮助，实际为空", trials: [t[0].id] };
    const id = recordFinding(f.app, input); expect(() => recordFinding(f.app, { ...input, title: "帮助命令输出错误内容" })).toThrow(id);
    expect(() => recordFinding(f.app, { ...input, trials: [t[1].id] })).toThrow("有结果");
    await result(f, "failed"); expect(recordFinding(f.app, { ...input, trials: [t[1].id], same_as: id })).toBe(id); expect(JSON.parse(findings(f.app, f.item.id)[0].trials)).toEqual([t[0].id, t[1].id]);
    const second = recordFinding(f.app, { ...input, title: "帮助命令输出错误内容", distinct_from: [id] }); expect(second).not.toBe(id);
    const other = upsertItem(f.app, undefined, { title: "另一个研究", spaceId: "personal" }, "user"); expect(() => recordFinding(f.app, { ...input, item: other.id })).toThrow("本研究");
  });
  it("结束或放弃必须写结论，未做的跳过", async () => {
    const f = await setup({ budget: { trials: 1 } }); await select(f, 3); await result(f);
    const d = directions(f.app, f.item.id)[0]; await expect(closeDirection(f.app, d.id, "done", "")).rejects.toThrow("结论");
    await closeDirection(f.app, d.id, "dropped", "范围已足够，不再做剩下的"); expect(trials(f.app, f.item.id).map((t) => t.state)).toEqual(["reported", "skipped", "skipped"]); expect(direction(f.app, d.id).conclusion).toContain("范围");
  });
  it("本人关闭进行中的方向取消运行并跳过余下试验", async () => {
    const f = await setup(); await select(f, 2); const r = f.s("try").by!, d = directions(f.app, f.item.id)[0];
    const reply = await callTool(ctx(f, f.s("summary").by ?? undefined), "close_direction", { direction: d.id, state: "dropped", conclusion: "不再继续" });
    expect(reply.isError).toBe(false); expect(getRun(f.app, r).status).toBe("cancelled"); expect(trials(f.app, f.item.id).every((t) => t.state === "skipped")).toBe(true); expect(f.s("try").state).toBe("done");
  });
  it("写工具校验主人、空间和只读边界", async () => {
    const f = await setup(); await select(f, 1);
    const d = directions(f.app, f.item.id)[0].id;
    for (const patch of [{ userId: "another" }, { spaces: [] }, { writable: [] }]) {
      expect((await callTool({ ...ctx(f), ...patch }, "close_direction", { direction: d, state: "done", conclusion: "完成" })).isError).toBe(true);
    }
  });
  it("HTTP 按事项归属授权，发现否决仅改这一条", async () => {
    const f = await setup({ budget: { trials: 1 } }); await select(f, 2); await result(f, "failed");
    const t = trials(f.app, f.item.id)[0], d = direction(f.app, t.direction_id);
    const finding = recordFinding(f.app, { item: f.item.id, kind: "defect", title: "错误参数仍成功", repro: "demo-cli --bad 退出 0", trials: [t.id] });
    const server = await startServer(f.app, { port: 0, quiet: true }); servers.push(server); const url = `/api/items/${f.item.id}/study`;
    createUser(f.app, { id: "reader-study", name: "成员甲" }); const headers = { authorization: `Bearer ${createApiToken(f.app, "reader-study")}` };
    expect((await server.inject({ url, headers })).statusCode).toBe(404);
    expect(() => addMember(f.app, "personal", "reader-study", "editor")).toThrow(/个人空间/);
    expect((await server.inject({ url, headers })).statusCode).toBe(404);
    expect((await server.inject({ url })).statusCode).toBe(200);
    expect((await server.inject({ method: "POST", url: `${url}/findings/${finding}`, headers, payload: { state: "rejected" } })).statusCode).toBe(403);
    expect((await server.inject({ method: "POST", url: `${url}/findings/${finding}`, payload: { state: "rejected", reason: "这是预期行为" } })).json().findings[0]).toMatchObject({ state: "rejected", stateReason: "这是预期行为" });
    expect((await server.inject({ method: "POST", url: `${url}/directions/${d.id}/close`, payload: { state: "done", conclusion: "验收完成" } })).json().directions[0].state).toBe("done");
  });
});

describe("没有新发现的轮次", () => {
  it("新建发现打断计数，same_as 合并依据不会冒充这一轮的新发现", async () => {
    const f = await setup({ budget: { trials: 1 } }); await select(f, 3); await result(f, "failed");
    const first = trials(f.app, f.item.id)[0];
    const input = { item: f.item.id, kind: "defect" as const, title: "异常参数返回成功", repro: "执行 demo-cli --bad，期望 1 实际 0", trials: [first.id] };
    const id = recordFinding(f.app, input); await summary(f); expect(idleRounds(f.app, f.item.id)).toBe(0);
    await startRound(f.app, f.item.id, owner); await result(f, "failed");
    const second = trials(f.app, f.item.id)[1]; recordFinding(f.app, { ...input, trials: [second.id], same_as: id }); await summary(f); expect(idleRounds(f.app, f.item.id)).toBe(1);
    await startRound(f.app, f.item.id, owner); await result(f, "failed");
    recordFinding(f.app, { ...input, title: "配置文件编码损坏", repro: "读取示例配置，实际乱码", trials: [trials(f.app, f.item.id)[2].id] }); await summary(f); expect(idleRounds(f.app, f.item.id)).toBe(0);
  });
  it("manual 只显示计数不通知，正式新发现打断连续计数", async () => {
    const f = await setup();
    for (let n = 0; n < 3; n++) {
      if (n) await startRound(f.app, f.item.id, owner);
      await proposeDirections(f.app, { item: f.item.id, directions: [] }, f.by()); await answerAsk(f.app, f.s("plan").askId!, { choice: 0, by: "owner" });
      expect(flowView(f.app, f.item.id).flow!.idleRounds).toBe(n + 1);
    }
    expect(all(f.app.db, "select id from notifications where title like '连着 %'")).toEqual([]);
    expect(idleRounds(f.app, f.item.id)).toBe(3);
  });
  it("非 manual 三轮无发现停止自动开轮，只通知一次", async () => {
    const f = await setup({}, "done");
    for (let n = 0; n < 3; n++) { await proposeDirections(f.app, { item: f.item.id, directions: [], note: "没有合适方向" }, f.by()); await answerAsk(f.app, f.s("plan").askId!, { choice: 0, by: "owner" }); }
    expect(itemFlow(f.app, f.item.id)).toMatchObject({ round: 3, nextRoundAt: null }); expect(flowView(f.app, f.item.id).flow!.idleRounds).toBe(3);
    await flowReminders(f.app); await flowReminders(f.app); expect(all(f.app.db, "select json_extract(context,'$.urgency') urgency from notifications where title='连着 3 轮没有新发现'")).toEqual([{ urgency: "later" }]);
  });
});

describe("研究记录随事项拉取", () => {
  it.skipIf(sqliteOnly("设备间拉取按 SQLite 文件打包、合并"))("三表合并并更新，check 与 JSON 里的材料引用映射到本机", async () => {
    const local = fixture(), remote = fixture();
    const a = appendToSource(local, { spaceId: "personal", kind: "chat", uri: "chat:study", title: "示例讨论", lines: ["共同消息", "本机消息"] });
    const b = appendToSource(remote, { spaceId: "personal", kind: "chat", uri: "chat:study", title: "示例讨论", lines: ["共同消息", "远端消息"] });
    const item = upsertItem(remote, undefined, { title: "研究记录拉取", spaceId: "personal" }, "user");
    const p = planned(1); p.trials[0].check = `读 src:${b.id}#L2`;
    const [d] = saveProposals(remote, { item: item.id, directions: [p] }, 1); confirmDirection(remote, d.id, "只读材料");
    putScope(remote, item.id, { repos: [], allowCode: true, thirdParty: true }, "owner");
    run(remote.db, "update study_directions set workspace_run_id='remote-holder',third_party=1,allow_code=1 where id=?", d.id);
    const t = trials(remote, item.id)[0]; run(remote.db, "update study_trials set result='failed',state='reported',evidence=? where id=?", JSON.stringify([`src:${b.id}#L2`]), t.id);
    const finding = recordFinding(remote, { item: item.id, kind: "defect", title: "内容遗漏", repro: `核对 src:${b.id}#L2`, trials: [t.id] });
    run(remote.db, "update study_scopes set push_remote='origin',push_prefix='study/' where item_id=?", item.id);
    run(remote.db, `insert into study_trials(id,item_id,direction_id,round,seq,object,"check",env,state,result,fix_of,work_id,created_at,updated_at)
      values('st-rerun',?,?,1,2,'复现对象','复现检查','local','reported','passed',?,'run-fix',?,?)`, item.id, d.id, finding, now(), now());
    run(remote.db, `insert into study_pushes(id,item_id,trial_id,repo,remote,branch,"commit",note,run_id,round,flow_started_at,at)
      values('sp-test',?,'st-rerun','repo-example','origin','study/demo/check','abcdef','验证推送','run-fix',1,'demo',?)`, item.id, now());
    async function pull() {
      const dir = join(local.home, `snapshot-${Math.random().toString(36).slice(2)}`); mkdirSync(dir);
      const archive = join(dir, "snapshot.tar"); await pipeline(await snapshotStream(remote), createWriteStream(archive)); execFileSync("tar", ["-xf", "snapshot.tar"], { cwd: dir });
      const f: Fetched = { dbDir: dir, libraryDir: join(dir, "library"), filesDir: join(dir, "files"), fetchedFiles: readdirSync(join(dir, "files")) };
      try { mergeLibrary(local, f); } finally { cleanupFetched(f); }
    }
    await pull(); expect(trial(local, t.id).check).toBe(`读 src:${a.id}#L3`); expect(JSON.parse(trial(local, t.id).evidence)).toEqual([`src:${a.id}#L3`]); expect(direction(local, d.id).note).toBe("只读材料"); expect(findings(local, item.id)[0].id).toBe(finding);
    expect(scopeView(local, item.id)).toMatchObject({ repos: [], allowCode: true, thirdParty: true });
    expect(scopeView(local, item.id)).toMatchObject({ pushRemote: "origin", pushPrefix: "study/" });
    expect(trial(local, "st-rerun")).toMatchObject({ fix_of: finding, work_id: "run-fix", result: "passed" });
    expect(studyView(local, item.id).pushes).toMatchObject([{ id: "sp-test", trialId: "st-rerun", remote: "origin", commit: "abcdef" }]);
    expect(direction(local, d.id)).toMatchObject({ third_party: 1, allow_code: 1, workspace_run_id: null });
    run(remote.db, "update study_findings set state='confirmed',updated_at='2099-01-01' where id=?", finding); await pull(); expect(findings(local, item.id)[0].state).toBe("confirmed");
  });
});

describe("真实跑过一轮以后改的", () => {
  it("选了新方向以后，试验都跑完却没写结论的旧方向就此结束", async () => {
    const f = await setup(); await select(f, 1); await result(f, "passed"); await summary(f);
    const first = directions(f.app, f.item.id).find((d) => ["confirmed", "active"].includes(d.state))!;
    await startRound(f.app, f.item.id, owner);
    // Nothing is queued any more, so the planning stage proposes again and the owner picks a new direction.
    await proposeDirections(f.app, { item: f.item.id, directions: [{ ...planned(1), goal: "换一个功能区再看" }] }, f.by());
    await answerAsk(f.app, f.s("plan").askId!, { choice: 0, by: "owner" });
    const all = directions(f.app, f.item.id);
    expect(all.find((d) => d.id === first.id)).toMatchObject({ state: "done", conclusion: expect.stringContaining("本人选了新的方向") });
    expect(all.filter((d) => ["confirmed", "active"].includes(d.state)).map((d) => d.goal)).toEqual(["换一个功能区再看"]);
  });
  it("跑不了的试验不算试过：下一次提案里照样排上，并带上上次为什么没跑成", () => {
    const tried = (result: Trial["result"]) => [{ object: "CSV 导出", check: "逗号和引号的转义", result, summary: "工作区里没有可用的解析器" } as Trial];
    const plan = [{ object: "CSV 导出", check: "逗号和引号的转义" }];
    const blocked = reconcile(plan, tried("blocked"));
    expect(blocked.removed).toEqual([]);
    expect(blocked.kept[0].prior).toContain("工作区里没有可用的解析器");
    expect(reconcile(plan, tried("failed")).removed).toHaveLength(1);
    expect(reconcile(plan, tried("passed")).removed).toHaveLength(1);
  });
});

describe("发现写法、改好与避开做过的方向", () => {
  it("覆盖按试验标的功能统计，旧试验按反引号里的命令认；以前的方向和发现标题带给定方向，细节不带", async () => {
    const f = await setup({ budget: { trials: 1 } });
    writeWorkFile(f.app, { spaceId: "personal", path: capabilitiesPath(f.item.id), text: "# 功能\n## `install` 安装工具\n示例\n## `run` 执行任务\n示例\n## 配置文件\n示例" });
    await expect(proposeDirections(f.app, { item: f.item.id, directions: [{ ...planned(1), trials: [{ object: "安装", check: "断网", features: ["安装"] }] }] }, f.by())).rejects.toThrow("对不上");
    await proposeDirections(f.app, { item: f.item.id, directions: [{ ...planned(2), trials: [{ object: "断网安装", check: "退出码", features: ["`install` 安装工具"] }, { object: "坏配置", check: "执行 demo run 看报错", features: ["配置文件"] }] }] }, f.by());
    await answerAsk(f.app, f.s("plan").askId!, { choice: 0, by: "owner" }); await result(f, "failed");
    run(f.app.db, `insert into study_trials(id,item_id,direction_id,round,seq,object,"check",env,state,result,created_at,updated_at) values('st-old',?,?,1,9,'老试验','执行 demo run --help','','reported','passed',?,?)`, f.item.id, directions(f.app, f.item.id)[0].id, now(), now());
    const c = coverage(f.app, f.item).features.map((x) => x.trials); expect(c).toEqual([1, 1, 0]);
    recordFinding(f.app, { item: f.item.id, kind: "defect", title: "断网安装返回成功", repro: "### 条件\n断网\n### 现象\n退出 0", trials: [trials(f.app, f.item.id)[0].id] });
    const m = await planningMaterials(f.app, f.item);
    expect(m).toContain("以前的方向"); expect(m).toContain("逐项核验命令"); expect(m).toContain("断网安装返回成功"); expect(m).not.toContain("### 现象");
  });
  it("对话里重写只留第一次的原文；标为改好排到最后，重新打开清掉；改好的不再交办", async () => {
    const f = await setup({ budget: { trials: 1 } }); await select(f, 1); await result(f, "failed");
    const id = recordFinding(f.app, { item: f.item.id, kind: "gap", title: "报错不带字段名", repro: "一段话", trials: [trials(f.app, f.item.id)[0].id] });
    const tool = (a: object, patch: Partial<ToolContext> = {}) => callTool({ ...ctx(f), ...patch }, "revise_study_finding", { item: f.item.id, finding: id, ...a });
    expect((await tool({ title: "别人改" }, { userId: "another" })).isError).toBe(true);
    expect((await tool({})).isError).toBe(true);
    expect((await tool({ repro: "### 条件\n第一版改写", kind: "defect" })).isError).toBe(false);
    await tool({ title: "配置报错不带字段名", repro: "### 条件\n第二版" });
    let v = studyView(f.app, f.item.id).findings[0];
    expect(v).toMatchObject({ kind: "defect", title: "配置报错不带字段名", repro: "### 条件\n第二版", revised: { kind: "gap", title: "报错不带字段名", repro: "一段话" } });
    expect((await tool({ state: "fixed", reason: "提交 abc1234" })).isError).toBe(false);
    v = studyView(f.app, f.item.id).findings[0]; expect(v).toMatchObject({ state: "confirmed", fixedNote: "提交 abc1234" }); expect(v.fixedAt).toBeTruthy();
    expect(readLedger(f.app, { item: f.item.id }, null)).toContain("已改好：提交 abc1234");
    putScope(f.app, f.item.id, { allowCode: true }, "owner");
    await expect((await import("../../../src/loops/studies/fix.ts")).queueFindingFix(f.app, f.item.id, id)).rejects.toThrow("改好");
    const server = await startServer(f.app, { port: 0, quiet: true }); servers.push(server);
    const back = (await server.inject({ method: "POST", url: `/api/items/${f.item.id}/study/findings/${id}`, payload: { state: "confirmed" } })).json().findings[0];
    expect(back.fixedAt).toBeNull(); expect(back.fixedNote).toBe("");
  });
  it("本人开始下一轮时写的话，定方向的任务里能看到", async () => {
    const f = await setup({ budget: { trials: 1 } }); await select(f, 1); await result(f); await summary(f);
    await startRound(f.app, f.item.id, owner, new Date(), "这一轮只看配置文件，别再碰安装");
    const task = String(getRun(f.app, f.s("plan").by!).input.task);
    expect(task).toContain("这一轮只看配置文件，别再碰安装"); expect(task).toContain("以前的方向");
  });
});
