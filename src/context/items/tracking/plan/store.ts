import type { App } from "../../../../core/app.ts";
import { all, one, run } from "../../../../core/db.ts";
import { json, now } from "../../../../core/util.ts";
import { workdaysFrom } from "../days.ts";
import type { Need } from "./schema.ts";

/** 先后关系和里程碑怎么存（docs/v2/loops/team-tracking.md 第 9 节，kernel/db/migrations/0314.ts）。别处读写都经这里。 */
export type Origin = "manual" | "ticket" | "breakdown";
export type Link = {
  /** `itemId` 要等 `waitsFor` 做完。 */
  itemId: string; waitsFor: string; origin: Origin; addedBy: string | null; at: string;
  /** 这一头上次排日期时，两边各计划到哪天。 */
  due: string | null; upstreamDue: string | null;
};
type LinkRow = { item_id: string; waits_for: string; origin: Origin; added_by: string | null; due: string | null; upstream_due: string | null; created_at: string; removed_at: string | null; removed_by: string | null };
const toLink = (r: LinkRow): Link => ({ itemId: r.item_id, waitsFor: r.waits_for, origin: r.origin, addedBy: r.added_by, at: r.created_at, due: r.due, upstreamDue: r.upstream_due });
const marks = (list: readonly unknown[]) => list.map(() => "?").join(",");

/** 这几件各在等什么。 */
export const waitsOf = async (app: App, ids: readonly string[]) => (ids.length ? (await all<LinkRow>(app.db, `select * from item_links where removed_at is null and item_id in (${marks(ids)}) order by created_at,item_id,waits_for`, ...ids)).map(toLink) : []);
/** 哪几件在等这一件。 */
export const waitersOf = async (app: App, id: string) => (await all<LinkRow>(app.db, "select * from item_links where removed_at is null and waits_for=? order by created_at,item_id", id)).map(toLink);
export const findLink = async (app: App, itemId: string, waitsFor: string) => { const r = await one<LinkRow>(app.db, "select * from item_links where item_id=? and waits_for=?", itemId, waitsFor); return r && { ...toLink(r), removed: !!r.removed_at, removedBy: r.removed_by }; };

/** 连上，或者把去掉过的接回来。 */
export async function putLink(app: App, l: Pick<Link, "itemId" | "waitsFor" | "origin" | "addedBy">) {
  const at = now();
  if (!(await run(app.db, "update item_links set origin=?,added_by=?,due=null,upstream_due=null,created_at=?,removed_at=null,removed_by=null,updated_at=? where item_id=? and waits_for=?", l.origin, l.addedBy, at, at, l.itemId, l.waitsFor)).changes)
    await run(app.db, "insert into item_links(item_id,waits_for,origin,added_by,created_at,updated_at) values(?,?,?,?,?,?)", l.itemId, l.waitsFor, l.origin, l.addedBy, at, at);
}
export const dropLink = async (app: App, itemId: string, waitsFor: string, by: string | null) => (await run(app.db, "update item_links set removed_at=?,removed_by=?,updated_at=? where item_id=? and waits_for=? and removed_at is null", now(), by, now(), itemId, waitsFor)).changes > 0;
/** 两边现在计划到哪天，记成这一头排日期时的样子。 */
export const noteDays = (app: App, l: Link, due: string | null, upstreamDue: string | null) => run(app.db, "update item_links set due=?,upstream_due=?,updated_at=? where item_id=? and waits_for=?", due, upstreamDue, now(), l.itemId, l.waitsFor);

/** 在等的一件：它还没结束。`days` 是连上以后过了几个工作日。 */
export type Waiting = { id: string; title: string; ownerId: string; since: string; days: number };
/** 这几件各还在等哪些没结束的。设成“仅私下”的不写标题。 */
export async function openWaits(app: App, ids: readonly string[], now: Date): Promise<Map<string, Waiting[]>> {
  const out = new Map<string, Waiting[]>();
  if (ids.length) for (const r of await all<{ item_id: string; created_at: string; id: string; title: string; user_id: string; visibility: string }>(app.db, `select l.item_id,l.created_at,u.id,u.title,u.user_id,u.visibility from item_links l join items u on u.id=l.waits_for
    where l.removed_at is null and u.status not in ('done','cancelled','expired') and l.item_id in (${marks(ids)}) order by l.created_at,u.id`, ...ids))
    out.set(r.item_id, [...(out.get(r.item_id) ?? []), { id: r.id, title: r.visibility === "private" ? "一件事" : r.title, ownerId: r.user_id, since: r.created_at, days: await workdaysFrom(app, r.created_at, now) }]);
  return out;
}

export type Milestone = {
  id: string; lineId: string; name: string;
  /** `YYYY-MM-DD`。 */
  due: string | null; needs: Need[];
  /** 哪一轮起条件都满足；又差了就空回去。 */
  reachedAt: string | null;
};
type MilestoneRow = { id: string; item_id: string; name: string; due: string | null; needs: string; reached_at: string | null };
const toMilestone = (r: MilestoneRow): Milestone => ({ id: r.id, lineId: r.item_id, name: r.name, due: r.due, needs: json<Need[]>(r.needs, []), reachedAt: r.reached_at });
/** 一条线的里程碑，按日期，没写日期的在后。 */
export const milestonesOf = async (app: App, lineId: string) => (await all<MilestoneRow>(app.db, "select * from item_milestones where item_id=? and removed_at is null order by case when due is null then 1 else 0 end,due,created_at,id", lineId)).map(toMilestone);
export const findMilestone = async (app: App, id: string) => { const r = await one<MilestoneRow>(app.db, "select * from item_milestones where id=? and removed_at is null", id); return r ? toMilestone(r) : null; };
export async function putMilestone(app: App, m: Omit<Milestone, "reachedAt">, by: string) {
  const at = now(), needs = JSON.stringify(m.needs);
  if (!(await run(app.db, "update item_milestones set name=?,due=?,needs=?,updated_at=? where id=?", m.name, m.due, needs, at, m.id)).changes)
    await run(app.db, "insert into item_milestones(id,item_id,name,due,needs,added_by,created_at,updated_at) values(?,?,?,?,?,?,?,?)", m.id, m.lineId, m.name, m.due, needs, by, at, at);
}
export const dropMilestone = (app: App, id: string) => run(app.db, "update item_milestones set removed_at=?,updated_at=? where id=?", now(), now(), id);
export const noteReached = (app: App, id: string, reachedAt: string | null) => run(app.db, "update item_milestones set reached_at=?,updated_at=? where id=?", reachedAt, now(), id);
