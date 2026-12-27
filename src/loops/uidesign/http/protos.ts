import { seqMap } from "../../../core/seq.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { one, dbRead } from "../../../core/db.ts";
import { accessibleSpaces, canWrite, nameForOthers, OWNER } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { findItem } from "../../../context/items/store.ts";
// Loaded at startup: the confirm card's handler must be there when someone confirms after a restart.
import { confirmProto, deliveryPackage, dropProto, listProtos, readProto, readProtoHead, versionOf, withSceneLinks, type UiProto } from "../protos/index.ts";
import { promoteProto, protoStages, recordStage, settleProtoPromotion } from "../protos/promote.ts";

/**
 * Prototypes for the web (docs/v2/loops/ui-design.md §6): the list and one prototype with its versions, only
 * in the spaces the person may read; confirming (whoever started it or the brief's designer) and giving
 * one up (whoever started it, or the owner); turning a confirmed one into production code (whoever may
 * delegate coding there) and confirming its completion stages by hand. The prototype page itself is a
 * later package.
 */
export function registerUiDesignProtoRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const parse = <T>(schema: z.ZodType<T>, v: unknown): T => {
    const r = schema.safeParse(v ?? {});
    if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".")}：${i.message}`).join("；"));
    return r.data;
  };
  const id = (req: FastifyRequest) => (req.params as { id: string }).id;
  /**
   * For the web page: people's names, the item's title (when the viewer may read its space), whether
   * the prototyper is at work, and which buttons the viewer gets — the same rules protos.ts and
   * promote.ts apply when the button is pressed (confirm, drop, promote, stage, continue).
   */
  const forWeb = async <P extends UiProto>(p: P, userId: string) => {
    const spaces = await accessibleSpaces(app, userId);
    const item = p.itemId ? await findItem(app, p.itemId) : null;
    const st = p.runId ? (await one<{ status: string }>(app.db, "select status from runs where id = ?", p.runId))?.status : null;
    const owner = userId === OWNER;
    const mayProto = owner || await can(app, userId, "uidesign.proto", p.repoSpaceId);
    return {
      ...p,
      createdByName: await nameForOthers(app, p.createdBy),
      designerName: p.designer ? await nameForOthers(app, p.designer) : null,
      itemTitle: item && (!spaces || spaces.includes(item.spaceId)) ? item.title : null,
      busy: st === "queued" || st === "running",
      can: {
        confirm: owner || userId === p.createdBy || (!!p.designer && userId === p.designer),
        drop: owner || userId === p.createdBy,
        promote: (owner || await can(app, userId, "code.delegate", p.repoSpaceId)) && await canWrite(app, userId, p.repoSpaceId),
        stage: owner || userId === p.createdBy || userId === p.designer || userId === p.promote?.by || (await can(app, userId, "code.delegate", p.repoSpaceId) && await canWrite(app, userId, p.repoSpaceId)),
        continue: userId === p.createdBy || userId === p.designer || mayProto,
      },
    };
  };
  /** One prototype with its versions and where its four completion stages stand. */
  const view = async (req: FastifyRequest) => {
    // Scene links as they are now, by the address the viewer came in on (protos.ts withSceneLinks).
    const p = await withSceneLinks(app, await readProto(app, who(req), id(req)), String(req.headers["x-forwarded-host"] ?? req.headers.host ?? ""));
    const progress = protoStages(p);
    const named = await seqMap(progress.steps, async (s) => (s.record ? { ...s, record: { ...s.record, byName: s.record.by === "host" ? "宿主" : await nameForOthers(app, s.record.by) } } : s));
    // The delivery package of the confirmed version, as the host writes it (also kept as the run's artifact).
    const confirmed = p.confirmedVersion ? p.versions.find((v) => v.seq === p.confirmedVersion) ?? await versionOf(app, p.id, p.confirmedVersion) : null;
    return { ...await forWeb(p, who(req)), progress: { ...progress, steps: named }, packageText: confirmed ? await deliveryPackage(app, p, confirmed) : null };
  };
  server.get("/api/uidesign/protos", async (req) => {
    const q = parse(z.object({
      space: z.string().max(80).optional(),
      status: z.enum(["drafting", "review", "confirmed", "dropped"]).optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }), req.query);
    return seqMap(await listProtos(app, who(req), { spaceId: q.space, status: q.status, limit: q.limit }), (p) => forWeb(p, who(req)));
  });
  server.get("/api/uidesign/protos/:id", async (req) => dbRead(async () => {
    await readProtoHead(app, who(req), id(req));
    await settleProtoPromotion(app, id(req));
    return view(req);
  }));
  server.post("/api/uidesign/protos/:id/confirm", async (req) => {
    const b = parse(z.object({ version: z.number().int().min(1).optional() }), req.body);
    const r = await confirmProto(app, who(req), id(req), b.version);
    return { ...(await view(req)), package: r.package };
  });
  server.post("/api/uidesign/protos/:id/drop", async (req) => {
    const b = parse(z.object({ reason: z.string().max(500).optional() }), req.body);
    await dropProto(app, who(req), id(req), b.reason);
    return view(req);
  });
  server.post("/api/uidesign/protos/:id/promote", async (req) => {
    const b = parse(z.object({ branch: z.string().trim().max(200).optional(), note: z.string().trim().max(4000).optional() }), req.body);
    const r = await promoteProto(app, { userId: who(req), id: id(req), branch: b.branch, note: b.note });
    return { ...(await view(req)), runId: r.runId };
  });
  server.post("/api/uidesign/protos/:id/stage", async (req) => {
    const b = parse(z.object({ stage: z.enum(["confirmed", "migrated", "integrated", "gated"]), note: z.string().trim().min(1).max(2000) }), req.body);
    await recordStage(app, id(req), b.stage, { kind: "person", userId: who(req) }, { note: b.note });
    return view(req);
  });
}
