import { z } from "zod";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { materialReadScope, wikiSpace } from "../../../kernel/tools/turn.ts";
import { HttpError } from "../../../core/util.ts";
import { getRun, setRunOutput } from "../../../kernel/agent/run/runs.ts";
import { submitProposal } from "../../../kernel/proposals/service.ts";
import { visibleRefText } from "../../sources/tools/resolve.ts";
import { materialCoverage } from "../reader.ts";
import { sectionResults } from "../outline/browse.ts";
import { contentKinds } from "../outline/contents.ts";
import { outlineSets } from "../outline/templates.ts";
import { takeGate } from "../outline/gate.ts";
import { previewSection } from "../outline/inspection.ts";
import { sectionCounts } from "../outline/pages.ts";
import { OUTLINE_KIND, outlineSchema, sectionIdSchema, sectionEdit, sectionPatch } from "../outline/schema.ts";
import { searchProblem } from "../outline/search.ts";
import { editableOutline, listSections, saveSection, sectionBase, serializeSection } from "../outline/sections.ts";

// 目录提纲的工具（docs/v2/context/wiki-outline.md）：规划角色交提纲提议，对话里看栏目、改栏目，判断一页该不该单独成页。
const def = moduleDef("wiki");

export function registerWikiOutlineTools() {
  def({
    name: "submit_outline",
    description: "提交目录提纲的提议（只在任务要求交提纲的规划里使用）：首次起草填 sections，修改现有提纲只交 edits。由能管这个空间的人决定，采纳后才写进空间。contents 能列的有 " + contentKinds() + "。",
    write: true,
    schema: outlineSchema.omit({ space: true }),
    handler: async (ctx, a) => {
      const me = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
      if (me?.kind !== "wiki-plan") throw new HttpError(400, "submit_outline 只在规划目录提纲的运行里用");
      const space = await wikiSpace(ctx, me.spaceId);
      if (typeof me.input.outlineBase === "string") {
        const current = editableOutline(ctx.app, space, me.input.outlineBase);
        if (current.sections.length && !a.edits) throw new HttpError(400, "调整已有提纲请交 edits，未列的栏目会保留");
      }
      const p = await submitProposal(ctx.app, { userId: ctx.userId, runId: me.id }, { kind: OUTLINE_KIND, input: { ...a, space } });
      await setRunOutput(ctx.app, me.id, { outline: p.ref.id });
      return `已提交目录提纲的提议（${a.edits?.length ?? a.sections!.length} 个栏目），等人决定。这次规划到这里结束，不用再写页面。`;
    },
  });

  def({
    name: "list_wiki_sections",
    write: false,
    description: "看空间目录提纲里的栏目：回答什么、收什么、不收什么、多少页；传 section 看一个栏目的全文，包括页面模板。改栏目之前先看。另可用 coverage 按材料目录核对本空间 Wiki 引过哪些原件。",
    schema: z.object({ space: z.string().optional(), section: sectionIdSchema.optional().describe("栏目 id，看这一个的全文"),
      query: z.string().trim().min(1).max(200).optional().describe("按栏目名、路径、用途、问法或用户筛选，匹配整个提纲"),
      coverage: z.enum(["branches", "uncited", "sources", "unread", "changed"]).optional().describe("材料覆盖情况。branches 列下一级目录，unread 续查未读和打开后已变的原件，changed 只查已变，uncited 列分支内未引用原件，sources 列全部原件。传 after 翻页"),
      source_space: z.string().min(1).optional().describe("coverage 的材料空间，默认与目标 Wiki 的 space 相同"),
      under: z.string().min(1).max(64).optional().describe("coverage 返回的分支编号，省略从根目录看"),
      template: z.string().min(1).max(600).optional().describe("只看可用模板，* 表示全部。看一个栏目全文时传它所属的模板键"),
      preview: sectionPatch.optional().describe("传要改的字段，按已有页面试算差异和依据，传空对象看当前缺项"),
      after: z.string().min(1).max(500).optional().describe("上次列出或预览返回的下一批起点，保持查询条件") }),
    handler: async (ctx, a) => {
      const id = await wikiSpace(ctx, a.space);
      if (a.coverage) {
        if (a.section || a.query || a.template || a.preview || ctx.view) throw new HttpError(400, "材料覆盖查询不能和栏目、模板、预览或回放一起使用");
        const source = a.source_space ?? id, scope = materialReadScope(ctx);
        const selected = ctx.plugin ? await (await import("../../../kernel/modules/plugins/registry.ts")).pluginSourceSpaces(ctx.app, ctx.plugin, ctx.userId) : null;
        if (ctx.role === "guest" || ctx.role === "gatekeeper" || ctx.tools && !ctx.tools.has("read_source")
          || scope && !scope.includes(source) || selected && !selected.includes(source))
          throw new HttpError(403, "本次任务不能查看这个空间的原件");
        return visibleRefText(ctx, await materialCoverage(ctx.app, readersFor(ctx), source, id, { ...a, coverage: a.coverage }));
      }
      if (a.under || a.source_space) throw new HttpError(400, "查材料请指定 coverage");
      if (a.template) {
        if (a.preview || ctx.view) throw new HttpError(400, "预览和回放不能查看模板");
        const sets = outlineSets().filter(set => a.template === "*" || set.key === a.template);
        if (a.section) {
          const s = a.template !== "*" && sets[0]?.sections.find(s => s.id === a.section);
          if (!s) throw new HttpError(404, "请给出确切的模板键和栏目 id");
          return serializeSection(s);
        }
        return sectionResults(sets.flatMap(({ name, key, sections }) => sections.map(section => ({ section, template: { name, key } }))), a, new Map());
      }
      const sections = listSections(ctx.app, id);
      if (a.preview) {
        if (ctx.view) throw new HttpError(400, "回放不能预览当前栏目");
        if (!a.section) throw new HttpError(400, "预览时要给出栏目 id");
        return JSON.stringify(await previewSection({ app: ctx.app, spaces: [id], readers: readersFor(ctx) }, id, a.section, a.preview, a.after));
      }
      if (!sections.length) return "这个空间还没有目录提纲。";
      if (a.section) {
        const s = sections.find(s => s.id === a.section);
        if (!s) throw new HttpError(404, `没有栏目 ${a.section}，请用 query 查找`);
        // 手改的文件里种类写错了，那几条不起作用，也没有别处会说。
        const wrong = searchProblem(s.search);
        return `栏目 ${s.id}，修订 ${sectionBase(s)}\n${wrong && `（${wrong}，写错的不起作用。）\n`}${serializeSection(s)}`;
      }
      const counts = await sectionCounts(ctx.app, id);
      return sectionResults(sections.map(section => ({ section })), a, counts);
    },
  });

  def({
    name: "save_wiki_section",
    description: "改目录提纲里的一个栏目，或者加一个。只写要改的字段，其余保持原样；对方在对话里说要改哪个栏目、加什么规定时用。已经写好的页面不会跟着改。contents 能列的有 " + contentKinds() + "。",
    write: true,
    schema: sectionEdit.extend({ space: z.string().optional(), id: sectionIdSchema.describe("栏目 id；没有这个 id 就是新加，要写全 name、answers、when、folder，另给 body 或 templateFrom") }),
    handler: async (ctx, { space, id, base, ...patch }) => {
      const spaceId = await wikiSpace(ctx, space), s = await saveSection(ctx.app, spaceId, id, patch, ctx.userId, base);
      return `已保存空间 ${spaceId} 的栏目 ${s.id}「${s.name}」，之后规划和写作照新的来。`;
    },
  });

  def({
    name: "submit_page_gate",
    description: "交“这一页该不该单独成页”的结论（只在判断整页时用）。merge 和 drop 要写理由并照抄依据的原话，抄不出就交 keep。",
    write: true,
    schema: z.object({
      slug: z.string().optional().describe("判的是哪一页；任务里只有一页时不用写"),
      verdict: z.enum(["keep", "merge", "drop"]).describe("keep 该有这一页；merge 并进已有的页；drop 不该有"),
      page: z.string().optional().describe("merge 时写：并进哪一页的路径"),
      reason: z.string().trim().max(500).describe("一两句话：违反栏目说明的哪一条，或者和哪一页重复；keep 写谁会来找它"),
      quote: z.string().trim().max(500).default("").describe("依据的原话，照抄栏目说明、要并进的那一页或这一页里的句子；keep 不用写"),
    }),
    handler: async (ctx, a) => {
      const me = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
      if (me?.status !== "running" || ctx.role !== "wiki-gate") throw new HttpError(400, "submit_page_gate 只在判断一页该不该单独成页时用");
      const gate = await takeGate(ctx.app, me, a);
      return gate.verdict === "keep" ? "已记下：单独成页。" : gate.verdict === "merge" ? `已记下：并进 ${gate.page}。` : "已记下：不单独成页。";
    },
  });
}
