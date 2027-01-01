import { z } from "zod";
import { def } from "../../../kernel/tools/registry.ts";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { materialReadScope } from "../../../kernel/tools/turn.ts";
import { requireReadable } from "../../../kernel/identity/visibility.ts";
import { getSource, sourceText } from "../store.ts";
import { bringIn } from "../filter/intake.ts";
import { inScope, writeSpace } from "../../../kernel/tools/scope.ts";
import { HttpError } from "../../../core/util.ts";
import { resolveSource } from "./resolve.ts";
import { bringText, importUrl } from "../import.ts";

export function registerSourceNoteTools() {
  def({
    name: "describe_source",
    description: "为图片（或扫描件）材料补充文字：画面内容、图中文字（OCR）、要点。补充后可以被检索和引用。先用 read_source 拿到原始文件路径并用你的图片工具查看。",
    write: true,
    schema: z.object({ source: z.string(), description: z.string().describe("Markdown：先一句话概括，再写图中文字和细节") }),
    handler: async (ctx, a) => {
      const id = await resolveSource(ctx, a.source);
      await requireReadable(ctx.app, ctx.userId, id);
      const s = await getSource(ctx.app, id);
      await inScope(ctx, s.spaceId, "材料", "sources.edit");
      if (s.kind !== "image") throw new HttpError(400, "只能为图片材料补充描述");
      const head = (await sourceText(ctx.app, id)).split("\n")[0];
      await bringIn(ctx.app, { spaceId: s.spaceId, kind: s.kind, uri: s.uri, title: s.title, mime: s.mime, meta: { ...s.meta, describedAt: new Date().toISOString() }, text: `${head}\n\n${a.description.trim()}` }, { userId: ctx.userId });
      return `已为 ${s.uri} 补充描述`;
    },
  });

  def({
    name: "save_note",
    description: "把用户明确要求保存的内容存为材料（笔记），之后可检索和引用。",
    write: true,
    writes: { output: "work-file", kind: "document", label: "工作文件", text: a => a.text, target: () => "" },
    schema: z.object({ title: z.string().optional(), text: z.string(), space: z.string().optional() }),
    handler: async (ctx, a) => {
      const r = await bringText(ctx.app, await writeSpace(ctx, a.space, "sources.edit"), { title: a.title, text: a.text }, { userId: ctx.userId });
      return `已保存为材料 ${r.id}`;
    },
  });
}

export function registerSourceImportTools() {
  def({
    name: "move_file",
    description:
      "把工作文件挪到别的路径或空间（按“数据相关的工作文件放哪”整理散落的文件时用）：id 不变，src: 引用照样能打开。source 是 src:<id> 或 id；path 新路径（不给就不改路径）；space 目标空间（不给就不换空间）；why 一句为什么挪。",
    write: true,
    schema: z.object({ source: z.string().min(2), path: z.string().trim().min(1).max(200).optional(), space: z.string().optional(), why: z.string().trim().min(2).max(200) }),
    handler: async (ctx, a) => {
      const id = a.source.replace(/^src:/, "").split("#")[0];
      const s = await getSource(ctx.app, id);
      if (s.kind !== "work") throw new HttpError(400, "只能挪工作文件");
      const from = await writeSpace(ctx, s.spaceId, "sources.edit");
      const to = await writeSpace(ctx, a.space ?? s.spaceId, "sources.edit");
      if (!a.path && to === from) throw new HttpError(400, "给 path 或 space：没有要改的");
      const { moveWorkFile, requireOpenWork, workUri } = await import("../work.ts");
      // Not out of a subclass that is off, nor into one (src/kernel/modules/context-classes.ts).
      await requireOpenWork(ctx.app, s.uri);
      if (a.path) await requireOpenWork(ctx.app, workUri(a.path));
      const r = await moveWorkFile(ctx.app, id, to, a.why, "manual", a.path,
        { readers: readersFor(ctx), evidenceSpaces: materialReadScope(ctx) });
      return `已挪到空间 ${r.spaceId} 的 ${r.uri.replace(/^work\//, "")}（src:${r.id}）`;
    },
  });

  def({
    name: "import_url",
    description:
      "抓取网页或飞书文档并保存为材料。飞书文档会跟着导入它链接的文档和知识库子页面：depth 是从这篇算起的层数（默认按设置，通常 2；0 = 只要这篇），一次最多导入的篇数由设置限定。要整个知识库或很大的目录用 lark_wiki_crawl。",
    write: true,
    schema: z.object({ url: z.string().url(), space: z.string().optional(), depth: z.number().int().min(0).max(5).optional() }),
    handler: async (ctx, a) => {
      const r = await importUrl(ctx.app, await writeSpace(ctx, a.space, "sources.edit"), a.url, { depth: a.depth, user: ctx.userId });
      const linked = r.related?.length ? `；链接的文档新增或更新 ${r.related.length} 篇：${r.related.join("、")}` : "";
      const missing = r.missing?.length ? `；读不到 ${r.missing.length} 篇：${r.missing.map((m) => m.title || m.url).join("、")}` : "";
      return `已保存材料 ${r.id}（${r.status}）${linked}${missing}`;
    },
  });
}
