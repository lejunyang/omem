import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { cliRuntime } from "../../src/app/cli/runtime.ts";
import { setupCommand } from "../../src/app/cli/setup.ts";
import { loadConfig } from "../../src/core/config.ts";
import { setToolResolverForTests } from "../../src/core/tools.ts";
import { setupInteractive } from "../../src/setup.ts";
import { testApp, testHome } from "../helpers.ts";

// Pick the bundled model id without downloading it, then leave the service stopped.
vi.mock("@inquirer/prompts", async original => ({
  ...await original<typeof import("@inquirer/prompts")>(),
  checkbox: async () => ["rerank"],
  select: async ({ choices }: { choices: { value: string }[] }) =>
    choices.find(c => ["on", "hub", "later"].includes(c.value))!.value,
  confirm: async () => true,
  number: async (options: { default: number }) => options.default,
}));
vi.mock("../../src/core/service.ts", async original => ({
  ...await original<typeof import("../../src/core/service.ts")>(),
  manageService: vi.fn(async () => ({ state: "stopped" })),
}));

afterEach(() => {
  setToolResolverForTests(null);
  vi.restoreAllMocks();
});

const api = { model: "example-rank", keyRef: "example", url: "https://rank.example.com/v1" };

it.each(["api", "plugin:example:rank"])("setup rerank switches from %s to local and retains the other provider settings", async provider => {
  const app = await testApp(await testHome({ rerank: { provider, enabled: true, api, pluginPassiveThreshold: -1 } }));
  const setup = async (...args: string[]) => {
    const program = new Command();
    setupCommand(program, { ...cliRuntime(program), home: () => app.home, open: async () => app });
    await program.parseAsync(["setup", "rerank", ...args], { from: "user" });
    return loadConfig(app.home).rerank;
  };
  try {
    await expect(setup("--off")).resolves.toMatchObject({ enabled: false, provider, api });
    await expect(setup("--model", "example-model", "--threads", "3")).resolves.toMatchObject({
      enabled: true, provider: "local", model: "example-model", threads: 3, api, pluginPassiveThreshold: -1,
    });
  } finally { app.db.close(); }
});

it("the wizard's local selection also leaves the saved API settings available for switching back", async () => {
  const app = await testApp(await testHome({ rerank: { provider: "api", api, threads: 3, processes: 1 } }));
  setToolResolverForTests(() => null);
  try {
    await setupInteractive(app);
    expect(loadConfig(app.home).rerank).toMatchObject({ enabled: true, provider: "local", api, threads: 3, processes: 1 });
  } finally { app.db.close(); }
});

it.each([
  { args: ["databse"], message: /database/ },
  { args: ["rerank", "--threads", "300"], message: /256/ },
  { args: ["ffmpeg", "--concurrency", "0"], message: /64/ },
  { args: ["ffmpeg", "--auto", "typo"], message: /lossless/ },
])("rejects invalid setup arguments before opening a library or installing tools ($args)", async ({ args, message }) => {
  const program = new Command().exitOverride().configureOutput({ writeErr() {} });
  const open = vi.fn(async () => { throw new Error("不应打开数据库"); });
  setupCommand(program, { ...cliRuntime(program), open });
  await expect(program.parseAsync(["setup", ...args], { from: "user" })).rejects.toThrow(message);
  expect(open).not.toHaveBeenCalled();
});
