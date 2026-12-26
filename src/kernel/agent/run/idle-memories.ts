import { all, type Db } from "../../../core/db.ts";

export const IDLE_MEMORY_DAYS = 90;
const MIN_AUTOMATIC_RECALLS = 20;
export type IdleMemory = { id: string; subject: string; content: string; shown: number };

// 两支只走一支。指定记忆走 (memory_id, at) 索引，洞察按时间筛一遍召回记录，汇总完再按主键查记忆。
export const IDLE_SQL = `select m.id, m.subject, m.content, r.shown from (
    select memory_id, count(case when via in ('passive', 'lesson') then 1 end) as shown
    from (
      select memory_id, via, used, helped from memory_recalls
      where memory_id in (select value from json_each(?)) and at between ? and ?
      union all
      select memory_id, via, used, helped from memory_recalls where ? = 1 and at between ? and ?
    ) recalls
    group by memory_id having max(used) = 0 and max(helped) = 0
  ) r join memories m on m.id = r.memory_id
  where (? = 0 or m.status = 'active') and r.shown >= ? and m.kind <> 'preference' order by r.shown desc, m.id`;

/**
 * Null selects all active memories for the owner's report. Only automatic recalls spend a slot.
 * A preference is followed, not cited: it is never idle by this measure.
 */
export function idleParams(candidates: { id: string }[] | null, asOf: string): (string | number)[] {
  const since = new Date(Date.parse(asOf) - IDLE_MEMORY_DAYS * 86_400_000).toISOString();
  const report = Number(candidates === null);
  return [JSON.stringify(candidates?.map(r => r.id) ?? []), since, asOf, report, since, asOf, report, MIN_AUTOMATIC_RECALLS];
}

/** On the caller's thread: inside the read process, or for a caller that has none. */
export async function idleMemories(db: Db, candidates: { id: string }[] | null, asOf: string) {
  return all<IdleMemory>(db, IDLE_SQL, ...idleParams(candidates, asOf));
}
