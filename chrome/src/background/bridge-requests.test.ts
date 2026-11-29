import { afterEach, expect, test, vi } from "vitest";
import { createBridgeRequests, DOCUMENT_RESULT_WAIT_MS } from "./bridge-requests.ts";

afterEach(() => vi.useRealTimers());

test("获准请求保持等待到发送完成；错误归属原文档", async () => {
  const abort = new AbortController(); const errors: string[] = [];
  const requests = createBridgeRequests(abort.signal, error => errors.push(error));
  requests.start("request", { frameId: 0, documentId: "first" }, { method: "POST", url: "https://example.test/save" });
  let done = false; const waiting = Promise.all(requests.pending()).then(() => { done = true; });
  await Promise.resolve(); expect(done).toBe(false);
  requests.finish({ id: "request", epoch: "task", ok: false, error: "错误文档" }, { frameId: 0, documentId: "second" });
  expect(requests.pending()).toHaveLength(1); expect(errors).toEqual([]);
  requests.finish({ id: "request", epoch: "task", ok: false, error: "请求失败" }, { frameId: 0, documentId: "first" });
  await waiting; expect(errors).toEqual(["请求失败"]); expect(requests.pending()).toEqual([]);
  requests.close();
});

test("正常完成与任务取消都会结束等待，取消后不接受迟到完成", async () => {
  const abort = new AbortController(); const errors: string[] = [];
  const requests = createBridgeRequests(abort.signal, error => errors.push(error));
  const document = { frameId: 0, documentId: "page" };
  requests.start("sent", document, { method: "POST", url: "https://example.test/save" }); requests.finish({ id: "sent", epoch: "task", ok: true }, document);
  expect(requests.pending()).toEqual([]);
  requests.start("cancelled", document, { method: "POST", url: "https://example.test/save" }); const pending = Promise.all(requests.pending());
  abort.abort(new Error("任务到期")); await pending;
  expect(requests.pending()).toEqual([]);
  requests.finish({ id: "cancelled", epoch: "task", ok: false, error: "迟到" }, document);
  expect(errors).toEqual([]);
});

const document = { frameId: 0, documentId: "first" };
const network = { ...document, requestId: "network-1", method: "POST", url: "https://example.test/save" };

function setupNetwork() {
  const abort = new AbortController(); const errors: string[] = [];
  const requests = createBridgeRequests(abort.signal, e => errors.push(e));
  requests.start("request", document, network); requests.approve("request"); requests.sending("request", document);
  return { abort, requests, errors };
}

test("原文档离开后按网络编号核对响应头，并交回原请求的网络结果", async () => {
  vi.useFakeTimers(); const { requests, errors } = setupNetwork();
  requests.sent(network); requests.documentLeft();
  const waiting = Promise.all(requests.pending());
  requests.finish({ id: "request", epoch: "task", ok: true }, { frameId: 0, documentId: "new" });
  expect(requests.pending()).toHaveLength(1);
  requests.response("unrelated", { status: 200 }); expect(requests.pending()).toHaveLength(1);
  requests.response(network.requestId, { status: 200 }); await waiting;
  expect(errors).toEqual([]); expect(requests.receipts()).toEqual([{ id: "request", method: "POST", url: network.url, source: "webRequest", outcome: "response", status: 200 }]);
  requests.close();
});

test("文档离开后已发出但无响应，2.5 秒内交回未知而不等任务到期", async () => {
  vi.useFakeTimers(); const { requests, errors } = setupNetwork();
  requests.sent(network); requests.documentLeft(); const waiting = Promise.all(requests.pending());
  await vi.advanceTimersByTimeAsync(DOCUMENT_RESULT_WAIT_MS); await waiting;
  expect(errors[0]).toContain("已发出、结果未知");
  expect(requests.receipts()[0].outcome).toBe("unknown"); requests.close();
});

test("同文档同址的并发请求不能仅靠网络响应猜成功", async () => {
  vi.useFakeTimers(); const { requests, errors } = setupNetwork();
  requests.start("other", document, network); requests.approve("other"); requests.sending("other", document);
  requests.sent(network); requests.documentLeft(); const waiting = Promise.all(requests.pending());
  requests.response(network.requestId, { status: 200 }); await vi.advanceTimersByTimeAsync(DOCUMENT_RESULT_WAIT_MS); await waiting;
  expect(errors).toHaveLength(2); expect(errors.every(e => e.includes("发送状态未核对"))).toBe(true);
  expect(requests.receipts().map(r => [r.source, r.outcome])).toEqual([["gate", "unverified"], ["gate", "unverified"]]); requests.close();
});

for (const errorFirst of [true, false]) test(`同址发送归属不明，旧页错误${errorFirst ? "先于" : "晚于"}离开通知仍逐笔交回发送状态`, async () => {
  vi.useFakeTimers(); const { requests, errors } = setupNetwork();
  requests.start("other", document, network); requests.approve("other"); requests.sending("other", document);
  requests.sent(network);
  const fail = () => {
    for (const id of ["request", "other"]) requests.finish({ id, epoch: "task", ok: false, error: "Failed to fetch" }, document);
  };
  if (errorFirst) fail();
  requests.documentLeft();
  if (!errorFirst) fail();
  expect(requests.pending()).toHaveLength(2);
  requests.response(network.requestId, { status: 200 });
  await vi.advanceTimersByTimeAsync(DOCUMENT_RESULT_WAIT_MS);
  expect(requests.receipts().map(r => [r.id, r.source, r.outcome])).toEqual([
    ["request", "gate", "unverified"], ["other", "gate", "unverified"],
  ]);
  expect(errors).toHaveLength(2);
  expect(errors.every(e => e.includes("发送状态未核对") && e.includes("Failed to fetch"))).toBe(true);
  expect(requests.pending()).toEqual([]); requests.close();
});

for (const status of [307, 500]) test(`文档已离开时网络返回 ${status} 仍报告失败`, async () => {
  const { requests, errors } = setupNetwork(); requests.sent(network); requests.documentLeft();
  const waiting = Promise.all(requests.pending()); requests.response(network.requestId, { status }); await waiting;
  expect(errors[0]).toMatch(status === 307 ? /重定向/ : /HTTP 500/); requests.close();
});

test("未获准或来自别的文档的网络事件不关联当前请求", async () => {
  vi.useFakeTimers(); const abort = new AbortController(); const errors: string[] = [];
  const requests = createBridgeRequests(abort.signal, e => errors.push(e)); requests.start("request", document, network);
  requests.sent(network); requests.approve("request"); requests.sent({ ...network, documentId: "other" });
  requests.documentLeft(); const waiting = Promise.all(requests.pending());
  await vi.advanceTimersByTimeAsync(DOCUMENT_RESULT_WAIT_MS); await waiting;
  expect(requests.receipts()[0].outcome).toBe("not_sent"); expect(errors[0]).toContain("未发出"); requests.close();
});

test("旧页面先抛 fetch 错误时仍等待原网络结果，文档离开后可核对成功", async () => {
  const { requests, errors } = setupNetwork(); requests.sent(network);
  requests.finish({ id: "request", epoch: "task", ok: false, error: "Failed to fetch" }, document);
  expect(requests.pending()).toHaveLength(1); expect(errors).toEqual([]);
  requests.documentLeft(); const waiting = Promise.all(requests.pending());
  requests.response(network.requestId, { status: 200 }); await waiting;
  expect(errors).toEqual([]); expect(requests.receipts()[0].status).toBe(200); requests.close();
});

test("同址两笔获准，只把进入原生入口的第一笔关联网络；Mock 中第二笔换页后未发出", async () => {
  const { requests, errors } = setupNetwork();
  requests.start("mock-wait", document, network); requests.approve("mock-wait");
  requests.sent(network); requests.documentLeft();
  const waiting = Promise.all(requests.pending()); requests.response(network.requestId, { status: 200 }); await waiting;
  expect(errors).toHaveLength(1); expect(errors[0]).toContain("未发出");
  expect(requests.receipts().find(r => r.id === "request")).toMatchObject({ source: "webRequest", outcome: "response", status: 200 });
  expect(requests.receipts().find(r => r.id === "mock-wait")).toMatchObject({ source: "gate", outcome: "not_sent" });
  expect(() => requests.sending("mock-wait", document)).toThrow("已失效"); requests.close();
});

test("发送入口必须属于获准请求和原文档", () => {
  const { requests } = setupNetwork();
  requests.start("unapproved", document, network);
  expect(() => requests.sending("unapproved", document)).toThrow("已失效");
  expect(() => requests.sending("request", { ...document, documentId: "other" })).toThrow("已失效");
  requests.close();
});
