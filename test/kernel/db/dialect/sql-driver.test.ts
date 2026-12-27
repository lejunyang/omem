import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { outputValue, reorderParameters, safeInteger } from "../../../../src/kernel/db/sql-driver/values.ts";
import { driverError, SqlDriverError } from "../../../../src/kernel/db/sql-driver/errors.ts";
import { sqliteErrorKind } from "../../../../src/kernel/db/sql-record.ts";
import { isHostBug } from "../../../../src/kernel/base/diagnostics/tool-bugs.ts";
import { translate } from "../../../../src/kernel/db/sql-dialect/index.ts";
import { PostgresDriver } from "../../../../src/kernel/db/sql-driver/index.ts";
import { appendRowid, defaultMetadata, scalarProjections, eachProjections, scriptWithHistory } from "../../../../src/kernel/db/sql-driver/metadata.ts";
import * as pg from "../../../../src/kernel/db/sql-driver/postgres.ts";
import type { Transport } from "../../../../src/kernel/db/sql-driver/types.ts";

const column = (oid: number) => ({ oid, type: String(oid), name: "value" });
describe("driver values and parameters", () => {
  it.each([0, 42, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER])("reads safe integer %s", n => { expect(safeInteger(String(n))).toBe(n); });
  it.each(["9007199254740992", "-9007199254740992"])("rejects integer overflow %s", n => { expect(() => outputValue(n, column(20))).toThrow(SqlDriverError); });
  it("keeps boolean/NULL/empty/text/JSON/time contracts", () => {
    expect(outputValue(true, column(16))).toBe(1); expect(outputValue(false, column(16))).toBe(0);
    expect(outputValue(null, column(16))).toBeNull(); expect(outputValue("", column(25))).toBe("");
    expect(outputValue("42", column(25))).toBe("42"); expect(outputValue('{"a":1}', column(3802))).toBe('{"a":1}');
    expect(outputValue("2026-01-01 12:00:00.123456+08", column(1184))).toBe("2026-01-01 12:00:00.123456+08");
  });
  it("preserves byte view offsets and copies only its bytes", () => {
    const bytes = new Uint8Array([5, 0, 255, 39, 10, 6]); const result = outputValue(bytes.subarray(1, 5), column(17));
    expect(result).toEqual(new Uint8Array([0, 255, 39, 10]));
  });
  it("reads numeric as SQLite's INTEGER or REAL unless exact text is asked for", () => {
    expect(outputValue("6", column(1700))).toBe(6); expect(outputValue("-3", column(1700))).toBe(-3);
    expect(outputValue("2.5000000000000000", column(1700))).toBe(2.5); expect(outputValue("2.0000000000000000", column(1700))).toBe(2);
    expect(outputValue("0.30000000000000000000", column(1700))).toBe(0.3); expect(outputValue("NaN", column(1700))).toBeNaN();
    expect(() => outputValue("9007199254740993", column(1700))).toThrow("range");
    expect(outputValue("1.2500", column(1700), "exact-numeric")).toBe("1.2500"); expect(outputValue("1.2500", column(1700), "decimal-number")).toBe(1.25);
    expect(() => outputValue("1.00000000000000001", column(1700), "decimal-number")).toThrow(SqlDriverError);
  });
  it.each([NaN, Infinity, -Infinity])("preserves nonfinite float %s", n => { expect(outputValue(n, column(701))).toBe(n); });
  it.each([["42", 42], ['"42"', "42"], ["true", 1], ["null", null], ['{"a":1}', '{"a":1}']] as const)("reads typed JSON %s", (text, value) => { expect(outputValue(text, column(3802), "json-scalar")).toEqual(value); });
  it("maps numbered, repeated and named bindings once, including NULL", () => {
    const numbered = translate("select ?2 as a, ?1 as b, ?2 as c", "postgres"); expect(reorderParameters(numbered.parameters, [11, 22])).toEqual([22, 11]);
    const named = translate("select :x as a, :x as b, @y as c", "postgres"); expect(reorderParameters(named.parameters, [{ ":x": null, x: 99, y: "value" }])).toEqual([null, "value"]);
    expect(() => reorderParameters(numbered.parameters, [])).toThrow(SqlDriverError);
    const mixed = translate("select :x as a, ? as b", "postgres"); expect(reorderParameters(mixed.parameters, [{ x: 10 }, 20])).toEqual([10, 20]);
  });
  it("uses JSON parameter metadata while preserving BLOB bytes", () => {
    expect(reorderParameters([{ postgres: 1, sqlite: 1, encoding: "json" }], ["text"])).toEqual(['"text"']);
    expect(reorderParameters([{ postgres: 1, sqlite: 1, encoding: "json" }], [9007199254740993n])).toEqual(["9007199254740993"]);
    expect(() => reorderParameters([{ postgres: 1, sqlite: 1, encoding: "json" }], [Infinity])).toThrow("range");
    expect(() => reorderParameters([{ postgres: 1, sqlite: 1, encoding: "json" }], [new Uint8Array([1])])).toThrow("type");
    expect(reorderParameters([{ postgres: 1, sqlite: 1 }], [new Uint8Array([0, 255])])).toEqual([new Uint8Array([0, 255])]);
  });
});
describe("driver errors", () => {
  it.each([["23505", "unique"], ["23502", "not-null"], ["23514", "check"], ["23503", "foreign-key"]])("maps %s to SQLite's recognized constraint kind", (code, category) => {
    const error = driverError({ code, constraint: "fixture_constraint", message: "secret-value" }); expect(error.category).toBe(category); expect(error.sqlState).toBe(code); expect(sqliteErrorKind(error)).toBe(category); expect(error.message).not.toContain("secret-value");
  });
  it("names a missing table or column like SQLite does, from the server message's fixed shape only", () => {
    expect(driverError({ code: "42P01", message: 'relation "lark_cursors" does not exist' })).toMatchObject({ table: "lark_cursors", message: "PostgreSQL sql（SQLSTATE 42P01，表 lark_cursors）" });
    expect(driverError({ code: "42703", message: 'column "secret" of relation "kv" does not exist' })).toMatchObject({ column: "secret", table: "kv" });
    expect(driverError({ code: "42703", message: 'column "n" does not exist' })).toMatchObject({ column: "n", table: undefined });
    // Any other text, or another SQLSTATE, gives no name.
    expect(driverError({ code: "42P01", message: 'relation "x" does not exist; value 42' }).message).toBe("PostgreSQL sql（SQLSTATE 42P01）");
    expect(driverError({ code: "22P02", message: 'invalid input syntax for type json: "secret"' }).message).toBe("PostgreSQL sql（SQLSTATE 22P02）");
    expect(driverError({ code: "23505", constraint: "kv_pkey", message: "Key (key)=(secret) already exists." }).message).toBe("PostgreSQL unique（SQLSTATE 23505，约束 kv_pkey）");
  });
  it.each([["25P02", "failed-transaction"], ["57014", "timeout"], ["55P03", "timeout"], ["57P01", "disconnected"], ["08006", "disconnected"], ["22012", "sql"]])("classifies %s", (code, category) => { expect(driverError({ code }).category).toBe(category); });
  it("marks commit disconnect or connection deadline as unknown result", () => {
    expect(driverError({ code: "ECONNRESET" }, true).category).toBe("unknown-result");
    expect(driverError({ message: "timed-out" }, true).category).toBe("unknown-result");
  });
  it.each([["EPIPE", "disconnected"], ["ETIMEDOUT", "timeout"], ["ECONNRESET", "disconnected"]])("classifies transport errno %s without inventing SQLSTATE", (code, category) => {
    expect(driverError({ code })).toMatchObject({ category, sqlState: undefined });
    expect(driverError({ code }, true).category).toBe("unknown-result");
  });
  it("distinguishes a known server commit rejection from a transport deadline", () => {
    expect(driverError({ code: "57014" }, true)).toMatchObject({ category: "timeout", sqlState: "57014" });
    expect(driverError(new SqlDriverError("timeout"), true).category).toBe("unknown-result");
    expect(driverError(new SqlDriverError("disconnected", { sqlState: "57P01" }), true)).toMatchObject({ category: "unknown-result", sqlState: "57P01" });
  });
  it("keeps SQL driver failures visible to the existing host-fault classifier", () => { expect(isHostBug(new SqlDriverError("unique", { sqlState: "23505" }))).toBe(true); });
});
function fakeDriver(overrides: Partial<Transport>) {
  const transport: Transport = {
    transaction: "idle", lost: false, execute: async () => result(), describe: async () => [column(23)],
    script: async () => [], cursor: vi.fn(), cancel: vi.fn(), close: vi.fn(), destroy: vi.fn(), ...overrides,
  };
  const open = vi.spyOn(pg, "openPostgres").mockResolvedValue(transport);
  return { driver: new PostgresDriver({ dir: "unused", connection: {} }), transport, open };
}
const result = (rows: number[][] = [[1]]) => ({ columns: [column(23)], rows, affected: 1, command: "SELECT", transaction: "idle" as const });
describe("asynchronous driver", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  it("loads native ESM without optional packages", () => {
    expect(execFileSync(process.execPath, ["--input-type=module", "-e", "await import('./src/kernel/db/sql-driver/index.ts'); console.log('loaded')"], { encoding: "utf8", env: { ...process.env, OMEM_SQL_DRIVER_DIR: "missing-driver" } }).trim()).toBe("loaded");
  });
  it("get returns undefined for zero rows; columns use describe without execution", async () => {
    const calls: string[] = [];
    const { driver } = fakeDriver({
      execute: async () => { calls.push("execute"); return result([]); },
      describe: async () => { calls.push("describe"); return [column(23)]; },
    });
    expect(await driver.get("select 1 as value")).toBeUndefined();
    expect((await driver.stmt("select 1 as value").columns())[0].name).toBe("value");
    expect(calls).toEqual(["execute", "describe"]);
  });
  it("uses affected count and hides insert bookkeeping while preserving connection history", async () => {
    const { driver } = fakeDriver({ execute: async sql => sql.toLowerCase().startsWith("insert")
      ? { ...result([[42, 1]]), columns: [column(20), column(16)], affected: 9, command: "INSERT" } : result([]) });
    expect(await driver.run("insert into spaces(id,name,created_at) values('fixture','Fixture','2026-01-01')")).toEqual({ changes: 9, lastInsertRowid: 42 });
    expect((await driver.run("update spaces set name='Changed' where id='fixture'")).lastInsertRowid).toBe(42);
  });
  it("batches iterators by 256 and closes on early return", async () => {
    const read = vi.fn(async () => [[1], [2]]), close = vi.fn(async () => {});
    const { driver } = fakeDriver({ cursor: async () => ({ columns: [column(23)], read, close }) });
    for await (const row of driver.iterate("select 1 as value")) { expect(row).toEqual({ value: 1 }); break; }
    expect(read).toHaveBeenCalledExactlyOnceWith(256);
    expect(close).toHaveBeenCalledTimes(1);
  });
  it("runs another statement without draining the portal", async () => {
    const calls: string[] = [], batches = [[[1], [2]], [[3], [4]], []];
    const { driver, open } = fakeDriver({
      cursor: async () => {
        calls.push("cursor-open");
        return { columns: [column(23)], read: async () => { calls.push("cursor-read"); return batches.shift()!; }, close: async () => { calls.push("cursor-close"); } };
      },
      execute: async () => { calls.push("execute"); return result([[9]]); },
    });
    const seen: unknown[] = [];
    for await (const row of driver.iterate("select 1 as value")) { seen.push(row.value); if (row.value === 1) expect(await driver.get("select 9 as value")).toEqual({ value: 9 }); }
    expect(seen).toEqual([1, 2, 3, 4]);
    expect(open).toHaveBeenCalledTimes(2);
    expect(calls).toEqual(["cursor-open", "cursor-read", "execute", "cursor-read", "cursor-read", "cursor-close"]);
  });
  it("keeps the outer portal open across nested scans", async () => {
    let opened = 0;
    const closed: number[] = [];
    const { driver, open } = fakeDriver({ cursor: async () => {
      const id = ++opened, batches = [id === 1 ? [[1], [2], [3]] : [[10], [20]]];
      return { columns: [column(23)], read: async () => batches.shift() ?? [], close: async () => { closed.push(id); } };
    } });
    const pairs: string[] = [];
    for await (const outer of driver.iterate("select 1 as value")) for await (const inner of driver.iterate("select 2 as value")) pairs.push(`${outer.value}:${inner.value}`);
    expect(pairs).toEqual(["1:10", "1:20", "2:10", "2:20", "3:10", "3:20"]);
    expect(closed).toEqual([2, 3, 4, 1]);
    // One connection for the outer scan, one for all the inner ones.
    expect(open).toHaveBeenCalledTimes(2);
  });
  it("says the database is not open once it was closed, as node:sqlite does", async () => {
    const { driver } = fakeDriver({ execute: async () => result([[1]]) });
    expect(await driver.get("select 1 as value")).toEqual({ value: 1 });
    await driver.close();
    const notOpen = { code: "ERR_INVALID_STATE", message: "database is not open" };
    await expect(driver.get("select 1 as value")).rejects.toMatchObject(notOpen);
    await expect(driver.run("update t set v = 1")).rejects.toMatchObject(notOpen);
  });
  it("rejects COMMIT answered as ROLLBACK and preserves original error on rollback failure", async () => {
    const original = new Error("callback");
    const { driver, transport } = fakeDriver({ execute: async sql => {
      if (sql === "COMMIT") return { ...result(), command: "ROLLBACK" };
      if (sql === "ROLLBACK") throw new SqlDriverError("sql");
      return result();
    } });
    await expect(driver.tx(() => 1)).rejects.toThrow("failed-transaction");
    await expect(driver.tx(() => { throw original; })).rejects.toThrow(original);
    expect(transport.destroy).toHaveBeenCalledTimes(1);
  });
  it("does not reconnect inside a broken transaction or replay its write", async () => {
    const { driver, open } = fakeDriver({ execute: async sql => {
      if (sql === "BEGIN") return result();
      throw new SqlDriverError("disconnected");
    } });
    await expect(driver.tx(async () => {
      await expect(driver.get("select 1 as value")).rejects.toThrow("disconnected");
      await driver.get("select 2 as value");
    }, { mode: "deferred" })).rejects.toThrow("disconnected");
    expect(open).toHaveBeenCalledTimes(1);
  });
  it("provides a replaceable write contract and hides trailing metadata after explicit RETURNING", () => {
    const translation = translate("insert into spaces(id,name,created_at) values('a','A','2026') returning id", "postgres");
    const metadata = defaultMetadata("", translation, [{ name: "spaces", columns: ["id"], primaryKey: ["id"], uniqueKeys: [], rowid: "rowid" }]);
    expect(metadata.write?.rowidExpression).toBe('"rowid"'); expect(appendRowid(translation.sql, metadata.write!)).toContain('"__omem_rowid"');
  });
  it("routes an explicitly written rowid through advance_identity and counts both REPLACE branches as inserts", () => {
    const items = { name: "items", columns: ["id", "label"], primaryKey: ["id"], uniqueKeys: [], rowid: "id" }, notes = { name: "notes", columns: ["k", "v"], primaryKey: ["k"], uniqueKeys: [["k"]], rowid: "rowid" };
    const meta = (sql: string) => defaultMetadata(sql, translate(sql, "postgres", { tables: [items, notes] }), [items, notes]).write!;
    expect(meta("insert into items(label) values(?)")).toEqual({ rowidExpression: '"id"', insertedExpression: "true" });
    expect(meta("insert into items(id,label) values(?,?)").rowidExpression).toBe(`omem_compat.advance_identity('"items"','id',"id")`);
    expect(meta("insert into items values(?,?)").rowidExpression).toContain("advance_identity");
    expect(meta("insert into notes(rowid,k,v) values(?,?,?)").rowidExpression).toContain("advance_identity");
    expect(meta("insert into notes(k,v) values(?,?)").rowidExpression).toBe('"rowid"');
    expect(meta("insert into notes(k,v) values(?,?) on conflict(k) do update set v=excluded.v").insertedExpression).toBe("(xmax = 0)");
    expect(meta("insert or replace into notes(k,v) values(?,?)").insertedExpression).toBe("true");
  });
  it("rewrites each script INSERT into a one-row history query and keeps the rest of the script", () => {
    const tables = [{ name: "items", columns: ["id", "label"], primaryKey: ["id"], uniqueKeys: [["label"]], rowid: "id", triggers: ["insert"] }];
    const translation = translate("create table x(a); insert into items(label) values('a'),('b'); insert or replace into items(id,label) values(1,'c'); update items set label=label", "postgres", { tables });
    const script = scriptWithHistory(translation.sql, translation, tables);
    expect(script.startsWith("create table x(a); with \"__omem_script_insert\" as (insert into items(label) values('a'),('b') returning \"id\" as \"__omem_rowid\", true as \"__omem_inserted\")")).toBe(true);
    expect(script).toContain(`as (delete from items as "__omem_replace_old" where exists(`);
    expect(script).toContain(`, "__omem_script_insert" as (insert /* omem:replace */ into items("id","label")`);
    expect(script.match(/order by "__omem_n" desc limit 1/g)).toHaveLength(2);
    expect(script.endsWith("; update items set label=label")).toBe(true);
    expect(scriptWithHistory("create trigger t after insert on items begin insert into items(label) values('x'); end", translation, tables)).toBe("create trigger t after insert on items begin insert into items(label) values('x'); end");
  });
  it("exec takes the connection's insert history from the script's history rows, in order", async () => {
    const { driver } = fakeDriver({ script: async () => [[5, true], [7, true]] });
    await driver.script("insert into spaces(id,name,created_at,updated_at) values('a','A','1','1')");
    expect((await driver.run("update spaces set name=name")).lastInsertRowid).toBe(7);
  });
  it("rewrites only direct JSON scalar projections, never ordinary text or predicates", () => {
    const translated = translate("select json_extract('{}','$.n') as n, '42' as text", "postgres"); const output = scalarProjections(translated.sql);
    expect(output.sql).toContain("omem_compat.json_value"); expect(output.outputs).toEqual({ 0: "json-scalar" });
    expect(scalarProjections("select name from spaces where omem_compat.json_extract('{}','$.n') = '1'").outputs).toEqual({});
  });
  it("treats a projection aliased without AS like one aliased with AS", () => {
    const translated = translate("select id, json_extract(context,'$.times') times, json_extract(context,'$.since') since from notifications", "postgres");
    const output = scalarProjections(translated.sql);
    expect(output.outputs).toEqual({ 1: "json-scalar", 2: "json-scalar" }); expect(output.sql.match(/omem_compat\.json_value\(/g)).toHaveLength(2);
    expect(scalarProjections("select omem_compat.json_extract(a,'$.n') || 'x' \"n\" from t").outputs).toEqual({});
    const sub = scalarProjections(translate("select r.id, (select json_extract(data,'$.used') from run_events where run_id=r.id order by seq desc limit 1) used from runs r", "postgres").sql);
    expect(sub.outputs).toEqual({ 1: "json-scalar" }); expect(sub.sql).toContain("(select omem_compat.json_value(data,'$.used')");
    expect(scalarProjections("select (select omem_compat.json_extract(data,'$.a') || 'x' from t) v").outputs).toEqual({});
    const each = translate("select w.value v from runs r, json_each(r.output,'$.worktrees') w", "postgres");
    expect(eachProjections(each.sql).outputs).toEqual({ 0: "json-scalar" });
    // Unquoted mixed-case aliases fold to lower case in PostgreSQL; the rewrite must name the same relation.
    const mixed = eachProjections(translate("select checkName.value name from json_each(?) rounds cross join json_each(rounds.value,'$.checks') checkName", "postgres").sql);
    expect(mixed.outputs).toEqual({ 0: "json-scalar" }); expect(mixed.sql).toContain('"checkname".type'); expect(mixed.sql).not.toContain('"checkName"');
  });
  it("describes RETURNING outputs without treating INSERT SELECT inputs as output columns", () => {
    const inserted = translate("insert into spaces(name) select json_extract('{}','$.n') returning name", "postgres");
    expect(scalarProjections(inserted.sql).outputs).toEqual({});
    expect(eachProjections("insert into target(value) select value from omem_compat.json_each($1) returning value").outputs).toEqual({});
    const updated = translate("update spaces set name='A' returning json_extract('{}','$.n') as n", "postgres");
    expect(scalarProjections(updated.sql).outputs).toEqual({ 0: "json-scalar" });
  });
});
