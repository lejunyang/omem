import { seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all } from "../../../../core/db.ts";
import { toItem, type Item, type ItemRow } from "../../store.ts";
import { descendantIds } from "../../tree.ts";
import { dayOf } from "../days.ts";
import { basisOf, trackingOverview, type OverviewRow } from "../overview.ts";
import { spaceFacts, type Facts } from "../signals/facts.ts";

/** 一件事现在怎么样。取消的、过期的还在，`over` 是 `dropped`，不再算进要求里。 */
export type Piece = {
  item: Item; tier: string | null; over: "done" | "dropped" | null;
  /** 总览里的那一行和判断条件用的事实；没挂外部单子的没有。 */
  row: OverviewRow | null; facts: Facts | null;
  /** 计划哪天做完、现在这几段计划哪天过，`YYYY-MM-DD`。 */
  due: string | null; stageDue: string | null;
};
/** 一条线下面的全部事项，按编号。设成“仅私下”的不在里面。 */
export type Board = Map<string, Piece>;

const latest = (app: App, days: (string | null | undefined)[]) => days.flatMap(d => (d ? dayOf(app, d) : [])).sort().at(-1) ?? null;
type Read = { rows: Map<string, OverviewRow>; facts: Map<string, Facts> };
/** 这几件现在怎么样。`read`：同一轮里各空间只读一遍。 */
export async function piecesOf(app: App, ids: string[], now: Date, read = new Map<string, Read>()): Promise<Board> {
  const list = ids.length ? await all<ItemRow & { tier: string | null }>(app.db, `select * from items where id in (${ids.map(() => "?").join(",")}) and status<>'candidate' and visibility<>'private' order by created_at,id`, ...ids) : [];
  return new Map(await seqMap(list, async r => {
    let space = read.get(r.space_id);
    if (!space) {
      const { rows } = await trackingOverview(app, r.space_id, null, now.getTime());
      read.set(r.space_id, space = { rows: new Map(rows.map(x => [x.item.id, x])), facts: new Map((await spaceFacts(app, r.space_id, now, rows)).map(f => [f.row.item.id, f])) });
    }
    const row = space.rows.get(r.id) ?? null, item = toItem(r);
    return [r.id, {
      item, tier: r.tier, row, facts: space.facts.get(r.id) ?? null, over: r.status === "done" ? "done" : r.status === "cancelled" || r.status === "expired" ? "dropped" : null,
      due: latest(app, row ? basisOf(row.objects).map(o => o.dueAt) : []) ?? (item.dueAt && dayOf(app, item.dueAt)), stageDue: latest(app, row?.stages.map(s => s.due) ?? []),
    }];
  }));
}
/** 推送、线页和拆分的依据都给几个人看，谁的“仅私下”都不算。 */
export const boardOf = async (app: App, lineId: string, now: Date, read?: Map<string, Read>): Promise<Board> => piecesOf(app, await descendantIds(app, lineId, undefined, ""), now, read);
