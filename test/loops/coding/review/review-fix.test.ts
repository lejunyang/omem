import { expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { createRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { previousReviewChecks, startFix, workRuns } from "../../../../src/loops/coding/review/review-fix.ts";
import { run } from "../../../../src/core/db.ts";

it("continues a standalone branch-review fix in the same workspace, preserving execution and rejecting duplicate clicks", async () => {
  const app = await testApp();
  // The round-based flow (task-driven delegations are covered in code-loop.test.ts).
  app.config.agents.autoAdvance.taskLoop = false;
  try {
    const review = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "项目 A 评审", input: { branches: { "project-a": { branch: "feature/a" } }, repos: ["project-a"], reviewTier: "full", readSpaces: ["personal"] } });
    await run(app.db, "update runs set status='done' where id=?", review.id);
    const first = await startFix(app, review.id, { findingIds: [], text: "修复边界条件" }, "owner");
    expect(first.parentId).toBeNull();
    await setRunOutput(app, first.id, { worktrees: [{ space: "project-a", path: app.home, branch: "omem/example", base: "abc" }], coderSessionId: "session-one" });
    await run(app.db, "update runs set status='done' where id=?", first.id);
    await run(app.db, "update runs set input=json_patch(input,json(?)) where id=?", JSON.stringify({
      execution: { profile: "codex", model: "test-model" }, checks: { "project-a": "npm test" },
      syncResume: true, syncResumeFrom: review.id, lessonBases: { "project-a": "abc" }, aiLoginWait: { ready: true },
    }), first.id);
    const next = await startFix(app, first.id, { findingIds: [], text: "再处理空值" }, "owner");
    expect(next.input).toMatchObject({ continueFrom: first.id, resumeSessionId: "session-one", round: 2, repos: ["project-a"], fromReview: review.id, readSpaces: ["personal"], checks: { "project-a": "npm test" }, execution: { profile: "codex", model: "test-model" } });
    // An old review's tier (from before review tiers were removed) is not carried on.
    for (const key of ["syncResume", "syncResumeFrom", "lessonBases", "aiLoginWait", "reviewTier"]) expect(next.input).not.toHaveProperty(key);
    await expect(startFix(app, first.id, { findingIds: [], text: "重复点击" }, "owner")).rejects.toThrow(/已有修改轮次/);
    await run(app.db, "update runs set status='done' where id=?", next.id);
    await setRunOutput(app, next.id, { coderSessionId: "session-two" });
    const third = await startFix(app, next.id, { findingIds: [], text: "第三轮" }, "owner");
    expect(third.input).toMatchObject({ continueFrom: first.id, resumeSessionId: "session-two", round: 3 });
    expect(await workRuns(app, third.id)).toEqual([first.id, next.id, third.id]);
    await run(app.db, "update runs set status='done' where id=?", third.id);
    await setRunOutput(app, first.id, { appliedAt: new Date().toISOString() });
    await expect(startFix(app, third.id, { findingIds: [], text: "不能修改已释放工作区" }, "owner")).rejects.toThrow(/已应用或丢弃|已经应用到目标目录/);
  } finally { app.db.close(); }
});

it("独立交办连续两轮只审一部分后，能找回最近的完整评审项", async () => {
  const app = await testApp();
  try {
    const make = async (round: number, checks: string[], continueFrom?: string, targeted = false) => {
      const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "核对退款", input: { round, continueFrom, ...(targeted && { reviewOnly: checks }) } });
      await setRunOutput(app, r.id, { reviewPlan: { checks } });
      return r.id;
    };
    const first = await make(1, ["reviewer", "review-arch", "review-business"]);
    await make(2, ["review-business"], first, true);
    await make(3, ["review-arch"], first, true);
    const last = await make(4, ["reviewer", "review-style"], first);
    expect(await previousReviewChecks(app, last)).toEqual(["reviewer", "review-arch", "review-business"]);
    expect(await previousReviewChecks(app, await make(5, ["review-style"], first, true))).toEqual(["reviewer", "review-style"]);
  } finally { app.db.close(); }
});

it("does not recreate a missing standalone workspace", async () => {
  const app = await testApp();
  try {
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "项目 A 修改", input: { task: "修改" } });
    await run(app.db, "update runs set status='done' where id=?", r.id);
    await expect(startFix(app, r.id, { findingIds: [], text: "继续" }, "owner")).rejects.toThrow(/原工作区缺失/);
    expect(await workRuns(app, r.id)).toEqual([r.id]);
  } finally { app.db.close(); }
});
