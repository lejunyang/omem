import type { App } from "../../../../core/app.ts";
import type { ViewComponent } from "../../../../kernel/asks/ui-blocks.ts";
import { citationLabel, resolveCitationsNow, type CiteOptions } from "../../../../kernel/channels/citations.ts";

// Structured labels are plain text except for explicit web links. In particular, enabling links
// in one cell must not turn another cell's literal <at> or formatting into card markup.
const LINK = /\[([^\[\]\n]*)\]\((https?:\/\/(?:[^()\s<>"`]|\([^()\s<>"`]*\))+)\)/gi;
export const plainLabel = (text: string) => citationLabel(text).replace(LINK, "$1");
const hasLink = (text: string) => text.search(LINK) !== -1;

export function cardText(s: string) {
  return s.replace(/[&<>*_~`#:[\]()|]/g, (c) => `&#${c.codePointAt(0)};`);
}

export function linkedText(text: string) {
  let result = "", at = 0;
  for (const match of text.matchAll(LINK)) {
    const [raw, label, url] = match;
    if (!URL.canParse(url)) continue;
    result += cardText(text.slice(at, match.index)) + `[${cardText(label)}](${url.replaceAll("(", "%28").replaceAll(")", "%29")})`;
    at = match.index + raw.length;
  }
  return result + cardText(text.slice(at));
}

/** Only visible strings of validated view components. Leave ids, image paths and URLs intact. */
function mapView(view: ViewComponent[], map: (text: string) => string): ViewComponent[] {
  const walk = (value: unknown, field: string): unknown => {
    if (Array.isArray(value)) return value.map(v => walk(v, field));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, k)]));
    if (typeof value !== "string" || !/^(title|text|note|rows|columns|labels|name|highlight|unit|label|value|change|summary|pros|cons|time|tag|caption|alt)$/.test(field)) return value;
    if (/^(columns|labels|name|highlight|tag|alt)$/.test(field)) return plainLabel(value);
    return /(?:src|mem|msg|run|wiki):|\[\[|\]\((?:#?\/|file:|[a-z]:[\\/])/i.test(value) ? map(value) : value;
  };
  return walk(view, "") as ViewComponent[];
}

export function viewReferences(view: ViewComponent[]) {
  const texts: string[] = [];
  mapView(view, text => { texts.push(text); return text; });
  return texts;
}

/** Resolve before escaping labels and selecting table column types. One share per displayed view. */
export async function resolveView(app: App, view: ViewComponent[], cite: CiteOptions) {
  const texts = viewReferences(view);
  const resolved = await resolveCitationsNow(app, texts, { ...cite, named: true, keepLabel: true });
  let index = 0;
  return mapView(view, () => resolved[index++]);
}

/** Called both for show/ask tables and for raw cards on send and update. */
export function linkTable(table: Record<string, unknown>) {
  if (!Array.isArray(table.columns) || !Array.isArray(table.rows)) return table;
  const rows: Record<string, unknown>[] = table.rows;
  const promoted = new Set<string>();
  const columns = table.columns.map(col => {
    if (typeof col?.display_name === "string") col = { ...col, display_name: plainLabel(col.display_name) };
    const key = col?.name;
    if (typeof key !== "string" || (col.data_type ?? "text") !== "text") return col;
    if (!rows.some(row => typeof row?.[key] === "string" && hasLink(row[key] as string))) return col;
    promoted.add(key);
    return { ...col, data_type: "lark_md" };
  });
  if (!promoted.size) return { ...table, columns };
  return { ...table, columns, rows: rows.map(row => Object.fromEntries(Object.entries(row).map(([k, v]) =>
    [k, promoted.has(k) && typeof v === "string" ? linkedText(v) : v]))) };
}
