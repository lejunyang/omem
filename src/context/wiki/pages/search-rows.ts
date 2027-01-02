import { existsSync, readFileSync } from "node:fs";
import type { App } from "../../../core/app.ts";
import { all, run } from "../../../core/db.ts";
import { seqMap } from "../../../core/seq.ts";
import { json } from "../../../core/util.ts";
import { classify, closedClassOf, contextClassPorts } from "../../../kernel/modules/context-classes.ts";
import { type IndexRow, registerSearchKind } from "../../search/rows/kinds.ts";
import { matchedAsk } from "../../search/asks.ts";
import { searchRows } from "../../search/read-process.ts";
import { snippet } from "../../search/snippet.ts";
import { excerptText } from "../../shared/addresses/visibility.ts";
import { inlinePrefix } from "../../sources/links/inline.ts";
import { pageFile, parsePage, sectionIn } from "./storage.ts";

/** 一段最多这么多字；已经有 `SMALL` 个字时，遇到标题就另起一段。 */
const SECTION = 1400;
const SMALL = 300;

/** 引用和长地址不说明这段讲什么。 */
const plain = (text: string) => excerptText(text)
  .replace(/\]\((?:src|mem|msg):[^)\s]*\)/g, "]")
  .replace(/\b(?:src|mem|msg):[\w-]+(?:#L\d+(?:-L?\d+)?)?/g, "")
  .replace(/https?:\/\/\S{60,}/g, (u) => u.slice(0, 60))
  .replace(/[ \t]+/g, " ")
  .trim();

type Section = { heading: string; from: number; to: number; text: string };
/** 正文按标题和长度切成几段，带着小节名和行号（从 1 开始）。整篇一个向量，等于什么都没讲。 */
export function pageSections(body: string): Section[] {
  const out: Section[] = [], lines = body.split("\n");
  let from = 0, size = 0, heading = "", fence = false;
  const close = (end: number) => {
    const text = plain(lines.slice(from, end).join("\n"));
    if (text) out.push({ heading, from: from + 1, to: end, text });
    from = end;
    size = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) fence = !fence;
    const head = fence ? null : /^#{1,3}\s+(.+?)\s*#*\s*$/.exec(lines[i]);
    if (size && ((head && size > SMALL) || size + lines[i].length > SECTION)) close(i);
    if (head) heading = !size || !heading ? head[1] : heading;
    size += lines[i].length + 1;
  }
  close(lines.length);
  return out;
}

type PageRow = { id: string; space_id: string; slug: string; title: string; summary: string; kind: string; body: string; asks: string | null; updated_at: string };

/** 页面文件里写的栏目，没写是空串。 */
export function fileSection(app: App, spaceId: string, slug: string) {
  const file = pageFile(app, spaceId, slug);
  return existsSync(file) ? sectionIn(parsePage(readFileSync(file, "utf8")).meta) : "";
}

registerSearchKind({
  kind: "pages",
  classes: () => contextClassPorts("pages").map(p => p.kind),
  versions: "select id, '2:' || hash version from pages",
  type: "page", label: "知识页", meaning: "页面语义", lead: true,
  // 摘要后面跟着最贴近问题的那一段。
  open: async (app, found, { query, keepWholeRefs }) => new Map((await searchRows<PageRow>(app, "pages.open",
    "select id,space_id,slug,title,summary,kind,body,asks,updated_at from pages where id in (select value from json_each(?))", JSON.stringify([...found.keys()])))
    .filter(p => !closedClassOf("pages", p)).map(p => {
      const at = found.get(p.id), { from, to, heading } = at?.place ?? {}, body = excerptText(p.body);
      const said = from ? snippet(body.split("\n").slice(from - 1, to).join("\n"), query, 260, keepWholeRefs) : "";
      return [p.id, {
        type: "page", id: p.id, spaceId: p.space_id, title: p.title, path: p.slug,
        snippet: said ? `${p.summary ? inlinePrefix(p.summary, 200, keepWholeRefs) + "\n" : ""}${said}` : p.summary || snippet(body, query, 360, keepWholeRefs),
        ...(said ? { section: heading ?? "" } : {}), ...(at?.part === "ask" && at.text ? { matchedAsk: at.text } : matchedAsk(p.asks ?? undefined, query)),
      }];
    })),
  items: async (app, ids) => seqMap(await all<PageRow & { section: string | null }>(app.db,
    "select id,space_id,slug,title,summary,kind,body,asks,updated_at,section from pages where id in (select value from json_each(?))", JSON.stringify(ids)), async p => {
    // 升级前的旧页没有记过栏目，对账走到它时补上。
    const section = p.section ?? fileSection(app, p.space_id, p.slug);
    if (p.section === null) await run(app.db, "update pages set section = ? where id = ?", section, p.id);
    return {
      id: p.id, kind: classify("pages", p)[0] ?? "pages", spaceId: p.space_id, section, at: p.updated_at, title: p.title,
      rows: [
        { part: "title", text: plain(p.summary), also: p.slug },
        ...pageSections(p.body).map(({ text, ...place }): IndexRow => ({ part: "body", text, place })),
        ...json<string[]>(p.asks, []).map((text): IndexRow => ({ part: "ask", text })),
      ],
    };
  }),
});
