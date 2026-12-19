import { describe, expect, it } from "vitest";
import type { ClipDiagnostic } from "./diagnostic-messages";
import {
  diagnosticEntries,
  errorKey,
  errorLabel,
  filterCounts,
  forAnalysis,
  isPreviousPage,
  formatDuration,
  requestKey,
  requestPath,
  samePage,
  shortLocation,
  snippetWindow,
  splitStack,
  withoutRemoved
} from "./diagnostic-view";

const typeError = { type: "error" as const, message: "Uncaught TypeError: Cannot read properties of undefined (reading 'refundAmount')", file: "https://shop.example.test/src/RefundDrawer.tsx?t=1", line: 88, column: 31 };
const diagnostic: ClipDiagnostic = {
  capturedAt: 100,
  page: { url: "https://shop.example.test/admin/refunds", title: "退款", userAgent: "ua", viewport: { width: 800, height: 600 } },
  errors: [
    { ...typeError, at: 10 },
    { type: "console.warn", at: 12, message: "[表格] 每行要有唯一的 key" },
    { ...typeError, at: 30, snippet: "> 88 | sum + it.refund.refundAmount" },
    { ...typeError, at: 20 }
  ],
  requests: [
    { at: 25, method: "POST", url: "https://shop.example.test/api/refunds/batch-approve", status: 500, type: "xmlhttprequest", durationMs: 1800 },
    { at: 5, method: "GET", url: "https://cdn.example.test/img/logo.png", status: 404, type: "image", durationMs: 220 }
  ],
  storageKeys: { local: [], session: [] }
};

describe("「诊断」页的列表", () => {
  it("同址并发单选和只发摘要都不带多余数据，目标消失时不扩大范围", () => {
    const row = { ...diagnostic.requests[0], status: 200, requestHeaders: { Accept: "application/json" }, responseBody: '{"ok":false}' };
    const data = { ...diagnostic, requests: [{ ...row, id: "a" }, { ...row, id: "b" }] };
    const result = forAnalysis(data, requestKey(data.requests[1]), false);
    expect(result.requests.map(r => r.id)).toEqual(["b"]);
    expect(result.errors).toEqual([]);
    expect(result.requests[0].responseBody).toBeUndefined();
    expect(result.requests[0].requestHeaders).toBeUndefined();
    expect(() => forAnalysis(data, "gone", true)).toThrow("重新选择");
  });
  it("同一处报错合成一条记次数，取最近一次；和请求混排按时间倒序", () => {
    const entries = diagnosticEntries(diagnostic);
    expect(entries.map((entry) => [entry.group, entry.at, entry.times])).toEqual([
      ["errors", 30, 3],
      ["requests", 25, 1],
      ["console", 12, 1],
      ["requests", 5, 1]
    ]);
    expect(entries[0].error?.snippet).toContain("refundAmount");
    expect(filterCounts(entries)).toEqual({ all: 6, errors: 3, requests: 2, console: 1 });
  });

  it("去掉的条目发送前剔掉：报错去掉同一处的全部次数，请求逐条", () => {
    const removed = new Set([errorKey(diagnostic.errors[0]), requestKey(diagnostic.requests[1])]);
    const kept = withoutRemoved(diagnostic, removed);
    expect(kept.errors.map((error) => error.type)).toEqual(["console.warn"]);
    expect(kept.requests.map((request) => request.status)).toEqual([500]);
    // 原快照不动（撤销后还要用）
    expect(diagnostic.errors).toHaveLength(4);
  });

  it("种类、位置、请求地址、耗时的写法", () => {
    expect(errorLabel(diagnostic.errors[0])).toEqual({ kind: "TypeError", message: "Cannot read properties of undefined (reading 'refundAmount')" });
    expect(errorLabel({ type: "unhandledrejection", at: 0, message: "超时了" })).toEqual({ kind: "Promise 拒绝", message: "超时了" });
    expect(errorLabel({ type: "resource", at: 0, message: "img 加载失败", file: "https://cdn.example.test/a.png" }).kind).toBe("资源");
    expect(errorLabel({ type: "console.error", at: 0, message: "x" }).kind).toBe("console.error");
    expect(shortLocation(typeError)).toBe("RefundDrawer.tsx:88");
    expect(requestPath(diagnostic.requests[0].url, diagnostic.page.url)).toBe("/api/refunds/batch-approve");
    expect(requestPath(diagnostic.requests[1].url, diagnostic.page.url)).toBe("cdn.example.test/img/logo.png");
    expect(formatDuration(220)).toBe("220 毫秒");
    expect(formatDuration(1800)).toBe("1.8 秒");
    expect(formatDuration(undefined)).toBe("");
  });

  it("调用栈：自己的代码在前，依赖库的帧单独计数", () => {
    const stack = [
      "TypeError: boom",
      "    at calcTotal (https://shop.example.test/src/RefundDrawer.tsx:88:31)",
      "    at renderWithHooks (https://shop.example.test/node_modules/.vite/deps/react-dom.js:16305:18)",
      "    at RefundDrawer (https://shop.example.test/src/RefundDrawer.tsx:142:18)"
    ].join("\n");
    const { own, lib } = splitStack(stack);
    expect(own).toHaveLength(2);
    expect(own[0]).toContain("calcTotal");
    expect(lib).toHaveLength(1);
    expect(splitStack(undefined)).toEqual({ own: [], lib: [] });
  });

  it("代码片段只取出错行前后几行；格式对不上不画", () => {
    const snippet = Array.from({ length: 31 }, (_, i) => `${i === 15 ? ">" : " "} ${73 + i} | line ${73 + i}`).join("\n");
    expect(snippetWindow(snippet, 2)).toEqual({ start: 86, mark: 88, code: ["line 86", "line 87", "line 88", "line 89", "line 90"].join("\n") });
    expect(snippetWindow("随便一段文字")).toBeNull();
    expect(snippetWindow(undefined)).toBeNull();
  });

  it("只改了查询算同一页，换了路径或站点算换页", () => {
    expect(samePage("https://shop.example.test/a?x=1", "https://shop.example.test/a?x=2#top")).toBe(true);
    expect(samePage("https://shop.example.test/a", "https://shop.example.test/b")).toBe(false);
    expect(samePage(undefined, "https://shop.example.test/a")).toBe(false);
  });
});

describe("同一个标签页里换页前的失败请求", () => {
  it("记着的页面地址和当前地址（按同样的遮盖）不一样才算上一页；没记地址的算当前页", () => {
    const entry = (page?: string) => ({ key: "k", group: "requests" as const, at: 1, times: 1, request: { at: 1, method: "GET", url: "https://shop.example.test/api", type: "xmlhttprequest", status: 500, ...(page ? { page } : {}) } });
    expect(isPreviousPage(entry("https://shop.example.test/list"), "https://shop.example.test/detail")).toBe(true);
    expect(isPreviousPage(entry("https://shop.example.test/list?token=%5BREDACTED%5D"), "https://shop.example.test/list?token=abc")).toBe(false);
    expect(isPreviousPage(entry(), "https://shop.example.test/detail")).toBe(false);
    expect(isPreviousPage({ key: "e", group: "errors", at: 1, times: 1, error: { type: "error", at: 1, message: "x" } }, "https://shop.example.test/detail")).toBe(false);
  });
});
