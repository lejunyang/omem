import { test } from "vitest";
import { commands } from "vitest/browser";
declare module "vitest/browser" { interface BrowserCommands { runBridgeHttp(): Promise<void>; runBridgeConfig(layout?: "contents"): Promise<void> } }
test("非安全 HTTP 页的写请求可判定，拒绝及登记前内部错误都不报点击成功", { timeout: 60_000 }, () => commands.runBridgeHttp());
test("配置读取与块内选择继承父字段遮盖，截图保留普通缩进 JSON", { timeout: 60_000 }, () => commands.runBridgeConfig());
test("display: contents 配置保留选择器文本与普通截图，隐藏凭据子值", { timeout: 60_000 }, () => commands.runBridgeConfig("contents"));
