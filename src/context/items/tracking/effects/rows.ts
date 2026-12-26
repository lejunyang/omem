import { seqFlatMap, seqSome } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { capabilityAccess } from "../../../../kernel/identity/capabilities.ts";
import { workdaysSince } from "../../../../kernel/runs/work-hours.ts";
import { itemAccess } from "../../access.ts";
import { findItem, type Item } from "../../store.ts";
import { publicTitle } from "../groups/find.ts";
import { progressSince } from "../signals/facts.ts";

/**
 * 复盘的数都是一行一行数出来的（docs/v2/loops/team-tracking.md 第 14 节）：页面上的每个数是带着某个标记的几行，点开看到的就是
 * 这几行。打不开那件事项的人拿到的行没有 `line`，只有标记，能数、看不到是哪件。
 */
export type Row = { tags: string[]; days?: number; line: { title: string; to: string | null; at: string; note: string } | null };

/** 给这个人看的一行，说的是一件事项。 */
export async function itemRows(app: App, viewer: string) {
  const access = await capabilityAccess(app, viewer), items = new Map<string, Item | undefined>();
  return async (itemId: string, at: string, tags: string[], note = "", days?: number): Promise<Row> => {
    if (!items.has(itemId)) items.set(itemId, await findItem(app, itemId));
    const item = items.get(itemId);
    return { tags, ...(days === undefined ? {} : { days }), line: item && await itemAccess(app, viewer, item, "read", access) ? { title: item.title, to: `/items/${encodeURIComponent(itemId)}`, at, note } : null };
  };
}

/** 一件事项从某个时候起几个工作日内有没有新进展，只看 `since` 以后的。 */
export async function movesSince(app: App, spaceId: string, since: string) {
  const moves = new Map<string, string[]>();
  for (const m of await progressSince(app, spaceId, since)) moves.set(m.item_id, [...(moves.get(m.item_id) ?? []), m.at]);
  return (itemId: string, from: string, days: number) => seqSome(moves.get(itemId) ?? [], async at => at > from && await workdaysSince(app, from, at) <= days);
}

/** 提议里写是哪几件：决定的人不一定打得开，所以只写外部单子上谁都看得到的标题，其余只写有几件。`reader` 自己的事项写标题。 */
export async function namedItems(app: App, ids: string[], reader: string | null = null) {
  const titles = await seqFlatMap(ids, async id => { const item = await findItem(app, id); return item ? (item.userId === reader ? item.title : await publicTitle(app, item)) ?? [] : []; });
  const rest = ids.length - titles.length;
  return [titles.map(t => `《${t}》`).join(""), rest && `${titles.length ? "另有 " : ""}${rest} 件没有外部单子，标题不写在这里`].filter(Boolean).join("，");
}
