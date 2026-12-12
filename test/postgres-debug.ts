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
type Statement = Record<string, unknown>;
const proto = PostgresDriver.prototype as unknown as { stmt(sql: string): Statement; exec(sql: string): void };
const stmt = proto.stmt, exec = proto.exec;
proto.stmt = function (this: unknown, sql: string) {
  let statement: Statement;
  try { statement = stmt.call(this, sql); } catch (error) { record(sql, error); throw error; }
  for (const method of ["all", "get", "run", "iterate", "columns"]) {
    const original = statement[method];
    if (typeof original === "function") statement[method] = (...args: unknown[]) => { try { return original.apply(statement, args); } catch (error) { record(sql, error); throw error; } };
  }
  return statement;
};
proto.exec = function (this: unknown, sql: string) { try { return exec.call(this, sql); } catch (error) { record(sql, error); throw error; } };
