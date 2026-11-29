import { test } from "vitest";
import { commands } from "vitest/browser";
declare module "vitest/browser" { interface BrowserCommands { runBridgeObserver(): Promise<void> } }
test("无隔离桥的 DevTools 补注入保留手动 fetch / XHR POST，后续任务升级后先判定", () => commands.runBridgeObserver());
