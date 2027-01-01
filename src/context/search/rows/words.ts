import type { App } from "../../../core/app.ts";
import { json } from "../../../core/util.ts";
import { textIndex, type TextData, type TextMatch, type TextQuery } from "../text-index.ts";
import type { RowPart, RowPlace } from "./kinds.ts";

/** 一条内容的第几行对上了，按行排的名次取最前的一个。 */
export type WordHit = { kind: string; item: string; id: number; part: RowPart; place: RowPlace; spaceId: string; at: string; rank: number };
/** 一条内容有好几行，同一个问题会对上其中几行：取这么多倍的行，再按条目收成 `limit` 条。 */
export const ROWS_PER_ITEM = 6;

export function wordItems(rows: readonly TextMatch<"row">[], limit = Infinity): WordHit[] {
  const best = new Map<string, WordHit>();
  for (const { data: r } of rows as readonly { data: TextData["row"] }[]) {
    const key = `${r.kind}:${r.item}`;
    if (!best.has(key)) best.set(key, { kind: r.kind, item: r.item, id: r.id, part: r.part as RowPart, place: json<RowPlace>(r.place, {}), spaceId: r.space_id, at: r.at, rank: best.size });
    if (best.size >= limit) break;
  }
  return [...best.values()];
}

/** 不经读进程，直接在本线程里找：写之前查重、复盘时找漏掉的，都在后台。 */
export const findByWords = async (app: App, q: TextQuery) =>
  wordItems(await (await textIndex(app)).query("row", { ...q, limit: q.limit * ROWS_PER_ITEM }), q.limit);
