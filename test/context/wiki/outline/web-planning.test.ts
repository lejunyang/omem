import { expect, it } from "vitest";
import { pendingPlan, scopeFor, selectedPages, topicPage, type Preview } from "../../../../web/src/modules/wiki/lib/planning.ts";

const page = { title: "退款", slug: "refund", question: "多久到账", outline: "按支付渠道说明", kind: "guide", existing: false, scheduled: false };
const plan: Preview = {
  id: "plan", status: "done", createdAt: "", focus: "", revision: "v1", canWrite: true,
  domains: [], reuse: [], skipped: [],
  pages: [page, { ...page, slug: "review", reason: "已有页变化" }, { ...page, slug: "orders", scheduled: true }],
};

it("写作只接收当前规划中还能安排的页面", () => {
  const selection = ["old", "review", "refund", "orders", "refund"];
  expect(selectedPages(plan, selection)).toEqual(["refund"]);
  for (const change of [{ canWrite: false }, { status: "running" }, { status: "failed" }, { revision: "" }]) {
    expect(selectedPages({ ...plan, ...change }, selection)).toEqual([]);
  }
  expect(pendingPlan({ ...plan, status: "queued" })).toBe(true);
  expect(pendingPlan(plan)).toBe(false);
});
it("继续调查沿用业务范围和材料分支，不切换到建议主文空间", () => {
  const target = scopeFor({ name: "退款", aliases: [], scope: "退货后的结算", next: "查异常流程", owner: "other",
    status: "deferred", branches: ["abc123"], branchTitles: ["售后"] });
  expect(target.branches).toEqual([{ under: "abc123", title: "售后" }]);
  expect(target.focus).toContain("退款");
  expect(target.focus).toContain("查异常流程");
});
it("引用已有主题只认所属空间和 Wiki 路径", () => {
  expect(topicPage("规则/退款.md", "shop", false)).toEqual({ space: "shop", slug: "规则/退款" });
  expect(topicPage("help:退款", "shop", true)).toEqual({ space: "help", slug: "退款" });
  for (const name of ["../a", "help:../a", "https://example.com", "a:b:c", "a:%2e%2e/hidden", "a://b", "help:abc#bad"]) {
    expect(topicPage(name, "shop", true)).toBeUndefined();
    expect(topicPage(name, "shop", false)).toBeUndefined();
  }
});
