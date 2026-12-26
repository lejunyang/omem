import { work } from "./code-loop-fixture.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { answerAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { codeChainFor } from "../../../src/loops/coding/tasks/code-chain.ts";
import { ignoredAdded, worktreesOf } from "../../../src/loops/coding/code.ts";
import { addTask, applyReverts, lastRound, listCheckpoints, listTasks, recordCheckpoint, recordOutsideChanges, revertsCleanly, scheduleRevert, scheduleWorkRevert, setWorkState, settleCodingRound, updateTask, workPatches, workState } from "../../../src/loops/coding/tasks/code-tasks.ts";
import { advanceWork, reviewAgain, settleTask, taskReview } from "../../../src/loops/coding/code-loop.ts";
import { retryRun } from "../../../src/kernel/agent/run/retry.ts";
import { identity } from "../../../src/loops/coding/branch/code-branch.ts";
import { snapshot } from "../../../src/adapters/channels/lark/cards/lark-code-progress.ts";
import type { CodeChain } from "../../../src/loops/coding/tasks/code-chain.ts";
import { addRunEvent, createRun, runUser, getRun, ResumeRunAt, runEvents, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { all, run, dbLater, one as dbOne } from "../../../src/core/db.ts";
import { git as repoGit } from "../../../src/core/git.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { OWNER } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

describe("a delegation driven by tasks", () => {
  it("splits, verifies each fix with the check that raised it, reverts a broken fix, asks the owner only the business choice, and finishes without other clicks", async () => {
    const app = await testApp();
    app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "tasks" }, idleTimeoutMs: 60000 });
    app.config.agents.default = "fake";
    const dir = mkdtempSync(join(tmpdir(), "omem-loop-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const t = await createThread(app, { channel: "web", spaceId: "shop-api", userId: OWNER });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "shop-api", title: "交办", input: { conversationId: t.id } });
      const r1 = await createRun(app, { userId: await runUser(app, ask.id), kind: "code", spaceId: "shop-api", title: "退款金额", input: { task: "退款只按未发货的行计算", repos: ["shop-api"], taskMode: true }, parentId: ask.id });
      await codeChainFor(app, r1);

      // Round 1: the coder splits into two tasks and commits each; review-lead picks the checks; the
      // business finding becomes a task done without the owner, the naming nit a question for the owner.
      const one = await work(app, r1.id);
      expect(one.verdict).toBe("continuing");
      const after1 = await listTasks(app, r1.id);
      // The two checks run side by side: their findings become T3 and T4 in either order.
      const fix = after1.find((x) => x.title === "已发货行不能退")!;
      const naming = after1.find((x) => x.title === "命名可以更具体")!;
      const task = async (seq: number) => (await listTasks(app, r1.id)).find((x) => x.seq === seq)!;
      expect(after1.slice(0, 2).map((x) => [x.seq, x.kind, x.state])).toEqual([[1, "build", "done"], [2, "build", "done"]]);
      expect(after1[0].commits["shop-api"]).toHaveLength(1);
      // T2 was left uncommitted: finish_task made it a commit of its own, with its Omem-Task line.
      expect(after1[1].commits["shop-api"]).toHaveLength(1);
      expect(git("log", "--format=%B", "-n", "1", after1[1].commits["shop-api"][0])).toContain("Omem-Task: T2");
      expect(fix).toMatchObject({ kind: "fix", state: "todo", verifier: "review-business" });
      // review-lead's question for the owner goes to the assistant first, with its options; no card yet.
      expect(naming).toMatchObject({ kind: "fix", state: "assistant", verifier: "reviewer", options: ["改名", "保持现状"] });
      expect(naming.question).toContain("评审负责人认为要本人决定：退款函数要不要统一改名成 refundable？");
      expect((await listAsks(app, { status: "pending" })).filter((a) => a.handler === "code-task")).toHaveLength(0);
      // The assistant finds it is the owner's call and passes it on: now the card.
      await settleTask(app, r1.id, naming.seq, { action: "owner", text: "命名口径需求没写", ownerWords: false, question: "退款函数要不要统一改名成 refundable？", options: ["改名", "保持现状"] }, "assistant");
      expect(await task(naming.seq)).toMatchObject({ state: "owner", question: "退款函数要不要统一改名成 refundable？" });
      expect((await getRun(app, r1.id)).output.reviewPlan).toMatchObject({ checks: ["reviewer", "review-business"], focus: { reviewer: "退款金额的边界" } });
      expect(await workState(app, r1.id)).toMatchObject({ budget: 6, budgetBy: "coder" });
      // Nothing asked of the owner but the business choice: no plan to confirm, no “按评审修改” card.
      const pending = await listAsks(app, { status: "pending" });
      expect(pending.map((a) => a.handler)).toEqual(["code-task"]);
      // The Feishu card shows the tasks and what waits for the owner, not rounds and tiers.
      const progress = JSON.stringify(await snapshot(app, (await getRun(app, ask.id)).output.codeChain as CodeChain));
      expect(progress).toContain("修改项**：完成 2 / 4");
      expect(progress).toContain("（等你决定）");

      // Round 2: the coder asks the business check what its finding means, in that check's session;
      // then the fix is verified by the same check, which finds it broke something.
      const two = await work(app, one.continuedRunId!);
      expect(two.verdict).toBe("continuing");
      const asked = (await task(fix.seq)).notes.filter((n) => n.kind === "consult");
      expect(asked.map((n) => n.by)).toEqual(["coder", "review-business"]);
      expect(asked[1].text).toContain("shipped 为 true 的行");
      const consult = (await dbOne<{ title: string; input: string }>(app.db, "select title, input from runs where parent_id = ? and kind = 'agent'", one.continuedRunId!))!;
      expect(consult.title).toContain("业务评审（被 编码 Agent 请教）");
      expect(JSON.parse(consult.input)).toMatchObject({ role: "review-business", askedBy: "编码 Agent" });
      expect((await workState(app, r1.id)).sessions?.["review-business"]?.id).toBeTruthy();
      expect(await task(fix.seq)).toMatchObject({ state: "todo" });
      expect((await workState(app, r1.id)).reverts?.map((x) => x.seq)).toEqual([fix.seq]);

      // Round 3: T3 is reverted first, then redone; verified; the stage review of the new stretch finds
      // nothing; only the owner's question is left, and the rest of the work did not wait for it.
      const three = await work(app, two.continuedRunId!);
      expect(three.verdict).toBe("awaiting-owner");
      expect(await task(fix.seq)).toMatchObject({ state: "done", reverts: 1 });
      expect(git("log", "--format=%B", "-n", "20", "--all").includes(`Omem-Revert: T${fix.seq}`)).toBe(true);
      expect((await getRun(app, three.continuedRunId ?? two.continuedRunId!)).output.reviewPlan).toBeTruthy();

      // The owner answers: the next round starts at once and the work finishes with only the confirm card.
      const card = (await listAsks(app, { status: "pending" })).find((a) => a.handler === "code-task")!;
      await answerAsk(app, card.id, { choice: 0, by: OWNER });
      expect(await task(naming.seq)).toMatchObject({ state: "todo", answer: "改名" });
      const r4 = await lastRound(app, r1.id);
      expect(r4.status).toBe("queued");
      const four = await work(app, r4.id);
      expect(four.verdict).toBe("approved");
      expect((await listTasks(app, r1.id)).map((x) => x.state)).toEqual(["done", "done", "done", "done"]);
      expect((await listAsks(app, { status: "pending" })).map((a) => a.handler)).toEqual(["review-done"]);

      // Each task's change on its own, and the stretch between checkpoints.
      const worktrees = await worktreesOf(app, r1.id);
      const fixPatch = await workPatches(app, r1.id, worktrees, { userId: "owner", tasks: [fix.seq] });
      expect(fixPatch).toHaveLength(1);
      expect(fixPatch[0].label).toContain(`T${fix.seq}`);
      expect((await listCheckpoints(app, r1.id)).length).toBeGreaterThanOrEqual(4);
      expect((await workPatches(app, r1.id, worktrees, { userId: "owner", from: 0 }))[0].patch).toContain("refund.ts");
      // The whole branch against another one, from where they part (a review before it goes in).
      const start = worktrees[0].start ?? git("rev-parse", worktrees[0].base).trim();
      git("branch", "release-x", start);
      const whole = await workPatches(app, r1.id, worktrees, { userId: "owner", base: "release-x" });
      expect(whole[0]).toMatchObject({ from: start });
      expect(whole[0].patch).toContain("refund.ts");
      // Where the tip is checked out (an editor's new side): the work's worktree; nowhere once it moves off.
      const norm = (p?: string) => p && realpathSync(p).replace(/\\/g, "/").toLowerCase();
      expect(norm(whole[0].at)).toBe(norm(worktrees[0].path));
      execFileSync("git", ["-C", worktrees[0].path, "checkout", "-q", "--detach", "HEAD~1"]);
      expect((await workPatches(app, r1.id, worktrees, { userId: "owner", base: "release-x" }))[0].at).toBeUndefined();
      execFileSync("git", ["-C", worktrees[0].path, "checkout", "-q", "-"]);
      await expect(workPatches(app, r1.id, worktrees, { userId: "owner", base: "no-such-branch" })).rejects.toThrow(/没有分支 no-such-branch/);

      // Back to checkpoint 1 on the owner's word: a round that only reverts — no coding Agent, no
      // review — and the tasks finished after that checkpoint count as reverted.
      const cp1 = (await listCheckpoints(app, r1.id))[0];
      await scheduleWorkRevert(app, r1.id, worktrees, { checkpoint: 1, reason: "先回到第一轮的样子" }, OWNER);
      const back = await advanceWork(app, r1.id, { owner: true });
      const five = await work(app, back!.id);
      expect(five.verdict).toBe("approved");
      expect((await getRun(app, back!.id)).output).toMatchObject({ gitOnly: true, coderSummary: "这一轮只做了回退：回到检查点 1" });
      const wt = (await worktreesOf(app, r1.id))[0];
      expect(git("show", `${cp1.heads["shop-api"]}:refund.ts`)).toBe(readFileSync(join(wt.path, "refund.ts"), "utf8"));
      expect((await task(fix.seq)).state).toBe("reverted");
      expect((await task(1)).state).toBe("done");
    } finally {
      await server.close();
      app.db.close();
    }
  }, 120_000);

  it("stops at the budget the owner gave and goes on when the owner says so", async () => {
    const app = await testApp();
    app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "tasks" }, idleTimeoutMs: 60000 });
    app.config.agents.default = "fake";
    app.config.agents.autoAdvance.codeRoundsMax = 4;
    const dir = mkdtempSync(join(tmpdir(), "omem-loop-budget-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      // Web-started: no conversation chain; one round of budget, which the coder's estimate (6) does not replace.
      const r1 = await createRun(app, { kind: "code", spaceId: "shop-api", title: "退款金额", input: { task: "退款只按未发货的行计算", repos: ["shop-api"], taskMode: true, maxRounds: 1 }, userId: OWNER });
      const one = await work(app, r1.id);
      expect(one.verdict).toBe("paused");
      expect((await getRun(app, r1.id)).output.reviewStop).toBe("budget");
      expect(await workState(app, r1.id)).toMatchObject({ budget: 1, budgetBy: "owner", paused: "budget" });
      // The owner is told which delegation, why it stopped, what is left and what to say.
      const paused = await all<{ title: string; body: string }>(app.db, "select title, body from notifications where title like '交办暂停%'");
      expect(paused).toHaveLength(1);
      expect(paused[0].title).toBe("交办暂停：退款金额");
      expect(paused[0].body).toMatch(/你定的 1 轮用完了，先停下来问你。还有 \d+ 项待做：T\d+「/);
      expect(paused[0].body).toContain("回“继续”就接着做");
      // The owner answers the naming question: a fresh budget, and the next round starts after the last.
      const card = (await listAsks(app, { status: "pending" })).find((a) => a.handler === "code-task")!;
      await answerAsk(app, card.id, { choice: null, text: "保持现状，不改名", by: OWNER });
      const next = await lastRound(app, r1.id);
      expect(next.id).not.toBe(r1.id);
      expect(next).toMatchObject({ status: "queued", input: { continueFrom: r1.id, round: 2, taskMode: true } });
      expect(await workState(app, r1.id)).toMatchObject({ paused: null, until: 2 });
    } finally {
      await server.close();
      app.db.close();
    }
  }, 120_000);

  it("goes on to the stage review when a round its coder finished starts again after a restart, instead of approving it unreviewed", async () => {
    const app = await testApp();
    app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "tasks" }, idleTimeoutMs: 60000 });
    app.config.agents.default = "fake";
    const dir = mkdtempSync(join(tmpdir(), "omem-loop-restart-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const r1 = await createRun(app, { kind: "code", spaceId: "shop-api", title: "退款金额", input: { task: "退款只按未发货的行计算", repos: ["shop-api"], taskMode: true, maxRounds: 4 }, userId: OWNER });
      await addTask(app, r1.id, { title: "退款只算未发货的行", kind: "build" }, "coder");
      const drive = async (id: string) => {
        for (let out = await work(app, id); out.continuedRunId; out = await work(app, out.continuedRunId)) id = out.continuedRunId;
        return id;
      };
      await drive(r1.id);
      // A later round, coded; the restart came during its stage review (nothing recorded for it yet).
      await addTask(app, r1.id, { title: "补退款说明", kind: "build" }, "coder");
      await setWorkState(app, r1.id, { paused: null });
      const next = (await advanceWork(app, r1.id, { owner: true }))!;
      const r2 = { id: next.id };
      await work(app, r2.id);
      const round = Number((await getRun(app, r2.id)).input.round);
      const reviewed = async () => (await all<{ n: number }>(app.db, "select count(*) n from reviews where code_run_id = ? and round = ?", r2.id, round))[0].n;
      expect((await listTasks(app, r1.id)).find((t) => t.title === "补退款说明")!.state).toBe("done");
      await run(app.db, "delete from review_findings where review_id in (select id from reviews where code_run_id = ?)", r2.id);
      await run(app.db, "delete from reviews where code_run_id = ?", r2.id);
      await setWorkState(app, r1.id, { stageAt: (await workState(app, r1.id)).stages?.length ? 1 : 0 });
      await run(app.db, "update runs set status = 'queued', output = json_remove(output, '$.verdict', '$.reviewStage', '$.codeChain') where id = ?", r2.id);
      await work(app, r2.id);
      expect((await getRun(app, r2.id)).output.gitOnly).toBeFalsy();
      expect(await reviewed()).toBeGreaterThan(0);

      // The owner asks for another review: a round with nothing to code reviews the last checkpoint's change.
      const end = await drive((await lastRound(app, r1.id)).status === "queued" ? (await lastRound(app, r1.id)).id : r2.id).catch(() => r2.id);
      const latest = (await listCheckpoints(app, r1.id)).at(-1)!.seq;
      const again = await reviewAgain(app, r1.id);
      expect(again.id).not.toBe(end);
      expect((await workState(app, r1.id)).stageAt).toBe(latest - 1);
      await work(app, again.id);
      expect((await getRun(app, again.id)).output.gitOnly).toBeFalsy();
      expect((await all<{ n: number }>(app.db, "select count(*) n from reviews where code_run_id = ?", again.id))[0].n).toBeGreaterThan(0);
    } finally {
      await server.close();
      app.db.close();
    }
  }, 120_000);

  it.each(["standalone", "conversation"])("codes the next %s task round after retrying a round that stopped in review", async (entry) => {
    const app = await testApp();
    const dir = mkdtempSync(join(tmpdir(), "omem-loop-retry-"));
    const stopped = new Error("评审中断");
    const review = vi.spyOn(await import("../../../src/loops/coding/code-loop.ts"), "taskReview").mockRejectedValueOnce(stopped);
    const nextCoder = new ResumeRunAt(Date.now());
    const coder = vi.spyOn(runner, "runRole").mockRejectedValue(nextCoder);
    try {
      expect(repoGit(dir, ["init", "-q", "-b", "main"]).ok).toBe(true);
      writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
      expect(repoGit(dir, ["add", "-A"]).ok).toBe(true);
      expect(repoGit(dir, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "init"]).ok).toBe(true);
      await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
      let parentId: string | undefined;
      if (entry === "conversation") {
        const thread = await createThread(app, { channel: "web", spaceId: "shop-api", userId: OWNER });
        parentId = (await createRun(app, { kind: "ask", spaceId: "shop-api", title: "编码交办", input: { conversationId: thread.id }, userId: OWNER })).id;
      }
      const first = await createRun(app, { kind: "code", spaceId: "shop-api", title: "退款金额", input: { task: "退款只按未发货的行计算", taskMode: true, maxRounds: 4, design: "never" }, parentId, userId: OWNER });
      const initial = await addTask(app, first.id, { title: "退款只算未发货的行", kind: "build" }, "coder");
      coder.mockImplementationOnce(async (_app, input) => {
        writeFileSync(join(input.cwd!, "refund.ts"), "export const refund = 1;\n");
        await updateTask(app, first.id, initial.seq, { state: "done" });
        return { text: "改好了退款金额", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" }, sessionId: "coder-session" };
      });
      await expect(work(app, first.id)).rejects.toBe(stopped);
      expect((await getRun(app, first.id)).output).toMatchObject({ coderSummary: expect.any(String), coderAI: expect.any(Object) });
      await run(app.db, "update runs set status = 'failed', error = ? where id = ?", stopped.message, first.id);
      await addTask(app, first.id, { title: "补退款说明", kind: "owner" }, OWNER);
      const retry = await retryRun(app, first.id);
      expect(retry.input.retryOf).toBe(first.id);
      // The service restarted while running the retry.
      await run(app.db, "update runs set input = json_set(input, '$.restarted', json(?)) where id = ?", JSON.stringify({ at: new Date().toISOString(), writes: [] }), retry.id);
      const skipMessage = "上一次尝试已经写完代码，这次从检查和评审接着做";
      const statuses = async (id: string) => (await runEvents(app, id)).filter(e => e.type === "status").map(e => (e.data as { text?: string }).text);
      const result = await work(app, retry.id);
      expect(await statuses(retry.id)).toContain(skipMessage);
      expect(coder).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ verdict: "continuing", continuedRunId: expect.any(String) });

      const next = await getRun(app, result.continuedRunId!);
      expect(next.input).toMatchObject({ continueFrom: first.id, round: 3, taskMode: true });
      expect.soft(next.input).not.toHaveProperty("retryOf");
      expect.soft(next.input).not.toHaveProperty("restarted");
      await work(app, next.id).catch((error) => { if (error !== nextCoder) throw error; });
      expect.soft(await statuses(next.id)).not.toContain(skipMessage);
      const called = coder.mock.lastCall?.[1];
      expect(called?.runId).toBe(next.id);
      expect(called?.role).toBe("coder");
      expect(called?.task).toContain("补退款说明");
    } finally {
      coder.mockRestore();
      review.mockRestore();
      app.db.close();
    }
  });

  it("不回退已经被另一项同内容提交替代的旧提交", async () => {
    const app = await testApp();
    try {
      const dir = mkdtempSync(join(tmpdir(), "omem-revert-"));
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" }).trim();
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "base");
      const base = git("rev-parse", "HEAD");
      writeFileSync(join(dir, "check.txt"), "keep");
      git("add", "check.txt");
      git("commit", "-qm", "Omem-Task: T1");
      const superseded = git("rev-parse", "HEAD");
      git("commit", "--amend", "-qm", "Omem-Task: T2");
      writeFileSync(join(dir, "change.txt"), "fix");
      git("add", "change.txt");
      git("commit", "-qm", "Omem-Task: T1");
      const tip = git("rev-parse", "HEAD");
      await createSpace(app, { id: "sample", name: "示例", kind: "repo", rootPath: dir });
      const work = await createRun(app, { userId: "owner", kind: "code", spaceId: "sample", title: "改示例", input: { repos: ["sample"], taskMode: true } });
      const trees = [{ space: "sample", path: dir, branch: "main", base, start: base }];
      const task = await addTask(app, work.id, { title: "改示例", kind: "fix" }, "coder");
      await updateTask(app, work.id, task.seq, { commits: { sample: [superseded, tip] } });
      expect.soft(await revertsCleanly(app, work.id, trees, task.seq)).toBe(false);
      await scheduleRevert(app, work.id, task.seq, "重做", OWNER);
      expect(await applyReverts(app, work.id, trees, () => {}, identity)).toEqual([]);
      expect(git("rev-parse", "HEAD")).toBe(tip);
      expect(readFileSync(join(dir, "check.txt"), "utf8")).toBe("keep");
      expect(git("status", "--porcelain")).toBe("");
    } finally { app.db.close(); }
  });

  it("takes back a file or a hunk as a commit of its own, and hands a hunk that no longer applies to the coder", async () => {
    const app = await testApp();
    const dir = mkdtempSync(join(tmpdir(), "omem-revert-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    // Twenty lines, so a change at each end is a hunk of its own.
    const text = (first: string, last: string) => [first, ...Array.from({ length: 18 }, (_, i) => `l${i + 2}`), last, ""].join("\n");
    writeFileSync(join(dir, "refund.ts"), text("l1", "l20"));
    writeFileSync(join(dir, "rate.ts"), "export const rate = 1;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const base = git("rev-parse", "HEAD").trim();
    await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-api", title: "退款", input: { task: "退款", repos: ["shop-api"], taskMode: true } });
    const worktrees = [{ space: "shop-api", path: dir, branch: "main", base, start: base }];
    // Two tasks: one changes the first and last lines, one the rate.
    writeFileSync(join(dir, "refund.ts"), text("L1", "L20"));
    git("commit", "-qam", "T1\n\nOmem-Task: T1");
    writeFileSync(join(dir, "rate.ts"), "export const rate = 2;\n");
    git("commit", "-qam", "T2\n\nOmem-Task: T2");
    for (const title of ["改退款", "改费率"]) await addTask(app, r.id, { title, kind: "build", state: "done" }, "coder");
    await recordCheckpoint(app, r.id, worktrees, r.id, [1, 2], "第 1 轮");
    const patch = (await workPatches(app, r.id, worktrees, { userId: "owner", from: 0 }))[0];
    expect(patch.from).toBe(base);

    // The rate file back as it was, and the first hunk of refund.ts (line 1) taken back.
    const hunks = patch.patch.split(/^diff --git /m).find((c) => c.startsWith("a/refund.ts"))!;
    const [head, ...parts] = hunks.split(/^(?=@@ )/m);
    expect(parts).toHaveLength(2);
    await scheduleWorkRevert(app, r.id, worktrees, { file: { space: "shop-api", path: "rate.ts", rev: base }, reason: "费率先不动" }, OWNER);
    await scheduleWorkRevert(app, r.id, worktrees, { patch: { space: "shop-api", text: `diff --git ${head}${parts[0]}` }, reason: "第一行保持原样" }, OWNER);
    // A hunk of a line nobody has any more: refused by git, so it becomes a task.
    await scheduleWorkRevert(app, r.id, worktrees, { patch: { space: "shop-api", text: "diff --git a/refund.ts b/refund.ts\n--- a/refund.ts\n+++ b/refund.ts\n@@ -3,1 +3,1 @@\n-zzz\n+yyy\n" }, reason: "这段也退回去" }, OWNER);
    await expect(() => scheduleWorkRevert(app, r.id, worktrees, { file: { space: "shop-api", path: "../x", rev: base } }, OWNER)).rejects.toThrow(/路径/);
    await expect(() => scheduleWorkRevert(app, r.id, worktrees, { checkpoint: 9 }, OWNER)).rejects.toThrow(/检查点 9/);
    const done = await applyReverts(app, r.id, worktrees, () => {}, identity);
    expect(done).toHaveLength(2);
    expect(readFileSync(join(dir, "rate.ts"), "utf8")).toBe("export const rate = 1;\n");
    expect(readFileSync(join(dir, "refund.ts"), "utf8")).toBe(text("l1", "L20"));
    expect(git("log", "--format=%B", "-n", "2")).toMatch(/Omem-Revert: 回退 refund\.ts 里的一段[\s\S]*Omem-Revert: 把 rate\.ts 恢复成/);
    const handed = (await listTasks(app, r.id)).at(-1)!;
    expect(handed).toMatchObject({ kind: "owner", state: "todo" });
    expect(handed.doneWhen).toContain("这段也退回去");
    expect((await workState(app, r.id)).reverts).toEqual([]);
    await updateTask(app, r.id, handed.seq, { state: "wontdo" });
    app.db.close();
  });

  it("keeps the owner's own edits between rounds as a checkpoint of theirs, never a task's change", async () => {
    const app = await testApp();
    const dir = mkdtempSync(join(tmpdir(), "omem-outside-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const base = git("rev-parse", "HEAD").trim();
    await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-api", title: "退款", input: { task: "退款", repos: ["shop-api"], taskMode: true } });
    const worktrees = [{ space: "shop-api", path: dir, branch: "main", base, start: base }];
    await recordCheckpoint(app, r.id, worktrees, r.id, [], "第 1 轮");
    // Nothing happened since: no checkpoint.
    expect(await recordOutsideChanges(app, r.id, "r2", worktrees, identity, { captureOwnerEdits: true, round: 2 })).toBeNull();
    // The owner edits in the worktree between rounds, and leaves it uncommitted.
    writeFileSync(join(dir, "note.md"), "本人加的说明\n");
    const outside = (await recordOutsideChanges(app, r.id, "r2", worktrees, identity, { captureOwnerEdits: true, round: 2 }))!;
    expect(outside).toMatchObject({ owner: true, files: ["note.md"], checkpoint: { seq: 2, by: "owner" } });
    expect(git("log", "--format=%B", "-n", "1")).toContain("Omem-By: owner");
    // The round codes its one task: only the coder's commit is the task's, not the owner's.
    const t = await addTask(app, r.id, { title: "改退款", kind: "build", state: "coding" }, "coder");
    await updateTask(app, r.id, t.seq, { coderRun: "r2" });
    writeFileSync(join(dir, "refund.ts"), "export const refund = 1;\n");
    git("commit", "-qam", "改退款\n\nOmem-Task: T1");
    await settleCodingRound(app, r.id, "r2", worktrees, 2);
    const mine = (await listTasks(app, r.id))[0].commits["shop-api"];
    expect(mine).toHaveLength(1);
    expect(git("log", "--format=%s", "-n", "1", mine[0]).trim()).toBe("改退款");
    // After a round that failed, uncommitted changes are its unfinished work: left as they are.
    writeFileSync(join(dir, "refund.ts"), "export const refund = 2;\n");
    expect(await recordOutsideChanges(app, r.id, "r3", worktrees, identity, { captureOwnerEdits: false, round: 3 })).toBeNull();
    expect(git("status", "--porcelain").trim()).toBe("M refund.ts");
    app.db.close();
  });

  it("makes force-added ignored files and a check still failing at the end tasks of the host, again only when a done one did not hold", async () => {
    const app = await testApp();
    const dir = mkdtempSync(join(tmpdir(), "omem-host-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, ".gitignore"), "gen/\n");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const base = git("rev-parse", "HEAD").trim();
    mkdirSync(join(dir, "gen"));
    writeFileSync(join(dir, "gen", "client.ts"), "export const listRefunds = () => [];\n");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 1;\n");
    git("add", "-f", "gen/client.ts", "refund.ts");
    git("commit", "-q", "-m", "refund, with the generated client");
    const wt = { space: "shop-api", path: dir, branch: "main", base, start: base, commits: true };
    expect(ignoredAdded(wt)).toEqual([{ pattern: "gen/", files: 1, example: "gen/client.ts" }]);
    await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
    try {
      const r = await createRun(app, { kind: "code", spaceId: "shop-api", title: "退款", input: { task: "退款只按未发货的行计算", repos: ["shop-api"], taskMode: true }, userId: OWNER });
      await run(app.db, "update runs set status = 'running' where id = ?", r.id);
      const repo = { space: "shop-api", diffStat: "", diffBytes: 0, check: { command: "npm test", code: 1, output: "1 failed: refund.test.ts" } };
      await setRunOutput(app, r.id, { worktrees: [wt], repos: [{ ...repo, ignored: ignoredAdded(wt) }] });
      const review = () => taskReview(app, r.id, { runId: r.id, signal: new AbortController().signal, event: (type, data) => dbLater(() => addRunEvent(app, r.id, type, data)) });
      const states = async () => (await listTasks(app, r.id)).map((t) => [t.title, t.state]);
      // Nothing else to do: not approved with a red check, and the generated client goes back.
      expect((await review()).verdict).not.toBe("approved");
      expect(await states()).toEqual([["撤回提交了的被忽略文件", "todo"], ["检查没通过", "todo"]]);
      expect((await listTasks(app, r.id))[0].doneWhen).toContain("`gen/`：1 个文件（如 `gen/client.ts`）");
      expect((await listTasks(app, r.id))[1].doneWhen).toContain("1 failed: refund.test.ts");
      // Still open: not added twice.
      await review();
      expect(await states()).toHaveLength(2);
      // The coder said done but the check still fails; it hands that to the owner the next time.
      for (const t of await listTasks(app, r.id)) await updateTask(app, r.id, t.seq, { state: "done" });
      await setRunOutput(app, r.id, { repos: [repo] });
      await review();
      expect(await states()).toEqual([["撤回提交了的被忽略文件", "done"], ["检查没通过", "done"], ["检查没通过", "todo"]]);
      await updateTask(app, r.id, 3, { state: "owner", question: "测试环境连不上，先不管？" });
      expect((await review()).verdict).toBe("awaiting-owner");
      expect(await states()).toHaveLength(3);
    } finally {
      // The owner's card is shown after an import or two; let it land before the database closes.
      await new Promise((resolve) => setTimeout(resolve, 100));
      app.db.close();
    }
  });
});
