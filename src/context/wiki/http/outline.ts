import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { q, who } from "../../../kernel/http/request.ts";
import { generateWiki } from "../generate.ts";
import { publishHeld } from "../outline/gate.ts";
import { sectionCounts } from "../outline/pages.ts";
import { previewSection } from "../outline/inspection.ts";
import { sectionEdit, sectionPatch } from "../outline/schema.ts";
import { samplesOfAsk } from "../outline/samples.ts";
import { deleteSection, orderSections, readOutline, saveSection, sectionBase } from "../outline/sections.ts";
import { outlineProgress } from "../outline/progress.ts";
import { startSweep } from "../outline/sweep.ts";
import { applyOutlineSet, outlineSets } from "../outline/templates.ts";

/** 收录提纲（docs/v2/context/wiki-outline.md）：栏目的读、存、删、排序，从内置模板开始，按现有页面整理。 */
export function registerWikiOutlineRoutes(server: FastifyInstance, app: App) {
  server.get("/api/wiki/outlines", async () => outlineSets());
  // 样张写完的那个提问里，要看的是哪几页（提问卡片用）。
  server.get("/api/wiki/outline-samples", async (req) => samplesOfAsk(app, q(z.object({ ask: z.string().min(1) }), req.query).ask, who(req)));
  server.get("/api/wiki/:space/sections", async (req) => {
    const { space } = req.params as { space: string };
    const { sections, problems } = readOutline(app, space), counts = await sectionCounts(app, space);
    // problems：直接改文件改坏了的栏目，规划和写作时不算在内。progress：起草、样张里还没完的那一步。
    const progress = await outlineProgress(app, space, who(req));
    return { sections: sections.map(s => ({ ...s, base: sectionBase(s), pages: counts.get(s.id) ?? 0 })), problems, ...(progress && { progress }) };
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
    return applyOutlineSet(app, space, q(z.object({ name: z.string() }), req.body).name, who(req));
  });
  // 按现有页面整理出一份提纲提议：起一次只交提纲的规划。
  server.post("/api/wiki/:space/sections/derive", async (req) => {
    const { space } = req.params as { space: string };
    const { focus } = q(z.object({ focus: z.string().optional() }), req.body ?? {});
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
