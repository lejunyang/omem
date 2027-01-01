import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { openDb } from "../../../../src/core/db.ts";
import { run } from "../../../../src/kernel/db/sync.ts";
import { sqliteTestApp } from "../../../helpers.ts";
import { checkUpgraded, oldLibrary } from "./old-tables.ts";

// 另两种数据库的写在已经起好服务的地方：db-entry-postgres.test.ts 和 mysql/search-import.test.ts。
it("从旧的几张表升上来：记忆和问法接着用原来的向量，其余由第一次对账补齐，页面和需求点等着算向量", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-test-")), old = openDb(join(home, "omem.db"), { through: 345 });
  try { for (const sql of oldLibrary("x'0000803f00000000'")) run(old, sql); } finally { old.close(); }
  const app = await sqliteTestApp(home);
  try { await checkUpgraded(app); } finally { app.db.close(); rmSync(home, { recursive: true, force: true }); }
});
