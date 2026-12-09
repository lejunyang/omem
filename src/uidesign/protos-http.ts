import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../core/app.ts";
import { HttpError } from "../core/util.ts";
// Loaded at startup: the confirm card's handler must be there when someone confirms after a restart.
import { confirmProto, dropProto, listProtos, readProto } from "./protos.ts";
import { promoteProto, protoStages, recordStage, settleProtoPromotion, watchPromotions } from "./promote.ts";

/**
 * Prototypes for the web (docs/v2/ui-design.md §6): the list and one prototype with its versions, only
 * in the spaces the person may read; confirming (whoever started it or the brief's designer) and giving
 * one up (whoever started it, or the owner); turning a confirmed one into production code (whoever may
 * delegate coding there) and confirming its completion stages by hand. The prototype page itself is a
 * later package.
 */
export function registerUiDesignProtoRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  // A promotion's delegation that passes review moves its prototype to `migrated` (uidesign/promote.ts).
  watchPromotions(app);
  const parse = <T>(schema: z.ZodType<T>, v: unknown): T => {
    const r = schema.safeParse(v ?? {});
    if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".")}：${i.message}`).join("；"));
    return r.data;
  };
  const id = (req: FastifyRequest) => (req.params as { id: string }).id;
  /** One prototype with its versions and where its four completion stages stand. */
  const view = (req: FastifyRequest) => {
    const p = readProto(app, who(req), id(req));
    return { ...p, progress: protoStages(p) };
  };
  server.get("/api/uidesign/protos", async (req) => {
    const q = parse(z.object({
      space: z.string().max(80).optional(),
      status: z.enum(["drafting", "review", "confirmed", "dropped"]).optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }), req.query);
    return listProtos(app, who(req), { spaceId: q.space, status: q.status, limit: q.limit });
  });
  server.get("/api/uidesign/protos/:id", async (req) => {
    readProto(app, who(req), id(req));
    await settleProtoPromotion(app, id(req));
    return view(req);
  });
  server.post("/api/uidesign/protos/:id/confirm", async (req) => {
    const b = parse(z.object({ version: z.number().int().min(1).optional() }), req.body);
    const r = await confirmProto(app, who(req), id(req), b.version);
    return { ...view(req), package: r.package };
  });
  server.post("/api/uidesign/protos/:id/drop", async (req) => {
    const b = parse(z.object({ reason: z.string().max(500).optional() }), req.body);
    await dropProto(app, who(req), id(req), b.reason);
    return view(req);
  });
  server.post("/api/uidesign/protos/:id/promote", async (req) => {
    const b = parse(z.object({ branch: z.string().trim().max(200).optional(), note: z.string().trim().max(4000).optional() }), req.body);
    const r = await promoteProto(app, { userId: who(req), id: id(req), branch: b.branch, note: b.note });
    return { ...view(req), runId: r.runId };
  });
  server.post("/api/uidesign/protos/:id/stage", async (req) => {
    const b = parse(z.object({ stage: z.enum(["confirmed", "migrated", "integrated", "gated"]), note: z.string().trim().min(1).max(2000) }), req.body);
    recordStage(app, id(req), b.stage, { kind: "person", userId: who(req) }, { note: b.note });
    return view(req);
  });
}
