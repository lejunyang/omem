import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { selfThresholdSchema } from "../../config/setting-levels.ts";
import { q, who } from "../../http/request.ts";
import { isOwner } from "../../identity/permissions.ts";
import { decisionPlanHistory } from "../plans/layers.ts";
import { listDecisionPlans, planEdit, planEditor, planQuery, previewDecisionPlan, readDecisionPlan, saveDecisionPlan, savePlan } from "../plans/manage.ts";
import { myThresholds, setMyThresholds } from "../plans/thresholds.ts";

const replay = planEdit.extend({ days: z.number().int().positive().optional(), reason: savePlan.shape.reason.optional() });
const revert = savePlan.pick({ task: true, scope: true, chat: true, space: true, reason: true });

export function registerDecisionPlanRoutes(server: FastifyInstance, app: App) {
  const path = "/api/ai/decision/plans";
  const caller = (userId: string) => ({ app, userId, spaces: null });
  const visible = (memberId: string | null, view: Awaited<ReturnType<typeof readDecisionPlan>>["view"]) =>
    memberId === null ? view : { ...view, layers: view.layers.filter(l => l.scope === "member" || l.scope === "space") };
  const save = async (userId: string, args: z.infer<typeof savePlan>) => {
    const view = await saveDecisionPlan(caller(userId), args, "user");
    return visible(await isOwner(app, userId) ? null : userId, view);
  };
  server.get(path, async req => {
    const userId = who(req);
    if (!await planEditor(app, userId)) throw new HttpError(403, "只有本人和成员可以查看判断方案");
    const args = q(planQuery, req.query);
    const { view, chatId } = await readDecisionPlan(caller(userId), args);
    const memberId = await isOwner(app, userId) ? null : userId;
    return { ...visible(memberId, view), history: await decisionPlanHistory(app, view.plan.task, memberId, chatId, args.space) };
  });
  server.get(path + "/tasks", async req => {
    const userId = who(req);
    if (!await planEditor(app, userId)) throw new HttpError(403, "只有本人和成员可以查看判断方案");
    return listDecisionPlans({ app, userId });
  });
  server.put(path, async req => save(who(req), q(savePlan, req.body)));
  server.post(path + "/replay", async req => {
    const { days, reason, ...args } = q(replay, req.body);
    return previewDecisionPlan(caller(who(req)), args, days);
  });
  server.post(path + "/revert", async req => save(who(req), { ...q(revert, req.body), revert: true }));
  // 成员自己的门槛，每个按人的场景一个数。本人的是全局那份（设置里的 ai.decision.thresholds）。
  const mine = "/api/ai/decision/thresholds/mine";
  server.get(mine, async req => ({ scenes: await myThresholds(app, who(req)) }));
  server.put(mine, async req => {
    await setMyThresholds(app, who(req), q(selfThresholdSchema, req.body));
    return { scenes: await myThresholds(app, who(req)) };
  });
}
