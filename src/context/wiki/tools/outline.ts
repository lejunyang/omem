import { z } from "zod";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { wikiSpace } from "../../../kernel/tools/turn.ts";
import { HttpError } from "../../../core/util.ts";
import { getRun, setRunOutput } from "../../../kernel/agent/run/runs.ts";
import { submitProposal } from "../../../kernel/proposals/service.ts";
import { sectionCounts } from "../outline/pages.ts";
import { OUTLINE_KIND, outlineSchema, sectionIdSchema, sectionPatch } from "../outline/schema.ts";
import { listSections, saveSection, serializeSection } from "../outline/sections.ts";

// 收录提纲的工具（docs/v2/context/wiki-outline.md）：规划角色交提纲提议，对话里看栏目、改栏目。
const def = moduleDef("wiki");

export function registerWikiOutlineTools() {
  def({
    name: "submit_outline",
    description: "提交收录提纲的提议（只在任务要求交提纲的规划里使用）：这个空间收哪几类内容、每一类回答什么、写成什么样。由能管这个空间的人决定，采纳后才写进空间。",
    write: true,
    schema: outlineSchema.omit({ space: true }),
    handler: async (ctx, a) => {
      const me = ctx.runId ? getRun(ctx.app, ctx.runId) : null;
      if (me?.kind !== "wiki-plan") throw new HttpError(400, "submit_outline 只在规划收录提纲的运行里用");
      const p = await submitProposal(ctx.app, { userId: ctx.userId, runId: me.id }, { kind: OUTLINE_KIND, input: { ...a, space: wikiSpace(ctx, me.spaceId) } });
      setRunOutput(ctx.app, me.id, { outline: p.ref.id });
      return `已提交收录提纲的提议（${a.sections.length} 个栏目），等人决定。这次规划到这里结束，不用再写页面。`;
    },
  });

  def({
    name: "list_wiki_sections",
    description: "看空间收录提纲里的栏目：回答什么、收什么、不收什么、多少页；传 section 看一个栏目的全文，包括页面模板。改栏目之前先看。",
    schema: z.object({ space: z.string().optional(), section: z.string().optional().describe("栏目 id，看这一个的全文") }),
    handler: (ctx, a) => {
      const id = wikiSpace(ctx, a.space), sections = listSections(ctx.app, id);
      if (!sections.length) return "这个空间还没有收录提纲。";
      if (a.section) {
        const s = sections.find(s => s.id === a.section);
        if (!s) throw new HttpError(404, `没有栏目 ${a.section}：现有 ${sections.map(s => s.id).join("、")}`);
        return `栏目 ${s.id}\n${serializeSection(s)}`;
      }
      const counts = sectionCounts(ctx.app, id);
      return sections.map(s => `- ${s.id}「${s.name}」（${s.folder}/，${counts.get(s.id) ?? 0} 页）\n  回答：${s.answers}${s.collect ? `\n  收：${s.collect}` : ""}${s.skip ? `\n  不收：${s.skip}` : ""}`).join("\n");
    },
  });

  def({
    name: "save_wiki_section",
    description: "改收录提纲里的一个栏目，或者加一个（一份提纲最多六个）。只写要改的字段，其余保持原样；对方在对话里说要改哪个栏目、加什么规定时用。已经写好的页面不会跟着改。",
    write: true,
    schema: sectionPatch.extend({ space: z.string().optional(), id: sectionIdSchema.describe("栏目 id；没有这个 id 就是新加，要写全 name、answers、when、folder 和 body") }),
    handler: (ctx, { space, id, ...patch }) => {
      const spaceId = wikiSpace(ctx, space), s = saveSection(ctx.app, spaceId, id, patch, ctx.userId);
      return `已保存空间 ${spaceId} 的栏目 ${s.id}「${s.name}」，之后规划和写作照新的来。`;
    },
  });
}
