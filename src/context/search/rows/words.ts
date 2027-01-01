import type { App } from "../../../core/app.ts";
import { dbBackend } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import { matchedAsk } from "../asks.ts";
import { searchRows } from "../read-process.ts";
import { textIndex, type TextData, type TextMatch, type TextQuery } from "../text-index.ts";
import type { Found, RowPart, RowPlace } from "./kinds.ts";

/** 一条内容的第几行对上了，按行排的名次取最前的一个。`score` 越大越贴。 */
export type WordHit = { kind: string; item: string; id: number; part: RowPart; place: RowPlace; spaceId: string; at: string; rank: number; score: number };
/** 一条内容有好几行，同一个问题会对上其中几行：取这么多倍的行，再按条目收成 `limit` 条。 */
export const ROWS_PER_ITEM = 6;

export function wordItems(app: App, rows: readonly TextMatch<"row">[], limit = Infinity): WordHit[] {
  const best = new Map<string, WordHit>(), sign = dbBackend(app.db) === "sqlite" ? -1 : 1;
  for (const { score, data: r } of rows as readonly { score: number; data: TextData["row"] }[]) {
    const key = `${r.kind}:${r.item}`;
    if (!best.has(key)) best.set(key, { kind: r.kind, item: r.item, id: r.id, part: r.part as RowPart, place: json<RowPlace>(r.place, {}), spaceId: r.space_id, at: r.at, rank: best.size, score: sign * score });
    if (best.size >= limit) break;
  }
  return [...best.values()];
}

/** 不经读进程，直接在本线程里找：写之前查重、复盘时找漏掉的，都在后台。 */
export const findByWords = async (app: App, q: TextQuery) =>
  wordItems(app, await (await textIndex(app)).query("row", { ...q, limit: q.limit * ROWS_PER_ITEM }), q.limit);

/** 各条和问题最像的那句问法。按意思找到的就是对上的那一行，按关键词找到的取重合最多的一句。 */
export async function asksSaid(app: App, kind: string, found: ReadonlyMap<string, Found | undefined>, query: string): Promise<Map<string, string>> {
  const out = new Map<string, string>(), rest = new Map<string, string[]>();
  for (const [item, at] of found) if (at?.part === "ask" && at.text) out.set(item, at.text); else if (at?.part !== "name") rest.set(item, []);
  if (!rest.size) return out;
  const rows = await searchRows<{ item: string; text: string }>(app, "asks", "select item,text from search_rows where kind = ? and part = 'ask' and item in (select value from json_each(?)) order by id", kind, JSON.stringify([...rest.keys()]));
  for (const r of rows) rest.get(r.item)!.push(r.text);
  for (const [item, asks] of rest) { const said = matchedAsk(JSON.stringify(asks), query).matchedAsk; if (said) out.set(item, said); }
  return out;
}

/** `own` 合进 `lead` 一起排，各排第几（从 0 起）：`lead` 里每有一条更贴的就往后一位。两边都已从好到差。 */
export function placesAmong(lead: readonly { score: number }[], own: readonly { score: number }[]): number[] {
  let ahead = 0;
  return own.map((h, i) => {
    while (ahead < lead.length && lead[ahead].score >= h.score) ahead++;
    return ahead + i;
  });
}
