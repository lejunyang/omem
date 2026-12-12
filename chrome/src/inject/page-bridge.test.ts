import { afterEach, expect, it, vi } from "vitest";
import { HOOK_EVENT_BODY, HOOK_EVENT_READY, HOOK_EVENT_RECORDING, HOOK_RECORDING_SYNC } from "../shared/network/page-hook-protocol.ts";

const pending = () => { let resolve!: (value: unknown) => void; const promise = new Promise(resolvePromise => { resolve = resolvePromise; }); return { promise, resolve }; };
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

it("桥先到或钩子 ready 后均查询，旧查询晚回不覆盖停止；坏事件不转发", async () => {
  const document = new EventTarget();
  const queries: ReturnType<typeof pending>[] = [];
  const sendMessage = vi.fn((message: { type: string }) => {
    if (message.type !== "omem-record:hook-state") return Promise.resolve({ ok: true });
    const request = pending(); queries.push(request); return request.promise;
  });
  let listener!: (message: unknown, sender: unknown, reply: (value: unknown) => void) => boolean | undefined;
  vi.stubGlobal("document", document); vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("chrome", { runtime: { sendMessage, onMessage: { addListener: (fn: typeof listener) => { listener = fn; } } }, storage: { local: { get: () => Promise.resolve({}) }, onChanged: { addListener: vi.fn() } } });
  const states: unknown[] = []; document.addEventListener(HOOK_EVENT_RECORDING, event => states.push(JSON.parse((event as CustomEvent).detail)));
  await import("./page-bridge.ts");
  document.dispatchEvent(new CustomEvent(HOOK_EVENT_READY));
  expect(queries).toHaveLength(2);
  const reply = vi.fn(); listener({ type: HOOK_RECORDING_SYNC }, {}, reply);
  queries[2].resolve({ tapBodies: false, sessionId: null });
  await vi.waitFor(() => expect(reply).toHaveBeenCalled());
  queries[0].resolve({ tapBodies: true, sessionId: "old" }); queries[1].resolve({ tapBodies: true, sessionId: "old" });
  await Promise.resolve(); await Promise.resolve();
  expect(states).toEqual([{ tapBodies: false, sessionId: null, since: null }]);
  const baseline = sendMessage.mock.calls.length;
  for (const detail of ["{", "x".repeat(300000), JSON.stringify({ type: "Fetch", body: "spoof" }), { body: "object" }]) {
    document.dispatchEvent(new CustomEvent(HOOK_EVENT_BODY, { detail }));
  }
  expect(sendMessage.mock.calls.length).toBe(baseline);
  const json = JSON.stringify({ sessionId: "record-1", method: "GET", url: "https://example.test/api", status: 200, type: "Fetch", mimeType: "application/json", body: '{}', truncated: false, mocked: false, at: 1 });
  document.dispatchEvent(new CustomEvent(HOOK_EVENT_BODY, { detail: json }));
  expect(sendMessage).toHaveBeenLastCalledWith({ type: "omem-record:hook-body", json });
  listener({ type: HOOK_RECORDING_SYNC }, {}, reply);
  queries[3].resolve({ tapBodies: true, sessionId: "record-1", since: 100 });
  await vi.waitFor(() => expect(states).toHaveLength(2));
  expect(states[1]).toEqual({ tapBodies: true, sessionId: "record-1", since: 100 });
});
