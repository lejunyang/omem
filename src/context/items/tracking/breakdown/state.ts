import type { App } from "../../../../core/app.ts";
import { all, one } from "../../../../core/db.ts";
import { json } from "../../../../core/util.ts";
import { BREAKDOWN_KIND, type BreakdownChange } from "./schema.ts";

/** 一条线现在拆到哪一步：有没有等确认的表，助手的那次运行怎么样了。 */
export const laneOf = (lineId: string) => `line-breakdown:${lineId}`;
export const openBreakdown = (app: App, lineId: string) => all<{ id: string; version: string; origin: string; change: string }>(app.db, "select id,version,origin,change from proposals where kind=? and state='pending' order by created_at desc", BREAKDOWN_KIND)
  .map(p => ({ id: p.id, version: p.version, by: json<{ userId: string | null }>(p.origin, { userId: null }).userId, change: json<BreakdownChange>(p.change, { lineId: "", spaceId: "", rows: [], milestones: [] }) })).find(p => p.change.lineId === lineId);
export function breakdownState(app: App, lineId: string) {
  const p = openBreakdown(app, lineId), r = one<{ id: string; status: string }>(app.db, "select id,status from runs where lane=? order by created_at desc,id desc limit 1", laneOf(lineId));
  return { proposal: p ? { id: p.id, rows: p.change.rows.filter(x => !x.item).length } : null, run: r ?? null };
}
