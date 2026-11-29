import { afterEach, expect, test, vi } from "vitest";
import { sendHookRequest } from "./hook-send.ts";
import type { GatePermit } from "./hook-gate.ts";

afterEach(() => vi.unstubAllGlobals());
function setup() {
  vi.stubGlobal("window", {});
  const permit: GatePermit = { sending: vi.fn(async () => undefined), assert: vi.fn(), release: vi.fn() };
  const native = vi.fn<typeof fetch>(async () => new Response("ok"));
  return { permit, native };
}

test("发送确认期间撤销任务，原生网络零调用", async () => {
  const { permit, native } = setup();
  let confirm!: () => void;
  permit.sending = () => new Promise<void>(r => { confirm = r; });
  const result = sendHookRequest(native, "https://example.test/save", { method: "POST" }, "POST", permit);
  expect(native).not.toHaveBeenCalled();
  permit.assert = () => { throw new Error("任务已撤销"); }; confirm();
  await expect(result).rejects.toThrow("任务已撤销"); expect(native).not.toHaveBeenCalled();
});

for (const method of ["POST", "PUT", "PATCH", "DELETE"]) test(`${method} 的许可只发送原地址，所有跳转拒绝`, async () => {
  const { permit, native } = setup();
  for (const response of [new Response(null, { status: 307 }), new Response(null, { status: 308 }), Object.defineProperty(new Response(), "type", { value: "opaqueredirect" })]) {
    native.mockResolvedValueOnce(response);
    await expect(sendHookRequest(native, "https://example.test/save", { method, redirect: "follow" }, method, permit)).rejects.toThrow("重定向");
    expect(native.mock.lastCall?.[1]).toEqual({ method, redirect: "manual" });
  }
});

test("无任务的原参数原样转交，允许原生重定向；读取也不改跳转设置", async () => {
  const { native, permit } = setup();
  const init: RequestInit = { method: "POST", redirect: "follow" };
  native.mockResolvedValue(new Response(null, { status: 307 }));
  await sendHookRequest(native, "https://example.test/save", init, "POST");
  expect(native.mock.lastCall?.[1]).toBe(init);
  await sendHookRequest(native, "https://example.test/read", undefined, "GET", permit);
  expect(native.mock.lastCall?.[1]).toBeUndefined();
});
