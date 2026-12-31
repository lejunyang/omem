import { seqFilter, seqMap } from "../../core/seq.ts";
import { itemRunSummary } from "../../context/items/members/places.ts";
import { spacesWithCapability } from "../../kernel/identity/capabilities.ts";
import { itemAccess, itemScope, requireItem, requireLine, writableParents } from "../../context/items/access.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { checkProviderEdit, configureTarget, decideProviderWrite, externalView, providerState, syncTarget, targetInput, targetsOf } from "../../context/items/providers.ts";
import { itemProviders } from "../../kernel/modules/plugins/hooks/process-hooks.ts";
import { itemFlowSummaries } from "../../loops/flows/http.ts";
import type { App } from "../../core/app.ts";
import { all, one, dbRead } from "../../core/db.ts";
import { getSpace } from "../../core/spaces.ts";
import { HttpError } from "../../core/util.ts";
import { sourceReadable } from "../../kernel/identity/visibility.ts";
import { can, runAudience, canReadRun } from "../../kernel/identity/permissions.ts";
import { accessibleSpaces, canWrite, OWNER, personalSpaceId, waitingName } from "../../core/users.ts";
import { refExcerpt } from "../../context/items/work/evidence.ts";
import { ITEM_KINDS, itemEvents, listItems, upsertItem } from "../../context/items/store.ts";
import { addMaterials, materialViews, removeMaterials, type MaterialView } from "../../context/items/work/materials.ts";
import { q, who } from "../../kernel/http/request.ts";
import { bound } from "../../context/items/module/bound.ts";
import { requireOpenClass } from "../../kernel/modules/context-classes.ts";

/**
 * Routes about items that stay in the core: confirming a write-back to an external item (providers.ts, as its
 * card item-provider-write does), requirement trees and splitting them from an item (N10c), and the platform
 * objects on an item (flows). The item page itself is the items module's (registerItemPageRoutes below).
 * They keep answering while that module is off: it shares the /api/items/ prefix (`routes.sharedPrefix`), so
 * only its own routes close.
 */
export function registerItemRoutes(server: FastifyInstance, app: App) {
  server.post("/api/items/:id/writeback", async (req) => {
    const b = q(z.object({ writeId: z.string(), confirm: z.boolean() }), req.body);
    return decideProviderWrite(app, who(req), (req.params as { id: string }).id, b.writeId, b.confirm);
  });
  // Requirement trees (items/requirements.ts, docs/v2/context/requirements.md): read by space, written as a
  // batch of operations by the owner (confirmed at once), split from an item by the req-splitter role.
  const readableSpace = async (req: { headers: unknown }, id: string) => {
    const allowed = await accessibleSpaces(app, who(req as never));
    if (allowed && !allowed.includes(id)) throw new HttpError(403, `不能访问空间 ${id}`);
    return id;
  };
  server.get("/api/requirements", async (req) => {
    const o = q(z.object({ space: z.string(), removed: z.coerce.boolean().optional() }), req.query);
    const { reqTree, reqStatuses } = await import("../../context/items/work/requirements.ts");
    const spaceId = await readableSpace(req, (await getSpace(app, o.space)).id);
    const nodes = await reqTree(app, spaceId, { removed: o.removed });
    const states = await reqStatuses(app, nodes.map((n) => n.id));
    const links = await all<{ node: string; n: number }>(app.db, `select node, count(*) n from (select from_id node from req_links union all select to_id node from req_links) where node in (select id from req_nodes where space_id = ?) group by node`, spaceId);
    const linkCount = new Map(links.map((l) => [l.node, l.n]));
    const work = await (await import("../../context/items/work/work.ts")).reqWorkMarks(app, spaceId, who(req));
    const rt = await import("../../context/items/work/req-tests.ts");
    const tests = await rt.testsOf(app, nodes.map((n) => n.id), 20);
    return { nodes: nodes.map((n) => ({ ...n, state: states.get(n.id) ?? null, testState: rt.testState(tests.get(n.id) ?? []), links: linkCount.get(n.id) ?? 0, work: work.get(n.id) ?? null })) };
  });
  server.get("/api/requirements/:id", async (req) => {
    const { reqDetail } = await import("../../context/items/work/requirements.ts");
    const d = await reqDetail(app, (req.params as { id: string }).id);
    await readableSpace(req, d.node.spaceId);
    const allowed = await spacesWithCapability(app, who(req), "requirements.view");
    // The delegations and branch reviews done for the items this node belongs to (items/work.ts).
    const work = await (await import("../../context/items/work/work.ts")).reqWork(app, d.node.id, who(req));
    // The same entries as the run page's “编码” view (src/loops/coding/tasks/code-works.ts), with the item each was done for.
    const works = await (await import("../../loops/coding/tasks/code-works.ts")).listCodeWorks(app, { roots: work.map((w) => w.rootId), ended: true, visibleTo: await runAudience(app, who(req), "code.work.view") });
    // Test results (items/req-tests.ts): the latest of each test, then earlier ones, with their kept artifacts.
    const rt = await import("../../context/items/work/req-tests.ts");
    const { artifactsByIds } = await import("../../kernel/agent/run/artifacts.ts");
    const results = (await rt.testsOf(app, [d.node.id], 60)).get(d.node.id) ?? [];
    const shots = new Map((await artifactsByIds(app, [...new Set(results.flatMap((r) => r.artifacts))])).map((a) => [a.id, a]));
    const testResults = results.map((r) => ({ ...r, artifacts: r.artifacts.flatMap((id) => shots.get(id) ?? []) }));
    // The work items this node is a material of (their chain starts here: items/chain.ts), the ones this reader may read.
    const linked = await all<{ id: string; title: string; userId: string; spaceId: string; status: string; visibility: string }>(app.db,
      `select i.id, i.title, coalesce(i.user_id, ?) userId, i.space_id spaceId, i.status, i.visibility
       from item_materials m join items i on i.id = m.item_id where m.kind = 'req' and m.ref = ? and i.status <> 'cancelled'
       order by i.updated_at desc limit 20`, OWNER, d.node.id);
    const items = (await seqFilter(linked, i => can(app, who(req), "items.view", i))).map(i => ({ id: i.id, title: i.title }));
    return { ...d, links: d.links.filter((l) => !l.other || !allowed || allowed.includes(l.other.spaceId)), work, works, items, testState: rt.testState(results), testResults };
  });
  server.post("/api/requirements", async (req) => {
    const { reqOpSchema, saveReqs } = await import("../../context/items/work/requirements.ts");
    const b = q(z.object({ space: z.string(), ops: z.array(reqOpSchema).min(1).max(200) }), req.body);
    const user = who(req);
    return saveReqs(app, b.ops, { by: "user", label: "本人" }, {
      canWrite: async (id) => {
        await readableSpace(req, id);
        if (!await canWrite(app, user, id)) throw new HttpError(403, `无权修改空间 ${id}`);
      },
      canRead: async (id) => void await readableSpace(req, id),
      defaultSpace: (await getSpace(app, b.space)).id,
    });
  });
  server.get("/api/items/:id/objects", async (req) => {
    const { itemObjects } = await import("../../loops/flows/plugins/objects.ts");
    return itemObjects(app, (req.params as { id: string }).id, who(req));
  });
  server.post("/api/items/:id/objects", async (req) => {
    const { attachObject } = await import("../../loops/flows/plugins/objects.ts");
    const { url } = q(z.object({ url: z.string().trim().min(1).max(4000) }), req.body);
    return attachObject(app, (req.params as { id: string }).id, url, who(req));
  });
  server.delete("/api/items/:id/objects/:object", async (req) => {
    const { detachObject } = await import("../../loops/flows/plugins/objects.ts");
    const p = req.params as { id: string; object: string };
    return detachObject(app, p.id, p.object, who(req));
  });
  // A button on an object's card: the person started it, so it runs now as them (no approval card).
  server.post("/api/items/:id/objects/:object/actions/:action", async (req) => {
    const { runObjectAction } = await import("../../loops/flows/object-actions.ts");
    const p = req.params as { id: string; object: string; action: string };
    return runObjectAction(app, p.id, p.object, p.action, who(req));
  });
}

/** The items module's routes (src/context/items/module.ts): the item page, expiry and the sync of external items. */
function registerItemPageRoutes(server: FastifyInstance, app: App) {
  // -------------------------------------------------------------------- items
  const itemBody = z.object({
    space: z.string().optional(),
    kind: z.enum(ITEM_KINDS).optional(),
    parent: z.string().nullable().optional(),
    title: z.string().optional(),
    detail: z.string().optional(),
    status: z.enum(["open", "waiting", "snoozed", "done", "cancelled", "expired"]).optional(),
    priority: z.number().int().min(1).max(3).optional(),
    dueAt: z.string().nullable().optional(),
    remindAt: z.string().nullable().optional(),
    waitingOn: z.string().nullable().optional(),
    note: z.string().optional(),
  });
  server.get("/api/item-sync", async (req) => {
    const user = who(req);
    const spaces = await accessibleSpaces(app, user);
    const providers = [...itemProviders].filter(([, entry]) => !entry.spaces.length || !spaces || entry.spaces.some(s => spaces.includes(s)))
      .map(([id, entry]) => ({ id, label: entry.def.label, statuses: entry.def.statuses, writable: !!entry.def.setStatus, targetHint: entry.def.targetHint ?? null }));
    return { providers, targets: await targetsOf(app, user) };
  });
  server.put("/api/item-sync", async (req) => configureTarget(app, who(req), q(targetInput, req.body)));
  server.post("/api/item-sync/:id/pull", async (req) => syncTarget(app, who(req), (req.params as { id: string }).id));
  const named = async (i: { waitingOn: string | null }) => (i.waitingOn?.startsWith("user:") ? { waitingName: await waitingName(app, i.waitingOn) } : {});
  server.get("/api/items", async (req) => {
    const o = q(z.object({ space: z.string().optional(), status: z.string().optional(), kind: z.string().optional(), q: z.string().optional() }), req.query);
    const { itemExpiry } = await import("../../context/items/changes/expiry.ts");
    const items = await listItems(app, { spaceId: o.space, status: o.status ?? "active", kind: o.kind, q: o.q, ...await itemScope(app, who(req)), openClasses: true });
    const flowSpaces = await spacesWithCapability(app,who(req),"flows.view");
    const flows = await itemFlowSummaries(app, items.filter(i => !flowSpaces || flowSpaces.includes(i.spaceId)).map(i => i.id));
    // A candidate shows why the assistant made it and who did (items/auto.ts).
    const { autoInfo, creatorLabel } = await import("../../context/items/work/auto-cases.ts");
    return seqMap(items, async (item) => {
      const i = { ...item, ...await named(item), flow: flows.get(item.id) ?? null };
      const a = item.status === "candidate" ? await autoInfo(app, item.id) : null;
      const e = await itemExpiry(app, i);
      return { ...i, ...(e ? { expiresAt: e.at, expiryText: e.text } : {}), ...(a ? { auto: { why: a.why, by: creatorLabel(a.creator), ...(a.follow ? { follow: a.follow } : {}) } } : {}) };
    });
  });
  // Items close themselves (src/context/items/changes/expiry.ts): the rules, the backlog waiting for review, and "keep".
  server.get("/api/items-expiry", async (req) => {
    const { backlogApplied, dueItems, expirySince } = await import("../../context/items/changes/expiry.ts");
    const scope = await itemScope(app, who(req));
    const row = (d: Awaited<Awaited<ReturnType<typeof dueItems>>>[number]) => ({ id: d.item.id, title: d.item.title, kind: d.item.kind, spaceId: d.item.spaceId, lastActivity: d.lastActivity, expiresAt: d.expiry.at, expiryText: d.expiry.text });
    const due = await dueItems(app, { ...scope, withinDays: 3 });
    return {
      settings: app.config.items,
      since: await expirySince(app),
      backlogApplied: await backlogApplied(app),
      backlog: due.filter((d) => d.backlog).map(row),
      soon: due.filter((d) => !d.backlog).map(row),
    };
  });
  server.post("/api/items-expiry/backlog", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能处理积压");
    const b = q(z.object({ keep: z.array(z.string()).default([]) }), req.body);
    const { applyBacklog } = await import("../../context/items/changes/expiry.ts");
    return { expired: await applyBacklog(app, who(req), b.keep) };
  });
  server.post("/api/items-expiry/sweep", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能立即收尾");
    const { sweepItems } = await import("../../kernel/agent/jobs.ts");
    const { settleCodeWorks } = await import("../../loops/coding/branch/code-branch.ts");
    return { ...(await sweepItems(app)), code: await settleCodeWorks(app) };
  });
  server.post("/api/items/:id/keep", async (req) => {
    const id = (req.params as { id: string }).id;
    await requireItem(app, id, who(req), "operate");
    const { keepItem } = await import("../../context/items/changes/expiry.ts");
    await checkProviderEdit(app, who(req), id);
    return keepItem(app, id, "user");
  });
  // A candidate the assistant made on its own (items/auto.ts): kept (opens) or not (cancelled). The same as the daily card's buttons.
  server.post("/api/items/:id/candidate", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ keep: z.boolean() }), req.body);
    const { decideCandidate } = await import("../../context/items/work/auto.ts");
    return decideCandidate(app, id, b.keep, who(req), "web");
  });
  // 需求 → 发现 → 方案 → 交付, read-only from the links already stored (items/chain.ts).
  server.get("/api/items/:id/chain", async (req) => (await import("../../context/items/work/chain.ts")).itemChain(app, (req.params as { id: string }).id, who(req)));
  server.get("/api/items/:id", async (req) => dbRead(async () => {
    const id = (req.params as { id: string }).id;
    const item = await requireItem(app, id, who(req), "read");
    requireOpenClass("items", item, `读工作线 ${id}`);
    const mine = item.userId === who(req);
    const synced = mine ? await providerState(app, who(req), id) : null;
    const external = synced && externalView(synced);
    // A readable excerpt per reference, only from spaces this reader may see.
    const allowed = await spacesWithCapability(app, who(req), "sources.view");
    const excerpts: Record<string, { title: string; text: string }> = {};
    // The timeline entries' own references get one too: the page names their originals under each entry.
    const events = await itemEvents(app, id);
    for (const ref of new Set([...item.sourceRefs, ...events.flatMap((e) => e.sourceRefs.filter((r) => r.startsWith("src:")))])) {
      const sourceId = /^src:([\w-]+)/.exec(ref)?.[1];
      if (sourceId && !(await sourceReadable(app, who(req), sourceId))) continue;
      const ex = await refExcerpt(app, ref, 120, who(req));
      if (ex && (!allowed || allowed.includes(ex.spaceId))) excerpts[ref] = { title: ex.title, text: ex.text };
    }
    const { listWorkFiles } = await import("../../context/sources/work.ts");
    const files = await listWorkFiles(app, { item: id, spaces: allowed, userId: who(req) });
    const { itemExpiry } = await import("../../context/items/changes/expiry.ts");
    // Where the work goes on and what runs for it now (items/places.ts): only for the item's own person.
    const { itemPlaces, itemRuns } = await import("../../context/items/members/places.ts");
    const { autoInfo, creatorLabel } = await import("../../context/items/work/auto-cases.ts");
    const a = await autoInfo(app, id);
    // One round of a 情境 (situations/instances.ts): the page says which and links to it.
    const situation = mine ? await (await import("../../loops/situations/instances.ts")).instanceOfItem(app, who(req), id) : null;
    const commitments = mine ? await (await import("../../context/items/commitments/store.ts")).commitmentView(app, item, who(req)) : undefined;
    return { commitments, can: { edit: await itemAccess(app, who(req), item, "write"), operate: await itemAccess(app, who(req), item, "operate") }, item, external, ...(a ? { auto: { why: a.why, by: creatorLabel(a.creator), ...(a.follow ? { follow: a.follow } : {}) } } : {}), ...(situation ? { situation } : {}), events, excerpts, files, expiry: await itemExpiry(app, item), materials: await seqMap(await materialViews(app, id, who(req)), materialForPage(app, who(req))), places: mine ? await itemPlaces(app, id, who(req)) : [], runs: await itemRuns(app, id, who(req), !mine) };
  }));
  const materialBody = z.object({ kind: z.enum(["source", "conversation", "repo", "space", "run", "req", "object"]), ref: z.string().min(1), branch: z.string().optional(), base: z.string().optional(), label: z.string().optional(), note: z.string().optional() });
  server.post("/api/items/:id/materials", async (req) => {
    const b = q(z.object({ materials: z.array(materialBody).min(1) }), req.body);
    return addMaterials(app, (req.params as { id: string }).id, b.materials, who(req), "user");
  });
  server.delete("/api/items/:id/materials/:mid", async (req) => {
    const p = req.params as { id: string; mid: string };
    return { removed: await removeMaterials(app, p.id, [Number(p.mid)], who(req), "user") };
  });
  server.post("/api/items", async (req) => {
    const { parent, ...b } = q(itemBody, req.body);
    // Hung under a line from the start: items/tree.ts checks it is the same person's and the levels.
    const userId = who(req), spaceId = b.space ?? personalSpaceId(userId);
    requireOpenClass("items", { kind: b.kind }, "建工作线");
    if (!await itemAccess(app, userId, { userId, spaceId }, "write")) throw new HttpError(403, "不能在这个空间创建事项");
    await writableParents(app, userId, null, parent);
    const made = await upsertItem(app, undefined, { ...b, spaceId, userId }, "user");
    return parent ? await (await import("../../context/items/parent.ts")).setParent(app, made.id, parent, "user") : made;
  });
  server.patch("/api/items/:id", async (req) => {
    const { parent, ...b } = q(itemBody, req.body);
    const id = (req.params as { id: string }).id;
    await checkProviderEdit(app, who(req), id);
    const { checkParent } = await import("../../context/items/tree.ts");
    const { setParent } = await import("../../context/items/parent.ts");
    const content = Object.keys(b).some(key => !["status", "note"].includes(key)) || parent !== undefined;
    const before = await requireLine(app, id, who(req), content ? "write" : "operate");
    for (const kind of new Set([before.kind, b.kind ?? before.kind])) requireOpenClass("items", { kind }, `改工作线 ${id}`);
    if (content && (b.status || b.note)) await requireLine(app, id, who(req), "operate");
    await writableParents(app, who(req), before.parentId, parent);
    if (parent) await checkParent(app, id, parent);
    const updated = await upsertItem(app, id, b, "user");
    return parent !== undefined ? await setParent(app, id, parent, "user") : updated;
  });
}

// Registered by the items module while it is on (src/context/items/module/http.ts).
bound.registerItemRoutes = registerItemPageRoutes;

/** A material as the item page lists it; runs carry their kind, status and review verdict. */
function materialForPage(app: App, userId: string) {
  return async (m: MaterialView) => {
    if (m.kind !== "run" || !m.readable || m.missing) return m;
    const r = await one<{ kind: string; status: string; output: string; input: string; created_at: string }>(app.db, "select kind, status, output, input, created_at from runs where id = ?", m.ref);
    if (!r) return m;
    // A delegation that went several rounds reads as its latest round.
    const first = JSON.parse(r.output) as { codeChain?: { rounds: string[] } };
    const lastId = first.codeChain?.rounds.at(-1);
    const last = lastId && lastId !== m.ref && await canReadRun(app, userId, lastId) ? await one<{ id: string; kind: string; status: string; output: string }>(app.db, "select id, kind, status, output from runs where id = ?", lastId) : null;
    const { verdict, summary } = await itemRunSummary(app, userId, last?.id ?? m.ref, last?.kind ?? r.kind, last ? JSON.parse(last.output) : first);
    return { ...m, run: { kind: r.kind, status: last?.status ?? r.status, verdict, summary, branchReview: !!(JSON.parse(r.input) as { branches?: unknown }).branches, createdAt: r.created_at } };
  };
}
