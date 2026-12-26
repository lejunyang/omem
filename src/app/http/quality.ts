import { seqMap } from "../../core/seq.ts";
import type { FastifyInstance } from "fastify";
import type { App } from "../../core/app.ts";
import { one, dbRead } from "../../core/db.ts";
import { z } from "zod";
import { q, who } from "../../kernel/http/request.ts";

export function registerQualityRoutes(server: FastifyInstance, app: App) {
  server.get("/api/pairing/display", async () => {
    const { PAIR_LABELS, PAIR_COMMAND_ALIASES } = await import("../../loops/chat/pair/pair-labels.ts");
    return { labels: PAIR_LABELS, commands: PAIR_COMMAND_ALIASES };
  });
  server.get("/api/quality", async () => dbRead(async () => {
    const { qualityOverview } = await import("../../context/sources/quality/audit.ts");
    const overview = await qualityOverview(app);
    const { catalog } = await import("../../context/sources/catalog.ts");
    return { ...overview, recent: await seqMap(overview.recent, async (a) => ({ ...a, title: a.category === "level" ? (a.target.startsWith("level-source:") ? (await one<{ title: string }>(app.db, "select title from sources where id = ? and visibility <> 'private'", a.target.slice(13)))?.title : (await catalog(app, a.spaceId)).nodes.get(a.target.slice(11))?.title) : (await one<{ title: string }>(app.db, "select title from pages where space_id = ? and slug = ? and visibility <> 'private'", a.spaceId, a.target))?.title })) };
  }));
  server.post("/api/quality/audit", async (req) => {
    const { scheduleAudit, auditUnderway } = await import("../../context/sources/quality/audit.ts");
    const { writerRuns } = q(z.object({ writerRuns: z.array(z.string().trim().min(1).max(100)).min(1).max(50).optional() }).strict(), req.body);
    const queued = await scheduleAudit(app, who(req), writerRuns);
    return queued ? { runId: queued.id } : { runId: null, reason: !app.config.quality.audit.enabled ? "disabled" : await auditUnderway(app) ? "already under way" : "nothing to audit" };
  });
}
