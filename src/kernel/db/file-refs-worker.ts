import { openSqliteFile, sqliteExec, type Db } from "../../core/db.ts";
import { workerData } from "node:worker_threads";
import { backfillFileRefs } from "./file-refs.ts";
import { openDatabase, type DatabaseTarget } from "./database.ts";

// SQLite 传文件路径，外部库沿用服务的连接设置。
const target = workerData as string | DatabaseTarget;
const db: Db = typeof target === "string" ? openSqliteFile(target) : await openDatabase(target.home, target);
try {
  if (typeof target === "string") await sqliteExec(db, "pragma busy_timeout=5000");
  await backfillFileRefs(db);
} finally { db.close(); }
