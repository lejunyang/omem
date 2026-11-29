import { expect, test } from "vitest";
import { commands } from "vitest/browser";
declare module "vitest/browser" { interface BrowserCommands { runRealBridge(): Promise<boolean>; runRealReplay(): Promise<void> } }
test("真实 omem 登记、写请求审批和原请求复判", { timeout: 90_000 }, async () => {
  expect(await commands.runRealBridge()).toBe(true);
});
test("真实 omem 技能回放、技能批准、逐次审批、现场接手与 from 续放", { timeout: 120_000 }, async () => {
  await commands.runRealReplay();
});
