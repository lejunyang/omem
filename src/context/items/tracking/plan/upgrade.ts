import { seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { one, run, withinTx } from "../../../../core/db.ts";
import { HttpError, json, now, truncate } from "../../../../core/util.ts";
import { audit } from "../../../../kernel/identity/permissions.ts";
import { closeFolded } from "../../changes/lifecycle.ts";
import { addPerson, isSharedSpace, sharedLine } from "../../members/people.ts";
import { hang } from "../../parent.ts";
import { addItemEvent, findItem, getItem, isClosed, upsertItem, type Item } from "../../store.ts";
import { childIds } from "../../tree.ts";

/**
 * 升级成大需求，和并回一件事项（docs/v2/loops/team-tracking.md 4.1）。升级是在上面建一条共同的线，原来那件挂到下面，编号、时间线、
 * 单子、群和材料都还在它自己身上，线页把下面的合起来看。并回反着来：线结束，挂在线上的材料抄到那件上。两边都能撤回。
 */
const FOLD = "fold", UNDO_MS = 7 * 86_400_000;

export async function upgradeProblem(app: App, item: Item): Promise<string | null> {
  if (item.kind === "line" || item.parentId) return "它已经在一条线上了";
  if (!await isSharedSpace(app, item.spaceId)) return "只有团队空间里的需求能升级成共同的线";
  return isClosed(item.status) ? "这件事已经结束了" : null;
}
export async function upgrade(app: App, itemId: string, by: string): Promise<Item> {
  const item = await getItem(app, itemId), why = await upgradeProblem(app, item);
  if (why) throw new HttpError(409, why);
  return withinTx(app.db, async () => {
    const line = await upsertItem(app, undefined, { spaceId: item.spaceId, userId: item.userId, kind: "line", title: item.title, detail: item.detail, dueAt: item.dueAt, priority: item.priority, note: `「${item.title}」升级成大需求` }, "user");
    await addPerson(app, line.id, item.userId, {}, by);
    await hang(app, item.id, line.id, "user");
    await audit(app, by, "line.upgrade", line.id, { item: item.id });
    return getItem(app, line.id);
  });
}

/** 关注跟着事走：线上读群的那一份换到这一件上，撤回时换回来。 */
const swapContexts = (app: App, a: string, b: string) => run(app.db, "update listen_contexts set item_id=case when item_id=? then ? else ? end,updated_at=? where kind='item' and item_id in (?,?)", a, b, a, now(), a, b);

/** 线下面只剩的那一件；不止一件、一件都没有是 null。取消了的不算。 */
export async function onlyChild(app: App, lineId: string): Promise<Item | null> {
  const kids = (await seqMap(await childIds(app, lineId), id => getItem(app, id))).filter(i => i.status !== "candidate" && i.status !== "cancelled");
  return kids.length === 1 ? kids[0] : null;
}
export async function fold(app: App, line: Item, by: string): Promise<Item> {
  const item = await onlyChild(app, line.id);
  if (!item || isClosed(line.status)) throw new HttpError(409, isClosed(line.status) ? "这条线已经结束了" : "线下面只剩一件时才能并回");
  return withinTx(app.db, async () => {
    await swapContexts(app, line.id, item.id);
    await hang(app, item.id, null, "user");
    await run(app.db, `insert into item_materials(item_id,kind,ref,label,meta,added_by,created_at,via) select ?,m.kind,m.ref,m.label,m.meta,m.added_by,m.created_at,m.via from item_materials m
      where m.item_id=? and not exists(select 1 from item_materials x where x.item_id=? and x.kind=m.kind and x.ref=m.ref)`, item.id, line.id, item.id);
    await closeFolded(app, line.id, `并回了「${truncate(item.title, 60)}」`);
    await addItemEvent(app, item.id, FOLD, `「${line.title}」这条线并回了这一件，挂在线上的材料都抄过来了`, "user", [`item:${line.id}`]);
    await audit(app, by, "line.fold", line.id, { item: item.id });
    return getItem(app, item.id);
  });
}

/** 最近并回来的那条线，还能撤回的才给。 */
export async function foldedFrom(app: App, item: Item): Promise<Item | null> {
  if (item.parentId) return null;
  const e = await one<{ at: string; source_refs: string }>(app.db, "select at,source_refs from item_events where item_id=? and kind=? order by id desc limit 1", item.id, FOLD);
  const line = e && Date.now() - Date.parse(e.at) < UNDO_MS ? await findItem(app, json<string[]>(e.source_refs, [])[0]?.slice("item:".length) ?? "") : null;
  return line?.status === "cancelled" ? line : null;
}
export async function unfold(app: App, itemId: string, by: string): Promise<Item> {
  const line = await foldedFrom(app, await getItem(app, itemId));
  if (!line) throw new HttpError(409, "没有能撤回的并回");
  return withinTx(app.db, async () => {
    await upsertItem(app, line.id, { status: "open", note: "撤回了并回" }, "agent");
    await swapContexts(app, line.id, itemId);
    await hang(app, itemId, line.id, "user");
    await audit(app, by, "line.unfold", line.id, { item: itemId });
    return (await sharedLine(app, line.id))!;
  });
}
