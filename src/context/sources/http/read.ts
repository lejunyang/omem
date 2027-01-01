import { seqEvery, seqMap } from "../../../core/seq.ts";
import { spacesWithCapability } from "../../../kernel/identity/capabilities.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { wikiDefinitions } from "../catalog/wiki-definitions.ts";
import { workRevision } from "../work.ts";
import { LEVELS, setNodeLevel, sourceNotes } from "../intake/attention.ts";
import { lastIngest } from "../intake/ingest-result.ts";
import { readingDetails } from "../intake/reading.ts";
import { supportsReadingTier } from "../intake/reading-tier.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, dbRead } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { hiddenSourceIds, sourceReadable } from "../../../kernel/identity/visibility.ts";
import { hiddenPrivate } from "../../../kernel/identity/visibility/private.ts";
import { can, spacePredicate } from "../../../kernel/identity/permissions.ts";
import { readerAccessNow } from "../../../kernel/identity/chat-readers.ts";
import { canReadConversation, canWrite, scopeFor } from "../../../core/users.ts";
import { eraseRight } from "../../erasure/access.ts";
import { versionUsage } from "../versions.ts";
import { getSource, listSourcePaths, readSource, resolveSourceUris, sourceOutline } from "../store.ts";
import { anchorsOf, anchorSummary, citeView, holderCiteList } from "../links/cite-anchors.ts";
import { parserList } from "../../../kernel/modules/plugins/catalog/formats.ts";
import { q, who, ownerOnly, formatScope } from "../../../kernel/http/request.ts";
import { closedClassOf, closedClassRules, requireContextOpen, requireOpenClass } from "../../../kernel/modules/context-classes.ts";

export function registerSourceReadRoutes(server: FastifyInstance, app: App) {
  // The catalog of a space, one level at a time (sources/catalog.ts): counts and levels follow the filters.
  server.get("/api/sources/tree", async (req) => dbRead(async () => {
    // `fold=1` (the web tree): ignored sources are counted apart, lone knowledge-base pages share one folder.
    const o = q(z.object({ space: z.string(), node: z.string().default(""), kind: z.string().optional(), level: z.enum(LEVELS).optional(), q: z.string().optional(), fold: z.string().optional() }), req.query);
    if (!(await scopeFor(app, who(req), [o.space]) ?? [o.space]).includes(o.space)) throw new HttpError(403, `不能访问空间 ${o.space}`);
    const { catalog, treeChildren } = await import("../catalog.ts");
    // Sources of a closed subclass (chats, data definitions, cases: kernel/modules/context-classes.ts) are left out like hidden ones.
    let hidden = await hiddenSourceIds(app, who(req), o.space);
    if (closedClassRules("sources").length) {
      hidden = new Set(hidden);
      for (const r of (await catalog(app, o.space)).rows.values()) if (closedClassOf("sources", r)) hidden.add(r.id);
    }
    const omit = await wikiDefinitions(app, who(req), o.space, o.kind);
    const omittedSources = omit && new Set((await all<{ id: string }>(app.db, `select id from sources where ${omit.sql}`, ...omit.params)).map(r => r.id));
    return treeChildren(app, o.space, o.node, { omittedSources, hiddenSources: hidden, kind: o.kind, level: o.level, q: o.q, fold: o.fold === "1" });
  }));
  // A level for a whole folder of the catalog (and what arrives there later).
  server.put("/api/sources/node-level", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ space: z.string(), node: z.string().min(1), level: z.enum(LEVELS).nullable() }), req.body);
    return setNodeLevel(app, b.space, b.node, b.level, "owner", { reason: "本人在材料目录里设置" });
  });
  // A name for a knowledge base Feishu will not name (the owner is not a member). A name Feishu gives
  // later (after joining) replaces it.
  server.put("/api/sources/wiki-space-name", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ id: z.string().min(1).max(80), name: z.string().trim().min(1).max(80) }), req.body);
    if (!(await run(app.db, "update wiki_spaces set name = ? where id = ?", b.name, b.id)).changes) throw new HttpError(404, "没有这个知识库");
    const { catalogChanged } = await import("../catalog.ts");
    await catalogChanged(app, undefined, undefined, "知识库命名");
    return { ok: true };
  });
  // What materials said before they were changed (sources/versions.ts): how many are kept, how much they take, since when.
  server.get("/api/sources/versions", async () => ({ ...await versionUsage(app), days: app.config.materials.versions.days }));
  server.get("/api/sources/paths", async (req) => {
    const o = q(z.object({ space: z.string(), kind: z.string().optional(), q: z.string().optional() }), req.query);
    return listSourcePaths(app, { browse: true, userId: who(req), spaceId: o.space, kind: o.kind, q: o.q });
  });
  server.get("/api/sources/resolve", async (req) => dbRead(async () => {
    const o = q(z.object({ uri: z.string().min(1), space: z.string().optional() }), req.query);
    const [id] = await resolveSourceUris(app, [o]);
    if (!id || !await sourceReadable(app, who(req), id)) throw new HttpError(404, `找不到材料 ${o.uri}`);
    return { id };
  }));
  server.get("/api/messages/:id", async (req) => {
    requireContextOpen("chats", "读会话消息");
    const m = await one<{ id: string; conversation_id: string; role: string; text: string; created_at: string }>(app.db, "select * from messages where id = ?", (req.params as { id: string }).id.replace(/^msg:/, ""));
    // A message of someone else's conversation is as missing as one that never was.
    const chat = m && await one<{ user_id: string; space_id: string }>(app.db, "select user_id, space_id from conversations where id = ?", m.conversation_id);
    if (!m || !chat || !await canReadConversation(app, who(req), chat)) throw new HttpError(404, "消息不存在");
    return { id: m.id, conversationId: m.conversation_id, role: m.role, text: m.text, createdAt: m.created_at };
  });
  server.get("/api/sources/parsers", async req => parserList(await formatScope(app, req, "sources.view"), who(req)));
  // Marks on lists (designs, review findings, memories): per material, how many of its citations moved, changed or are gone,
  // counting only citations of spaces this person may read originals of (docs/v2/context/cite-anchors.md §5).
  server.get("/api/cite-anchors/summary", async (req) => {
    const o = q(z.object({ holders: z.string().max(20000) }), req.query);
    const holders = o.holders.split(",").map((h) => h.trim()).filter(Boolean).slice(0, 300);
    return { holders: await anchorSummary(app, holders, await spacesWithCapability(app, who(req), "sources.view")) };
  });
  // Behind a list mark: which of one material's citations moved, changed or are gone, within the same spaces as the summary.
  server.get("/api/cite-anchors", async (req) => {
    const o = q(z.object({ holder: z.string().min(1).max(500) }), req.query);
    const cites = await holderCiteList(app, o.holder, await spacesWithCapability(app, who(req), "sources.view"));
    const hidden = await hiddenPrivate(app, who(req), "source", cites.map((c) => c.sourceId));
    return { holder: o.holder, cites: cites.filter((c) => !hidden.has(c.sourceId)) };
  });
  // Anchors for materials written before anchors existed (docs/v2/context/cite-anchors.md §13): what the last run did; run it (again).
  server.get("/api/cite-anchors/backfill", async () => (await import("../links/cite-backfill.ts")).citeBackfillReport(app));
  server.post("/api/cite-anchors/backfill", async (req) => {
    const o = q(z.object({ fresh: z.boolean().optional() }), req.body ?? {});
    const m = await import("../links/cite-backfill.ts");
    const { started } = await m.startCiteBackfill(app, o);
    return { started, ...await m.citeBackfillReport(app) };
  });
  server.get("/api/sources/:id", async (req) => dbRead(async () => {
    const id = (req.params as { id: string }).id;
    // `window`: that many lines to start with, a chat's latest and anything else's first.
    // `holder`: the material whose citation this is (page:…, mem:…, design:<id>@<版本>, finding:…): `cite` says where its passage is now (sources/cite-anchors.ts).
    const o = q(z.object({ from: z.coerce.number().optional(), to: z.coerce.number().optional(), window: z.coerce.number().optional(), holder: z.string().max(300).optional() }), req.query);
    const anchor = o.holder ? (await anchorsOf(app, o.holder, id, o.from, o.to))[0] : undefined;
    const cite = anchor ? await citeView(app, anchor) : undefined;
    // A source purged since (a delegation's worktree index): what was cited is all there is.
    if (anchor && !await one(app.db, "select 1 from sources where id = ?", anchor.source_id)) return { gone: true, source: null, text: "", lineStart: anchor.line_start, lineEnd: anchor.line_end, cite };
    const chat = o.window && (await getSource(app, id)).kind === "chat";
    const r = o.window ? await readSource(app, id, 1, chat ? undefined : o.window, chat ? o.window : undefined) : await readSource(app, id, o.from, o.to);
    // An old id of a merged duplicate opens the copy that was kept.
    const sid = r.source.id;
    requireOpenClass("sources", r.source, `读材料 src:${sid}`);
    // Read as one of their chats or documents (auth/routes.ts let it through): the text they see in Feishu, nothing of the space's own.
    const user = who(req);
    if (!await can(app, user, "sources.view", r.source.spaceId)) {
      const access = await readerAccessNow(app, user, sid);
      if (!access) throw new HttpError(404, "要找的内容不存在");
      const visible = access.kind === "chat" ? access.lines : null;
      const text = visible ? r.text.split("\n").map((l, i) => (visible.has(r.lineStart + i) ? l : "（在你飞书里能看到的历史之前，不显示）")).join("\n") : r.text;
      return { ...r, text, outline: access.kind === "chat" ? { sections: [], symbols: [] } : await sourceOutline(app, sid), citedBy: [], notes: [], asReader: true, ...(cite ? { cite } : {}) };
    }
    const within = spacePredicate(await spacesWithCapability(app, user, "wiki.view"), "p.space_id");
    const citedBy = await all<{ page_id: string; title: string }>(app.db, `select distinct c.page_id, p.title from page_cites c join pages p on p.id = c.page_id where c.source_id = ? and ${within.sql}`, sid, ...within.params);
    const readingTier = supportsReadingTier(r.source) ? await readingDetails(app, r.source, user) : undefined;
    const revision = r.source.kind === "work" && !r.source.deletedAt ? workRevision(r.source) : undefined;
    const product = revision ? await (await import("../products/read.ts")).readProduct(
      { app, readers: [user], spaces: null }, r.source, true) : undefined;
    if (r.source.kind === "work" && r.source.meta.runId && product?.lastRun !== "run:" + r.source.meta.runId) {
      const { runId: _hiddenRun, ...visible } = r.source.meta;
      r.source.meta = visible;
    }
    const { readableSourceHref } = await import("../../shared/addresses/resolve.ts");
    const href = await readableSourceHref(app, sid, user);
    return { ...r, href, revision, product, readingTier, lastIngest: await lastIngest(app, sid), erase: await eraseRight(app, user, sid), outline: await sourceOutline(app, sid), citedBy, notes: await sourceNotes(app, sid), ...(cite ? { cite } : {}) };
  }));
  // 整理结果与画像 (docs/v2/context/source-findings.md): each reader gets the findings and facts whose cited sources they may all see.
  /** Whether this person may mark a finding or fact wrong: they may write the space of every source it cites (as the retract endpoints check). */
  const retractableBy = (userId: string) => {
    const spaces = new Map<string, boolean>();
    return async (sourceIds: string[]) => sourceIds.length > 0 && await seqEvery(sourceIds, async (id) => {
      const space = (await one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", id))?.space_id;
      if (!space) return false;
      if (!spaces.has(space)) spaces.set(space, await canWrite(app, userId, space));
      return spaces.get(space)!;
    });
  };
  server.get("/api/findings", async (req) => {
    const o = q(z.object({ item: z.string().optional(), source: z.string().optional(), chat: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional(), before: z.string().refine((v) => !Number.isNaN(Date.parse(v)), "before 要是 ISO 时间").optional() }), req.query);
    if (!o.item && !o.source && !o.chat) throw new HttpError(400, "给 item、source 或 chat 之一");
    const { listFindings } = await import("../findings.ts");
    const user = who(req);
    const writable = retractableBy(user);
    return { findings: await seqMap(await listFindings(app, user, { item: o.item, source: o.source, chat: o.chat, limit: o.limit ?? 50, before: o.before && new Date(o.before).toISOString() }), async (f) => ({ ...f, canRetract: await writable([f.sourceId]) })) };
  });
  server.post("/api/findings/:id/retract", async (req) => {
    const b = q(z.object({ reason: z.string().trim().min(1).max(500) }), req.body);
    const { retractFindingAs } = await import("../findings.ts");
    await retractFindingAs(app, (req.params as { id: string }).id, who(req), b.reason);
    return { ok: true };
  });
  server.get("/api/profiles", async (req) => {
    const o = q(z.object({ subject: z.string().min(1), space: z.string().min(1).optional() }), req.query);
    const { readProfile } = await import("../profiles.ts");
    const user = who(req);
    const writable = retractableBy(user);
    if (o.space && !await can(app, user, "sources.view", o.space)) throw new HttpError(404, "找不到这个空间的画像");
    const p = await readProfile(app, user, o.subject, { includeStale: !o.space, scope: o.space ? [o.space] : null });
    return { ...p, facts: await seqMap(p.facts, async (f) => ({ ...f, canRetract: await writable(f.refs.map((r) => /^src:([A-Za-z0-9_-]+)/.exec(r)?.[1] ?? "")) })) };
  });
  server.get("/api/profiles/person-of-page", async (req) => {
    const o = q(z.object({ page: z.string().min(1) }), req.query);
    const { personOfPage } = await import("../profiles.ts");
    return { subject: await personOfPage(app, o.page) };
  });
  server.post("/api/profile-facts/:id/retract", async (req) => {
    const b = q(z.object({ reason: z.string().trim().min(1).max(500) }), req.body);
    const { retractProfileFactAs } = await import("../profiles.ts");
    await retractProfileFactAs(app, (req.params as { id: string }).id, who(req), b.reason);
    return { ok: true };
  });
}
