import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { plainText } from "../search/present.ts";
import { searchRows } from "../search/read-process.ts";
import { type IndexRow, type OpenHit, registerSearchKind, type RowPlace } from "../search/rows/kinds.ts";
import { asksSaid } from "../search/rows/words.ts";
import { queryTerms } from "../search/tokenize.ts";
import { pointable } from "../sources/products/links.ts";
import { acceptsDefinitions } from "../wiki/outline/records.ts";
import { pageSections } from "../wiki/pages/search-rows.ts";
import { publishedDefinition } from "../wiki/records/indexed.ts";
import { DEF_DIR, type DefinitionHead, parseDefinition } from "./definitions.ts";
import { definitionFields } from "./fields.ts";
import { definitionKey } from "./identity.ts";

const inJson = "in (select value from json_each(?))";
const FILES = `kind = 'work' and deleted_at is null and uri like 'work/${DEF_DIR}/%'`;
/** 名字再长就是一句话了；问法、适用场景也只收说得短的。 */
const NAME = 120, ASK = 300;
const UNSETTLED = "有易混条件或待确认项";

type Field = ReturnType<typeof definitionFields>[number];
/** 问法和适用场景里的引用不是问的内容。 */
const asked = (text: string) => plainText(text.replace(/\[[^\]]*\]\((?:src|mem|msg|omem):[^)]*\)/g, ""));
const lineOf = (f?: Field) => Number(/#L(\d+)/.exec(f?.evidence ?? "")?.[1]) || undefined;

/** 完整表名、标题、文件名是它正式的名字，短表名、别名、字段名是次要的叫法。 */
function names(head: DefinitionHead, path: string, fields: readonly Field[]): IndexRow[] {
  const rows = new Map<string, IndexRow>(), at = (field: string) => lineOf(fields.find(f => f.field === field));
  const put = (name: string, line?: number, heading?: string) => {
    const text = definitionKey(name);
    if (text.length > 1 && text.length <= NAME && !rows.has(text)) rows.set(text, { part: "name", text, place: { ...(heading && { heading }), ...(line && { from: line, to: line }) } });
  };
  const table = head.table?.name;
  if (table) put(table, at("table"));
  put(head.object, at("title"));
  put(path.split("/").pop()!.replace(/\.md$/i, ""));
  for (const t of head.table?.spellings ?? []) put(t.split(".").pop()!, at("table"), "短表名");
  for (const name of head.aliases) put(name, at("alias"), "别名");
  for (const f of fields) if (f.field === "column" && f.key) put(f.key, lineOf(f), "字段名");
  return [...rows.values()];
}

/** 一段里和问题重合的字最多的那一行，都不重合时是开头。 */
function closest(text: string, { from = 1, to }: RowPlace, words: readonly string[]): number {
  let best = from, most = 0;
  for (const [i, line] of text.split("\n").slice(from - 1, to).entries()) {
    const low = line.toLowerCase(), n = words.filter(w => low.includes(w)).length;
    if (n > most) { most = n; best = from + i; }
  }
  return best;
}

/** 引用的每份材料也记成一行 `name`，查“谁引用了这几行”用（sources/links/cited-by.ts），按原名找时不算。 */
export const citedName = (source: string) => "src:" + source;
const cited = (text: string): IndexRow[] => [...new Map([...text.matchAll(/\bsrc:([\w-]+)#L(\d+)(?:-L?(\d+))?/g)]
  .map(([ref, id, from, to = from]) => [ref, { part: "name" as const, text: citedName(id), place: { from: Number(from), to: Number(to) } }])).values()];

/** 其中能当口径给的：已发布的，或者所在的空间收口径，又没有疑点。 */
export async function properDefinitions(app: App, files: readonly { id: string; space_id: string; meta: string; visibility: string; published: number }[]): Promise<Set<string>> {
  const sound = await pointable(app, files), homes = new Map<string, boolean>();
  const home = (space: string) => { if (!homes.has(space)) homes.set(space, acceptsDefinitions(app, space)); return homes.get(space)!; };
  return new Set(files.filter(f => sound.has(f.id) && (!!f.published || home(f.space_id))).map(f => f.id));
}

type File = { id: string; space_id: string; uri: string; text: string; meta: string; visibility: string; published: number };
registerSearchKind({
  kind: "definitions", names: ["definitions", "work", "sources"], needs: ["sources"],
  versions: `select id, '1:' || hash || ':' || space_id || ':' || uri || ':' || title version from sources where ${FILES}`,
  type: "chunk", label: "口径", meaning: "口径语义",
  // 没发布、又不在收口径的空间里的是一份普通的工作文件：正文照样搜得到，不按名字和问法指过去，也不当作口径给。
  open: async (app, found, ctx) => {
    const files = await searchRows<File>(app, "definitions.open", `select id,space_id,uri,text,meta,visibility,${publishedDefinition} published from sources where id ${inJson} and ${FILES}`, JSON.stringify([...found.keys()]));
    const proper = await properDefinitions(app, files), words = queryTerms(ctx.query), lines = new Map<string, number>(), out = new Map<string, OpenHit>();
    for (const f of files) {
      const at = found.get(f.id);
      // 问法也写在正文里，按关键词对上它的那几行不算指过去。按意思对上时带着那一句（text）。
      if (!proper.has(f.id) && (ctx.named || at?.part === "name" || at?.part === "ask" && at.text)) continue;
      const shown = ctx.shown(f.id);
      if (shown) out.set(f.id, shown);
      else lines.set(f.id, at?.part === "name" ? at.place.from ?? 1 : at?.part === "ask" ? 1 : closest(f.text, at?.place ?? {}, words));
    }
    const chunks = lines.size ? await searchRows<{ id: number; source_id: string; line_end: number }>(app, "definitions.chunks",
      `select id,source_id,line_end from chunks where source_id ${inJson} order by source_id,ord`, JSON.stringify([...lines.keys()])) : [];
    const of = new Map([...lines].flatMap(([id, line]) => { const own = chunks.filter(c => c.source_id === id), c = own.find(c => c.line_end >= line) ?? own[0]; return c ? [[id, c.id] as const] : []; }));
    const passages = await ctx.passages([...of.values()]);
    for (const [id, chunk] of of) {
      const hit = passages.get(chunk), warn = found.get(id)?.place.warn;
      if (hit) out.set(id, warn ? { ...hit, notes: [warn] } : hit);
    }
    for (const [id, said] of await asksSaid(app, "definitions", new Map([...proper].map(id => [id, found.get(id)])), ctx.query)) if (out.has(id)) out.set(id, { ...out.get(id)!, matchedAsk: said });
    return out;
  },
  items: async (app, ids) => (await all<{ id: string; space_id: string; uri: string; title: string; text: string; updated_at: string }>(app.db,
    `select id,space_id,uri,title,text,updated_at from sources where id ${inJson} and ${FILES}`, JSON.stringify(ids))).map(s => {
    const head = parseDefinition(s.uri, s.text), fields = definitionFields(s.id, s.uri, s.text, true);
    const warn = fields.some(f => f.state === "conflict");
    const asks = new Set(fields.flatMap(f => ["question", "usage"].includes(f.field) && typeof f.value === "string" ? [asked(f.value)] : []).filter(text => text && text.length <= ASK));
    const rows: IndexRow[] = [
      { part: "title", text: "", also: [s.title, s.uri, head.system, head.kind, ...head.aliases].join(" ") },
      ...pageSections(s.text).map(({ text, ...place }): IndexRow => ({ part: "body", text, place })),
      ...[...asks].map((text): IndexRow => ({ part: "ask", text })),
      ...names(head, s.uri, fields),
      ...cited(s.text),
    ];
    return { id: s.id, kind: "definitions", spaceId: s.space_id, at: s.updated_at, title: head.object, rows: warn ? rows.map(r => ({ ...r, place: { ...r.place, warn: UNSETTLED } })) : rows };
  }),
});
