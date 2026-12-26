import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { git } from "../../../../src/core/git.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createRun, getRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { addTask, recordCheckpoint, updateTask } from "../../../../src/loops/coding/tasks/code-tasks.ts";
import { taskReview } from "../../../../src/loops/coding/code-loop.ts";
import { reviewFor, recordReview } from "../../../../src/loops/coding/review/review.ts";
import { reviewHeadsOf } from "../../../../src/loops/coding/review/review-resume.ts";
import { roundCommitFiles, settleRound } from "../../../../src/loops/coding/branch/code-branch.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";

afterEach(() => vi.restoreAllMocks());
const identity = ["-c", "user.name=Example", "-c", "user.email=example@example.com"];
async function setup() {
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
  const r = await createRun(app, { userId: "owner", kind: "code", title: "改功能", spaceId: "project-a", input: { task: "调整功能", taskMode: true, round: 1, repos: ["project-a"] } });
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
  const { app, dir, wt } = await setup();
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
  } finally { app.db.close(); }
});
