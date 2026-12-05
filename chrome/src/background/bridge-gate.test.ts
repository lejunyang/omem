import { afterEach, expect, test, vi } from "vitest";
import { createBridgeGate } from "./bridge-gate.ts";
import type { BrowserTask } from "../shared/bridge-protocol.ts";
import type { TaskControl } from "./bridge-client.ts";

const guard = vi.hoisted(() => ({ arm: vi.fn(async () => {}), ready: vi.fn(async () => {}), remove: vi.fn(async () => {}) }));
vi.mock("./bridge-network-guard.ts", () => ({ createBridgeNetworkGuard: () => guard }));
vi.mock("./page-hook-registration.ts", () => ({ injectPageBridge: vi.fn(async () => {}) }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

test("子文档握手可报告内部失败，不能解除主文档启动保护或用旧文档报错", async () => {
  let listener!: (message: unknown, sender: chrome.runtime.MessageSender, reply: (value: any) => void) => unknown;
  const event = () => ({ addListener: vi.fn() });
  const area = { get: async () => ({ "omem.assistant.sites": ["example.test"] }), set: async () => {} };
  vi.stubGlobal("chrome", { storage: { local: area, session: area }, runtime: { onMessage: { addListener: (value: typeof listener) => { listener = value; } } },
    tabs: { get: async () => ({ id: 1, url: "https://example.test/page" }), sendMessage: async () => ({}), onUpdated: event(), onRemoved: event() },
    webRequest: { onSendHeaders: event(), onHeadersReceived: event(), onErrorOccurred: event(), onCompleted: event() } });
  const config = { request: async () => ({ revision: "1", watch: [], siteWriteMethods: ["POST", "PUT", "PATCH", "DELETE"] }) };
  const bridge = { client: { config: () => config, connected: () => true } } as unknown as Parameters<typeof createBridgeGate>[0];
  const gate = createBridgeGate(bridge); gate.install();
  const task: BrowserTask = { taskId: "task", runId: "run", kind: "act", tabId: 1, args: { origin: "https://example.test", steps: [] }, expiresAt: Date.now() + 10_000 };
  const control: TaskControl = { signal: new AbortController().signal,
    state: { taskId: "task", runId: "run", kind: "act", tabId: 1, phase: "running", steps: [], index: 0, results: [] },
    checkpoint: async () => {}, update: async () => {} };
  await gate.prepare(1, task, control);
  const main = { tab: { id: 1 }, frameId: 0, documentId: "main", url: "https://example.test/page" } as chrome.runtime.MessageSender;
  const child = { ...main, frameId: 1, documentId: "child" };
  const message = (type: string, sender: chrome.runtime.MessageSender, fields = {}) => new Promise<any>(resolve => listener({ type, ...fields }, sender, resolve));
  const { state } = await message("omem-bridge:hook-state", child);
  await message("omem-bridge:hook-ready", child, { epoch: state.epoch, documentId: "child" });
  expect(guard.ready).not.toHaveBeenCalled();
  await message("omem-bridge:hook-ready", main, { epoch: state.epoch, documentId: "main" });
  expect(guard.ready).toHaveBeenCalledTimes(1);
  await message("omem-bridge:request-failed", { ...child, documentId: "old-child" }, { raw: JSON.stringify({ epoch: state.epoch, error: "旧文档错误" }) });
  expect(() => gate.assert("task")).not.toThrow();
  await message("omem-bridge:request-failed", child, { raw: JSON.stringify({ epoch: state.epoch, error: "子文档内部错误，请求未发出" }) });
  expect(() => gate.assert("task")).toThrow("子文档内部错误，请求未发出");
  await gate.suspend("task");
});

test("无租约时离线后台也返回真实文档的无任务状态，不读连接和站点", async () => {
  let listener!: (message: unknown, sender: chrome.runtime.MessageSender, reply: (value: any) => void) => unknown;
  const event = () => ({ addListener: vi.fn() });
  const local = { get: vi.fn(async () => { throw new Error("不应读取站点"); }) };
  vi.stubGlobal("chrome", { storage: { local, session: { get: async () => ({}), set: async () => {} } },
    runtime: { onMessage: { addListener: (value: typeof listener) => { listener = value; } } },
    tabs: { onUpdated: event(), onRemoved: event() },
    webRequest: { onSendHeaders: event(), onHeadersReceived: event(), onErrorOccurred: event(), onCompleted: event() } });
  const gate = createBridgeGate({} as Parameters<typeof createBridgeGate>[0]); gate.install();
  const sender = { tab: { id: 1 }, frameId: 0, documentId: "manual", url: "https://example.test/page" } as chrome.runtime.MessageSender;
  const response = await new Promise<any>(resolve => listener({ type: "omem-bridge:hook-state" }, sender, resolve));
  expect(response).toMatchObject({ ok: true, state: { active: false, documentId: "manual" } });
  expect(local.get).not.toHaveBeenCalled(); expect(guard.arm).not.toHaveBeenCalled();
});

test("Service Worker 重启按保存的租约通知原文档重新握手，旧许可撤销后手动请求恢复", async () => {
  const { createHookGate } = await import("../inject/hook-gate.ts");
  const { installGateBridge } = await import("../inject/gate-bridge.ts");
  const document = new EventTarget(); vi.stubGlobal("document", document); vi.stubGlobal("window", new EventTarget());
  type Listener = (message: any, sender: chrome.runtime.MessageSender, reply: (value: any) => void) => unknown;
  let background!: Listener; let content!: Listener;
  const event = () => ({ addListener: vi.fn() });
  const sender = { tab: { id: 1 }, frameId: 0, documentId: "document", url: "https://example.test/page" } as chrome.runtime.MessageSender;
  const sendMessage = vi.fn((m: unknown) => new Promise(resolve => background(m, sender, resolve)));
  const sync = vi.fn((_: number, m: unknown) => new Promise(resolve => content(m, {}, resolve)));
  const saved = { "omem.bridge.leases": [1] };
  vi.stubGlobal("chrome", { storage: { local: { get: async () => ({}) }, session: { get: async () => saved, set: async () => {} } },
    runtime: { sendMessage, onMessage: { addListener: (fn: Listener) => { content = fn; } } },
    tabs: { sendMessage: sync, onUpdated: event(), onRemoved: event() },
    webRequest: { onSendHeaders: event(), onHeadersReceived: event(), onErrorOccurred: event(), onCompleted: event() } });
  const hook = createHookGate();
  const old = { active: true, epoch: "old-task", documentId: "document", sites: ["example.test"], expiresAt: Date.now() + 10_000,
    watch: { revision: "1", watch: [], siteWriteMethods: ["PUT"] } };
  background = (m, _sender, reply) => { if (m.type !== "omem-bridge:judge") reply({ ok: true, state: old }); };
  installGateBridge(); await vi.waitFor(() => expect(hook.active()).toBe(true));
  const waiting = expect(hook.before({ method: "PUT", url: "https://example.test/save" })).rejects.toThrow("任务已停止");
  // 重建后台对象，丢失执行中的 Promise；沿用 session 里的标签页，不恢复旧任务。
  chrome.runtime.onMessage.addListener = fn => { background = fn as Listener; };
  const restarted = createBridgeGate({} as Parameters<typeof createBridgeGate>[0]); restarted.install();
  await waiting;
  expect(sync).toHaveBeenCalledWith(1, { type: "omem-bridge:gate-sync" });
  expect(hook.initialized()).toBe(true); expect(hook.active()).toBe(false);
  expect(hook.ready("PUT")).toBeUndefined();
  expect(hook.before({ method: "PUT", url: "https://example.test/save" })).toBeUndefined();
});
