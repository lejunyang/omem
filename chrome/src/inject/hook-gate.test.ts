import { afterEach, expect, test, vi } from "vitest";
import { createHookGate } from "./hook-gate.ts";
import { GATE_REQUEST, GATE_REPLY, GATE_STATE } from "../shared/bridge-hook.ts";
afterEach(() => vi.unstubAllGlobals());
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
  await expect(allowed).resolves.toBeUndefined();
  const stopped = gate.before({ method: "POST", url: "https://example.test/api" });
  doc.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify({ ...state, active: false }) }));
  await expect(stopped).rejects.toThrow("任务已停止");
});
