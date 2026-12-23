import { afterEach, expect, test, vi } from "vitest";
import { installGateBridge } from "./gate-bridge.ts";
import { createHookGate } from "./hook-gate.ts";
import { GATE_REQUEST, GATE_STATE, GATE_HANDSHAKE_FAILURE, inactiveGate, parseGateRequest } from "../../shared/bridge/bridge-hook.ts";
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

test("首次握手失败后，保存重新查询后台；无任务时立即恢复", async () => {
  vi.useFakeTimers();
  const document = new EventTarget(); vi.stubGlobal("document", document); vi.stubGlobal("window", new EventTarget());
  const sendMessage = vi.fn().mockResolvedValueOnce({ ok: false, error: "后台启动中" })
    .mockResolvedValue({ ok: true, state: { ...inactiveGate(), documentId: "document" } });
  vi.stubGlobal("chrome", { runtime: { sendMessage, onMessage: { addListener: vi.fn() } } });
  const gate = createHookGate(); installGateBridge();
  await vi.advanceTimersByTimeAsync(0);
  const waiting = gate.ready("PUT")!;
  void waiting.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(sendMessage).toHaveBeenCalledTimes(2);
  await waiting;
  expect(gate.initialized()).toBe(true);
  expect(gate.before({ method: "PUT", url: "https://example.test/save" })).toBeUndefined();
});

test("按文档完成后台握手后才向 MAIN 下发状态", async () => {
  const document = new EventTarget(); vi.stubGlobal("document", document); vi.stubGlobal("window", new EventTarget());
  const next = { ...inactiveGate(), active: true, documentId: "document-1", epoch: "task-1" };
  let acknowledge!: (v: unknown) => void;
  const sendMessage = vi.fn((m: { type: string }) => m.type === "omem-bridge:hook-state" ? Promise.resolve({ ok: true, state: next }) : new Promise(r => { acknowledge = r; }));
  vi.stubGlobal("chrome", { runtime: { sendMessage, onMessage: { addListener: vi.fn() } } });
  const states: unknown[] = []; document.addEventListener(GATE_STATE, e => states.push(JSON.parse((e as CustomEvent).detail)));
  installGateBridge(); await Promise.resolve(); await Promise.resolve();
  await vi.waitFor(() => expect(sendMessage).toHaveBeenLastCalledWith({ type: "omem-bridge:hook-ready", epoch: "task-1", documentId: "document-1" }));
  expect(states).toEqual([]);
  acknowledge({ ok: true }); await vi.waitFor(() => expect(states).toEqual([next]));
});

test("没有文档编号的回包不完成握手", async () => {
  const document = new EventTarget(); vi.stubGlobal("document", document); vi.stubGlobal("window", new EventTarget());
  const sendMessage = vi.fn(() => Promise.resolve({ ok: true, state: inactiveGate() }));
  vi.stubGlobal("chrome", { runtime: { sendMessage, onMessage: { addListener: vi.fn() } } });
  const push = vi.fn(); document.addEventListener(GATE_STATE, push);
  installGateBridge(); await Promise.resolve(); await Promise.resolve();
  expect(push).not.toHaveBeenCalled(); expect(sendMessage).toHaveBeenCalledTimes(1);
});

test("后台解除启动闸失败时不下发可发送状态", async () => {
  const document = new EventTarget(); vi.stubGlobal("document", document); vi.stubGlobal("window", new EventTarget());
  const sendMessage = vi.fn((m: { type: string }) => Promise.resolve(m.type === "omem-bridge:hook-state"
    ? { ok: true, state: { ...inactiveGate(), active: true, epoch: "task", documentId: "document" } } : { ok: false }));
  vi.stubGlobal("chrome", { runtime: { sendMessage, onMessage: { addListener: vi.fn() } } });
  const push = vi.fn(); document.addEventListener(GATE_STATE, push);
  installGateBridge(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  expect(push).not.toHaveBeenCalled(); expect(sendMessage).toHaveBeenCalledTimes(2);
});

test("隔离桥传递遮盖后的字面键路径，后台消息解析保持 JSON 引号边界", async () => {
  const document = new EventTarget(); vi.stubGlobal("document", document); vi.stubGlobal("window", new EventTarget());
  const state = { ...inactiveGate(), active: true, epoch: "task", documentId: "document" };
  const sendMessage = vi.fn(async (m: { type: string }) => m.type === "omem-bridge:hook-state" ? { ok: true, state } : { ok: true });
  vi.stubGlobal("chrome", { runtime: { sendMessage, onMessage: { addListener: vi.fn() } } });
  const ready = vi.fn(); document.addEventListener(GATE_STATE, ready);
  installGateBridge(); await vi.waitFor(() => expect(ready).toHaveBeenCalled());
  document.dispatchEvent(new CustomEvent(GATE_REQUEST, { detail: JSON.stringify({ id: "write", epoch: "task", method: "POST", url: "https://example.test/write",
    body: JSON.stringify({ items: [{ amount: 5, "amount.secret": { value: "literal-secret" }, payload: { secret: "nested-secret" } }] }) }) }));
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "omem-bridge:judge" })));
  const message = sendMessage.mock.calls.find(([m]) => m.type === "omem-bridge:judge")![0] as unknown as { raw: string };
  const input = parseGateRequest(message.raw)!;
  expect(input.redactedBodyPaths).toEqual(['$.items[0]["amount.secret"]', "$.items[0].payload.secret"]);
  expect(JSON.parse(input.body!)).toEqual({ items: [{ amount: 5, "amount.secret": "[REDACTED]", payload: { secret: "[REDACTED]" } }] });
  expect(message.raw).not.toMatch(/literal-secret|nested-secret/);
});

test.each([
  ["hook-state", { ok: false, error: "状态查询失败" }, { ok: true }, "状态查询失败"],
  ["document", { ok: true, state: inactiveGate() }, { ok: true }, "没有确认当前页面"],
  ["hook-ready", { ok: true, state: { ...inactiveGate(), active: true, epoch: "task", documentId: "document" } }, { ok: false, error: "启动保护解除失败" }, "启动保护解除失败"],
])("握手失败在诊断保留阶段 %s，且不下发状态", async (stage, state, ready, error) => {
  const document = new EventTarget(); vi.stubGlobal("document", document); vi.stubGlobal("window", new EventTarget());
  const sendMessage = vi.fn(async (m: { type: string }) => m.type === "omem-bridge:hook-state" ? state : ready);
  vi.stubGlobal("chrome", { runtime: { sendMessage, onMessage: { addListener: vi.fn() } } });
  const failures: { stage: string; error: string }[] = [];
  const push = vi.fn(); document.addEventListener(GATE_STATE, push);
  document.addEventListener(GATE_HANDSHAKE_FAILURE, e => failures.push(JSON.parse((e as CustomEvent).detail)));
  installGateBridge(); await vi.waitFor(() => expect(failures).toHaveLength(1));
  expect(failures[0]).toMatchObject({ stage, error: expect.stringContaining(error) });
  expect(push).not.toHaveBeenCalled();
});

test("后台完全不回话七秒后失败并记录，醒来后下一笔保存重新握手", async () => {
  vi.useFakeTimers();
  const document = new EventTarget(); vi.stubGlobal("document", document); vi.stubGlobal("window", new EventTarget());
  const sendMessage = vi.fn().mockImplementationOnce(() => new Promise(() => {}))
    .mockResolvedValue({ ok: true, state: { ...inactiveGate(), documentId: "document" } });
  vi.stubGlobal("chrome", { runtime: { sendMessage, onMessage: { addListener: vi.fn() } } });
  const failures: { stage: string; error: string }[] = [];
  document.addEventListener(GATE_HANDSHAKE_FAILURE, e => failures.push(JSON.parse((e as CustomEvent).detail)));
  const gate = createHookGate(); installGateBridge();
  const failed = expect(gate.ready("PUT")).rejects.toThrow("omem 扩展没响应，请到扩展管理页重新加载 omem 扩展，再刷新页面");
  await vi.advanceTimersByTimeAsync(6999); expect(failures).toEqual([]);
  await vi.advanceTimersByTimeAsync(1); await failed;
  expect(failures).toEqual(expect.arrayContaining([expect.objectContaining({ stage: "hook-state" }), expect.objectContaining({ stage: "timeout" })]));
  const recovered = gate.ready("PUT")!; await vi.advanceTimersByTimeAsync(0); await recovered;
  expect(sendMessage).toHaveBeenCalledTimes(2); expect(gate.active()).toBe(false);
});

test("BFCache 恢复重新握手，旧文档的迟到回包不复活任务", async () => {
  const document = new EventTarget(); vi.stubGlobal("document", document); vi.stubGlobal("window", new EventTarget());
  let stale!: (v: unknown) => void;
  const sendMessage = vi.fn().mockImplementationOnce(() => new Promise(r => { stale = r; }))
    .mockResolvedValue({ ok: true, state: { ...inactiveGate(), documentId: "document" } });
  vi.stubGlobal("chrome", { runtime: { sendMessage, onMessage: { addListener: vi.fn() } } });
  const gate = createHookGate(); installGateBridge();
  window.dispatchEvent(new Event("pagehide"));
  expect(gate.initialized()).toBe(false);
  const show = new Event("pageshow"); Object.defineProperty(show, "persisted", { value: true }); window.dispatchEvent(show);
  await vi.waitFor(() => expect(gate.initialized()).toBe(true));
  stale({ ok: true, state: { ...inactiveGate(), active: true, epoch: "old", documentId: "document" } });
  await Promise.resolve(); await Promise.resolve();
  expect(gate.active()).toBe(false); expect(sendMessage).toHaveBeenCalledTimes(2);
});

test("诊断缓冲晚于握手失败安装时仍能看到失败阶段", async () => {
  const document = new EventTarget(); vi.stubGlobal("document", document); vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("chrome", { runtime: { sendMessage: async () => ({ ok: false, error: "状态查询失败" }), onMessage: { addListener: vi.fn() } } });
  const failure = vi.fn(); document.addEventListener(GATE_HANDSHAKE_FAILURE, failure);
  installGateBridge(); await vi.waitFor(() => expect(failure).toHaveBeenCalled());
  const { installRuntimeBuffer } = await import("../diagnostic/buffer.ts");
  installRuntimeBuffer(true);
  const errors = JSON.parse(window.__omemRuntimeBuffer!.dump()).errors;
  expect(errors).toEqual([{ type: "error", at: expect.any(Number), message: "omem 握手失败（hook-state）：状态查询失败" }]);
});
