import { test } from "vitest";
import { commands } from "vitest/browser";
declare module "vitest/browser" { interface BrowserCommands { runBridgeRedirect(status: 307 | 308): Promise<void> } }
for (const status of [307, 308] as const) {
  test(`任务写请求停止 ${status} 跳转，无任务仍正常跟随`, () => commands.runBridgeRedirect(status));
}
