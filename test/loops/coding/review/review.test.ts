import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import "../../../../src/kernel/agent/jobs.ts";
import { matchesReview, planReview, refineReviewPlan, reviewsOf, validateReviewSettings, type ReviewMetrics } from "../../../../src/loops/coding/review/review.ts";
import { __testHandlers, addRunEvent, createRun, runUser, getRun, reviveReviewedRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { codeChainFor, type CodeChain } from "../../../../src/loops/coding/tasks/code-chain.ts";
import { reviewContext, setReviewRetryDelayForTests } from "../../../../src/loops/coding/review/review-chain.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { all, run } from "../../../../src/core/db.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { isSourceFile } from "../../../../src/context/sources/chunk.ts";
import { testApp } from "../../../helpers.ts";

const metrics = (m: Partial<ReviewMetrics> = {}): ReviewMetrics => ({ "change.lines": 10, "change.codeLines": 10, "change.files": 1, "change.repos": 1, "change.paths": ["src/a.ts"], "change.checksPassed": true, "task.text": "改一下", ...m });

describe("review tiers and checks", () => {
  it("续轮评审分别拿到原始验收要求和本轮任务，首轮不重复", async () => {
    const app = testApp();
    try {
      const root = createRun(app, { userId: "owner", kind: "code", title: "改报错", input: { task: "缺参数应返回非零退出码" } });
      const next = createRun(app, { userId: "owner", kind: "code", title: "补回归", input: { continueFrom: root.id, round: 2, task: "修改项 T2" } });
      expect((await reviewContext(app, root.id)).brief).not.toContain("## 本轮任务");
      expect((await reviewContext(app, next.id)).brief).toContain("## 原始需求\n\n缺参数应返回非零退出码\n\n## 本轮任务\n\n修改项 T2");
    } finally { app.db.close(); }
  });
  it("picks the first matching tier, honours a named tier, never goes lighter, and adds checks by their own condition", () => {
    const app = testApp();
    saveAgentSpec(app, { name: "security-review", description: "只看鉴权和越权", prompt: "评审", tools: ["search"] }, "user");
    app.config.review.checks = { "security-review": { label: "安全", blocks: "major", guide: "", when: { field: "change.paths", op: "contains", value: "auth" } } };
    expect(planReview(app, metrics()).tier).toBe("light");
    expect(planReview(app, metrics({ "change.lines": 120 }))).toMatchObject({ tier: "standard", checks: ["reviewer", "review-simplify", "review-business"] });
    expect(planReview(app, metrics({ "change.repos": 2 })).tier).toBe("full");
    expect(planReview(app, metrics(), { tier: "完整" }).tier).toBe("full");
    const standard = planReview(app, metrics({ "change.lines": 120 }));
    expect(planReview(app, metrics(), { previous: standard }).tier).toBe("standard");
    const auth = planReview(app, metrics({ "change.paths": ["src/auth/login.ts"] }));
    expect(auth.checks).toEqual(["reviewer", "security-review"]);
    expect(auth.reasons.join()).toContain("安全");
    expect(() => planReview(app, metrics(), { tier: "没有这档" })).toThrow();
    app.db.close();
  });

  it("leaves a tier with only words and no condition to the model instead of matching every change", async () => {
    const app = testApp();
    app.config.review.tiers[0].when = null;
    app.config.review.tiers[0].guide = "大型需求、改动范围广时用";
    const small = planReview(app, metrics({ "change.lines": 10, "change.files": 4, "change.repos": 2 }));
    expect(small.tier).toBe("standard");
    expect(planReview(app, metrics()).tier).toBe("light");
    const refined = await refineReviewPlan(app, small, { task: "改一个参数", diff: "- 2\n+ 3" }, async () => '{"tier":"full","reason":"范围广"}');
    expect(refined.tier).toBe("full");
    app.config.review.tiers[0].guide = "";
    expect(planReview(app, metrics()).tier).toBe("full");
    app.db.close();
  });

  it("lets a model weigh the owner's words: only heavier tiers and extra checks, nothing when it cannot answer", async () => {
    const app = testApp();
    saveAgentSpec(app, { name: "perf-review", description: "只看性能", prompt: "评审", tools: ["search"] }, "user");
    app.config.review.tiers[0].guide = "改到计费、对账这类钱的逻辑";
    app.config.review.checks = { "perf-review": { label: "性能", blocks: "major", when: null, guide: "改了查询或循环里的 IO" } };
    const base = planReview(app, metrics());
    const prompts: string[] = [];
    const refined = await refineReviewPlan(app, base, { task: "退款金额按已发货行计算", diff: "+ for (const l of lines) await db.get(l)" }, async (p) => { prompts.push(p); return '{"tier":"full","checks":["perf-review","nobody"],"reason":"涉及退款金额"}'; });
    expect(prompts[0]).toContain("改到计费、对账这类钱的逻辑");
    expect(prompts[0]).not.toContain("standard（标准）");
    expect(refined).toMatchObject({ tier: "full", maxRounds: 3 });
    expect(refined.checks).toEqual(expect.arrayContaining(["reviewer", "review-business", "review-arch", "perf-review"]));
    expect(refined.checks).not.toContain("nobody");
    expect((await refineReviewPlan(app, base, { task: "改", diff: "", tierNamed: true }, async () => '{"tier":"full","checks":[]}')).tier).toBe("light");
    expect(await refineReviewPlan(app, base, { task: "改", diff: "" }, async () => null)).toMatchObject({ tier: "light", checks: ["reviewer"] });
    app.config.review.tiers[0].guide = "";
    app.config.review.checks = {};
    let asked = false;
    await refineReviewPlan(app, base, { task: "改", diff: "" }, async () => { asked = true; return null; });
    expect(asked).toBe(false);
    app.db.close();
  });

  it("compares numbers only on numeric fields and validates settings before saving", () => {
    const app = testApp();
    expect(matchesReview({ all: [{ field: "change.lines", op: "gte", value: 10 }, { not: { field: "change.checksPassed", op: "is", value: false } }] }, metrics())).toBe(true);
    expect(matchesReview({ field: "change.lines", op: "lte", value: 5 }, metrics())).toBe(false);
    // A change that is mostly lock file and fixtures is large by lines, small by code.
    const lockHeavy = metrics({ "change.lines": 5000, "change.codeLines": 40 });
    expect(matchesReview({ field: "change.codeLines", op: "gte", value: 600 }, lockHeavy)).toBe(false);
    expect(matchesReview({ field: "change.lines", op: "gte", value: 600 }, lockHeavy)).toBe(true);
    for (const f of ["src/a.ts", "web/App.vue", "svc/main.go", "app/x.py", "src/admin.js"]) expect(isSourceFile(f)).toBe(true);
    for (const f of ["pnpm-lock.yaml", "package.json", "README.md", "mock/list.normal.json", "a.scss", "dist/app.min.js"]) expect(isSourceFile(f)).toBe(false);
    const tiers = [{ id: "big", name: "大", when: { field: "change.lines", op: "gte", value: 100 }, checks: ["reviewer"], maxRounds: 2 }, { id: "rest", name: "其余", when: null, checks: ["reviewer"], maxRounds: 3 }];
    expect(validateReviewSettings(app, { tiers, checks: {} }).tiers).toHaveLength(2);
    expect(() => validateReviewSettings(app, { tiers: [tiers[0]], checks: {} })).toThrow(/兜底/);
    expect(() => validateReviewSettings(app, { tiers: [{ ...tiers[1], checks: ["nobody"] }], checks: {} })).toThrow(/不存在的评审项/);
    expect(() => validateReviewSettings(app, { tiers, checks: { coder: { label: "编码", blocks: "major", when: null } } })).toThrow(/内置角色/);
    expect(() => validateReviewSettings(app, { tiers: [{ ...tiers[0], when: { field: "change.paths", op: "gte", value: 3 } }, tiers[1]], checks: {} })).toThrow();
    app.db.close();
  });

  it("runs each check in its own read-only session, records structured findings and asks the coder only for blocking ones", async () => {
    const app = testApp();
    app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "review" }, idleTimeoutMs: 60000 });
    app.config.agents.default = "fake";
    const dir = mkdtempSync(join(tmpdir(), "omem-review-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    git("init", "-q");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
    // A spec that may write and use other tools elsewhere still only reads when it reviews.
    saveAgentSpec(app, { name: "security-review", description: "只看鉴权和越权", prompt: "评审", tools: ["search", "remember"], writes: true, agent: "fake" }, "user");
    app.config.review = {
      tiers: [{ id: "standard", name: "标准", guide: "", when: { field: "change.lines", op: "gte", value: 1 }, checks: ["reviewer", "review-business"], maxRounds: 2, lead: false, confirmPlan: false }, { id: "light", name: "轻", guide: "", when: null, checks: ["reviewer"], maxRounds: 3, lead: false, confirmPlan: false }],
      rereviewAllEvery: 2,
      checks: { "security-review": { label: "安全", blocks: "major", guide: "", when: { field: "change.paths", op: "contains", value: "refund" } } },
    };
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const t = createThread(app, { channel: "web", spaceId: "shop-api", userId: "owner" });
      const ask = createRun(app, { userId: "owner", kind: "ask", spaceId: "shop-api", title: "交办", input: { conversationId: t.id } });
      const r = createRun(app, { userId: runUser(app, ask.id), kind: "code", spaceId: "shop-api", title: "退款金额", input: { task: "按已发货行计算退款金额", repos: ["shop-api"] }, parentId: ask.id });
      codeChainFor(app, r);
      run(app.db, "update runs set status = 'running' where id = ?", r.id);
      const texts: Record<string, string> = {};
      const out = await __testHandlers.get("code")!({
        app, run: getRun(app, r.id), signal: new AbortController().signal,
        event: (type, data) => { addRunEvent(app, r.id, type, data); const d = data as { check?: string; text?: string }; if (type === "text" && d.check) texts[d.check] = (texts[d.check] ?? "") + d.text; },
        output: (data) => setRunOutput(app, r.id, data),
      }) as { verdict: string; continuedRunId?: string };

      const done = getRun(app, r.id).output as { reviewPlan: { tier: string; checks: string[] }; verdict: string; review: string; codeChain: CodeChain };
      expect(done.reviewPlan).toMatchObject({ tier: "standard", checks: ["reviewer", "review-business", "security-review"] });
      const reviews = reviewsOf(app, [r.id]);
      expect(reviews.map((x) => [x.check_name, x.verdict]).sort()).toEqual([["review-business", "changes_requested"], ["reviewer", "approved"], ["security-review", "approved"]]);
      expect(reviews.find((x) => x.check_name === "review-business")!.findings.map((f) => f.severity)).toEqual(["major", "nit"]);
      const securityTools = JSON.parse(texts["security-review"].split("\n")[1]).tools as string[];
      expect(securityTools).toContain("submit_review");
      expect(securityTools).not.toContain("remember");
      expect(securityTools).not.toContain("write_file");
      expect(out.verdict).toBe("changes-requested");
      expect(done.review).toContain("### 业务（需要修改）");
      const next = getRun(app, out.continuedRunId!);
      expect(next.input.task).toContain("已发货行不能退");
      expect(next.input.task).not.toContain("命名可以更具体");
      expect((getRun(app, ask.id).output.codeChain as CodeChain).maxRounds).toBe(2);
    } finally {
      await server.close();
      app.db.close();
    }
  }, 120000);

  it("makes a round failed only by its review done again once a review came through, and nothing else", () => {
    const app = testApp();
    const mk = (error: string) => {
      const r = createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "退款金额", input: { task: "改退款" } });
      run(app.db, "update runs set status = 'failed', error = ? where id = ?", error, r.id);
      return r.id;
    };
    const reviewFailed = mk("评审没有完成（已自动重试一次，是否再试已发给本人）：功能：连不上");
    const codingFailed = mk("编码 Agent 中途退出");
    expect(reviveReviewedRun(app, reviewFailed)).toBe(true);
    expect(getRun(app, reviewFailed)).toMatchObject({ status: "done", error: null });
    expect(reviveReviewedRun(app, codingFailed)).toBe(false);
    expect(getRun(app, codingFailed).status).toBe("failed");
    app.db.close();
  });

  it("retries a failed check once, then asks the owner whether to review again", async () => {
    setReviewRetryDelayForTests(0);
    const app = testApp();
    app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "review" }, idleTimeoutMs: 60000 });
    app.config.agents.profiles.push({ id: "broken", name: "broken", transport: "acp", command: "omem-no-such-agent", args: [], env: {}, idleTimeoutMs: 60000 });
    app.config.agents.default = "fake";
    const dir = mkdtempSync(join(tmpdir(), "omem-review-retry-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    git("init", "-q");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
    saveAgentSpec(app, { name: "flaky-review", description: "总是连不上", prompt: "评审", tools: ["search"], writes: false, agent: "broken" }, "user");
    app.config.review = {
      tiers: [{ id: "light", name: "轻", guide: "", when: null, checks: ["reviewer", "flaky-review"], maxRounds: 1, lead: false, confirmPlan: false }],
      rereviewAllEvery: 2,
      checks: { "flaky-review": { label: "不稳定", blocks: "major", guide: "", when: null } },
    };
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const r = createRun(app, { userId: "owner", kind: "code", spaceId: "shop-api", title: "退款金额", input: { task: "按已发货行计算退款金额", repos: ["shop-api"] } });
      run(app.db, "update runs set status = 'running' where id = ?", r.id);
      const statuses: string[] = [];
      await __testHandlers.get("code")!({
        app, run: getRun(app, r.id), signal: new AbortController().signal,
        event: (type, data) => { addRunEvent(app, r.id, type, data); if (type === "status") statuses.push((data as { text: string }).text); },
        output: (data) => setRunOutput(app, r.id, data),
      });
      expect(statuses.some((t) => t.includes("不稳定没有完成") && t.includes("自动重试一次"))).toBe(true);
      const starts = all<{ data: string }>(app.db, `select data from run_events where run_id=? and type='status'
        and json_extract(data,'$.check')='flaky-review' and json_extract(data,'$.text')='开始评审：不稳定'`, r.id);
      expect(starts).toHaveLength(2);
      expect(starts.map(s => JSON.parse(s.data).phase)).toEqual(["reviewer", "reviewer"]);
      // The other check still reported; the failed one is recorded and the owner is asked.
      expect(reviewsOf(app, [r.id]).map((x) => [x.check_name, x.verdict]).sort()).toEqual([["flaky-review", "failed"], ["reviewer", "approved"]]);
      const asked = listAsks(app, { status: "pending", userId: "owner", limit: 10 }).find((a) => a.runId === r.id)!;
      expect(asked.question).toContain("自动重试一次后仍然失败");
      expect(getRun(app, r.id).output.reviewAskId).toBe(asked.id);
      // The others came through: the first choice retries only the failed check.
      expect(asked.options.map((o) => o.label)).toEqual(["只重试不稳定", "全部重新评审", "不用了"]);
      const kept = reviewsOf(app, [r.id]).find((x) => x.check_name === "reviewer")!;
      await answerAsk(app, asked.id, { choice: 0, by: "owner" });
      const again = all<{ id: string; kind: string; input: string }>(app.db, "select id, kind, input from runs where parent_id = ? and kind = 'review'", r.id);
      expect(again).toHaveLength(1);
      expect(JSON.parse(again[0].input).only).toEqual(["flaky-review"]);
      const retryStatuses: string[] = [];
      await __testHandlers.get("review")!({
        app, run: getRun(app, again[0].id), signal: new AbortController().signal,
        event: (type, data) => { if (type === "status") retryStatuses.push((data as { text: string }).text); },
        output: (data) => setRunOutput(app, again[0].id, data),
      });
      expect(retryStatuses[0]).toContain("重新评审没有完成的项：不稳定");
      // The check that passed was not run again: its result is the same row.
      const after = reviewsOf(app, [r.id]);
      expect(after.find((x) => x.check_name === "reviewer")!.id).toBe(kept.id);
      expect(after.find((x) => x.check_name === "flaky-review")!.verdict).toBe("failed");
    } finally {
      setReviewRetryDelayForTests(30_000);
      await server.close();
      app.db.close();
    }
  }, 120000);
});
