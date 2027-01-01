import { parentPort, workerData } from "node:worker_threads";
import type { App } from "../../../../src/core/app.ts";
import { PostgresDriver } from "../../../../src/kernel/db/sql-driver/index.ts";
import { sqlDriverDb, one, run, tx } from "../../../../src/core/db.ts";
import { PostgresTextSwitch } from "../../../../src/context/search/postgres/postgres-text-switch.ts";
import type { TextRecord } from "../../../../src/context/search/text-index.ts";
const { connection, dir, parentPid, record } = workerData as { connection: { host: string; user: string; database: string }; dir: string; parentPid: number; record: TextRecord };
const writer = new PostgresDriver({ dir, connection }), monitor = new PostgresDriver({ dir, connection });
try {
  const db = sqlDriverDb(writer), observer = sqlDriverDb(monitor);
  const index = await PostgresTextSwitch.open({} as App, db); // put only uses the caller's connection.
  await tx(db, async () => {
    await run(db, "update search_rows set text=text where id=?", Number(record.id));
    parentPort!.postMessage("locked");
    const deadline = Date.now() + 10000;
    while (!(await one<{ blocked: number }>(observer, "select exists(select 1 from pg_stat_activity where pid=? and wait_event_type='Lock') blocked", parentPid))!.blocked) {
      if (Date.now() > deadline) throw new Error("rebuild never waited for the row");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await index.put("row", [record]);
  });
  parentPort!.postMessage("done");
} catch (error) { parentPort!.postMessage({ error: String(error) }); }
finally { await writer.close(); await monitor.close(); parentPort!.close(); }
