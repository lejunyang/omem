import { rmSync, writeFileSync } from "node:fs";
import type { Db } from "../../../core/db.ts";
import { openSqliteFile } from "../../../core/db.ts";
import { buildGraph, buildThreads } from "./vector-graph-build.ts";
import { buildingFile } from "./vector-graph.ts";

// Builds one space's graph (search/vector-graph-build.ts) and exits: 0 written, 2 nothing to build, 1 failed.
// Arguments: <database: SQLite file or DatabaseTarget JSON> <space> <dir> <file key> <generation> <threads>.
const [target, space, dir, key, gen, threads] = process.argv.slice(2);
process.removeAllListeners("warning");
let db: Db;
if (target.startsWith("{")) {
  const { openPostgresDb, openMysqlDb, selectedBackend } = await import("../../../kernel/db/sql-driver/open.ts");
  const t = JSON.parse(target);
  db = selectedBackend(t) === "mysql" ? await openMysqlDb(t.home, t, { readOnly: true }) : await openPostgresDb(t.home, t);
} else {
  db = openSqliteFile(target, { readOnly: true, timeout: 5000 });
}
const marker = buildingFile(dir, key);
writeFileSync(marker, String(process.pid));
let code = 1;
try {
  code = await buildGraph(db, space, dir, key, Number(gen), Number(threads) || buildThreads()) ? 0 : 2;
} catch (e) {
  console.warn(`[omem] 向量图索引构建失败（${space}）：${(e as Error).message}`);
} finally {
  rmSync(marker, { force: true });
}
process.exit(code);
