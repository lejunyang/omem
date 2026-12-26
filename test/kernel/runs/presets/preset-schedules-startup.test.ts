import { rmSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { applyPreset, previewPresetApplication } from "../../../../src/app/preset-apply.ts";
import { presetScheduleDefinition } from "../../../../src/app/presets.ts";
import { one, run, setKv } from "../../../../src/core/db.ts";
import { stopWorker } from "../../../../src/kernel/agent/run/runs.ts";
import { catchUpSchedules, deleteSchedule, listSchedules, registerScheduleKind, upsertSchedule } from "../../../../src/kernel/runs/scheduler.ts";
import { boot } from "../../../../src/main.ts";
import { rested, testApp, testHome } from "../../../helpers.ts";

const bootOptions = { host: "127.0.0.1", port: 0, quiet: true, background: false };

it("旧配置和回执内容损坏也能启动，播种保留预设和手动设置的开关", async () => {
  const home = await testHome({ modules: { disabled: ["lark", "telegram", "onebot"] }, _presetScheduleIntent: "旧格式" });
  try {
    const before = await testApp(home);
    try {
      await setKv(before.db, "preset-schedule-receipt", "{");
      const plan = await previewPresetApplication(before, "owner", "personal-notes");
      await applyPreset(before, "owner", "personal-notes", plan.revision);
      expect((await listSchedules(before)).find(s => s.id === "heartbeat")).toMatchObject({
        enabled: false, cron: presetScheduleDefinition("heartbeat")!.cron, lastRunAt: null,
      });
      await run(before.db, "update schedules set enabled=1 where id='item-sweep'");
    } finally { before.db.close(); }
    const { app, server } = await boot(home, bootOptions);
    try {
      expect((await listSchedules(app)).find(s => s.id === "heartbeat")?.enabled).toBe(false);
      expect((await listSchedules(app)).find(s => s.id === "item-sweep")?.enabled).toBe(true);
      expect(await catchUpSchedules(app)).toEqual([]);
      const response = await server.inject({ url: "/api/presets" });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual({ presets: expect.any(Array), presetId: "personal-notes" });
      const settings = await server.inject({ url: "/api/settings?section=system" });
      expect(settings.statusCode, settings.body).toBe(200);
      expect(settings.body).not.toContain("_presetScheduleIntent");

      // serve --no-background 下增删定时，不能顺带开始跑后台任务。
      const fire = vi.fn();
      registerScheduleKind("test-no-background", fire);
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"], now: new Date("2026-05-01T10:00:10Z") });
      try {
        await upsertSchedule(app, { id: "demo", kind: "test-no-background", cron: "* * * * * *", enabled: true });
        await vi.advanceTimersByTimeAsync(1000);
        await deleteSchedule(app, "item-sweep");
        await vi.advanceTimersByTimeAsync(1000);
        await rested();
        expect(fire).not.toHaveBeenCalled();
      } finally { vi.useRealTimers(); }
    } finally { stopWorker(); await server.close(); app.db.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 30_000);

it("停用三天的每小时任务和每日任务从启用时算起，照常补跑后来错过的时刻", async () => {
  const app = await testApp(await testHome());
  const fired: string[] = [];
  try {
    app.config.timezone = "UTC";
    const at = "2026-05-01T10:00:00.000Z";
    const last = "2026-04-28T10:00:00.000Z";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(at));
    for (const [id, enabled, cron] of [["heartbeat", 0, "0 9 * * *"], ["item-sweep", 1, "0 9 * * *"], ["repo-sync", 0, "5 * * * *"]] as const) {
      registerScheduleKind(id, () => fired.push(id));
      await run(app.db, "insert into schedules(id,kind,cron,enabled,last_run_at) values(?,?,?,?,?)", id, id, cron, enabled, last);
    }
    const preview = await previewPresetApplication(app, "owner", "team-development");
    await applyPreset(app, "owner", "team-development", preview.revision);
    const tasks = await listSchedules(app);
    expect(tasks.find(s => s.id === "repo-sync")).toMatchObject({ enabled: true, cron: "5 * * * *", lastRunAt: at });
    expect(tasks.find(s => s.id === "heartbeat")?.lastRunAt).toBe(at);
    expect(tasks.find(s => s.id === "item-sweep")?.lastRunAt).toBe(last);
    expect(await catchUpSchedules(app, new Date("2026-05-01T10:02:00Z"))).toEqual(["item-sweep"]);
    await run(app.db, "update schedules set last_run_at=? where id='item-sweep'", "2026-05-02T09:00:00Z");
    expect(await catchUpSchedules(app, new Date("2026-05-02T10:02:00Z"))).toEqual(["heartbeat"]);
    expect(fired).toEqual(["item-sweep", "heartbeat"]);
  } finally { vi.useRealTimers(); app.db.close(); }
});

it("启动时默认 cron 保留空间任务", async () => {
  const home = await testHome({ modules: { disabled: ["lark", "telegram", "onebot"] } });
  try {
    const before = await testApp(home);
    const rows = [
      { id: "heartbeat", cron: "*/15 * * * *", space: "fixture-private-space", config: '{"fixture":"kept"}', enabled: 1 },
      { id: "repo-sync", cron: "0 * * * *", space: "fixture-private-space", config: '{"fixture":"kept"}', enabled: 0 },
    ];
    try {
      for (const row of rows) await run(before.db, "insert into schedules(id,kind,cron,space_id,config,enabled) values(?,?,?,?,?,?)",
        row.id, row.id, row.cron, row.space, row.config, row.enabled);
      const plan = await previewPresetApplication(before, "owner", "personal-notes");
      expect((await applyPreset(before, "owner", "personal-notes", plan.revision)).skipped)
        .toEqual(rows.map(row => ({ id: row.id, reason: "space-scoped" })));
    } finally { before.db.close(); }
    const { app, server } = await boot(home, bootOptions);
    try {
      for (const row of rows) expect(await one(app.db, "select * from schedules where id=?", row.id)).toEqual({
        id: row.id, kind: row.id, space_id: row.space, cron: row.cron, enabled: row.enabled, config: row.config, last_run_at: null,
      });
      const response = await server.inject({ url: "/api/presets" });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.body).not.toMatch(/fixture-private-space|fixture|\*\/15/);
    } finally { stopWorker(); await server.close(); app.db.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 30_000);

it.each([0, 1])("预设关闭仓库同步后，重启仍保留从未运行的定时设置（原值 %s）", async enabled => {
  const home = await testHome({ modules: { disabled: ["lark", "telegram", "onebot"] } });
  try {
    const before = await testApp(home);
    try {
      await run(before.db, "insert into schedules(id,kind,cron,config,enabled) values(?,?,?,?,?)",
        "repo-sync", "repo-sync", "13 8 * * *", '{"preserve":"演示"}', enabled);
      const preview = await previewPresetApplication(before, "owner", "personal-notes");
      expect((await applyPreset(before, "owner", "personal-notes", preview.revision)).status).toBe("saved");
      expect(await one(before.db, "select enabled,last_run_at from schedules where id='repo-sync'")).toEqual({ enabled: 0, last_run_at: null });
    } finally { before.db.close(); }
    const { app, server } = await boot(home, bootOptions);
    try {
      expect(await one(app.db, "select enabled,cron,config,last_run_at from schedules where id='repo-sync'")).toEqual({
        enabled: 0, cron: "13 8 * * *", config: '{"preserve":"演示"}', last_run_at: null,
      });
    } finally { stopWorker(); await server.close(); app.db.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 30_000);
