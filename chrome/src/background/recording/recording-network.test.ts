import { beforeEach, expect, it, vi } from "vitest";
import type { RecordedRequest, RecordingSession } from "../../shared/recording/recording.ts";
import { createRecordingNetwork } from "./recording-network.ts";

const storage = vi.hoisted(() => ({ records: new Map<string, RecordedRequest>(), putRequest: vi.fn(), recentRequests: vi.fn() }));
vi.mock("../../shared/recording/recording-store.ts", () => storage);
let session: RecordingSession;
let listeners: Record<string, (details: unknown) => void>;
let network: ReturnType<typeof createRecordingNetwork>;
const hook = (patch = {}) => JSON.stringify({ sessionId: "record-1", method: "GET", url: "https://example.test/api?token=secret", status: 201, type: "Fetch", mimeType: "application/json", body: '{"amount":300,"token":"secret"}', truncated: false, mocked: true, at: 1000, ...patch });
const before = { requestId: "1", tabId: 1, timeStamp: 1000, method: "GET", url: "https://example.test/api?token=secret", type: "xmlhttprequest" };
const completed = { ...before, timeStamp: 1200, statusCode: 200, responseHeaders: [{ name: "content-type", value: "application/json" }] };

beforeEach(() => {
  listeners = {}; storage.records.clear(); storage.putRequest.mockReset();
  storage.putRequest.mockImplementation(async (record: RecordedRequest) => { storage.records.set(record.id, structuredClone(record)); });
  storage.recentRequests.mockImplementation(async () => [...storage.records.values()]);
  session = { id: "record-1", goal: "示例", tabIds: [1], startedAt: 500, status: "recording", startUrl: "https://example.test", startTitle: "示例", requests: 0, bodies: 0 };
  const event = (name: string) => ({ addListener: (callback: (details: unknown) => void) => { listeners[name] = callback; } });
  vi.stubGlobal("chrome", { webRequest: Object.fromEntries(["onBeforeRequest", "onSendHeaders", "onBeforeRedirect", "onCompleted", "onErrorOccurred"].map(name => [name, event(name)])) });
  network = createRecordingNetwork(() => session, id => session.status === "recording" && session.tabIds.includes(id), run => run(), () => undefined);
  network.install();
});

it.each([true, false])("钩子先到 %s：与 webRequest 合并且带正文计数只加一次", async first => {
  listeners.onBeforeRequest(before);
  if (first) await network.takeHook(1, hook());
  listeners.onCompleted(completed);
  await network.flush();
  if (!first) await network.takeHook(1, hook());
  expect(storage.records.size).toBe(1);
  expect(session).toMatchObject({ requests: 1, bodies: 1 });
  const record = [...storage.records.values()][0];
  expect(record).toMatchObject({ source: "hook", status: 201, durationMs: 200, responseMocked: true, responseBody: '{"amount":300,"token":"[REDACTED]"}' });
  await network.takeHar(1, [{ ...record, id: "dt-1", source: "devtools", responseBody: '{"from":"devtools"}', responseMocked: undefined }]);
  expect(storage.records.size).toBe(1); expect(session.bodies).toBe(1);
  expect([...storage.records.values()][0]).toMatchObject({ source: "hook", responseBody: record.responseBody, responseMocked: true });
});

it("worker 醒来恢复最近记录，后到的 hook 合并；没有 partner 单独记", async () => {
  listeners.onBeforeRequest(before); listeners.onCompleted(completed); await network.flush();
  network = createRecordingNetwork(() => session, id => session.tabIds.includes(id), run => run(), () => undefined);
  await network.restore();
  expect(storage.recentRequests).toHaveBeenCalledWith(400);
  await network.takeHook(1, hook());
  expect(storage.records.size).toBe(1);
  await network.takeHook(1, hook({ url: "https://example.test/other" }));
  expect(storage.records.size).toBe(2); expect(session).toMatchObject({ requests: 2, bodies: 2 });
});

it("后台再次拒绝错误形状、超长、录制 ID、时间和非录制标签页", async () => {
  for (const json of [hook({ body: "x".repeat(32769) }), hook({ sessionId: "old" }), hook({ at: 499 }), hook({ at: Date.now() + 10000 }), hook({ execute: "script" }), hook({ status: "200" })]) {
    expect(await network.takeHook(1, json)).toBe(false);
  }
  expect(await network.takeHook(2, hook())).toBe(false);
  session.status = "stopped";
  expect(await network.takeHook(1, hook())).toBe(false);
  expect(storage.putRequest).not.toHaveBeenCalled();
});

it("并发到达串行落库，DevTools 最后到也保留空 Mock 正文，计数一致", async () => {
  listeners.onBeforeRequest(before); listeners.onCompleted(completed);
  const body = network.takeHook(1, hook({ body: "" }));
  const dev = network.takeHar(1, [{ id: "d", tabId: 1, at: 1000, method: "GET", url: "https://example.test/api?token=%5BREDACTED%5D", type: "Fetch", source: "devtools", responseBody: '{}' }]);
  await Promise.all([body, dev]);
  expect(storage.records.size).toBe(1);
  expect([...storage.records.values()][0]).toMatchObject({ source: "hook", responseBody: "", responseMocked: true });
  expect(session).toMatchObject({ requests: 1, bodies: 1 });
});

it("接着录时丢弃迟到的旧请求，保留从新区间第一毫秒开始的请求", async () => {
  session.bodyStartedAt = 1500;
  listeners.onBeforeRequest(before);
  listeners.onCompleted(completed);
  const old = { id: "old", tabId: 1, at: 1499, method: "GET", url: "https://example.test/old", type: "XHR", source: "devtools" as const };
  await network.takeHar(1, [old, { ...old, id: "new", at: 1500, url: "https://example.test/new" }]);
  expect(await network.takeHook(1, hook({ at: 1499 }))).toBe(false);
  expect([...storage.records.keys()]).toEqual(["new"]);
  expect(session).toMatchObject({ requests: 1, bodies: 0 });
});

it("停下再录同址请求，不把新响应补到上次的记录里", async () => {
  listeners.onBeforeRequest(before);
  listeners.onCompleted(completed);
  await network.flush();
  network.stop();
  session.bodyStartedAt = 1500;
  expect(await network.takeHook(1, hook({ at: 1500 }))).toBe(true);
  expect(session).toMatchObject({ requests: 2, bodies: 1 });
  expect([...storage.records.values()].map(r => [r.at, r.source])).toEqual([[1000, "webRequest"], [1500, "hook"]]);
});
