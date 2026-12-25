// Translation rules for SQLite's dynamic types (truth values, compound columns, numbers from JSON text, round,
// JSON paths, times with offsets): each statement gives the same rows on SQLite and, in a PostgreSQL run
// (OMEM_TEST_DATABASE=postgres), on PostgreSQL. Without PostgreSQL the SQLite side still pins the expected rows.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { all, run, type Db } from "../../../../src/core/db.ts";
import { translate } from "../../../../src/kernel/db/sql-dialect/index.ts";
import { pgMode, sqliteTestApp, testApp } from "../../../helpers.ts";

type App = Awaited<ReturnType<typeof testApp>>;
const apps: App[] = [];
let dbs: Db[] = [];
beforeAll(async () => {
  apps.push(await sqliteTestApp());
  if (pgMode) apps.push(await testApp());
  dbs = apps.map(app => app.db);
  for (const db of dbs) {
    // EXISTS 可以先扫内表。这里测 JSON 的真值，表里只放本组的 JSON，去掉启动时写的时间戳。
    await run(db, "delete from kv");
    const rows: Array<[string, unknown]> = [
      ["eq:t", { flag: true, n: 2, ms: 5, text: "1x", ref: "eq:f" }], ["eq:f", { flag: false, n: 3, ms: "7", text: "abc", ref: "eq:t" }],
      ["eq:z", { flag: 0, n: "4", obj: { a: 1 }, text: "", ref: "eq:none" }], ["eq:q", { change: { files: { "_skills/a.b/SKILL.md": { after: { text: "新版" } } } }, "中文 键": 1 }],
    ];
    for (const [key, value] of rows) await run(db, "insert into kv(key,value) values(?,?)", key, JSON.stringify(value));
    await run(db, "insert into lark_messages(message_id,chat_id,create_ms,position) values('eq:m1','c1',1,7),('eq:m2','c2',2,null)");
  }
});
afterAll(() => { for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); } });

/** Same rows on every backend of the run, and the rows SQLite gives. */
async function same(sql: string, expected: unknown[], ...params: Array<string | number | null>) {
  for (const db of dbs) expect(await all(db, sql, ...params), `${sql}`).toEqual(expected);
}

describe("条件位置的 json_extract 按 SQLite 真值（boolean-context）", () => {
  it("WHERE / AND / NOT 里的 JSON 布尔、数字和文本", async () => {
    await same("select key from kv where key like 'eq:%' and json_extract(value,'$.flag') order by key", [{ key: "eq:t" }]);
    await same("select key from kv where key like 'eq:%' and not json_extract(value,'$.flag') order by key", [{ key: "eq:f" }, { key: "eq:z" }]);
    await same("select key from kv where json_extract(value,'$.text') and key like 'eq:%' order by key", [{ key: "eq:t" }]);
    await same("select key from kv where key like 'eq:%' and (json_extract(value,'$.n') or json_extract(value,'$.flag')) order by key", [{ key: "eq:f" }, { key: "eq:t" }, { key: "eq:z" }]);
    // An object or array is text that does not start with a number.
    await same("select key from kv where key like 'eq:%' and json_extract(value,'$.obj') order by key", []);
  });
  it("CASE WHEN 里与参数一起，在函数参数之内也算条件", async () => {
    const sql = "select key, json(case when ? or json_extract(value,'$.flag') then 'true' else 'false' end) v from kv where key in ('eq:t','eq:f') order by key";
    await same(sql, [{ key: "eq:f", v: "false" }, { key: "eq:t", v: "true" }], 0);
    await same(sql, [{ key: "eq:f", v: "true" }, { key: "eq:t", v: "true" }], 1);
  });
  it("EXISTS 子查询里的条件", async () => {
    await same("select k.key from kv k where k.key like 'eq:%' and exists(select 1 from kv j where j.key=k.key and json_extract(j.value,'$.flag')) order by k.key", [{ key: "eq:t" }]);
  });
  it("简单 CASE 的 WHEN 是比较值，不当条件", async () => {
    await same("select case 1 when 1 then 'a' else 'b' end v, case when 1 then 'c' end w", [{ v: "a", w: "c" }]);
    expect(translate("select case kind when 1 then 'a' end from runs", "postgres").sql).not.toContain("<> 0");
  });
});

describe("UNION 同一列有比较有其他值（compound-boolean）", () => {
  it("比较分支转整数，各分支都是比较的列不动", async () => {
    await same(`select * from (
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
  it("CTE 里取出的 JSON 值求和、求平均", async () => {
    await same(`with v as (select json_extract(value,'$.ms') ms, json_extract(value,'$.n') n from kv where key like 'eq:%')
      select cast(sum(ms) as integer) s, avg(ms) a, cast(coalesce(sum(n),0) as integer) c from v`, [{ s: 12, a: 6, c: 9 }]);
    await same("select cast(sum(json_extract(value,'$.n')) as integer) s from kv where key like 'eq:%'", [{ s: 9 }]);
  });
  it("coalesce 的数值列和 JSON 值取同一类型", async () => {
    await same(`select m.message_id id, cast(coalesce(m.position, json_extract(k.value,'$.n')) as integer) p from lark_messages m
      join kv k on k.key=case m.message_id when 'eq:m1' then 'eq:t' else 'eq:f' end where m.message_id like 'eq:%' order by m.message_id`,
    [{ id: "eq:m1", p: 7 }, { id: "eq:m2", p: 3 }]);
  });
  it("带位数的 round 返回实数", async () => {
    await same("select round(2.345, 1) a, round(5, 1) b, round(?, 2) c", [{ a: 2.3, b: 5, c: 1.24 }], 1.235);
    await same("select round(sum(json_extract(value,'$.ms')) * 1.5, 1) r from kv where key like 'eq:%'", [{ r: 18 }]);
  });
});

describe("JSON 路径与比较（compat）", () => {
  it("带引号的键和不带引号的非 ASCII 键", async () => {
    await same(`select json_extract(value, ?) t, json_type(value, ?) k from kv where key='eq:q'`, [{ t: "新版", k: "text" }], '$.change.files."_skills/a.b/SKILL.md".after.text', '$.change.files."_skills/a.b/SKILL.md".after.text');
    await same(`select cast(json_extract(value, '$.中文 键') as integer) n from kv where key='eq:q'`, [{ n: 1 }]);
  });
  it("和实数列、整数列以及常量比较", async () => {
    for (const db of dbs) {
      await run(db, "insert into metrics(id,name,status,created_at,updated_at) values('eq:p','实数','proposed','t','t')");
      await run(db, "insert into metric_points(metric_id,at,value,created_at) values('eq:p','t',2.5,'t')");
    }
    const sql = (op: string) => `select k.key from kv k join metric_points p on p.metric_id='eq:p' where k.key like 'eq:%' and json_extract(k.value,'$.n') ${op} p.value order by k.key`;
    await same(sql(">"), [{ key: "eq:f" }, { key: "eq:z" }]);
    await same(sql("<"), [{ key: "eq:t" }]);
    await same("select key from kv k join lark_messages m on m.message_id='eq:m1' where key in ('eq:t','eq:f') and json_extract(k.value,'$.n') < m.position and json_extract(k.value,'$.n') >= 3 order by key", [{ key: "eq:f" }]);
  });
  it("jsonb 和文本里的 JSON 都能和大整数、小数、实数表达式及嵌套的 JSON 文本比较", async () => {
    const doc = '{"n":9007199254740993,"v":2.5,"obj":{"n":1}}';
    for (const db of dbs) {
      await run(db, "insert into metrics(id,name,status,created_at,updated_at) values('eq:c','比较','proposed','t','t')");
      await run(db, "insert into metric_points(metric_id,at,value,dims,note,created_at) values('eq:c','t',2.5,?,?,'t')", doc, doc);
    }
    for (const col of ["dims", "note"]) {
      await same(`select metric_id from metric_points where metric_id='eq:c'
        and json_extract(${col},'$.n') > 9007199254740992
        and json_extract(${col},'$.v') = 2.5 and json_extract(${col},'$.v') = coalesce(value,0)
        and json_extract(${col},'$.obj') = json_object('n',coalesce(json_extract(note,'$.obj.n'),0))`,
      [{ metric_id: "eq:c" }]);
    }
  });
  it("数值列会转换完整的数字字符串，常量和表达式保留 JSON 字符串的类型", async () => {
    await same(`select k.key from kv k join lark_messages m on m.message_id='eq:m1'
      where k.key='eq:z' and m.position>json_extract(k.value,'$.n')
      and json_extract(k.value,'$.n')>7 and json_extract(k.value,'$.n')>coalesce(m.position,0)`, [{ key: "eq:z" }]);
    await same(`select message_id from lark_messages where json_extract('{"n":" +.7e1 "}','$.n')=position
      and json_extract('{"n":"4x"}','$.n')>position and message_id like 'eq:%'`, [{ message_id: "eq:m1" }]);
    for (const db of dbs) {
      await run(db, "insert into metrics(id,name,status,created_at,updated_at) values('eq:d','小数','proposed','t','t')");
      await run(db, "insert into metric_points(metric_id,at,value,created_at) values('eq:d','t',2.5,'t')");
    }
    await same(`select metric_id from metric_points p where p.metric_id='eq:d' and json_extract('{"n":"2.5"}','$.n')=p.value`,
      [{ metric_id: "eq:d" }]);
  });
  it("运行器期限按毫秒数筛选并排序，JSON 字符串与同表数值列按数字比较", async () => {
    for (const db of dbs) {
      await run(db, "insert into items(id,space_id,kind,title,created_at,updated_at) values('eq:i','eq:s','task','项目 A','t','t')");
      for (const ms of [100, 10, 9]) await run(db, `insert into item_stages(item_id,stage_id,state,since,control,updated_at)
        values('eq:i',?,'doing','t',?,'t')`, String(ms), JSON.stringify({ runnerDeadline: ms, version: "1" }));
    }
    await same(`select stage_id from item_stages s where s.item_id='eq:i' and state='doing'
      and json_extract(control,'$.runnerDeadline') <= ? and json_extract(control,'$.reported') is not 1
      and json_extract(s.control,'$.version')=s.round order by json_extract(control,'$.runnerDeadline')`,
    [{ stage_id: "9" }, { stage_id: "10" }], 12);
  });
  it("翻译看不清列类型时，和文本列比较走文本比较", async () => {
    // `t` is a text CTE column here, while another scope's `t` is a table with a numeric column of that name.
    await same(`with t as (select key create_ms from kv where key like 'eq:%')
      select k.key from (select key, value from kv where key like 'eq:%' limit 100) k join t on json_extract(k.value,'$.ref')=t.create_ms
      where exists(select 1 from lark_messages t where t.create_ms>0) order by k.key`, [{ key: "eq:f" }, { key: "eq:t" }]);
  });
});

describe("json(x) 的文本和 json_each 的分组", () => {
  it("json(x) 去掉空白、保持成员顺序，放进其他 JSON 函数和 instr 里也一样", async () => {
    await same(`select json('{"n":0, "a":[1, 2],  "b":true,"s":" a , b "}') j, json_array(json('[1, 2]')) a, json(?) p`,
      [{ j: '{"n":0,"a":[1,2],"b":true,"s":" a , b "}', a: "[[1,2]]", p: '{"z":1,"a":{"y":2,"b":3}}' }], '{"z": 1, "a": {"y": 2, "b": 3}}');
    await same(`select instr(json(?), '"fullAccess":true') > 0 f`, [{ f: 1 }], '{"name": "x", "fullAccess": true}');
  });
  it("按 json_each 的值分组：值相同、类型不同的分开，同 SQLite", async () => {
    await same(`select j.value v, count(*) n from json_each('[1,"1","1",2,2,2]') j group by j.value order by n`, [{ v: 1, n: 1 }, { v: "1", n: 2 }, { v: 2, n: 3 }]);
    await same(`select value v, count(*) n from json_each('{"a":"x","b":"x","c":"y"}') group by value order by n desc`, [{ v: "x", n: 2 }, { v: "y", n: 1 }]);
    await same(`select j.key k, count(*) n from json_each('[5,6]') j group by j.key order by k`, [{ k: 0, n: 1 }, { k: 1, n: 1 }]);
  });
});

describe("strftime 格式里的字母和带偏移的时间", () => {
  it("偏移换算到 UTC，格式里的 T 和 Z 原样", async () => {
    await same("select strftime('%Y-%m-%dT%H:%M:%fZ', '2026-10-28T16:40:00+08:00') a, strftime('%Y-%m-%dT%H:%M:%fZ', '2026-10-28T03:40:00.250-05:00') b, strftime('%Y-%m-%d %H:%M', ?) c",
      [{ a: "2026-10-28T08:40:00.000Z", b: "2026-10-28T08:40:00.250Z", c: "2026-10-27 23:30" }], "2026-10-28T08:30:00+09:00");
    await same("select strftime('%Hh%Mm', '2026-10-28T16:40:00Z') a", [{ a: "16h40m" }]);
  });
});

describe("substr 的负起点从末尾数（substr-negative）", () => {
  it("末尾 n 个字符、超出长度、带长度的负起点", async () => {
    await same("select substr('rule:ws:oc_1', -length(?)) a, substr('abc', -5) b, substr('abcdef', -3, 2) c, substr('abc', -5, 3) d, substr('abc', 2) e",
      [{ a: ":oc_1", b: "abc", c: "de", d: "a", e: "bc" }], ":oc_1");
    await same("select key from kv where key like 'eq:%' and substr(key, -length(?)) = ? order by key", [{ key: "eq:q" }], ":q", ":q");
  });
});
