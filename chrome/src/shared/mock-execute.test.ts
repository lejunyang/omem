import { expect, it, vi } from "vitest";
import { resolveVariant, needsUpstream, delayVariant } from "./mock-execute.ts";
const base = { id: "one", label: "返回" };
const real = (text: () => Promise<string>) => ({ text, status: 201, headers: { "content-type": "application/json", "content-length": "8" } });

it("固定响应和断网在请求阶段接管，纯透传保留原始流", async () => {
  expect(needsUpstream({ ...base, fail: true })).toBe(false);
  const fixed = { ...base, body: false, status: 409 };
  expect(needsUpstream(fixed)).toBe(false);
  expect(await resolveVariant(fixed, null, vi.fn())).toMatchObject({ output: { status: 409, body: "false" } });
  const read = vi.fn();
  expect(await resolveVariant({ ...base, passthrough: true }, real(read), vi.fn())).toEqual({ patchMiss: false });
  expect(read).not.toHaveBeenCalled();
});

it("补丁只改 JSON，原状态和响应头保留，长度随新正文计算", async () => {
  const result = await resolveVariant({ ...base, patch: { a: null, b: 2 } }, real(async () => '{"a":1}'), vi.fn());
  expect(result).toEqual({ patchMiss: false, output: { body: '{"b":2}', headers: { "content-type": "application/json" }, status: 201 } });
});

it.each([async () => "plain text", async () => { throw new TypeError("断流"); }])("解析或读正文失败时让执行路径保留原结果", async text => {
  expect(await resolveVariant({ ...base, patch: { a: 2 } }, real(text), vi.fn())).toEqual({ patchMiss: true });
});

it("取消延迟时释放定时器，并使用调用方的取消原因", async () => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    const variant = { ...base, delayMs: 2000 };
    const waiting = delayVariant(variant, controller.signal);
    const reason = new DOMException("取消请求", "AbortError");
    controller.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    await expect(delayVariant(variant, controller.signal)).rejects.toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
