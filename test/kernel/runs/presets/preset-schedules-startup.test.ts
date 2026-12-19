import { rmSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { applyPreset, previewPresetApplication } from "../../../../src/app/preset-apply.ts";
import { presetScheduleDefinition } from "../../../../src/app/presets.ts";
import { one, run, setKv } from "../../../../src/core/db.ts";
import { stopWorker } from "../../../../src/kernel/agent/run/runs.ts";
import { catchUpSchedules, listSchedules, registerScheduleKind } from "../../../../src/kernel/runs/scheduler.ts";
import { boot } from "../../../../src/main.ts";
import { testApp, testHome } from "../../../helpers.ts";

const bootOptions = { host: "127.0.0.1", port: 0, quiet: true, background: false };

it("旧配置和回执内容损坏也能启动，播种保留预设和手动设置的开关", async () => {
  const home = testHome({ modules: { disabled: ["lark", "telegram", "onebot"] }, _presetScheduleIntent: "旧格式" });
  try {
    const before = testApp(home);
    try {
      setKv(before.db, "preset-schedule-receipt", "{");
      const plan = previewPresetApplication(before, "owner", "personal-notes");
      applyPreset(before, "owner", "personal-notes", plan.revision);
      expect(listSchedules(before).find(s => s.id === "heartbeat")).toMatchObject({
        enabled: false, cron: presetScheduleDefinition("heartbeat")!.cron, lastRunAt: null,
      });
      run(before.db, "update schedules set enabled=1 where id='item-sweep'");
    } finally { before.db.close(); }
    const { app, server } = await boot(home, bootOptions);
    try {
      expect(listSchedules(app).find(s => s.id === "heartbeat")?.enabled).toBe(false);
      expect(listSchedules(app).find(s => s.id === "item-sweep")?.enabled).toBe(true);
      expect(catchUpSchedules(app)).toEqual([]);
      const response = await server.inject({ url: "/api/presets" });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual({ presets: expect.any(Array), presetId: "personal-notes" });
      const settings = await server.inject({ url: "/api/settings?section=system" });
      expect(settings.statusCode, settings.body).toBe(200);
      expect(settings.body).not.toContain("_presetScheduleIntent");
    } finally { stopWorker(); await server.close(); app.db.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 30_000);

it("停用三天的每小时任务和每日任务从启用时算起，照常补跑后来错过的时刻", () => {
  const app = testApp(testHome());
  const fired: string[] = [];
  try {
    app.config.timezone = "UTC";
    const at = "2026-05-01T10:00:00.000Z";
    const last = "2026-04-28T10:00:00.000Z";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(at));
    for (const [id, enabled, cron] of [["heartbeat", 0, "0 9 * * *"], ["item-sweep", 1, "0 9 * * *"], ["repo-sync", 0, "5 * * * *"]] as const) {
      registerScheduleKind(id, () => fired.push(id));
      run(app.db, "insert into schedules(id,kind,cron,enabled,last_run_at) values(?,?,?,?,?)", id, id, cron, enabled, last);
    }
    const preview = previewPresetApplication(app, "owner", "team-development");
    applyPreset(app, "owner", "team-development", preview.revision);
    const tasks = listSchedules(app);
    expect(tasks.find(s => s.id === "repo-sync")).toMatchObject({ enabled: true, cron: "5 * * * *", lastRunAt: at });
    expect(tasks.find(s => s.id === "heartbeat")?.lastRunAt).toBe(at);
    expect(tasks.find(s => s.id === "item-sweep")?.lastRunAt).toBe(last);
    expect(catchUpSchedules(app, new Date("2026-05-01T10:02:00Z"))).toEqual(["item-sweep"]);
    run(app.db, "update schedules set last_run_at=? where id='item-sweep'", "2026-05-02T09:00:00Z");
    expect(catchUpSchedules(app, new Date("2026-05-02T10:02:00Z"))).toEqual(["heartbeat"]);
    expect(fired).toEqual(["item-sweep", "heartbeat"]);
  } finally { vi.useRealTimers(); app.db.close(); }
});

it("启动时默认 cron 和仓库同步迁移保留空间任务", async () => {
  const home = testHome({ modules: { disabled: ["lark", "telegram", "onebot"] } });
  try {
    const before = testApp(home);
    const rows = [
      { id: "heartbeat", cron: "*/15 * * * *", space: "fixture-private-space", config: '{"fixture":"kept"}', enabled: 1 },
      { id: "repo-sync", cron: "0 * * * *", space: "fixture-private-space", config: '{"fixture":"kept"}', enabled: 0 },
    ];
    try {
      for (const row of rows) run(before.db, "insert into schedules(id,kind,cron,space_id,config,enabled) values(?,?,?,?,?,?)",
        row.id, row.id, row.cron, row.space, row.config, row.enabled);
      const plan = previewPresetApplication(before, "owner", "personal-notes");
      expect(applyPreset(before, "owner", "personal-notes", plan.revision).skipped)
        .toEqual(rows.map(row => ({ id: row.id, reason: "space-scoped" })));
    } finally { before.db.close(); }
    const { app, server } = await boot(home, bootOptions);
    try {
      for (const row of rows) expect(one(app.db, "select * from schedules where id=?", row.id)).toEqual({
        id: row.id, kind: row.id, space_id: row.space, cron: row.cron, enabled: row.enabled, config: row.config, last_run_at: null,
      });
      const response = await server.inject({ url: "/api/presets" });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.body).not.toMatch(/fixture-private-space|fixture|\*\/15/);
    } finally { stopWorker(); await server.close(); app.db.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 30_000);

it.each([0, 1])("预设关闭仓库同步后，旧默认迁移不能反开从未运行的定时（原值 %s）", async enabled => {
  const home = testHome({ modules: { disabled: ["lark", "telegram", "onebot"] } });
  try {
    const before = testApp(home);
    try {
      run(before.db, "insert into schedules(id,kind,cron,config,enabled) values(?,?,?,?,?)",
        "repo-sync", "repo-sync", "13 8 * * *", '{"preserve":"演示"}', enabled);
      const preview = previewPresetApplication(before, "owner", "personal-notes");
      expect(applyPreset(before, "owner", "personal-notes", preview.revision).status).toBe("saved");
      expect(one(before.db, "select enabled,last_run_at from schedules where id='repo-sync'")).toEqual({ enabled: 0, last_run_at: null });
    } finally { before.db.close(); }
    const { app, server } = await boot(home, bootOptions);
    try {
      expect(one(app.db, "select enabled,cron,config,last_run_at from schedules where id='repo-sync'")).toEqual({
        enabled: 0, cron: "13 8 * * *", config: '{"preserve":"演示"}', last_run_at: null,
      });
      expect(one(app.db, "select value from kv where key='repo_sync_default_on'")).toBeDefined();
    } finally { stopWorker(); await server.close(); app.db.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 30_000);

it("只预览不应用，并不改变旧库原有的仓库同步迁移", async () => {
  const home = testHome({ modules: { disabled: ["lark", "telegram", "onebot"] } });
  try {
    const before = testApp(home);
    try {
      run(before.db, "insert into schedules(id,kind,cron,enabled) values(?,?,?,?)", "repo-sync", "repo-sync", "13 8 * * *", 0);
      expect(previewPresetApplication(before, "owner", "personal-notes").status).toBe("ready");
      expect(one(before.db, "select value from kv where key='repo_sync_default_on'")).toBeUndefined();
    } finally { before.db.close(); }
    const { app, server } = await boot(home, bootOptions);
    try {
      expect(one(app.db, "select enabled,cron,last_run_at from schedules where id='repo-sync'")).toEqual({
        enabled: 1, cron: "13 8 * * *", last_run_at: null,
      });
    } finally { stopWorker(); await server.close(); app.db.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 30_000);
