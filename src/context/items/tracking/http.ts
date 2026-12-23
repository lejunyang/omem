import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { q } from "../../../kernel/http/request.ts";
import { syncTeamTarget } from "../providers.ts";
import { getItem } from "../store.ts";
import { trackingChanges } from "./changes.ts";
import { effectsView } from "./effects/view.ts";
import { ownerConsent } from "./groups/asks.ts";
import { noteRequirements, requirementsIn } from "./groups/find.ts";
import { createGroup, itemGroups, recentJoins } from "./groups/view.ts";
import { trackingOverview } from "./overview.ts";
import { itemAccess, requireItem } from "../access.ts";
import { gradeItem, itemTier, setTierByPerson } from "./classify.ts";
import { levelsView } from "./tiers.ts";
import { assignedPeople, assignOwners, matchChoices, unmatchedPeople } from "./people.ts";
import { registerPlanRoutes } from "./plan/http.ts";
import { foldedFrom, upgradeProblem } from "./plan/upgrade.ts";
import { registerPushRoutes } from "./push/http.ts";
import { pushSettings } from "./push/view.ts";
import { reportChats, requireReportChat } from "./report-chats.ts";
import { trackingPatch } from "./schema.ts";
import { saveTracking, trackingOf } from "./settings.ts";
import { disputeInput, disputeSignal } from "./signals/dispute.ts";
import { spaceFacts } from "./signals/facts.ts";
import { tryStandard } from "./signals/judge.ts";
import { standardOptions } from "./signals/options.ts";
import { refreshSignals } from "./signals/round.ts";
import { standardInput } from "./signals/schema.ts";
import { signalViewer } from "./signals/store.ts";
import { availableProviders, requireSource, saveSource, sourceInput, teamSources, trackedSpaces } from "./sources.ts";

/** 团队跟踪的接口（docs/v2/loops/team-tracking.md 第 13 节），权限在 module.ts。 */
export function registerTrackingRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const space = (req: FastifyRequest) => (req.params as { space: string }).space;
  const settings = async (id: string, viewer: string) => {
    const whole = trackingOverview(app, id, null);
    return {
      ...trackingOf(app, id), sources: teamSources(app, id), providers: availableProviders(app, id, viewer),
      unmatched: unmatchedPeople(app, id), assigned: assignedPeople(app, id), members: matchChoices(app, id),
      stages: whole.stages, changes: trackingChanges(app, id), levels: levelsView(app, id),
      joins: recentJoins(app, id, viewer), signals: await standardOptions(app, id, whole), pushing: pushSettings(app, id, viewer),
    };
  };
  server.get("/api/tracking/-/spaces", async req => trackedSpaces(app, who(req)));
  const item = (req: FastifyRequest) => getItem(app, (req.params as { id: string }).id);
  server.get("/api/tracking/-/items/:id/groups", async req => itemGroups(app, item(req), who(req)));
  server.post("/api/tracking/-/items/:id/groups", async req => {
    await createGroup(app, item(req), who(req));
    return itemGroups(app, item(req), who(req));
  });
  server.get("/api/tracking/:space", async req => settings(space(req), who(req)));
  server.put("/api/tracking/:space", async req => {
    const id = space(req), patch = q(trackingPatch, req.body), chatId = patch.report?.chatId;
    if (chatId && chatId !== trackingOf(app, id).report.chatId) await requireReportChat(app, id, who(req), chatId);
    const before = trackingOf(app, id).join;
    saveTracking(app, id, who(req), patch);
    if (patch.join) ownerConsent(app, id, who(req), before, patch.join);
    if (patch.people) assignOwners(app, id);
    // 刚打开就去看一遍，不等到第二天。
    if (patch.join?.enabled) noteRequirements(app, requirementsIn(app, id).map(i => i.id));
    // 固定条件和关掉的马上算；一句话的等下一轮去问。
    if (patch.standards) await refreshSignals(app, id, { ask: false });
    return settings(id, who(req));
  });
  registerPushRoutes(server, app, who);
  // 推送、提醒、定级、流程各有没有用；能选四周、十二周、半年。
  server.get("/api/tracking/:space/effects", async req => effectsView(app, space(req), who(req), Number(q(z.object({ days: z.enum(["28", "84", "182"]) }), req.query).days)));
  registerPlanRoutes(server, app, who);
  server.get("/api/tracking/:space/chats", async req => reportChats(app, space(req), who(req)));
  server.put("/api/tracking/:space/sources", async req => saveSource(app, space(req), who(req), q(sourceInput, req.body)));
  server.post("/api/tracking/:space/sources/:id/pull", async req => {
    const { id } = req.params as { id: string };
    requireSource(app, space(req), id);
    await syncTeamTarget(app, id);
    return { ok: true };
  });
  server.get("/api/tracking/:space/overview", async req => ({ ...trackingOverview(app, space(req), who(req)), hasSources: trackedSpaces(app, who(req)).some(s => s.id === space(req)) }));
  // 一件事项现在的提醒，事项页用；要“看别人的事项”，在 module.ts。
  server.get("/api/tracking/-/items/:id/signals", async req => signalViewer(app, item(req).spaceId, who(req))(item(req).id, true));
  server.post("/api/tracking/:space/signals/dispute", async req => {
    await disputeSignal(app, space(req), who(req), q(disputeInput, req.body));
    return { ok: true };
  });
  server.post("/api/tracking/:space/standards/try", async req => {
    const id = space(req), found = await tryStandard(app, spaceFacts(app, id, new Date()), q(standardInput, req.body));
    const titles = new Map(trackingOverview(app, id, who(req)).rows.map(r => [r.item.id, r.item.title]));
    return { ...found, hits: found.hits.flatMap(i => (titles.has(i) ? [{ id: i, title: titles.get(i)! }] : [])), hidden: found.hits.filter(i => !titles.has(i)).length };
  });

  // 一件事项的级别。`can.edit` 和改它的接口用同一个权限。
  const tierPage = (id: string, viewer: string) => {
    const item = requireItem(app, id, viewer, "read");
    const tier = itemTier(app, item), edit = itemAccess(app, viewer, item, "write"), from = edit ? foldedFrom(app, item) : null;
    return { tier, can: { edit, upgrade: edit && !upgradeProblem(app, item) }, folded: from && { id: from.id, title: from.title } };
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
