import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { applyPreset, previewPresetApplication } from "../../../../src/app/preset-apply.ts";
import { expect, it } from "vitest";
import { presetScheduleDefinition } from "../../../../src/app/presets.ts";
import { configPresetScheduleIntent, editConfigDocument } from "../../../../src/core/config.ts";
import { one, run } from "../../../../src/core/db.ts";
import { stopWorker } from "../../../../src/kernel/agent/run/runs.ts";
import {
  consumePresetScheduleIntent, presetScheduleIntentKey, presetScheduleReceipt, stagePresetScheduleIntent,
} from "../../../../src/kernel/runs/preset-schedules.ts";
import { catchUpSchedules, listSchedules, registerScheduleKind } from "../../../../src/kernel/runs/scheduler.ts";
import { boot } from "../../../../src/main.ts";
import { testApp, testHome } from "../../../helpers.ts";

const change = (id: string, expectedEnabled: boolean | null, nextEnabled: boolean) => ({ id, kind: id, expectedEnabled, nextEnabled });
const bootOptions = { host: "127.0.0.1", port: 0, quiet: true, background: false };

it("先从同次读盘的私有计划启动，再按预设或人工状态播种；下一次启动不重放", async () => {
  const home = testHome({ modules: { disabled: ["lark", "telegram", "onebot"] } });
  try {
    const before = testApp(home);
    try {
      run(before.db, "insert into schedules(id,kind,cron,config,enabled) values(?,?,?,?,?)",
        "item-sweep", "item-sweep", "12 8 * * *", '{"keep":"演示"}', 1);
      expect(editConfigDocument(home, raw => {
        const changed = stagePresetScheduleIntent(before.db, raw, [
          change("heartbeat", null, false), change("item-sweep", true, false),
        ]);
        return { changed, result: changed };
      })).toBe(true);
      expect(listSchedules(before).map(s => s.id)).not.toContain("heartbeat");
      expect(listSchedules(before).find(s => s.id === "item-sweep")?.enabled).toBe(true);
      run(before.db, "update schedules set cron=? where id=?", "14 8 * * *", "item-sweep");
    } finally { before.db.close(); }

    const first = await boot(home, bootOptions);
    try {
      expect(configPresetScheduleIntent(first.app.config)).toBeDefined();
      expect(first.app.config).not.toHaveProperty(presetScheduleIntentKey);
      expect(listSchedules(first.app).find(s => s.id === "heartbeat")).toMatchObject({
        enabled: false, cron: presetScheduleDefinition("heartbeat")!.cron, lastRunAt: null,
      });
      expect(listSchedules(first.app).find(s => s.id === "item-sweep")).toMatchObject({
        enabled: true, cron: "14 8 * * *", config: { keep: "演示" },
      });
      expect(presetScheduleReceipt(first.app.db)).toEqual({
        generation: 1, applied: ["heartbeat"], skipped: [{ id: "item-sweep", reason: "manual-change" }],
      });
      const settings = await first.server.inject({ url: "/api/settings?section=system" });
      expect(settings.statusCode, settings.body).toBe(200);
      expect(settings.body).not.toContain(presetScheduleIntentKey);
      run(first.app.db, "update schedules set enabled=1 where id=?", "heartbeat");
    } finally { stopWorker(); await first.server.close(); first.app.db.close(); }

    const second = await boot(home, bootOptions);
    try {
      expect(listSchedules(second.app).find(s => s.id === "heartbeat")?.enabled).toBe(true);
      expect(presetScheduleReceipt(second.app.db)).toEqual({
        generation: 1, applied: ["heartbeat"], skipped: [{ id: "item-sweep", reason: "manual-change" }],
      });
    } finally { stopWorker(); await second.server.close(); second.app.db.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 30_000);

it("真正的补跑只跳过预设开启前错过的 cron，不影响一直启用的任务或后来错过的时刻", () => {
  const app = testApp();
  const fired: string[] = [];
  registerScheduleKind("heartbeat", () => { fired.push("heartbeat"); });
  registerScheduleKind("item-sweep", () => { fired.push("item-sweep"); });
  try {
    app.config.timezone = "UTC";
    const last = "2026-05-01T08:00:00.000Z";
    for (const [id, enabled] of [["heartbeat", 0], ["item-sweep", 1]] as const) {
      run(app.db, "insert into schedules(id,kind,cron,enabled,last_run_at) values(?,?,?,?,?)", id, id, "0 9 * * *", enabled, last);
    }
    const raw: Record<string, unknown> = {};
    expect(stagePresetScheduleIntent(app.db, raw, [change("heartbeat", false, true)])).toBe(true);
    expect(consumePresetScheduleIntent(app.db, raw[presetScheduleIntentKey], presetScheduleDefinition, new Date("2026-05-01T10:00:00Z"))?.applied)
      .toEqual(["heartbeat"]);
    expect(catchUpSchedules(app, new Date("2026-05-01T10:02:00Z"))).toEqual(["item-sweep"]);
    expect(one<{ last_run_at: string }>(app.db, "select last_run_at from schedules where id='heartbeat'")?.last_run_at).toBe(last);
    // In the next day's simulated clock, the old schedule already ran its regular UTC 09:00 slot.
    run(app.db, "update schedules set last_run_at=? where id='item-sweep'", "2026-05-02T09:00:00Z");
    expect(catchUpSchedules(app, new Date("2026-05-02T10:02:00Z"))).toEqual(["heartbeat"]);
    expect(fired).toEqual(["item-sweep", "heartbeat"]);
  } finally { app.db.close(); }
});

it("冷启拒绝旧版本暂存的空间任务，默认 cron 和仓库同步迁移也不动该行", async () => {
  const home = testHome({ modules: { disabled: ["lark", "telegram", "onebot"] } });
  try {
    const before = testApp(home);
    const rows = () => [
      { id: "heartbeat", cron: "*/15 * * * *", space: "fixture-private-space", config: '{"fixture":"kept"}', enabled: 1 },
      { id: "repo-sync", cron: "0 * * * *", space: "fixture-private-space", config: '{"fixture":"kept"}', enabled: 0 },
    ];
    try {
      for (const row of rows()) run(before.db, "insert into schedules(id,kind,cron,space_id,config,enabled) values(?,?,?,?,?,?)",
        row.id, row.id, row.cron, row.space, row.config, row.enabled);
      const raw: Record<string, unknown> = {};
      expect(() => stagePresetScheduleIntent(before.db, raw, [change("heartbeat", true, false)])).toThrow("仅用于特定空间");
      expect(raw).not.toHaveProperty(presetScheduleIntentKey);
      // 旧版本会记录 scope 作为指纹的一部分，且会匹配这两行；不是只测指纹无效的情况。
      editConfigDocument(home, doc => {
        doc[presetScheduleIntentKey] = { generation: 1, steps: rows().map(row => ({
          id: row.id, kind: row.id, enabled: !row.enabled,
          expected: createHash("sha256").update(JSON.stringify([row.id, row.enabled, row.cron, row.config, row.space])).digest("hex"),
        })) };
        return { changed: true, result: null };
      });
    } finally { before.db.close(); }

    const { app, server } = await boot(home, bootOptions);
    try {
      for (const row of rows()) expect(one(app.db, "select * from schedules where id=?", row.id)).toEqual({
        id: row.id, kind: row.id, space_id: row.space, cron: row.cron, enabled: row.enabled, config: row.config, last_run_at: null,
      });
      const response = await server.inject({ url: "/api/presets" });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ pendingSchedules: false, receipt: { applied: [], skipped: rows().map(row => ({ id: row.id, reason: "space-scoped" })) } });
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
      expect(one(before.db, "select enabled,last_run_at from schedules where id='repo-sync'")).toEqual({ enabled, last_run_at: null });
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
