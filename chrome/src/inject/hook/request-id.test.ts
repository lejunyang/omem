import { afterEach, expect, test, vi } from "vitest";
import { requestId } from "./request-id.ts";
afterEach(() => vi.unstubAllGlobals());
test("非安全上下文没有 crypto.randomUUID，标识仍有界且唯一", () => {
  vi.stubGlobal("crypto", {});
  vi.spyOn(Date, "now").mockReturnValue(1);
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const ids = Array.from({ length: 1000 }, requestId);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids.every(id => id.length <= 128)).toBe(true);
  vi.restoreAllMocks();
});
