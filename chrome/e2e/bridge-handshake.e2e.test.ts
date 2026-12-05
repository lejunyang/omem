import { test } from "vitest";
import { commands } from "vitest/browser";
declare module "vitest/browser" { interface BrowserCommands { runBridgeManualHandshake(): Promise<void> } }
test("只有站点授权、无助手任务的页面，未连接和连接离线时 PUT 均直接发出", () => commands.runBridgeManualHandshake());
