import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { leadReviewPlan } from "../../../../src/loops/coding/code-loop.ts";
import { createRun, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import { saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

/** review-lead picks the checks for every change; the host only adds what the owner named, or falls back. */
describe("who decides what a review looks at", () => {
  const plan = async (picks: string, must: string[]) => {
    const app = await testApp();
    const log = join(mkdtempSync(join(tmpdir(), "omem-plan-")), "plan.jsonl");
    app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "review", FAKE_PLAN: picks, FAKE_PLAN_LOG: log }, idleTimeoutMs: 60000 });
    app.config.agents.default = "fake";
    saveAgentSpec(app, { name: "security-review", description: "只看鉴权和越权", prompt: "评审", tools: ["search"] }, "user");
    app.config.review.checks = { "security-review": { label: "安全", blocks: "major", guide: "", when: null } };
    const code = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "退款金额", input: { task: "退款只按已发货的行计算" } });
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const events: string[] = [];
      const metrics = { "change.lines": 12, "change.codeLines": 12, "change.files": 1, "change.repos": 1, "change.paths": ["src/refund.ts"], "change.checksPassed": true, "change.uiSpec": false, "task.text": "退款" };
      const result = await leadReviewPlan(app, await getRun(app, code.id), { runId: code.id, signal: new AbortController().signal, event: (_t, d) => events.push(String((d as { text?: string }).text ?? "")) },
        { facts: "改了 1 个文件，12 行", metrics, must, maxRounds: 3 });
      return { result, prompt: (JSON.parse(readFileSync(log, "utf8").trim().split("\n")[0]) as { prompt: string }).prompt };
    } finally { await server.close(); app.db.close(); }
  };

  it("takes review-lead's checks and adds the ones the owner named", async () => {
    const { result, prompt } = await plan("review-business", ["security-review"]);
    expect(result).toMatchObject({ checks: ["review-business", "security-review"], maxRounds: 3, focus: { "review-business": "退款金额" } });
    // Facts only: the change, the checks and their record, what the owner asked for.
    expect(prompt).toContain("这一轮编码做完了");
    expect(prompt).toContain("改了 1 个文件，12 行");
    expect(prompt).toContain("本人要求加上的评审项：security-review（必须选上）");
    expect(prompt).not.toMatch(/评审档|档位/);
  }, 60000);

  it("without a plan from review-lead, runs only the functional check and the owner's", async () => {
    const { result } = await plan("", ["security-review"]);
    expect(result.checks).toEqual(["reviewer", "security-review"]);
    expect(result.reasons.join()).toContain("评审负责人没有定评审项");
    const alone = await plan("", []);
    expect(alone.result.checks).toEqual(["reviewer"]);
  }, 60000);
});
