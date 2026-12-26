import { all, type Db } from "../../../core/db.ts";

export const IDLE_MEMORY_DAYS = 90;
const MIN_AUTOMATIC_RECALLS = 20;
export type IdleMemory = { id: string; subject: string; content: string; shown: number };

/** Off the main thread it is read by context/search/asks/ask-vectors.ts idleMemoriesAside. */
export const IDLE_SQL = `select m.id, m.subject, m.content, r.shown from (
    select memory_id, count(case when via in ('passive', 'lesson') then 1 end) as shown
    from memory_recalls
    where memory_id in (
      select value from json_each(?)
      union all select id from memories where ? = 1 and status = 'active'
    ) and at between ? and ?
    group by memory_id having max(used) = 0 and max(helped) = 0
  ) r join memories m on m.id = r.memory_id
  where r.shown >= ? and m.kind <> 'preference' order by r.shown desc, m.id`;

/**
 * Null selects all active memories for the owner's report. Only automatic recalls spend a slot.
 * A preference is followed, not cited: it is never idle by this measure.
 */
export function idleParams(candidates: { id: string }[] | null, asOf: string): (string | number)[] {
  const since = new Date(Date.parse(asOf) - IDLE_MEMORY_DAYS * 86_400_000).toISOString();
  return [JSON.stringify(candidates?.map(r => r.id) ?? []), candidates === null ? 1 : 0, since, asOf, MIN_AUTOMATIC_RECALLS];
}

/** On the caller's thread: inside the read process, or for a caller that has none. */
export async function idleMemories(db: Db, candidates: { id: string }[] | null, asOf: string) {
  return all<IdleMemory>(db, IDLE_SQL, ...idleParams(candidates, asOf));
}
