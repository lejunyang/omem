import { expect, test } from "vitest";
import { commands } from "vitest/browser";

declare module "vitest/browser" {
  interface BrowserCommands {
    runLoginScenario: (scenario: "switch" | "tabs" | "restart" | "assistant" | "panel") => Promise<string>;
  }
}

test("the DevTools login page sets keep and an identity probe, captures A, switches back and shows who is signed in", async () => {
  expect(await commands.runLoginScenario("panel")).toMatch(/^Chrome\//);
}, 90_000);
