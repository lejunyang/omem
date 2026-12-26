import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { saveConfig, workHoursSchema } from "../../core/config.ts";
import { holidayStatus, invalidateHolidays, refreshHolidays, type HolidayRequest } from "./holidays.ts";
import { breakdown, calendarDays } from "./work-hours.ts";
import { HttpError } from "../../core/util.ts";

function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input);
  if (!r.success) throw new HttpError(400, r.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("；"));
  return r.data;
}
const calendar = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const instant = z.string().datetime({ offset: true }).refine(s => Number.isFinite(Date.parse(s)), "时刻须带时区");
// Authorization is registered centrally in auth/routes.ts, including read-only preview POST.
export function registerWorkHoursRoutes(server: FastifyInstance, app: App, request?: HolidayRequest) {
  const view = async () => ({ ...app.config.workHours, timeZone: app.config.timezone, refresh: await holidayStatus(app) });
  server.get("/api/work-hours", async () => view());
  server.put("/api/work-hours", async req => {
    const workHours = parse(workHoursSchema, req.body);
    const next = { ...app.config, workHours };
    await saveConfig(next, app.home);
    Object.assign(app.config, next);
    invalidateHolidays(app);
    return view();
  });
  server.post("/api/work-hours/refresh", async req => {
    const b = parse(z.object({ calendar }).strict(), req.body);
    return { refresh: await refreshHolidays(app, b.calendar, request) };
  });
  server.post("/api/work-hours/preview", async req => {
    const b = parse(z.object({ calendar, from: instant, to: instant }).strict(), req.body);
    const days = await breakdown(app, b.calendar, b.from, b.to);
    return { workedMs: days.reduce((n, d) => n + d.workedMs, 0), breakdown: days };
  });
  server.get("/api/work-hours/days", async req => {
    const q = parse(z.object({ calendar, year: z.coerce.number().int().min(1).max(9998) }).strict(), req.query);
    return { days: await calendarDays(app, q.calendar, q.year) };
  });
}
