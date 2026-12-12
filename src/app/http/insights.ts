import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { HttpError } from "../../core/util.ts";
import { accessibleSpaces, OWNER } from "../../core/users.ts";
import { q, who } from "../../kernel/http/request.ts";

export function registerInsightRoutes(server: FastifyInstance, app: App) {
  server.get("/api/insights", async (req) => {
    const { insights, insightFilters } = await import("../../loops/insights/insights.ts");
    return insights(app, who(req), q(insightFilters, req.query));
  });
  server.get("/api/pairing/display", async () => {
    const { PAIR_LABELS, PAIR_COMMAND_ALIASES } = await import("../../loops/chat/pair/pair-labels.ts");
    return { labels: PAIR_LABELS, commands: PAIR_COMMAND_ALIASES };
  });
  server.get("/api/insights/pairing", async (req) => {
    const { normalizeFilters, insightFilters } = await import("../../loops/insights/insights.ts");
    const { pairingInsights } = await import("../../loops/insights/pairing.ts");
    const f = normalizeFilters(app, q(insightFilters.pick({ from: true, to: true }), req.query));
    return pairingInsights(app, f.start, f.end);
  });
  server.get("/api/insights/search-funnel", async (req) => {
    const { normalizeFilters, insightFilters } = await import("../../loops/insights/insights.ts");
    const { searchFunnel } = await import("../../loops/insights/search-funnel.ts");
    const f = normalizeFilters(app, q(insightFilters.pick({ from: true, to: true, space: true }), req.query));
    const scope = accessibleSpaces(app, who(req));
    if (f.space && scope && !scope.includes(f.space)) throw new HttpError(403, "没有这个空间的阅读权限");
    return searchFunnel(app, { from: f.start, to: f.end, spaces: f.space ? [f.space] : scope, ...(who(req) === OWNER ? {} : { userId: who(req) }) });
  });
  server.get("/api/insights/search-misses", async (req) => {
    const { normalizeFilters, insightFilters } = await import("../../loops/insights/insights.ts");
    const { searchMisses } = await import("../../loops/insights/search-funnel.ts");
    const o = q(insightFilters.pick({ from: true, to: true }).extend({ limit: z.coerce.number().int().min(1).max(200).default(50) }), req.query);
    const f = normalizeFilters(app, o);
    return searchMisses(app, { from: f.start, to: f.end, limit: o.limit });
  });
  server.get("/api/insights/knowledge-gaps", async (req) => {
    const { normalizeFilters, insightFilters } = await import("../../loops/insights/insights.ts");
    const { knowledgeGaps } = await import("../../context/wiki/miss-leads.ts");
    const f = normalizeFilters(app, q(insightFilters.pick({ from: true, to: true, space: true }), req.query));
    return knowledgeGaps(app, { from: f.start, to: f.end, spaceId: f.space });
  });
  server.get("/api/insights/records", async (req) => {
    const { insightRecords, insightFilters } = await import("../../loops/insights/insights.ts");
    const o = q(insightFilters.extend({ metric: z.string().max(800), offset: z.coerce.number().int().min(0).default(0) }), req.query);
    return insightRecords(app, who(req), o, o.metric, o.offset);
  });
  // One number taken apart for the data page's drawer: by day, by scene / agent / space / model / who / where, and its records.
  server.get("/api/insights/breakdown", async (req) => {
    const { insightBreakdown, insightFilters } = await import("../../loops/insights/insights.ts");
    const o = q(insightFilters.extend({
      metric: z.string().max(800), offset: z.coerce.number().int().min(0).default(0), q: z.string().max(200).optional(),
      pick: z.union([z.string().max(400), z.array(z.string().max(400)).max(7)]).optional(),
    }), req.query);
    return insightBreakdown(app, who(req), o, o.metric, { picks: o.pick === undefined ? [] : [o.pick].flat(), q: o.q, offset: o.offset });
  });
  server.get("/api/insights/export", async (req, reply) => {
    const { exportInsights, insightFilters } = await import("../../loops/insights/insights.ts");
    const o = q(insightFilters.extend({ format: z.enum(["md", "csv"]).default("md") }), req.query);
    return reply.header("content-disposition", `attachment; filename="insights.${o.format}"`).type(o.format === "csv" ? "text/csv; charset=utf-8" : "text/markdown; charset=utf-8").send(exportInsights(app, who(req), o, o.format));
  });
  server.get("/api/quality", async () => {
    const { qualityOverview } = await import("../../context/sources/quality/audit.ts");
    const overview = qualityOverview(app);
    const { catalog } = await import("../../context/sources/catalog.ts");
    return { ...overview, recent: overview.recent.map((a) => ({ ...a, title: a.category === "level" ? (a.target.startsWith("level-source:") ? one<{ title: string }>(app.db, "select title from sources where id = ?", a.target.slice(13))?.title : catalog(app, a.spaceId).nodes.get(a.target.slice(11))?.title) : one<{ title: string }>(app.db, "select title from pages where space_id = ? and slug = ?", a.spaceId, a.target)?.title })) };
  });
  server.post("/api/quality/audit", async () => {
    const { scheduleAudit } = await import("../../context/sources/quality/audit.ts");
    const active = one(app.db, "select 1 from runs where kind = 'quality-audit' and status in ('queued','running') limit 1");
    const queued = scheduleAudit(app);
    return queued ? { runId: queued.id } : { runId: null, reason: !app.config.quality.audit.enabled ? "disabled" : active ? "already under way" : "nothing to audit" };
  });
}
