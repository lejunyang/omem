import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createHookGate } from "./hook-gate.ts";
import { GATE_COMPLETE, GATE_REQUEST, GATE_REPLY, GATE_STATE, GATE_SENDING, GATE_SEND_REPLY, inactiveGate } from "../../shared/bridge/bridge-hook.ts";
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
beforeEach(() => vi.stubGlobal("window", new EventTarget()));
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

test("新文档等待握手，默认 inactive 不解除；无任务状态确认后不判定", async () => {
  const doc = new EventTarget(); vi.stubGlobal("document", doc);
  const gate = createHookGate(); const request = vi.fn(); doc.addEventListener(GATE_REQUEST, request);
  let ready = false; const waiting = gate.ready("POST")!.then(() => { ready = true; });
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify(inactiveGate()) }));
  await Promise.resolve(); expect(ready).toBe(false);
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify({ ...inactiveGate(), documentId: "document-1" }) }));
  await waiting;
  expect(gate.before({ method: "POST", url: "https://example.test/api" })).toBeUndefined();
  expect(request).not.toHaveBeenCalled();
});

test("握手超时与调用者取消都明确失败", async () => {
  vi.useFakeTimers(); const doc = new EventTarget(); vi.stubGlobal("document", doc);
  const gate = createHookGate();
  const waiting = expect(gate.ready("POST")).rejects.toThrow("omem 扩展没响应，请到扩展管理页重新加载 omem 扩展，再刷新页面");
  await vi.advanceTimersByTimeAsync(6999); expect(gate.initialized()).toBe(false);
  await vi.advanceTimersByTimeAsync(1); await waiting;
  const abort = new AbortController(); const cancelled = expect(gate.ready("POST", abort.signal)).rejects.toThrow("停止");
  abort.abort(new Error("停止")); await cancelled;
});

test("许可与无许可请求的发送范围都绑定原文档", async () => {
  const doc = new EventTarget(); vi.stubGlobal("document", doc); const gate = createHookGate();
  const state = { active: true, epoch: "task", documentId: "first", sites: ["example.test"], expiresAt: Date.now() + 5000, watch: { revision: "1", watch: [], siteWriteMethods: [] } };
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify(state) }));
  const scope = gate.scope();
  doc.addEventListener(GATE_REQUEST, e => doc.dispatchEvent(new CustomEvent(GATE_REPLY, { detail: JSON.stringify({ id: JSON.parse((e as CustomEvent).detail).id, ok: true }) })));
  const permit = await gate.before({ method: "POST", url: "https://example.test/api" });
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify({ ...state, documentId: "second" }) }));
  expect(() => scope.assert()).toThrow("页面或任务范围已变化");
  expect(() => permit!.assert()).toThrow("已停止");
  permit!.release();
});

test("获准不报告完成，发送结果只交一次并带原请求与任务范围", async () => {
  const doc = new EventTarget(); vi.stubGlobal("document", doc); const gate = createHookGate();
  const complete: unknown[] = []; let id = "";
  doc.addEventListener(GATE_COMPLETE, e => complete.push(JSON.parse((e as CustomEvent).detail)));
  doc.addEventListener(GATE_REQUEST, e => { id = JSON.parse((e as CustomEvent).detail).id; doc.dispatchEvent(new CustomEvent(GATE_REPLY, { detail: JSON.stringify({ id, ok: true }) })); });
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify({ active: true, epoch: "task", sites: ["example.test"], expiresAt: Date.now() + 5000, watch: { revision: "1", watch: [], siteWriteMethods: [] } }) }));
  const permit = await gate.before({ method: "POST", url: "https://example.test/api" });
  expect(complete).toEqual([]);
  permit!.release(new Error("发送失败")); permit!.release();
  expect(complete).toEqual([{ id, epoch: "task", ok: false, error: "发送失败" }]);
});

test("原文档离开撤销尚未发送的许可，恢复相同状态也不能复活", async () => {
  const doc = new EventTarget(); vi.stubGlobal("document", doc); const gate = createHookGate();
  const state = { active: true, epoch: "task", sites: ["example.test"], expiresAt: Date.now() + 5000, watch: { revision: "1", watch: [], siteWriteMethods: [] } };
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify(state) }));
  doc.addEventListener(GATE_REQUEST, e => doc.dispatchEvent(new CustomEvent(GATE_REPLY, { detail: JSON.stringify({ id: JSON.parse((e as CustomEvent).detail).id, ok: true }) })));
  const permit = await gate.before({ method: "POST", url: "https://example.test/save" });
  window.dispatchEvent(new Event("pagehide"));
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify(state) }));
  expect(() => permit!.assert()).toThrow("已停止"); permit!.release();
});

test("发送入口先等后台确认，等待中撤销仍拒绝发送", async () => {
  const doc = new EventTarget(); vi.stubGlobal("document", doc); const gate = createHookGate();
  const state = { active: true, epoch: "task", sites: ["example.test"], expiresAt: Date.now() + 5000, watch: { revision: "1", watch: [], siteWriteMethods: [] } };
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify(state) }));
  doc.addEventListener(GATE_REQUEST, e => doc.dispatchEvent(new CustomEvent(GATE_REPLY, { detail: JSON.stringify({ id: JSON.parse((e as CustomEvent).detail).id, ok: true }) })));
  let id = ""; doc.addEventListener(GATE_SENDING, e => { id = JSON.parse((e as CustomEvent).detail).id; });
  const permit = (await gate.before({ method: "POST", url: "https://example.test/api" }))!;
  let sent = false; const sending = permit.sending().then(() => { sent = true; });
  await Promise.resolve(); expect(sent).toBe(false);
  doc.dispatchEvent(new CustomEvent(GATE_SEND_REPLY, { detail: JSON.stringify({ id, ok: true }) }));
  await sending; expect(sent).toBe(true);
  const stopped = expect(permit.sending()).rejects.toThrow("已停止");
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify({ ...state, active: false }) }));
  await stopped; permit.release();
});

test("仅观察模式没有文档握手也不干预手动写请求；升级只收紧", async () => {
  const doc = new EventTarget(); vi.stubGlobal("document", doc); const gate = createHookGate("observer");
  const request = vi.fn(); doc.addEventListener(GATE_REQUEST, request);
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    expect(gate.initialized()).toBe(true); expect(gate.ready(method)).toBeUndefined();
    expect(gate.before({ method, url: "https://example.test/api" })).toBeUndefined();
  }
  expect(request).not.toHaveBeenCalled();
  const observerScope = gate.scope();
  gate.requireBridge(); expect(gate.initialized()).toBe(false);
  expect(() => observerScope.assert()).toThrow("范围已变化");
  let ready = false; const waiting = gate.ready("POST")!.then(() => { ready = true; });
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify(inactiveGate()) }));
  await Promise.resolve(); expect(ready).toBe(false);
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify({ ...inactiveGate(), documentId: "real-document" }) }));
  await waiting; expect(ready).toBe(true);
});

test("登记之前的内部错误也带任务 epoch 回传，手动请求不报任务失败", () => {
  const doc = new EventTarget(); vi.stubGlobal("document", doc);
  const gate = createHookGate(); const failures: unknown[] = [];
  doc.addEventListener("omem:gate-failure", e => failures.push(JSON.parse((e as CustomEvent).detail)));
  gate.failure(new Error("正文读取失败")); expect(failures).toEqual([]);
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify({ ...inactiveGate(), active: true, epoch: "task" }) }));
  gate.failure(new Error("正文读取失败"));
  expect(failures).toEqual([{ epoch: "task", error: expect.stringContaining("正文读取失败") }]);
});

test("尚在等握手的旧写请求离开文档即失败，BFCache 确认不让它继续发送", async () => {
  const doc = new EventTarget(); vi.stubGlobal("document", doc); const gate = createHookGate();
  const waiting = expect(gate.ready("PUT")).rejects.toThrow("原文档已离开");
  window.dispatchEvent(new Event("pagehide")); await waiting;
  expect(gate.initialized()).toBe(false);
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify({ ...inactiveGate(), documentId: "restored" }) }));
  expect(gate.ready("PUT")).toBeUndefined();
});
