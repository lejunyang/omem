// JSON columns are jsonb on PostgreSQL. Each statement gives the same rows on SQLite and, in a PostgreSQL run
// (OMEM_TEST_DATABASE=postgres), on PostgreSQL; without PostgreSQL the SQLite side still pins the rows. The
// translation shapes and the column list are checked here as well.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { all, one, run, type Db } from "../../../../src/core/db.ts";
import { translate } from "../../../../src/kernel/db/sql-dialect/index.ts";
import { compactJson, jsonbSafe } from "../../../../src/kernel/db/sql-driver/values.ts";
import { addRunEvent, createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { dbBackend } from "../../../../src/core/db.ts";
import { sameJson, stableJson } from "../../../../src/core/util.ts";
import columns from "../../../../schema/postgres/columns.json" with { type: "json" };
import { isJsonColumn, JSON_COLUMNS_WITHOUT_DEFAULT, JSON_TEXT_COLUMNS } from "../../../../scripts/sql-pg-schema.ts";
import { pgMode, sqliteTestApp, testApp } from "../../../helpers.ts";

type App = Awaited<ReturnType<typeof testApp>>;
const apps: App[] = [];
let dbs: Db[] = [];
const AT = "2026-12-02T00:00:00.000Z";
beforeAll(async () => {
  apps.push(await sqliteTestApp());
  if (pgMode) apps.push(await testApp());
  dbs = apps.map(app => app.db);
  for (const db of dbs) {
    const log = (id: string, results: unknown[], opened: unknown[]) => run(db, "insert into search_log(id,at,run_id,user_id,purpose,query,query_hash,results,opened,cited) values(?,?,'r','owner','answer','q','h',?,?,'[]')",
      id, AT, JSON.stringify(results), JSON.stringify(opened));
    // Keys already in jsonb's order (shorter first): both databases print them the same way.
    await log("j1", [{ ref: "page:a", kind: "page" }, { ref: "mem:b", kind: "memory" }], ["page:a"]);
    await log("j2", [{ ref: "src:c", kind: "chunk" }], []);
    await log("j3", [], []);
  }
});
afterAll(() => { for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); } });
async function same(sql: string, expected: unknown[], ...params: Array<string | number | null>) {
  for (const db of dbs) expect(await all(db, sql, ...params), sql).toEqual(expected);
}

describe("JSON 列的清单", () => {
  it("有 '{}' / '[]' 默认值的 TEXT 列和清单里的列是 JSON 列，留 text 的列有原因", () => {
    expect(isJsonColumn("search_log", { name: "results", type: "TEXT", dflt_value: "'[]'" })).toBe(true);
    expect(isJsonColumn("rules", { name: "trigger", type: "TEXT", dflt_value: null })).toBe(true);
    expect(isJsonColumn("runs", { name: "output", type: "TEXT", dflt_value: "'{}'" })).toBe(false);
    expect(isJsonColumn("data_queries", { name: "result", type: "TEXT", dflt_value: "''" })).toBe(false);
    for (const reasons of Object.values(JSON_TEXT_COLUMNS)) for (const why of Object.values(reasons)) expect(why).toMatch(/jsonb/);
  });
  it("columns.json 里清单上的列都是 jsonb，留 text 的仍是 text", () => {
    const types = new Map((columns as unknown as Array<{ name: string; columnTypes?: Record<string, string> }>).map(t => [t.name, t.columnTypes]));
    for (const [table, list] of Object.entries(JSON_COLUMNS_WITHOUT_DEFAULT)) for (const c of list) expect(types.get(table)?.[c], `${table}.${c}`).toBe("jsonb");
    for (const [table, reasons] of Object.entries(JSON_TEXT_COLUMNS)) for (const c of Object.keys(reasons)) expect(types.get(table)?.[c], `${table}.${c}`).toBe("text");
    expect(types.get("search_log")?.results).toBe("jsonb");
  });
});

describe("翻译：jsonb 列在哪里保持 jsonb", () => {
  const sql = (s: string) => translate(s, "postgres").sql;
  it("JSON 函数的文档、输出列、与 JSON 值比较、IS NULL 保持 jsonb；LIKE、instr、length、max 用紧凑文本", () => {
    expect(sql("select results from search_log where opened != '[]' and cited = ? and results is not null"))
      .toBe('select results from search_log where opened != \'[]\' and cited = $1 and results is not null');
    expect(sql("select json_extract(results,'$[0].ref') r from search_log")).toContain("omem_compat.json_extract(results,'$[0].ref')");
    expect(sql("select id from search_log where opened like '%a%' and instr(cited,'x') > 0 and length(results) > 2"))
      .toBe("select id from search_log where omem_compat.json_minify(opened) like '%a%' and omem_compat.instr(omem_compat.json_minify(cited),'x') > 0 and length(omem_compat.json_minify(results)) > 2");
    // An opened column of a CTE is not search_log's, and a CTE's column list is names.
    expect(sql("with t(opened) as (select 1) select max(opened) m from t")).toBe('with t("opened") as (select 1 as "1") select max(opened) "m" from t');
    expect(sql("select max(opened) m from search_log")).toBe('select max(omem_compat.json_minify(opened)) "m" from search_log');
  });
  it("写进 jsonb 列：JSON 函数的值直接用 jsonb，其他表达式转 jsonb，参数不动", () => {
    expect(sql("update search_log set opened = json_insert(opened,'$[#]',?), cited = coalesce(?, cited) where id = ?"))
      .toBe("update search_log set opened = omem_compat.json_mutate((opened)::jsonb,('$[#]')::text,($1)::jsonb,'insert'), cited = (coalesce($2, omem_compat.json_minify(cited)))::jsonb where id = $3");
    expect(sql("insert into card_interactions(id,purpose,payload,created_at) values(?,'p',json_object('a',?),?)"))
      .toBe("insert into card_interactions(id,purpose,payload,created_at) values($1,'p',jsonb_build_object('a',($2)::jsonb),$3)");
    expect(sql("insert into card_interactions(id,purpose,payload,created_at) select key,'p',value,'t' from kv"))
      .toContain("(value)::jsonb");
    expect(sql("insert into rules(id,temporary) values(?,?) on conflict(id) do update set temporary = coalesce(excluded.temporary, rules.temporary)"))
      .toContain("temporary = (coalesce(omem_compat.json_minify(excluded.temporary), omem_compat.json_minify(rules.temporary)))::jsonb");
  });
});

describe("两种库同样的结果", () => {
  it("同名表别名只在当前查询可见，相关子查询可以引用外层的 JSON 列", async () => {
    await same(`select length(t.opened) n from search_log t where t.id='j1'
      and exists(select 1 from kv k where length(t.opened)>0)
      and exists(select 1 from kv t where t.key='item_expiry_since')`, [{ n: 10 }]);
    await same(`with t as (select 'default' create_ms)
      select coalesce(json_extract('{"s":"text"}','$.s'), t.create_ms) v from t
      where not exists(select 1 from lark_messages t where t.create_ms < 0)`, [{ v: "text" }]);
  });
  it("UNION 分支里的同名别名分别指向 CTE 和 json_each", async () => {
    await same(`with vals as (select '{"k":"plain"}' value)
      select json_extract(j.value,'$.k') k from vals j
      union all select json_extract(j.value,'$.k') from json_each('[{"k":"list"}]') j order by k`,
    [{ k: "list" }, { k: "plain" }]);
  });
  it("UNION 同一列既有 JSON 列又有 CASE 生成的文本，保留第一列的名字", async () => {
    await same(`select opened from (
      select l.opened from search_log l where l.id='j1'
      union all select case when 1 then json_array('page:b') else '[]' end
    ) order by opened`, [{ opened: '["page:a"]' }, { opened: '["page:b"]' }]);
  });
  it("EXISTS 的输出别名只影响读取对应子查询的聚合", async () => {
    await same(`with flags as (select exists(select 1 from search_log) n), amounts as (select 1.5 n)
      select sum(n) v from flags union all select sum(n) from amounts order by v`, [{ v: 1 }, { v: 1.5 }]);
  });
  it("读回的是紧凑的 JSON 文本", async () => {
    await same("select results, opened from search_log where id = 'j1'", [{ results: '[{"ref":"page:a","kind":"page"},{"ref":"mem:b","kind":"memory"}]', opened: '["page:a"]' }]);
    await same("select id from search_log where opened != '[]' order by id", [{ id: "j1" }]);
    await same("select id from search_log where opened = ? order by id", [{ id: "j1" }], '["page:a"]');
    await same("select id from search_log where results like '%\"kind\":\"chunk\"%'", [{ id: "j2" }]);
    await same("select id, length(opened) n, instr(results,'mem:') > 0 has from search_log order by id", [{ id: "j1", n: 10, has: 1 }, { id: "j2", n: 2, has: 0 }, { id: "j3", n: 2, has: 0 }]);
  });
  it("JSON 函数直接读 jsonb 列", async () => {
    await same("select json_extract(h.value,'$.ref') ref from search_log l, json_each(l.results) h where l.id='j1' order by h.key", [{ ref: "page:a" }, { ref: "mem:b" }]);
    await same("select json_array_length(results) n, json_type(results,'$[0]') t, json_extract(results,'$[0].kind') k from search_log where id='j1'", [{ n: 2, t: "object", k: "page" }]);
    await same("select count(*) n from search_log, json_each(coalesce(search_log.opened,'[]')) where search_log.id like 'j%'", [{ n: 1 }]);
    await same("select json_extract(results,'$[0].ref') r, count(*) n from search_log where id in ('j1','j2') group by results order by r", [{ r: "page:a", n: 1 }, { r: "src:c", n: 1 }]);
  });
  it("改写：json_set、json_insert、coalesce 和从别的列复制", async () => {
    for (const db of dbs) {
      await run(db, "update search_log set opened = json_insert(opened,'$[#]',?), cited = coalesce(?, cited) where id = 'j3'", "page:z", null);
      await run(db, "insert into card_interactions(id,purpose,payload,allowed,created_at) values('c1','p',json_object('a',?,'bb',json(?)),?,?)", 1, '{"x":[1]}', '["u"]', AT);
      await run(db, "update card_interactions set payload = json_set(payload,'$.a',2) where id='c1'");
    }
    await same("select opened, cited from search_log where id='j3'", [{ opened: '["page:z"]', cited: "[]" }]);
    await same("select payload, allowed from card_interactions where id='c1'", [{ payload: '{"a":2,"bb":{"x":[1]}}', allowed: '["u"]' }]);
  });
  it("PostgreSQL 的 jsonb 按自己的顺序排对象键；比较用 sameJson", async () => {
    for (const db of dbs) await run(db, "insert into card_interactions(id,purpose,payload,created_at) values('c2','p',?,?)", JSON.stringify({ zz: 1, a: { yy: 2, b: 3 } }), AT);
    for (const db of dbs) expect(sameJson(JSON.parse((await one<{ payload: string }>(db, "select payload from card_interactions where id='c2'"))!.payload), { zz: 1, a: { yy: 2, b: 3 } })).toBe(true);
  });
});

describe("jsonb 不收的转义", () => {
  it("jsonbSafe 去掉 \\u0000、落单的代理项换成 U+FFFD，其余不动", () => {
    expect(jsonbSafe(String.raw`{"a":"x\u0000y","b":"\ud800","c":"\ud83d\ude00","d":"\\u0000","e":"\udc00z"}`))
      .toBe(String.raw`{"a":"xy","b":"\ufffd","c":"\ud83d\ude00","d":"\\u0000","e":"\ufffdz"}`);
    expect(jsonbSafe('{"a":1}')).toBe('{"a":1}');
  });
  it("写进 JSON 列的参数都标出来，留 text 的 JSON 列也算", () => {
    const marked = (s: string) => translate(s, "postgres").parameters.filter(p => p.jsonText).map(p => p.sqlite);
    expect(marked("insert into run_events(run_id,seq,type,data,at) values(?,?,?,?,?)")).toEqual([4]);
    expect(marked("update search_log set results = coalesce(?, results), query = ? where id = ?")).toEqual([1]);
    expect(marked("update runs set output = json_set(output, '$.a', ?) where id = ?")).toEqual([1]);
    expect(marked("update runs set title = ? where id = ?")).toEqual([]);
  });
  it("带 \\u0000 和落单代理项的值能写进、读回；PostgreSQL 上它们被去掉或换成 U+FFFD", async () => {
    for (const db of dbs) {
      const app = apps.find(a => a.db === db)!, pg = dbBackend(db) === "postgres";
      // run_events.data stays text, but JSON expression indexes read it as jsonb.
      const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "转义", input: {} });
      await addRunEvent(app, r.id, "tool", { text: "a\u0000b", lone: "x\ud800y", pair: "😀" });
      const data = JSON.parse((await one<{ data: string }>(db, "select data from run_events where run_id=? and type='tool'", r.id))!.data);
      expect(data).toEqual({ text: pg ? "ab" : "a\u0000b", lone: pg ? "x\ufffdy" : "x\ud800y", pair: "😀" });
      await runJsonb(db, pg);
    }
  });
});

async function runJsonb(db: Db, pg: boolean) {
  await run(db, "insert into search_log(id,at,run_id,user_id,purpose,query,query_hash,results,opened,cited) values('n1',?,'r','owner','answer','q','h',?,'[]','[]')", AT, JSON.stringify([{ ref: "a\u0000b" }]));
  await run(db, "update search_log set opened = json_insert(opened,'$[#]',?) where id='n1'", "x\ud800");
  const row = (await one<{ results: string; opened: string }>(db, "select results, opened from search_log where id='n1'"))!;
  expect(JSON.parse(row.results)).toEqual([{ ref: pg ? "ab" : "a\u0000b" }]);
  // A lone surrogate bound as text cannot be UTF-8: SQLite stores U+FFFD as well.
  expect(JSON.parse(row.opened)).toEqual(["x\ufffd"]);
}

describe("比较和哈希不看键的顺序", () => {
  it("stableJson 排好键；sameJson 只比 JSON 值", () => {
    expect(stableJson({ b: 1, a: [{ d: 1, c: 2 }] })).toBe('{"a":[{"c":2,"d":1}],"b":1}');
    expect(sameJson({ b: 1, a: 2 }, { a: 2, b: 1 })).toBe(true);
    expect(sameJson([1, 2], [2, 1])).toBe(false);
    expect(sameJson({ a: undefined }, {})).toBe(true);
  });
  it("驱动把 jsonb 的文本改成紧凑的，字符串里的空白不动", () => {
    expect(compactJson('{"a": 1, "b c": [1, 2], "d": "x, y: z"}')).toBe('{"a":1,"b c":[1,2],"d":"x, y: z"}');
    expect(compactJson('[]')).toBe("[]");
    expect(compactJson('"a \\" b"')).toBe('"a \\" b"');
  });
});
