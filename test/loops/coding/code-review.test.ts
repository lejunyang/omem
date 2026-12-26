import { work } from "./code-loop-fixture.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { auditLog, saveRole } from "../../../src/kernel/identity/permissions.ts";
import { answerAsk, createAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { codeChainFor, trySettleCodeChain } from "../../../src/loops/coding/tasks/code-chain.ts";
import { worktreesOf } from "../../../src/loops/coding/code.ts";
import { addTask, lastRound, listCheckpoints, listTasks, setWorkState, updateTask, waitingText, workState } from "../../../src/loops/coding/tasks/code-tasks.ts";
import { settleTask, taskReview } from "../../../src/loops/coding/code-loop.ts";
import * as agentTools from "../../../src/agents/tools.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { recordReview, roundFindings } from "../../../src/loops/coding/review/review.ts";
import { addRunEvent, createRun, runUser, getRun, runEvents, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { all, run, dbLater } from "../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { createUser, addMember, OWNER } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

describe("a delegation driven by tasks", () => {

  it("hands a dispute the check still insists on to review-lead, and to the owner after a ruling", async () => {
    const app = await testApp();
    app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "tasks" }, idleTimeoutMs: 60000 });
    app.config.agents.default = "fake";
    const dir = mkdtempSync(join(tmpdir(), "omem-dispute-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const base = git("rev-parse", "HEAD").trim();
    await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const r = await createRun(app, { kind: "code", spaceId: "shop-api", title: "退款", input: { task: "退款只按未发货的行计算", repos: ["shop-api"], taskMode: true }, userId: OWNER });
      await run(app.db, "update runs set status = 'running' where id = ?", r.id);
      await setRunOutput(app, r.id, { worktrees: [{ space: "shop-api", path: dir, branch: "main", base, start: base, commits: true }], repos: [{ space: "shop-api", diffStat: "", diffBytes: 0, check: null }] });
      await recordReview(app, { codeRunId: r.id, round: 1, check: "reviewer", verdict: "changes_requested", summary: "", findings: [
        { severity: "major", title: "已发货的行也算进了退款", detail: "", suggestion: "过滤已发货的行", evidence: [], confidence: "high" },
        { severity: "minor", title: "空订单会报错", detail: "", suggestion: "判空", evidence: [], confidence: "medium" },
      ] });
      const [f1, f2] = await roundFindings(app, r.id, 1);
      const { taskForFinding } = await import("../../../src/loops/coding/tasks/code-tasks.ts");
      const t1 = await taskForFinding(app, r.id, f1, "review-lead");
      const t2 = await taskForFinding(app, r.id, f2, "review-lead");
      const coding = (seq: number) => updateTask(app, r.id, seq, { state: "coding", coderRun: r.id });
      const ctx: ToolContext = { userId: "owner", app, runId: r.id, spaceId: "shop-api", spaces: null, tools: null, actor: "agent", role: "coder" } as ToolContext;
      const dispute = (seq: number, reason: string) => callTool(ctx, "report_task", { task: `T${seq}`, kind: "disputed", reason });
      const { recordVerification } = await import("../../../src/loops/coding/code-loop.ts");

      // First objection: back to the check that raised it, which insists.
      for (const t of [t1, t2]) await coding(t.seq);
      expect((await dispute(t1.seq, "需求里已发货的行也要退")).text).toContain("交给 reviewer");
      await dispute(t2.seq, "空订单在上游就被拦了");
      expect((await listTasks(app, r.id)).map((t) => t.state)).toEqual(["verify", "verify"]);
      await recordVerification(app, r.id, "reviewer", [{ task: t1.seq, verdict: "not_fixed", note: "需求第 3 条写明已发货的行不退" }, { task: t2.seq, verdict: "not_fixed", note: "上游拦不住批量导入" }]);
      // Objecting again after it insisted: review-lead rules, at the end of the round.
      for (const t of [t1, t2]) await coding(t.seq);
      expect((await dispute(t1.seq, "我还是认为已发货的行要退")).text).toContain("评审负责人裁决");
      await dispute(t2.seq, "批量导入也走同一个校验");
      expect((await listTasks(app, r.id)).map((t) => t.state)).toEqual(["disputed", "disputed"]);
      const out = await taskReview(app, r.id, { runId: r.id, signal: new AbortController().signal, event: (type, data) => dbLater(() => addRunEvent(app, r.id, type, data)) });
      expect(out.verdict).toBe("continuing");
      const [a, b] = await listTasks(app, r.id);
      expect(a).toMatchObject({ state: "todo" });
      expect(a.notes.at(-1)).toMatchObject({ by: "review-lead", kind: "lead" });
      expect(a.notes.at(-1)!.text).toContain("照评审的意见改");
      expect(b.state).toBe("wontdo");
      expect((await roundFindings(app, r.id, 1)).find((f) => f.id === f2.id)!.state).toBe("rejected");
      // After a ruling, objecting once more goes to the owner.
      await run(app.db, "update runs set status = 'running' where id = ?", r.id);
      await coding(a.seq);
      expect((await dispute(a.seq, "还是不同意")).text).toContain("交给本人");
      expect((await listTasks(app, r.id))[0]).toMatchObject({ state: "owner", options: ["照评审的意见改", "不改"] });
    } finally {
      await server.close();
      app.db.close();
    }
  }, 120_000);

  it("merges a finding that restates a task still open into that task, not a second one; a done task's problem back is a new task", async () => {
    const app = await testApp();
    try {
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款只按未发货的行计算", repos: ["personal"], taskMode: true, round: 2 }, userId: OWNER });
      await setRunOutput(app, r.id, { reviewPlan: { checks: ["review-business"], maxRounds: 6, metrics: {}, reasons: [] } });
      await recordReview(app, { codeRunId: r.id, round: 1, check: "review-business", verdict: "approved", summary: "", findings: [
        { severity: "minor", title: "存量订单保存时沿用旧模板", detail: "", suggestion: "请本人定口径", evidence: [], confidence: "high" },
        { severity: "major", title: "空订单会报错", detail: "", suggestion: "判空", evidence: [], confidence: "high" },
      ] });
      const { taskForFinding } = await import("../../../src/loops/coding/tasks/code-tasks.ts");
      const [o1, o2] = await roundFindings(app, r.id, 1);
      const owner = await taskForFinding(app, r.id, o1, "review-lead", { question: "保存时用哪个模板？", options: ["沿用旧模板", "用当前模板"] });
      const done = await updateTask(app, r.id, (await taskForFinding(app, r.id, o2, "review-lead")).seq, { state: "done" });
      // The next stage: the check raises the owner's question again, and the empty order once more.
      await recordReview(app, { codeRunId: r.id, round: 2, check: "review-business", verdict: "approved", summary: "", findings: [
        { severity: "minor", title: "【待本人决定·T1】存量订单保存时沿用旧模板", detail: "", suggestion: "", evidence: [], confidence: "high" },
        { severity: "major", title: "T2 没改好：空订单还会报错", detail: "", suggestion: "判空", evidence: [], confidence: "high" },
      ] });
      const [again, back] = await roundFindings(app, r.id, 2);
      const ctx = { userId: "owner", app, runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "review-lead" } as ToolContext;
      const rule = (rulings: unknown[]) => callTool(ctx, "rule_review", { rulings, verdict: "revise", summary: "合并重复的问题" });
      const refused = await rule([{ id: back.id, decision: "merge", task: `T${done.seq}` }]);
      expect(refused).toMatchObject({ isError: true });
      expect(refused.text).toContain("已完成");
      expect((await rule([{ id: again.id, decision: "merge", task: `T${owner.seq}` }, { id: back.id, decision: "accept", note: "T2 没改好" }])).isError).toBe(false);
      expect((await listTasks(app, r.id)).find((t) => t.seq === owner.seq)!.origin.findings).toEqual([o1.id, again.id]);
      expect((await roundFindings(app, r.id, 2)).find((f) => f.id === again.id)).toMatchObject({ state: "merged", merged_into: null, task_id: owner.id });
      // The review page shows which task a finding is on.
      const { reviewsOf } = await import("../../../src/loops/coding/review/review.ts");
      expect((await reviewsOf(app, [r.id])).flatMap((x) => x.findings).find((f) => f.id === again.id)).toMatchObject({ task_seq: owner.seq });
      // What checks and review-lead read lists the tasks so far.
      const { taskList } = await import("../../../src/loops/coding/tasks/code-tasks.ts");
      expect(await taskList(app, r.id)).toBe("- T1 [等你决定] 存量订单保存时沿用旧模板\n- T2 [已完成] 空订单会报错");
    } finally {
      app.db.close();
    }
  });

  it("sets aside what the current use never meets, and hands a part fixed over and over to the assistant", async () => {
    const app = await testApp();
    try {
      const t = await createThread(app, { channel: "web", spaceId: "personal", userId: OWNER });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "交办", input: { conversationId: t.id } });
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款只按未发货的行计算", repos: ["personal"], taskMode: true, round: 2 }, parentId: ask.id, userId: OWNER });
      await codeChainFor(app, r);
      await setRunOutput(app, r.id, { reviewPlan: { checks: ["reviewer"], maxRounds: 6, metrics: {}, reasons: [] } });
      const t1 = await addTask(app, r.id, { title: "退款按行计算", kind: "build", state: "done" }, "coder");
      const t2 = await addTask(app, r.id, { title: "T1 没改好：空订单", kind: "fix", state: "done", origin: { follows: t1.seq } }, "review-lead");
      const t3 = await addTask(app, r.id, { title: "T2 改出新问题：空行", kind: "fix", state: "done", origin: { follows: t2.seq } }, "review-lead");
      await recordReview(app, { codeRunId: r.id, round: 2, check: "reviewer", verdict: "changes_requested", summary: "", findings: [
        { severity: "blocker", title: "两个客户端同时复用请求 ID 时会重复执行", detail: "", suggestion: "加在途表", evidence: [], confidence: "high" },
        { severity: "major", title: "T3 没改好：空行时金额为负", detail: "", suggestion: "判空", evidence: [], confidence: "high" },
        { severity: "minor", title: "金额舍入错了一分", detail: "", suggestion: "四舍五入到分", evidence: [], confidence: "high" },
      ] });
      const [race, again, cent] = await roundFindings(app, r.id, 2);
      const ctx = { userId: "owner", app, runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "review-lead" } as ToolContext;
      const rule = (rulings: unknown[]) => callTool(ctx, "rule_review", { rulings, verdict: "revise", summary: "只改需求要的" });
      expect((await rule([{ id: race.id, decision: "defer" }])).text).toContain("以后再做要写");
      expect((await rule([{ id: race.id, decision: "defer", note: "只有一个调用方，碰不到" }, { id: again.id, decision: "accept", follows: `T${t3.seq}` }, { id: cent.id, decision: "accept" }])).isError).toBe(false);
      const { tasksFromRuling, followDepth, isLater, taskList } = await import("../../../src/loops/coding/tasks/code-tasks.ts");
      const made = await tasksFromRuling(app, r.id, await roundFindings(app, r.id, 2), { ...((await getRun(app, r.id)).output.reviewLeadDraft as object), by: "lead" } as never);
      const by = (f: { id: number }) => made.find((t) => t.origin.findings?.includes(f.id))!;
      // Real but out of today's use: set aside, in view, not to do.
      expect(isLater(by(race))).toBe(true);
      expect(by(race).answer).toBe("只有一个调用方，碰不到");
      // A fourth layer on the same spot: the assistant decides whether it is worth more rounds.
      expect(await followDepth(app, r.id, by(again).seq)).toBe(3);
      expect(by(again)).toMatchObject({ state: "assistant", origin: { follows: t3.seq } });
      expect(by(again).question).toContain(`T${t1.seq} → T${t2.seq} → T${t3.seq} → T${by(again).seq}`);
      // What the use does meet is fixed, whatever its severity.
      expect(by(cent).state).toBe("todo");
      expect(await taskList(app, r.id)).toContain(`[以后再做] 两个客户端同时复用请求 ID 时会重复执行`);
      expect(await waitingText(app, r.id)).toContain("记成以后再做的（1 项");
      // The assistant may set a review fix aside too, never the requirement's own task on its own.
      expect(await settleTask(app, r.id, by(cent).seq, { action: "later", text: "和需求无关", ownerWords: false }, "assistant")).toBeNull();
      expect(isLater((await listTasks(app, r.id)).find((t) => t.seq === by(cent).seq)!)).toBe(true);
      const own = await addTask(app, r.id, { title: "退款单号", kind: "build" }, "coder");
      await expect(() => settleTask(app, r.id, own.seq, { action: "later", text: "先不做", ownerWords: false }, "assistant")).rejects.toThrow("只有本人");
    } finally {
      app.db.close();
    }
  });

  it("refuses a finding or change point whose text cites a source that does not exist", async () => {
    const app = await testApp();
    try {
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "主页模板", input: { task: "切换模板", repos: ["personal"], taskMode: true, round: 1 }, userId: OWNER });
      await setRunOutput(app, r.id, { reviewPlan: { checks: ["review-business"], maxRounds: 6, metrics: {}, reasons: [] } });
      await run(app.db, "insert into sources(id, space_id, kind, uri, title, text, hash, captured_at, updated_at) values('s0prdaaaabbbbccccdddd', 'personal', 'doc', 'prd', '应用模版 PRD', '', 'h', '2026-11-05', '2026-11-05')");
      const ctx = { userId: "owner", app, runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "review-business" } as ToolContext;
      const finding = (detail: string) => ({ severity: "major", title: "往返切换后未提交内容被带回", detail, suggestion: "切换时丢弃草稿" });
      // Three characters dropped from the middle of the id, as a model did.
      const bad = await callTool(ctx, "submit_review", { verdict: "changes_requested", summary: "有问题", findings: [finding("PRD 要求未提交内容不保留 [PRD](src:s0prdaaaacccdddd#L156-L156)")] });
      expect(bad).toMatchObject({ isError: true });
      expect(bad.text).toContain("src:s0prdaaaacccdddd");
      expect((await callTool(ctx, "submit_review", { verdict: "changes_requested", summary: "有问题", findings: [finding("PRD 要求未提交内容不保留 [PRD](src:s0prdaaaabbbbccccdddd#L156-L156)")] })).isError).toBe(false);
      const point = await callTool(ctx, "submit_change_points", { change_points: [{ id: "C1", title: "切换模板", status: "partial", requirement: "见 [PRD](src:s0prdaaaacccdddd#L1)" }] });
      expect(point.text).toContain("src:s0prdaaaacccdddd");
    } finally {
      app.db.close();
    }
  });

  it("stops for the assistant when reviews only polish after the requirement is done, and lets the owner set the rest aside", async () => {
    const app = await testApp();
    try {
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款只按未发货的行计算", repos: ["personal"], taskMode: true, round: 3 }, userId: OWNER });
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      await addTask(app, r.id, { title: "退款按行计算", kind: "build", state: "done" }, "coder");
      await addTask(app, r.id, { title: "并发复用请求 ID", kind: "fix" }, "review-lead");
      // Done at the second stage review; three more that each found something: it stops.
      await setWorkState(app, r.id, { budget: 12, until: 12, stages: [0, 1, 2, 1, 3], deliverableAt: 1, stageAt: 0 });
      const rc = { runId: r.id, signal: new AbortController().signal, event: () => {} } as never;
      expect((await taskReview(app, r.id, rc)).verdict).toBe("paused");
      expect(await workState(app, r.id)).toMatchObject({ paused: "polishing", polishAt: 4 });
      // The owner sets the rest aside (the card offered at the deliverable point): it comes to its usual confirm.
      const card = await createAsk(app, { runId: r.id, userId: OWNER, question: "需求做完了", options: [{ label: "先推送验证" }, { label: "剩下的以后再做" }], context: { handler: "work-deliver", rootId: r.id } });
      await answerAsk(app, card.id, { choice: 1, by: OWNER });
      await new Promise((resolve) => setTimeout(resolve, 50));
      const { isLater } = await import("../../../src/loops/coding/tasks/code-tasks.ts");
      expect((await listTasks(app, r.id)).filter(isLater).map((x) => x.title)).toEqual(["并发复用请求 ID"]);
      expect((await workState(app, r.id)).paused).toBeNull();
      expect((await lastRound(app, r.id)).output.verdict).toBe("approved");
      expect((await listAsks(app, { status: "pending" })).some((a) => a.handler === "review-done")).toBe(true);
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 100));
      app.db.close();
    }
  });

  it("counts reviews that only polish from when the requirement, as the owner left it, was done", async () => {
    const app = await testApp();
    try {
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款只按未发货的行计算", repos: ["personal"], taskMode: true, round: 6 }, userId: OWNER });
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      await addTask(app, r.id, { title: "退款按行计算", kind: "build", state: "done" }, "coder");
      await addTask(app, r.id, { title: "并发复用请求 ID", kind: "fix" }, "review-lead");
      const { deliverableStage } = await import("../../../src/loops/coding/tasks/code-tasks.ts");
      expect(await deliverableStage(app, r.id, 1, false)).toBeNull();
      expect(await deliverableStage(app, r.id, 1, true)).toBe(1);
      await setWorkState(app, r.id, { deliverableAt: 1 });
      expect(await deliverableStage(app, r.id, 4, false)).toBe(1);
      // The owner adds to the requirement: not deliverable again until that is done too.
      const more = await addTask(app, r.id, { title: "退款单号", kind: "owner" }, OWNER);
      expect(await deliverableStage(app, r.id, 5, true)).toBeNull();
      await updateTask(app, r.id, more.seq, { state: "done" });
      await setWorkState(app, r.id, { deliverableAt: null });
      expect(await deliverableStage(app, r.id, 6, true)).toBe(6);
      // A polishing stop at stage 4, the requirement grown and done at 6: one review since, not four.
      await setWorkState(app, r.id, { budget: 12, until: 12, stages: [0, 1, 2, 1, 3, 2, 1, 1], deliverableAt: 6, polishAt: 4, stageAt: 0 });
      const rc = { runId: r.id, signal: new AbortController().signal, event: () => {} } as never;
      await taskReview(app, r.id, rc);
      expect((await workState(app, r.id)).paused).not.toBe("polishing");
      expect((await getRun(app, r.id)).output.reviewStop).not.toBe("polishing");
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 100));
      app.db.close();
    }
  });

  it("comes to its confirm when the assistant sets aside the last fixes of a paused delegation, and closes the push-first card", async () => {
    const app = await testApp();
    try {
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款只按未发货的行计算", repos: ["personal"], taskMode: true, round: 3 }, userId: OWNER });
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      await addTask(app, r.id, { title: "退款按行计算", kind: "build", state: "done" }, "coder");
      const fix = await addTask(app, r.id, { title: "并发复用请求 ID", kind: "fix" }, "review-lead");
      const offered = await createAsk(app, { runId: r.id, userId: OWNER, question: "需求做完了", options: [{ label: "剩下的以后再做" }], context: { handler: "work-deliver", rootId: r.id } });
      await setWorkState(app, r.id, { budget: 12, until: 12, stages: [0, 1, 2, 1, 3], deliverableAt: 1, stageAt: 0, deliverAsk: offered.id });
      const rc = { runId: r.id, signal: new AbortController().signal, event: () => {} } as never;
      expect((await taskReview(app, r.id, rc)).verdict).toBe("paused");
      // The assistant judges the rest not worth this change: nothing is left to code, the pause does not hold the confirm back.
      expect(await settleTask(app, r.id, fix.seq, { action: "later", text: "只有一个调用方，碰不到", ownerWords: false }, "assistant")).toBeNull();
      expect((await workState(app, r.id)).paused).toBeNull();
      expect((await lastRound(app, r.id)).output.verdict).toBe("approved");
      const asks = await listAsks(app, {});
      expect(asks.find((a) => a.id === offered.id)?.status).toBe("cancelled");
      expect(asks.some((a) => a.handler === "review-done" && a.status === "pending")).toBe(true);
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 100));
      app.db.close();
    }
  });

  it("takes back a deferral when review-lead rules the finding again", async () => {
    const app = await testApp();
    try {
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款", repos: ["personal"], taskMode: true, round: 2 }, userId: OWNER });
      await setRunOutput(app, r.id, { reviewPlan: { checks: ["reviewer"], maxRounds: 6, metrics: {}, reasons: [] } });
      await recordReview(app, { codeRunId: r.id, round: 2, check: "reviewer", verdict: "changes_requested", summary: "", findings: [
        { severity: "major", title: "空订单退款为负", detail: "", suggestion: "判空", evidence: [], confidence: "high" },
      ] });
      const [f] = await roundFindings(app, r.id, 2);
      const ctx = { userId: "owner", app, runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "review-lead" } as ToolContext;
      const rule = (decision: string, note: string, more = {}) => callTool(ctx, "rule_review", { rulings: [{ id: f.id, decision, note }], verdict: "revise", summary: "改", ...more });
      // No design to hold the code against: the ruling stands without that part.
      expect(await rule("defer", "以为碰不到", { decisions: [{ id: "D1", done: "yes" }] })).toMatchObject({ isError: false, text: expect.stringContaining("decisions 没有记") });
      expect((await rule("accept", "订单列表里就有空订单")).isError).toBe(false);
      const { tasksFromRuling, isLater } = await import("../../../src/loops/coding/tasks/code-tasks.ts");
      const [t] = await tasksFromRuling(app, r.id, await roundFindings(app, r.id, 2), { ...((await getRun(app, r.id)).output.reviewLeadDraft as object), by: "lead" } as never);
      expect(isLater(t)).toBe(false);
      expect(t.state).toBe("todo");
    } finally {
      app.db.close();
    }
  });

  it("reports to the conversation the owner last steered the delegation from, not the one it was asked in", async () => {
    const app = await testApp();
    try {
      const first = await createThread(app, { channel: "web", spaceId: "personal", userId: OWNER });
      const later = await createThread(app, { channel: "web", spaceId: "personal", userId: OWNER });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "交办", input: { conversationId: first.id } });
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款", repos: ["personal"], taskMode: true, round: 1 }, parentId: ask.id, userId: OWNER });
      await codeChainFor(app, r);
      await run(app.db, "update runs set status = 'running' where id = ?", r.id);
      // A turn the owner did not speak in (a handoff queued in the first topic) moves nothing.
      const handoff0 = await createRun(app, { kind: "ask", spaceId: "personal", title: "交给助手", input: { conversationId: later.id, handoff: { kind: "code", runId: r.id } }, userId: OWNER });
      const quiet = { app, runId: handoff0.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: OWNER } as ToolContext;
      expect((await callTool(quiet, "continue_code_run", { run_id: r.id, when: "now", task: "提醒一下" })).text).not.toContain("之后这次交办的结果");
      // The owner, in a later topic, adds to the delegation.
      await run(app.db, "insert into messages(id,conversation_id,role,text,meta,created_at) values('m_owner_later', ?, 'user', '金额字段改成分', '{}', ?)", later.id, new Date().toISOString());
      const turn = await createRun(app, { kind: "ask", spaceId: "personal", title: "补充", input: { conversationId: later.id, messageIds: ["m_owner_later"] }, userId: OWNER });
      const ctx = { app, runId: turn.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: OWNER } as ToolContext;
      const res = await callTool(ctx, "continue_code_run", { run_id: r.id, when: "now", task: "金额字段改成分" });
      expect(res.text).toContain("之后这次交办的结果");
      // Said again from there: no second note.
      expect((await callTool(ctx, "continue_code_run", { run_id: r.id, when: "now", task: "再补一句" })).text).not.toContain("之后这次交办的结果");
      // A handoff run still queued in the first topic does not take the reports back there.
      const stale = await createRun(app, { kind: "ask", spaceId: "personal", title: "交给助手", input: { conversationId: first.id, handoff: { kind: "code", runId: r.id } }, userId: OWNER });
      await callTool({ ...ctx, runId: stale.id } as ToolContext, "continue_code_run", { run_id: r.id, when: "now", task: "按原需求" });
      // A question for the owner, the round's result and the assistant's turn all go to the later topic.
      const q = await addTask(app, r.id, { title: "保存时用哪个模板", kind: "fix", state: "assistant", question: "评审负责人没有裁决" }, "review-lead");
      await settleTask(app, r.id, q.seq, { action: "owner", text: "是业务口径", ownerWords: false, question: "用哪个模板？", options: ["旧模板", "新模板"] }, "assistant");
      await setRunOutput(app, r.id, { verdict: "awaiting-owner", reviewStop: "owner" });
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      await trySettleCodeChain(app, r.id);
      const card = (await listAsks(app, { status: "pending" })).find((a) => a.handler === "code-task")!;
      expect(card.conversationId).toBe(later.id);
      const result = await all<{ conversation_id: string }>(app.db, "select conversation_id from messages where run_id = ? and json_extract(meta, '$.codeResult') is not null", r.id);
      expect(result.map((m) => m.conversation_id)).toEqual([later.id]);
      const handoff = (await all<{ input: string }>(app.db, "select input from runs where kind = 'ask' and json_extract(input, '$.handoff.workId') = ?", r.id)).map((x) => JSON.parse(x.input).conversationId);
      expect(handoff).toEqual([later.id]);
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 100));
      app.db.close();
    }
  });

  it("carries what a confirmed delegation left into the next one on its branch, once", async () => {
    const app = await testApp();
    try {
      const old = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款", repos: ["personal"], taskMode: true }, userId: OWNER });
      await addTask(app, old.id, { title: "退款按行计算", kind: "build", state: "done" }, "coder");
      const open = await addTask(app, old.id, { title: "金额舍入错了一分", kind: "fix", doneWhen: "四舍五入到分" }, "review-lead");
      const { carryTasks, deferTask, isLater } = await import("../../../src/loops/coding/tasks/code-tasks.ts");
      await deferTask(app, old.id, (await addTask(app, old.id, { title: "并发复用请求 ID", kind: "fix" }, "review-lead")).seq, "只有一个调用方", { by: "review-lead", kind: "lead", text: "以后再做" });
      const next = await createRun(app, { kind: "code", spaceId: "personal", title: "接着改", input: { task: "加退款单号", repos: ["personal"], taskMode: true }, userId: OWNER });
      const c = await carryTasks(app, next.id, [old.id]);
      expect(c.todo.map((x) => [x.title, x.state])).toEqual([["金额舍入错了一分", "todo"]]);
      expect(c.todo[0].doneWhen).toContain("四舍五入到分");
      expect(c.todo[0].origin.carried).toEqual({ work: old.id, seq: open.seq });
      expect(c.later.map((x) => [x.title, isLater(x), x.answer])).toEqual([["并发复用请求 ID", true, "只有一个调用方"]]);
      expect((await listTasks(app, old.id)).find((x) => x.seq === open.seq)!.notes.at(-1)!.text).toBe(`接到交办 ${next.id} 的 T${c.todo[0].seq}`);
      // A third delegation does not take them again.
      const third = await createRun(app, { kind: "code", spaceId: "personal", title: "再改", input: { task: "x", repos: ["personal"], taskMode: true }, userId: OWNER });
      expect(await carryTasks(app, third.id, [old.id])).toEqual({ todo: [], later: [] });
      // One that waited on the owner there: delegated by the assistant, it goes to the assistant first, and the old card lapses.
      const { setWorkState } = await import("../../../src/loops/coding/tasks/code-tasks.ts");
      const { createAsk, getAsk } = await import("../../../src/kernel/asks/asks.ts");
      const asked = await addTask(app, third.id, { title: "证据挂回事项", kind: "build", state: "owner", question: "编码 Agent 没有 write_file", options: ["补开"] }, "coder");
      const card = await createAsk(app, { userId: "owner", runId: third.id, conversationId: null, question: "要补开吗", options: [{ label: "补开" }] });
      await setWorkState(app, third.id, { asks: { [String(asked.seq)]: card.id } });
      const fourth = await createRun(app, { kind: "code", spaceId: "personal", title: "第四次", input: { task: "y", repos: ["personal"], taskMode: true }, userId: OWNER });
      const moved = (await carryTasks(app, fourth.id, [third.id], { viaAssistant: true })).todo;
      expect(moved.map((x) => [x.title, x.state])).toEqual([["证据挂回事项", "assistant"]]);
      expect(moved[0].question).toContain("没有 write_file");
      expect(await getAsk(app, card.id)).toMatchObject({ status: "cancelled", lapsed: expect.stringContaining(fourth.id) });
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 100));
      app.db.close();
    }
  });

  it.each([OWNER, "member-a"])("as %s lets the coder hand groups of tasks to helpers coding beside it, and merges what they commit", async (userId) => {
    const app = await testApp();
    app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "tasks", FAKE_PARALLEL: "1", ...(userId === OWNER ? { FAKE_HELPER_ASKS: "1" } : {}) }, idleTimeoutMs: 60000 });
    app.config.agents.default = "fake";
    const dir = mkdtempSync(join(tmpdir(), "omem-parallel-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
    await updateSpace(app, "shop-api", { settings: { setupCommand: "echo setup", checkCommand: "echo check" } });
    if (userId !== OWNER) {
      const role = await saveRole(app, { name: "交办开发者", scope: "global", permissions: ["code.delegate"] });
      await createUser(app, { id: userId, name: "成员 A", role: role.id });
      await addMember(app, "shop-api", userId, "manager");
    }
    const issued = vi.spyOn(agentTools, "issueToolToken");
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const t = await createThread(app, { channel: "web", spaceId: "shop-api", userId });
      const ask = await createRun(app, { kind: "ask", spaceId: "shop-api", title: "交办", userId, input: { conversationId: t.id } });
      const r1 = await createRun(app, { userId: await runUser(app, ask.id), kind: "code", spaceId: "shop-api", title: "退款", input: { task: "退款三件事", repos: ["shop-api"], taskMode: true }, parentId: ask.id });
      await codeChainFor(app, r1);
      await work(app, r1.id);
      for (const operation of ["setup", "check"]) {
        const detail = { userId, executor: "host", workId: r1.id, runId: r1.id, space: "shop-api", operation };
        expect(await auditLog(app)).toContainEqual(expect.objectContaining({ actor: "host", action: `code.${operation}`, target: r1.id, detail }));
        expect(await runEvents(app, r1.id)).toContainEqual(expect.objectContaining({ type: "status", data: expect.objectContaining(detail) }));
      }
      // Three tasks, each done once, by the lead (T1) or a helper (T2, T3), each with its own commit on the work branch.
      const tasks = (await listTasks(app, r1.id)).slice(0, 3);
      expect(tasks.map((x) => x.title)).toEqual(["退款只算未发货的行", "运费按比例退", "补退款说明"]);
      expect(tasks.map((x) => x.state)).toEqual(["done", "done", "done"]);
      const wt = (await worktreesOf(app, r1.id))[0];
      for (const x of tasks) {
        expect(x.commits["shop-api"]).toHaveLength(1);
        expect(execFileSync("git", ["log", "--format=%B", "-n", "1", x.commits["shop-api"][0]], { cwd: wt.path, encoding: "utf8" })).toContain(`Omem-Task: T${x.seq}`);
      }
      // The helpers' runs are children of the round; their workspaces are given back.
      const helpers = app.db.prepare("select id, status, input from runs where parent_id = ? and kind = 'agent' and json_extract(input, '$.helperOf') is not null order by created_at").all(r1.id) as { id: string; status: string; input: string }[];
      expect(helpers.map((h) => [h.status, JSON.parse(h.input).tasks])).toEqual([["done", [2]], ["done", [3]]]);
      for (const h of helpers) {
        const detail = { userId, executor: "host", workId: r1.id, roundId: r1.id, runId: h.id, space: "shop-api", operation: "setup" };
        expect(await auditLog(app)).toContainEqual(expect.objectContaining({ target: h.id, action: "code.setup", detail }));
        expect(await runEvents(app, h.id)).toContainEqual(expect.objectContaining({ type: "status", data: expect.objectContaining(detail) }));
      }
      const tokens = issued.mock.calls.map(([ctx]) => ctx).filter(ctx => [r1.id, ...helpers.map(h => h.id)].includes(ctx.runId!));
      for (const id of [r1.id, ...helpers.map(h => h.id)]) expect(tokens.some(ctx => ctx.runId === id && ctx.role === "coder")).toBe(true);
      expect(tokens.map(ctx => ctx.role)).toEqual(expect.arrayContaining(["review-lead", "review-business", "reviewer"]));
      expect(tokens.every(ctx => ctx.userId === userId)).toBe(true);
      expect(tasks[1].coderRun).toBe(helpers[0].id);
      for (const h of helpers) expect(existsSync(join(app.runsDir, h.id, "work", "shop-api"))).toBe(false);
      // All three edits of the same spot are there, the conflicts resolved by the lead.
      const merged = readFileSync(join(wt.path, "refund.ts"), "utf8");
      expect(merged).not.toMatch(/^[<=>]{7}/m);
      for (const n of [1, 2, 3]) expect(merged).toContain(`export const t${n} =`);
      const events = (app.db.prepare("select data from run_events where run_id = ? and type = 'status'").all(r1.id) as { data: string }[]).map((e) => JSON.parse(e.data).text as string);
      expect(events.some((e) => e.startsWith("已合并编码助手 1"))).toBe(true);
      expect(events.some((e) => e.startsWith("已合并编码助手 2"))).toBe(true);
      // A helper that stopped at “shall I go ahead?” was told to go on in the same session.
      if (userId === OWNER) for (const h of helpers) {
        const said = (app.db.prepare("select data from run_events where run_id = ? and type = 'status'").all(h.id) as { data: string }[]).map((e) => JSON.parse(e.data).text as string);
        expect(said.some((e) => e.includes("让它在同一会话里接着做"))).toBe(true);
      }
    } finally {
      issued.mockRestore();
      await server.close();
      app.db.close();
    }
  }, 180_000);

  it("verifies a round's tasks while it codes, and lets another model look at the stage again beside the fixes", async () => {
    const app = await testApp();
    const fake = (id: string) => ({ id, name: id, transport: "acp" as const, command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "tasks", FAKE_OVERLAP: "1", FAKE_LOOK_DELAY: "2500" }, idleTimeoutMs: 60000 });
    app.config.agents.profiles.push(fake("fake"), fake("fake2"));
    app.config.agents.default = "fake";
    app.config.review.rotation = [{ profile: "fake2" }];
    const dir = mkdtempSync(join(tmpdir(), "omem-overlap-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" });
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

      // Round 1: the stage review asks another model to look at the business side again.
      const one = await work(app, r1.id);
      expect(one.verdict).toBe("continuing");
      expect((await workState(app, r1.id)).look?.checks.map((c) => c.name)).toEqual(["review-business"]);
      expect((await workState(app, r1.id)).lookAI).toEqual({ "review-business": { profile: "fake2" } });
      const fix = (await listTasks(app, r1.id)).find((x) => x.title === "已发货行不能退")!;

      // Round 2 codes the fix while the second look runs. The fix is verified as soon as it is
      // finished, is not fixed, comes back and is fixed in the same round; what the second look adds
      // joins this round too.
      const two = await work(app, one.continuedRunId!);
      const r2 = one.continuedRunId!;
      // review-lead's question for the owner waits on the assistant first.
      expect(two.verdict).toBe("awaiting-assistant");
      const task = async (seq: number) => (await listTasks(app, r1.id)).find((x) => x.seq === seq)!;
      expect(await task(fix.seq)).toMatchObject({ state: "done", attempts: 1, coderRun: r2 });
      expect((await task(fix.seq)).commits["shop-api"]).toHaveLength(2);
      expect((await task(fix.seq)).notes.map((n) => n.text)).toEqual(expect.arrayContaining([expect.stringContaining("没改好"), "验证没过，交回这一轮接着改", "验证通过"]));
      const added = (await listTasks(app, r1.id)).find((x) => x.title === "退款要按支付渠道分开算")!;
      expect(added).toMatchObject({ state: "done", verifier: "review-business@复看", coderRun: r2 });
      expect(added.notes.map((n) => n.text)).toContain("复看新发现，交给正在编码的这一轮");
      // Nothing else needed a round of its own: the question for the owner (with the assistant first) is all that is left.
      expect((await lastRound(app, r1.id)).id).toBe(r2);
      expect((await workState(app, r1.id)).look).toBeNull();

      // The second look is recorded apart from the first, on its own model and session.
      const looks = app.db.prepare("select check_name, profile_id from reviews where code_run_id = ? order by created_at").all(r1.id) as { check_name: string; profile_id: string }[];
      expect(looks.find((x) => x.check_name === "review-business")?.profile_id).toBe("fake");
      expect(looks.find((x) => x.check_name === "review-business@复看")?.profile_id).toBe("fake2");
      expect(Object.keys((await workState(app, r1.id)).sessions ?? {})).toEqual(expect.arrayContaining(["review-business", "review-business@复看"]));
      const child = app.db.prepare("select title, status from runs where parent_id = ? and json_extract(input, '$.secondLookOf') is not null").get(r1.id) as { title: string; status: string };
      expect(child).toMatchObject({ status: "done" });
      expect(child.title).toContain("复看：业务（fake2）");
      // The coder heard about both mid-turn, through its tool results.
      const events = (app.db.prepare("select data from run_events where run_id = ? and type = 'status'").all(r2) as { data: string }[]).map((e) => JSON.parse(e.data).text as string);
      expect(events.filter((e) => e === "把评审的反馈交给了编码 Agent").length).toBeGreaterThanOrEqual(1);
    } finally {
      await server.close();
      app.db.close();
    }
  }, 180_000);

  it("turns a delegation started before the task loop task-driven on the owner's next request, its rounds so far one checkpoint", async () => {
    const app = await testApp();
    const dir = mkdtempSync(join(tmpdir(), "omem-convert-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 1;\n");
    git("commit", "-qam", "第 1 轮");
    await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
    try {
      const old = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-api", title: "退款", input: { task: "退款只按未发货的行计算", repos: ["shop-api"] } });
      await setRunOutput(app, old.id, { worktrees: [{ space: "shop-api", path: dir, branch: "main", targetBranch: "main", base, start: base, commits: true }], verdict: "changes-requested" });
      await run(app.db, "update runs set status = 'done' where id = ?", old.id);
      // Asked from a review of the branch it works on: the fix is that delegation's, and it turns too.
      const review = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-api", title: "退款分支评审", input: { branches: { "shop-api": { branch: "main" } }, repos: ["shop-api"] } });
      await run(app.db, "update runs set status = 'done' where id = ?", review.id);
      const { startFix } = await import("../../../src/loops/coding/review/review-fix.ts");
      const next = await startFix(app, review.id, { findingIds: [], text: "看一下 SDK 不支持的字段旧数据会不会保留", review: { checks: ["review-arch"] } }, OWNER);
      expect((await getRun(app, old.id)).input.taskMode).toBe(true);
      expect((await listCheckpoints(app, old.id)).map((c) => [c.seq, c.by, c.heads["shop-api"]])).toEqual([[1, "host", git("rev-parse", "HEAD")]]);
      expect((await listTasks(app, old.id)).map((t) => [t.kind, t.state, t.title])).toEqual([["owner", "todo", "看一下 SDK 不支持的字段旧数据会不会保留"]]);
      expect(next).toMatchObject({ kind: "code", status: "queued" });
      expect(next.input).toMatchObject({ continueFrom: old.id, roundReview: { checks: ["review-arch"] } });
      // Nothing reviewed yet: the first stage review takes the whole change since the start.
      expect((await workState(app, old.id)).stageAt ?? 0).toBe(0);
    } finally {
      app.db.close();
    }
  });

  it("starts a new delegation on the branch a confirmed one landed on, from origin's latest, when asked to change it further", async () => {
    const app = await testApp();
    const dir = mkdtempSync(join(tmpdir(), "omem-after-confirm-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    git("branch", "feature/refund");
    const base = git("rev-parse", "HEAD");
    await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
    try {
      const done = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-api", title: "退款", input: { task: "退款只按未发货的行计算", repos: ["shop-api"], fromBranches: { "shop-api": "feature/refund" }, taskMode: true } });
      await setRunOutput(app, done.id, { worktrees: [{ space: "shop-api", path: join(dir, "gone"), branch: "feature/refund", targetBranch: "feature/refund", base, start: base, commits: true }], appliedAt: new Date().toISOString() });
      await run(app.db, "update runs set status = 'done' where id = ?", done.id);
      const { startFix } = await import("../../../src/loops/coding/review/review-fix.ts");
      const next = await startFix(app, done.id, { findingIds: [], text: "金额字段改成分" }, OWNER);
      expect(next.id).not.toBe(done.id);
      expect(next.title).toBe("接着改：退款");
      expect(next.input).toMatchObject({ repos: ["shop-api"], fromBranches: { "shop-api": "feature/refund" }, sync: { pull: true }, fromReview: done.id, taskMode: true });
      expect(next.input.continueFrom).toBeUndefined();
      expect((await listTasks(app, next.id)).map((t) => t.title)).toEqual(["金额字段改成分"]);
      // Asked again before the new one finishes: it goes on there, not in a third delegation.
      await setRunOutput(app, next.id, { worktrees: [{ space: "shop-api", path: dir, branch: "feature/refund", targetBranch: "feature/refund", base, start: base, commits: true }] });
      await run(app.db, "update runs set status = 'done' where id = ?", next.id);
      const again = await startFix(app, done.id, { findingIds: [], text: "再加个注释" }, OWNER);
      expect(again.input.continueFrom ?? again.id).toBe(next.id);
    } finally {
      app.db.close();
    }
  });
});
