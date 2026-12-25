import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { answerAsk, getAsk } from "../../../../src/kernel/asks/asks.ts";
import { behindLanding, confirmBranchRun, landingBranch } from "../../../../src/loops/coding/branch/code-branch.ts";
import { askConfirm } from "../../../../src/loops/coding/review/review-chain.ts";
import { createRun, getRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { run as sql } from "../../../../src/core/db.ts";
import { git } from "../../../../src/core/git.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import type { WorktreeRef } from "../../../../src/loops/coding/branch/worktree-index.ts";
import { testApp } from "../../../helpers.ts";

/**
 * A repository without origin: a delegation that carries on a branch an earlier one cut lands where
 * that one would have, and confirming while the landing branch has moved on syncs first instead of
 * marking it confirmed with the work left beside it.
 */
describe("没有 origin 的仓库：接着已有分支做的交办确认", () => {
  let app: Awaited<ReturnType<typeof testApp>>, repo: string, carry: Awaited<ReturnType<typeof createRun>>;
  const sh = (...args: string[]) => {
    const r = git(repo, args);
    if (!r.ok) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  const commit = (file: string, message: string) => {
    writeFileSync(join(repo, file), `${message}\n`);
    sh("add", "--", file);
    sh("commit", "-qm", message);
    return sh("rev-parse", "HEAD");
  };
  beforeEach(async () => {
    app = await testApp();
    repo = join(app.home, "repo");
    mkdirSync(repo);
    sh("init", "-qb", "main");
    sh("config", "user.name", "Example");
    sh("config", "user.email", "example@example.com");
    const base = commit("README.md", "初始文档");
    sh("checkout", "-qb", "feat/refund");
    const first = commit("refund.ts", "第一次交办的改动");
    sh("checkout", "-q", "main");
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "repo", rootPath: repo });
    // The delegation that cut the branch from main; confirmed when main had moved, so the work stayed on the branch.
    const maker = await createRun(app, { userId: "owner", kind: "code", spaceId: "project-a", title: "退款改造", input: { task: "退款", repos: ["project-a"] } });
    await sql(app.db, "update runs set status='done' where id=?", maker.id);
    await setRunOutput(app, maker.id, { appliedAt: "2026-11-01T00:00:00.000Z", worktrees: [{ space: "project-a", path: join(app.home, "gone-1"), branch: "feat/refund", base, start: base, targetBranch: "feat/refund", commits: true, newBranch: true, cutFrom: "main" }] });
    // The one that carried on that branch to land it.
    carry = await createRun(app, { userId: "owner", kind: "code", spaceId: "project-a", title: "退款改造：合入 main", input: { task: "合入 main", repos: ["project-a"], fromBranches: { "project-a": "feat/refund" } } });
    await sql(app.db, "update runs set status='done' where id=?", carry.id);
    // Between rounds its workspace is kept, detached on the branch.
    const work = join(app.home, "work");
    sh("worktree", "add", "-q", "--detach", work, "feat/refund");
    await setRunOutput(app, carry.id, { worktrees: [{ space: "project-a", path: work, branch: "feat/refund", base: first, start: first, targetBranch: "feat/refund", commits: true }] });
  });
  afterEach(() => { app.db.close(); rmSync(app.home, { recursive: true, force: true }); });

  it("沿用切出这个分支的交办要合进的分支，确认时快进本地 main", async () => {
    const wt = ((await getRun(app, carry.id)).output.worktrees as WorktreeRef[])[0];
    expect(await landingBranch(app, carry.id, wt)).toBe("main");
    expect(await behindLanding(app, carry.id)).toEqual([]);
    // The card says where confirming puts the work: not origin, the local main.
    expect((await askConfirm(app, await getRun(app, carry.id), null, "交办完成", "")).question).toContain("确认后不推送：project-a 没有 origin，合进本地的 main，归还工作区");
    const res = await confirmBranchRun(app, carry.id);
    expect(res.notes.join("\n")).toContain("已快进合进本地的 main");
    expect(sh("rev-parse", "main")).toBe(sh("rev-parse", "feat/refund"));
  });

  it("main 有了交办之外的提交：不确认也不归还工作区，点确认卡改成先同步", async () => {
    commit("other.ts", "别人合进 main 的改动");
    const before = sh("rev-parse", "main");
    expect(await behindLanding(app, carry.id)).toEqual([{ space: "project-a", onto: "main" }]);
    await expect(confirmBranchRun(app, carry.id)).rejects.toThrow(/main 上有这次交办之外的新提交/);
    expect((await getRun(app, carry.id)).output.appliedAt).toBeUndefined();
    const ask = await askConfirm(app, await getRun(app, carry.id), null, "交办完成", "");
    await answerAsk(app, ask.id, { by: "owner", choice: 0 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await getRun(app, carry.id)).output.appliedAt).toBeUndefined();
    expect(sh("rev-parse", "main")).toBe(before);
    // A Git round that only merges main in; when it is clean and checks pass the card comes again.
    const queued = app.db.prepare("select input from runs where kind='code' and json_extract(input,'$.continueFrom') = ?").all(carry.id) as { input: string }[];
    expect(queued.map((r) => JSON.parse(r.input))).toEqual([expect.objectContaining({ syncOnly: true })]);
    expect(app.db.prepare("select title from notifications").all()).toContainEqual({ title: "先同步再确认：退款改造：合入 main" });
    // The card that was clicked says it did not push, and why.
    expect((await getAsk(app, ask.id)).result).toMatch(/还没推送：main 上有这次交办之外的新提交/);
  });

  it("自己选的已有分支（不是交办切出的）照旧只在本地", async () => {
    await sql(app.db, "delete from runs where kind='code' and id != ?", carry.id);
    const wt = ((await getRun(app, carry.id)).output.worktrees as WorktreeRef[])[0];
    expect(await landingBranch(app, carry.id, wt)).toBeUndefined();
    // Confirmed on the card: what came of it is written on that card; no second message says “已确认”.
    const ask = await askConfirm(app, await getRun(app, carry.id), null, "交办完成", "");
    expect(ask.question).toContain("确认后不推送：project-a 没有 origin，留在本地分支 feat/refund");
    await answerAsk(app, ask.id, { by: "owner", choice: 0 });
    expect((await getAsk(app, ask.id)).result).toContain("没有 origin，只在本地");
    expect(app.db.prepare("select json_extract(context, '$.urgency') urgency from notifications where title like '已确认并推送：%'").all()).toEqual([{ urgency: "silent" }]);
  });
});
