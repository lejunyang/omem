import { afterEach, expect, test, vi } from "vitest";
import { createHookGate } from "./hook-gate.ts";
import { GATE_REQUEST, GATE_REPLY, GATE_STATE } from "../shared/bridge-hook.ts";
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
test("没有任务时所有写请求零判定、零事件", () => {
  const doc = new EventTarget(); vi.stubGlobal("document", doc);
  const request = vi.fn(); doc.addEventListener(GATE_REQUEST, request);
  const gate = createHookGate();
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect(gate.before({ method, url: "https://example.test/api" })).toBeUndefined();
  expect(request).not.toHaveBeenCalled(); expect(gate.active()).toBe(false);
});
test("allow 释放一次；任务撤销使尚未释放的请求失败", async () => {
  const doc = new EventTarget(); vi.stubGlobal("document", doc);
  const gate = createHookGate();
  const state = { active: true, epoch: "task", sites: ["example.test"], expiresAt: Date.now() + 5000, watch: { revision: "1", watch: [], siteWriteMethods: [] } };
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify(state) }));
  let id = ""; doc.addEventListener(GATE_REQUEST, e => { id = JSON.parse((e as CustomEvent).detail).id; });
  const allowed = gate.before({ method: "POST", url: "https://example.test/api" });
  doc.dispatchEvent(new CustomEvent(GATE_REPLY, { detail: JSON.stringify({ id, ok: true }) }));
  const permit = await allowed;
  expect(() => permit?.assert()).not.toThrow();
  const stopped = gate.before({ method: "POST", url: "https://example.test/api" });
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify({ ...state, active: false }) }));
  await expect(stopped).rejects.toThrow("任务已停止");
});

for (const change of ["stop", "replace", "expire"] as const) test(`批准在真正发送前仍受任务范围约束：${change}`, async () => {
  const doc = new EventTarget(); vi.stubGlobal("document", doc);
  const gate = createHookGate();
  const state = { active: true, epoch: "task", sites: ["example.test"], expiresAt: Date.now() + 5000, watch: { revision: "1", watch: [], siteWriteMethods: [] } };
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify(state) }));
  doc.addEventListener(GATE_REQUEST, event => {
    const { id } = JSON.parse((event as CustomEvent).detail);
    doc.dispatchEvent(new CustomEvent(GATE_REPLY, { detail: JSON.stringify({ id, ok: true }) }));
  });
  const permit = await gate.before({ method: "POST", url: "https://example.test/api" });
  expect(() => permit!.assert()).not.toThrow();
  const next = { ...state, ...(change === "stop" ? { active: false } : change === "replace" ? { epoch: "next" } : { expiresAt: Date.now() - 1 }) };
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify(next) }));
  expect(() => permit!.assert()).toThrow(/已停止|已超时/);
  if (change !== "expire") {
    doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify(state) }));
    expect(() => permit!.assert()).toThrow("已停止");
  }
  permit!.release();
});

test("批准绑定原截止时间，后续状态延长不能延长这笔请求", async () => {
  vi.useFakeTimers();
  const doc = new EventTarget(); vi.stubGlobal("document", doc);
  const gate = createHookGate();
  const state = { active: true, epoch: "task", sites: ["example.test"], expiresAt: Date.now() + 1000, watch: { revision: "1", watch: [], siteWriteMethods: [] } };
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify(state) }));
  doc.addEventListener(GATE_REQUEST, event => {
    const { id } = JSON.parse((event as CustomEvent).detail);
    doc.dispatchEvent(new CustomEvent(GATE_REPLY, { detail: JSON.stringify({ id, ok: true }) }));
  });
  const permit = await gate.before({ method: "POST", url: "https://example.test/api" });
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify({ ...state, expiresAt: Date.now() + 5000 }) }));
  vi.advanceTimersByTime(1000);
  expect(() => permit!.assert()).toThrow("已超时");
  permit!.release();
});
