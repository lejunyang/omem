import { expect, test } from "vitest";
import { commands } from "vitest/browser";

declare module "vitest/browser" {
  interface BrowserCommands { runMockSets(cdp: boolean): Promise<string[]> }
}
test.each([false, true])("真实 omem 集的场景、流程、录制、采样与页面响应（CDP %s）", { timeout: 120000 }, async cdp => {
  expect(await commands.runMockSets(cdp)).toEqual(["[]", '{"real":true,"n":6}', "reject", "error:0", '{"id":42}', "[]", '{"real":true,"n":2}']);
});
