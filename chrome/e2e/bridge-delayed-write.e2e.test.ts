import { test } from "vitest";
import { commands } from "vitest/browser";
declare module "vitest/browser" {
  interface BrowserCommands { runBridgeDelayedWrite(mode: "cancel" | "cdp" | "expire" | "complete", transport: "fetch" | "xhr"): Promise<void> }
}
for (const mode of ["cancel", "cdp", "expire"] as const) {
  for (const transport of ["fetch", "xhr"] as const) {
    test(`批准后延迟透传遇到 ${mode}：${transport} 不发送`, () => commands.runBridgeDelayedWrite(mode, transport));
  }
}

for (const transport of ["fetch", "xhr"] as const) {
  test(`单步保存获批后等延迟透传完成：${transport}`, () => commands.runBridgeDelayedWrite("complete", transport));
}
