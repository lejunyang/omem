import { afterEach, expect, it } from "vitest";
import "../../../src/main.ts";
import { toolList } from "../../../src/agents/tools.ts";
import { createApiToken, createUser } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { one, run } from "../../../src/core/db.ts";
import { getSource } from "../../../src/context/sources/store.ts";
import { writeWorkFile } from "../../../src/context/sources/work.ts";
import { roleNames } from "../../../src/kernel/agent/role-catalog.ts";
import { createRun, __testHandlers } from "../../../src/kernel/agent/run/runs.ts";
import { consumerActive } from "../../../src/kernel/modules/context-state.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { disabledRunModule } from "../../../src/kernel/runs/handlers.ts";
import { ensureDefaultSchedules, listSchedules, triggerSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { autoFollowFor, backfillAutoFollow, ensureAutoFollow, recordedAutoFollow } from "../../../src/loops/supervise/auto-follow.ts";
import { changeLongTask, getLongTask, startLongTask } from "../../../src/loops/supervise/long-tasks.ts";
import { checkSupervisorTimer, scheduleSupervisorTimer, wakeSupervisor } from "../../../src/loops/supervise/supervisor.ts";
import { scheduleWeeklyReport } from "../../../src/loops/supervise/weekly-report.ts";
import { testApp, testHome, writeHomeConfig } from "../../helpers.ts";

afterEach(() => syncModules({}));

it("关着重开不新建、追补、唤醒或排周报；保留长任务、普通工具和发起人结束它的能力", async () => {
  const home = await testHome();
  let app = await testApp(home);
  try {
    app.config.agents.profiles.push({ id: "demo", transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000 });
    app.config.agents.tiers.strong = { profile: "demo" };
    const input = { spaceId: "personal", userId: "owner", goal: "跟进示例任务" };
    const task = await startLongTask(app, input);
    const attached = await startLongTask(app, { ...input, goal: "已关联的示例工作" }, { kind: "agentWork", id: "sample-work" });
    await ensureDefaultSchedules(app);
    await run(app.db, "update schedules set cron=?,enabled=0 where id=?", "12 16 * * 5", "weekly-report");
    app.db.close();
    writeHomeConfig(home, { modules: { disabled: ["supervise"] } });
    app = await testApp(home);
    const count = async () => (await one<{ n: number }>(app.db, "select count(*) n from runs where kind in ('brief','supervise','wake')"))!.n;
    const before = await count();
    for (const id of ["brief", "supervise.weekly-report", "supervise", "supervise.long-tasks"])
      expect(consumerActive(id)).toBe(false);
    expect(roleNames).not.toContain("brief");
    expect(roleNames).not.toContain("supervisor");
    for (const kind of ["brief", "supervise"]) expect(__testHandlers.has(kind)).toBe(false);
    for (const kind of ["wake", "heartbeat"]) {
      expect(__testHandlers.has(kind)).toBe(true);
      expect(consumerActive(kind)).toBe(true);
      expect(await disabledRunModule({ kind, input: "{}" }, () => undefined)).toBeUndefined();
    }
    const tools = toolList().map(t => t.name);
    for (const name of ["ask_user", "wake", "long_task_status"]) expect(tools).toContain(name);
    for (const name of ["start_long_task", "message_supervisor", "supervise_report"]) expect(tools).not.toContain(name);
    for (const kind of ["brief", "weekly-report"]) expect(await triggerSchedule(app, kind)).toBe(false);
    await expect(() => scheduleWeeklyReport(app)).rejects.toThrow("周报未启用");
    await expect(() => startLongTask(app, input)).rejects.toThrow("长任务跟进未启用");
    const source = { ...input, kind: "code" as const, sourceId: "sample" };
    expect(await ensureAutoFollow(app, source)).toBeNull();
    await expect(() => ensureAutoFollow(app, { ...source, explicit: true })).rejects.toThrow("长任务跟进未启用");
    expect(await autoFollowFor(app, "agentWork", "sample-work")).toBeNull();
    expect((await recordedAutoFollow(app, "agentWork", "sample-work"))?.id).toBe(attached.id);
    await backfillAutoFollow(app);
    expect(await wakeSupervisor(app, task.id, "示例变化")).toBeUndefined();
    await scheduleSupervisorTimer(app, task, "push", "2000-01-01T00:00:00Z");
    expect(await checkSupervisorTimer(app, "不存在的任务", "push")).toEqual({ quiet: true });
    expect(await disabledRunModule({ kind: "wake", input: JSON.stringify({ supervisorTimer: task.id }) }, () => undefined)).toBe("supervise");
    expect(await disabledRunModule({ kind: "code", input: JSON.stringify({ longTaskId: task.id }) }, () => undefined)).toBeUndefined();
    await expect(changeLongTask(app, task.id, { action: "supplement", text: "不应写入" })).rejects.toThrow("长任务跟进未启用");
    expect(await getLongTask(app, task.id)).toMatchObject({ status: "draft", supplements: [], goal: input.goal });
    await createUser(app, { id: "reader", name: "小林" });
    const headers = { authorization: "Bearer " + await createApiToken(app, "reader", "测试") };
    const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
    try {
      const url = "/api/long-tasks/" + task.id;
      expect((await server.inject({ url })).statusCode).toBe(200);
      expect((await server.inject({ url, headers })).statusCode).toBe(404);
      expect((await server.inject({ method: "PATCH", url, headers, payload: { action: "end" } })).statusCode).toBe(403);
      expect((await server.inject({ method: "POST", url: "/api/long-tasks", payload: { goal: "禁用" } })).statusCode).toBe(404);
      expect((await server.inject({ method: "PATCH", url, payload: { action: "end" } })).statusCode).toBe(200);
    } finally { await server.close(); }
    expect((await getLongTask(app, task.id)).status).toBe("ended");
    expect(await count()).toBe(before);
    app.db.close();
    writeHomeConfig(home, {});
    app = await testApp(home);
    await ensureDefaultSchedules(app);
    expect((await listSchedules(app)).find(s => s.id === "weekly-report")).toMatchObject({ cron: "12 16 * * 5", enabled: false });
    expect((await getLongTask(app, task.id)).status).toBe("ended");
    expect(consumerActive("supervise.long-tasks")).toBe(true);
    expect(roleNames).toContain("supervisor");
  } finally { app.db.close(); }
});

it("关督办不关复合巡检：仍由原 heartbeat 清理已过期的工作文件", async () => {
  const app = await testApp(await testHome({ modules: { disabled: ["supervise"] } }));
  try {
    const old = await writeWorkFile(app, { spaceId: "personal", path: "示例/临时", text: "原始材料", expires: "2000-01-01" });
    const kept = await writeWorkFile(app, { spaceId: "personal", path: "示例/保留", text: "其他材料" });
    const job = await createRun(app, { kind: "heartbeat", userId: "owner", spaceId: "personal", title: "巡检" });
    await __testHandlers.get("heartbeat")!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
    expect((await getSource(app, old.id)).deletedAt).not.toBeNull();
    expect((await getSource(app, kept.id)).deletedAt).toBeNull();
  } finally { app.db.close(); }
});
