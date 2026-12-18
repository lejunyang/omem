import { expect, it, vi } from "vitest";
import { setLarkCliForTests } from "../../src/adapters/channels/lark/lark-cli.ts";
import { setupChannelsSection } from "../../src/app/setup/channels.ts";
import { testApp, testHome } from "../helpers.ts";

vi.mock("@inquirer/prompts", async (original) => ({
  ...await original<typeof import("@inquirer/prompts")>(),
  checkbox: async ({ choices }: { choices: { value: string }[] }) => {
    expect(choices.map((c) => c.value)).toEqual(["telegram", "onebot"]);
    return [];
  },
}));

it("skips the disabled channel's login prompts and leaves its stored settings intact", async () => {
  const app = testApp(testHome({ modules: { disabled: ["lark"] } }));
  const before = structuredClone(app.config.lark);
  const probe = vi.fn(async () => undefined);
  setLarkCliForTests(probe);
  try {
    await setupChannelsSection(app);
    expect(probe).not.toHaveBeenCalled();
    expect(app.config.lark).toEqual(before);
  } finally {
    setLarkCliForTests(null);
    app.db.close();
  }
});
