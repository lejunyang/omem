import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const pgMode = process.env.OMEM_TEST_DATABASE === "postgres";
export const mysqlMode = process.env.OMEM_TEST_DATABASE === "mysql";
export const testBackend = pgMode ? "postgres" : mysqlMode ? "mysql" : "sqlite";

// SQLite 文件、FTS5、WAL 等专用测试把原因写在调用处。
const noted = new Set<string>();
export function sqliteOnly(reason: string): boolean {
  if (testBackend === "sqlite") return false;
  if (!noted.has(reason)) { noted.add(reason); console.log(`[${pgMode ? "PostgreSQL" : "MySQL"} 跳过] ${reason}`); }
  return true;
}

export const POOL = "omem_t_";
// 两种会话锁都可重入。并发开两个目录时，发出加锁请求前就得占位。
// 进程退出时数据库自动放锁，下一进程拿到后先清库。
const held = new Set<string>();
export async function claimTestDatabase(names: string[], lock: (name: string) => Promise<boolean>) {
  for (const name of names) {
    if (held.has(name)) continue;
    held.add(name);
    if (await lock(name)) return { name, fresh: false };
    held.delete(name);
  }
  const name = `${POOL}${process.pid}_${randomBytes(4).toString("hex")}`;
  held.add(name);
  await lock(name);
  return { name, fresh: true };
}

/** 同一个目录关掉再开，保留原来的库。PostgreSQL 在 App.open 后调用库里的重置函数。 */
export async function useDatabaseHome(home: string) {
  const path = join(home, "config.json");
  const raw = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  if (raw.database?.backend === testBackend && raw.database[testBackend]?.database) return;
  const pg = pgMode ? await (await import("./postgres-test-db.ts")).postgresDatabase() : undefined;
  const database = pg?.database ?? await (await import("./mysql-test-db.ts")).mysqlDatabase();
  mkdirSync(home, { recursive: true });
  writeFileSync(path, JSON.stringify({ ...raw, database }, null, 2));
  return pg?.reset;
}
