import type { App } from "../../../core/app.ts";
import { json } from "../../../core/util.ts";
import { visibleHitsFor } from "../../../kernel/identity/visibility/readers.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { citedName, properDefinitions } from "../../metrics/search-rows.ts";
import { searchRows } from "../../search/read-process.ts";
import { openKinds, type RowPlace } from "../../search/rows/kinds.ts";
import { publishedDefinition } from "../../wiki/records/indexed.ts";
import { APPEND_ONLY } from "./anchor.ts";

type Lines = { from: number; to: number };
type Passage = Lines & { source: string; kind: string };
export type Citing = { type: "page" | "definition"; id: string; spaceId: string; title: string };
type Cite = Citing & Lines & { source: string };
type PageRow = { source: string; line_start: number; line_end: number; id: string; space_id: string; slug: string; kind: string; title: string };
type FileRow = { source: string; place: string; id: string; space_id: string; title: string; meta: string; visibility: string; published: number };

const overlaps = (a: Lines, b: Lines) => a.from <= b.to && a.to >= b.from;
const GROWS = [...APPEND_ONLY].map(k => `'${k}'`).join(",");

/**
 * 这几段材料各被哪些 Wiki 页面和口径引用着，每段最多 `most` 个，引得最准（行数最少）的在前。有一位读者看不到的
 * 不列，也不说有几个。引用之后材料改过、说不准还是不是那几行的不算，所以会漏，不会指错。
 */
export async function citingThese(app: App, readers: readonly string[], spaces: readonly string[] | null, passages: readonly Passage[], most = 2): Promise<Citing[][]> {
  if (!passages.length) return [];
  const [pages, files] = await Promise.all([
    contextActive("pages") ? searchRows<PageRow>(app, "citing.pages",
      // 锚记着引用的那几行现在在第几行。只增不改的材料不留锚，行号一直是写的时候那几行。
      `with h as (select json_extract(value, '$.source') source, json_extract(value, '$.kind') kind, cast(json_extract(value, '$.from') as integer) a, cast(json_extract(value, '$.to') as integer) b from json_each(?))
       select x.source_id source, x.cur_start line_start, x.cur_end line_end, p.id, p.space_id, p.slug, p.kind, p.title
         from h join cite_anchors x on x.source_id = h.source join pages p on p.id = substr(x.holder, 6)
         where x.holder like 'page:%' and x.state in ('same', 'moved') and x.cur_start <= h.b and x.cur_end >= h.a
       union all
       select c.source_id source, c.line_start, c.line_end, p.id, p.space_id, p.slug, p.kind, p.title
         from h join page_cites c on c.source_id = h.source join pages p on p.id = c.page_id
         where h.kind in (${GROWS}) and c.line_start <= h.b and c.line_end >= h.a`, JSON.stringify(passages)) : [],
    openKinds("definitions").length ? searchRows<FileRow>(app, "citing.definitions",
      `select s.id source, r.place, sources.id, sources.space_id, r.title, sources.meta, sources.visibility, ${publishedDefinition} published
        from search_rows r join sources on sources.id = r.item join sources s on s.id = substr(r.text, 5) and s.id <> r.item
        where r.part = 'name' and r.kind = 'definitions' and sources.deleted_at is null and r.text in (select value from json_each(?)) and (s.kind in (${GROWS}) or s.updated_at <= sources.updated_at)`,
      JSON.stringify([...new Set(passages.map(p => citedName(p.source)))])) : [],
  ]);
  const proper = await properDefinitions(app, files);
  const cites: Cite[] = [
    ...pages.filter(p => !closedClassOf("pages", p)).map(p => ({ type: "page" as const, id: p.id, spaceId: p.space_id, title: p.title, source: p.source, from: p.line_start, to: p.line_end })),
    ...files.filter(f => proper.has(f.id)).map(f => { const { from = 1, to = from } = json<RowPlace>(f.place, {}); return { type: "definition" as const, id: f.id, spaceId: f.space_id, title: f.title, source: f.source, from, to }; }),
  ].filter(c => (!spaces || spaces.includes(c.spaceId)) && passages.some(p => p.source === c.source && overlaps(p, c)));
  const seen = new Set((await visibleHitsFor(app, readers, cites.map(c => ({ id: c.id, spaceId: c.spaceId, snippet: "", ...(c.type === "page" ? { type: "page" } : { type: "chunk", sourceId: c.id }) })))).map(h => h.id));
  const best = cites.filter(c => seen.has(c.id)).sort((a, b) => a.to - a.from - (b.to - b.from) || (a.id < b.id ? -1 : 1));
  return passages.map(p => {
    const own = new Map<string, Citing>();
    for (const { type, id, spaceId, title, source, ...at } of best) if (own.size < most && source === p.source && overlaps(p, at) && !own.has(id)) own.set(id, { type, id, spaceId, title });
    return [...own.values()];
  });
}
