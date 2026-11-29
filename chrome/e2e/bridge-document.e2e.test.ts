import { test } from "vitest";
import { commands } from "vitest/browser";
declare module "vitest/browser" { interface BrowserCommands { runBridgeDocumentChange(outcome: "response" | "unknown" | "concurrent"): Promise<void> } }
test("获批 keepalive 保存后换文档，按网络结果完成并执行下一步", () => commands.runBridgeDocumentChange("response"));
test("获批 keepalive 保存后换文档，未拿到响应头及时报告已发出、结果未知", () => commands.runBridgeDocumentChange("unknown"));

test("两笔同址 POST 获批后换页，只发出订单；Mock 中的备注报告未发出", () => commands.runBridgeDocumentChange("concurrent"));
