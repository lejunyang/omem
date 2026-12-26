import { isSharedSpace } from "../../../context/items/members/people.ts";
import { addItemEvent, getItem, isClosed, type Item } from "../../../context/items/store.ts";
import { linkedTo, MAX_LINKED, objectsOn } from "../../../context/items/tracking/linked.ts";
import type { App } from "../../../core/app.ts";
import { one, run, withinTx } from "../../../core/db.ts";
import { now } from "../../../core/util.ts";
import { pluginObjectKind } from "../../../kernel/modules/plugins/catalog/objects.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";

/**
 * 把单子关联的单子挂到同一件事项上，那边不再关联了就撤下（docs/v2/loops/team-tracking.md 2.7；该跟哪些在
 * context/items/tracking/linked.ts）。每次读完单子、有人挂上或摘掉时算一遍，状态由下一轮 object-poll 去读。
 */
/** 团队空间里在办的才跟；关了团队跟踪、还是候选、已经结束的停在现在的样子。 */
const following = async (app: App, item: Item) => moduleEnabled("tracking") && item.status !== "candidate" && !isClosed(item.status) && await isSharedSpace(app, item.spaceId);
const named = (o: { kind: string; title: string }) => `${pluginObjectKind(o.kind)?.label ?? "单子"}《${o.title}》`;

async function settle(app: App, item: Item, add: boolean, why: string) {
  const on = await objectsOn(app, item.id), want = await linkedTo(app, item.id, on), had = on.filter(o => o.via), at = now();
  const gone = had.filter(o => !want.some(w => w.id === o.id));
  const fresh = add ? want.filter(w => !had.some(o => o.id === w.id)).slice(0, Math.max(0, MAX_LINKED - had.length + gone.length)) : [];
  const moved = want.filter(w => had.some(o => o.id === w.id && o.via !== w.via));
  if (!gone.length && !fresh.length && !moved.length) return;
  await withinTx(app.db, async () => {
    for (const o of gone) await run(app.db, "delete from item_materials where item_id=? and kind='object' and ref=?", item.id, o.id);
    for (const o of moved) await run(app.db, "update item_materials set via=? where item_id=? and kind='object' and ref=?", o.via, item.id, o.id);
    for (const o of fresh) {
      if (!await one(app.db, "select 1 from flow_objects where id=?", o.id)) await run(app.db, "insert into flow_objects(id,kind,key,title,status,link,changed_at,updated_at) values(?,?,?,?,'',?,?,?)", o.id, o.kind, o.key, o.title, o.url, at, at);
      await run(app.db, "insert into item_materials(item_id,kind,ref,label,meta,added_by,created_at,via) values(?,'object',?,?,'{}','host',?,?)", item.id, o.id, o.title, at, o.via);
    }
    if (gone.length) await addItemEvent(app, item.id, "updated", `撤下跟着来的${gone.map(named).join("、")}：${why}`, "host");
    for (const via of new Set(fresh.map(o => o.via))) await addItemEvent(app, item.id, "updated", `跟着${named(on.find(o => o.id === via)!)}挂上${fresh.filter(o => o.via === via).map(named).join("、")}`, "host");
  });
  await app.emit({ type: "changed", entity: "item", id: item.id, spaceId: item.spaceId });
}

/** 一件事项上的某张单子刚读到，或者刚有人挂上。 */
export async function followLinks(app: App, itemId: string) {
  const item = await getItem(app, itemId);
  if (await following(app, item)) await settle(app, item, true, "外部系统里不再关联了");
}
/** 有人从事项上摘掉了一张：以后不自动挂回来，跟着它来的也撤下。 */
export async function objectRemoved(app: App, itemId: string, id: string) {
  if (!await one(app.db, "select 1 from item_object_skips where item_id=? and object_id=?", itemId, id)) await run(app.db, "insert into item_object_skips(item_id,object_id,at) values(?,?,?)", itemId, id, now());
  const item = await getItem(app, itemId);
  await settle(app, item, await following(app, item), "带它们来的单子摘掉了");
  await app.emit({ type: "changed", entity: "item", id: item.id, spaceId: item.spaceId });
}
