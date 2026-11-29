import type { App } from "./app.ts";
import type { HolidaySource } from "./config.ts";
import { all } from "./db.ts";
import { sha256 } from "./util.ts";

export type HolidayDay = { date: string; off: boolean; name: string | null; sources: string[] };
export type HolidayFetch = { source_key: string; year: number; fetched_at: string | null; count: number; attempted_at: string; error: string | null };
export const sourceKey = (s: HolidaySource) => sha256(JSON.stringify(s));
type YearDays = { days: Map<string, HolidayDay>; missing: string[] };
const caches = new WeakMap<App, { signature: string; years: Map<string, YearDays> }>();
export function invalidateHolidays(app: App) { caches.delete(app); }
export function holidayYear(app: App, calendar: string, year: number): YearDays {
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
    const rows = all<{ source_key: string; date: string; off: number; name: string | null }>(app.db,
      `select source_key,date,off,name from holiday_days where source_key in (${marks}) and date>=? and date<? order by date`, ...keys, `${year}-01-01`, `${year + 1}-01-01`);
    // Later sources in the configured list win when two subscriptions disagree.
    for (const source of keys) for (const r of rows) if (r.source_key === source) {
      const old = days.get(r.date);
      days.set(r.date, { date: r.date, off: !!r.off, name: r.name, sources: [...(old?.sources ?? []), source] });
    }
    const fetched = all<{ source_key: string }>(app.db, `select source_key from holiday_fetches where source_key in (${marks}) and year=? and fetched_at is not null`, ...keys, year);
    missing = keys.filter(k => !fetched.some(r => r.source_key === k));
  }
  const value = { days, missing };
  cache.years.set(key, value);
  return value;
}
