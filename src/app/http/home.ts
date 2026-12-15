import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { listRuns, shownRun } from "../../kernel/agent/run/runs.ts";
import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { listNotifications } from "../../kernel/asks/notify.ts";
import { deleteIgnoreRule, listIgnoreRules } from "../../kernel/asks/notify-lessons.ts";
import { defaultSchedule, listSchedules, nextRuns, scheduleLabels, triggerSchedule, upsertSchedule } from "../../kernel/runs/scheduler.ts";
import { asksBackfillConfig, pendingAsks } from "../../context/search/asks/asks-backfill.ts";
import { HttpError } from "../../core/util.ts";
import { can, runAudience, spacePredicate } from "../../kernel/identity/permissions.ts";
import { accessibleSpaces, OWNER } from "../../core/users.ts";
import { extensions } from "../../kernel/modules/extension-points.ts";
import type {} from "../../kernel/agent/jobs/periodic.ts";
import { listItems } from "../../context/items/store.ts";
import { q, who } from "../../kernel/http/request.ts";

export function registerHomeRoutes(server: FastifyInstance, app: App) {
  server.get("/api/notify-ignore-rules", async () => ({ rules: listIgnoreRules(app) }));
  server.post("/api/notify-ignore-rules/delete", async (req) => {
    const id = (req.body as { id?: string } | null)?.id;
    if (id) deleteIgnoreRule(app, id);
    return { ok: true };
  });
  server.get("/api/home", async req => {
    const userId = who(req);
    const spaces = accessibleSpaces(app, userId);
    const items = listItems(app, { status: "active", spaceIds: spaces ?? undefined });
    const within = spacePredicate(spaces);
    return {
      decisions: items.filter((i) => i.kind === "decision"),
      dueSoon: items.filter((i) => (i.dueAt || i.remindAt) && new Date(i.dueAt ?? i.remindAt!).getTime() < Date.now() + 3 * 86400_000),
      waiting: items.filter((i) => i.kind === "waiting" || i.status === "waiting"),
      runs: listRuns(app, { limit: 8, visibleTo: runAudience(app, userId) }).map(shownRun),
      study: extensions("studySummary")[0]?.(app, userId) ?? { total: 0, due: 0, reviewedToday: 0 },
      notifications: listNotifications(app, who(req), 8),
      recentSources: all(app.db, `select id, space_id spaceId, kind, uri, title, updated_at updatedAt from sources where deleted_at is null and kind not in ('code', 'conversation') and ${within.sql} order by updated_at desc limit 8`, ...within.params),
    };
  });
  server.get("/api/schedules", async req => {
    const visible = accessibleSpaces(app, who(req));
    const stored = listSchedules(app);
    if (!stored.some(s => s.id === "asks-backfill")) stored.push({ ...defaultSchedule("asks-backfill")!, config: asksBackfillConfig.parse({}) });
    const schedules = stored.filter(s => !s.spaceId || !visible || visible.includes(s.spaceId));
    const next = nextRuns(app);
    return { schedules: schedules.map(s => who(req) === OWNER ? s : { ...s, config: undefined }),
      next: Object.fromEntries(schedules.map(s => [s.id, next[s.id] ?? null])), labels: scheduleLabels, pending: pendingAsks(app, visible) };
  });
  server.put("/api/schedules/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const existing = listSchedules(app).find((s) => s.id === id) ?? (id === "asks-backfill" ? { ...defaultSchedule(id)!, config: asksBackfillConfig.parse({}) } : undefined);
    if (!existing) throw new HttpError(404, "定时任务不存在");
    const b = q(z.object({ cron: z.string().optional(), enabled: z.boolean().optional(), config: z.record(z.string(), z.unknown()).optional() }), req.body);
    if (existing.spaceId && !can(app, who(req), "space.read", existing.spaceId)) throw new HttpError(404, "定时任务不存在");
    if (who(req) !== OWNER && b.config) throw new HttpError(403, "只有本人能修改定时任务的运行参数");
    const saved = upsertSchedule(app, { ...existing, ...b });
    return who(req) === OWNER ? saved : { ...saved, config: undefined };
  });
  server.post("/api/schedules/:id/run", async (req) => {
    const id = (req.params as { id: string }).id;
    const job = listSchedules(app).find(s => s.id === id);
    if (job?.spaceId && !can(app, who(req), "space.read", job.spaceId)) throw new HttpError(404, "定时任务不存在");
    return { ok: triggerSchedule(app, id) };
  });
}
