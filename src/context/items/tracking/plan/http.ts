import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { HttpError } from "../../../../core/util.ts";
import { q } from "../../../../kernel/http/request.ts";
import { startBreakdown } from "../breakdown/start.ts";
import { getItem, type Item } from "../../store.ts";
import { rootOf } from "../../tree.ts";
import { addLink, removeLink } from "./links.ts";
import { removeMilestone, requireMilestone, saveMilestone } from "./milestones.ts";
import { milestoneInput } from "./schema.ts";
import { findLink } from "./store.ts";
import { fold, unfold, upgrade } from "./upgrade.ts";
import { linePlan, mayPlan, requireNamed, requirePlan, requirePlanner } from "./view.ts";

/** 大需求的接口（docs/v2/loops/team-tracking.md 第 13 节），登记在 ../module.ts；谁能改什么在这里和 view.ts 里。 */
export function registerPlanRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const params = (req: FastifyRequest) => req.params as { id: string; milestone: string; item: string; other: string };
  const planner = (req: FastifyRequest) => requirePlanner(app, params(req).id, who(req)), page = (line: Item, req: FastifyRequest) => linePlan(app, line, who(req));
  /** 成员只能写自己那件在等谁，去掉也只能去掉自己写的。 */
  const waiter = async (req: FastifyRequest, itemId: string, addedBy: string | null) => {
    const line = await requirePlan(app, params(req).id, who(req)), item = await getItem(app, itemId);
    if (await rootOf(app, item.id) !== line.id) throw new HttpError(404, "这件事不在这条线上");
    if (!await mayPlan(app, line, who(req)) && !(item.userId === who(req) && addedBy === who(req))) throw new HttpError(403, "只能写自己那件在等谁；别的由线的主人和代理负责人改");
    return line;
  };

  server.get("/api/tracking/-/lines/:id/plan", async req => page(await requirePlan(app, params(req).id, who(req)), req));
  server.post("/api/tracking/-/lines/:id/milestones", async req => {
    const line = await planner(req);
    await saveMilestone(app, line, who(req), q(milestoneInput, req.body));
    return page(line, req);
  });
  server.put("/api/tracking/-/lines/:id/milestones/:milestone", async req => {
    const line = await planner(req), { id } = await requireMilestone(app, line, params(req).milestone);
    await saveMilestone(app, line, who(req), q(milestoneInput, req.body), id);
    return page(line, req);
  });
  server.delete("/api/tracking/-/lines/:id/milestones/:milestone", async req => {
    const line = await planner(req);
    await removeMilestone(app, line, who(req), params(req).milestone);
    return page(line, req);
  });
  server.post("/api/tracking/-/lines/:id/waits", async req => {
    const { item, waitsFor } = q(z.strictObject({ item: z.string().min(1).max(200), waitsFor: z.string().min(1).max(200) }), req.body), line = await waiter(req, item, who(req));
    await requireNamed(app, line, who(req), waitsFor);
    await addLink(app, item, waitsFor, { origin: "manual", by: who(req) });
    return page(line, req);
  });
  server.delete("/api/tracking/-/lines/:id/waits/:item/:other", async req => {
    const { item, other } = params(req), line = await waiter(req, item, (await findLink(app, item, other))?.addedBy ?? null);
    await removeLink(app, item, other, who(req));
    return page(line, req);
  });
  server.post("/api/tracking/-/lines/:id/breakdown", async req => {
    const line = await planner(req);
    return { runId: await startBreakdown(app, line, q(z.strictObject({ note: z.string().trim().max(1000).default("") }), req.body ?? {}).note) };
  });
  server.post("/api/tracking/-/lines/:id/fold", async req => ({ id: (await fold(app, await planner(req), who(req))).id }));
  server.post("/api/tracking/-/items/:id/upgrade", async req => ({ id: (await upgrade(app, params(req).id, who(req))).id }));
  server.post("/api/tracking/-/items/:id/unfold", async req => ({ id: (await unfold(app, params(req).id, who(req))).id }));
}
