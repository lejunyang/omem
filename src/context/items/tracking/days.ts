import type { App } from "../../../core/app.ts";
import { zonedParts, zoneLastMinute, zoneMidnight } from "../../../core/util.ts";
import { workdaysSince } from "../../../kernel/runs/work-hours.ts";

/** 外部系统给的日子怎么数：只有日期的就是那一天，不按时区挪；带时刻的按设置的时区。 */
const dateOnly = (at: string) => /^\d{4}-\d{2}-\d{2}$/.test(at);
/** 哪一天，`YYYY-MM-DD`。 */
export const dayOf = (app: App, at: string | Date) => (typeof at === "string" && dateOnly(at) ? at : zonedParts(at, app.config.timezone).date);
/** 受理需求和拆分工作线时，只填日期的事项在当地当天最后一分钟截止。 */
export const dueAtOf = (app: App, day: string | null) => day && zoneLastMinute(day, app.config.timezone).toISOString();
/** 从那天到现在过了几个工作日，当天是 0。 */
export const workdaysFrom = (app: App, since: string, now: Date) => workdaysSince(app, dateOnly(since) ? zoneMidnight(since, app.config.timezone) : since, now);
/** 离那天还有几天，过了是负数。 */
export const daysUntil = (app: App, due: string, now: Date) => Math.round((Date.parse(dayOf(app, due)) - Date.parse(dayOf(app, now))) / 86_400_000);
/** 两天之间隔几个工作日，后一天不晚于前一天时是 0。两头都写成 `YYYY-MM-DD`。 */
export const workdaysBetween = (app: App, from: string, to: string) => workdaysSince(app, zoneMidnight(from, app.config.timezone), zoneMidnight(to, app.config.timezone));
/** 往后数几个工作日是哪天。 */
export async function addWorkdays(app: App, day: string, n: number): Promise<string> {
  const shift = (d: string, by: number) => new Date(Date.parse(d) + by * 86_400_000).toISOString().slice(0, 10);
  let at = day;
  for (let left = n; left > 0;) { const next = shift(at, 1); left -= await workdaysBetween(app, at, next); at = next; }
  return at;
}
