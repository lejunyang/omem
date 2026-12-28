import { seqFlatMap, seqMap } from "../../core/seq.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { createRun, listRuns, shownRun } from "../../kernel/agent/run/runs.ts";
import type { App } from "../../core/app.ts";
import { all, one, withinTx } from "../../core/db.ts";
import { personalTask } from "../../kernel/runs/member-maintenance.ts";
import { mayRunRoutine, routineRunInput } from "../../context/items/members/member-routine.ts";
import { listNotifications } from "../../kernel/asks/notify.ts";
import { deleteIgnoreRule, listIgnoreRules, listRemindExamples } from "../../kernel/asks/notify-lessons.ts";
import { defaultSchedule, listSchedules, nextRuns, scheduleLabels, triggerSchedule, upsertSchedule, type Schedule } from "../../kernel/runs/scheduler.ts";
import { asksBackfillConfig, pendingAsks } from "../../context/search/asks/asks-backfill.ts";
import { HttpError } from "../../core/util.ts";
import { can, isOwner, runAudience, spacePredicate } from "../../kernel/identity/permissions.ts";
import { privateFilter } from "../../kernel/identity/visibility/private.ts";
import { accessibleSpaces } from "../../core/users.ts";
import { extensions } from "../../kernel/modules/extension-points.ts";
import type {} from "../../kernel/agent/jobs/periodic.ts";
import { listItems } from "../../context/items/store.ts";
import { ruleById } from "../../loops/rules/store.ts";
import { ruleAccess } from "../../loops/rules/members/access.ts";
import { q, who } from "../../kernel/http/request.ts";

/** Scheduled rules do not always store a space ID on the schedule. Use the rule's actual read
 * boundary and don't offer a second way to edit the rule's trigger or its action parameters. */
async function scheduleAccess(app: App, userId: string) {
  const owner = await isOwner(app, userId);
  const spaces = await accessibleSpaces(app, userId);
  const scope = spaces && new Set(spaces);
  const maintainRules = owner || await can(app, userId, "rules.edit");
  const edit = await can(app, userId, "settings.assistant.edit");
  // Running a job by id still needs the list it belongs to.
  const run = await can(app, userId, "schedules.run") && await can(app, userId, "settings.assistant.view");
  async function row(s: Schedule) {
    if (scope && s.spaceId && !scope.has(s.spaceId)) return null;
    const rule = s.kind === "rule" && typeof s.config.ruleId === "string" ? await ruleById(app, s.config.ruleId) : null;
    // Someone's own rule: when it goes off is on their rules page alone.
    if (rule?.userId) return null;
    if (s.kind === "rule" && !(owner && !scope)) {
      if (!rule || !(await ruleAccess(app, userId, rule, scope)).view || (rule.temporary && !owner)) return null;
      if (!owner) return { canEdit: false, canRun: run && maintainRules && rule.enabled, canConfigure: false };
    }
    const personal = run && !owner && s.id === s.kind ? await personalTask(app, userId, s.kind) : null;
    return { canEdit: edit, canRun: run, canConfigure: owner, ...(personal && { personal: personal.label }) };
  }
  return { spaces, row };
}

export function registerHomeRoutes(server: FastifyInstance, app: App) {
  server.get("/api/notify-ignore-rules", async (req) => ({ rules: await listIgnoreRules(app, who(req)), reminds: await listRemindExamples(app, who(req)) }));
  server.post("/api/notify-ignore-rules/delete", async (req) => {
    const id = (req.body as { id?: string } | null)?.id;
    if (id) await deleteIgnoreRule(app, who(req), id);
    return { ok: true };
  });
  server.get("/api/home", async req => {
    const userId = who(req);
    const spaces = await accessibleSpaces(app, userId);
    const items = await listItems(app, { viewer: userId, status: "active", spaceIds: spaces ?? undefined });
    const within = spacePredicate(spaces), own = await privateFilter(app, userId, "sources");
    return {
      decisions: items.filter((i) => i.kind === "decision"),
      dueSoon: items.filter((i) => (i.dueAt || i.remindAt) && new Date(i.dueAt ?? i.remindAt!).getTime() < Date.now() + 3 * 86400_000),
      waiting: items.filter((i) => i.kind === "waiting" || i.status === "waiting"),
      runs: await seqMap(await listRuns(app, { limit: 8, visibleTo: await runAudience(app, userId) }), shownRun),
      study: await extensions("studySummary")[0]?.(app, userId) ?? { total: 0, due: 0, reviewedToday: 0 },
      notifications: await listNotifications(app, who(req), 8),
      recentSources: await all(app.db, `select id, space_id spaceId, kind, uri, title, updated_at updatedAt from sources where deleted_at is null and kind not in ('code', 'conversation') and ${within.sql} and ${own.sql} order by updated_at desc limit 8`, ...within.params, ...own.params),
    };
  });
  server.get("/api/schedules", async req => {
    const access = await scheduleAccess(app, who(req));
    const stored = await listSchedules(app);
    if (!stored.some(s => s.id === "asks-backfill")) stored.push({ ...defaultSchedule("asks-backfill")!, config: asksBackfillConfig.parse({}) });
    const schedules = await seqFlatMap(stored, async s => {
      const grants = await access.row(s);
      return grants ? [{ ...s, ...grants, config: grants.canConfigure ? s.config : undefined }] : [];
    });
    const next = await nextRuns(app);
    return { schedules,
      next: Object.fromEntries(schedules.map(s => [s.id, next[s.id] ?? null])), labels: scheduleLabels, pending: await pendingAsks(app, access.spaces) };
  });
  server.put("/api/schedules/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const existing = (await listSchedules(app)).find((s) => s.id === id) ?? (id === "asks-backfill" ? { ...defaultSchedule(id)!, config: asksBackfillConfig.parse({}) } : undefined);
    if (!existing) throw new HttpError(404, "定时任务不存在");
    const b = q(z.object({ cron: z.string().optional(), enabled: z.boolean().optional(), config: z.record(z.string(), z.unknown()).optional() }), req.body);
    const grants = await (await scheduleAccess(app, who(req))).row(existing);
    if (!grants) throw new HttpError(404, "定时任务不存在");
    if (!grants.canEdit) throw new HttpError(403, existing.kind === "rule" ? "在规则页修改这条规则的时间和启停" : "没有修改定时任务的权限");
    if (!grants.canConfigure && b.config) throw new HttpError(403, "只有本人能修改定时任务的运行参数");
    const saved = await upsertSchedule(app, { ...existing, ...b });
    return { ...saved, ...grants, config: grants.canConfigure ? saved.config : undefined };
  });
  server.post("/api/schedules/:id/run", async (req) => {
    const id = (req.params as { id: string }).id;
    const job = (await listSchedules(app)).find(s => s.id === id);
    if (!job) return { ok: false };
    const grants = await (await scheduleAccess(app, who(req))).row(job);
    if (!grants) throw new HttpError(404, "定时任务不存在");
    if (!grants.canRun) throw new HttpError(403, "没有执行这个定时任务的权限");
    if (q(z.object({ mine: z.boolean().optional() }), req.body ?? {}).mine) {
      const userId = who(req);
      const task = job.id === job.kind && await personalTask(app, userId, job.kind);
      if (!task) throw new HttpError(403, "此任务没有可用的个人操作");
      const lane = `personal:${task.kind}:${userId}`;
      return withinTx(app.db, async () => {
        if (await one(app.db, "select 1 from runs where lane=? and status in ('queued','running')", lane))
          throw new HttpError(409, "这项个人任务已经在进行");
        if (!await mayRunRoutine(app, userId)) throw new HttpError(403, "例行推进不可用，请检查账号来源和今日额度");
        const job = await createRun(app, { kind: task.kind, spaceId: task.spaceId, userId, title: task.label, lane,
          input: { personalTask: userId, spaces: [task.spaceId], ...routineRunInput(app, userId) } });
        return { ok: true, runId: job.id };
      });
    }
    return { ok: await triggerSchedule(app, id) };
  });
}
