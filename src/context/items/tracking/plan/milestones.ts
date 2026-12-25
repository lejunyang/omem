import { seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all } from "../../../../core/db.ts";
import { HttpError, newId, now as stamp } from "../../../../core/util.ts";
import { audit } from "../../../../kernel/identity/permissions.ts";
import { moduleEnabled } from "../../../../kernel/modules/switch.ts";
import { addChange } from "../../changes/changes.ts";
import { getItem, isClosed, type Item } from "../../store.ts";
import { trackingOverview } from "../overview.ts";
import { milestoneReached } from "../push/changes.ts";
import { requireTier } from "../classify.ts";
import { boardOf, piecesOf, type Board } from "./board.ts";
import { isReached, needProgress } from "./forecast.ts";
import { noteLinkDays, syncTicketLinks } from "./links.ts";
import type { Need } from "./schema.ts";
import { dropMilestone, findMilestone, milestonesOf, noteReached, putMilestone, type Milestone } from "./store.ts";

/** 线上的里程碑（docs/v2/loops/team-tracking.md 4.2）：改，和每轮看到了没有。 */
export async function requireMilestone(app: App, line: Item, id: string): Promise<Milestone> {
  const m = await findMilestone(app, id);
  if (m?.lineId !== line.id) throw new HttpError(404, "这个里程碑已经没有了");
  return m;
}
export async function saveMilestone(app: App, line: Item, by: string, input: { name: string; due: string | null; needs: Need[] }, id = newId("ms")): Promise<string> {
  const board = await boardOf(app, line.id, new Date());
  // 已经移出这条线的不再算。
  const needs = await seqMap(input.needs, async (n): Promise<Need> => {
    if ("tier" in n.who) { await requireTier(app, line.spaceId, n.who.tier); return n; }
    const items = n.who.items.filter(i => board.has(i));
    if (!items.length) throw new HttpError(400, `「${input.name}」要的事项不在这条线下面`);
    return { ...n, who: { items } };
  });
  await putMilestone(app, { id, lineId: line.id, name: input.name, due: input.due, needs }, by);
  await audit(app, by, "line.milestone", line.id, { id, name: input.name, due: input.due, needs });
  await settleMilestones(app, line, board);
  await app.emit({ type: "changed", entity: "item", id: line.id, spaceId: line.spaceId });
  return id;
}
export async function removeMilestone(app: App, line: Item, by: string, id: string) {
  const { name } = await requireMilestone(app, line, id);
  await dropMilestone(app, id);
  await audit(app, by, "line.milestone", line.id, { id, name, removed: true });
  await app.emit({ type: "changed", entity: "item", id: line.id, spaceId: line.spaceId });
}

/** 条件都满足的那一轮记下时间，写进线的时间线；后来又差了就空回去。 */
export async function settleMilestones(app: App, line: Item, board: Board) {
  for (const m of await milestonesOf(app, line.id)) {
    const reached = isReached(m, board);
    if (reached === !!m.reachedAt) continue;
    const at = stamp(), left = new Set(m.needs.flatMap(n => needProgress(n, board).left)).size;
    await noteReached(app, m.id, reached ? at : null);
    await addChange(app, { itemId: line.id, type: reached ? "result" : "info", origin: "line", source: `event:milestone:${m.id}@${at}`,
      summary: reached ? `里程碑「${m.name}」达成了` : `里程碑「${m.name}」又没到齐：${left ? `还差 ${left} 件` : "要的几件都不在线上了"}` });
    if (reached) await milestoneReached(app, line, m);
  }
}

/**
 * 定时 object-poll 读完单子以后（loops/flows/module.ts）：外部单子上写着的先后、两边计划的日期、里程碑到了没有。
 * 没有先后和里程碑的空间不看。
 */
export async function planRound(app: App, now = new Date()) {
  if (!moduleEnabled("tracking")) return;
  const spaces = await all<{ id: string }>(app.db, `select distinct i.space_id id from items i join item_materials m on m.item_id=i.id and m.kind='object' join flow_objects o on o.id=m.ref
      where i.status not in ('candidate','done','cancelled','expired') and cast(o.facts as text) like '%"waits"%'
    union select distinct i.space_id id from items i join item_links l on l.item_id=i.id where i.status not in ('candidate','done','cancelled','expired') and l.origin='ticket' and l.removed_at is null`);
  for (const { id } of spaces) await syncTicketLinks(app, (await trackingOverview(app, id, null, now.getTime())).rows);
  const read = new Map(), linked = await all<{ id: string; up: string }>(app.db, "select l.item_id id,l.waits_for up from item_links l join items i on i.id=l.item_id where l.removed_at is null and i.status not in ('candidate','done','cancelled','expired')");
  await noteLinkDays(app, await piecesOf(app, [...new Set(linked.flatMap(l => [l.id, l.up]))], now, read));
  for (const { id } of await all<{ id: string }>(app.db, "select distinct item_id id from item_milestones where removed_at is null")) {
    const line = await getItem(app, id);
    if (!isClosed(line.status)) await settleMilestones(app, line, await boardOf(app, id, now, read));
  }
}
