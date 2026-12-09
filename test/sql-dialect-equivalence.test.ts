// Translation rules for SQLite's dynamic types (truth values, compound columns, numbers from JSON text, round,
// JSON paths, times with offsets): each statement gives the same rows on SQLite and, in a PostgreSQL run
// (OMEM_TEST_DATABASE=postgres), on PostgreSQL. Without PostgreSQL the SQLite side still pins the expected rows.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { all, run, type Db } from "../src/core/db.ts";
import { translate } from "../src/core/sql-dialect/index.ts";
import { pgMode, sqliteTestApp, testApp } from "./helpers.ts";

type App = ReturnType<typeof testApp>;
const apps: App[] = [];
let dbs: Db[] = [];
beforeAll(() => {
  apps.push(sqliteTestApp());
  if (pgMode) apps.push(testApp());
  dbs = apps.map(app => app.db);
  for (const db of dbs) {
    const rows: Array<[string, unknown]> = [
      ["eq:t", { flag: true, n: 2, ms: 5, text: "1x", ref: "eq:f" }], ["eq:f", { flag: false, n: 3, ms: "7", text: "abc", ref: "eq:t" }],
      ["eq:z", { flag: 0, n: "4", obj: { a: 1 }, text: "", ref: "eq:none" }], ["eq:q", { change: { files: { "_skills/a.b/SKILL.md": { after: { text: "新版" } } } }, "中文 键": 1 }],
    ];
    for (const [key, value] of rows) run(db, "insert into kv(key,value) values(?,?)", key, JSON.stringify(value));
    run(db, "insert into lark_messages(message_id,chat_id,create_ms,position) values('eq:m1','c1',1,7),('eq:m2','c2',2,null)");
  }
});
afterAll(() => { for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); } });

/** Same rows on every backend of the run, and the rows SQLite gives. */
function same(sql: string, expected: unknown[], ...params: Array<string | number | null>) {
  for (const db of dbs) expect(all(db, sql, ...params), `${sql}`).toEqual(expected);
}

describe("条件位置的 json_extract 按 SQLite 真值（boolean-context）", () => {
  it("WHERE / AND / NOT 里的 JSON 布尔、数字和文本", () => {
    same("select key from kv where key like 'eq:%' and json_extract(value,'$.flag') order by key", [{ key: "eq:t" }]);
    same("select key from kv where key like 'eq:%' and not json_extract(value,'$.flag') order by key", [{ key: "eq:f" }, { key: "eq:z" }]);
    same("select key from kv where json_extract(value,'$.text') and key like 'eq:%' order by key", [{ key: "eq:t" }]);
    same("select key from kv where key like 'eq:%' and (json_extract(value,'$.n') or json_extract(value,'$.flag')) order by key", [{ key: "eq:f" }, { key: "eq:t" }, { key: "eq:z" }]);
    // An object or array is text that does not start with a number.
    same("select key from kv where key like 'eq:%' and json_extract(value,'$.obj') order by key", []);
  });
  it("CASE WHEN 里与参数一起，在函数参数之内也算条件", () => {
    const sql = "select key, json(case when ? or json_extract(value,'$.flag') then 'true' else 'false' end) v from kv where key in ('eq:t','eq:f') order by key";
    same(sql, [{ key: "eq:f", v: "false" }, { key: "eq:t", v: "true" }], 0);
    same(sql, [{ key: "eq:f", v: "true" }, { key: "eq:t", v: "true" }], 1);
  });
  it("EXISTS 子查询里的条件", () => {
    same("select k.key from kv k where k.key like 'eq:%' and exists(select 1 from kv j where j.key=k.key and json_extract(j.value,'$.flag')) order by k.key", [{ key: "eq:t" }]);
  });
  it("简单 CASE 的 WHEN 是比较值，不当条件", () => {
    same("select case 1 when 1 then 'a' else 'b' end v, case when 1 then 'c' end w", [{ v: "a", w: "c" }]);
    expect(translate("select case kind when 1 then 'a' end from runs", "postgres").sql).not.toContain("<> 0");
  });
});

describe("UNION 同一列有比较有其他值（compound-boolean）", () => {
  it("比较分支转整数，各分支都是比较的列不动", () => {
    same(`select * from (
        select key, key='eq:t' hit, key like 'eq:%' both from kv where key in ('eq:t','eq:f')
        union all select key, 0, key='eq:z' from kv where key='eq:z'
      ) order by key`, [{ key: "eq:f", hit: 0, both: 1 }, { key: "eq:t", hit: 1, both: 1 }, { key: "eq:z", hit: 0, both: 1 }]);
    const out = translate("select a='x' f, b in (1,2) g from t union all select 0, c=1 from u", "postgres").sql;
    expect(out).toContain("(a='x')::integer");
    expect(out).not.toContain("(b in (1,2))::integer");
    expect(out).not.toContain("(c=1)::integer");
  });
});

describe("sum / avg / coalesce / round 里的 JSON 文本（aggregate-numeric、round-digits、json-numeric）", () => {
  it("CTE 里取出的 JSON 值求和、求平均", () => {
    same(`with v as (select json_extract(value,'$.ms') ms, json_extract(value,'$.n') n from kv where key like 'eq:%')
      select cast(sum(ms) as integer) s, avg(ms) a, cast(coalesce(sum(n),0) as integer) c from v`, [{ s: 12, a: 6, c: 9 }]);
    same("select cast(sum(json_extract(value,'$.n')) as integer) s from kv where key like 'eq:%'", [{ s: 9 }]);
  });
  it("coalesce 的数值列和 JSON 值取同一类型", () => {
    same(`select m.message_id id, cast(coalesce(m.position, json_extract(k.value,'$.n')) as integer) p from lark_messages m
      join kv k on k.key=case m.message_id when 'eq:m1' then 'eq:t' else 'eq:f' end where m.message_id like 'eq:%' order by m.message_id`,
    [{ id: "eq:m1", p: 7 }, { id: "eq:m2", p: 3 }]);
  });
  it("带位数的 round 返回实数", () => {
    same("select round(2.345, 1) a, round(5, 1) b, round(?, 2) c", [{ a: 2.3, b: 5, c: 1.24 }], 1.235);
    same("select round(sum(json_extract(value,'$.ms')) * 1.5, 1) r from kv where key like 'eq:%'", [{ r: 18 }]);
  });
});

describe("JSON 路径与比较（compat）", () => {
  it("带引号的键和不带引号的非 ASCII 键", () => {
    same(`select json_extract(value, ?) t, json_type(value, ?) k from kv where key='eq:q'`, [{ t: "新版", k: "text" }], '$.change.files."_skills/a.b/SKILL.md".after.text', '$.change.files."_skills/a.b/SKILL.md".after.text');
    same(`select cast(json_extract(value, '$.中文 键') as integer) n from kv where key='eq:q'`, [{ n: 1 }]);
  });
  it("翻译看不清列类型时，和文本列比较走文本比较", () => {
    // `t` is a text CTE column here, while another scope's `t` is a table with a numeric column of that name.
    same(`with t as (select key create_ms from kv where key like 'eq:%')
      select k.key from (select key, value from kv where key like 'eq:%' limit 100) k join t on json_extract(k.value,'$.ref')=t.create_ms
      where exists(select 1 from lark_messages t where t.create_ms>0) order by k.key`, [{ key: "eq:f" }, { key: "eq:t" }]);
  });
});

describe("strftime 格式里的字母和带偏移的时间", () => {
  it("偏移换算到 UTC，格式里的 T 和 Z 原样", () => {
    same("select strftime('%Y-%m-%dT%H:%M:%fZ', '2026-10-28T16:40:00+08:00') a, strftime('%Y-%m-%dT%H:%M:%fZ', '2026-10-28T03:40:00.250-05:00') b, strftime('%Y-%m-%d %H:%M', ?) c",
      [{ a: "2026-10-28T08:40:00.000Z", b: "2026-10-28T08:40:00.250Z", c: "2026-10-27 23:30" }], "2026-10-28T08:30:00+09:00");
    same("select strftime('%Hh%Mm', '2026-10-28T16:40:00Z') a", [{ a: "16h40m" }]);
  });
});

describe("substr 的负起点从末尾数（substr-negative）", () => {
  it("末尾 n 个字符、超出长度、带长度的负起点", () => {
    same("select substr('rule:ws:oc_1', -length(?)) a, substr('abc', -5) b, substr('abcdef', -3, 2) c, substr('abc', -5, 3) d, substr('abc', 2) e",
      [{ a: ":oc_1", b: "abc", c: "de", d: "a", e: "bc" }], ":oc_1");
    same("select key from kv where key like 'eq:%' and substr(key, -length(?)) = ? order by key", [{ key: "eq:q" }], ":q", ":q");
  });
});
