import { afterEach, expect, test, vi } from "vitest";
import { waitCondition } from "../../../../chrome/e2e/wait-condition.ts";

afterEach(() => vi.useRealTimers());

test("异步条件返回 false 时继续等待，实际变为 true 才继续", async () => {
  vi.useFakeTimers();
  let ready = false, continued = false;
  const waiting = waitCondition(async () => ready, 200, 10).then(() => { continued = true; });
  await vi.advanceTimersByTimeAsync(30);
  expect(continued).toBe(false);
  ready = true;
  await vi.advanceTimersByTimeAsync(10);
  await waiting;
  expect(continued).toBe(true);
});

test("异步条件一直为 false 时按期限报告超时", async () => {
  vi.useFakeTimers();
  const output = expect(waitCondition(async () => false, 200, 10)).rejects.toThrow("等待浏览器条件超时");
  await vi.advanceTimersByTimeAsync(220);
  await output;
});
