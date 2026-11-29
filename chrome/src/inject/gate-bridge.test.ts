import { afterEach, expect, test, vi } from "vitest";
import { installGateBridge } from "./gate-bridge.ts";
import { GATE_STATE, inactiveGate } from "../shared/bridge-hook.ts";
afterEach(() => vi.unstubAllGlobals());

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
