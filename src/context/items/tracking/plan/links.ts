import { seqFlatMap, seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { HttpError } from "../../../../core/util.ts";
import { extensions } from "../../../../kernel/modules/extension-points.ts";
import { moduleEnabled } from "../../../../kernel/modules/switch.ts";
import { addItemEvent, findItem, getItem, isClosed, onItemStatus, type Item } from "../../store.ts";
import { rootOf } from "../../tree.ts";
import { workdaysFrom } from "../days.ts";
import { publicTitle } from "../groups/find.ts";
import type { OverviewRow } from "../overview.ts";
import type { Board } from "./board.ts";
import { dropLink, findLink, noteDays, openWaits, putLink, waitersOf, waitsOf, type Origin } from "./store.ts";

/**
 * 谁等谁（docs/v2/loops/team-tracking.md 4.2）：人连的、拆分时定的、外部单子上写着的。不能绕成一圈，只能在同一条线上或同一个
 * 空间里连。上游做完了，下游的时间线上写一条；在群里说一声的在 ../push/nudge.ts。
 */
declare module "../../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    /** 这件事要等的都结束了（loops/flows）：等着按级别自动开始流程的，现在可以开始。 */
    waitsOver: (app: App, itemId: string) => void;
  }
}

/** 顺着“在等”往上走，走不走得到。 */
async function reaches(app: App, from: string, to: string) {
  const seen = new Set([from]);
  for (let level = [from]; level.length;) {
    if (seen.has(to)) return true;
    level = [...new Set((await waitsOf(app, level)).map(l => l.waitsFor))].filter(id => !seen.has(id));
    for (const id of level) seen.add(id);
  }
  return seen.has(to);
}
/** 不能连的原因；能连是 null。 */
async function problem(app: App, item: Item, up: Item): Promise<string | null> {
  if (item.id === up.id) return "一件事不能等它自己";
  if (item.spaceId !== up.spaceId && await rootOf(app, item.id) !== await rootOf(app, up.id)) return "只能等同一条线上，或者同一个空间里的事";
  return await reaches(app, up.id, item.id) ? `「${up.title}」自己也在等「${item.title}」，连上就绕成一圈了` : null;
}
const titleOf = (item: Item) => (item.visibility === "private" ? "一件事" : `「${item.title}」`);
const changed = (app: App, item: Item) => app.emit({ type: "changed", entity: "item", id: item.id, spaceId: item.spaceId });

export async function addLink(app: App, itemId: string, waitsFor: string, { origin, by }: { origin: Origin; by: string | null }) {
  const item = await getItem(app, itemId), up = await getItem(app, waitsFor), old = await findLink(app, itemId, waitsFor);
  if (old && !old.removed) return;
  const why = await problem(app, item, up);
  if (why) throw new HttpError(409, why);
  await putLink(app, { itemId, waitsFor, origin, addedBy: by });
  await addItemEvent(app, itemId, "updated", `要等${titleOf(up)}先做完${origin === "ticket" ? "，外部单子上写着的" : ""}`, by ? "user" : "host");
  await changed(app, item);
}
export async function removeLink(app: App, itemId: string, waitsFor: string, by: string | null) {
  if (!await dropLink(app, itemId, waitsFor, by)) return;
  const up = await findItem(app, waitsFor);
  await addItemEvent(app, itemId, "updated", `不用等${up ? titleOf(up) : "一件事"}了${by ? "" : "：外部单子上不再写着"}`, by ? "user" : "host");
  await changed(app, await getItem(app, itemId));
}

/** 外部单子上写着的先后，照着连上；那边去掉了的也去掉。人自己去掉过的不接回来，会绕成一圈的不连。 */
export async function syncTicketLinks(app: App, rows: OverviewRow[]) {
  const own = new Map(rows.flatMap(r => r.objects.flatMap(o => (o.own ? [[`${o.kind} ${o.key}`, r.item.id] as const] : []))));
  const known = (await waitsOf(app, rows.map(r => r.item.id))).filter(l => l.origin === "ticket"), onBoard = new Set(own.values());
  for (const r of rows) {
    const ticket = r.objects.find(o => o.own);
    if (!ticket) continue;
    const wanted = new Set(ticket.links.flatMap(l => (l.waits ? own.get(`${l.kind} ${l.key}`) ?? [] : [])));
    for (const l of known) if (l.itemId === r.item.id && onBoard.has(l.waitsFor) && !wanted.has(l.waitsFor)) await removeLink(app, l.itemId, l.waitsFor, null);
    for (const id of wanted) if (!(await findLink(app, r.item.id, id))?.removedBy && !await problem(app, await getItem(app, r.item.id), await getItem(app, id))) await addLink(app, r.item.id, id, { origin: "ticket", by: null });
  }
}
/** 记下两边各计划到哪天：这一头改了日期就重新记；上游后来拖晚的不动，还知道原来排在它之后几天（./forecast.ts）。 */
export async function noteLinkDays(app: App, board: Board) {
  for (const l of await waitsOf(app, [...board.keys()])) {
    const item = board.get(l.itemId)!, up = board.get(l.waitsFor);
    if (!up || item.over || up.over) continue;
    if (l.due !== item.due) await noteDays(app, l, item.due, up.due);
    else if (!l.upstreamDue && up.due) await noteDays(app, l, l.due, up.due);
  }
}

onItemStatus(async (app, before, after) => {
  if (!moduleEnabled("tracking") || !isClosed(after.status) || isClosed(before.status)) return;
  const waiting = (await seqMap(await waitersOf(app, after.id), l => getItem(app, l.itemId))).filter(i => !isClosed(i.status)), rest = await openWaits(app, waiting.map(i => i.id), new Date());
  for (const item of waiting) {
    const still = rest.get(item.id)?.map(w => `「${w.title}」`).join("、");
    await addItemEvent(app, item.id, "updated", `${titleOf(after)}${after.status === "done" ? "做完了" : "取消了，不用再等它"}${still ? `，还在等${still}` : "，可以开始了"}`, "host");
    await changed(app, item);
    if (!still) for (const over of extensions("waitsOver")) over(app, item.id);
  }
});

/** 要等的都做完了、最后一件是最近两个工作日里做完的：下游可以开始了。`titles` 是群里能写的名字，外部单子的标题。 */
export async function justFreed(app: App, ids: readonly string[], at: Date): Promise<Map<string, { since: string; titles: string[] }>> {
  const links = await waitsOf(app, ids), busy = await openWaits(app, ids, at), out = new Map<string, { since: string; titles: string[] }>();
  for (const id of new Set(links.map(l => l.itemId))) {
    if (busy.has(id)) continue;
    const done = (await seqMap(links.filter(l => l.itemId === id), l => getItem(app, l.waitsFor))).filter(i => i.status === "done"), since = done.map(i => i.closedAt!).sort().at(-1);
    if (since && await workdaysFrom(app, since, at) < 2) out.set(id, { since, titles: await seqFlatMap(done, async i => await publicTitle(app, i) ?? []) });
  }
  return out;
}
