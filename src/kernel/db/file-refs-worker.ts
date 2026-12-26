import { openSqliteFile, sqliteExec, type Db } from "../../core/db.ts";
import { workerData } from "node:worker_threads";
import { backfillFileRefs } from "./file-refs.ts";
import { openPostgresDb } from "./sql-driver/open.ts";
import type { DatabaseTarget } from "./database.ts";

// The SQLite file path, or the PostgreSQL target: the worker opens its own connection either way.
const target = workerData as string | DatabaseTarget;
const db: Db = typeof target === "string" ? openSqliteFile(target) : await openPostgresDb(target.home, target);
try {
  if (typeof target === "string") await sqliteExec(db, "pragma busy_timeout=5000");
  await backfillFileRefs(db);
} finally { db.close(); }
