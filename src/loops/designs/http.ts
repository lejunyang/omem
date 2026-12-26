import { seqMap } from "../../core/seq.ts";
import { canAccessRun, runAudience } from "../../kernel/identity/permissions.ts";
import { spacesWithCapability } from "../../kernel/identity/capabilities.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one, dbRead } from "../../core/db.ts";
import { findSpace } from "../../core/spaces.ts";
import { accessibleSpaces, canWrite, OWNER } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { getItem } from "../../context/items/store.ts";
import { designChanges, designDiff } from "./changes.ts";
import { decideDesign, designRevisions, designSummary, getDesign, listDesigns, setConcernState, type Design } from "./store.ts";
import { CONCERN_STATES } from "./types.ts";
import { isHiddenPrivate } from "../../kernel/identity/visibility/private.ts";

/**
 * Designs over HTTP (docs/v2/loops/coding/coding-plan.md §6.4): list and read them in the spaces the person may
 * read; start an assessment of someone else's design; the owner's (or a writer's) confirmation of an
 * own design and the state of a concern.
 */
export function registerDesignRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const parse = <T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> => {
    const r = schema.safeParse(value ?? {});
    if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    return r.data;
  };
  const visible = async (req: FastifyRequest, id: string): Promise<Design> => {
    const d = await getDesign(app, id);
    const allowed = await spacesWithCapability(app, who(req), "designs.view");
    if (allowed && !allowed.includes(d.spaceId)) throw new HttpError(404, `没有方案 ${id}`);
    return d;
  };
  const writable = async (req: FastifyRequest, d: Design) => {
    const user = who(req);
    if (user !== OWNER && !await canWrite(app, user, d.spaceId)) throw new HttpError(403, "只有本人或能修改这个空间的人可以确认方案、标意见");
  };

  server.get("/api/designs", async (req) => {
    const o = parse(z.object({ item: z.string().optional(), space: z.string().optional(), work: z.string().optional(), limit: z.coerce.number().optional() }), req.query);
    return { designs: await listDesigns(app, { item: o.item, space: o.space, work: o.work, spaces: await spacesWithCapability(app, who(req), "designs.view"), limit: o.limit }) };
  });

  server.get("/api/designs/:id", async (req) => {
    const o = parse(z.object({ revision: z.coerce.number().int().min(1).optional() }), req.query);
    const d = await visible(req, (req.params as { id: string }).id);
    const { designBodyAt } = await import("./store.ts");
    const body = await designBodyAt(app, d, o.revision);
    const shown = { ...d, body };
    const item = d.itemId && !await isHiddenPrivate(app, who(req), "item", d.itemId) ? await one<{ id: string; title: string }>(app.db, "select id, title from items where id = ?", d.itemId) ?? null : null;
    const reqs = d.itemId
      ? await all<{ id: string; title: string; kind: string }>(app.db, "select n.id, n.title, n.kind from item_materials m join req_nodes n on n.id = m.ref where m.kind = 'req' and n.status = 'active' and m.item_id = ? order by m.id", d.itemId)
      : [];
    // The requirement points the decisions name (usually feature points under the item's modules): their
    // own titles and the requirement they sit under, so the page never shows a bare id.
    const named = [...new Set(body.decisions.flatMap((x) => x.reqs))].filter((r) => !reqs.some((n) => n.id === r));
    const readable = await accessibleSpaces(app, who(req));
    const reqNodes = named.length
      ? (await all<{ id: string; title: string; kind: string; parentTitle: string | null; space: string }>(app.db, `select n.id, n.title, n.kind, p.title parentTitle, n.space_id space from req_nodes n left join req_nodes p on p.id = n.parent_id
          where n.id in (select value from json_each(?))`, JSON.stringify(named))).filter((n) => !readable || readable.includes(n.space)).map(({ space: _, ...n }) => n)
      : [];
    const review = !d.workId || await canAccessRun(app, who(req), d.workId, "code.review.view");
    const workRow = d.workId && review ? await one<{ id: string; title: string; branches: string | null }>(app.db, "select id, title, json_extract(input, '$.branches') branches from runs where id = ?", d.workId) : undefined;
    const work = workRow ? { rootId: workRow.id, title: workRow.title, branchReview: !!workRow.branches } : null;
    const { changes, outside } = review ? await designChanges(app, shown, await runAudience(app, who(req), "code.review.view")) : { changes: [], outside: [] };
    return {
      ...designSummary(shown),
      revision: o.revision ?? d.revision,
      sources: d.sources, repos: d.repos, body,
      revisions: (await designRevisions(app, d.id)).map((r) => ({ revision: r.revision, at: r.at, note: r.note, runId: r.runId })),
      item, reqs, reqNodes, work, changes, outside,
      // The run writing or assessing it now, else the one that wrote the current version.
      runId: (await one<{ id: string }>(app.db, "select id from runs where status in ('queued', 'running') and json_extract(input, '$.designId') = ? order by created_at desc limit 1", d.id))?.id ?? d.runId,
    };
  });

  server.get("/api/designs/:id/diff", async (req) => dbRead(async () => {
    const o = parse(z.object({ decision: z.string().min(1) }), req.query);
    const design = await visible(req, (req.params as { id: string }).id);
    const result = await designDiff(app, design, o.decision, await runAudience(app, who(req), "code.review.view"));
    const spaces = await spacesWithCapability(app,who(req),"code.review.view");
    return {patches:result.patches.filter(p => !spaces || spaces.includes(p.space))};
  }));

  server.post("/api/designs", async (req) => {
    const b = parse(z.object({
      title: z.string().min(1).max(200), sources: z.array(z.string().min(1)).min(1).max(10), repos: z.array(z.string()).max(10).default([]),
      itemId: z.string().optional(), space: z.string().optional(), author: z.string().max(80).optional(), note: z.string().max(4000).optional(),
      /** Assess this external design again (its document changed): a new version of the same design. */
      designId: z.string().optional(),
    }), req.body);
    const user = who(req);
    const allowed = await accessibleSpaces(app, user);
    const readable = async (id: string) => {
      if (!await findSpace(app, id) || (allowed && !allowed.includes(id))) throw new HttpError(404, `没有空间 ${id}`);
      return id;
    };
    const item = b.itemId ? await getItem(app, b.itemId) : null;
    if (item && item.userId !== user) throw new HttpError(403, "只能用自己的事项");
    const again = b.designId ? await visible(req, b.designId) : null;
    const target = await readable(again?.spaceId ?? b.space ?? item?.spaceId ?? "personal");
    if (!await canWrite(app, user, target) || (await findSpace(app, target))!.kind === "worktree") throw new HttpError(403, `无权修改空间 ${target}`);
    const repos = [...new Set(await seqMap(b.repos, readable))];
    const { resolveDesignSources, startAssessment } = await import("./assess.ts");
    const sources = await resolveDesignSources(app, b.sources, { userId: user, spaces: allowed });
    const { design, run } = await startAssessment(app, { title: b.title, sources, repos, spaceId: target, userId: user, itemId: item?.id ?? again?.itemId, author: b.author, note: b.note, designId: again?.id, readable: allowed });
    return { id: design.id, runId: run.id };
  });

  server.post("/api/designs/:id/decide", async (req) => {
    const b = parse(z.object({ action: z.enum(["approve", "comment", "rethink"]), text: z.string().max(4000).optional(), answers: z.record(z.string(), z.string().max(1000)).optional() }), req.body);
    const d = await visible(req, (req.params as { id: string }).id);
    await writable(req, d);
    const user = who(req);
    return designSummary(await decideDesign(app, d.id, { action: b.action, text: b.text, answers: b.answers, by: user === OWNER ? "owner" : user }));
  });

  server.post("/api/designs/:id/concerns/:cid", async (req) => {
    const b = parse(z.object({ state: z.enum(CONCERN_STATES), note: z.string().max(1000).optional() }), req.body);
    const p = req.params as { id: string; cid: string };
    const d = await visible(req, p.id);
    await writable(req, d);
    const user = who(req);
    return designSummary(await setConcernState(app, d.id, p.cid, { state: b.state, note: b.note, by: user === OWNER ? "owner" : user }));
  });
}
