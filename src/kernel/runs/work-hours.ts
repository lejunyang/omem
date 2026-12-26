import type { App } from "../../core/app.ts";
import type { WorkCalendar } from "../../core/config.ts";
import { holidayYear, type HolidayDay } from "./holidays.ts";
import { HttpError } from "../../core/util.ts";

const DAY = 86400_000;
type Interval = { from: number; to: number };
export type WorkDayBreakdown = {
  date: string; work: { from: string; to: string }[]; deducted: { from: string; to: string; name?: string }[];
  holiday: boolean; workingDay: boolean; sources: string[]; name: string | null; missingSources: string[]; workedMs: number;
};
const formatters = new Map<string, Intl.DateTimeFormat>();
function wall(ms: number, zone: string) {
  let f = formatters.get(zone);
  if (!f) { f = new Intl.DateTimeFormat("en-CA", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }); formatters.set(zone, f); }
  const p = Object.fromEntries(f.formatToParts(ms).map(v => [v.type, v.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) + (ms % 1000 + 1000) % 1000;
}
const offset = (ms: number, zone: string) => wall(ms, zone) - ms;
function merge(rs: Interval[]) {
  const out: Interval[] = [];
  for (const r of rs.sort((a, b) => a.from - b.from)) {
    const last = out.at(-1);
    if (last && r.from <= last.to) last.to = Math.max(last.to, r.to);
    else out.push({ ...r });
  }
  return out;
}
const minute = (s: string) => +s.slice(0, 2) * 60 + +s.slice(3);
// Intersect wall-clock intervals with constant-offset UTC segments. Both occurrences of a
// repeated hour count; a skipped hour has no UTC intersection. No process-wide TZ changes.
function dayIntervals(date: string, zone: string, ranges: { from: string; to: string }[]) {
  const start = Date.parse(date + "T00:00:00Z");
  const end = start + DAY + 18 * 3600_000;
  const out: Interval[] = [];
  let segment = start - 18 * 3600_000, at = segment, off = offset(at, zone);
  function add(to: number) {
    for (const r of ranges) {
      const from = Math.max(segment, start + minute(r.from) * 60_000 - off);
      const until = Math.min(to, start + minute(r.to) * 60_000 - off);
      if (from < until) out.push({ from, to: until });
    }
  }
  while (at < end) {
    const next = Math.min(end, at + 3600_000), nextOff = offset(next, zone);
    if (off !== nextOff) {
      let lo = at, hi = next;
      while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); if (offset(mid, zone) === off) lo = mid; else hi = mid; }
      add(hi); segment = hi; off = nextOff;
    }
    at = next;
  }
  add(end);
  return merge(out);
}
const intervalCaches = new WeakMap<App, { signature: string; days: Map<string, { hours: Interval[]; breaks: (Interval & { name?: string })[] }> }>();
function intervals(app: App, c: WorkCalendar, date: string, zone: string) {
  const signature = JSON.stringify([app.config.workHours, app.config.timezone]);
  let cache = intervalCaches.get(app);
  if (!cache || cache.signature !== signature) { cache = { signature, days: new Map() }; intervalCaches.set(app, cache); }
  const key = c.id + ":" + date;
  let value = cache.days.get(key);
  if (!value) {
    value = { hours: dayIntervals(date, zone, c.hours), breaks: c.breaks.flatMap(r => dayIntervals(date, zone, [r]).map(i => ({ ...i, name: r.name }))) };
    if (cache.days.size >= 4000) cache.days.clear();
    cache.days.set(key, value);
  }
  return value;
}
export function workCalendar(app: App, id: string) {
  const c = app.config.workHours.calendars.find(c => c.id === id);
  if (!c) throw new HttpError(400, "工作时间口径不存在");
  return c;
}
export async function calendarDays(app: App, calendarId: string, year: number): Promise<HolidayDay[]> {
  const c = workCalendar(app, calendarId);
  if (!Number.isInteger(year) || year < 1 || year > 9998) throw new HttpError(400, "年份须为 1–9998");
  const days = new Map((await holidayYear(app, c.id, year)).days);
  for (const date of c.holidays.add) if (+date.slice(0, 4) === year) days.set(date, { date, off: true, name: null, sources: ["manual:add"] });
  for (const date of c.holidays.remove) if (+date.slice(0, 4) === year) days.set(date, { date, off: false, name: null, sources: ["manual:remove"] });
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
}
/** 这一天是不是工作日：手工加减的日子优先，再看节假日表，都没有时看口径里的星期。`dateMs` 是当天的 UTC 零点。 */
async function dayOf(app: App, c: WorkCalendar, dateMs: number) {
  const date = new Date(dateMs).toISOString().slice(0, 10);
  const table = await holidayYear(app, c.id, +date.slice(0, 4));
  let h = table.days.get(date);
  if (c.holidays.add.includes(date)) h = { date, off: true, name: null, sources: ["manual:add"] };
  if (c.holidays.remove.includes(date)) h = { date, off: false, name: null, sources: ["manual:remove"] };
  return { date, h, missing: table.missing, workingDay: h ? !h.off : c.days.includes(new Date(dateMs).getUTCDay() || 7) };
}
/** 默认口径下，从 `from` 的第二天到 `to` 当天有几个工作日。同一天是 0。 */
export async function workdaysSince(app: App, from: string | number | Date, to: string | number | Date): Promise<number> {
  const c = workCalendar(app, app.config.workHours.default), zone = c.timeZone ?? app.config.timezone;
  const last = Math.floor(wall(new Date(to).getTime(), zone) / DAY) * DAY;
  let days = 0;
  for (let at = (Math.floor(wall(new Date(from).getTime(), zone) / DAY) + 1) * DAY; at <= last; at += DAY) days += Number((await dayOf(app, c, at)).workingDay);
  return days;
}
/** 默认口径下，`at` 是工作日时返回当地的钟点，不是工作日返回 null。 */
export async function workdayHour(app: App, at: Date): Promise<number | null> {
  const c = workCalendar(app, app.config.workHours.default), local = wall(at.getTime(), c.timeZone ?? app.config.timezone);
  return (await dayOf(app, c, Math.floor(local / DAY) * DAY)).workingDay ? new Date(local).getUTCHours() : null;
}
export async function breakdown(app: App, calendarId: string, from: string | number | Date, to: string | number | Date): Promise<WorkDayBreakdown[]> {
  const c = workCalendar(app, calendarId), zone = c.timeZone ?? app.config.timezone;
  const begin = new Date(from).getTime(), end = new Date(to).getTime();
  if (!Number.isFinite(begin) || !Number.isFinite(end)) throw new HttpError(400, "开始和结束须为有效时刻");
  if (end < begin) throw new HttpError(400, "结束不能早于开始");
  if (end - begin > 400 * DAY) throw new HttpError(400, "一次计算不能超过 400 天");
  if (begin === end) return [];
  let dateMs = Math.floor(wall(begin, zone) / DAY) * DAY;
  const last = Math.floor(wall(end - 1, zone) / DAY) * DAY;
  const result: WorkDayBreakdown[] = [];
  for (; dateMs <= last; dateMs += DAY) {
    const { date, h, missing, workingDay } = await dayOf(app, c, dateMs);
    const d: WorkDayBreakdown = { date, work: [], deducted: [], holiday: !!h?.off, workingDay, sources: h?.sources ?? [], name: h?.name ?? null, missingSources: missing, workedMs: 0 };
    if (workingDay) {
      const times = intervals(app, c, date, zone);
      for (const hour of times.hours) {
        const a = Math.max(begin, hour.from), b = Math.min(end, hour.to);
        if (a >= b) continue;
        const cuts = times.breaks.map(r => ({ from: Math.max(a, r.from), to: Math.min(b, r.to), name: r.name })).filter(r => r.from < r.to);
        d.deducted.push(...cuts.map(r => ({ from: new Date(r.from).toISOString(), to: new Date(r.to).toISOString(), ...(r.name ? { name: r.name } : {}) })));
        let cursor = a;
        for (const cut of merge(cuts)) { if (cursor < cut.from) d.work.push({ from: new Date(cursor).toISOString(), to: new Date(cut.from).toISOString() }); cursor = cut.to; }
        if (cursor < b) d.work.push({ from: new Date(cursor).toISOString(), to: new Date(b).toISOString() });
      }
      d.workedMs = d.work.reduce((sum, r) => sum + Date.parse(r.to) - Date.parse(r.from), 0);
    }
    result.push(d);
  }
  return result;
}
/** 默认口径下，`from` 到 `to` 之间上班的时段，按先后。午休这类休息算在里面，早于 `to` 一年多的部分不看。 */
export async function workSpans(app: App, from: number, to: number): Promise<Interval[]> {
  return merge((await breakdown(app, app.config.workHours.default, Math.max(from, to - 399 * DAY), to))
    .flatMap(d => [...d.work, ...d.deducted].map(r => ({ from: Date.parse(r.from), to: Date.parse(r.to) }))));
}
export async function workedMs(app: App, calendarId: string, from: string | number | Date, to: string | number | Date): Promise<number> {
  return (await breakdown(app, calendarId, from, to)).reduce((sum, d) => sum + d.workedMs, 0);
}
