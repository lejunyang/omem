import { openSqliteFile, sqliteExec } from "./db.ts";
import { workerData } from "node:worker_threads";
import { backfillFileRefs } from "./file-refs.ts";

const db = openSqliteFile(workerData);
try {
  sqliteExec(db, "pragma busy_timeout=5000");
  backfillFileRefs(db);
} finally { db.close(); }
