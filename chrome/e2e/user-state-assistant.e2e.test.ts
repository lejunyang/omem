import { expect, test } from "vitest";
import { commands } from "vitest/browser";

declare module "vitest/browser" {
  interface BrowserCommands {
    runLoginScenario: (scenario: "switch" | "tabs" | "restart" | "assistant" | "panel") => Promise<string>;
  }
}

test("the assistant sees key names, saves a setting, captures A and switches back to it", async () => {
  expect(await commands.runLoginScenario("assistant")).toMatch(/^Chrome\//);
});
