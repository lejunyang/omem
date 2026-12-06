import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { findPostgres, withPostgres } from "./sql-pg-check.ts";
import { inspectDriver } from "../src/core/sql-driver/dependencies.ts";
import { PostgresDriver } from "../src/core/sql-driver/index.ts";

const distribution = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return { samples: sorted.length, p50: sorted[Math.ceil(sorted.length * 0.5) - 1], p95: sorted[Math.ceil(sorted.length * 0.95) - 1], mean: values.reduce((sum, n) => sum + n, 0) / values.length };
};
/** Reads only invented data in a new cluster. No network install or existing database access. */
export async function benchmarkDriver(installation: string) {
  const tools = findPostgres();
  if (!tools || process.platform === "win32" || process.getuid?.() === 0) throw new Error("需要可运行 initdb 的 PostgreSQL 工具；Windows 的 Unix socket 实验跳过");
  const status = inspectDriver(installation); if (!status.ready) throw new Error(status.message);
  return withPostgres(tools, async pg => {
    const dir = join(pg.dir, "driver"); cpSync(installation, dir, { recursive: true });
    const driver = new PostgresDriver({ dir, connection: { host: pg.dir, user: "postgres", database: "postgres", connectionTimeoutMillis: 5000 } });
    try {
      const version = String(driver.get("select version() as version")!.version).match(/^PostgreSQL \d+\.\d+/)![0];
      const hit: number[] = [], miss: number[] = [], all: number[] = [], iterate: number[] = [];
      const sql = "select cast(? as integer) as n";
      for (let i = 0; i < 100; i++) driver.get(sql, i);
      for (let i = 0; i < 3000; i++) {
        let start = performance.now(); const row = driver.get(sql, i); hit.push(performance.now() - start);
        if (row?.n !== i) throw new Error("小查询结果不一致");
      }
      // Separate batches keep the hot plan from being evicted by the 3,000 distinct cold plans.
      for (let i = 0; i < 3000; i++) {
        const start = performance.now(); const row = driver.get(`${sql} /* cache miss ${i} */`, i); miss.push(performance.now() - start);
        if (row?.n !== i) throw new Error("未命中缓存的小查询结果不一致");
      }
      const large = "select i as id,repeat('x',120) as body from generate_series(1,10000) i";
      driver.all(large);
      for (let i = 0; i < 20; i++) {
        let start = performance.now(); const rows = driver.all(large); all.push(performance.now() - start);
        if (rows.length !== 10000) throw new Error("大结果行数不一致");
        start = performance.now(); let n = 0; for (const _row of driver.iterate(large)) n++; iterate.push(performance.now() - start);
        if (n !== 10000) throw new Error("迭代行数不一致");
      }
      return { date: new Date().toISOString(), timezone: "UTC", version, node: process.version, unit: "ms", smallCacheHit: distribution(hit), smallCacheMiss: distribution(miss), all10000: distribution(all), iterate10000: distribution(iterate) };
    } finally { driver.close(); }
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.env.OMEM_SQL_DRIVER_DIR;
  if (!dir) throw new Error("先在临时目录安装驱动，再设置 OMEM_SQL_DRIVER_DIR");
  const result = await benchmarkDriver(dir);
  const text = JSON.stringify(result, null, 2) + "\n";
  const index = process.argv.indexOf("--out"); if (index >= 0) writeFileSync(process.argv[index + 1], text);
  process.stdout.write(text);
}
