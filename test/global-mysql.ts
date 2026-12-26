import { join } from "node:path";
import { findMysql, startMysql } from "../scripts/sql-mysql-check.ts";
import { installDriver, mysqlManifest } from "../src/kernel/db/sql-driver/dependencies.ts";
import { mysqlTemplate } from "./mysql-test-db.ts";

export default async function setup() {
  const tools = findMysql();
  if (!tools) throw new Error("OMEM_TEST_DATABASE=mysql 需要 PATH 或 OMEM_MYSQL_BIN 里的 mysqld、mysql 和 mysqladmin");
  const server = await startMysql(tools, false, ["--max-connections=400", "--max-prepared-stmt-count=102400", "--innodb-buffer-pool-size=256M"]);
  try {
    const { host, port, user, password } = server.connection;
    const dir = process.env.OMEM_MYSQL_DRIVER_DIR ?? join(server.dir, "driver");
    if (!process.env.OMEM_MYSQL_DRIVER_DIR) installDriver(dir, { manifest: mysqlManifest });
    process.env.OMEM_SQL_DRIVER_DIR = process.env.OMEM_MYSQL_DRIVER_DIR = dir;
    process.env.OMEM_MYSQL_PASSWORD = password;
    delete process.env.OMEM_MYSQL_URL;
    const start = performance.now();
    process.env.OMEM_TEST_MYSQL = JSON.stringify(await mysqlTemplate({ host, port, user }));
    console.log(`[MySQL] 测试共用临时实例 ${host}:${port}，准备模板用了 ${Math.round(performance.now() - start)} 毫秒`);
    console.log("[MySQL 跳过] PostgreSQL 真库测试需要独立的 pg 驱动和集群，当前使用 mysql2");
  } catch (error) { await server.stop(); throw error; }
  return () => server.stop();
}
