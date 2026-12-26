import { join } from "node:path";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { memoriesCommand } from "../../src/app/cli/memories.ts";
import { cliRuntime } from "../../src/app/cli/runtime.ts";
import { workCommands } from "../../src/app/cli/work.ts";
import { listItems, upsertItem } from "../../src/context/items/store.ts";
import { remember } from "../../src/context/memory/store.ts";
import type { App } from "../../src/core/app.ts";
import { syncModules } from "../../src/kernel/modules/host.ts";
import { testApp, writeHomeConfig } from "../helpers.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  syncModules({});
});

async function run(app: App, ...args: string[]) {
  const program = new Command().exitOverride().configureOutput({ writeErr() {} });
  workCommands(program, { ...cliRuntime(program), open: async () => app });
  await program.parseAsync(args, { from: "user" });
}

it.each(["modules", "context"])("omem memory respects %s.disabled", async (setting) => {
  const app = await testApp();
  await remember(app, { spaceId: "personal", content: "演示项目每周三发布", kind: "fact", createdBy: "user" });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await run(app, "memory");
  expect(log).toHaveBeenCalledWith(expect.stringContaining("演示项目每周三发布"));
  log.mockClear();
  syncModules({ [setting]: { disabled: ["memory"] } });
  await expect(run(app, "memory")).rejects.toThrow(/memory.*已关闭/);
  expect(log).not.toHaveBeenCalled();
});

it("omem --home … memories uses that directory and respects its context switch", async () => {
  const app = await testApp();
  const home = app.home;
  app.db.close();
  writeHomeConfig(home, { context: { disabled: ["memory"] } });
  vi.stubEnv("OMEM_HOME", join(home, "missing"));
  const program = new Command().exitOverride().option("--home <dir>");
  cliRuntime(program);
  program.addCommand(memoriesCommand);
  await expect(program.parseAsync(["--home", home, "memories", "prune", "--dry-run"], { from: "user" }))
    .rejects.toThrow(/memory.*已关闭/);
});

it.each([["items"], ["todo", "提交申请"]])("omem %s respects the items context switch", async (...args) => {
  const app = await testApp();
  syncModules({ context: { disabled: ["items"] } });
  await expect(run(app, ...args)).rejects.toThrow(/items.*已关闭/);
});

it("omits closed work lines while ordinary tasks stay available and refuses invalid kinds", async () => {
  const app = await testApp();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await upsertItem(app, undefined, { title: "发布工作线", kind: "line" }, "user");
    syncModules({ context: { disabled: ["lines"] } });
    await run(app, "todo", "核对清单");
    await run(app, "items", "--all");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("核对清单"));
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("发布工作线"));
    await expect(run(app, "todo", "新工作线", "--kind", "line")).rejects.toThrow(/lines.*已关闭/);
    await expect(run(app, "todo", "类型写错", "--kind", "unknown")).rejects.toThrow(/kind/);
    expect(await listItems(app, {})).toHaveLength(2);
    syncModules({});
    await run(app, "items");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("发布工作线"));
  } finally { app.db.close(); }
});
