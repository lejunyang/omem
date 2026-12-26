import type { App } from "../../../../core/app.ts";
import { all, one } from "../../../../core/db.ts";
import { json } from "../../../../core/util.ts";
import { BREAKDOWN_KIND, type BreakdownChange } from "./schema.ts";

/** 一条线现在拆到哪一步：有没有等确认的表，助手的那次运行怎么样了。 */
export const laneOf = (lineId: string) => `line-breakdown:${lineId}`;
export const openBreakdown = async (app: App, lineId: string) => (await all<{ id: string; version: string; origin: string; change: string }>(app.db, "select id,version,origin,change from proposals where kind=? and state='pending' order by created_at desc", BREAKDOWN_KIND))
  .map(p => ({ id: p.id, version: p.version, by: json<{ userId: string | null }>(p.origin, { userId: null }).userId, change: json<BreakdownChange>(p.change, { lineId: "", spaceId: "", rows: [], milestones: [] }) })).find(p => p.change.lineId === lineId);
/** `run` 是助手最近 7 天里去拆的那次；交过表的不再写，看表就行。 */
export async function breakdownState(app: App, lineId: string) {
  const p = await openBreakdown(app, lineId), r = await one<{ id: string; status: string; created_at: string }>(app.db, "select id,status,created_at from runs where lane=? and created_at>? order by created_at desc,id desc limit 1", laneOf(lineId), new Date(Date.now() - 7 * 86_400_000).toISOString());
  const handed = r && (await all<{ origin: string }>(app.db, "select origin from proposals where kind=? and created_at>=?", BREAKDOWN_KIND, r.created_at)).some(x => json<{ runId?: string }>(x.origin, {}).runId === r.id);
  return { proposal: p ? { id: p.id, rows: p.change.rows.filter(x => !x.item).length } : null, run: r && !handed ? { id: r.id, status: r.status } : null };
}
