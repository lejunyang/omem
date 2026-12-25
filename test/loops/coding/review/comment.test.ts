import { describe, expect, it } from "vitest";
import { findingComment } from "../../../../src/loops/coding/review/comment.ts";

const detail = [
  "**现在的实现**",
  "",
  "- 列表只读第一条退款单的状态 [列表](shop-web/apps/shop/refund.ts:12-18)",
  "- 需求写的是按行退款 [需求文档](src:s0123456789ab#L3-L4)，约定见 mem:m0123456789ab",
  "",
  "**触发条件**",
  "一笔订单有两次部分退款。",
  "",
  "**问题**：列表显示“已退款”，详情显示“退款中”。",
  "```ts",
  "**现在的实现**",
  "```",
].join("\n");
const finding = { severity: "major" as const, title: "两次部分退款时列表状态不对", detail, suggestion: "取最后一条 [refund.ts:12](apps/shop/refund.ts:12)", owner_suggestion: null };

describe("a finding as a comment on a merge request", () => {
  it("lays the blocks out under names an outside reader expects, with the link to its evidence last", () => {
    const text = findingComment(finding, { id: 42, link: "https://omem.example.test/#/share/tok/f1" });
    expect(text.split("\n\n")[0]).toBe("**[严重] 两次部分退款时列表状态不对**");
    expect([...text.replace(/```[\s\S]*?```/g, "").matchAll(/^\*\*([^*[\]]+)\*\*$/gm)].map((m) => m[1])).toEqual(["背景", "触发条件", "问题", "修法"]);
    expect(text).toContain("- 列表只读第一条退款单的状态 列表（`refund.ts:12-18`）");
    expect(text).toContain("**修法**\n\n取最后一条 `refund.ts:12`");
    expect(text.endsWith("[完整依据](https://omem.example.test/#/share/tok/f1)（omem #42）")).toBe(true);
    // Nothing that only opens in omem; a heading inside a code block is code.
    expect(text).not.toMatch(/src:|mem:/);
    expect(text).toContain("```ts\n**现在的实现**\n```");
  });

  it("keeps a finding written without blocks as it is and prefers the owner's rewrite of the suggestion", () => {
    const text = findingComment({ ...finding, severity: "minor", detail: "每次都打日志", suggestion: "删掉", owner_suggestion: "只在失败时打" });
    expect(text).toBe("**[一般] 两次部分退款时列表状态不对**\n\n每次都打日志\n\n**修法**\n\n只在失败时打");
  });
});
