import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { setFindingDecision, setFindingSuggestion } from "../../../../src/loops/coding/review/review-fix.ts";
import { setFindingExternal } from "../../../../src/loops/coding/review/rereview.ts";
import { codeDesigns } from "../../../../src/loops/coding/extension-points.ts";
import { askDone, askRetry } from "../../../../src/loops/coding/review/decisions.ts";
import "../../../../src/kernel/agent/jobs.ts";
import { applyRulings, fixedReviewPlan, matchesReview, recordReview, reviewsOf, roundFindings, validateReviewSettings, type ReviewMetrics } from "../../../../src/loops/coding/review/review.ts";
import { __testHandlers, addRunEvent, createRun, runUser, getRun, reviveReviewedRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { codeChainFor, type CodeChain } from "../../../../src/loops/coding/tasks/code-chain.ts";
import { reviewContext, reviewRound, requestSplit, splitChangePoints, setReviewRetryDelayForTests } from "../../../../src/loops/coding/review/review-chain.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { all, run, dbLater } from "../../../../src/core/db.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { isSourceFile } from "../../../../src/context/sources/chunk.ts";
import { testApp } from "../../../helpers.ts";

const metrics = (m: Partial<ReviewMetrics> = {}): ReviewMetrics => ({ "change.lines": 10, "change.codeLines": 10, "change.files": 1, "change.repos": 1, "change.paths": ["src/a.ts"], "change.checksPassed": true, "task.text": "改一下", ...m });

describe("review plans and checks", () => {
  it("续轮评审分别拿到原始验收要求和本轮任务，首轮不重复", async () => {
    const app = await testApp();
    try {
      const root = await createRun(app, { userId: "owner", kind: "code", title: "改报错", input: { task: "缺参数应返回非零退出码" } });
      const next = await createRun(app, { userId: "owner", kind: "code", title: "补回归", input: { continueFrom: root.id, round: 2, task: "修改项 T2" } });
      expect((await reviewContext(app, root.id)).brief).not.toContain("## 本轮任务");
      expect((await reviewContext(app, next.id)).brief).toContain("## 原始需求\n\n缺参数应返回非零退出码\n\n## 本轮任务\n\n修改项 T2");
    } finally { app.db.close(); }
  });
  it("falls back to the functional check and the checks the owner named, skipping missing ones", async () => {
    const app = await testApp();
    try {
      saveAgentSpec(app, { name: "security-review", description: "只看鉴权和越权", prompt: "评审", tools: ["search"] }, "user");
      app.config.review.checks = { "security-review": { label: "安全", blocks: "major", guide: "", when: { field: "change.paths", op: "contains", value: "auth" } } };
      // A check's own condition is a hint for review-lead, not a rule the fallback follows.
      const plan = fixedReviewPlan(app, metrics({ "change.paths": ["src/auth/login.ts"] }), ["reviewer", "review-business"], { maxRounds: 3, reasons: ["评审负责人没有定评审项"] });
      expect(plan).toMatchObject({ checks: ["reviewer", "review-business"], maxRounds: 3 });
      const missing = fixedReviewPlan(app, metrics(), ["reviewer", "reviewer", "nobody"], { maxRounds: 2, reasons: [] });
      expect(missing.checks).toEqual(["reviewer"]);
      expect(missing.reasons.join()).toContain("nobody");
      expect(fixedReviewPlan(app, metrics(), ["nobody"], { maxRounds: 1, reasons: [] }).checks).toEqual(["reviewer"]);
    } finally { app.db.close(); }
  });

  it("compares numbers only on numeric fields and validates settings before saving", async () => {
    const app = await testApp();
    expect(matchesReview({ all: [{ field: "change.lines", op: "gte", value: 10 }, { not: { field: "change.checksPassed", op: "is", value: false } }] }, metrics())).toBe(true);
    expect(matchesReview({ field: "change.lines", op: "lte", value: 5 }, metrics())).toBe(false);
    // A change that is mostly lock file and fixtures is large by lines, small by code.
    const lockHeavy = metrics({ "change.lines": 5000, "change.codeLines": 40 });
    expect(matchesReview({ field: "change.codeLines", op: "gte", value: 600 }, lockHeavy)).toBe(false);
    expect(matchesReview({ field: "change.lines", op: "gte", value: 600 }, lockHeavy)).toBe(true);
    for (const f of ["src/a.ts", "web/App.vue", "svc/main.go", "app/x.py", "src/admin.js"]) expect(isSourceFile(f)).toBe(true);
    for (const f of ["pnpm-lock.yaml", "package.json", "README.md", "mock/list.normal.json", "a.scss", "dist/app.min.js"]) expect(isSourceFile(f)).toBe(false);
    // A page from before the tiers went away may still send them: they are left out.
    const tiers = [{ id: "rest", name: "其余", when: null, checks: ["reviewer"], maxRounds: 3 }];
    expect(validateReviewSettings(app, { tiers, checks: {} })).not.toHaveProperty("tiers");
    expect(() => validateReviewSettings(app, { checks: { coder: { label: "编码", blocks: "major", when: null } } })).toThrow(/内置角色/);
    expect(() => validateReviewSettings(app, { checks: { nobody: { label: "无", blocks: "major", when: null } } })).toThrow(/没有 Agent 档案/);
    expect(() => validateReviewSettings(app, { checks: { "review-business": { label: "业务", blocks: "major", when: { field: "change.paths", op: "gte", value: 3 } } } })).toThrow();
    app.db.close();
  });

  it("runs each check in its own read-only session, records structured findings and asks the coder only for blocking ones", async () => {
    const app = await testApp();
    // review-lead picks three checks; the security one is also what its condition hints at.
    const planLog = join(mkdtempSync(join(tmpdir(), "omem-review-plan-")), "plan.jsonl");
    app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "review", FAKE_PLAN: "reviewer,review-business,security-review", FAKE_PLAN_LOG: planLog }, idleTimeoutMs: 60000 });
    app.config.agents.default = "fake";
    app.config.agents.autoAdvance.codeRounds = 2;
    const dir = mkdtempSync(join(tmpdir(), "omem-review-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    git("init", "-q");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
    // A spec that may write and use other tools elsewhere still only reads when it reviews.
    saveAgentSpec(app, { name: "security-review", description: "只看鉴权和越权", prompt: "评审", tools: ["search", "remember"], writes: true, agent: "fake" }, "user");
    app.config.review = {
      rereviewAllEvery: 2,
      checks: { "security-review": { label: "安全", blocks: "major", guide: "", when: { field: "change.paths", op: "contains", value: "refund" } } },
    };
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const t = await createThread(app, { channel: "web", spaceId: "shop-api", userId: "owner" });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "shop-api", title: "交办", input: { conversationId: t.id } });
      const r = await createRun(app, { userId: await runUser(app, ask.id), kind: "code", spaceId: "shop-api", title: "退款金额", input: { task: "按已发货行计算退款金额", repos: ["shop-api"] }, parentId: ask.id });
      await codeChainFor(app, r);
      await run(app.db, "update runs set status = 'running' where id = ?", r.id);
      const texts: Record<string, string> = {};
      const out = await __testHandlers.get("code")!({
        app, run: await getRun(app, r.id), signal: new AbortController().signal,
        event: (type, data) => dbLater(async () => { await addRunEvent(app, r.id, type, data); const d = data as { check?: string; text?: string }; if (type === "text" && d.check) texts[d.check] = (texts[d.check] ?? "") + d.text; }),
        output: (data) => setRunOutput(app, r.id, data),
      }) as { verdict: string; continuedRunId?: string };

      const done = (await getRun(app, r.id)).output as { reviewPlan: { checks: string[]; maxRounds: number }; verdict: string; review: string; codeChain: CodeChain };
      expect(done.reviewPlan).toMatchObject({ checks: ["reviewer", "review-business", "security-review"], maxRounds: 2 });
      // The delegation goes by rounds, and review-lead still decides; the check's condition reaches it as a hint.
      const planned = readFileSync(planLog, "utf8").trim().split("\n").map((l) => JSON.parse(l).prompt as string);
      expect(planned).toHaveLength(1);
      expect(planned[0]).toContain("这一轮编码做完了");
      expect(planned[0]).toContain("满足本人设的加入条件的评审项：security-review（安全）");
      const reviews = await reviewsOf(app, [r.id]);
      expect(reviews.map((x) => [x.check_name, x.verdict]).sort()).toEqual([["review-business", "changes_requested"], ["reviewer", "approved"], ["security-review", "approved"]]);
      expect(reviews.find((x) => x.check_name === "review-business")!.findings.map((f) => f.severity)).toEqual(["major", "nit"]);
      const securityTools = JSON.parse(texts["security-review"].split("\n")[1]).tools as string[];
      expect(securityTools).toContain("submit_review");
      expect(securityTools).not.toContain("remember");
      expect(securityTools).not.toContain("write_file");
      expect(out.verdict).toBe("changes-requested");
      expect(done.review).toContain("### 业务（需要修改）");
      const next = await getRun(app, out.continuedRunId!);
      expect(next.input.task).toContain("已发货行不能退");
      expect(next.input.task).not.toContain("命名可以更具体");
      expect(((await getRun(app, ask.id)).output.codeChain as CodeChain).maxRounds).toBe(2);
    } finally {
      await server.close();
      app.db.close();
    }
  }, 120000);

  it("makes a round failed only by its review done again once a review came through, and nothing else", async () => {
    const app = await testApp();
    const mk = async (error: string) => {
      const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "退款金额", input: { task: "改退款" } });
      await run(app.db, "update runs set status = 'failed', error = ? where id = ?", error, r.id);
      return r.id;
    };
    const reviewFailed = await mk("评审没有完成（已自动重试一次，是否再试已发给本人）：功能：连不上");
    const codingFailed = await mk("编码 Agent 中途退出");
    expect(await reviveReviewedRun(app, reviewFailed)).toBe(true);
    expect(await getRun(app, reviewFailed)).toMatchObject({ status: "done", error: null });
    expect(await reviveReviewedRun(app, codingFailed)).toBe(false);
    expect((await getRun(app, codingFailed)).status).toBe("failed");
    app.db.close();
  });

  it("重新整理需求或方案只回了文字时，保留旧结果并提示没有新提交", async () => {
    const app = await testApp();
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "调整退款", input: { task: "按行退款", branches: { personal: { branch: "feat/refund" } } } });
    const old = { round: 1, at: "old", points: [{ id: "C1", title: "退款" }] };
    const rc = { runId: r.id, signal: new AbortController().signal, event() {} };
    const design = vi.spyOn(codeDesigns(), "splitText").mockReturnValue(null);
    const spy = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "检查完成", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } });
    try {
      await setRunOutput(app, r.id, { changePoints: old });
      await expect(splitChangePoints(app, r.id, rc, { revise: true })).rejects.toThrow("没有提交变更点");
      expect((await getRun(app, r.id)).output.changePoints).toEqual(old);
      design.mockReturnValue("把改动归到方案的决定上");
      await setRunOutput(app, r.id, { designSplit: { round: 1, at: "old" } });
      await expect(splitChangePoints(app, r.id, rc)).rejects.toThrow("没有把改动归到方案的决定上");
    } finally { spy.mockRestore(); design.mockRestore(); app.db.close(); }
  });

  it.each(["暂不改", "不改理由", "改写建议", "平台评论"])("整轮重评不能覆盖已有的%s，仍能只补失败项", async saved => {
    const app = await testApp();
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "调整退款", input: { task: "按行退款" } });
    app.config.review.crossFamily = "off";
    const base = { codeRunId: r.id, round: 1, check: "reviewer", verdict: "approved" as const, summary: "已核对" };
    const spy = vi.spyOn(runner, "runRole").mockImplementation(async (a, input) => {
      if (input.hostSlot === "review-summary") {
        await applyRulings(a, r.id, 1, (await roundFindings(a, r.id, 1)).map(f => ({ id: f.id, decision: "accept" })));
        await setRunOutput(a, r.id, { reviewLeadDraft: { round: 1, verdict: "approve", summary: "全部核对完成" } });
      } else await recordReview(a, { ...base, check: input.role, findings: [] });
      return { text: "结论：通过", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
    });
    try {
      await run(app.db, "update runs set status='done' where id=?", r.id);
      await setRunOutput(app, r.id, { reviewStage: "done", reviewHeads: {}, reviewPlan: { checks: ["reviewer", "review-business"], reasons: [], maxRounds: 3 }, changePoints: { round: 1, points: [], at: "old" } });
      await recordReview(app, { ...base, findings: [{ title: "未核对折扣", detail: "", suggestion: "", severity: "minor", confidence: "high", evidence: [] }] });
      await recordReview(app, { ...base, check: "review-business", verdict: "failed", findings: [] });
      const [f] = await roundFindings(app, r.id, 1);
      if (saved === "暂不改") await setFindingDecision(app, r.id, f.id, "later", "下次改");
      else if (saved === "不改理由") await setFindingDecision(app, r.id, f.id, "wontfix", "本次不含折扣");
      else if (saved === "改写建议") {
        await setFindingSuggestion(app, r.id, f.id, "按商品行计算");
        await setFindingDecision(app, r.id, f.id, null);
      } else await setFindingExternal(app, f.id, { url: "https://example.org/comment/1", state: "open" }, id => id === r.id);
      const original = (await roundFindings(app, r.id, 1))[0];
      const done = await askDone(app, r, null, { title: "有待确认的问题", digest: "待核对", approved: false, branchReview: false });
      const ask = await askRetry(app, r, null, [{ name: "review-business", check: "业务", error: "连接失败" }], { all: false, partial: true });
      await expect(answerAsk(app, ask.id, { choice: 1, by: "owner" })).rejects.toThrow("只重试");
      expect((await listAsks(app, { status: "pending" })).map(a => a.id)).toEqual(expect.arrayContaining([done!.id, ask.id]));
      const signal = new AbortController().signal;
      await expect(reviewRound(app, r.id, { runId: r.id, signal, event() {}, retryAll: true })).rejects.toMatchObject({ status: 409 });
      expect(spy).not.toHaveBeenCalled();
      expect((await getRun(app, r.id)).output.reviewStage).toBe("done");
      await expect(recordReview(app, { ...base, findings: [] })).rejects.toMatchObject({ status: 409 });
      if (saved === "暂不改") {
        await setRunOutput(app, r.id, { reviewHeads: { personal: "old" } });
        await expect(answerAsk(app, ask.id, { choice: 0, by: "owner" })).rejects.toThrow("代码已经变化");
        await setRunOutput(app, r.id, { reviewHeads: {} });
      }
      await answerAsk(app, ask.id, { choice: 0, by: "owner" });
      const children = await all<{ id: string }>(app.db, "select id from runs where kind='review' and parent_id=?", r.id);
      expect(children).toHaveLength(1);
      await __testHandlers.get("review")!({ app, run: await getRun(app, children[0].id), signal, event() {}, output: data => setRunOutput(app, children[0].id, data) });
      expect(spy.mock.calls.map(([, input]) => input.role)).toEqual(["review-business", "review-lead"]);
      expect(await roundFindings(app, r.id, 1)).toMatchObject([{ id: f.id, decision: original.decision, decision_note: original.decision_note, owner_suggestion: original.owner_suggestion, external: original.external }]);
    } finally { spy.mockRestore(); app.db.close(); }
  });

  it("还在汇总时不能抢跑重试和拆分，原卡仍能在结束后用", async () => {
    const app = await testApp();
    try {
      const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "调整退款" });
      await setRunOutput(app, r.id, { reviewStage: "lead", reviewPlan: { checks: ["reviewer", "review-business"] } });
      await run(app.db, "update runs set status='running' where id=?", r.id);
      const ask = await askRetry(app, r, null, [{ name: "review-business", check: "业务", error: "连接失败" }], { all: false, partial: true });
      const answer = () => answerAsk(app, ask.id, { choice: 0, text: "另查折扣", by: "owner" });
      await expect(answer()).rejects.toMatchObject({ status: 409 });
      await expect(requestSplit(app, r.id, { userId: "owner" })).rejects.toMatchObject({ status: 409 });
      expect((await listAsks(app, { status: "pending" })).map(a => a.id)).toContain(ask.id);
      await run(app.db, "update runs set status='done' where id=?", r.id);
      await setRunOutput(app, r.id, { reviewStage: "done" });
      await answer();
      const children = await all<{ input: string }>(app.db, "select input from runs where kind='review' and parent_id=?", r.id);
      expect(children).toHaveLength(1);
      expect(JSON.parse(children[0].input)).toMatchObject({ only: ["review-business"], note: "另查折扣" });
      const duplicate = await askRetry(app, r, null, [{ name: "review-business", check: "业务", error: "连接失败" }], { all: false, partial: true });
      await expect(answerAsk(app, duplicate.id, { choice: 1, by: "owner" })).rejects.toMatchObject({ status: 409 });
      await answerAsk(app, duplicate.id, { choice: 2, by: "owner" });
    } finally { app.db.close(); }
  });

  it.each(["全部重新评审", "只重试架构"])("%s 按所选范围重跑，重启后只补这次还没交的项", async choice => {
    const full = choice === "全部重新评审";
    const app = await testApp();
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "调整退款", input: { task: "按行退款" } });
    app.config.review.crossFamily = "off";
    const checks = ["reviewer", "review-business", "review-arch"];
    const submit = (check: string, summary: string, failed = false) => recordReview(app, { codeRunId: r.id, round: 1, check, verdict: failed ? "failed" : "approved", summary, findings: [] });
    const abort = new AbortController();
    const calls: string[] = [];
    const spy = vi.spyOn(runner, "runRole").mockImplementation(async (a, input) => {
      calls.push(input.hostSlot ?? input.checks?.join("+") ?? input.role);
      if (input.hostSlot === "review-split") await setRunOutput(a, r.id, { changePoints: { round: 1, points: [], at: "new" } });
      else if (input.hostSlot === "review-summary") await setRunOutput(a, r.id, { reviewLeadDraft: { round: 1, verdict: "approve", summary: "新汇总" } });
      else for (const name of input.checks ?? [input.role]) {
        await submit(name, "重新评审通过");
        if (input.signal === abort.signal) { abort.abort(); break; }
      }
      return { text: "结论：通过", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
    });
    try {
      await setRunOutput(app, r.id, {
        reviewPlan: { checks, reasons: [], maxRounds: 3, metrics: metrics() }, reviewHeads: {}, reviewStage: "done",
        changePoints: { round: 1, points: [], at: "old" }, reviewLead: { round: 1, verdict: "approve", summary: "旧汇总" },
      });
      await run(app.db, "update runs set status='done' where id=?", r.id);
      for (const name of checks) await submit(name, "旧结论", name === "review-arch");
      const previous = await askDone(app, r, null, { title: "仍有问题", digest: "旧结论", approved: false, branchReview: false });
      const ask = await askRetry(app, r, null, [{ name: "review-arch", check: "架构", error: "连接失败" }], { all: false, partial: true });
      await answerAsk(app, ask.id, { choice: ask.options.findIndex(o => o.label === choice), by: "owner" });
      const [retry] = await all<{ id: string }>(app.db, "select id from runs where parent_id = ? and kind = 'review'", r.id);
      const execute = async (signal: AbortSignal) => __testHandlers.get("review")!({ app, run: await getRun(app, retry.id), signal, event() {}, output: (data) => setRunOutput(app, retry.id, data) });
      await expect(execute(abort.signal)).rejects.toThrow("CANCELLED");
      expect(calls.sort()).toEqual(full ? ["review-split", checks.join("+")] : ["review-arch"]);
      expect((await listAsks(app, { status: "pending" })).map(a => a.id)).not.toContain(previous!.id);
      calls.length = 0;
      await execute(new AbortController().signal);
      expect(calls).toEqual(full ? ["review-business+review-arch", "review-summary"] : ["review-summary"]);
      expect((await reviewsOf(app, [r.id])).map(x => x.summary).sort()).toEqual(checks.map(name => full || name === "review-arch" ? "重新评审通过" : "旧结论").sort());
      expect((await getRun(app, r.id)).output.reviewLead).toMatchObject({ summary: "新汇总" });
    } finally { spy.mockRestore(); app.db.close(); }
  });

  it("retries a failed check once, then asks the owner whether to review again", async () => {
    setReviewRetryDelayForTests(0);
    const app = await testApp();
    app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "review", FAKE_PLAN: "reviewer,flaky-review" }, idleTimeoutMs: 60000 });
    app.config.agents.autoAdvance.codeRounds = 1;
    app.config.agents.profiles.push({ id: "broken", name: "broken", transport: "acp", command: "omem-no-such-agent", args: [], env: {}, idleTimeoutMs: 60000 });
    app.config.agents.default = "fake";
    const dir = mkdtempSync(join(tmpdir(), "omem-review-retry-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    git("init", "-q");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
    saveAgentSpec(app, { name: "flaky-review", description: "总是连不上", prompt: "评审", tools: ["search"], writes: false, agent: "broken" }, "user");
    app.config.review = {
      rereviewAllEvery: 2,
      checks: { "flaky-review": { label: "不稳定", blocks: "major", guide: "", when: null } },
    };
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-api", title: "退款金额", input: { task: "按已发货行计算退款金额", repos: ["shop-api"] } });
      await run(app.db, "update runs set status = 'running' where id = ?", r.id);
      const statuses: string[] = [];
      await __testHandlers.get("code")!({
        app, run: await getRun(app, r.id), signal: new AbortController().signal,
        event: (type, data) => dbLater(async () => { await addRunEvent(app, r.id, type, data); if (type === "status") statuses.push((data as { text: string }).text); }),
        output: (data) => setRunOutput(app, r.id, data),
      });
      expect(statuses.some((t) => t.includes("不稳定没有完成") && t.includes("自动重试一次"))).toBe(true);
      const starts = await all<{ data: string }>(app.db, `select data from run_events where run_id=? and type='status'
        and json_extract(data,'$.check')='flaky-review' and json_extract(data,'$.text')='开始评审：不稳定'`, r.id);
      expect(starts).toHaveLength(2);
      expect(starts.map(s => JSON.parse(s.data).phase)).toEqual(["reviewer", "reviewer"]);
      // The other check still reported; the failed one is recorded and the owner is asked.
      expect((await reviewsOf(app, [r.id])).map((x) => [x.check_name, x.verdict]).sort()).toEqual([["flaky-review", "failed"], ["reviewer", "approved"]]);
      const asked = (await listAsks(app, { status: "pending", userId: "owner", limit: 10 })).find((a) => a.runId === r.id)!;
      expect(asked.question).toContain("自动重试一次后仍然失败");
      expect((await getRun(app, r.id)).output.reviewAskId).toBe(asked.id);
      // The others came through: the first choice retries only the failed check.
      expect(asked.options.map((o) => o.label)).toEqual(["只重试不稳定", "全部重新评审", "不用了"]);
      const kept = (await reviewsOf(app, [r.id])).find((x) => x.check_name === "reviewer")!;
      await run(app.db, "update runs set status='done' where id=?", r.id);
      await answerAsk(app, asked.id, { choice: 0, by: "owner" });
      const again = await all<{ id: string; kind: string; input: string }>(app.db, "select id, kind, input from runs where parent_id = ? and kind = 'review'", r.id);
      expect(again).toHaveLength(1);
      expect(JSON.parse(again[0].input).only).toEqual(["flaky-review"]);
      const retryStatuses: string[] = [];
      await __testHandlers.get("review")!({
        app, run: await getRun(app, again[0].id), signal: new AbortController().signal,
        event: (type, data) => { if (type === "status") retryStatuses.push((data as { text: string }).text); },
        output: (data) => setRunOutput(app, again[0].id, data),
      });
      expect(retryStatuses[0]).toContain("重新评审没有完成的项：不稳定");
      // The check that passed was not run again: its result is the same row.
      const after = await reviewsOf(app, [r.id]);
      expect(after.find((x) => x.check_name === "reviewer")!.id).toBe(kept.id);
      expect(after.find((x) => x.check_name === "flaky-review")!.verdict).toBe("failed");
    } finally {
      setReviewRetryDelayForTests(30_000);
      await server.close();
      app.db.close();
    }
  }, 120000);
});
