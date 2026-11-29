import { test } from "vitest";
import { commands } from "vitest/browser";
declare module "vitest/browser" {
  interface BrowserCommands { runBridgeInitialize(order: "gate-first" | "rules-first", mode: "navigate" | "open_tab" | "manual"): Promise<void> }
}
for (const order of ["gate-first", "rules-first"] as const) {
  for (const mode of ["navigate", "open_tab", "manual"] as const) {
    test(`初始化 POST：${order} / ${mode}`, () => commands.runBridgeInitialize(order, mode));
  }
}
