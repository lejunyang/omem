import { expect, test } from "vitest";
import { commands } from "vitest/browser";

declare module "vitest/browser" {
  interface BrowserCommands {
    runLoginScenario: (scenario: "switch" | "tabs" | "restart" | "assistant" | "panel") => Promise<string>;
  }
}

test("captures A and B, switches both ways and stops syncing when disabled", async () => {
  expect(await commands.runLoginScenario("switch")).toMatch(/^Chrome\//);
});

test("updates matching tabs and same-origin frames while preserving tab session scopes", async () => {
  expect(await commands.runLoginScenario("tabs")).toMatch(/^Chrome\//);
});

test("keeps the selected profile and resumes sync after a browser restart", async () => {
  expect(await commands.runLoginScenario("restart")).toMatch(/^Chrome\//);
});
