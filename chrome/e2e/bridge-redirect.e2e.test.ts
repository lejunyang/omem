import { test } from "vitest";
import { commands } from "vitest/browser";
declare module "vitest/browser" { interface BrowserCommands { runBridgeRedirect(status: 307 | 308, delayMs: number): Promise<void> } }
for (const status of [307, 308] as const) {
  for (const delayMs of [0, 4000]) {
    test(`任务写请求停止 ${status} 跳转（延迟 ${delayMs} ms），无任务仍正常跟随`, () => commands.runBridgeRedirect(status, delayMs));
  }
}
