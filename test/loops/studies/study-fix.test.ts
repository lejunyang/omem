import { seqMap } from "../../../src/core/seq.ts";
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as queries from "../../../src/core/db.ts";
import { all, run } from "../../../src/core/db.ts";
import { now } from "../../../src/core/util.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { advance, flowReminders, ownerAction, reopenStage, reportStage, stopFlow } from "../../../src/loops/flows/engine.ts";
import { itemFlow } from "../../../src/loops/flows/store.ts";
import { describeStage, parseFlow } from "../../../src/loops/flows/definitions.ts";
import { createRun, runUser, getRun, __testHandlers } from "../../../src/kernel/agent/run/runs.ts";
import { saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { namedReviewAI } from "../../../src/loops/coding/review/review.ts";
import { itemProgress } from "../../../src/loops/chat/progress.ts";
import { eligibleFixes, fixModelStage } from "../../../src/loops/studies/fixes.ts";
import { findings, trials, recordFinding } from "../../../src/loops/studies/store.ts";
import { studyView, readLedger, reportTrial } from "../../../src/loops/studies/service.ts";
import { putScope } from "../../../src/loops/studies/scope.ts";
import { fixFinding } from "../../../src/loops/studies/fix.ts";
import { setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { studyFixture, git } from "./study-fixture.ts";

const fixtures: Awaited<ReturnType<typeof studyFixture>>[] = [];
async function setup(...args: Parameters<typeof studyFixture>) { const f = await studyFixture(...args); fixtures.push(f); return f; }
afterEach(async () => {
  vi.restoreAllMocks();
  for (const f of fixtures.splice(0)) { await f.app.events.emit("close"); if (!(await itemFlow(f.app, f.item.id))?.endedAt) await stopFlow(f.app, f.item.id, "owner"); await new Promise((r) => setImmediate(r)); f.app.db.close(); rmSync(f.app.home, { recursive: true, force: true }); }
});
describe("研究逐条改缺陷", () => {
  it("fixes 接受 AI、默认两条、最多二十条，并给出人话", async () => {
    const raw = (fixes?: number) => JSON.stringify({ id: "test", name: "研究", stages: [{ id: "fix", name: "改", by: { object: "fixes", agent: "assistant" }, ai: "cheap", budget: { fixes, minutes: 240 } }] });
    expect((await describeStage(parseFlow(raw()).stages[0])).budget).toContain("2 条");
    expect(() => parseFlow(raw(21))).toThrow(); expect(() => parseFlow(raw(-1))).toThrow();
    expect(parseFlow(raw(20)).stages[0].by).toMatchObject({ object: "fixes" });
  });
  it.each([
    { name: "全部继承", own: {}, agent: "inspector", skill: "inspect" },
    { name: "覆盖档案", own: { agent: "assistant" }, agent: "assistant", skill: "inspect" },
    { name: "覆盖技能", own: { skill: "verify" }, agent: "inspector", skill: "verify" },
    { name: "覆盖两项", own: { agent: "verifier", skill: "verify" }, agent: "verifier", skill: "verify" },
  ])("改后重跑的实际运行配置：$name", async ({ own, agent, skill }) => {
    const f = await setup();
    // The stages run on Agent profiles that must exist.
    for (const name of ["inspector", "verifier"]) saveAgentSpec(f.app, { name, description: "检查", prompt: "按技能检查", status: "active" }, "user");
    const flow = (await itemFlow(f.app, f.item.id))!;
    flow.definition.stages.find(s => s.id === "try")!.by = { object: "trials", agent: "inspector", skill: "inspect" };
    flow.definition.stages.find(s => s.id === "fix")!.by = { object: "fixes", ...own };
    await run(f.app.db, "update item_flows set definition=? where item_id=?", JSON.stringify(flow.definition), f.item.id);
    await f.finishTrial(); await f.finding(); await f.beginFix(); await f.approve();
    expect((await getRun(f.app, (await f.stage()).control.runId!)).input).toMatchObject({ agent, skill });
  });
  it("按类型、状态、流程起点、轮次、许可、交办和上限挑选，按建立顺序", async () => {
    const f = await setup(); await f.finishTrial(); const id = await f.finding();
    const flow = (await itemFlow(f.app, f.item.id))!, d = flow.definition.stages.at(-1)!;
    const pick = async () => (await eligibleFixes(f.app, flow, d)).map((v) => v.id);
    expect(await pick()).toEqual([id]);
    for (const [column, value] of [["kind", "gap"], ["kind", "idea"], ["state", "later"], ["state", "rejected"], ["state", "duplicate"], ["round", 0], ["flow_started_at", "old"], ["work_id", "missing"]] as const) {
      const old = (await findings(f.app, f.item.id))[0][column]; await run(f.app.db, `update study_findings set ${column}=? where id=?`, value, id); expect(await pick()).toEqual([]); await run(f.app.db, `update study_findings set ${column}=? where id=?`, old, id);
    }
    await run(f.app.db, "update study_findings set state='confirmed' where id=?", id); expect(await pick()).toEqual([id]);
    await run(f.app.db, "update study_directions set allow_code=0"); expect(await pick()).toEqual([]); await run(f.app.db, "update study_directions set allow_code=1");
    await run(f.app.db, "update study_trials set result='passed'"); expect(await pick()).toEqual([]); await run(f.app.db, "update study_trials set result='failed'");
    for (let i = 1; i < 4; i++) await run(f.app.db, "insert into study_findings(id,item_id,kind,title,repro,trials,state,state_reason,same_as,created_at,updated_at,round,flow_started_at,work_id) select ?,item_id,kind,?,repro,trials,state,state_reason,same_as,?,updated_at,round,flow_started_at,work_id from study_findings where id=?", `sf-copy-${i}`, `发现 ${i}`, `2099-01-0${i}`, id);
    expect(await pick()).toHaveLength(2); expect((await pick())[0]).toBe(id); expect(await eligibleFixes(f.app, flow, { ...d, budget: { fixes: 1 } })).toHaveLength(1);
    await putScope(f.app, f.item.id, { allowCode: false }, "owner"); expect(await pick()).toEqual([]);
    await f.beginFix(); expect(await f.stage()).toMatchObject({ state: "skipped" }); expect((await f.stage()).note).toContain("这一轮没有要改的");
  });
  it("没有可改的发现就跳过；stage_report 不能完成 fixes", async () => {
    const f = await setup(); await f.finishTrial("passed");
    await expect(reportStage(f.app, f.item.id, "fix", { state: "done", note: "跳过队列" }, { actor: "assistant" })).rejects.toThrow("专门");
    await f.beginFix(); expect((await f.stage()).state).toBe("skipped");
  });
  it.each(["passed", "failed"] as const)("评审通过后在交办工作区重跑，%s 留在同一条发现上且不再交办", async (result) => {
    const f = await setup(); await f.finishTrial(); const id = await f.finding(); await f.beginFix();
    const { work, cwd } = await f.approve(), t = (await trials(f.app, f.item.id)).find((t) => t.fix_of)!;
    expect(t).toMatchObject({ fix_of: id, work_id: work.id, round: 1, state: "running" });
    const r = await getRun(f.app, t.run_id!); expect(r.input.cwd).toBe(cwd); expect(cwd).not.toBe(f.root);
    const original = (await trials(f.app, f.item.id)).find((t) => !t.fix_of)!;
    expect(cwd).not.toBe((await getRun(f.app, original.run_id!)).input.cwd);
    expect(t.object).toBe(original.object); expect(t.check).toBe(original.check);
    expect(JSON.parse(t.commits).repo).toBe(await git(cwd, "rev-parse", "HEAD"));
    expect(r.input.task).toContain("这是改动之后的重跑，只照复现办法验证，不要再改代码");
    const fake = vi.spyOn(runner, "runRole").mockImplementation(async (_app, options) => {
      expect(options.cwd).toBe(cwd); expect(options.addTools).toContain("trial_report"); expect(options.denyTools).toContain("delegate_code");
      return { text: "假后端验证", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
    });
    await __testHandlers.get("study-trial")!({ app: f.app, run: r, signal: new AbortController().signal, event() {}, output() {} }); expect(fake).toHaveBeenCalledOnce();
    await f.finishTrial(result, "fix"); expect((await f.stage()).state).toBe("done");
    expect((await studyView(f.app, f.item.id)).findings[0].fix).toMatchObject({ workId: work.id, verified: result, reruns: [t.id] });
    // Passing reruns close the finding as fixed; a failing one leaves it open.
    expect(!!(await studyView(f.app, f.item.id)).findings[0].fixedAt).toBe(result === "passed");
    expect(await readLedger(f.app, { item: f.item.id }, null)).toContain(`重跑：${result}`);
    await reopenStage(f.app, f.item.id, "fix", "重新看结果", [], { actor: "owner", userId: "owner" });
    expect(await all(f.app.db, "select id from runs where kind='code'")).toHaveLength(1); expect((await trials(f.app, f.item.id)).filter((t) => t.fix_of)).toHaveLength(1);
  });
  it("跨轮重跑在折叠历史时保留发现，展开后指向原试验", async () => {
    const f = await setup();
    await f.finishTrial();
    const original = (await trials(f.app, f.item.id))[0];
    const finding = await f.finding();
    await f.beginFix();
    // The fix is approved in the following round; the fixes stage creates the rerun.
    await run(f.app.db, "update item_flows set round=2 where item_id=?", f.item.id);
    await run(f.app.db, "update item_stages set round=2 where item_id=?", f.item.id);
    await f.approve();
    const rerun = (await trials(f.app, f.item.id)).find(t => t.fix_of === finding)!;
    expect([original.round, rerun.round]).toEqual([1, 2]);
    for (const history of [false, true]) {
      const study = (await itemProgress(f.app, f.item.id, { user: "owner" }, history)).find(v => v.kind === "study")!;
      expect(study.tasks.some(t => t.id === original.id)).toBe(history);
      const row = study.tasks.find(t => t.id === rerun.id)!;
      expect(row.outputs).toContainEqual({ kind: "finding", ref: finding, label: "退出码错误 0" });
      expect(row.needs).toEqual(history ? [original.id] : undefined);
    }
  });
  it.each(["failed", "cancelled", "changes-requested"])("交办 %s 时不重跑、不反复改", async (status) => {
    const f = await setup(); await f.finishTrial(); await f.finding(); await f.beginFix(); const work = (await f.stage()).control.fixWorkId!;
    await run(f.app.db, "update runs set status=?,output=?,finished_at=? where id=?", status === "changes-requested" ? "done" : status, JSON.stringify({ verdict: status }), now(), work);
    await advance(f.app, f.item.id); expect((await f.stage()).state).toBe("done"); expect((await f.stage()).note).toContain("评审没过，等你看");
    expect((await trials(f.app, f.item.id)).filter((t) => t.fix_of)).toEqual([]);
    expect(await all(f.app.db, "select id from runs where kind='code'")).toHaveLength(1);
  });
  it.each(["passed", "blocked", "unclear"] as const)("两条失败依据全部重跑；最终 %s，不重试、不升档", async (result) => {
    const f = await setup(undefined, 2); await f.finishTrial(); await f.finishTrial(); const id = await f.finding();
    await run(f.app.db, "update study_findings set trials=? where id=?", JSON.stringify((await trials(f.app, f.item.id)).map((t) => t.id)), id);
    await f.beginFix(); await f.approve();
    expect((await studyView(f.app, f.item.id)).findings[0].fix?.reruns).toHaveLength(2);
    expect((await studyView(f.app, f.item.id)).findings[0].fix?.verified).toBeNull();
    await f.finishTrial("passed", "fix"); expect((await studyView(f.app, f.item.id)).findings[0].fix?.verified).toBeNull();
    const s = await f.stage(); await reportTrial(f.app, { trial: s.control.trialId!, result, summary: "照复现步骤验证", unsure: true }, { actor: "assistant", userId: "owner", runId: s.control.runId });
    await run(f.app.db, "update runs set status='done',finished_at=? where id=?", now(), s.control.runId!); await advance(f.app, f.item.id);
    expect((await f.stage()).state).toBe("done"); expect((await studyView(f.app, f.item.id)).findings[0].fix?.verified).toBe(result);
    expect(!!(await studyView(f.app, f.item.id)).findings[0].fixedAt).toBe(result === "passed");
    expect((await trials(f.app, f.item.id)).filter((t) => t.fix_of).map((t) => [t.attempts, t.escalated])).toEqual([[1, 0], [1, 0]]);
  });
  it.each([true, false])("有试验定义 %s：重跑取试验 AI，否则取改阶段 AI，worker 保持同一档", async (hasTrialStage) => {
    const f = await setup(); await f.finishTrial(); await f.finding();
    f.app.config.agents.profiles.push(agentProfileSchema.parse({ id: "trial-ai", transport: "acp", command: "node", model: "small" }), agentProfileSchema.parse({ id: "fix-ai", transport: "acp", command: "node", model: "medium" }));
    f.app.config.agents.tiers.cheap = { profile: "trial-ai", model: "small" }; f.app.config.agents.tiers.standard = { profile: "fix-ai", model: "medium" };
    const before = (await itemFlow(f.app, f.item.id))!;
    const override = fixModelStage(before, { ...before.definition.stages.at(-1)!, by: { object: "fixes", skill: "verify-change" } });
    expect(override.by).toMatchObject({ object: "fixes", skill: "verify-change" }); expect(override.ai).toBe("cheap");
    if (!hasTrialStage) {
      const flow = (await itemFlow(f.app, f.item.id))!; flow.definition.stages = flow.definition.stages.filter((d) => d.id !== "try");
      await run(f.app.db, "update item_flows set definition=? where item_id=?", JSON.stringify(flow.definition), f.item.id);
    }
    f.app.config.flows.autoAdvance = 1; await f.beginFix(); expect((await f.stage()).state).toBe("doing");
    await f.approve(); const r = await getRun(f.app, (await f.stage()).control.runId!);
    const expected = hasTrialStage ? "trial-ai" : "fix-ai"; expect(r.input.execution).toMatchObject({ profile: expected });
    const fake = vi.spyOn(runner, "runRole").mockImplementation(async (_app, options) => {
      expect(options.execution?.profile).toBe(expected);
      return { text: "假后端", profileId: expected, ai: { profile: expected } } as Awaited<ReturnType<typeof runner.runRole>>;
    });
    await __testHandlers.get("study-trial")!({ app: f.app, run: r, signal: new AbortController().signal, event() {}, output() {} }); expect(fake).toHaveBeenCalledOnce();
  });
  it("重跑后端失败只记 blocked，不再排第二次运行", async () => {
    const f = await setup(); await f.finishTrial(); await f.finding(); await f.beginFix(); await f.approve(); const id = (await f.stage()).control.runId!;
    await run(f.app.db, "update runs set status='failed',error='fake backend failed',finished_at=? where id=?", now(), id); await advance(f.app, f.item.id);
    expect((await studyView(f.app, f.item.id)).findings[0].fix?.verified).toBe("blocked");
    expect((await trials(f.app, f.item.id)).filter((t) => t.fix_of)).toHaveLength(1); expect((await f.stage()).state).toBe("done");
  });
  it("分钟用满就结束，排队时间不算，不取消交办", async () => {
    const f = await setup({ fixes: 2, minutes: 1 }); await f.finishTrial(); await f.finding(); await f.beginFix(); const work = (await f.stage()).control.fixWorkId!;
    await flowReminders(f.app, new Date(Date.now() + 120000)); expect((await f.stage()).state).toBe("doing");
    await run(f.app.db, "update runs set status='running',started_at=? where id=?", now(), work);
    const review = await createRun(f.app, { userId: await runUser(f.app, work), kind: "review", parentId: work, spaceId: "project", title: "假评审" });
    await run(f.app.db, "update runs set status='running',started_at=? where id=?", now(), review.id);
    await flowReminders(f.app, new Date(Date.now() + 45000)); expect((await f.stage()).state).toBe("doing");
    await flowReminders(f.app, new Date(Date.now() + 120000)); expect((await f.stage()).state).toBe("done"); expect((await f.stage()).note).toContain("还在改"); expect((await getRun(f.app, work)).status).toBe("running");
  });
  it("一次只改一条，前一条重跑结束才发起第二条", async () => {
    const f = await setup(undefined, 2); await f.finishTrial(); await f.finishTrial(); const first = await f.finding();
    await recordFinding(f.app, { item: f.item.id, kind: "defect", title: "帮助输出缺少用法", repro: "运行 help 缺少用法行", trials: [(await trials(f.app, f.item.id))[1].id], distinct_from: [first] });
    await f.beginFix(); const work = (await f.stage()).control.fixWorkId!; expect(await all(f.app.db, "select id from runs where kind='code'")).toHaveLength(1);
    await f.approve(); expect(await all(f.app.db, "select id from runs where kind='code'")).toHaveLength(1);
    await f.finishTrial("passed", "fix"); const secondWork = (await f.stage()).control.fixWorkId!;
    expect(secondWork).not.toBe(work); expect(await all(f.app.db, "select id from runs where kind='code'")).toHaveLength(2);
    await run(f.app.db, "update runs set status='failed',finished_at=? where id=?", now(), secondWork); await advance(f.app, f.item.id);
    expect((await f.stage()).state).toBe("done"); expect((await f.stage()).note).toContain("改了 2 条"); expect((await f.stage()).note).toContain("改后通过"); expect((await f.stage()).note).toContain("评审没过");
  });
  it("流程停止时正在改的交办继续独立运行", async () => {
    const f = await setup(); await f.finishTrial(); await f.finding(); await f.beginFix(); const id = (await f.stage()).control.fixWorkId!;
    await run(f.app.db, "update runs set status='running',started_at=? where id=?", now(), id);
    await stopFlow(f.app, f.item.id, "owner"); expect((await getRun(f.app, id)).status).toBe("running");
  });
  it.each(["stop", "skip", "reopen"])("%s 只取消重跑，交办保持原状", async (action) => {
    const f = await setup(); await f.finishTrial(); await f.finding(); await f.beginFix(); const { work } = await f.approve();
    const rerun = (await f.stage()).control.runId!;
    if (action === "stop") await stopFlow(f.app, f.item.id, "owner");
    else if (action === "skip") await ownerAction(f.app, f.item.id, "fix", "skip", "本轮先停", "owner");
    else await reopenStage(f.app, f.item.id, "fix", "重新检查", [], { actor: "owner", userId: "owner" });
    expect((await getRun(f.app, rerun)).status).toBe("cancelled"); expect((await getRun(f.app, work.id)).status).toBe("done");
    expect((await trials(f.app, f.item.id)).find((t) => t.run_id === rerun)).toMatchObject({ state: "skipped", result: null });
  });
});

describe("本人手动发起的改动也会被重跑验证", () => {
  it("评审通过、还没重跑过的手动交办，由下一次“改”这一段在交办的工作区里重跑", async () => {
    const f = await setup(); await f.finishTrial(); const id = await f.finding();
    await fixFinding(f.app, f.item.id, id, undefined, "owner");
    const work = await getRun(f.app, (await findings(f.app, f.item.id))[0].work_id!);
    const cwd = join(f.app.runsDir, work.id, "work", "repo"); mkdirSync(join(f.app.runsDir, work.id, "work"), { recursive: true });
    await git(f.root, "worktree", "add", "-qb", `fix-${work.id}`, cwd);
    writeFileSync(join(cwd, "entry.txt"), "after"); await git(cwd, "add", "."); await git(cwd, "commit", "-qm", "fix");
    await setRunOutput(f.app, work.id, { worktrees: [{ space: "repo", path: cwd, branch: `fix-${work.id}`, base: await git(f.root, "rev-parse", "HEAD") }], verdict: "approved" });
    await run(f.app.db, "update runs set status='done',started_at=?,finished_at=? where id=?", now(), now(), work.id);
    await f.beginFix();
    // The finding already has a delegation, so nothing new is started: its failed trial is run again on that change.
    expect(await all(f.app.db, "select id from runs where kind='code'")).toHaveLength(1);
    const rerun = (await trials(f.app, f.item.id)).find((t) => t.fix_of)!;
    expect(rerun).toMatchObject({ fix_of: id, work_id: work.id, state: "running" });
    expect((await getRun(f.app, rerun.run_id!)).input.cwd).toBe(cwd);
  });
});

describe("交给改：一次交多条，宿主逐条交办，评审通过即标改好", () => {
  it("按顺序一次一条，用范围里的 AI；评审通过标改好、没过留给本人，队列接着走", async () => {
    const f = await setup(undefined, 3); await f.finishTrial(); await f.finishTrial(); await f.finishTrial();
    const ts = await trials(f.app, f.item.id), titles = ["退出码错误", "配置缺字段时崩溃", "帮助文本拼错"];
    const [b, a, c] = await seqMap(titles, (title, i) => recordFinding(f.app, { item: f.item.id, kind: i ? "gap" : "defect", title, repro: "### 现象\n照做复现", trials: [ts[i].id], distinct_from: [] }));
    const { queueFixes, tickFixQueue, unqueueFix } = await import("../../../src/loops/studies/fix-queue.ts");
    const { studyOperation } = await import("../../../src/loops/flows/engine.ts");
    const tick = () => studyOperation(f.app, f.item.id, () => tickFixQueue(f.app, f.item.id));
    await expect(() => putScope(f.app, f.item.id, { fixAI: { coder: { profile: "no-such-backend" } } }, "owner")).rejects.toThrow();
    f.app.config.agents.profiles.push(agentProfileSchema.parse({ id: "coder-ai", transport: "acp", command: "node", model: "big" }));
    await putScope(f.app, f.item.id, { fixAI: { coder: { profile: "coder-ai" }, reviewer: { profile: "coder-ai" } } }, "owner");
    await expect(() => queueFixes(f.app, f.item.id, [a], undefined, "someone")).rejects.toThrow();
    // Hand in a newer finding first. Repeating a waiting one must not move it.
    await queueFixes(f.app, f.item.id, [a, b, a], "只改报错，不动别的", "owner");
    await queueFixes(f.app, f.item.id, [c, b], undefined, "owner");
    const reads = vi.spyOn(queries, "all");
    const view = await studyView(f.app, f.item.id);
    const ledger = await readLedger(f.app, { item: f.item.id }, null);
    expect(reads.mock.calls.filter(([, sql]) => sql.includes("select * from study_findings"))).toHaveLength(2);
    reads.mockRestore();
    expect([a, b, c].map(id => view.findings.find(x => x.id === id)!.queued)).toEqual([1, 2, 3]);
    expect(ledger).toContain(`${a}（new，排第 1 个等改）`);
    await unqueueFix(f.app, f.item.id, c, "owner");
    await tick();
    const first = (await findings(f.app, f.item.id)).find((x) => x.id === a)!;
    expect(first.work_id).toBeTruthy(); expect((await findings(f.app, f.item.id)).find((x) => x.id === b)!.work_id).toBeNull();
    const w = await getRun(f.app, first.work_id!);
    expect(w.input).toMatchObject({ studyFindingId: a, execution: { profile: "coder-ai", source: "user" }, reviewExecution: { profile: "coder-ai" } }); expect(String(w.input.task)).toContain("只改报错");
    for (const part of ["pre-check", "review-lead", "review-business", "split"]) expect(namedReviewAI(w.input, part)).toEqual(w.input.reviewExecution);
    const override = { profile: "other", reason: "指定主审", source: "user" as const };
    expect(namedReviewAI({ ...w.input, roundReview: { ais: { "review-lead": override } } }, "review-lead")).toEqual(override);
    expect(namedReviewAI({ reviewExecution: override }, "review-lead")).toBeUndefined();
    expect(namedReviewAI({ studyFindingId: a }, "pre-check")).toBeUndefined();
    expect((await studyView(f.app, f.item.id)).findings.find((x) => x.id === b)!.queued).toBe(1);
    await tick(); expect((await findings(f.app, f.item.id)).find((x) => x.id === b)!.work_id).toBeNull();
    // Review passed: the finding is fixed and the next one is delegated.
    await setRunOutput(f.app, w.id, { verdict: "approved" }); await run(f.app.db, "update runs set status='done',started_at=?,finished_at=? where id=?", now(), now(), w.id);
    await tick();
    const fixedA = (await findings(f.app, f.item.id)).find((x) => x.id === a)!;
    expect(fixedA.fixed_at).toBeTruthy(); expect(fixedA.fixed_note).toContain("评审通过"); expect(fixedA.fix_queued_at).toBeNull();
    const second = (await findings(f.app, f.item.id)).find((x) => x.id === b)!; expect(second.work_id).toBeTruthy();
    // Review did not pass: it stays open for the owner, and leaves the queue.
    await setRunOutput(f.app, second.work_id!, { verdict: "changes_requested" }); await run(f.app.db, "update runs set status='failed',finished_at=? where id=?", now(), second.work_id!);
    await tick();
    const after = (await findings(f.app, f.item.id)).find((x) => x.id === b)!; expect(after.fixed_at).toBeNull(); expect(after.fix_queued_at).toBeNull();
    await expect(() => queueFixes(f.app, f.item.id, [a], undefined, "owner")).rejects.toThrow("已改好");
    expect((await findings(f.app, f.item.id)).find((x) => x.id === c)!.work_id).toBeNull();
  });
});
