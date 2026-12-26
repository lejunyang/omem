import * as queries from "../../../src/core/db.ts";
import Fastify from "fastify";
import { checkRoute } from "../../../src/kernel/identity/routes.ts";
import { changedSettings, settingsView } from "../../../src/kernel/identity/settings-sections.ts";
import { createUser } from "../../../src/core/users.ts";
import { registerWorkHoursRoutes } from "../../../src/kernel/runs/work-hours-http.ts";
import { ensureDefaultSchedules, listSchedules } from "../../../src/kernel/runs/scheduler.ts";
import { HttpError } from "../../../src/core/util.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configSchema, defaultWorkHours, loadConfig, saveConfig, workHoursSchema } from "../../../src/core/config.ts";
import { workedMs, breakdown, calendarDays, workdayHour, workdaysSince } from "../../../src/kernel/runs/work-hours.ts";
import { sourceKey, parseHolidays, refreshHolidays, holidayStatus, holidayConnection } from "../../../src/kernel/runs/holidays.ts";
import { run } from "../../../src/core/db.ts";
import { testApp } from "../../helpers.ts";
import type { App } from "../../../src/core/app.ts";

const apps: App[] = [];
const fixture = async () => { const app = await testApp(); app.config.timezone = "Asia/Shanghai"; apps.push(app); return app; };
const hour = 3600_000;
describe("工作时间接口", () => {
  async function api(app: App) {
    await createUser(app, { id: "reader", name: "只用户" }); await createUser(app, { id: "ordinary", name: "成员" });
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values('reader','settings.assistant.view','global','','allow','2026-11-29','owner','2026-11-29')");
    const server = Fastify();
    server.addHook("preHandler", req => checkRoute(app, req, String(req.headers["x-test-user"] ?? "owner")));
    server.setErrorHandler((e, _req, reply) => reply.status(e instanceof HttpError ? e.status : 500).send({ error: e instanceof Error ? e.message : String(e) }));
    registerWorkHoursRoutes(server, app, async () => '{"days":[]}');
    return server;
  }
  it("读给能看助手设置的人，保存和刷新仅本人；普通设置写入也不能绕过", async () => {
    const app = await fixture(), server = await api(app);
    try {
      for (const url of ["/api/work-hours", "/api/work-hours/days?calendar=duty&year=2026"]) {
        expect((await server.inject({ url, headers: { "x-test-user": "reader" } })).statusCode).toBe(200);
        expect((await server.inject({ url, headers: { "x-test-user": "ordinary" } })).statusCode).toBe(403);
      }
      const preview = { calendar: "duty", from: "2026-11-27T10:00:00+08:00", to: "2026-11-27T21:00:00+08:00" };
      const p = await server.inject({ method: "POST", url: "/api/work-hours/preview", headers: { "x-test-user": "reader" }, payload: preview });
      expect(p.statusCode).toBe(200); expect(p.json().workedMs).toBe(8 * hour);
      expect((await server.inject({ method: "POST", url: "/api/work-hours/preview", headers: { "x-test-user": "ordinary" }, payload: preview })).statusCode).toBe(403);
      for (const method of ["PUT", "POST"] as const) expect((await server.inject({ method, url: method === "PUT" ? "/api/work-hours" : "/api/work-hours/refresh", headers: { "x-test-user": "reader" }, payload: method === "PUT" ? defaultWorkHours() : { calendar: "duty" } })).statusCode).toBe(403);
      const settings = structuredClone(app.config); settings.workHours.calendars[0].name = "改名";
      expect(() => changedSettings(app.config, settings, () => true, false)).toThrow("权限");
      expect(settingsView(app.config, s => s === "assistant", false).workHours).toEqual(app.config.workHours);
      const saved = await server.inject({ method: "PUT", url: "/api/work-hours", payload: { ...defaultWorkHours(), default: "natural" } });
      expect(saved.statusCode).toBe(200); expect(loadConfig(app.home).workHours.default).toBe("natural");
      const refreshed = await server.inject({ method: "POST", url: "/api/work-hours/refresh", payload: { calendar: "duty" } });
      expect(refreshed.statusCode).toBe(200); expect(refreshed.json().refresh[0].sources[0].count).toBe(0);
    } finally { await server.close(); }
  });
  it("接口拒绝非法输入，年度明细返回手动来源，每日任务默认开启", async () => {
    const app = await fixture(), server = await api(app);
    try {
      for (const payload of [{ calendar: "duty", from: "2026-11-27T10:00:00", to: "2026-11-27T21:00:00Z" }, { calendar: "absent", from: "2026-11-27T10:00:00Z", to: "2026-11-27T21:00:00Z" }]) expect((await server.inject({ method: "POST", url: "/api/work-hours/preview", payload })).statusCode).toBe(400);
      expect((await server.inject({ method: "PUT", url: "/api/work-hours", payload: { default: "bad", calendars: [] } })).statusCode).toBe(400);
      expect((await server.inject({ url: "/api/work-hours/days?calendar=duty&year=bad" })).statusCode).toBe(400);
      app.config.workHours.calendars[0].holidays.add = ["2026-11-27"];
      expect((await server.inject({ url: "/api/work-hours/days?calendar=duty&year=2026" })).json().days).toEqual([{ date: "2026-11-27", off: true, name: null, sources: ["manual:add"] }]);
      await ensureDefaultSchedules(app); expect((await listSchedules(app)).find(s => s.kind === "holiday-refresh")).toMatchObject({ enabled: true, cron: "0 1 * * *" });
    } finally { await server.close(); }
  });
});
describe("节假日来源和刷新", () => {
  it("解析 holiday-cn 放假和调休、list 和 Nager 样例", () => {
    const source = defaultWorkHours().calendars[0].holidays.sources[0];
    expect(parseHolidays(source, JSON.stringify({ days: [{ name: "节日", date: "2026-01-01", isOffDay: true }, { name: "调休", date: "2026-01-04", isOffDay: false }] }))).toEqual([{ name: "节日", date: "2026-01-01", off: true }, { name: "调休", date: "2026-01-04", off: false }]);
    expect(parseHolidays({ kind: "json", url: "https://example.com/days", format: "list" }, '[{"date":"2026-01-01","off":true}]')).toEqual([{ date: "2026-01-01", off: true }]);
    expect(parseHolidays({ kind: "nager", country: "US" }, '[{"date":"2026-01-01","localName":"新年","name":"New Year"}]')).toEqual([{ date: "2026-01-01", off: true, name: "新年" }]);
  });
  it("ICS 只计全天 VEVENT，DTEND 排他，处理折行和跨年", () => {
    const days = parseHolidays({ kind: "ics", url: "https://example.com/days.ics" }, ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "DTSTART;VALUE=DATE:20261231", "DTEND;VALUE=DATE:20270102", "SUMMARY:公开", " 日历\\,假期", "END:VEVENT", "BEGIN:VEVENT", "DTSTART:20260101T100000Z", "SUMMARY:定时会议", "END:VEVENT", "END:VCALENDAR"].join("\r\n"));
    expect(days).toEqual([{ date: "2026-12-31", off: true, name: "公开日历,假期" }, { date: "2027-01-01", off: true, name: "公开日历,假期" }]);
  });
  it("拒绝错误数据和超大响应", () => {
    const s = defaultWorkHours().calendars[0].holidays.sources[0];
    expect(() => parseHolidays(s, '{"days":[{"date":"2026-02-30","isOffDay":true}]}')).toThrow();
    expect(() => parseHolidays(s, "x".repeat(2 * 1024 * 1024 + 1))).toThrow("2 MB");
    expect(() => parseHolidays({ kind: "ics", url: "https://example.com" }, "bad")).toThrow("完整");
  });
  it("刷新当年和下一年、失败沿用旧值，成功刷新作废缓存", async () => {
    const app = await fixture();
    const request = vi.fn(async (url: string, signal: AbortSignal) => { expect(signal).toBeInstanceOf(AbortSignal); const year = url.includes("2027") ? 2027 : 2026; return JSON.stringify({ days: [{ date: `${year}-11-27`, name: "假日", isOffDay: true }] }); });
    const at = new Date("2026-11-29T00:00:00Z");
    await refreshHolidays(app, "duty", request, at);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining([expect.stringContaining("2026.json"), expect.stringContaining("2027.json")]));
    expect(await workedMs(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-27T21:00:00+08:00")).toBe(0);
    await refreshHolidays(app, "duty", async () => { throw new Error("网络超时"); }, at);
    const state = (await holidayStatus(app, "duty"))[0].sources[0];
    expect(state.error).toContain("网络超时"); expect(state.fetchedAt).not.toBeNull(); expect(state.count).toBe(2);
    expect(state.years.every(y => y.error && y.attempted_at && y.fetched_at)).toBe(true);
    expect((await breakdown(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-27T21:00:00+08:00"))[0].missingSources).toEqual([]);
    await refreshHolidays(app, "duty", async () => '{"days":[]}', at);
    expect(await workedMs(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-27T21:00:00+08:00")).toBe(8 * hour);
  });
  it("list、ICS、Nager 的刷新结果进入工作用时和年度明细", async () => {
    const app = await fixture(), c = app.config.workHours.calendars[0], at = new Date("2026-11-29T00:00:00Z");
    const cases = [
      { source: { kind: "json" as const, url: "https://example.com/days", format: "list" as const }, text: '[{"date":"2026-11-27","off":true},{"date":"2026-11-28","off":false}]', total: 8 * hour },
      { source: { kind: "ics" as const, url: "https://example.com/days.ics" }, text: "BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART;VALUE=DATE:20261127\nEND:VEVENT\nEND:VCALENDAR", total: 0 },
      { source: { kind: "nager" as const, country: "US" }, text: '[{"date":"2026-11-27","name":"Public holiday"}]', total: 0 },
    ];
    for (const sample of cases) {
      c.holidays.sources = [sample.source];
      await refreshHolidays(app, "duty", async () => sample.text, at);
      expect(await workedMs(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-28T21:00:00+08:00")).toBe(sample.total);
      expect((await calendarDays(app, "duty", 2026))[0]).toMatchObject({ date: "2026-11-27", off: true, sources: [sourceKey(sample.source)] });
    }
  });
  it("首次抓取失败标缺来源并按星期算；同来源并发只请求一次", async () => {
    const app = await fixture(), at = new Date("2026-11-29T00:00:00Z");
    const request = vi.fn(async () => { await new Promise(r => setTimeout(r, 10)); throw new Error("离线"); });
    await Promise.all([refreshHolidays(app, "duty", request, at), refreshHolidays(app, "duty", request, at)]);
    expect(request).toHaveBeenCalledTimes(2);
    const day = (await breakdown(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-27T21:00:00+08:00"))[0];
    expect(day.workedMs).toBe(8 * hour); expect(day.missingSources).toHaveLength(1);
  });
  it("复用宿主的代理环境，NO_PROXY 可以指定直连", () => {
    expect(holidayConnection("https://example.com/days", { HTTPS_PROXY: "http://127.0.0.1:7890" })).toEqual({ type: "proxy", url: "http://127.0.0.1:7890" });
    expect(holidayConnection("https://example.com/days", { HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: ".example.com" })).toEqual({ type: "system" });
    expect(() => holidayConnection("https://example.com", { ALL_PROXY: "socks5://127.0.0.1:1080" })).toThrow("HTTP(S)");
  });
});
afterEach(() => { vi.restoreAllMocks(); for (const app of apps.splice(0)) app.db.close(); });
describe("工作时间设置与计算", () => {
  it("默认口径独立且保存时保留其他设置", async () => {
    const app = await fixture();
    expect(app.config.workHours).toEqual(defaultWorkHours());
    // Another process writes the persisted settings without replacing this process's merge baseline.
    writeFileSync(join(app.home, "config.json"), JSON.stringify({ ...app.config, language: "en" }));
    app.config.workHours.calendars[0].name = "日常"; await saveConfig(app.config, app.home);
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
  it("扣午休与晚饭，跨天和周末只算工作日", async () => {
    const app = await fixture();
    expect(await workedMs(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-27T21:00:00+08:00")).toBe(8 * hour);
    expect(await workedMs(app, "duty", "2026-11-27T17:00:00+08:00", "2026-11-30T15:00:00+08:00")).toBe(6 * hour);
    const ds = await breakdown(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-27T21:00:00+08:00");
    expect(ds[0].deducted.map(r => r.name)).toEqual(["午休", "晚饭"]);
    expect(ds[0].missingSources).toHaveLength(1);
  });
  it("合并重叠工作时段和休息，不重复计时", async () => {
    const app = await fixture(), c = app.config.workHours.calendars[0];
    c.hours.push({ from: "11:00", to: "16:00" }); c.breaks.push({ from: "13:00", to: "15:00" });
    expect(await workedMs(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-27T21:00:00+08:00")).toBe(7 * hour);
  });
  it("手动放假和调休覆盖订阅，remove 冲突时优先", async () => {
    const app = await fixture(), c = app.config.workHours.calendars[0], key = sourceKey(c.holidays.sources[0]);
    await run(app.db, "insert into holiday_days values(?,?,?,?,?)", key, "2026-11-27", 1, "放假", "2026-11-01");
    await run(app.db, "insert into holiday_days values(?,?,?,?,?)", key, "2026-11-28", 0, "调休", "2026-11-01");
    expect(await workedMs(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-28T21:00:00+08:00")).toBe(8 * hour);
    c.holidays.add = ["2026-11-28", "2026-11-27"]; c.holidays.remove = ["2026-11-27"];
    expect(await workedMs(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-28T21:00:00+08:00")).toBe(8 * hour);
    expect((await calendarDays(app, c.id, 2026)).map(d => [d.date, d.off, d.sources])).toEqual([["2026-11-27", false, ["manual:remove"]], ["2026-11-28", true, ["manual:add"]]]);
  });
  it("跨年计算按口径和年缓存节假日表，设置变化后失效", async () => {
    const app = await fixture(); const spy = vi.spyOn(queries, "all");
    for (let i = 0; i < 200; i++) await workedMs(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-27T21:00:00+08:00");
    expect(spy.mock.calls.filter(([db, sql]) => db === app.db && sql.includes("from holiday_days"))).toHaveLength(1);
    app.config.workHours.calendars[0].holidays.add.push("2026-11-27");
    expect(await workedMs(app, "duty", "2026-11-27T10:00:00+08:00", "2026-11-27T21:00:00+08:00")).toBe(0);
    expect(spy.mock.calls.filter(([db, sql]) => db === app.db && sql.includes("from holiday_days"))).toHaveLength(2);
  });
  it("跨纽约夏令时，跳过的小时不算，重复的小时都算", async () => {
    const app = await fixture(), c = app.config.workHours.calendars[1]; c.timeZone = "America/New_York";
    expect(await workedMs(app, "natural", "2026-03-08T00:00:00-05:00", "2026-03-09T00:00:00-04:00")).toBe(23 * hour);
    expect(await workedMs(app, "natural", "2026-11-01T00:00:00-04:00", "2026-11-02T00:00:00-05:00")).toBe(25 * hour);
    c.hours = [{ from: "01:00", to: "02:00" }];
    expect(await workedMs(app, "natural", "2026-11-01T00:00:00-04:00", "2026-11-02T00:00:00-05:00")).toBe(2 * hour);
    c.hours = [{ from: "02:00", to: "03:00" }];
    expect(await workedMs(app, "natural", "2026-03-08T00:00:00-05:00", "2026-03-09T00:00:00-04:00")).toBe(0);
  });
  it("拒绝倒序、无效时刻、缺口径和超过 400 天；零跨度为零", async () => {
    const app = await fixture();
    await expect(() => workedMs(app, "absent", 0, 1)).rejects.toThrow("不存在");
    await expect(() => workedMs(app, "natural", 2, 1)).rejects.toThrow("早于");
    await expect(() => workedMs(app, "natural", "bad", 1)).rejects.toThrow("有效时刻");
    await expect(() => workedMs(app, "natural", 0, 401 * 86400_000)).rejects.toThrow("400 天");
    expect(await workedMs(app, "natural", 0, 0)).toBe(0);
    expect(await workedMs(app, "natural", "2026-12-31T23:00:00+08:00", "2027-01-01T01:00:00+08:00")).toBe(2 * hour);
  });
});

it("按默认口径数工作日：当天不算，周末和假日跳过，调休的周末算；当天的钟点按口径的时区", async () => {
  const app = await fixture(), c = app.config.workHours.calendars[0];
  // 2026-12-10 是周四。
  expect(await workdaysSince(app, "2026-12-10T01:00:00+08:00", "2026-12-10T23:00:00+08:00")).toBe(0);
  expect(await workdaysSince(app, "2026-12-10T23:00:00+08:00", "2026-12-14T09:00:00+08:00")).toBe(2);
  expect(await workdayHour(app, new Date("2026-12-10T10:30:00+08:00"))).toBe(10);
  expect(await workdayHour(app, new Date("2026-12-12T10:30:00+08:00"))).toBeNull();
  c.holidays.add = ["2026-12-14"];
  c.holidays.remove = ["2026-12-12"];
  expect(await workdaysSince(app, "2026-12-10T23:00:00+08:00", "2026-12-14T09:00:00+08:00")).toBe(2);
  expect(await workdayHour(app, new Date("2026-12-14T10:30:00+08:00"))).toBeNull();
  expect(await workdayHour(app, new Date("2026-12-12T10:30:00+08:00"))).toBe(10);
  c.timeZone = "America/New_York";
  expect(await workdayHour(app, new Date("2026-12-10T10:30:00+08:00"))).toBe(21);
});
