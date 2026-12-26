import { dbBackend, mysqlRows, tx } from "../../../core/db.ts";
import type { App } from "../../../core/app.ts";
import { PostgresTextSwitch } from "../postgres/postgres-text-switch.ts";
import { MysqlTextIndex } from "../mysql/mysql-text-index.ts";
import { prepareTextBatch, writeTextBatch } from "../text-reindex.ts";

export async function rebuildImportedText(app: App, check: () => void, log: (text: string) => void) {
  const db = app.db;
  if (dbBackend(db) === "mysql") {
    const index = new MysqlTextIndex(db);
    for (const kind of ["chunk", "page", "memory", "requirement"] as const) {
      const item = "@text:" + kind;
      const [progress] = await mysqlRows<{ state: string; pos: string }>(db,
        'select state,"cursor" pos from omem_import_progress where item=?', [item]);
      if (progress.state === "done") continue;
      let after = progress.pos;
      log(`  全文索引：正在建 ${kind}`);
      for (;;) {
        check();
        const args = { job: "full" as const, after, limit: 500 };
        const prepared = await prepareTextBatch(app, index, kind, args);
        const { nextCursor, done } = prepared.result;
        await tx(db, async () => {
          await writeTextBatch(db, index, kind, args, prepared);
          await mysqlRows(db, 'update omem_import_progress set state=?,"cursor"=? where item=?', [done ? "done" : "copying", nextCursor, item]);
        });
        if (done) break;
        after = nextCursor;
      }
    }
    return true;
  }
  const index = await PostgresTextSwitch.open(app, db);
  if (!(await index.state())?.building) return true;
  let last = performance.now(), steps = 0;
  for (;;) {
    check();
    if (await index.step(500)) return true;
    steps++;
    if (performance.now() - last > 15000) {
      last = performance.now();
      log(`  全文索引：正在建 ${(await index.state())?.kind ?? ""}（已提交 ${steps} 批，每批最多 500 条）…`);
    }
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}
