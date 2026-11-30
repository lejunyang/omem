import { expect, test } from "vitest";
import { commands } from "vitest/browser";
declare module "vitest/browser" { interface BrowserCommands { runBridgeScenario(): Promise<Record<string, unknown>>; runBridgeConnections(): Promise<void> } }
test("浏览器通道、名单、步骤与写请求判定", { timeout: 150_000 }, async () => {
  const result = await commands.runBridgeScenario();
  expect(result.hello).toBeGreaterThan(0);
  expect(result.judgments).toBeGreaterThan(0);
});
test("无关连接变化不中止，生效连接切换停止，CDP 拒绝优先", () => commands.runBridgeConnections());
