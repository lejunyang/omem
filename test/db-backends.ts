import { expect } from "vitest";
import { all, dbBackend, exec, run, type Db, type SqlParams } from "../src/core/db.ts";
import { translate } from "../src/core/sql-dialect/index.ts";

/**
 * Test helpers for what SQLite and PostgreSQL do differently: query plans and injected write failures.
 * The run's backend comes from OMEM_TEST_DATABASE (test/postgres-test-db.ts); each helper looks at the
 * database it is given.
 */

/**
 * SQLite's `explain query plan` details (`SEARCH t USING INDEX …`, `SCAN t`), or null on PostgreSQL:
 * assertions on them are about SQLite's planner, so wrap them in `if (plan)`. Use postgresPlan for the
 * PostgreSQL side.
 */
export function sqlitePlan(db: Db, sql: string, ...params: SqlParams): string[] | null {
  if (dbBackend(db) !== "sqlite") return null;
  return all<{ detail: string }>(db, `explain query plan ${sql}`, ...params).map(row => String(row.detail));
}

/**
 * PostgreSQL's plan (EXPLAIN text, one node per line) for the statement as the translation layer sends it,
 * or null on SQLite. Read statements only.
 *
 * Which index PostgreSQL picks depends on table statistics, and test tables are nearly empty: the planner
 * breaks ties between indexes arbitrarily and would scan any table whole. So the plan answers a narrower
 * question than SQLite's: can these indexes serve the query? Inside a transaction that is rolled back,
 * the other indexes on the tables of `indexes` are dropped (except those backing a primary key or unique
 * constraint), those tables are sized like a real library's, and sequential scans, hash joins and merge
 * joins are switched off. A `Seq Scan on t` left in the plan then means no kept index can serve that part
 * of the query; an index named in it is one that can (usesIndex: with a condition). `dropOthers: false`
 * keeps the other indexes (still sizing the tables), for a statement that needs more of them than the test
 * names. The cluster user must
 * be a superuser (the test cluster's is): the sizing writes pg_class.
 */
export function postgresPlan(db: Db, sql: string, params: SqlParams = [], indexes: string[] = [], options: { dropOthers?: boolean } = {}): string | null {
  if (dbBackend(db) !== "postgres") return null;
  // The translation layer rewrites a recursive CTE only at the start of a statement (sql-dialect/recursive.ts),
  // not after `explain`: PostgreSQL would refuse the SQLite form (0A000).
  if (/^\s*with\s+recursive\b/i.test(sql)) throw new Error("postgresPlan：翻译层不改写 explain 后面的递归 CTE，这类语句没法看 PostgreSQL 的计划");
  exec(db, "begin");
  try {
    if (indexes.length) {
      const marks = indexes.map(() => "?").join(", ");
      const others = all<{ name: string }>(db, `select indexname as name from pg_indexes
        where schemaname = current_schema() and tablename in (select tablename from pg_indexes where schemaname = current_schema() and indexname in (${marks}))
          and indexname not in (${marks}) and indexname not in (select conname from pg_constraint)`, ...indexes, ...indexes);
      if (options.dropOthers !== false) for (const { name } of others) exec(db, `drop index "${name}"`);
      // Test tables hold a handful of rows, where reading one index whole costs the same as a lookup and the
      // planner breaks the tie arbitrarily. Size these tables like a real library's instead: analysed (so a
      // column of distinct values stays distinct), then a table with rows as a hundred thousand, an empty
      // one as never analysed (ten pages).
      const tables = all<{ name: string }>(db, `select distinct t.relname as name from pg_index i join pg_class c on c.oid = i.indexrelid
        join pg_class t on t.oid = i.indrelid where c.relname in (${marks})`, ...indexes);
      for (const { name } of tables) exec(db, `analyze "${name}"`);
      run(db, `update pg_class set relpages = 1, reltuples = case when pg_relation_size(oid) = 0 then -1 else 100000 end
        where oid in (select i.indrelid from pg_index i join pg_class c on c.oid = i.indexrelid where c.relname in (${marks}))`, ...indexes);
    }
    // json_each takes a short list in omem (ids, spaces), not the thousand rows PostgreSQL assumes.
    for (const { args } of all<{ args: string }>(db, `select pg_get_function_identity_arguments(p.oid) as args from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'omem_compat' and p.proname = 'json_each'`))
      exec(db, `alter function omem_compat.json_each(${args}) rows 10`);
    // Hash and merge joins read their inner side whole; switched off, a join shows whether an index can
    // look each row up (an `Index Cond` on the join column).
    exec(db, "set local enable_seqscan = off; set local enable_hashjoin = off; set local enable_mergejoin = off");
    return all<Record<string, unknown>>(db, `explain ${sql}`, ...params).map(row => String(Object.values(row)[0])).join("\n");
  } finally { exec(db, "rollback"); }
}

/**
 * Whether a PostgreSQL plan reads `index` with a condition on it (`Index Cond`), not as a whole-index walk
 * for its order or as a stand-in for the switched-off sequential scan.
 */
export function usesIndex(plan: string, index: string): boolean {
  const lines = plan.split("\n"), node = new RegExp(`\\b(using|on) ${index}\\b`);
  return lines.some((line, i) => {
    if (!node.test(line)) return false;
    const indent = line.search(/\S/);
    for (const next of lines.slice(i + 1)) {
      if (next.search(/\S/) <= indent || next.trim().startsWith("->")) return false;
      if (next.trim().startsWith("Index Cond:")) return true;
    }
    return false;
  });
}

/**
 * Both plans in one call, for tests that assert SQLite's plan and check the PostgreSQL side differently:
 * exactly one of the two is set. `indexes` go to postgresPlan; on PostgreSQL each must be used with a
 * condition (usesIndex), checked here.
 */
export function queryPlan(db: Db, sql: string, params: SqlParams = [], indexes: string[] = []): { sqlite: string; postgres: null } | { sqlite: null; postgres: string } {
  const sqlite = sqlitePlan(db, sql, ...params);
  if (sqlite) return { sqlite: sqlite.join("\n"), postgres: null };
  const postgres = postgresPlan(db, sql, params, indexes)!;
  for (const index of indexes) expect(usesIndex(postgres, index), `${index} 没有按条件使用：\n${postgres}`).toBe(true);
  return { sqlite: null, postgres };
}

let failures = 0;
const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`;
/**
 * Make writes to `table` fail with `message`: a trigger before `event` ("insert", "update", "update of
 * <columns>", "delete"), for each row where `when` holds. `when` is a SQLite condition on `new.` / `old.`;
 * on PostgreSQL it goes through the translation layer, so `json_extract` and the like work on both.
 *
 * Returns what the failure looks like to the code under test, for `toThrow(…)`: SQLite's error carries the
 * message. The PostgreSQL driver keeps only structured fields of a server error (never its text), so there
 * the trigger raises SQLSTATE P0001 with the message as the constraint name, and the matcher checks that.
 * Returns the trigger's name too, for `dropFailure`.
 */
export function failWrites(db: Db, table: string, event: string, message: string, when?: string) {
  const name = `omem_test_fail_${++failures}`;
  if (dbBackend(db) === "sqlite") {
    exec(db, `create trigger ${name} before ${event} on ${table}${when ? ` when ${when}` : ""} begin select raise(abort, ${quoted(message)}); end`);
    return { name, error: expect.objectContaining({ message: expect.stringContaining(message) }) as unknown as Error };
  }
  const condition = when ? translate(`select 1 where ${when}`, "postgres", {}).sql.replace(/^select 1 as "1" where /, "") : undefined;
  exec(db, `create function ${name}() returns trigger language plpgsql as $$ begin
      raise exception using errcode = 'P0001', message = ${quoted(message)}, constraint = ${quoted(message)};
    end $$;
    create trigger ${name} before ${event} on ${table} for each row${condition ? ` when (${condition})` : ""} execute function ${name}()`);
  return { name, error: expect.objectContaining({ sqlState: "P0001", constraint: message }) as unknown as Error };
}
/** Removes a failure failWrites added. */
export function dropFailure(db: Db, table: string, failure: { name: string }) {
  exec(db, dbBackend(db) === "sqlite" ? `drop trigger ${failure.name}` : `drop trigger ${failure.name} on ${table}; drop function ${failure.name}()`);
}
