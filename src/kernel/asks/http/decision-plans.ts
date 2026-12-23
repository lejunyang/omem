import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { q, who } from "../../http/request.ts";
import { isOwner } from "../../identity/permissions.ts";
import { decisionPlanHistory } from "../plans/layers.ts";
import { listDecisionPlans, planEdit, planEditor, planQuery, previewDecisionPlan, readDecisionPlan, saveDecisionPlan, savePlan } from "../plans/manage.ts";

const replay = planEdit.extend({ days: z.number().int().positive().optional(), reason: savePlan.shape.reason.optional() });
const revert = savePlan.pick({ task: true, scope: true, chat: true, space: true, reason: true });

export function registerDecisionPlanRoutes(server: FastifyInstance, app: App) {
  const path = "/api/ai/decision/plans";
  const caller = (userId: string) => ({ app, userId, spaces: null });
  const visible = (memberId: string | null, view: ReturnType<typeof readDecisionPlan>["view"]) =>
    memberId === null ? view : { ...view, layers: view.layers.filter(l => l.scope === "member" || l.scope === "space") };
  const save = async (userId: string, args: z.infer<typeof savePlan>) => {
    const view = await saveDecisionPlan(caller(userId), args, "user");
    return visible(isOwner(app, userId) ? null : userId, view);
  };
  server.get(path, async req => {
    const userId = who(req);
    if (!planEditor(app, userId)) throw new HttpError(403, "只有本人和成员可以查看判断方案");
    const args = q(planQuery, req.query);
    const { view, chatId } = readDecisionPlan(caller(userId), args);
    const memberId = isOwner(app, userId) ? null : userId;
    return { ...visible(memberId, view), history: decisionPlanHistory(app, view.plan.task, memberId, chatId, args.space) };
  });
  server.get(path + "/tasks", async req => {
    const userId = who(req);
    if (!planEditor(app, userId)) throw new HttpError(403, "只有本人和成员可以查看判断方案");
    return listDecisionPlans({ app, userId });
  });
  server.put(path, async req => save(who(req), q(savePlan, req.body)));
  server.post(path + "/replay", async req => {
    const { days, reason, ...args } = q(replay, req.body);
    return previewDecisionPlan(caller(who(req)), args, days);
  });
  server.post(path + "/revert", async req => save(who(req), { ...q(revert, req.body), revert: true }));
}
