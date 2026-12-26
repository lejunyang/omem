import { dbTurn, dbRead } from "../../core/db.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { accessibleSpaces, OWNER } from "../../core/users.ts";
import { checkInsights } from "../../kernel/agent/answer/check/outputs.ts";
import { runAudience } from "../../kernel/identity/permissions.ts";
import { visibleRuns } from "../../kernel/identity/run-scope.ts";
import { q, who } from "../../kernel/http/request.ts";
import { sectionList, sectionParams } from "./filters.ts";

export function registerInsightRoutes(server: FastifyInstance, app: App) {
  // `sections=a,b`: only those are counted; a section's own filters come as `<section>.<key>` (filters.ts).
  server.get("/api/insights", async (req) => dbRead(async () => {
    const { insights, insightFilters, readAhead } = await import("./insights.ts");
    const query = req.query as Record<string, unknown>;
    const filters = q(insightFilters, req.query), sections = sectionList(query.sections);
    await readAhead(app, who(req), filters, sections);
    return insights(app, who(req), filters, { sections, params: sectionParams(query) });
  }));
  server.get("/api/insights/usage", async (req, reply) => {
    const { usageQuery, usageStats } = await import("./usage.ts");
    reply.header("cache-control", "private, no-store");
    return usageStats(app, who(req), q(usageQuery, req.query));
  });
  // The page's first read: the sections in order, their groups and own filters, the key numbers, the filters' choices.
  server.get("/api/insights/overview", async (req) => dbRead(async () => {
    const { insightsOverview, insightFilters } = await import("./insights.ts");
    return insightsOverview(app, who(req), q(insightFilters, req.query));
  }));
  server.get("/api/insights/pairing", async (req) => {
    const { normalizeFilters, insightFilters } = await import("./insights.ts");
    const { pairingInsights } = await import("./pairing.ts");
    const f = normalizeFilters(app, q(insightFilters.pick({ from: true, to: true }), req.query));
    return pairingInsights(app, f.start, f.end);
  });
  // What was looked over before it was written, by output and template (kernel/agent/answer/check/).
  server.get("/api/insights/output-checks", async (req) => {
    const { days } = q(z.object({ days: z.coerce.number().int().min(1).max(90).default(30) }), req.query);
    return { days, rows: await checkInsights(app, days) };
  });
  server.get("/api/insights/search-funnel", async (req) => {
    const { normalizeFilters, insightFilters } = await import("./insights.ts");
    const { searchFunnel } = await import("./search-funnel.ts");
    const f = normalizeFilters(app, q(insightFilters.pick({ from: true, to: true, space: true }), req.query));
    const scope = await accessibleSpaces(app, who(req));
    if (f.space && scope && !scope.includes(f.space)) throw new HttpError(403, "没有这个空间的阅读权限");
    return searchFunnel(app, { from: f.start, to: f.end, spaces: f.space ? [f.space] : scope, ...(who(req) === OWNER ? { audience: await runAudience(app, who(req)) } : { userId: who(req) }) });
  });
  server.get("/api/insights/search-misses", async (req) => {
    const { normalizeFilters, insightFilters } = await import("./insights.ts");
    const { searchMisses } = await import("./search-funnel.ts");
    const o = q(insightFilters.pick({ from: true, to: true }).extend({ limit: z.coerce.number().int().min(1).max(200).default(50) }), req.query);
    const f = normalizeFilters(app, o);
    return searchMisses(app, { from: f.start, to: f.end, limit: o.limit, audience: await runAudience(app, who(req)) });
  });
  server.get("/api/insights/knowledge-gaps", async (req) => {
    const { normalizeFilters, insightFilters } = await import("./insights.ts");
    const { knowledgeGaps } = await import("../../context/wiki/miss-leads.ts");
    const f = normalizeFilters(app, q(insightFilters.pick({ from: true, to: true, space: true }), req.query));
    const scope = await accessibleSpaces(app, who(req));
    if (f.space && scope && !scope.includes(f.space)) throw new HttpError(403, "没有这个空间的阅读权限");
    const result = await knowledgeGaps(app, { from: f.start, to: f.end, spaceId: f.space });
    const audience = await runAudience(app, who(req));
    if (!audience) return result;
    const { runsById } = await import("./counting.ts");
    const runs = await runsById({ app, runFilter: visibleRuns(audience) }, [...new Set(result.gaps.map(g => g.runId))]);
    return { ...result, gaps: result.gaps.filter(g => (!scope || scope.includes(g.spaceId)) && runs.has(g.runId)) };
  });
  server.get("/api/insights/records", async (req) => dbRead(async () => {
    const { insightRecords, insightFilters, readAhead } = await import("./insights.ts");
    const o = q(insightFilters.extend({ metric: z.string().max(800), offset: z.coerce.number().int().min(0).default(0) }), req.query);
    await readAhead(app, who(req), o, [o.metric.split(":")[0]]);
    return insightRecords(app, who(req), o, o.metric, o.offset, sectionParams(req.query));
  }));
  // One number taken apart for the data page's drawer: by day, by scene / agent / space / model / who / where, and its records.
  server.get("/api/insights/breakdown", async (req) => dbRead(async () => {
    const { insightBreakdown, insightFilters, readAhead } = await import("./insights.ts");
    const o = q(insightFilters.extend({
      metric: z.string().max(800), offset: z.coerce.number().int().min(0).default(0), q: z.string().max(200).optional(),
      pick: z.union([z.string().max(400), z.array(z.string().max(400)).max(7)]).optional(),
    }), req.query);
    await readAhead(app, who(req), o, [o.metric.split(":")[0]]);
    return insightBreakdown(app, who(req), o, o.metric, { picks: o.pick === undefined ? [] : [o.pick].flat(), q: o.q, offset: o.offset, params: sectionParams(req.query) });
  }));
  server.get("/api/insights/export", async (req, reply) => dbTurn(async () => {
    const { exportInsights, insightFilters, readAhead } = await import("./insights.ts");
    const o = q(insightFilters.extend({ format: z.enum(["md", "csv"]).default("md") }), req.query);
    await readAhead(app, who(req), o);
    return reply.header("content-disposition", `attachment; filename="insights.${o.format}"`).type(o.format === "csv" ? "text/csv; charset=utf-8" : "text/markdown; charset=utf-8").send(await exportInsights(app, who(req), o, o.format));
  }));
}
