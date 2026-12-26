import type { App } from "../../../../core/app.ts";
import { all } from "../../../../core/db.ts";
import { privatelyHeld } from "../../../../kernel/identity/visibility/private.ts";
import { readTierEvent } from "../classify.ts";

/** 自动定过级的一件：定成了什么、谁定的（固定条件、决策模型，或插件清单的名字），后来有没有人改。级别都是当时的名字。 */
export type Graded = { itemId: string; at: string; to: string; by: string; changed: { to: string; at: string } | null };

/** 一个空间从 `since` 起自动定过级的事项，从时间线上数，新的在前。一件只算一次：人第一次改之前，最后那次自动定的。 */
export async function countTiers(app: App, spaceId: string, since: string): Promise<Graded[]> {
  const items = new Map<string, Graded>();
  for (const e of await all<{ item_id: string; at: string; text: string; actor: string }>(app.db, "select e.item_id,e.at,e.text,e.actor from item_events e join items i on i.id=e.item_id where i.space_id=? and e.kind='tier' order by e.id", spaceId)) {
    const t = readTierEvent(e.text), was = items.get(e.item_id);
    if (!t || was?.changed) continue;
    if (e.actor === "host") items.set(e.item_id, { itemId: e.item_id, at: e.at, to: t.to, by: t.by, changed: null });
    else if (was) was.changed = { to: t.to, at: e.at };
  }
  const held = await privatelyHeld(app, "item", [...items.keys()]);
  return [...items.values()].filter(g => g.at >= since && !held.has(g.itemId)).sort((a, b) => b.at.localeCompare(a.at));
}
/** 同一种改法的放一起，多的在前；里面最近改的在前。 */
export function corrections(list: Graded[]) {
  const same = new Map<string, { from: string; to: string; items: Graded[] }>();
  for (const g of list) if (g.changed) {
    const key = JSON.stringify([g.to, g.changed.to]);
    (same.get(key) ?? same.set(key, { from: g.to, to: g.changed.to, items: [] }).get(key)!).items.push(g);
  }
  return [...same.values()].map(c => ({ ...c, items: c.items.sort((a, b) => b.changed!.at.localeCompare(a.changed!.at)) })).sort((a, b) => b.items.length - a.items.length);
}
