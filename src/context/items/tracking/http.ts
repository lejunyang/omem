import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { q } from "../../../kernel/http/request.ts";
import { syncTeamTarget } from "../providers.ts";
import { trackingOverview } from "./overview.ts";
import { itemAccess, requireItem } from "../access.ts";
import { gradeItem, itemTier, setTierByPerson } from "./classify.ts";
import { levelsView } from "./tiers.ts";
import { assignOwners, unmatchedPeople } from "./people.ts";
import { trackingPatch } from "./schema.ts";
import { saveTracking, trackingOf } from "./settings.ts";
import { availableProviders, requireSource, saveSource, sourceInput, teamSources } from "./sources.ts";

/** 团队跟踪的接口（docs/v2/loops/team-tracking.md 第 13 节），权限在 module.ts。 */
export function registerTrackingRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const space = (req: FastifyRequest) => (req.params as { space: string }).space;
  const settings = (id: string, viewer: string) => ({
    ...trackingOf(app, id), sources: teamSources(app, id), providers: availableProviders(app, id, viewer),
    unmatched: unmatchedPeople(app, id), stages: trackingOverview(app, id, null).stages, levels: levelsView(app, id),
  });
  server.get("/api/tracking/:space", async req => settings(space(req), who(req)));
  server.put("/api/tracking/:space", async req => {
    const id = space(req), patch = q(trackingPatch, req.body);
    saveTracking(app, id, who(req), patch);
    if (patch.people) assignOwners(app, id);
    return settings(id, who(req));
  });
  server.put("/api/tracking/:space/sources", async req => saveSource(app, space(req), who(req), q(sourceInput, req.body)));
  server.post("/api/tracking/:space/sources/:id/pull", async req => {
    const { id } = req.params as { id: string };
    requireSource(app, space(req), id);
    await syncTeamTarget(app, id);
    return { ok: true };
  });
  server.get("/api/tracking/:space/overview", async req => trackingOverview(app, space(req), who(req)));

  // 一件事项的级别。`can.edit` 和改它的接口用同一个权限。
  const tierPage = (id: string, viewer: string) => {
    const item = requireItem(app, id, viewer, "read");
    const tier = itemTier(app, item);
    return { tier, can: { edit: itemAccess(app, viewer, item, "write") } };
  };
  const editable = (req: FastifyRequest) => requireItem(app, (req.params as { id: string }).id, who(req), "write").id;
  server.get("/api/tracking/items/:id/tier", async req => tierPage((req.params as { id: string }).id, who(req)));
  server.put("/api/tracking/items/:id/tier", async req => {
    const id = editable(req);
    setTierByPerson(app, id, q(z.object({ tier: z.string().min(1) }), req.body).tier, who(req), "user");
    return tierPage(id, who(req));
  });
  server.post("/api/tracking/items/:id/tier/grade", async req => {
    const id = editable(req);
    return { outcome: await gradeItem(app, id, true), ...tierPage(id, who(req)) };
  });
}
