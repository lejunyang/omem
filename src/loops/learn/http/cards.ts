import { Readable } from "node:stream";
import { seqMap } from "../../../core/seq.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { createRun } from "../../../kernel/agent/run/runs.ts";
import type { App } from "../../../core/app.ts";
import { now } from "../../../core/util.ts";
import { goalSummary, listGoals, upsertGoal } from "../goals.ts";
import { createCard, dueCards, exportCards, importCards, listCards, reviewCard, studyStats, updateCard } from "../cards.ts";
import { q, who } from "../../../kernel/http/request.ts";

export function registerLearningRoutes(server: FastifyInstance, app: App) {
  // ------------------------------------------------------------------ learning
  server.get("/api/cards", async (req) => {
    const o = q(z.object({
      space: z.string().optional(), due: z.string().optional(), dueBy: z.iso.datetime().optional(),
      limit: z.coerce.number().int().min(1).max(1000).optional(), offset: z.coerce.number().int().nonnegative().optional(),
    }), req.query);
    const filter = { userId: who(req), spaceId: o.space };
    if (!o.due) return { cards: await listCards(app, filter, o.limit, o.offset), stats: await studyStats(app, filter) };
    // Keep the first batch's cutoff. A card rated "again" may fall due before a long round ends.
    const dueBy = o.dueBy ? new Date(Math.min(Date.now(), Date.parse(o.dueBy))).toISOString() : now();
    return { cards: await dueCards(app, filter, 50, dueBy), stats: await studyStats(app, filter, dueBy), dueBy };
  });
  server.post("/api/cards", async (req) => {
    const b = q(z.object({ space: z.string().default("personal"), front: z.string().min(1), back: z.string().default("") }), req.body);
    return (await createCard(app, { userId: who(req), spaceId: b.space, front: b.front, back: b.back })).card;
  });
  server.post("/api/cards/:id/review", async (req) => {
    const b = q(z.object({ rating: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]) }), req.body);
    return reviewCard(app, (req.params as { id: string }).id, b.rating, who(req));
  });
  server.patch("/api/cards/:id", async (req) => {
    const b = q(z.object({ front: z.string().optional(), back: z.string().optional(), suspended: z.boolean().optional() }), req.body);
    return updateCard(app, (req.params as { id: string }).id, b, who(req));
  });
  // Anki-compatible plain text: one card per line, front<TAB>back (HTML allowed by Anki).
  server.get("/api/cards/export.txt", async (req, reply) => {
    const o = q(z.object({ space: z.string().optional() }), req.query);
    reply.header("content-disposition", `attachment; filename="omem-cards${o.space ? "-" + encodeURIComponent(o.space) : ""}.txt"`).type("text/plain; charset=utf-8");
    return Readable.from(exportCards(app, who(req), o.space));
  });
  server.post("/api/cards/import", async (req) => {
    const b = q(z.object({ space: z.string().default("personal"), text: z.string().min(1) }), req.body);
    return importCards(app, who(req), b.space, b.text);
  });
  server.get("/api/learn/goals", async (req) => seqMap(await listGoals(app, who(req)), (g) => goalSummary(app, g)));
  server.post("/api/learn/goals", async (req) => {
    const b = q(z.object({ id: z.string().optional(), title: z.string().optional(), detail: z.string().optional(), spaceId: z.string().optional(), dailyNew: z.number().int().optional(), remindAt: z.string().optional(), status: z.enum(["active", "paused", "done"]).optional() }), req.body);
    const { id, ...rest } = b;
    return upsertGoal(app, id, { ...rest, userId: who(req) });
  });
  server.post("/api/learn/generate", async (req) => {
    const b = q(z.object({ space: z.string(), sourceIds: z.array(z.string()).min(1), focus: z.string().optional() }), req.body);
    return createRun(app, { kind: "tutor", userId: who(req), spaceId: b.space, title: "生成复习卡片", input: { sourceIds: b.sourceIds, focus: b.focus } });
  });
}
