import { afterEach, expect, it, vi } from "vitest";
import { createDiagnosticRequests } from "./diagnostic-requests.ts";

function channel<T>() {
  let callback: (details: T) => void;
  return { addListener: (cb: typeof callback) => { callback = cb; }, fire: (details: T) => callback(details) };
}
const origin = "https://example.test";
const event = (id: number, statusCode = 404) => ({
  requestId: String(id), tabId: 7, frameId: 0, documentId: "doc", timeStamp: id, statusCode, url: origin + "/api?token=sample", type: "xmlhttprequest", method: "GET"
});

function setup() {
  const stored: Record<string, unknown> = {};
  const before = channel<ReturnType<typeof event> & { requestBody?: { formData: Record<string, string[]> } }>();
  const headers = channel<{ requestId: string; requestHeaders: chrome.webRequest.HttpHeader[] }>();
  const completed = channel<ReturnType<typeof event> & { responseHeaders?: chrome.webRequest.HttpHeader[] }>();
  const failed = channel<Omit<ReturnType<typeof event>, "statusCode"> & { error: string }>();
  const removed = channel<number>();
  let update: (id: number, change: { url: string }) => void;
  const set = vi.fn(async (items) => Object.assign(stored, structuredClone(items)));
  const get = vi.fn(async (key: string) => ({ [key]: stored[key] }));
  const changed = vi.fn();
  vi.stubGlobal("chrome", {
    runtime: {},
    storage: { session: { get, set, remove: async (key: string) => { delete stored[key]; } } },
    webRequest: { onBeforeRequest: before, onSendHeaders: headers, onBeforeRedirect: channel(), onCompleted: completed, onErrorOccurred: failed },
    tabs: { get: async () => ({ url: origin }), onRemoved: removed, onUpdated: { addListener: (cb: typeof update) => { update = cb; } } }
  });
  const service = createDiagnosticRequests(changed);
  service.install();
  return { stored, get, set, before, headers, completed, failed, removed, takeBody: service.takeBody, update: (url: string) => update(7, { url }), read: (url = origin) => service.read(7, url) };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("冷启动排队，只记接口和其他失败请求，合并落盘并保留最近一百条", async () => {
  vi.useFakeTimers();
  const h = setup();
  const key = "omem.diagnostic.requests.7";
  h.stored[key] = { origin, requests: [{ at: 0 }] };
  for (let id = 1; id <= 101; id++) {
    h.before.fire(event(id));
    h.completed.fire({ ...event(id), timeStamp: id + 200 });
  }
  h.completed.fire({ ...event(105, 200), type: "image" });
  h.completed.fire({ ...event(106, 204), method: "OPTIONS" });
  h.completed.fire(event(107, 200));
  const { statusCode: _, ...network } = event(55);
  h.failed.fire({ ...network, error: "net::ERR_FAILED" });
  const rows = await h.read();
  expect(rows).toHaveLength(100);
  expect(rows[0]).toMatchObject({ at: 204, durationMs: 200, status: 404 });
  expect(rows.at(-2)).toMatchObject({ status: 200, type: "xmlhttprequest" });
  expect(rows.at(-1)).toMatchObject({ error: "net::ERR_FAILED" });
  expect(JSON.stringify(rows)).not.toContain("sample");
  expect(h.get).toHaveBeenCalledTimes(1);
  expect(h.set).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.set).toHaveBeenCalledTimes(1);
  expect(h.stored[key]).toEqual({ origin, page: origin + "/", requests: rows });
});

it("兼容数字键和旧失败请求，仅仅读取不回写", async () => {
  const h = setup();
  expect(await h.read()).toEqual([]);
  expect(h.set).not.toHaveBeenCalled();
  const restored = setup();
  const row = { method: "GET", status: 403, at: 12, url: origin, type: "xmlhttprequest" };
  restored.stored["omem.diagnostic.requests.7"] = { origin, requests: { "0": row } };
  expect(await restored.read()).toEqual([row]);
  expect(restored.set).not.toHaveBeenCalled();
});

it.each([true, false])("HTTP 200 的两侧头和正文在入库前遮盖，正文先到 %s", async early => {
  const h = setup();
  const request = event(10, 200);
  const sender = { tab: { id: 7 } as chrome.tabs.Tab, frameId: 0, documentId: "doc" };
  const body = JSON.stringify({ sessionId: "diagnostic", method: "GET", url: request.url, status: 200, type: "Fetch",
    mimeType: "application/json", body: '{"token":"sample","ok":false,"message":"缺少库存"}', mocked: false, truncated: false, at: 9 });
  h.takeBody(sender, body);
  expect(await h.read()).toEqual([]);
  h.before.fire({ ...request, requestBody: { formData: { password: ["sample"], page: ["2"] } } });
  h.headers.fire({ requestId: "10", requestHeaders: [{ name: "X-Trace", value: "abc" }, { name: "Authorization", value: "sample" }] });
  h.takeBody({ ...sender, documentId: "other" }, body.replace("缺少库存", "错误文档"));
  if (early) h.takeBody(sender, body);
  h.completed.fire({ ...request, responseHeaders: [{ name: "ETag", value: "xyz" }, { name: "Set-Cookie", value: "sample" }] });
  await h.read();
  if (!early) h.takeBody(sender, body);
  const rows = await h.read();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ status: 200, requestHeaders: { "X-Trace": "abc", Authorization: "[REDACTED]" },
    responseHeaders: { ETag: "xyz", "Set-Cookie": "[REDACTED]" }, responseBody: expect.stringContaining("缺少库存"),
    requestBody: expect.stringContaining("page=2") });
  expect(JSON.stringify(rows)).not.toContain("sample");
});

it("同站跳转保留，跨站和关闭清除持久状态，旧请求和定时写不会复活", async () => {
  vi.useFakeTimers();
  const h = setup();
  h.completed.fire(event(1));
  await h.read();
  await vi.advanceTimersByTimeAsync(1000);
  h.update(origin + "/next");
  expect(await h.read()).toHaveLength(1);
  h.before.fire(event(2));
  const next = "https://other.test";
  h.update(next);
  h.completed.fire(event(2));
  expect(await h.read(next)).toEqual([]);
  expect(h.stored).toEqual({});
  h.completed.fire(event(3));
  await h.read(next);
  h.removed.fire(7);
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.stored).toEqual({});
});

it("浏览器自己拿 /favicon.ico 失败不记；每条记着发生时的页面地址，同站换页后的记新地址", async () => {
  const h = setup();
  h.completed.fire({ ...event(1), url: origin + "/favicon.ico", type: "image" });
  h.completed.fire({ ...event(2), url: origin + "/static/favicon.ico", type: "image" });
  h.update(origin + "/list?token=secret");
  h.completed.fire(event(3));
  h.update(origin + "/detail");
  h.completed.fire(event(4));
  const rows = await h.read(origin + "/detail");
  expect(rows.map((row) => row.url)).toEqual([origin + "/static/favicon.ico", origin + "/api?token=%5BREDACTED%5D", origin + "/api?token=%5BREDACTED%5D"]);
  expect(rows.map((row) => row.page)).toEqual([origin + "/", origin + "/list?token=%5BREDACTED%5D", origin + "/detail"]);
});
