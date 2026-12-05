import { afterEach, expect, test, vi } from "vitest";
import { installGateBridge } from "./gate-bridge.ts";
import { createHookGate } from "./hook-gate.ts";
import { GATE_REQUEST, GATE_STATE, inactiveGate, parseGateRequest } from "../shared/bridge-hook.ts";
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
  expect(sendMessage).toHaveBeenLastCalledWith({ type: "omem-bridge:hook-ready", epoch: "task-1", documentId: "document-1" });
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
