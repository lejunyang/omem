import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { isBuiltinRole, listRoleStates, customizeRole } from "../../src/kernel/agent/prompt/builtin-roles.ts";
import { toolSections } from "../../src/kernel/agent/prompt/instruction-sections.ts";
import { loadRole } from "../../src/kernel/agent/run/runner.ts";
import { createRun, getRun, startWorker, stopWorker, waitForRun } from "../../src/kernel/agent/run/runs.ts";
import { saveAgentSpec } from "../../src/kernel/agent/prompt/specs.ts";
import { roleGroupOf, upkeepRoles } from "../../src/core/config.ts";
import { defaultSchedule, ensureDefaultSchedules, listSchedules, scheduleLabels, triggerSchedule } from "../../src/kernel/runs/scheduler.ts";
import { modules, setModulesForTests, syncModules } from "../../src/kernel/modules/host.ts";
import { sceneOf } from "../../src/loops/insights/scenes.ts";
import { testApp } from "../helpers.ts";
import { callTool } from "../../src/agents/tools.ts";

declare module "../../src/kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { "sample-run": true }
}

it("模块关着时仍保留角色名和定时数据，运行不能启动，重开后只登记一次", async () => {
  const app = await testApp();
  const role = "sample-editor";
  const file = join(app.home, role + ".md");
  const section = "## 校对\n<!-- when: sample-run -->\n核实出处";
  writeFileSync(file, "---\ndescription: 校对\ntools: [search]\ndelegate: true\n---\n" + section);
  const handler = vi.fn(async () => ({ checked: true }));
  const scheduled = vi.fn();
  const queue = async (notBefore?: string) => (await createRun(app, { userId: "owner", kind: "sample-run", title: "校对", notBefore })).id;
  const tick = "sample-daily";
  const enable = () => syncModules({});
  const directory = async () => {
    const out = await callTool({ app, userId: "owner", runId: null, actor: "agent", spaceId: "personal", spaces: null,
      tools: new Set(["list_agents", "run_agent"]) }, "list_agents", {});
    expect(out.isError, out.text).toBe(false);
    return out.text;
  };
  try {
    setModulesForTests([...modules(), {
      id: "sample", label: "校对",
      roles: [{ name: role, file: pathToFileURL(file), group: "wiki", upkeep: true }],
      runKinds: { "sample-run": handler },
      schedules: [{ id: tick, kind: tick, label: "每天校对", enabled: true, cron: "17 3 * * *", run: scheduled }],
    }]);
    enable();
    expect(roleGroupOf(role)?.id).toBe("wiki");
    expect(upkeepRoles.has(role)).toBe(true);
    expect(loadRole(role, app).tools).toEqual(["search"]);
    customizeRole(app, role);
    expect((await directory()).split("\n").find(line => line.startsWith("内置角色"))).toContain(role);
    await ensureDefaultSchedules(app);
    expect(scheduleLabels[tick]).toBe("每天校对");
    expect(await triggerSchedule(app, tick)).toBe(true);
    const pending = await queue();
    const later = new Date(Date.now() + 3600_000).toISOString();
    const deferred = await queue(later);
    const unrelated = (await createRun(app, { userId: "owner", kind: "ask", title: "另一个任务", notBefore: later })).id;
    expect(sceneOf({ kind: "sample-run" })).toBe("其他");

    syncModules({ modules: { disabled: ["sample"] } });
    expect(roleGroupOf(role)).toBeUndefined();
    expect(upkeepRoles.has(role)).toBe(false);
    expect(isBuiltinRole(role)).toBe(true);
    expect(listRoleStates(app).some(r => r.name === role)).toBe(false);
    expect(await directory()).not.toContain(role);
    expect(() => loadRole(role, app)).toThrow(/模块 sample 已关闭/);
    expect(() => loadRole(role)).toThrow(/模块 sample 已关闭/);
    expect(() => saveAgentSpec(app, { name: role, description: "同名", prompt: "校对" })).toThrow(/内置角色/);
    expect(toolSections(section, new Set())).toBe("");
    expect(defaultSchedule(tick)).toBeUndefined();
    expect(scheduleLabels[tick]).toBeUndefined();
    expect(await triggerSchedule(app, tick)).toBe(false);
    expect((await listSchedules(app)).some(s => s.id === tick)).toBe(false);
    await startWorker(app);
    expect(await getRun(app, deferred)).toMatchObject({ status: "cancelled", error: "模块 sample 已关闭" });
    expect((await getRun(app, unrelated)).status).toBe("queued");
    expect(await waitForRun(app, pending)).toMatchObject({ status: "cancelled", error: "模块 sample 已关闭" });
    expect(await waitForRun(app, await queue())).toMatchObject({ status: "cancelled" });
    expect(handler).not.toHaveBeenCalled();
    expect(scheduled).toHaveBeenCalledTimes(1);

    enable();
    enable();
    expect((await getRun(app, deferred)).status).toBe("cancelled");
    expect(listRoleStates(app).filter(r => r.name === role)).toMatchObject([{ customized: true }]);
    expect((await listSchedules(app)).find(s => s.id === tick)?.lastRunAt).toBeTruthy();
    expect(await triggerSchedule(app, tick)).toBe(true);
    expect(scheduled).toHaveBeenCalledTimes(2);
    expect(await waitForRun(app, await queue())).toMatchObject({ status: "done", output: { checked: true } });
    expect(handler).toHaveBeenCalledTimes(1);
  } finally {
    stopWorker();
    await vi.dynamicImportSettled();
    setModulesForTests();
    enable();
    app.db.close();
  }
}, 60000);
