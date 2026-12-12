import { describe, expect, it } from "vitest";
import { buildDiagnosticClip } from "./diagnostic-clip";
import type { ClipDiagnostic } from "./diagnostic-messages";

const diagnostic: ClipDiagnostic = {
  capturedAt: 100,
  page: { url: "https://example.com/cart", title: "购物车", userAgent: "test", viewport: { width: 800, height: 600 } },
  errors: [
    { at: 10, type: "console.warn", message: "图片加载慢" },
    { at: 12, type: "error", message: "提交失败", snippet: "submit();" }
  ],
  failedRequests: [
    { at: 9, method: "GET", url: "https://example.com/banner", status: 404, type: "image" },
    { at: 11, method: "POST", url: "https://example.com/cart", status: 503, type: "xmlhttprequest" }
  ],
  storageKeys: { local: ["cart"], session: [] }
};

describe("组装诊断 clip", () => {
  it("问 omem 时只发界面保留的条目，将截图作为附件", () => {
    const selected = { ...diagnostic, errors: diagnostic.errors.slice(1), failedRequests: diagnostic.failedRequests.slice(1) };
    const screenshot = "data:image/png;base64,aW1hZ2U=";
    const snapshot = { diagnostic: selected, screenshot, missingPermissions: [] };
    const clip = buildDiagnosticClip(snapshot, { mode: "ask", space: "project", text: "为什么提交失败？" });
    expect(clip).toEqual({
      mode: "ask", space: "project", title: "页面报错：购物车", pageUrl: diagnostic.page.url,
      text: "为什么提交失败？", diagnostic: selected, images: [{ key: "viewport", title: "可视区截图", data: screenshot }]
    });
  });

  it("没有截图、删光条目也能存为材料，空白说明使用默认问题", () => {
    const selected = { ...diagnostic, errors: [], failedRequests: [] };
    const clip = buildDiagnosticClip({ diagnostic: selected }, { mode: "source", space: "archive", text: "  " });
    expect(clip).toEqual({
      mode: "source", space: "archive", title: "页面报错：购物车", pageUrl: diagnostic.page.url,
      text: "帮我看看这一页的报错", diagnostic: selected, images: []
    });
  });

  it("演示使用演示的空间和对话，保留诊断且不起问答轮次", () => {
    const clip = buildDiagnosticClip({ diagnostic }, {
      mode: "source", space: "archive", text: "看这里", demo: { conversationId: "demo-chat", spaceId: "demo-space" }
    });
    expect(clip).toMatchObject({
      mode: "ask", space: "demo-space", conversationId: "demo-chat", turn: false, text: "看这里", diagnostic
    });
  });
});

describe("发给 omem 的诊断", () => {
  it("失败请求上的页面地址只在扩展里用，发之前去掉", () => {
    const withPage = { ...diagnostic, failedRequests: diagnostic.failedRequests.map((request) => ({ ...request, page: "https://example.com/cart" })) };
    const clip = buildDiagnosticClip({ diagnostic: withPage }, { mode: "ask", space: "project", text: "" });
    expect(clip.diagnostic?.failedRequests).toEqual(diagnostic.failedRequests);
  });
});
