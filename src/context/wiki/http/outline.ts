import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { openSection } from "../outline/open.ts";
import { fieldFilters } from "../outline/values.ts";
import { editDefinition, wikiDocument, wikiRecords } from "../records/catalog.ts";
import { dbRead } from "../../../core/db.ts";
import { listSpaces } from "../../../core/spaces.ts";
import { planKinds } from "../../search/plan/change.ts";
import { spacesWithCapability } from "../../../kernel/identity/capabilities.ts";
import { contentList, contentLists } from "../../../kernel/modules/content-lists.ts";
import { filePages, filingChange, filingQuery, filingReview } from "../outline/filing.ts";
import { q, who } from "../../../kernel/http/request.ts";
import { generateWiki } from "../generate.ts";
import { publishHeld } from "../outline/gate.ts";
import { sectionCounts } from "../outline/pages.ts";
import { previewSection } from "../outline/inspection.ts";
import { sectionEdit, sectionIdSchema, sectionPatch } from "../outline/schema.ts";
import { samplesOfAsk } from "../outline/samples.ts";
import { deleteSection, listSections, orderSections, readOutline, saveSection, sectionBase } from "../outline/sections.ts";
import { outlineProgress } from "../outline/progress.ts";
import { startSweep } from "../outline/sweep.ts";
import { addTemplateSections, applyOutlineSet, outlineSets } from "../outline/templates.ts";

/** 目录提纲（docs/v2/context/wiki-outline.md）：栏目的读、存、删、排序，从内置模板开始，按现有页面整理。 */
export function registerWikiOutlineRoutes(server: FastifyInstance, app: App) {
  server.get("/api/wiki/outlines", async () => outlineSets().map(set => ({
    ...set, sections: set.sections.map(s => ({ ...s, base: sectionBase(s) })),
  })));
  // 栏目里能列哪些现查的内容，各能按什么条件挑。关着的也给出来，写过的栏目还认得出名字。
  server.get("/api/wiki/contents", async () => [...contentLists()].map(([kind, { label, statuses, under, hint }]) =>
    ({ kind, label, statuses, under: under?.needed, hint, ...(!contentList(kind) && { off: true }) })));
  // 在一栏里怎么查，能分别说的各类内容。
  server.get("/api/wiki/search-kinds", async () => planKinds().map(({ name, label, in: of }) => ({ name, label, in: of })));
  // 群、规则和流程里选先看哪一栏时列的：他看得到的空间各有哪些栏目。
  server.get("/api/wiki/sections", async req => dbRead(async () => {
    const visible = await spacesWithCapability(app, who(req), "wiki.view");
    return (await listSpaces(app)).filter(s => !visible || visible.includes(s.id))
      .flatMap(s => listSections(app, s.id).map(x => ({ ref: `${s.id}/${x.id}`, space: s.name, name: x.name })));
  }));
  // 样张写完的那个提问里，要看的是哪几页（提问卡片用）。
  server.get("/api/wiki/outline-samples", async (req) => samplesOfAsk(app, q(z.object({ ask: z.string().min(1) }), req.query).ask, who(req)));
  server.get("/api/wiki/:space/records", async req => {
    const { space } = q(z.object({ space: z.string() }), req.params);
    return dbRead(() => wikiRecords(app, who(req), space));
  });
  const record = z.object({ space: z.string(), kind: z.enum(["definitions", "profiles", "lines"]), tag: z.string() });
  server.get("/api/wiki/:space/records/:kind/:tag", async req => {
    const { space, kind, tag } = q(record, req.params);
    return dbRead(() => wikiDocument(app, who(req), space, kind, tag));
  });
  server.put("/api/wiki/:space/records/definitions/:tag", async req => {
    const { space, tag } = q(record.omit({ kind: true }), req.params);
    const edit = q(z.object({ base: z.string().min(1), revision: z.string().nullable(), body: z.string().refine(b => !!b.trim()) }).strict(), req.body);
    return editDefinition(app, who(req), space, tag, edit);
  });
  server.get("/api/wiki/:space/sections", async (req) => {
    const { space } = req.params as { space: string };
    const { view } = q(z.object({ view: z.enum(["summary", "full"]).optional() }), req.query);
    const { sections, problems } = readOutline(app, space);
    // problems：直接改文件改坏了的栏目，规划和写作时不算在内。progress：起草、样张里还没完的那一步。
    const progress = await outlineProgress(app, space, who(req));
    // 普通阅读只需要栏目数和进度，空 Wiki 再列几个名字。打开提纲才逐页统计、取完整模板。
    if (view === "summary") return { count: sections.length, names: sections.slice(0, 6).map(s => s.name), problemCount: problems.length, ...(progress && { progress }) };
    const counts = await sectionCounts(app, space);
    return { sections: sections.map(s => ({ ...s, base: sectionBase(s), pages: counts.get(s.id) ?? 0 })), problems, ...(progress && { progress }) };
  });
  server.get("/api/wiki/:space/sections/filing", async req => dbRead(() =>
    filingReview(app, (req.params as { space: string }).space, who(req), q(filingQuery, req.query))));
  server.post("/api/wiki/:space/sections/filing", async req =>
    filePages(app, (req.params as { space: string }).space, who(req), q(filingChange, req.body)));
  // 打开一栏。fields 是 JSON，写法和 list_pages 的一样。
  server.get("/api/wiki/:space/sections/:id/open", async req => {
    const { space, id } = req.params as { space: string; id: string };
    const { fields } = q(z.object({ fields: z.string().max(4000).transform((s, ctx) => {
      try { return JSON.parse(s) as unknown; } catch { ctx.addIssue({ code: "custom", message: "fields 要写成 JSON" }); return z.NEVER; }
    }).pipe(fieldFilters).optional() }), req.query);
    return dbRead(() => openSection(app, who(req), space, id, fields));
  });
  server.post("/api/wiki/:space/sections/:id/preview", async req => {
    const { space, id } = req.params as { space: string; id: string };
    const { patch, after } = q(z.strictObject({ patch: sectionPatch, after: z.string().min(1).max(500).optional() }), req.body);
    return previewSection({ app, readers: [who(req)], spaces: [space] }, space, id, patch, after);
  });
  server.put("/api/wiki/:space/sections/:id", async (req) => {
    const { space, id } = req.params as { space: string; id: string };
    const { base, ...patch } = q(sectionEdit, req.body);
    return saveSection(app, space, id, patch, who(req), base);
  });
  server.delete("/api/wiki/:space/sections/:id", async (req) => {
    const { space, id } = req.params as { space: string; id: string };
    await deleteSection(app, space, id, who(req));
    return { ok: true };
  });
  server.post("/api/wiki/:space/sections/order", async (req) => {
    const { space } = req.params as { space: string };
    return orderSections(app, space, q(z.object({ ids: z.array(z.string()) }), req.body).ids, who(req));
  });
  server.post("/api/wiki/:space/sections/template", async (req) => {
    const { space } = req.params as { space: string };
    const body = q(z.union([
      z.strictObject({ name: z.string() }),
      z.strictObject({ picks: z.array(z.strictObject({
        key: z.string().min(1).max(600), id: sectionIdSchema, base: z.string().regex(/^[a-f0-9]{64}$/),
      })).min(1) }),
    ]), req.body);
    return "name" in body ? applyOutlineSet(app, space, body.name, who(req)) : addTemplateSections(app, space, body.picks, who(req));
  });
  // 按现有页面整理出一份提纲提议：起一次只交提纲的规划。
  server.post("/api/wiki/:space/sections/derive", async (req) => {
    const { space } = req.params as { space: string };
    const { focus } = q(z.strictObject({ focus: z.string().trim().max(2000).optional() }), req.body ?? {});
    return generateWiki(app, { spaceId: space, focus, outline: true, userId: who(req) });
  });
  // 找出不必单独成页的：已发布的页分批判一遍，结果是这次运行里的清单。
  server.post("/api/wiki/:space/gate", async (req) => startSweep(app, (req.params as { space: string }).space, who(req)));
  // “还是发布”：判了不单独成页的草稿接着核对、发布。
  server.post("/api/wiki/:space/drafts/:run/publish", async (req) => {
    const { space, run } = req.params as { space: string; run: string };
    return publishHeld(app, space, run, who(req));
  });
}
