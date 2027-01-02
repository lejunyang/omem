import { visibleAddresses } from "../../shared/addresses/visibility.ts";
import { evidenceText } from "../pages/links.ts";
import { citeIssues } from "../checks.ts";
import { generateWiki } from "../generate.ts";
import { planningReview, selectionSchema, writeSelection } from "../planning/preview.ts";
import { planningBranches } from "../planning/branches.ts";
import { branchId, branchSelection } from "../planning/domains.ts";
import { coverageFor, runCoverage } from "../coverage.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { PageBrief } from "../../../kernel/agent/jobs.ts";
import { createRun } from "../../../kernel/agent/run/runs.ts";
import type { App } from "../../../core/app.ts";
import { all, one, dbRead } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { audit, can, isOwner } from "../../../kernel/identity/permissions.ts";
import { canWrite } from "../../../core/users.ts";
import { kindList, checkKind } from "../../../kernel/modules/plugins/catalog/formats.ts";
import { APPEND_ONLY, pageExists, deletePage, listPages, movePages, pageContext, pageVersion, openPage, replacePageAsks, staleDetailFor, syncWiki, wikiNav, writePage } from "../store.ts";
import { inspectOrganization, organizationInput, organizationQuery, organizationReview, organizing } from "../organize/inspect.ts";
import { checkOnUse, upkeepStatus } from "../upkeep.ts";
import { q, who, formatScope } from "../../../kernel/http/request.ts";
import { privateFilter } from "../../../kernel/identity/visibility/private.ts";
import { changeShelf, listShelved, openWikiPage, requireEditable } from "../pages/shelved.ts";

export function registerWikiRoutes(server: FastifyInstance, app: App) {
  // --------------------------------------------------------------------- wiki
  server.get("/api/wiki/kinds", async req => kindList(await formatScope(app, req, "wiki.view"), (req.query as { templates?: string }).templates === "1"));
  server.get("/api/wiki/:space", async (req) => dbRead(async () => {
    const space = (req.params as { space: string }).space;
    await syncWiki(app, space);
    // An original that only grew (a chat with new lines) is not a change for the page: left out here, counted in upkeep.appendOnly.
    const staleList = (await staleDetailFor(app, space, who(req)))
      .map((p) => ({ slug: p.slug, sources: p.sources.filter((s) => s.deleted || !APPEND_ONLY.has(s.kind)) }))
      .filter((p) => p.sources.length);
    const aliases = (await all<{ alias: string }>(app.db, "select alias from page_aliases where space_id = ?", space)).map((r) => r.alias);
    // stale: how many pages cite an original that changed; stalePages: which ones and what changed; upkeep: what checks itself.
    return {
      nav: await wikiNav(app, space, who(req)),
      pages: await listPages(app, space, who(req)),
      aliases,
      stale: staleList.length,
      stalePages: staleList,
      upkeep: await upkeepStatus(app, space),
    };
  }));
  server.get("/api/wiki/:space/shelved", async req => dbRead(() =>
    listShelved(app, who(req), (req.params as { space: string }).space)));
  server.post("/api/wiki/:space/shelve", async req => {
    const b = q(z.object({ slugs: z.array(z.string()).min(1).max(300), why: z.string().trim().min(1), dryRun: z.boolean().optional() }), req.body);
    return changeShelf(app, who(req), (req.params as { space: string }).space, b);
  });
  server.post("/api/wiki/:space/unshelve", async req => {
    const b = q(z.object({ slugs: z.array(z.string()).min(1) }), req.body);
    return changeShelf(app, who(req), (req.params as { space: string }).space, b);
  });
  server.get("/api/wiki/:space/page/*", async (req) => dbRead(async () => {
    const { space, "*": slug } = req.params as { space: string; "*": string };
    const v = (req.query as { version?: string }).version;
    const page = await openWikiPage(app, who(req), space, slug);
    const view = (text: string) => visibleAddresses(app, text, [who(req)]);
    if (v) {
      const version = await pageVersion(app, space, slug, v);
      return { ...version, body: await view(version.body), diff: version.diff && await view(version.diff) };
    }
    const body = await view(page.body);
    // What the checker found when the page was last written (wiki/verify.ts), and — for those who may
    // review the space — what the page leaves open (wiki/questions.ts).
    const { pageChecks } = await import("../verify.ts");
    const reviewer = await can(app, who(req), "wiki.review.view", space);
    const qs = await import("../questions.ts");
    const questions = !reviewer ? undefined : await can(app, who(req), "wiki.write", space)
      ? await qs.listQuestions(app, { spaceId: space, page: page.slug }) : (await qs.reviewQuestions(app, space, who(req), { page: page.slug })).questions;
    const audit = await isOwner(app, who(req)) ? await one(app.db, "select at, verdict from quality_audits where space_id = ? and target = ? order by at desc limit 1", space, page.slug) : undefined;
    const context = await pageContext(app, space, page.slug, { history: true, viewer: who(req) });
    const notice = context.sources.some(s => s.stale) ? await checkOnUse(app, page) : undefined;
    return { ...page, body, ...(body !== page.body && { revision: undefined }), context, checks: await pageChecks(app, space, page.slug), audit, ...(questions ? { questions } : {}), ...(notice && { notice }) };
  }));
  // Open questions of a space's pages (wiki/questions.ts): the list, answering one, dropping one,
  // having an agent look into the ones nobody has, and putting existing pages through the checks again.
  server.get("/api/wiki/:space/questions", async (req) => dbRead(async () => {
    const space = (req.params as { space: string }).space;
    const { questionWindow } = await import("../questions.ts");
    const args = q(z.object({
      status: z.enum(["unsettled", "lapsed"]).default("unsettled"),
      q: z.string().trim().max(160).default(""),
      limit: z.coerce.number().int().min(0).max(500).default(500),
      offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    }), req.query ?? {});
    const titles = new Map(args.limit || args.q ? (await listPages(app, space, who(req))).map(p => [p.slug, p.title]) : []);
    const term = args.q.normalize("NFKC").toLowerCase();
    const result = await questionWindow(app, space, who(req), {
      offset: args.offset, limit: args.limit, lapsed: args.status === "lapsed",
      matches: term ? row => [row.question, row.page, titles.get(row.page)].some(s => s?.normalize("NFKC").toLowerCase().includes(term)) : undefined,
    });
    return { ...result, questions: result.questions.map(item => ({ ...item, pageTitle: titles.get(item.page) ?? item.page })) };
  }));
  server.post("/api/wiki/:space/questions/:id/answer", async (req) => {
    const { space, id } = req.params as { space: string; id: string };
    const b = q(z.object({ answer: z.string().min(1).max(4000) }), req.body);
    const qs = await import("../questions.ts");
    const item = await qs.getQuestion(app, id);
    if (!item || item.spaceId !== space) throw new HttpError(404, "没有这个未决问题");
    const { writeAnswers } = await import("../verify.ts");
    return { writeRuns: await writeAnswers(app, space, [{ id, answer: b.answer }], who(req)) };
  });
  server.post("/api/wiki/:space/questions/:id/drop", async (req) => {
    const { space, id } = req.params as { space: string; id: string };
    const b = q(z.object({ note: z.string().max(1000).optional() }), req.body ?? {});
    const qs = await import("../questions.ts");
    const item = await qs.getQuestion(app, id);
    if (!item || item.spaceId !== space) throw new HttpError(404, "没有这个未决问题");
    return qs.updateQuestion(app, id, { status: "dropped", note: b.note ?? "本人说不用管" });
  });
  server.post("/api/wiki/:space/questions/:id/reopen", async (req) => {
    const { space, id } = req.params as { space: string; id: string };
    const qs = await import("../questions.ts");
    const item = await qs.getQuestion(app, id);
    if (!item || item.spaceId !== space || item.status !== "lapsed") throw new HttpError(404, "没有这条过期问题");
    return qs.reopenQuestion(app, id);
  });
  server.post("/api/wiki/:space/questions/resolve", async (req) => {
    const space = (req.params as { space: string }).space;
    return (await import("../verify.ts")).queueResolve(app, space, { userId: who(req) });
  });
  server.post("/api/wiki/:space/recheck", async (req) => {
    const space = (req.params as { space: string }).space;
    const b = q(z.object({ limit: z.number().int().min(1).max(50).optional() }), req.body ?? {});
    return (await import("../verify.ts")).recheckPages(app, space, { limit: b.limit, userId: who(req) });
  });
  server.get("/api/wiki/:space/coverage", async (req) => {
    const space = (req.params as { space: string }).space;
    const reader = await coverageFor(app, space, who(req));
    if (!reader) throw new HttpError(403, "不能查看这个空间的材料");
    return { ...await reader.totals(), uncovered: await reader.uncovered(20), perSpace: app.config.wiki.coverage.perSpace };
  });
  server.post("/api/wiki/:space/coverage/run", async (req) => {
    return runCoverage(app, { spaceId: (req.params as { space: string }).space, userId: who(req) });
  });
  server.get("/api/wiki/:space/corrections", async (req) => {
    const space = (req.params as { space: string }).space;
    return (await import("../corrections.ts")).listCorrections(app, space);
  });
  server.post("/api/wiki/:space/corrections", async (req) => {
    const space = (req.params as { space: string }).space;
    const { correctionInput, createCorrection } = await import("../corrections.ts");
    const b = q(correctionInput, req.body);
    await requireEditable(app, who(req), space, b.slug);
    return createCorrection(app, space, b, { userId: who(req) });
  });
  server.put("/api/wiki/:space/asks/*", async (req) => {
    const { space, "*": slug } = req.params as { space: string; "*": string };
    const b = q(z.object({ asks: z.array(z.string()), base: z.string().optional() }), req.body);
    await requireEditable(app, who(req), space, slug);
    const before = await openPage(app, who(req), space, slug);
    const saved = await replacePageAsks(app, space, slug, b.asks, undefined, b.base ?? before.revision);
    await audit(app, who(req), "wiki.asks", saved.id, { before: (before.meta.asks ?? []).length, after: (saved.meta.asks ?? []).length });
    return { asks: saved.meta.asks ?? [], ...(b.base ? { revision: saved.revision } : {}) };
  });
  server.put("/api/wiki/:space/page/*", async (req) => {
    const { space, "*": slug } = req.params as { space: string; "*": string };
    const b = q(z.object({ base: z.string().min(1).max(100).nullable().optional(), title: z.string(), summary: z.string().optional(), kind: z.string().optional(), body: z.string(), asks: z.array(z.string()).optional(), replaceAsks: z.boolean().optional() }), req.body);
    await requireEditable(app, who(req), space, slug);
    const kind = b.kind ?? (pageExists(app, space, slug) ? (await openPage(app, who(req), space, slug)).meta.kind : undefined);
    const body = await evidenceText(app, b.body, { readers: [who(req)] });
    const issues = await checkKind(app, space, who(req), kind, { slug, title: b.title, body });
    if (issues.length) throw new HttpError(400, issues.map(i => i.text).join("\n"));
    if (body !== b.body || body.includes("src:fed_")) {
      const live = await citeIssues(app, space, body, { userId: who(req), spaces: null }, body === b.body);
      if (live.length) throw new HttpError(400, live.map(i => i.text).join("\n"));
    }
    return writePage(app, space, slug, { meta: { title: b.title, summary: b.summary, kind, asks: b.asks }, body: b.body }, { base: b.base, userId: who(req), actor: "user", replaceAsks: b.replaceAsks });
  });
  server.delete("/api/wiki/:space/page/*", async (req) => {
    const { space, "*": slug } = req.params as { space: string; "*": string };
    await deletePage(app, space, slug);
    return { ok: true };
  });
  server.post("/api/wiki/:space/plan", async (req) => {
    const space = (req.params as { space: string }).space;
    const b = q(z.object({ focus: z.string().optional(), autoWrite: z.boolean().default(true), branches: branchSelection.optional() }), req.body);
    return generateWiki(app, { spaceId: space, ...b, userId: who(req) });
  });
  server.get("/api/wiki/:space/planning", async (req) => {
    const space = (req.params as { space: string }).space;
    const { run } = q(z.object({ run: z.string().min(1).optional() }), req.query);
    return planningReview(app, who(req), space, run);
  });
  server.get("/api/wiki/:space/planning/branches", async (req) => {
    const space = (req.params as { space: string }).space;
    const query = q(z.object({ under: branchId.optional(), after: z.string().min(1).max(80).optional() }), req.query);
    return planningBranches(app, who(req), space, space, query);
  });
  server.post("/api/wiki/:space/planning/write", async (req) => {
    const space = (req.params as { space: string }).space;
    return writeSelection(app, who(req), space, q(selectionSchema, req.body));
  });
  server.post("/api/wiki/:space/write", async (req) => {
    const space = (req.params as { space: string }).space;
    const b = q(
      z.object({ slug: z.string(), title: z.string(), kind: z.string().default("guide"), question: z.string(), outline: z.string().default(""), entry_points: z.array(z.string()).default([]), instructions: z.string().optional() }),
      req.body,
    );
    await requireEditable(app, who(req), space, b.slug);
    const brief: PageBrief = { slug: b.slug, title: b.title, kind: b.kind, question: b.question, outline: b.outline, entry_points: b.entry_points };
    return createRun(app, { kind: "wiki-write", spaceId: space, userId: who(req), title: `写作：${b.title}`, input: { brief, instructions: b.instructions } });
  });
  server.post("/api/wiki/:space/lint", async (req) => {
    const space = (req.params as { space: string }).space;
    const b = q(z.object({ pages: z.array(z.string()).optional() }), req.body ?? {});
    return createRun(app, { kind: "wiki-lint", spaceId: space, userId: who(req), title: b.pages?.length ? `检查 ${b.pages.length} 页` : "检查受影响页面", input: b.pages?.length ? { pages: b.pages } : {} });
  });
  // Move or rename pages / folders (a folder: from and to end in "/"); old paths keep opening the page.
  server.post("/api/wiki/:space/move", async (req) => {
    const space = (req.params as { space: string }).space;
    if (!await canWrite(app, who(req), space)) throw new HttpError(403, `不能修改空间 ${space} 的 Wiki`);
    const b = q(z.object({ moves: z.array(z.object({ from: z.string(), to: z.string() })).min(1).max(300) }), req.body);
    const r = await movePages(app, space, b.moves, { actor: "user", userId: who(req) });
    return { moved: r.moved, linksFixed: r.linksFixed, sections: r.sections };
  });
  server.get("/api/wiki/:space/organization", async req => dbRead(() =>
    organizationReview(app, (req.params as { space: string }).space, who(req), q(organizationQuery, req.query))));
  // Sort pages into folders: a run of the wiki-organizer role.
  server.post("/api/wiki/:space/organize", async (req) => {
    const space = (req.params as { space: string }).space;
    if (!await canWrite(app, who(req), space)) throw new HttpError(403, `不能修改空间 ${space} 的 Wiki`);
    const { base, focus } = q(organizationInput, req.body ?? {});
    if (base && (await inspectOrganization(app, space)).base !== base) throw new HttpError(409, "提纲或页面有变化，请按最新预览整理");
    if (await organizing(app, space)) throw new HttpError(409, "已有整理目录的运行在进行");
    return createRun(app, { kind: "wiki-organize", spaceId: space, title: "整理 Wiki 目录", userId: who(req), input: { base, focus } });
  });
  server.get("/api/graph", async (req) => {
    const o = q(z.object({ space: z.string().optional() }), req.query);
    const own = await privateFilter(app, who(req), "pages");
    const nodes = await all<{ id: string; title: string; space_id: string; kind: string }>(app.db, `select id, title, space_id, kind from pages where ${own.sql}${o.space ? " and space_id = ?" : ""}`, ...own.params, ...(o.space ? [o.space] : []));
    const ids = new Set(nodes.map((n) => n.id));
    const edges = (await all<{ from_id: string; to_id: string }>(app.db, "select from_id, to_id from page_links")).filter((e) => ids.has(e.from_id) && ids.has(e.to_id));
    return { nodes, edges };
  });
}
