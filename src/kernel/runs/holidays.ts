import { seqMap } from "../../core/seq.ts";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { workDateSchema, type HolidaySource, type NetworkPolicy } from "../../core/config.ts";
import { all, run, tx, stmt, dbTurn } from "../../core/db.ts";
import { HttpError, now, sha256, zonedParts } from "../../core/util.ts";
import { networkRequest } from "../agent/egress/network-request.ts";
import { registerScheduleKind } from "./scheduler.ts";

export type HolidayDay = { date: string; off: boolean; name: string | null; sources: string[] };
export type HolidayFetch = { source_key: string; year: number; fetched_at: string | null; count: number; attempted_at: string; error: string | null };
export const sourceKey = (s: HolidaySource) => sha256(JSON.stringify(s));
type YearDays = { days: Map<string, HolidayDay>; missing: string[] };
const caches = new WeakMap<App, { signature: string; years: Map<string, YearDays> }>();
export function invalidateHolidays(app: App) { caches.delete(app); }
export async function holidayYear(app: App, calendar: string, year: number): Promise<YearDays> {
  const signature = JSON.stringify(app.config.workHours);
  let cache = caches.get(app);
  if (!cache || cache.signature !== signature) { cache = { signature, years: new Map() }; caches.set(app, cache); }
  const key = `${calendar}:${year}`;
  const previous = cache.years.get(key);
  if (previous) return previous;
  const keys = [...new Set(app.config.workHours.calendars.find(c => c.id === calendar)!.holidays.sources.map(sourceKey))];
  const days = new Map<string, HolidayDay>();
  let missing: string[] = [];
  if (keys.length) {
    const marks = keys.map(() => "?").join(",");
    const rows = await all<{ source_key: string; date: string; off: number; name: string | null }>(app.db,
      `select source_key,date,off,name from holiday_days where source_key in (${marks}) and date>=? and date<? order by date`, ...keys, `${year}-01-01`, `${year + 1}-01-01`);
    // Later sources in the configured list win when two subscriptions disagree.
    for (const source of keys) for (const r of rows) if (r.source_key === source) {
      const old = days.get(r.date);
      days.set(r.date, { date: r.date, off: !!r.off, name: r.name, sources: [...(old?.sources ?? []), source] });
    }
    const fetched = await all<{ source_key: string }>(app.db, `select source_key from holiday_fetches where source_key in (${marks}) and year=? and fetched_at is not null`, ...keys, year);
    missing = keys.filter(k => !fetched.some(r => r.source_key === k));
  }
  const value = { days, missing };
  if (cache.years.size >= 100) cache.years.clear();
  cache.years.set(key, value);
  return value;
}

const daySchema = z.object({ date: workDateSchema, off: z.boolean(), name: z.string().max(200).optional() });
const dayList = z.array(daySchema).max(10000);
type ParsedDay = z.infer<typeof daySchema>;
const nextDay = (date: string) => new Date(Date.parse(date + "T00:00:00Z") + 86400_000).toISOString().slice(0, 10);
const icsDate = (s: string) => workDateSchema.parse(s.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3"));
function parseIcs(text: string): ParsedDay[] {
  const days: ParsedDay[] = [];
  let event: { start?: string; end?: string; name?: string } | undefined;
  for (const line of text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)) {
    if (line === "BEGIN:VEVENT") event = {};
    else if (line === "END:VEVENT" && event) {
      if (event.start) {
        const end = event.end ?? nextDay(event.start);
        if (end <= event.start) throw new Error("全天事件结束日期须晚于开始日期");
        for (let date = event.start; date < end; date = nextDay(date)) {
          if (days.length >= 10000) throw new Error("日历超过 10000 个日期");
          days.push(daySchema.parse({ date, off: true, name: event.name }));
        }
      }
      event = undefined;
    } else if (event) {
      const colon = line.indexOf(":"), key = line.slice(0, colon), value = line.slice(colon + 1);
      if (key.split(";")[0] === "DTSTART" && key.split(";").includes("VALUE=DATE")) event.start = icsDate(value);
      else if (/^DTEND(?:;[^:]*)?$/.test(key) && /^\d{8}$/.test(value)) event.end = icsDate(value);
      else if (key === "SUMMARY") event.name = value.replace(/\\[nN]/g, "\n").replace(/\\([,;\\])/g, "$1");
    }
  }
  if (event) throw new Error("日历 VEVENT 未结束");
  if (!text.includes("BEGIN:VCALENDAR") || !text.includes("END:VCALENDAR")) throw new Error("来源不是完整的 ICS 日历");
  return days;
}
export function parseHolidays(source: HolidaySource, text: string): ParsedDay[] {
  if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error("节假日响应超过 2 MB");
  if (source.kind === "ics") return parseIcs(text);
  const data: unknown = JSON.parse(text);
  if (source.kind === "nager") return z.array(z.object({ date: workDateSchema, localName: z.string().max(200).optional(), name: z.string().max(200).optional() })).max(10000).parse(data).map(d => ({ date: d.date, off: true, name: d.localName ?? d.name }));
  if (source.format === "list") return dayList.parse(data);
  return z.object({ days: z.array(z.object({ name: z.string().max(200).optional(), date: workDateSchema, isOffDay: z.boolean() })).max(10000) }).parse(data).days.map(d => ({ date: d.date, off: d.isOffDay, name: d.name }));
}
export function holidayConnection(href: string, env: NodeJS.ProcessEnv = process.env): NetworkPolicy["connection"] {
  const u = new URL(href);
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  const bypass = (env.no_proxy ?? env.NO_PROXY ?? "").split(/[\s,]+/).some(v => {
    if (v === "*") return true;
    const [host, p] = v.toLowerCase().split(":");
    const h = host.replace(/^\*?\./, "");
    return !!h && (!p || p === port) && (u.hostname.toLowerCase() === h || ((host.startsWith(".") || host.startsWith("*.")) && u.hostname.toLowerCase().endsWith("." + h)));
  });
  const proxy = u.protocol === "https:" ? env.https_proxy ?? env.HTTPS_PROXY : env.http_proxy ?? env.HTTP_PROXY;
  const url = proxy ?? env.all_proxy ?? env.ALL_PROXY;
  if (bypass || !url) return { type: "system" };
  if (!/^https?:$/.test(new URL(url).protocol)) throw new Error("节假日请求的出网代理须为 HTTP(S)");
  return { type: "proxy", url };
}
export type HolidayRequest = (url: string, signal: AbortSignal) => Promise<string>;
const requestHolidays: HolidayRequest = (url, signal) => networkRequest(holidayConnection(url), url, signal, { accept: "application/json, text/calendar", maxBytes: 2 * 1024 * 1024 });
const fetching = new WeakMap<App, Map<string, Promise<void>>>();
function fetchYear(app: App, source: HolidaySource, year: number, request: HolidayRequest) {
  const key = sourceKey(source), pendingKey = key + ":" + year;
  let pending = fetching.get(app);
  if (!pending) { pending = new Map(); fetching.set(app, pending); }
  const previous = pending.get(pendingKey);
  if (previous) return previous;
  const work = dbTurn(async () => {
    const attempted = now();
    try {
      const url = source.kind === "nager" ? `https://date.nager.at/api/v3/PublicHolidays/${year}/${source.country}` : source.url.replaceAll("{year}", String(year));
      const parsed = parseHolidays(source, await request(url, AbortSignal.timeout(15000)));
      const days = new Map(parsed.filter(d => +d.date.slice(0, 4) === year).map(d => [d.date, d]));
      const fetched = now();
      await tx(app.db, async () => {
        await run(app.db, "delete from holiday_days where source_key=? and date>=? and date<?", key, `${year}-01-01`, `${year + 1}-01-01`);
        const insert = stmt(app.db, "insert into holiday_days(source_key,date,off,name,fetched_at) values(?,?,?,?,?)");
        for (const d of days.values()) await insert.run(key, d.date, d.off ? 1 : 0, d.name ?? null, fetched);
        await run(app.db, `insert into holiday_fetches values(?,?,?,?,?,null) on conflict(source_key,year) do update set fetched_at=excluded.fetched_at,count=excluded.count,attempted_at=excluded.attempted_at,error=null`, key, year, fetched, days.size, attempted);
      });
    } catch (e) {
      // Do not store URLs, proxy credentials, response bodies or parser input in status errors.
      const error = e instanceof z.ZodError || e instanceof SyntaxError ? "节假日数据格式或日期不正确" : String(e instanceof Error ? e.message : e).replace(/https?:\/\/\S+/g, "[地址]").slice(0, 500);
      await run(app.db, `insert into holiday_fetches(source_key,year,attempted_at,error) values(?,?,?,?) on conflict(source_key,year) do update set attempted_at=excluded.attempted_at,error=excluded.error`, key, year, attempted, error);
    } finally { invalidateHolidays(app); }
  }).finally(() => pending!.delete(pendingKey));
  pending.set(pendingKey, work);
  return work;
}
export async function holidayStatus(app: App, calendarId?: string) {
  const calendars = calendarId ? app.config.workHours.calendars.filter(c => c.id === calendarId) : app.config.workHours.calendars;
  if (calendarId && !calendars.length) throw new HttpError(400, "工作时间口径不存在");
  return seqMap(calendars, async c => ({ calendar: c.id, sources: await seqMap(c.holidays.sources, async source => {
    const key = sourceKey(source);
    const years = await all<HolidayFetch>(app.db, "select * from holiday_fetches where source_key=? order by year desc limit 10", key);
    const latest = [...years].sort((a, b) => b.attempted_at.localeCompare(a.attempted_at))[0];
    return { key, source, fetchedAt: years.map(y => y.fetched_at).filter((s): s is string => !!s).sort().at(-1) ?? null, attemptedAt: latest?.attempted_at ?? null, count: years.reduce((n, y) => n + y.count, 0), error: years.filter(y => y.error).map(y => `${y.year}: ${y.error}`).join("；") || null, years };
  }) }));
}
export async function refreshHolidays(app: App, calendarId?: string, request: HolidayRequest = requestHolidays, at = new Date()) {
  const calendars = calendarId ? app.config.workHours.calendars.filter(c => c.id === calendarId) : app.config.workHours.calendars;
  if (calendarId && !calendars.length) throw new HttpError(400, "工作时间口径不存在");
  const jobs = new Map<string, { source: HolidaySource; year: number }>();
  for (const c of calendars) {
    const year = zonedParts(at, c.timeZone ?? app.config.timezone).year;
    for (const source of c.holidays.sources) for (const y of [year, year + 1]) jobs.set(sourceKey(source) + ":" + y, { source, year: y });
  }
  // Two requests at a time, bounded by 10 calendars and 10 sources each.
  const queue = [...jobs.values()];
  await Promise.all([0, 1].map(async () => dbTurn(async () => { for (;;) { const job = queue.shift(); if (!job) return; await fetchYear(app, job.source, job.year, request); } })));
  return holidayStatus(app, calendarId);
}
registerScheduleKind("holiday-refresh", app => { void dbTurn(() => refreshHolidays(app)).catch(e => console.warn("[omem] 刷新节假日失败", e)); });
