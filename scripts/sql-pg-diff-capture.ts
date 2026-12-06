// Test setup used only by sql-pg-diff. Snapshots are taken before test-owned handles close.
import { afterEach } from "vitest";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../src/core/db.ts";
import { observeSqlResults, type SqlInvocation } from "../src/core/sql-record.ts";
const directory = process.env.OMEM_SQL_DIFF_SNAPSHOTS!;
const calls = new WeakMap<object, SqlInvocation[]>();
let serial = 0, takingSnapshot = false;
mkdirSync(directory, { recursive:true, mode:0o700 });
observeSqlResults((db,call) => {
  if (takingSnapshot) return;
  let list = calls.get(db);
  if (!list) {
    list = []; calls.set(db,list);
    const close = db.close.bind(db);
    db.close = () => {
      const snapshot = join(directory,`${process.pid}-${serial++}.sqlite`);
      takingSnapshot = true;
      try {
        exec(db, `vacuum into '${snapshot.replaceAll("'","''")}'`);
        appendFileSync(join(directory,"snapshots.jsonl"),JSON.stringify({ snapshot,calls:list })+"\n", { mode:0o600 });
      } finally { takingSnapshot = false; close(); }
    };
  }
  list.push(call);
});

// Drain reporter messages between synchronous test fixtures, including snapshot export.
afterEach(async () => { await new Promise<void>(resolve => setImmediate(resolve)); });
