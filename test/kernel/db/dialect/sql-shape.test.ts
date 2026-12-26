import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { all, exec, openSqliteFile } from "../../../../src/core/db.ts";
import { stmt as syncStmt } from "../../../../src/kernel/db/sync.ts";
import { translate } from "../../../../src/kernel/db/sql-dialect/index.ts";
import { inspectSchema } from "../../../../scripts/sql-pg-schema.ts";
import { findPostgres, withPostgres, installSchema } from "../../../../scripts/sql-pg-check.ts";
import { compareRows, parsePgRows } from "../../../../scripts/sql-pg-diff.ts";
import { encodeValue } from "../../../../src/kernel/db/sql-values.ts";

const tables = [{ name: "things", columns: ["id", "label"], primaryKey: ["id"], uniqueKeys: [], rowid: "id" }];
const fixtures: Array<[string, string]> = [
  ["select *,rowid from things", 'select "things"."id", "things"."label",rowid as "rowid" from things'],
  ["select a.*,b.* from things a join things b on a.id=b.id", 'select "a"."id", "a"."label","b"."id", "b"."label" from things a join things b on a.id=b.id'],
  ["select * from things a join things b using(id)", 'select "id", "a"."label", "b"."label" from things a join things b using(id)'],
  ["select * from things a natural join things b", 'select "id", "label" from things a natural join things b'],
  ["select q.* from (select id runId,label from things) q where q.runId=1", 'select "q"."runId", "q"."label" from (select id "runId",label from things) q where q."runId"=1'],
  ["with c(runId) as (select id from things) select c.* from c order by runId", 'with c("runId") as (select id from things) select "c"."runId" from c order by "runId"'],
  ["select * from (select id,id from things) q", 'select "q"."id", "q"."id:1" from (select id,id as "id:1" from things) q'],
  ["select 1, count(*), (1+2) from things", 'select 1 as "1", count(*) as "count(*)", (1+2) as "(1+2)" from things'],
  ["select id runId from things order by runId", 'select id "runId" from things order by "runId"'],
  ["select id key from things", 'select id "key" from things'],
  ["select * from (select id from things)", 'select "__omem_shape_36"."id" from (select id from things) as "__omem_shape_36"'],
  ["insert into things(id,label) values(1,'a') returning id runId,label", 'insert into things(id,label) values(1,\'a\') returning id "runId",label'],
  ["update things as q set label='a' returning *", 'update things as q set label=\'a\' returning "q"."id", "q"."label"'],
  ["insert into things select id,label from things returning *", 'insert into things select id,label from things returning "things"."id", "things"."label"'],
  ["create view names as select * from things", 'create view names as select "things"."id", "things"."label" from things'],
];
describe("SQLite 输出列形状", () => {
  it.each(fixtures)("完整输出 SQL：%s", (sql, expected) => {
    // Separate rowid fixture below verifies the integer-primary-key rewrite.
    const result = translate(sql, "postgres", { tables: [{ ...tables[0], rowid: "rowid" }] });
    expect(result.unsupported).toEqual([]); expect(result.sql).toBe(expected);
  });
  it("显式 rowid 在整数主键表保持原输出名", () => {
    expect(translate("select t.rowid from things t", "postgres", { tables }).sql).toBe('select t."id" as "id" from things t');
  });
  it("关键字列的限定投影仍使用 SQLite 短列名",()=>{
    expect(translate("select k.key from kv k","postgres").sql).toBe('select k.key from kv k');
  });
  it("作用域不借用邻近查询的列清单；未知星号返回原因", () => {
    for (const sql of ["select * from unknown", "select q.* from (values(1)) q", "with recursive c as (select c.* from c) select * from c"]) {
      expect(translate(sql, "postgres", { tables }).unsupported.some(u => u.code === "output-shape")).toBe(true);
    }
    const out = translate("select * from things where exists(select * from unknown)", "postgres", { tables });
    expect(out.unsupported[0].message).toContain("星号来源");
    expect(translate("select * from pragma_table_info('things')", "postgres").unsupported[0].code).toBe("output-shape");
    expect(translate("select * from sqlite_master", "postgres").sql).toContain('from omem_compat.catalogue() as "sqlite_master"');
  });
  it("默认名称用 SQLite 自身列元数据核对：引号、括号、注释及绑定槽位", async () => {
    const db = openSqliteFile(":memory:");
    try {
      await exec(db, "create table things(id integer primary key,label text); insert into things values(1,'a')");
      for (const sql of ["select 1, (1+2), count(*) from things", "select t.id, rowid, (id), +id from things t", "select :name, ?2", "select 1 /* middle */ + 2", "select 'a'", "select * from (select id,id from things) q"]) {
        const actual = syncStmt(db, sql).columns().map(c => c.name);
        const translated = translate(sql, "postgres", { tables });
        for (const name of actual) expect(translated.sql.includes(`"${name.replaceAll('"','""')}"`) || name === "id").toBe(true);
      }
    } finally { db.close(); }
  });
});

const tools = findPostgres();
describe.skipIf(!tools || process.getuid?.() === 0)("真实双库列形状及 JSON 回归", () => {
  it("连接、CTE、子查询、视图及 JSON 类型/空聚合与 SQLite 一致", async () => {
    const db = openSqliteFile(":memory:");
    try {
      await exec(db, `create table things(id integer primary key,label text);
        insert into things values(1,'{"n":1}'),(2,'{"n":"1"}'),(3,'{"n":true}'),(4,'{"n":null}'),(5,'{"n":false}'),(6,'{"n":"0"}');
        create view names as select * from things;`);
      const schema = await inspectSchema(db);
      await withPostgres(tools!, async pg => {
        await pg.psql(readFileSync(resolve("src/kernel/db/sql-dialect/compat.sql"), "utf8"), true);
        expect((await installSchema(pg, schema.objects)).filter(r => r.error || r.unsupported)).toEqual([]);
        await pg.psql(`insert into things(id,label) values(1,'{"n":1}'),(2,'{"n":"1"}'),(3,'{"n":true}'),(4,'{"n":null}'),(5,'{"n":false}'),(6,'{"n":"0"}');`, true);
        const queries = fixtures.filter(([s]) => s.startsWith("select") || s.startsWith("with")).map(([s]) => s);
        queries.push("select * from names", "select id from things where json_extract(label,'$.n')>0 order by id", "select id from things where 0<json_extract(label,'$.n') order by id",
          "select json_group_array(json_extract(label,'$.n')) values_json from (select label from things order by id)",
          "select json_group_array(label) values_json from things where id=999", "select json_group_object(id,label) values_json from things where id=999",
          "select json_group_array(distinct json_extract(label,'$.n')) values_json from things",
          "select json_group_array(json_extract(label,'$.n') order by id desc) values_json from things",
          "select sum(json_extract(label,'$.n')=1) n from things",
          "select * from (select * from things where id=1) a full join (select * from things where id=2) b using(id)",
          "with recursive c as (select 1 n union all select n+1 from c where n<3) select * from c");
        for (const sql of queries) {
          const result = translate(sql, "postgres", { tables: [...schema.tables, ...(schema.views ?? [])] }); expect(result.unsupported, sql).toEqual([]);
          const actual = await pg.psql(`select coalesce(json_agg(row_to_json(t)), '[]'::json) from (${result.sql}) t;`, true);
          const left = (await all(db, sql)).map(row => Object.fromEntries(Object.entries(row).map(([k,v]) => [k,encodeValue(v)]))), right = parsePgRows(actual.stdout.trim());
          expect(Object.keys(right[0] ?? {}), sql).toEqual(Object.keys(left[0] ?? {}));
          expect(compareRows(left, right, false), sql).not.toBe("different");
        }
        for(const sql of ["select date('1970-01-01') n","select datetime('1970-01-01T08:00:00+08:00') n","select unixepoch('1970-01-01') n","select date('invalid') n"]){
          const result=translate(sql,'postgres');
          const actual=await pg.psql(`set timezone=9;select json_agg(row_to_json(t)) from (${result.sql}) t;`,true);
          expect(compareRows(await all(db,sql),parsePgRows(actual.stdout.trim()),false),sql).toBe('same');
        }
      });
    } finally { db.close(); }
  }, 30000);
});
