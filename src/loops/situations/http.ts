import { seqMap } from "../../core/seq.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { OWNER } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { findItem, itemEvents } from "../../context/items/store.ts";
import { ownerRelayLimit, recordSituationMark, situationMarks } from "./marks.ts";
import { finishSituation, listSituations, requireInstance, startSituation } from "./instances.ts";

function situationRequest(who: (req: FastifyRequest) => string) {
  function owner(req: FastifyRequest) {
    const user = who(req);
    if (user !== OWNER) throw new HttpError(403, "只有本人可以管理自己的持续跟进");
    return user;
  }
  function parse<T>(s: z.ZodType<T>, body: unknown) {
    const r = s.safeParse(body ?? {});
    if (!r.success) throw new HttpError(400, r.error.issues.map(i => `${i.path.join(".")}：${i.message}`).join("；"));
    return r.data;
  }
  const id = (req: FastifyRequest) => (req.params as { id: string }).id;
  return { owner, parse, id };
}

export function registerSituationRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const { owner, parse, id } = situationRequest(who);
  server.get("/api/situations/:contextId/marks", async req => {
    const userId = owner(req);
    const query = parse(z.object({ from: z.string().datetime().optional(), to: z.string().datetime().optional() }), req.query);
    return situationMarks(app, userId, (req.params as { contextId: string }).contextId, query.from, query.to);
  });
  server.get("/api/situation-instances", async req => {
    const userId = owner(req);
    return seqMap(await listSituations(app, userId, parse(z.object({ contextId: z.string().optional(), status: z.enum(["active", "ended"]).optional(), limit: z.coerce.number().int().min(1).max(100).optional() }), req.query)), async i => ({ ...i, ownerRelay: await ownerRelayLimit(app, i) }));
  });
  server.get("/api/situation-instances/:id", async req => {
    const instance = await requireInstance(app, owner(req), id(req));
    return { instance, ownerRelay: await ownerRelayLimit(app, instance), item: await findItem(app, instance.itemId) ?? null, events: await itemEvents(app, instance.itemId) };
  });
  server.post("/api/situation-instances/:id/end", async req => {
    const userId = owner(req);
    const b = parse(z.object({ summary: z.string().trim().min(1).max(3000).optional() }), req.body);
    return finishSituation(app, userId, id(req), b.summary);
  });
}

export function registerSituationStartRoute(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const { owner, parse, id } = situationRequest(who);
  server.post("/api/situations/instances/:id/restore-owner-relay", async req => {
    const i = await requireInstance(app, owner(req), id(req));
    const limit = await ownerRelayLimit(app, i);
    const { latest } = parse(z.object({ latest: z.number().int().positive() }), req.body);
    if (limit && latest !== limit.marks[0]) throw new HttpError(409, "跟进判断已更新，请刷新后再看");
    if (limit) await recordSituationMark(app, i, "owner-relay-reset", { marks: limit.marks }, null);
    return { restored: !!limit };
  });
  server.post("/api/listen/:id/start", async req => {
    const userId = owner(req);
    const b = parse(z.object({ about: z.string().trim().min(1).max(2000) }), req.body);
    return startSituation(app, userId, id(req), b.about);
  });
}
