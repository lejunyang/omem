import { expect, test } from "vitest";
import { commands } from "vitest/browser";
declare module "vitest/browser" { interface BrowserCommands { runBridgeScenario(): Promise<Record<string, unknown>> } }
test("浏览器通道、名单、步骤与写请求判定", { timeout: 150_000 }, async () => {
  const result = await commands.runBridgeScenario();
  expect(result.hello).toBeGreaterThan(0);
  expect(result.judgments).toBeGreaterThan(0);
});
