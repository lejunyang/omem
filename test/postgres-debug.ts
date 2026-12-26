// OMEM_TEST_PG_DEBUG=<directory>: for sorting out failures on PostgreSQL. The driver's errors carry only a
// category and SQLSTATE (no server text, no values); this records, per test process, which application SQL
// failed in which test, and why the translation refused it. The server's own message and the translated
// statement are in the cluster's log (OMEM_TEST_PG_LOG, test/global-postgres.ts). Test runs only.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { PostgresDriver } from "../src/kernel/db/sql-driver/index.ts";
import { translate } from "../src/kernel/db/sql-dialect/index.ts";

const dir = process.env.OMEM_TEST_PG_DEBUG!;
mkdirSync(dir, { recursive: true });
const file = join(dir, `${process.pid}.jsonl`);

function record(sql: string, error: unknown) {
  const e = error as { category?: string; sqlState?: string; message?: string };
  const state = expect.getState();
  const unsupported = e.category === "sql" && !e.sqlState ? translate(sql, "postgres").unsupported.map(u => `${u.code}: ${u.message}`) : undefined;
  appendFileSync(file, JSON.stringify({ file: state.testPath, test: state.currentTestName, sql: sql.slice(0, 4000), category: e.category, sqlState: e.sqlState, message: e.category ? undefined : String(e.message).slice(0, 300), unsupported }) + "\n");
}
const proto = PostgresDriver.prototype;
const { read, write, scan } = proto;
proto.read = async function (how, sql, params) {
  try { return await read.call(this, how, sql, params); }
  catch (error) { record(sql, error); throw error; }
};
proto.write = async function (how, sql, params, mode) {
  try { return await write.call(this, how, sql, params, mode); }
  catch (error) { record(sql, error); throw error; }
};
proto.scan = async function* (sql, params) {
  try { yield* scan.call(this, sql, params); }
  catch (error) { record(sql, error); throw error; }
};
