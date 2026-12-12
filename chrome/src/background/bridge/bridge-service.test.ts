import { afterEach, expect, test, vi } from "vitest";
import { createBridgeService } from "./bridge-service.ts";
import { omemRequest } from "../../shared/omem-client.ts";
import type { BrowserTask } from "../../shared/bridge/bridge-protocol.ts";
import type { OmemConnection } from "../../shared/connections.ts";
import type { StorageItems } from "../../shared/extension-storage.ts";

vi.mock("../../shared/omem-client.ts", () => ({ omemRequest: vi.fn() }));
vi.mock("../actuator/actuator-page.ts", () => ({ actuatorScene: vi.fn() }));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

/** 使用真实 configure 与 storage 监听，网络只替换 HTTP 适配层。 */
async function fixture(peer = false) {
  vi.useFakeTimers();
  const connection: OmemConnection = { id: "current", kind: "local", name: "测试连接", url: "https://omem.example.test", token: "om_fixture", createdAt: 1, user: { id: "owner", name: "用户 A" } };
  const local: StorageItems = { "omem.connections": [connection, ...(peer ? [{ ...connection, id: "peer", kind: "peer", via: "current", peer: "device" }] : [])],
    "omem.connection.active": peer ? "peer" : "current", "omem.assistant.sites": ["a.example.test", "b.example.test"], "omem.bridge.identity": { id: "browser", name: "测试浏览器" } };
  const session: StorageItems = {};
  let changed!: (changes: Record<string, unknown>, area: string) => void;
  const event = () => ({ addListener: vi.fn() });
  const storage = (items: StorageItems) => ({ get: async () => items, set: async (patch: StorageItems) => { Object.assign(items, structuredClone(patch)); } });
  vi.stubGlobal("chrome", {
    storage: { local: storage(local), session: storage(session), onChanged: { addListener: (fn: typeof changed) => { changed = fn; } } },
    runtime: { getManifest: () => ({ version: "1" }), getURL: (path: string) => "chrome-extension://test/" + path,
      sendMessage: vi.fn(async () => {}), onMessage: event(), onConnect: event() },
    alarms: { create: vi.fn(), onAlarm: event() },
    tabs: { query: async () => [], onActivated: event() }, idle: { onStateChanged: event() }, windows: { onFocusChanged: event() }
  });
  const packets: BrowserTask[] = [];
  vi.mocked(omemRequest).mockImplementation(async (_endpoint, path) => (path.includes("/poll?") ? { tasks: packets.splice(0) } : path.includes("/pending?") ? { pending: [] } : { ok: true }) as never);
  let release!: () => void;
  const execute = vi.fn(async (_task, control) => {
    await new Promise<void>((resolve, reject) => {
      release = resolve;
      control.signal.addEventListener("abort", () => reject(control.signal.reason), { once: true });
    });
    await control.checkpoint();
    return { ok: true };
  });
  const service = createBridgeService(execute);
  service.install();
  const flush = async () => { for (let i = 0; i < 80; i++) await Promise.resolve(); };
  await flush();
  expect(service.client.connected()).toBe(true);
  async function update(patch: StorageItems) {
    Object.assign(local, structuredClone(patch));
    changed(Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, { newValue: value }])), "local");
    await flush();
  }
  async function start() {
    const task: BrowserTask = { taskId: "task", runId: "run", kind: "read", tabId: 1, args: {}, expiresAt: Date.now() + 10_000 };
    packets.push(task); await service.client.tick(); await flush();
    expect(execute).toHaveBeenCalledTimes(1);
    return service.client.active().get(task.taskId)!.abort.signal;
  }
  return { service, local, connection, update, start, execute, flush, release: () => release() };
}

test.each([false, true])("无关连接增改删和显示信息不打断当前任务（peer=%s）", async peer => {
  const f = await fixture(peer); const signal = await f.start();
  const config = f.service.client.config();
  const helloCount = () => vi.mocked(omemRequest).mock.calls.filter(([, path]) => path.endsWith("/hello")).length;
  const before = helloCount();
  const connections = f.local["omem.connections"] as OmemConnection[];
  const other = { ...f.connection, id: "other", url: "https://other.example.test" };
  for (const list of [[...connections, other], [other, ...connections.map(c => ({ ...c, name: "重命名", space: "project-a" }))], connections]) {
    await f.update({ "omem.connections": list });
    expect(f.service.client.config()).toBe(config);
    expect(signal.aborted).toBe(false);
    expect(helloCount()).toBe(before);
  }
  await f.update({ "omem.assistant.sites": ["b.example.test", "a.example.test", "a.example.test"] });
  expect(signal.aborted).toBe(false); expect(f.service.client.config()).toBe(config);
  f.release(); await f.flush();
  expect(f.service.journal.entries()[0]?.result).toEqual({ ok: true });
});

test.each(["switch", "endpoint", "token", "user", "sites", "identity", "peer-endpoint", "peer-token", "peer-user"])("生效配置改变确实停止任务：%s", async change => {
  const f = await fixture(change.startsWith("peer-")); const signal = await f.start();
  const connections = f.local["omem.connections"] as OmemConnection[];
  const patches: Record<string, StorageItems> = {
    switch: { "omem.connections": [...connections, { ...f.connection, id: "other" }], "omem.connection.active": "other" },
    endpoint: { "omem.connections": [{ ...f.connection, url: "https://other.example.test" }] },
    token: { "omem.connections": [{ ...f.connection, token: "om_new" }] },
    user: { "omem.connections": [{ ...f.connection, user: { id: "other-user", name: "用户 B" } }] },
    sites: { "omem.assistant.sites": [] },
    identity: { "omem.bridge.identity": { id: "new-browser", name: "测试浏览器" } },
    "peer-endpoint": { "omem.connections": connections.map(c => c.id === "current" ? { ...c, url: "https://other.example.test" } : c) },
    "peer-token": { "omem.connections": connections.map(c => c.id === "current" ? { ...c, token: "om_new" } : c) },
    "peer-user": { "omem.connections": connections.map(c => c.id === "current" ? { ...c, user: { id: "other-user", name: "用户 B" } } : c) }
  };
  await f.update(patches[change]!);
  expect(signal.aborted).toBe(true);
  expect(f.service.journal.entries()[0]?.result?.error).toMatch(/连接或站点名单已改变/);
});

test("CDP 与连接同时变化：进行中的任务按 CDP 开关变了停下；CDP 开着照常领取执行，关闭后也可以", async () => {
  const f = await fixture(); const signal = await f.start();
  await f.update({ "omem.cdpMode": "on", "omem.connections": [{ ...f.connection, token: "om_new" }] });
  expect(signal.aborted).toBe(true);
  expect(f.service.journal.entries()[0]?.result?.error).toMatch(/CDP 开关变了/);
  // CDP 开着的新任务照常到执行器（写请求由页面钩子和网络层两道闸判定）。
  const request = vi.mocked(omemRequest);
  const packet = (id: string): BrowserTask => ({ taskId: id, runId: "run", kind: "read", tabId: 1, args: {}, expiresAt: Date.now() + 10_000 });
  request.mockImplementationOnce(async () => ({ tasks: [packet("cdp")] }) as never);
  await f.service.client.tick(); await f.flush(); f.release(); await f.flush();
  expect(f.service.journal.entries().find(e => e.taskId === "cdp")?.result?.ok).toBe(true);
  expect(f.execute).toHaveBeenCalledTimes(2);
  await f.update({ "omem.cdpMode": "off" });
  request.mockImplementationOnce(async () => ({ tasks: [packet("off")] }) as never);
  await f.service.client.tick(); await f.flush(); f.release(); await f.flush();
  expect(f.service.journal.entries().find(e => e.taskId === "off")?.result?.ok).toBe(true);
});

test.each(["omem.assistant.sites", "omem.connections"])("CDP 开启且 %s 清空时，进行中的任务仍报告 CDP", async key => {
  const f = await fixture(); const signal = await f.start();
  await f.update({ "omem.cdpMode": "on", [key]: [] });
  expect(f.service.client.config()).toBeNull();
  expect(signal.aborted).toBe(true);
  expect(f.service.journal.entries()[0]?.result?.error).toMatch(/CDP/);
});
test("标签页独立开关启用空名单通道，关掉后空名单不再连接", async () => {
  const f = await fixture();
  await f.update({ "omem.assistant.sites": [], "omem.tabs.settings": { allowAssistant: true } });
  expect(f.service.client.config()).toMatchObject({ sites: [], allowTabs: true });
  expect(f.service.snapshot().enabled).toBe(true);
  await f.update({ "omem.tabs.settings": { allowAssistant: false } });
  expect(f.service.client.config()).toBeNull(); expect(f.service.snapshot().enabled).toBe(false);
});
