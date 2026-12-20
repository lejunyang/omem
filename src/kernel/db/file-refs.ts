import { stmt, tx, run, type Db } from "../../core/db.ts";
/** On an upgraded database only. The caller runs this in a worker; short transactions yield the writer lock. */
export function backfillFileRefs(db: Db) {
  for (const table of ["sources", "messages", "lark_messages", "run_events"]) {
    const pending = stmt(db, "select pos,last from stored_file_backfill where origin=?");
    const fill = stmt(db, `insert or ignore into stored_file_refs select ?,ref,name,target from file_refs_${table}
      where pos>? and pos<=? and typeof(name)='text' and name!='' and target is not null`);
    for (;;) {
      const more = tx(db, () => {
        const cursor = pending.get(table);
        if (!cursor) return false;
        const end = Math.min(Number(cursor.last), Number(cursor.pos) + 2048);
        fill.run(table, cursor.pos, end);
        if (end === cursor.last) run(db, "delete from stored_file_backfill where origin=?", table);
        else run(db, "update stored_file_backfill set pos=? where origin=?", end, table);
        return true;
      });
      if (!more) break;
    }
  }
}
