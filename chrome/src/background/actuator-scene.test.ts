import { afterEach, expect, test, vi } from "vitest";
import { actuatorScene } from "./actuator-page.ts";
afterEach(() => vi.unstubAllGlobals());
test("现场读取遇到名单外页面先返回空串，不注入脚本", async () => {
  const executeScript = vi.fn();
  vi.stubGlobal("chrome", { tabs: { get: async () => ({ id: 1, url: "https://outside.test/" }) }, scripting: { executeScript } });
  expect(await actuatorScene(1, ["example.test"])).toBe("");
  expect(executeScript).not.toHaveBeenCalled();
});
test("恢复现场也把 executeScript 的回包当材料，先遮盖再限制摘要长度", async () => {
  const executeScript = vi.fn().mockResolvedValueOnce([{ documentId: "doc" }]).mockResolvedValueOnce([{ result: { ok: true, text: "token=hidden " + "字".repeat(8000) } }]);
  vi.stubGlobal("chrome", { tabs: { get: async () => ({ id: 1, url: "https://example.test/" }) }, webNavigation: { getAllFrames: async () => [{ frameId: 0, url: "https://example.test/" }] }, scripting: { executeScript } });
  const text = await actuatorScene(1, ["example.test"]);
  expect(text).toHaveLength(4000); expect(text).toContain("token=[REDACTED]"); expect(text).not.toContain("hidden");
});
