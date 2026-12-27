import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRecordingService } from "./recording-service.ts";
import type { RecordedStep, RecordingSession } from "../../shared/recording/recording.ts";

const store = vi.hoisted(() => ({
  getSession: vi.fn(), recentRequests: vi.fn(), putSession: vi.fn(), putStep: vi.fn(), putStepImage: vi.fn(),
  deleteStep: vi.fn(), clearRecording: vi.fn(), putRequest: vi.fn(), listSteps: vi.fn()
}));
vi.mock("../../shared/recording/recording-store.ts", () => store);
let mode: string;
let overlay: unknown;
let events: Record<string, (...args: any[]) => void>;
let scripting: ReturnType<typeof vi.fn>;
let messages: ReturnType<typeof vi.fn>;
const stored: RecordingSession = { id: "r", goal: "示例", tabIds: [1], startedAt: 500, status: "recording", startUrl: "https://example.test", startTitle: "示例" };

// captureVisible 在模块里记着上次截图时间。每例给出新的时间段，打乱顺序时也不会借用上一例的截图配额。
let clock = 0;
beforeEach(() => {
  clock += 5000;
  vi.useFakeTimers({ now: clock }); mode = "off"; overlay = undefined; events = {};
  store.getSession.mockResolvedValue(null); store.recentRequests.mockResolvedValue([]); store.listSteps.mockResolvedValue([]);
  store.putSession.mockResolvedValue(undefined); store.clearRecording.mockResolvedValue(undefined); store.putRequest.mockResolvedValue(undefined);
  scripting = vi.fn().mockResolvedValue([]); messages = vi.fn().mockResolvedValue({ ok: true });
  const event = (name: string) => ({ addListener: (fn: (...args: any[]) => void) => { events[name] = fn; } });
  vi.stubGlobal("chrome", {
    storage: { local: { get: () => Promise.resolve({ "omem.cdpMode": mode, "omem.record.overlay": overlay }) }, onChanged: event("storage") },
    runtime: { sendMessage: vi.fn().mockResolvedValue(undefined) },
    permissions: { contains: vi.fn().mockResolvedValue(true) }, scripting: { executeScript: scripting },
    action: { setBadgeText: vi.fn().mockResolvedValue(undefined), setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined) },
    tabs: { get: vi.fn().mockResolvedValue({ url: "https://example.test", title: "示例" }), sendMessage: messages, onCreated: event("created"), onUpdated: event("updated") },
    webRequest: Object.fromEntries(["onBeforeRequest", "onSendHeaders", "onBeforeRedirect", "onCompleted", "onErrorOccurred"].map(name => [name, event(name)]))
  });
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetAllMocks(); });
const sender = (id = 1) => ({ tab: { id } } as chrome.runtime.MessageSender);

it("已打开页面开始时补注入，停止关闭，接着录开启，新标签页按 opener 跟随", async () => {
  const service = createRecordingService(); service.install();
  expect(await service.handleMessage({ type: "omem-record:hook-state" }, sender())).toMatchObject({ tapBodies: false });
  expect(await service.handleMessage({ type: "omem-record:start", goal: "示例", tabId: 1 }, {})).toEqual({ ok: true });
  expect(scripting).toHaveBeenCalledWith(expect.objectContaining({ world: "MAIN", files: ["inject/page-hook.js"], target: { tabId: 1, allFrames: true } }));
  expect(scripting).toHaveBeenCalledWith(expect.objectContaining({ world: "ISOLATED", files: ["inject/page-bridge.js"] }));
  const since = Date.now();
  expect(await service.handleMessage({ type: "omem-record:hook-state" }, sender())).toMatchObject({ tapBodies: true, since });
  expect(await service.handleMessage({ type: "omem-record:hook-state" }, sender(2))).toMatchObject({ tapBodies: false });
  events.created({ id: 2, openerTabId: 1 });
  expect(await service.handleMessage({ type: "omem-record:hook-state" }, sender(2))).toMatchObject({ tapBodies: true });
  await service.handleMessage({ type: "omem-record:stop" }, {});
  expect(await service.handleMessage({ type: "omem-record:hook-state" }, sender())).toMatchObject({ tapBodies: false });
  vi.setSystemTime(since + 1000);
  await service.handleMessage({ type: "omem-record:resume" }, {});
  expect(await service.handleMessage({ type: "omem-record:hook-state" }, sender())).toMatchObject({ tapBodies: true, since: since + 1000 });
  expect(store.putSession).toHaveBeenLastCalledWith(expect.objectContaining({ startedAt: since, bodyStartedAt: since + 1000 }));
  await service.handleMessage({ type: "omem-record:discard" }, {});
  expect(await service.handleMessage({ type: "omem-record:hook-state" }, sender())).toMatchObject({ tapBodies: false });
});

it("worker 醒来先恢复录制和最近请求，加载期间的观测排队后照常合并", async () => {
  let resolve!: (value: RecordingSession) => void;
  store.getSession.mockReturnValue(new Promise(r => { resolve = r; }));
  const service = createRecordingService(); service.install();
  const before = { requestId: "w", tabId: 1, timeStamp: 1000, method: "GET", url: "https://example.test/api", type: "xmlhttprequest" };
  events.onBeforeRequest(before); events.onCompleted({ ...before, timeStamp: 1100, statusCode: 200 });
  const query = service.handleMessage({ type: "omem-record:hook-state" }, sender());
  expect(store.putRequest).not.toHaveBeenCalled();
  resolve(structuredClone(stored));
  expect(await query).toMatchObject({ tapBodies: true, sessionId: "r", since: 500 });
  const json = JSON.stringify({ sessionId: "r", at: 1000, method: "GET", url: "https://example.test/api", type: "Fetch", status: 200, mimeType: "application/json", body: '{}', truncated: false, mocked: false });
  expect(await service.handleMessage({ type: "omem-record:hook-body", json }, sender())).toEqual({ ok: true });
  expect(store.putRequest).toHaveBeenLastCalledWith(expect.objectContaining({ source: "hook", responseBody: '{}' }), expect.objectContaining({ requests: 1, bodies: 1 }));
});

it("CDP 开启时不补注入页面钩子，也不接页面正文", async () => {
  mode = "on"; const service = createRecordingService();
  await service.handleMessage({ type: "omem-record:start", goal: "示例", tabId: 1 }, {});
  expect(scripting.mock.calls.some(([options]) => options.world === "MAIN")).toBe(false);
  expect(await service.handleMessage({ type: "omem-record:hook-state" }, sender())).toMatchObject({ tapBodies: false });
  expect(await service.handleMessage({ type: "omem-record:hook-body", json: '{}' }, sender())).toEqual({ ok: false });
});

it("接着录的区间起点在 worker 重醒后保留", async () => {
  store.getSession.mockResolvedValue({ ...stored, bodyStartedAt: 1500 });
  const service = createRecordingService(); service.install();
  expect(await service.handleMessage({ type: "omem-record:hook-state" }, sender())).toMatchObject({ tapBodies: true, since: 1500 });
});

it("录制脚本读不到 storage.local：控制条开关随页面状态给，管理页改了重推；CDP 开关变了让被录页面的桥重问", async () => {
  store.getSession.mockResolvedValue(structuredClone(stored)); store.listSteps.mockResolvedValue([{}, {}]);
  overlay = { bar: false };
  const service = createRecordingService(); service.install();
  expect(await service.handleMessage({ type: "omem-record:page-state" }, sender())).toEqual({ ok: true, recording: true, startedAt: 500, steps: 2, overlay: { bar: false, frame: true } });
  messages.mockClear();
  overlay = { bar: true, frame: false };
  events.storage({ "omem.record.overlay": { newValue: overlay } }, "local");
  await vi.waitFor(() => expect(messages).toHaveBeenCalledWith(1, expect.objectContaining({ type: "omem-record:page-state-changed", overlay: { bar: true, frame: false } })));
  messages.mockClear();
  events.storage({ "omem.cdpMode": { newValue: "on" } }, "local");
  await vi.waitFor(() => expect(messages).toHaveBeenCalledWith(1, { type: "omem-record:hook-sync" }));
  messages.mockClear();
  events.storage({ "omem.cdpMode": { newValue: "on" } }, "session");
  events.storage({ "omem.other": { newValue: 1 } }, "local");
  await vi.advanceTimersByTimeAsync(10);
  expect(messages).not.toHaveBeenCalled();
});

it("停止又接着录，不再为前一段的点击截图或补记换页", async () => {
  store.getSession.mockResolvedValue(structuredClone(stored));
  const service = createRecordingService();
  service.install();
  const capture = vi.fn().mockRejectedValue(new Error("测试不截屏"));
  Object.assign(chrome.tabs, { captureVisibleTab: capture, get: vi.fn().mockResolvedValue({ active: true, windowId: 1, url: "https://example.test/next" }) });
  await service.handleMessage({ type: "omem-record:event", event: { kind: "click", at: Date.now() } }, sender());
  events.updated(1, { url: "https://example.test/next" });
  await service.handleMessage({ type: "omem-record:stop" }, {});
  await service.handleMessage({ type: "omem-record:resume" }, {});
  await vi.advanceTimersByTimeAsync(800);
  expect(capture).not.toHaveBeenCalled();
  expect(store.putStep).toHaveBeenCalledTimes(1);
});

it("同一毫秒点击后提交，步骤带有录制顺序，供读库和分段时还原", async () => {
  store.getSession.mockResolvedValue(structuredClone(stored));
  const service = createRecordingService();
  const at = Date.now();
  for (const kind of ["click", "submit"] as const) await service.handleMessage({ type: "omem-record:event", event: { kind, at } }, sender());
  expect(store.putStep.mock.calls.map(([s]) => [s.at, s.order, s.action.kind])).toEqual([[at, 1, "click"], [at, 2, "submit"]]);
});

it("截图失败后恢复页面浮层，等待截图配额时停止就不再截图", async () => {
  store.getSession.mockResolvedValue(structuredClone(stored));
  const service = createRecordingService();
  const capture = vi.fn().mockRejectedValue(new Error("截图失败"));
  Object.assign(chrome.tabs, { captureVisibleTab: capture, get: vi.fn().mockResolvedValue({ active: true, windowId: 1, url: stored.startUrl }) });
  for (let i = 0; i < 2; i++) await service.handleMessage({ type: "omem-record:event", event: { kind: "click", at: Date.now() } }, sender());
  await vi.advanceTimersByTimeAsync(500);
  expect(capture).toHaveBeenCalledTimes(1);
  expect(messages).toHaveBeenCalledWith(1, { type: "omem-record:capture", hidden: false });
  await service.handleMessage({ type: "omem-record:stop" }, {});
  await vi.advanceTimersByTimeAsync(1200);
  expect(capture).toHaveBeenCalledTimes(1);
});

it.each(["omem-record:delete-step", "omem-record:discard"] as const)("截图还在写入时收到 %s，写完也不会恢复被删的步骤", async (type) => {
  store.getSession.mockResolvedValue(structuredClone(stored));
  const service = createRecordingService();
  Object.assign(chrome.tabs, {
    captureVisibleTab: vi.fn().mockResolvedValue("data:image/jpeg;base64,AA=="),
    get: vi.fn().mockResolvedValue({ active: true, windowId: 1, url: stored.startUrl })
  });
  vi.stubGlobal("fetch", async () => ({ blob: async () => new Blob() }));
  vi.stubGlobal("createImageBitmap", async () => ({ width: 800, close() {} }));

  const steps = new Map<string, RecordedStep>();
  store.putStep.mockImplementation(async (step: RecordedStep) => steps.set(step.id, step));
  store.deleteStep.mockImplementationOnce(async (id: string) => steps.delete(id));
  store.clearRecording.mockImplementationOnce(async () => steps.clear());
  // 先让写图排在删除前面，等清理完成后再把写图结果交给后台。
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  store.putStepImage.mockImplementationOnce(async (id: string) => {
    const updated = { ...steps.get(id)!, screenshot: id };
    steps.set(id, updated);
    await pending;
    return updated;
  });
  await service.handleMessage({ type: "omem-record:event", event: { kind: "click", at: Date.now() } }, sender());
  await vi.advanceTimersByTimeAsync(500);
  expect(store.putStepImage).toHaveBeenCalledTimes(1);
  const id = store.putStep.mock.calls[0][0].id;
  expect(steps.get(id)?.screenshot).toBe(id);
  await service.handleMessage(type === "omem-record:delete-step" ? { type, id } : { type }, {});
  expect(steps.size).toBe(0);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(steps.size).toBe(0);
});
