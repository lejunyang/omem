import { afterEach, expect, it, vi } from "vitest";
import { restrictToTrustedContexts } from "./storage-access.ts";

afterEach(() => vi.restoreAllMocks());

it("支持时把区域设成只给扩展自己的上下文", async () => {
  const setAccessLevel = vi.fn().mockResolvedValue(undefined);
  expect(await restrictToTrustedContexts({ setAccessLevel })).toBe(true);
  expect(setAccessLevel).toHaveBeenCalledWith({ accessLevel: "TRUSTED_CONTEXTS" });
});

it("老版本 Chrome 的 local 没有 setAccessLevel 时照常返回，不抛", async () => {
  expect(await restrictToTrustedContexts({})).toBe(false);
});

it("调用失败时只记警告，后台启动不受影响", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const setAccessLevel = vi.fn().mockRejectedValue(new Error("not supported"));
  expect(await restrictToTrustedContexts({ setAccessLevel })).toBe(false);
  expect(warn).toHaveBeenCalledOnce();
});
