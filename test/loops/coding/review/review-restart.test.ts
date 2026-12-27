import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { git } from "../../../../src/core/git.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { __testHandlers, createRun, getRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { addTask, recordCheckpoint, setWorkState, taskForFinding, updateTask, workState } from "../../../../src/loops/coding/tasks/code-tasks.ts";
import { taskReview, deliverWork, advanceWork, confirmAfterSync } from "../../../../src/loops/coding/code-loop.ts";
import { setReviewRetryDelayForTests } from "../../../../src/loops/coding/review/review-chain.ts";
import { reviewFor, recordReview, roundFindings } from "../../../../src/loops/coding/review/review.ts";
import { setRoundReview } from "../../../../src/loops/coding/code-steer.ts";
import { reviewHeadsOf } from "../../../../src/loops/coding/review/review-resume.ts";
import { roundCommitFiles, settleRound } from "../../../../src/loops/coding/branch/code-branch.ts";
import { indexWorktree } from "../../../../src/loops/coding/branch/worktree-index.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";

afterEach(() => vi.restoreAllMocks());
const identity = ["-c", "user.name=Example", "-c", "user.email=example@example.com"];
async function setup(input: Record<string, unknown> = {}) {
  const home = mkdtempSync(join(tmpdir(), "omem-review-restart-"));
  const app = await testApp(home);
  const dir = join(home, "repo");
  mkdirSync(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "app.ts"), "export const value = 1;\n");
  git(dir, ["add", "."]);
  git(dir, [...identity, "commit", "-qm", "初始代码"]);
  const base = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
  await createSpace(app, { id: "project-a", kind: "repo", name: "项目 A", rootPath: dir });
  const r = await createRun(app, { userId: "owner", kind: "code", title: "改功能", spaceId: "project-a", input: { task: "调整功能", taskMode: true, round: 1, repos: ["project-a"], ...input } });
  const wt = { space: "project-a", path: dir, branch: "main", base, start: base, commits: true };
  await setRunOutput(app, r.id, { worktrees: [wt], repos: [{ space: wt.space, diffBytes: 0, check: null }] });
  const task = await addTask(app, r.id, { title: "调整功能", kind: "build" }, "coder");
  await updateTask(app, r.id, task.seq, { state: "done" });
  const waiting = await addTask(app, r.id, { title: "等助手补材料", kind: "owner" }, "coder");
  await updateTask(app, r.id, waiting.seq, { state: "assistant" });
  await recordCheckpoint(app, r.id, [wt], r.id, [task.seq], "实现完成");
  return { home, app, dir, r, wt };
}

it.each(["plan", "checks", "summary", "summary-submitted"])("resumes after %s without repeating completed review stages", async phase => {
  const { home, app, r, wt } = await setup();
  const names = ["reviewer", "review-business", "review-style"];
  const heads = reviewHeadsOf([wt]);
  await setRunOutput(app, r.id, {
    reviewCheckpoint: 1, reviewPlanHeads: heads, reviewHeads: heads,
    reviewPlan: { checks: names, maxRounds: 6, metrics: {}, reasons: [] },
    changePoints: { round: 1, points: [] }, reviewStage: phase.startsWith("summary") ? "lead" : "checks",
    ...(phase === "summary-submitted" ? { reviewLeadDraft: { round: 1, verdict: "approve", summary: "之前提交的汇总", rulings: [] } } : {}),
  });
  for (const name of phase === "plan" ? [] : phase === "checks" ? names.slice(0, 2) : names) await recordReview(app, { codeRunId: r.id, round: 1, check: name, verdict: "approved", summary: name + " 已核对", findings: [] });
  const before = (await reviewFor(app, r.id, 1, "reviewer"))?.id;
  app.db.close();
  const next = await testApp(home);
  const called: string[] = [];
  const spy = vi.spyOn(runner, "runRole").mockImplementation(async (a, input) => {
    called.push(input.hostSlot ?? input.role);
    if (input.role === "review-lead") { if (phase !== "summary-submitted") await setRunOutput(a, r.id, { reviewLeadDraft: { round: 1, verdict: "approve", summary: "通过", rulings: [] } }); }
    else for (const check of input.checks ?? [input.role]) await recordReview(a, { codeRunId: r.id, round: 1, check, verdict: "approved", summary: "通过", findings: [] });
    return { text: "结论：通过", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
  });
  const statuses: string[] = [];
  try {
    await taskReview(next, r.id, { runId: r.id, signal: new AbortController().signal, event: (_type, data) => { statuses.push(String((data as { text?: string }).text ?? "")); } });
    // The checks share one session, led by the first; what was handed in before the restart is not asked for again.
    expect(called).toEqual([...(phase === "plan" ? names.slice(0, 1) : phase === "checks" ? names.slice(2) : []), "review-summary"]);
    expect(statuses).toContain("沿用这一检查点的评审计划");
    if (before) expect((await reviewFor(next, r.id, 1, "reviewer"))?.id).toBe(before);
    if (phase === "summary-submitted") expect(((await getRun(next, r.id)).output.reviewLead as { summary: string }).summary).toContain("之前提交的汇总");
  } finally { spy.mockRestore(); next.db.close(); }
}, 60_000);

it("retries all checks of a partly reviewed stage without replacing the findings behind existing tasks", async () => {
  const { app, dir, r, wt } = await setup();
  try {
    writeFileSync(join(dir, "app.ts"), "export const value = 2;\n");
    git(dir, [...identity, "commit", "-qam", "修改实现"]);
    await recordCheckpoint(app, r.id, [wt], r.id, [], "补充实现");
    const heads = reviewHeadsOf([wt]);
    const checks = ["reviewer", "review-style"];
    await setRunOutput(app, r.id, {
      reviewFrom: 1, reviewCheckpoint: 2, reviewPlanHeads: heads, reviewHeads: heads,
      reviewPlan: { checks, maxRounds: 6, metrics: {}, reasons: [] }, changePoints: { round: 1, points: [] },
    });
    await recordReview(app, { codeRunId: r.id, round: 1, check: checks[0], verdict: "changes_requested", summary: "请补材料",
      findings: [{ severity: "minor", title: "缺少示例", detail: "", suggestion: "", evidence: [], confidence: "high" }] });
    await recordReview(app, { codeRunId: r.id, round: 1, check: checks[1], verdict: "failed", summary: "中断", findings: [] });
    const [finding] = await roundFindings(app, r.id, 1);
    const task = await taskForFinding(app, r.id, finding, "review-lead");
    await updateTask(app, r.id, task.seq, { state: "assistant" });
    await setWorkState(app, r.id, { stageAt: 2, stages: [1] });
    await run(app.db, "update runs set status='done' where id=?", r.id);
    const retry = await createRun(app, { userId: "owner", kind: "review", spaceId: wt.space, title: "重试评审", input: { codeRunId: r.id, retryAll: true }, taken: true });
    const rc = { runId: retry.id, signal: new AbortController().signal, event() {}, retryAll: true, note: "注意示例" };
    const out = await taskReview(app, r.id, rc);
    expect(out.continuedRunId).toBeTruthy();
    const next = await getRun(app, out.continuedRunId!);
    expect(next.input).toMatchObject({ continueFrom: r.id, round: 2 });
    expect((await workState(app, r.id)).stageAt).toBe(1);
    const called: string[] = [];
    const prompts: string[] = [];
    vi.spyOn(runner, "runRole").mockImplementation(async (a, input) => {
      if (input.role !== "review-lead") for (const check of input.checks ?? [input.role]) {
        called.push(check);
        prompts.push(input.task);
        await recordReview(a, { codeRunId: next.id, round: 2, check, verdict: "approved", summary: "通过", findings: [] });
      }
      return { text: "结论：通过", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
    });
    await taskReview(app, next.id, { runId: next.id, signal: rc.signal, event() {} });
    expect(called.sort()).toEqual(checks.slice().sort());
    expect(prompts[0]).toContain("注意示例");
    expect(prompts[0]).toContain("+export const value = 2;");
    expect((await workState(app, r.id)).stageAt).toBe(2);
    expect((await roundFindings(app, r.id, 1))[0]).toMatchObject({ id: finding.id, task_id: task.id });
    await expect(taskReview(app, r.id, rc)).rejects.toThrow(/轮次/);
  } finally { app.db.close(); }
});

it("plans and reviews again when the repository commit changes", async () => {
  const { app, dir, r, wt } = await setup();
  const heads = reviewHeadsOf([wt]);
  await setRunOutput(app, r.id, { reviewCheckpoint: 1, reviewPlanHeads: heads, reviewHeads: heads,
    reviewPlan: { checks: ["reviewer"], maxRounds: 6, metrics: {}, reasons: [] },
    changePoints: { round: 1, points: [] } });
  await recordReview(app, { codeRunId: r.id, round: 1, check: "reviewer", verdict: "approved", summary: "旧提交通过", findings: [] });
  writeFileSync(join(dir, "app.ts"), "export const value = 2;\n");
  git(dir, [...identity, "commit", "-qam", "修改实现"]);
  const called: string[] = [];
  vi.spyOn(runner, "runRole").mockImplementation(async (a, input) => {
    called.push(input.hostSlot ?? input.role);
    if (input.hostSlot === "review-plan") await setRunOutput(a, r.id, { reviewPlanDraft: { checks: [{ name: "reviewer", focus: "" }], summary: "检查新提交" } });
    else if (input.hostSlot === "review-summary") await setRunOutput(a, r.id, { reviewLeadDraft: { round: 1, verdict: "approve", summary: "新提交通过", rulings: [] } });
    else if (input.hostSlot === "review-split") await setRunOutput(a, r.id, { changePoints: { round: 1, points: [] } });
    else await recordReview(a, { codeRunId: r.id, round: 1, check: input.role, verdict: "approved", summary: "新提交通过", findings: [] });
    return { text: "结论：通过", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
  });
  try {
    await taskReview(app, r.id, { runId: r.id, signal: new AbortController().signal, event() {} });
    expect(called).toContain("review-plan");
    expect(called).toContain("reviewer");
    expect(called).toContain("review-summary");
    expect((await reviewFor(app, r.id, 1, "reviewer"))?.summary).toBe("新提交通过");
  } finally { app.db.close(); }
}, 60_000);

it("commits the coder's unstaged new test and leaves files introduced by checks in the worktree", async () => {
  const { app, dir, wt, r } = await setup();
  try {
    writeFileSync(join(dir, "app.ts"), "export const value = 2;\n");
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test", "feature.test.ts"), "export const expected = 2;\n");
    mkdirSync(join(dir, ".review-tmp"));
    writeFileSync(join(dir, ".review-tmp", "before-check.ts"), "temporary\n");
    const files = roundCommitFiles(wt);
    expect(files.sort()).toEqual(["app.ts", "test/feature.test.ts"]);
    writeFileSync(join(dir, ".review-tmp", "probe.ts"), "temporary\n");
    writeFileSync(join(dir, "test", "review-probe.test.ts"), "temporary\n");
    git(dir, ["add", ".review-tmp", "test/review-probe.test.ts"]);
    const out = settleRound(dir, wt, "提交实现", { files });
    expect(out.committed).toBeTruthy();
    expect(git(dir, ["show", "--format=", "--name-only", "HEAD"]).stdout.trim().split("\n")).toEqual(["app.ts", "test/feature.test.ts"]);
    expect(git(dir, ["show", "HEAD:test/feature.test.ts"]).stdout).toContain("expected = 2");
    expect(existsSync(join(dir, "test", "review-probe.test.ts"))).toBe(true);
    expect(git(dir, ["diff", "--cached", "--quiet"]).ok).toBe(true);
    expect(out.left).toHaveLength(2);
    writeFileSync(join(dir, "app.ts"), "export const value = 3;\n");
    expect(settleRound(dir, wt, "接回", { commit: false }).committed).toBeNull();
    const indexed = await indexWorktree(app, r.id, wt);
    expect(git(dir, ["diff", "--cached", "--quiet"]).ok).toBe(true);
    expect(indexed.files).toBe(2);
    const file = await one<{ text: string }>(app.db, "select text from sources where space_id = ? and uri = ?", indexed.space, "app.ts");
    expect(file?.text).toContain("value = 2");
    expect(git(dir, ["diff", "--", "app.ts"]).stdout).toContain("+export const value = 3;");
  } finally { app.db.close(); }
});

it("阶段评审等点名项完成再推进检查点，重启后只补没交的项", async () => {
  const { app, r, home } = await setup({ reviewChecks: ["review-business"], roundReview: { split: false } });
  setReviewRetryDelayForTests(0);
  const calls: string[] = [];
  let offline = true;
  const rc = { runId: r.id, signal: new AbortController().signal, event() {} };
  let current = app;
  try {
    current.config.review.sessions = "separate";
    current.config.review.crossFamily = "off";
    await run(current.db, "update runs set status='running' where id=?", r.id);
    await updateTask(current, r.id, 2, { state: "done" });
    vi.spyOn(runner, "runRole").mockImplementation(async (a, input) => {
      calls.push(input.hostSlot ?? input.role);
      if (input.hostSlot === "review-plan") {
        expect((await setRoundReview(a, r.id, { checks: ["review-style"] })).current).toBe(true);
        await setRunOutput(a, r.id, { reviewPlanDraft: { checks: [{ name: "reviewer", focus: "退款" }], summary: "核对退款" } });
      }
      if (input.role === "review-business" && offline) throw new Error("连接失败");
      if (input.role !== "review-lead") await recordReview(a, { codeRunId: r.id, round: 1, check: input.role, verdict: "approved", summary: "核对完毕", findings: [] });
      return { text: "结论：通过", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
    });
    expect((await taskReview(current, r.id, rc)).verdict).toBe("awaiting-review");
    await run(current.db, "update runs set status='done' where id=?", r.id);
    expect(calls.sort()).toEqual(["review-business", "review-business", "review-plan", "review-style", "reviewer"]);
    expect((await getRun(current, r.id)).output.reviewPlan).toMatchObject({ required: ["review-business", "review-style"] });
    expect((await workState(current, r.id)).stageAt ?? 0).toBe(0);
    expect((await listAsks(current, { status: "pending" })).map(a => a.handler)).toEqual(["review-retry"]);
    await advanceWork(current, r.id, { owner: true });
    expect((await getRun(current, r.id)).output.verdict).toBe("awaiting-review");
    await expect(deliverWork(current, r.id)).rejects.toThrow(/点名/);
    expect((await confirmAfterSync(current, r.id, 0, rc))?.verdict).toBe("awaiting-review");
    const [card] = (await listAsks(current, { status: "pending" })).filter(a => a.handler === "review-retry");
    await answerAsk(current, card.id, { by: "owner", choice: 0 });
    const child = await one<{ id: string }>(current.db, "select id from runs where parent_id=? and kind='review'", r.id);
    const kept = (await reviewFor(current, r.id, 1, "reviewer"))!.id;
    app.db.close();
    current = await testApp(home);
    current.config.review.sessions = "separate";
    current.config.review.crossFamily = "off";
    calls.length = 0;
    offline = false;
    await __testHandlers.get("review")!({ app: current, run: await getRun(current, child!.id), signal: rc.signal, event() {}, output: data => setRunOutput(current, child!.id, data) });
    expect(calls).toEqual(["review-business", "review-summary"]);
    expect((await workState(current, r.id)).stageAt).toBe(1);
    expect((await reviewFor(current, r.id, 1, "reviewer"))?.id).toBe(kept);
    expect((await getRun(current, r.id)).output.verdict).toBe("approved");
  } finally { setReviewRetryDelayForTests(30_000); current.db.close(); }
});
