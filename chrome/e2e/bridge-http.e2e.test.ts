import { test } from "vitest";
import { commands } from "vitest/browser";
declare module "vitest/browser" { interface BrowserCommands { runBridgeHttp(): Promise<void> } }
test("非安全 HTTP 页的写请求可判定，拒绝及登记前内部错误都不报点击成功", { timeout: 60_000 }, () => commands.runBridgeHttp());
