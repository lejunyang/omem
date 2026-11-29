import { expect, test } from "vitest";
import { commands } from "vitest/browser";
import type { DiagnosticScenario } from "./diagnostic-browser-commands.ts";

declare module "vitest/browser" {
  interface BrowserCommands {
    runDiagnosticScenario: (origin: string) => Promise<DiagnosticScenario>;
  }
}
test("后台消息返回报错、失败请求和截图，停止 worker 后仍读到原请求", async () => {
  const result = await commands.runDiagnosticScenario(location.origin);
  expect(result).toMatchObject({
    errors: 2, requests: 1, late: false, screenshot: true, snippet: true, status: 404,
    leaked: false, logged: true, consoleResult: "undefined", restored: true
  });
  expect(result.storageKeys).toContain("sample-key");
});
