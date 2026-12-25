import { afterAll, describe, expect, it } from "vitest";
import "../../../../src/kernel/agent/jobs.ts";
import { recordReview, type LeadResult } from "../../../../src/loops/coding/review/review.ts";
import { conclusionText, reviewDigest } from "../../../../src/loops/coding/review/review-chain.ts";
import { createRun, getRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../../helpers.ts";

const app = await testApp();
afterAll(() => app.db.close());

describe("a review's conclusion on the owner's card", () => {
  it("lays out what review-lead wrote: a sentence, at most four points, links whole", () => {
    const written = "还不能合，要再改一轮：有 1 个阻塞问题。\n- 已发货的行被算进了退款金额\n- 部分退款没有操作日志\n- 对账没覆盖按行退款\n- 灰度关闭时仍会写明细\n- 枚举和客服后台不一致\n详见[退款改造的合并请求](https://code.example.test/shop/api/merge_requests/253)。";
    expect(conclusionText(written).split("\n")).toEqual([
      "还不能合，要再改一轮：有 1 个阻塞问题。",
      "- 已发货的行被算进了退款金额",
      "- 部分退款没有操作日志",
      "- 对账没覆盖按行退款",
      "- 灰度关闭时仍会写明细",
      "详见[退款改造的合并请求](https://code.example.test/shop/api/merge_requests/253)。",
    ]);
    // An older role's single paragraph is only cut; a link is never cut in half.
    const paragraph = `${"这段结论写得很长。".repeat(40)}`;
    expect(conclusionText(paragraph).length).toBe(240);
    const linked = `${"前面的话".repeat(58)}见[合并请求](https://code.example.test/shop/api/merge_requests/253)，${"后面的话".repeat(30)}`;
    expect(conclusionText(linked)).toMatch(/\[合并请求\]\(https:\/\/code\.example\.test\/shop\/api\/merge_requests\/253\)…$/);
  });

  it("names what failed and what is missing, and says nothing of what went fine", async () => {
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "部分退款", input: { task: "部分退款", repos: ["personal"] } });
    await recordReview(app, { codeRunId: r.id, round: 1, check: "reviewer", verdict: "changes_requested", summary: "", findings: [
      { severity: "major", title: "部分退款没有写操作日志", file: "src/services/refund/audit.ts", line: 31, detail: "", suggestion: "", evidence: [], confidence: "high" },
      { severity: "blocker", title: "已发货的行被算进退款金额", file: "src/services/refund/calculator.ts", line: 88, detail: "", suggestion: "", evidence: [], confidence: "high" },
      { severity: "nit", title: "变量名可以更具体", detail: "", suggestion: "", evidence: [], confidence: "low" },
    ] });
    const lead = { verdict: "revise", summary: "还不能合：有 1 个阻塞问题。", changeRequest: "", rerun: [] } as unknown as LeadResult;
    const stat = " 25 files changed, 17881 insertions(+), 9184 deletions(-)";
    // Checks passed, the requirement is covered: neither is said.
    await setRunOutput(app, r.id, { repos: [{ space: "personal", diffStat: stat, diffBytes: 1, check: { command: "pnpm test", code: 0, output: "" } }], changePoints: { round: 1, points: [{ id: "C1", title: "按行退款", status: "done" }] } });
    const fine = await reviewDigest(app, await getRun(app, r.id), 1, lead);
    expect(fine).not.toMatch(/files changed|检查|需求|改动/);
    // The most serious first, a line each, no paths.
    expect(fine).toMatch(/\*\*问题\*\*：阻断 1 · 严重 1 · 提示 1，默认要改 2 个\n1\. \[阻断\] 已发货的行被算进退款金额\n2\. \[严重\] 部分退款没有写操作日志/);
    expect(fine).not.toContain("src/services");
    // A failed check and an unfinished point are named.
    await setRunOutput(app, r.id, { repos: [{ space: "personal", diffStat: stat, diffBytes: 1, check: { command: "pnpm test", code: 1, output: "" } }], changePoints: { round: 1, points: [{ id: "C1", title: "按行退款", status: "done" }, { id: "C2", title: "退款写操作日志", status: "missing" }, { id: "C3", title: "运费按比例退", status: "partial" }] } });
    const wrong = await reviewDigest(app, await getRun(app, r.id), 1, lead);
    expect(wrong).toContain("**检查没通过**：`pnpm test`（退出码 1）");
    expect(wrong).toContain("**需求没做全**：没实现 「退款写操作日志」；部分实现 「运费按比例退」");
  });
});
