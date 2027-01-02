import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { HttpError, json, truncate } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { space } from "../../../kernel/tools/scope.ts";
import { visibleRefText } from "../../sources/tools/resolve.ts";
import { sectionNamed } from "../outline/asked.ts";
import { contentsText, openContents } from "../outline/contents.ts";
import { sectionPages } from "../outline/pages.ts";
import type { Section } from "../outline/schema.ts";
import { listSections } from "../outline/sections.ts";
import { fieldFilters, fieldsText, filterPages, pageFields } from "../outline/values.ts";
import { buildNav, folderOf, type NavNode } from "../store.ts";
import { listPages, pagesWrittenAfter, type PageSummary } from "./storage.ts";

export const pageListQuery = z.object({
  space: z.string().optional(),
  folder: z.string().optional().describe("只列这个目录（含子目录）里的页面。传空字符串列全库，省略时大库先给目录概况"),
  direct: z.boolean().optional().describe("只列目录直属页面，不填 folder 时只列顶层"),
  detail: z.enum(["compact", "brief", "full"]).optional().describe("compact 只列路径和标题，brief 带 30 字摘要，full 默认带 100 字摘要。三档都保留状态提示"),
  query: z.string().trim().min(1).max(200).optional().describe("按路径、标题、摘要或用户问法筛选。可不指定目录或栏目，直接找深层页面"),
  section: z.string().min(1).max(200).optional().describe("只列归入这个栏目的页面，写栏目名或 id，旧页可能还没有归栏"),
  fields: fieldFilters.optional().describe("按栏目写的字段筛，和 section 一起传，几条都要满足。例如 [{name: '生效日期', from: '2026-12-01'}]。按日期或数字筛时从小到大排"),
  limit: z.number().int().min(1).max(300).optional().describe("每批最多列几页，默认 150，大库概况里的顶层页默认 20"),
  offset: z.number().int().min(0).optional().describe("跳过几页，续查时保留其他条件"),
  folder_offset: z.number().int().min(0).optional().describe("只看全库的目录概况，跳过几个目录。与页面筛选、翻页参数分开使用"),
});
type Query = z.output<typeof pageListQuery>;
const normalize = (s: string) => s.normalize("NFKC").toLowerCase();
const summaryLength = { compact: 0, brief: 30, full: 100 };
const singleLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** 目录与页面各自分页。只在已核权的页面上计算标题、层级和数量。 */
function overview(pages: PageSummary[], sections: ReturnType<typeof listSections>, offset = 0) {
  const children = buildNav(pages, sections);
  const dirs: NavNode[] = [];
  function collect(nodes: NavNode[]) {
    for (const n of nodes) if (n.folder) {
      dirs.push(n);
      collect(n.children);
    }
  }
  collect(children);
  if (!sections.length) dirs.sort((a, b) => a.folder! < b.folder! ? -1 : a.folder! > b.folder! ? 1 : 0);
  const lines = [`顶层 ${children.filter(n => !n.folder).length} 页（不含 index），共 ${dirs.length} 个目录`];
  const shown = dirs.slice(offset, offset + 60);
  for (const d of shown) {
    const path = d.folder!, direct = d.children.filter(n => !n.folder).length;
    const name = (d.slug || d.section) && d.title && d.title !== path.split("/").at(-1) ? `「${truncate(singleLine(d.title), 40)}」` : "";
    lines.push(`${"  ".repeat(path.split("/").length - 1)}${path}/${name} 共 ${d.count} 页${d.count === direct ? "" : `（直接 ${direct}）`}`);
  }
  const next = offset + shown.length;
  if (next < dirs.length) lines.push(`…另有 ${dirs.length - next} 个目录（同一空间传 folder_offset=${next} 只看下一批目录）`);
  if (offset && !shown.length) lines.push("已到目录末尾。");
  return lines.join("\n");
}

function rows(pages: PageSummary[], q: Query, asOf?: string, top = false, said?: (slug: string) => string) {
  if (!pages.length) return "（无）";
  const names = new Map<string, number>();
  for (const p of pages) {
    const title = normalize(singleLine(p.title));
    names.set(title, (names.get(title) ?? 0) + 1);
  }
  const offset = q.offset ?? 0, limit = q.limit ?? (top ? 20 : 150);
  const summary = summaryLength[q.detail ?? "full"];
  const shown = pages.slice(offset, offset + limit).map(p => {
    const same = names.get(normalize(singleLine(p.title))) ?? 0;
    return [
      `- ${p.slug}`, p.title ? `「${singleLine(p.title)}」` : "",
      summary && p.summary ? "：" + truncate(singleLine(p.summary), summary) : "",
      same > 1 && p.title ? `（同名 ${same} 页，按路径区分）` : "",
      said?.(p.slug) ?? "",
      p.staleSources ? `（${p.staleSources} 个引用材料已变化）` : "",
      asOf && p.updatedAt > asOf ? "（提问之后改过，可能泄题）" : "",
    ].join("");
  });
  if (!shown.length) return `已到末尾，共 ${pages.length} 页。`;
  const next = offset + shown.length;
  if (next < pages.length) shown.push(`…还有 ${pages.length - next} 页（${top ? "direct=true，" : ""}offset=${next}）`);
  return shown.join("\n");
}

/** 正在清除内容的页面，标题和正文都不再给人看。 */
export const maskedPages = async (app: App, space: string) => (await all<{ ref: string }>(app.db,
  `select e.ref from erasure_items e join pages p on p.id=e.ref
     where p.space_id=? and e.kind='page' and e.state in ('rewrite','masked')`, space)).map(r => r.ref);

/** 打开一栏时跟在页面后面的现查内容，翻页和筛选时不再重复。没有 contents 的栏目是空的。 */
async function opened(ctx: ToolContext, id: string, q: Query, section?: Section) {
  if (!section?.contents || q.offset || q.query || q.fields) return "";
  const text = contentsText(ctx.app, await openContents({ app: ctx.app, readers: readersFor(ctx), spaces: ctx.spaces, tools: ctx.tools }, id, section));
  return text && `\n\n这一栏另外现查出来的：\n\n${await visibleRefText(ctx, text)}`;
}

export async function listWikiPages(ctx: ToolContext, q: Query) {
  if (ctx.view?.noPages) return "（这次不看 Wiki 页面）";
  const id = await space(ctx, q.space);
  if (ctx.view && (q.section || q.query)) throw new HttpError(400, "回放中不能按当前栏目或问法筛选，请用 folder 查目录");
  if (q.section && !moduleEnabled("wiki")) throw new HttpError(400, "Wiki 栏目未启用");
  if (q.fields && !q.section) throw new HttpError(400, "字段是栏目自己起的，按字段筛要同时给 section");
  const scoped = q.folder !== undefined || q.direct || q.section || q.query;
  if (q.folder_offset !== undefined && (scoped || q.limit !== undefined || q.offset !== undefined))
    throw new HttpError(400, "folder_offset 单独翻阅目录。要列页面时请去掉它，改用 offset 翻页");

  const { app } = ctx, asOf = ctx.view?.asOf;
  for (const reader of readersFor(ctx)) if (!await can(app, reader, "wiki.view", id))
    throw new HttpError(403, "本次任务不能查看这个空间的 Wiki");
  const shared = readersFor(ctx).length > 1 || ctx.role === "guest" || ctx.role === "gatekeeper";
  const listed = (await listPages(app, id, ctx.userId)).filter(p => !closedClassOf("pages", p) && !(shared && p.visibility === "private"));
  const hidden = await pagesWrittenAfter(app, asOf, listed.map(p => `${id}/${p.slug}`));
  for (const ref of await maskedPages(app, id)) hidden.add(ref);
  const pages = listed.filter(p => !hidden.has(`${id}/${p.slug}`)).map(p =>
    asOf && p.updatedAt > asOf ? { ...p, title: "", summary: "", staleSources: 0 } : p);
  const sections = () => ctx.view ? [] : listSections(app, id), section = q.section ? sectionNamed(sections(), q.section) : undefined;
  if (!pages.length) return "（这个空间还没有页面）" + await opened(ctx, id, q, section);

  if (q.folder_offset !== undefined) return overview(pages, sections(), q.folder_offset);
  if (!scoped && pages.length > 80) {
    const top = pages.filter(p => !p.slug.includes("/"));
    return `共 ${pages.length} 页，先看目录：\n${overview(pages, sections())}\n\n顶层页面：\n${rows(top, q, asOf, true)}\n\n用 folder=<目录> 列某个目录的页面（direct 只看直属页），或用 query 在全库找页面。`;
  }
  const folder = q.folder?.replace(/^\/+|\/+$/g, "");
  let list = pages.filter(p => q.direct ? folderOf(p.slug) === (folder ?? "") : !folder || p.slug.startsWith(folder + "/"));
  let said: ((slug: string) => string) | undefined, unsaid = 0;
  if (q.section) {
    const inside = new Map((await sectionPages(app, id, !list.some(p => p.visibility === "private")))
      .filter(p => p.section === (section?.id ?? q.section)).map(p => [p.slug, p]));
    list = list.filter(p => inside.has(p.slug));
    if (q.fields && !section) throw new HttpError(404, `没有栏目 ${q.section}`);
    if (section?.fields || q.fields) {
      const values = await pageFields(app, id, section!, list.map(p => inside.get(p.slug)!));
      if (q.fields) ({ pages: list, unsaid } = filterPages(section!, list, values, q.fields));
      said = slug => { const text = fieldsText(values.get(slug) ?? []); return text && `（${text}）`; };
    }
  }
  if (q.query) {
    const raw = normalize(singleLine(q.query));
    const query = raw.replace(/\?+$/, "").trimEnd() || raw;
    const asks = new Map((await all<{ slug: string; asks: string }>(app.db, "select slug, asks from pages where space_id=?", id))
      .map(p => [p.slug, p.asks]));
    list = list.filter(p => {
      const questions = json<unknown>(asks.get(p.slug) ?? "", []);
      if (query.endsWith(".md") && normalize(p.slug + ".md").endsWith(query)) return true;
      return [p.slug, p.title, p.summary, ...(Array.isArray(questions) ? questions : [])]
        .some(text => typeof text === "string" && normalize(singleLine(text)).includes(query));
    });
  }
  const rest = (unsaid ? `\n另有 ${unsaid} 页没写好这几项，没法按它筛，给这一项传 missing: true 可以列出来。` : "") + await opened(ctx, id, q, section);
  if (!list.length) {
    if (q.query || q.section) return "没有匹配的页面。" + (q.section ? "旧页可能还未归栏，可去掉 section 再查。" : "") + rest;
    return `${folder ? `目录 ${folder}` : "这里"}没有页面。\n${overview(pages, sections())}`;
  }
  const head = !scoped && pages.length > 20 ? `目录概况：\n${overview(pages, sections())}\n\n` : "";
  return head + rows(list, q, asOf, false, said) + rest;
}
