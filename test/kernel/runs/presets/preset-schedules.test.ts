import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { all, exec, run, type Db } from "../../../../src/core/db.ts";
import {
  consumePresetScheduleIntent, presetScheduleCatchUpFloors, presetScheduleIntentKey,
  presetScheduleReceipt, stagePresetScheduleIntent,
} from "../../../../src/kernel/runs/preset-schedules.ts";
import { defaultSchedule, ensureDefaultSchedules } from "../../../../src/kernel/runs/scheduler.ts";
import { openHome, sqliteTestApp, testApp, testHome } from "../../../helpers.ts";

const at = new Date("2026-05-01T10:00:00Z");
const former = "2026-04-28T10:00:00Z";
const define = defaultSchedule;
const set = (id: string, expectedEnabled: boolean | null, nextEnabled: boolean) => ({ id, kind: id, expectedEnabled, nextEnabled });
const schedules = (db: Db) => all(db, "select * from schedules order by id");
const scopedRows = (db: Db) =>
  all<{ id: string; enabled: number }>(db, "select * from schedules where id in ('heartbeat','item-sweep') order by id");

function seed(db: Db, id: string, enabled: number) {
  run(db, "insert into schedules(id,kind,cron,space_id,config,enabled,last_run_at) values(?,?,?,?,?,?,?)",
    id, id, "17 8 * * 1", "personal", '{"note":"演示字段不进入计划"}', enabled, former);
}

it("新库先应用计划再播种；预设关闭的默认定时不被播种反开", () => {
  const home = testHome();
  try {
    const raw: Record<string, unknown> = { futureModule: { keep: true } };
    const fresh = testApp(home);
    try {
      expect(stagePresetScheduleIntent(fresh.db, raw, [set("heartbeat", null, false)])).toBe(true);
      expect(schedules(fresh.db)).toHaveLength(0);
      writeFileSync(join(home, "config.json"), JSON.stringify(raw));
    } finally { fresh.db.close(); }
    const reboot = openHome(home);
    try {
      const loaded = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Record<string, unknown>;
      expect(consumePresetScheduleIntent(reboot.db, loaded[presetScheduleIntentKey], define, at))
        .toEqual({ generation: 1, applied: ["heartbeat"], skipped: [] });
      expect(scopedRows(reboot.db)).toEqual([expect.objectContaining({ id: "heartbeat", cron: define("heartbeat")!.cron, enabled: 0, last_run_at: null })]);
      ensureDefaultSchedules(reboot);
      expect(scopedRows(reboot.db)).toEqual([
        expect.objectContaining({ id: "heartbeat", enabled: 0, last_run_at: null }),
        expect.objectContaining({ id: "item-sweep", enabled: 1 }),
      ]);
      expect(presetScheduleCatchUpFloors(reboot.db)).not.toHaveProperty("heartbeat");
      expect(consumePresetScheduleIntent(reboot.db, loaded[presetScheduleIntentKey], define, at)).toBeNull();
      expect(presetScheduleReceipt(reboot.db)).toEqual({ generation: 1, applied: ["heartbeat"], skipped: [] });
    } finally { reboot.db.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it("旧库只改启用位，保留配置、上次运行和正在运行的记录；下界只挡新增启用前的补跑", () => {
  const app = testApp();
  try {
    seed(app.db, "heartbeat", 0);
    seed(app.db, "item-sweep", 1);
    const before = scopedRows(app.db);
    run(app.db, "insert into runs(id,kind,status,title,input,created_at,user_id) values(?,?,?,?,?,?,?)",
      "running-example", "heartbeat", "running", "示例巡检", "{}", former, "owner");
    const raw: Record<string, unknown> = { future: "保留" };
    expect(stagePresetScheduleIntent(app.db, raw, [set("heartbeat", false, true), set("item-sweep", true, false)])).toBe(true);
    expect(JSON.stringify(raw)).not.toContain("演示字段不进入计划");
    expect(JSON.stringify(raw)).not.toContain("17 8");
    expect(scopedRows(app.db)).toEqual(before);
    expect(presetScheduleReceipt(app.db)).toBeNull();
    const saved = raw[presetScheduleIntentKey];
    expect(consumePresetScheduleIntent(app.db, saved, define, at))
      .toEqual({ generation: 1, applied: ["heartbeat", "item-sweep"], skipped: [] });
    expect(scopedRows(app.db)).toEqual([{ ...before[0], enabled: 1 }, { ...before[1], enabled: 0 }]);
    expect(all(app.db, "select id,status from runs")).toEqual([{ id: "running-example", status: "running" }]);
    expect(presetScheduleCatchUpFloors(app.db)).toEqual({ heartbeat: at.getTime() });
    // The interval before enablement stays ineligible, without rewriting the true last-run timestamp.
    expect(Date.parse(former)).toBeLessThan(presetScheduleCatchUpFloors(app.db).heartbeat!);
    expect(at.getTime() + 1000).toBeGreaterThan(presetScheduleCatchUpFloors(app.db).heartbeat!);
    run(app.db, "update schedules set enabled=0 where id=?", "heartbeat");
    expect(consumePresetScheduleIntent(app.db, saved, define, new Date(at.getTime() + 1000))).toBeNull();
    expect(scopedRows(app.db)[0]!.enabled).toBe(0);
    expect(presetScheduleReceipt(app.db)?.applied).toEqual(["heartbeat", "item-sweep"]);

    expect(stagePresetScheduleIntent(app.db, raw, [set("item-sweep", false, true)])).toBe(true);
    expect(consumePresetScheduleIntent(app.db, raw[presetScheduleIntentKey], define, at)?.generation).toBe(2);
    expect(consumePresetScheduleIntent(app.db, saved, define, at)).toBeNull();
    expect(presetScheduleReceipt(app.db)).toEqual({ generation: 2, applied: ["item-sweep"], skipped: [] });
  } finally { app.db.close(); }
});

it("预览过期或已有待重启计划时拒绝保存；待应用期间手改过的行不覆盖且不重试", () => {
  const app = testApp();
  try {
    seed(app.db, "heartbeat", 0);
    seed(app.db, "item-sweep", 1);
    const raw: Record<string, unknown> = {};
    expect(() => stagePresetScheduleIntent(app.db, raw, [set("heartbeat", true, false)])).toThrow("重新预览");
    expect(raw).not.toHaveProperty(presetScheduleIntentKey);
    stagePresetScheduleIntent(app.db, raw, [set("heartbeat", false, true), set("item-sweep", true, false)]);
    const first = structuredClone(raw);
    expect(() => stagePresetScheduleIntent(app.db, raw, [])).toThrow("仍等重启");
    expect(raw).toEqual(first);
    run(app.db, "update schedules set cron=?,config=? where id=?", "25 9 * * 2", '{"note":"人工修改"}', "heartbeat");
    run(app.db, "delete from schedules where id=?", "item-sweep");
    const before = scopedRows(app.db);
    const receipt = { generation: 1, applied: [], skipped: [
      { id: "heartbeat", reason: "manual-change" }, { id: "item-sweep", reason: "manual-change" },
    ] };
    expect(consumePresetScheduleIntent(app.db, raw[presetScheduleIntentKey], define, at)).toEqual(receipt);
    expect(scopedRows(app.db)).toEqual(before);
    expect(presetScheduleCatchUpFloors(app.db)).toEqual({});
    expect(consumePresetScheduleIntent(app.db, raw[presetScheduleIntentKey], define, at)).toBeNull();
    expect(presetScheduleReceipt(app.db)).toEqual(receipt);
    expect(JSON.stringify(receipt)).not.toContain("人工修改");
  } finally { app.db.close(); }
});

it("同一事务失败时回滚前面的启用位和收据；修复后才能消费", () => {
  const app = sqliteTestApp();
  try {
    seed(app.db, "heartbeat", 0);
    seed(app.db, "item-sweep", 1);
    const before = scopedRows(app.db);
    const raw: Record<string, unknown> = {};
    stagePresetScheduleIntent(app.db, raw, [set("heartbeat", false, true), set("item-sweep", true, false)]);
    exec(app.db, "create trigger test_fail before update on schedules when old.id='item-sweep' begin select raise(abort,'示例失败'); end");
    expect(() => consumePresetScheduleIntent(app.db, raw[presetScheduleIntentKey], define, at)).toThrow();
    expect(scopedRows(app.db)).toEqual(before);
    expect(presetScheduleReceipt(app.db)).toBeNull();
    expect(presetScheduleCatchUpFloors(app.db)).toEqual({});
    exec(app.db, "drop trigger test_fail");
    expect(consumePresetScheduleIntent(app.db, raw[presetScheduleIntentKey], define, at)?.applied).toEqual(["heartbeat", "item-sweep"]);
  } finally { app.db.close(); }
});
