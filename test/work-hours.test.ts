import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configSchema, defaultWorkHours, loadConfig, saveConfig, workHoursSchema } from "../src/core/config.ts";
import { workedMs, breakdown, calendarDays } from "../src/core/work-hours.ts";
import { sourceKey } from "../src/core/holidays.ts";
import { run } from "../src/core/db.ts";
import { testApp } from "./helpers.ts";
import type { App } from "../src/core/app.ts";

const apps: App[] = [];
const fixture = () => { const app = testApp(); app.config.timezone = "Asia/Shanghai"; apps.push(app); return app; };
const hour = 3600_000;
afterEach(() => { vi.restoreAllMocks(); for (const app of apps.splice(0)) app.db.close(); });
describe("工作时间设置与计算", () => {
  it("默认口径独立且保存时保留其他设置", () => {
    const app = fixture();
    expect(app.config.workHours).toEqual(defaultWorkHours());
    // Another process writes the persisted settings without replacing this process's merge baseline.
    writeFileSync(join(app.home, "config.json"), JSON.stringify({ ...app.config, language: "en" }));
    app.config.workHours.calendars[0].name = "日常"; saveConfig(app.config, app.home);
    expect(loadConfig(app.home).language).toBe("en");
    expect(configSchema.parse({}).workHours.calendars[0].name).toBe("值班时间");
  });
  it("拒绝无效时间、日期、时区、编号、重复编号和超长列表", () => {
    const bad = (change: (w: ReturnType<typeof defaultWorkHours>) => void) => { const w = defaultWorkHours(); change(w); expect(workHoursSchema.safeParse(w).success).toBe(false); };
    bad(w => w.default = "absent"); bad(w => w.calendars[0].id = "bad/id");
    bad(w => w.calendars[1].id = "duty"); bad(w => w.calendars[0].name = "x".repeat(81));
    bad(w => w.calendars[0].hours[0].from = "9:00"); bad(w => w.calendars[0].hours[0].to = "24:01");
    bad(w => w.calendars[0].hours[0].to = "10:00"); bad(w => w.calendars[0].breaks[0].to = "11:00");
    bad(w => w.calendars = Array.from({ length: 11 }, (_, i) => ({ ...w.calendars[0], id: "c" + i })));
    expect(workHoursSchema.safeParse({ ...defaultWorkHours(), typo: true }).success).toBe(false);
    expect(workHoursSchema.safeParse({ ...defaultWorkHours(), calendars: [{ ...defaultWorkHours().calendars[0], timeZone: "invalid" }] }).success).toBe(false);
    const c = defaultWorkHours().calendars[0];
    for (const date of ["2026-02-30", "2026-1-01"]) expect(workHoursSchema.safeParse({ default: c.id, calendars: [{ ...c, holidays: { ...c.holidays, add: [date] } }] }).success).toBe(false);
  });
  it("扣午休与晚饭，跨天和周末只算工作日", () => {
    const app = fixture();
    expect(workedMs(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-27T21:00:00+08:00")).toBe(8 * hour);
    expect(workedMs(app, "duty", "2026-11-27T17:00:00+08:00", "2026-11-30T15:00:00+08:00")).toBe(6 * hour);
    const ds = breakdown(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-27T21:00:00+08:00");
    expect(ds[0].deducted.map(r => r.name)).toEqual(["午休", "晚饭"]);
    expect(ds[0].missingSources).toHaveLength(1);
  });
  it("合并重叠工作时段和休息，不重复计时", () => {
    const app = fixture(), c = app.config.workHours.calendars[0];
    c.hours.push({ from: "11:00", to: "16:00" }); c.breaks.push({ from: "13:00", to: "15:00" });
    expect(workedMs(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-27T21:00:00+08:00")).toBe(7 * hour);
  });
  it("手动放假和调休覆盖订阅，remove 冲突时优先", () => {
    const app = fixture(), c = app.config.workHours.calendars[0], key = sourceKey(c.holidays.sources[0]);
    run(app.db, "insert into holiday_days values(?,?,?,?,?)", key, "2026-11-27", 1, "放假", "2026-11-01");
    run(app.db, "insert into holiday_days values(?,?,?,?,?)", key, "2026-11-28", 0, "调休", "2026-11-01");
    expect(workedMs(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-28T21:00:00+08:00")).toBe(8 * hour);
    c.holidays.add = ["2026-11-28", "2026-11-27"]; c.holidays.remove = ["2026-11-27"];
    expect(workedMs(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-28T21:00:00+08:00")).toBe(8 * hour);
    expect(calendarDays(app, c.id, 2026).map(d => [d.date, d.off, d.sources])).toEqual([["2026-11-27", false, ["manual:remove"]], ["2026-11-28", true, ["manual:add"]]]);
  });
  it("跨年计算按口径和年缓存节假日表，设置变化后失效", () => {
    const app = fixture(); const spy = vi.spyOn(app.db, "prepare");
    for (let i = 0; i < 200; i++) workedMs(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-27T21:00:00+08:00");
    expect(spy.mock.calls.filter(([sql]) => sql.includes("from holiday_days"))).toHaveLength(1);
    app.config.workHours.calendars[0].holidays.add.push("2026-11-27");
    expect(workedMs(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-27T21:00:00+08:00")).toBe(0);
    expect(spy.mock.calls.filter(([sql]) => sql.includes("from holiday_days"))).toHaveLength(2);
  });
  it("跨纽约夏令时，跳过的小时不算，重复的小时都算", () => {
    const app = fixture(), c = app.config.workHours.calendars[1]; c.timeZone = "America/New_York";
    expect(workedMs(app, "natural", "2026-03-08T00:00:00-05:00", "2026-03-09T00:00:00-04:00")).toBe(23 * hour);
    expect(workedMs(app, "natural", "2026-11-01T00:00:00-04:00", "2026-11-02T00:00:00-05:00")).toBe(25 * hour);
    c.hours = [{ from: "01:00", to: "02:00" }];
    expect(workedMs(app, "natural", "2026-11-01T00:00:00-04:00", "2026-11-02T00:00:00-05:00")).toBe(2 * hour);
    c.hours = [{ from: "02:00", to: "03:00" }];
    expect(workedMs(app, "natural", "2026-03-08T00:00:00-05:00", "2026-03-09T00:00:00-04:00")).toBe(0);
  });
  it("拒绝倒序、无效时刻、缺口径和超过 400 天；零跨度为零", () => {
    const app = fixture();
    expect(() => workedMs(app, "absent", 0, 1)).toThrow("不存在");
    expect(() => workedMs(app, "natural", 2, 1)).toThrow("早于");
    expect(() => workedMs(app, "natural", "bad", 1)).toThrow("有效时刻");
    expect(() => workedMs(app, "natural", 0, 401 * 86400_000)).toThrow("400 天");
    expect(workedMs(app, "natural", 0, 0)).toBe(0);
    expect(workedMs(app, "natural", "2026-12-31T23:00:00+08:00", "2027-01-01T01:00:00+08:00")).toBe(2 * hour);
  });
});
