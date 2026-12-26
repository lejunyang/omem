import { expect } from "vitest";
import { all, dbBackend, dbThreads, exec, run, type Db, type SqlParams } from "../src/core/db.ts";
import type { MysqlDriver } from "../src/kernel/db/sql-driver/mysql-driver.ts";
import { translate } from "../src/kernel/db/sql-dialect/index.ts";

/**
 * Test helpers for query plans and injected write failures.
 * The run's backend comes from OMEM_TEST_DATABASE (test/test-database.ts); each helper looks at the
 * database it is given.
 */

/**
 * SQLite's `explain query plan` details (`SEARCH t USING INDEX …`, `SCAN t`), or null on PostgreSQL:
 * assertions on them are about SQLite's planner, so wrap them in `if (plan)`. Use postgresPlan for the
 * PostgreSQL side.
 */
export async function sqlitePlan(db: Db, sql: string, ...params: SqlParams): Promise<string[] | null> {
  if (dbBackend(db) !== "sqlite") return null;
  return (await all<{ detail: string }>(db, `explain query plan ${sql}`, ...params)).map(row => String(row.detail));
}

/** On small test tables MySQL may choose a scan even when an index can serve the condition. */
export async function mysqlPlan(db: Db, sql: string, params: SqlParams = []) {
  if (dbBackend(db) !== "mysql") return null;
  const rows = await all<{ table: string; type: string | null; key: string | null; possible_keys: string | null; Extra: string | null }>(db, "explain format=traditional " + sql, ...params);
  return { rows, possible: rows.flatMap(row => row.possible_keys?.split(",") ?? []) };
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
export async function postgresPlan(db: Db, sql: string, params: SqlParams = [], indexes: string[] = [], options: { dropOthers?: boolean } = {}): Promise<string | null> {
  if (dbBackend(db) !== "postgres") return null;
  await exec(db, "begin");
  try {
    if (indexes.length) {
      const marks = indexes.map(() => "?").join(", ");
      const others = await all<{ name: string }>(db, `select indexname as name from pg_indexes
        where schemaname = current_schema() and tablename in (select tablename from pg_indexes where schemaname = current_schema() and indexname in (${marks}))
          and indexname not in (${marks}) and indexname not in (select conname from pg_constraint)`, ...indexes, ...indexes);
      if (options.dropOthers !== false) for (const { name } of others) await exec(db, `drop index "${name}"`);
      // Test tables hold a handful of rows, where reading one index whole costs the same as a lookup and the
      // planner breaks the tie arbitrarily. Size these tables like a real library's instead: analysed (so a
      // column of distinct values stays distinct), then a table with rows as a hundred thousand, an empty
      // one as never analysed (ten pages).
      const tables = await all<{ name: string }>(db, `select distinct t.relname as name from pg_index i join pg_class c on c.oid = i.indexrelid
        join pg_class t on t.oid = i.indrelid where c.relname in (${marks})`, ...indexes);
      for (const { name } of tables) await exec(db, `analyze "${name}"`);
      await run(db, `update pg_class set relpages = 1, reltuples = case when pg_relation_size(oid) = 0 then -1 else 100000 end
        where oid in (select i.indrelid from pg_index i join pg_class c on c.oid = i.indexrelid where c.relname in (${marks}))`, ...indexes);
    }
    // json_each takes a short list in omem (ids, spaces), not the thousand rows PostgreSQL assumes.
    for (const { args } of await all<{ args: string }>(db, `select pg_get_function_identity_arguments(p.oid) as args from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'omem_compat' and p.proname = 'json_each'`))
      await exec(db, `alter function omem_compat.json_each(${args}) rows 10`);
    // Hash and merge joins read their inner side whole; switched off, a join shows whether an index can
    // look each row up (an `Index Cond` on the join column).
    await exec(db, "set local enable_seqscan = off; set local enable_hashjoin = off; set local enable_mergejoin = off");
    return (await all<Record<string, unknown>>(db, `explain ${sql}`, ...params)).map(row => String(Object.values(row)[0])).join("\n");
  } finally { await exec(db, "rollback"); }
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

// 小样本时 MySQL 可能选全表扫描。和大表计划检查一样，核对哪些索引能按条件取行。
export async function queryPlan(db: Db, sql: string, params: SqlParams = [], indexes: string[] = []) {
  const sqlite = await sqlitePlan(db, sql, ...params);
  if (sqlite) return { sqlite: sqlite.join("\n"), postgres: null, mysql: null };
  const mysql = await mysqlPlan(db, sql, params);
  if (mysql) {
    for (const index of indexes) expect(mysql.possible, sql).toContain(index.endsWith("_pkey") ? "PRIMARY" : index);
    return { sqlite: null, postgres: null, mysql: mysql.rows };
  }
  const postgres = (await postgresPlan(db, sql, params, indexes))!;
  for (const index of indexes) expect(usesIndex(postgres, index), `${index} 没有按条件使用：\n${postgres}`).toBe(true);
  return { sqlite: null, postgres, mysql: null };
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
export async function failWrites(db: Db, table: string, event: string, message: string, when?: string) {
  const name = `omem_test_fail_${++failures}`;
  if (dbBackend(db) === "sqlite") {
    await exec(db, `create trigger ${name} before ${event} on ${table}${when ? ` when ${when}` : ""} begin select raise(abort, ${quoted(message)}); end`);
    return { name, error: expect.objectContaining({ message: expect.stringContaining(message) }) as unknown as Error };
  }
  const mysql = dbBackend(db) === "mysql";
  const condition = when ? translate(`select 1 where ${when}`, mysql ? "mysql" : "postgres", {}).sql.replace(/^select 1 as "1" where /, "") : undefined;
  if (mysql) {
    // MySQL 没有 UPDATE OF。这里注入失败的用例都实际改变了指定列。
    const [action, columns] = event.split(" of ");
    const changed = columns?.split(/,\s*/).map(c => `not (old."${c}" <=> new."${c}")`).join(" or ");
    const filters = [changed, condition].filter(Boolean).map(s => `(${s})`).join(" and ");
    // 驱动只保留错误码。给每个触发器单独的编号，区分同一库的几处失败。
    const errno = 50000 + failures;
    const signal = `signal sqlstate '45000' set mysql_errno=${errno}, message_text=${quoted(message)}`;
    await (dbThreads(db) as MysqlDriver).native(`create trigger ${name} before ${action} on ${table} for each row
      ${filters ? `begin if ${filters} then ${signal}; end if; end` : signal}`);
    return { name, error: expect.objectContaining({ sqlState: "45000", errno }) as unknown as Error };
  }
  await exec(db, `create function ${name}() returns trigger language plpgsql as $$ begin
      raise exception using errcode = 'P0001', message = ${quoted(message)}, constraint = ${quoted(message)};
    end $$;
    create trigger ${name} before ${event} on ${table} for each row${condition ? ` when (${condition})` : ""} execute function ${name}()`);
  return { name, error: expect.objectContaining({ sqlState: "P0001", constraint: message }) as unknown as Error };
}
/** Removes a failure failWrites added. */
export async function dropFailure(db: Db, table: string, failure: { name: string }) {
  if (dbBackend(db) === "mysql") { await (dbThreads(db) as MysqlDriver).native(`drop trigger ${failure.name}`); return; }
  await exec(db, dbBackend(db) === "sqlite" ? `drop trigger ${failure.name}` : `drop trigger ${failure.name} on ${table}; drop function ${failure.name}()`);
}
