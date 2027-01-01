import { seqFilter } from "../../../core/seq.ts";
import { spacesWithCapability } from "../../../kernel/identity/capabilities.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { addSourceNote, applyAttentionRulesToExisting, deleteAttentionRule, LEVEL_LABELS, LEVELS, levelCounts, levelOf, listAttentionRules, NOTE_KINDS, removeSourceNote, saveAttentionRule, selectSources, setAttention, setReadingTier, sourceFilter, sourceNotes, reviewQueue, reviewSourceNote, reviewNodeLevel, reviewLevelAudit } from "../intake/attention.ts";
import type { App } from "../../../core/app.ts";
import { tx, dbRead } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { hiddenSourceIds, setVisibility, sourceVisible, viewersOf } from "../../../kernel/identity/visibility.ts";
import { OWNER, scopeFor } from "../../../core/users.ts";
import { getSource, listSources } from "../store.ts";
import { canonicalSourceId } from "../links/duplicates.ts";
import { READING_TIERS, supportsReadingTier } from "../intake/reading-tier.ts";
import { readingPaceSchema, setReadingPace } from "../intake/reading-pace.ts";
import { retimeIngest } from "../jobs/ingest.ts";
import { readingDetails } from "../intake/reading.ts";
import { isOwner, requirePerm } from "../../../kernel/identity/permissions.ts";
import { q, who, ownerOnly } from "../../../kernel/http/request.ts";

export function registerSourceAttentionRoutes(server: FastifyInstance, app: App) {
  // ------------------------------------------------------------------ sources
  server.get("/api/sources", async (req) => {
    const o = q(z.object({ space: z.string().optional(), kind: z.string().optional(), q: z.string().optional(), limit: z.coerce.number().int().min(0).optional(), offset: z.coerce.number().int().min(0).optional(), level: z.enum(LEVELS).optional(), label: z.string().max(40).optional() }), req.query);
    // 事项和设计选材按关键词跨空间找原件，保留旧口径。
    const rows = await listSources(app, { browse: !!o.space || !o.q || o.kind === "work", userId: who(req), spaceId: o.space, kind: o.kind, q: o.q, limit: o.limit, offset: o.offset, level: o.level, label: o.label });
    // Restricted ones only for those who may see them (src/kernel/identity/visibility.ts); Feishu-checked ones stay listed by title.
    if (who(req) === OWNER) return rows;
    const shown = await seqFilter(rows.sources, async (r) => await sourceVisible(app, who(req), r.id) !== false);
    return { ...rows, sources: shown, total: rows.total - (rows.sources.length - shown.length) };
  });
  // A source seen by fewer people than its space: only its viewers and the space's managers.
  server.put("/api/sources/:id/visibility", async (req) => {
    const b = q(z.object({ visibility: z.enum(["space", "restricted", "lark-access"]), viewers: z.array(z.string()).max(100).optional() }), req.body);
    const id = (req.params as { id: string }).id;
    await setVisibility(app, id, b.visibility, b.visibility === "restricted" ? [who(req), ...(b.viewers ?? [])] : []);
    return { visibility: b.visibility, viewers: await viewersOf(app, id) };
  });

  // “跟着我 / 仅私下” of something in one's own personal space, with what follows from it.
  server.put("/api/range", async (req) => {
    const b = q(z.object({ kind: z.enum(["source", "memory", "page", "item"]), id: z.string().min(1).max(500), range: z.enum(["mine", "private"]) }), req.body);
    const { changeRange } = await import("../../shared/range.ts");
    const change = await changeRange(app, who(req), b.kind, b.id, b.range);
    if (b.kind === "source") await (await import("../intake/capture-scope.ts")).rangeChosen(app, who(req), await canonicalSourceId(app, b.id), b.range);
    return change;
  });

  // How much a source matters (sources/attention.ts).
  server.get("/api/sources/levels", async (req) => dbRead(async () => {
    const o = q(z.object({ space: z.string().optional() }), req.query);
    return { counts: await levelCounts(app, await spacesWithCapability(app, who(req), "sources.view"), o.space), labels: LEVEL_LABELS };
  }));
  server.put("/api/sources/:id/attention", async (req) => {
    const b = q(z.object({
      level: z.enum(LEVELS).nullable().optional(),
      readingTier: z.enum(READING_TIERS).nullable().optional(),
      readingTemp: readingPaceSchema.nullable().optional(),
    }).refine(v => v.level !== undefined || v.readingTier !== undefined || v.readingTemp !== undefined, "请指定关注级别或精读档位"), req.body);
    const id = (req.params as { id: string }).id;
    const user = who(req), by = await isOwner(app, user) ? "owner" : "member";
    let source = await getSource(app, id);
    if (b.level !== undefined || b.readingTier !== undefined) await requirePerm(app, user, "sources.edit", source.spaceId);
    if (b.readingTier !== undefined && !supportsReadingTier(source)) throw new HttpError(400, "这类材料没有精读档位");
    const pinned = await tx(app.db, async () => {
      if (b.level !== undefined) {
        await setAttention(app, [id], b.level, by);
        source = await getSource(app, id);
      }
      const changed = b.readingTier !== undefined && await setReadingTier(app, id, b.readingTier, by);
      if (b.readingTemp !== undefined) await setReadingPace(app, source, user, null, b.readingTemp);
      return changed;
    });
    if (b.readingTier === undefined && b.readingTemp === undefined) return levelOf(app, id);
    if (pinned || b.readingTemp !== undefined) await retimeIngest(app, source);
    return { ...await levelOf(app, id), readingTier: await readingDetails(app, source, user) };
  });
  server.post("/api/sources/attention", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ filter: sourceFilter, level: z.enum(LEVELS).nullable(), dryRun: z.boolean().optional() }), req.body);
    const rows = await selectSources(app, b.filter, await scopeFor(app, who(req), null));
    if (b.dryRun) return { matched: rows.length, sample: rows.slice(0, 20) };
    return { matched: rows.length, ...await setAttention(app, rows.map((r) => r.id), b.level, "owner") };
  });
  server.get("/api/sources/:id/notes", async (req) => sourceNotes(app, (req.params as { id: string }).id));
  server.post("/api/sources/:id/notes", async (req) => {
    const b = q(z.object({ kind: z.enum(NOTE_KINDS), lineStart: z.number().int().nullable().optional(), lineEnd: z.number().int().nullable().optional(), note: z.string().max(500), ref: z.string().nullable().optional() }), req.body);
    return addSourceNote(app, { sourceId: (req.params as { id: string }).id, ...b, by: who(req) === OWNER ? "owner" : "member" });
  });
  // What waits for the owner: agents' notes and folder levels, by impact (sources/attention.ts reviewQueue).
  server.get("/api/sources/review", async (req) => dbRead(async () => {
    const o = q(z.object({ space: z.string() }), req.query);
    if (!(await scopeFor(app, who(req), [o.space]) ?? [o.space]).includes(o.space)) throw new HttpError(403, `不能访问空间 ${o.space}`);
    const queue = await reviewQueue(app, o.space);
    const hidden = await hiddenSourceIds(app, who(req), o.space);
    if (!hidden?.size) return queue;
    return { ...queue, notes: queue.notes.filter(n => !hidden.has(n.sourceId)), rejected: queue.rejected.filter(n => !hidden.has(n.sourceId)), levels: queue.levels.filter(n => n.type !== "source" || !hidden.has(n.key)) };
  }));
  server.post("/api/source-notes/:id/review", async (req) => {
    const b = q(z.object({ decision: z.enum(["confirm", "reject"]) }), req.body);
    await reviewSourceNote(app, Number((req.params as { id: string }).id), b.decision, who(req) === OWNER ? "owner" : "member");
    return { ok: true };
  });
  server.post("/api/sources/level-audit/review", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ space: z.string(), auditId: z.string(), decision: z.enum(["accept", "keep"]) }), req.body);
    await reviewLevelAudit(app, b.space, b.auditId, b.decision);
    return { ok: true };
  });
  server.post("/api/sources/node-level/review", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ space: z.string(), node: z.string().min(1), decision: z.enum(["confirm", "reject"]) }), req.body);
    await reviewNodeLevel(app, b.space, b.node, b.decision);
    return { ok: true };
  });
  server.delete("/api/source-notes/:id", async (req) => {
    await removeSourceNote(app, Number((req.params as { id: string }).id), who(req) === OWNER ? "owner" : "member");
    return { ok: true };
  });
  server.get("/api/attention-rules", async () => listAttentionRules(app));
  server.put("/api/attention-rules/:id", async (req) => {
    ownerOnly(req);
    const id = (req.params as { id: string }).id;
    return saveAttentionRule(app, req.body, id === "new" ? undefined : id);
  });
  server.delete("/api/attention-rules/:id", async (req) => {
    ownerOnly(req);
    await deleteAttentionRule(app, (req.params as { id: string }).id);
    return { ok: true };
  });
  server.post("/api/attention-rules/apply", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ space: z.string().optional() }), req.body ?? {});
    return applyAttentionRulesToExisting(app, await scopeFor(app, who(req), b.space ? [b.space] : null));
  });
}
