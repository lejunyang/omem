import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { q, who } from "../../http/request.ts";
import { planEdit, planQuery, previewDecisionPlan, readDecisionPlan, saveDecisionPlan, savePlan } from "../plans/manage.ts";

const replay = planEdit.extend({ days: z.number().int().positive().optional(), reason: savePlan.shape.reason.optional() });
const revert = savePlan.pick({ task: true, scope: true, chat: true, reason: true });

export function registerDecisionPlanRoutes(server: FastifyInstance, app: App) {
  const path = "/api/ai/decision/plans";
  const caller = (userId: string) => ({ app, userId, spaces: null });
  server.get(path, async req => readDecisionPlan(caller(who(req)), q(planQuery, req.query)));
  server.put(path, async req => saveDecisionPlan(caller(who(req)), q(savePlan, req.body), "user"));
  server.post(path + "/replay", async req => {
    const { days, reason, ...args } = q(replay, req.body);
    return previewDecisionPlan(caller(who(req)), args, days);
  });
  server.post(path + "/revert", async req =>
    saveDecisionPlan(caller(who(req)), { ...q(revert, req.body), revert: true }, "user"));
}
