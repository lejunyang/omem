import { afterEach, expect, it, vi } from "vitest";
import { createDiagnosticRequests } from "./diagnostic-requests.ts";

function channel<T>() {
  let callback: (details: T) => void;
  return { addListener: (cb: typeof callback) => { callback = cb; }, fire: (details: T) => callback(details) };
}
const origin = "https://example.test";
const event = (id: number, statusCode = 404) => ({
  requestId: String(id), tabId: 7, timeStamp: id, statusCode, url: origin + "/api?token=sample", type: "xmlhttprequest", method: "GET"
});

function setup() {
  const stored: Record<string, unknown> = {};
  const before = channel<ReturnType<typeof event>>();
  const completed = channel<ReturnType<typeof event>>();
  const failed = channel<Omit<ReturnType<typeof event>, "statusCode"> & { error: string }>();
  const removed = channel<number>();
  let update: (id: number, change: { url: string }) => void;
  const set = vi.fn(async (items) => Object.assign(stored, structuredClone(items)));
  const get = vi.fn(async (key: string) => ({ [key]: stored[key] }));
  const changed = vi.fn();
  vi.stubGlobal("chrome", {
    runtime: {},
    storage: { session: { get, set, remove: async (key: string) => { delete stored[key]; } } },
    webRequest: { onBeforeRequest: before, onCompleted: completed, onErrorOccurred: failed },
    tabs: { get: async () => ({ url: origin }), onRemoved: removed, onUpdated: { addListener: (cb: typeof update) => { update = cb; } } }
  });
  const service = createDiagnosticRequests(changed);
  service.install();
  return { stored, get, set, before, completed, failed, removed, update: (url: string) => update(7, { url }), read: (url = origin) => service.read(7, url) };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("冷启动排队，终态只留失败，合并落盘并保留最近三十条", async () => {
  vi.useFakeTimers();
  const h = setup();
  const key = "omem.diagnostic.requests.7";
  h.stored[key] = { origin, requests: [{ at: 0 }] };
  for (let id = 1; id <= 31; id++) {
    h.before.fire(event(id));
    h.completed.fire({ ...event(id), timeStamp: id + 200 });
  }
  h.completed.fire(event(50, 200));
  const { statusCode: _, ...network } = event(55);
  h.failed.fire({ ...network, error: "net::ERR_FAILED" });
  const rows = await h.read();
  expect(rows).toHaveLength(30);
  expect(rows[0]).toMatchObject({ at: 203, durationMs: 200, status: 404 });
  expect(rows.at(-1)).toMatchObject({ error: "net::ERR_FAILED" });
  expect(JSON.stringify(rows)).not.toContain("sample");
  expect(h.get).toHaveBeenCalledTimes(1);
  expect(h.set).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.set).toHaveBeenCalledTimes(1);
  expect(h.stored[key]).toEqual({ origin, page: origin + "/", requests: rows });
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
