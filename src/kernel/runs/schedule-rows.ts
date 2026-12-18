import { run, type Db } from "../../core/db.ts";

type Seed = { id: string; kind: string; cron: string; enabled: boolean };

/** Add a global schedule once. An existing row, including a scoped row under the same ID, wins. */
export function insertScheduleIfMissing(db: Db, { id, kind, cron, enabled }: Seed): boolean {
  return !!run(db, "insert or ignore into schedules(id,kind,cron,config,enabled) values(?,?,?,?,?)",
    id, kind, cron, "{}", Number(enabled)).changes;
}
