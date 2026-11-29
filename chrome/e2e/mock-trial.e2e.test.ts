import { test } from "vitest";
import { commands } from "vitest/browser";

declare module "vitest/browser" {
  interface BrowserCommands { runMockTrial(reserved: boolean, cdp: boolean): Promise<void> }
}

test.each([false, true])("试用已有集的新增场景和变体，结束后恢复原响应（CDP %s）", async cdp => {
  await commands.runMockTrial(false, cdp);
});

test.each([false, true])("预留集在试用时可选，结束后从本页移除（CDP %s）", async cdp => {
  await commands.runMockTrial(true, cdp);
});
