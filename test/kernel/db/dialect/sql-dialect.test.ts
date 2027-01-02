import { describe, expect, it } from "vitest";
import { translate, tokenize, RULES, type TableShape } from "../../../../src/kernel/db/sql-dialect/index.ts";
const tables: TableShape[] = [{ name: "things", columns: ["id", "label", "count"], primaryKey: ["id"], uniqueKeys: [], rowid: "rowid", columnTypes: { id: "bigint", count: "bigint", label: "text" } },
  { name: "docs", columns: ["id", "body"], primaryKey: ["id"], uniqueKeys: [], rowid: "rowid", columnTypes: { id: "bigint", body: "jsonb" } }];
const examples: Record<string, string> = {
  'cast-integer': 'select cast(label as integer) n from things',
  "boolean-context": "select id from things where json_extract(label,'$.on') and count>0",
  "compound-boolean": "select label='a' f from things union all select 0 from things",
  "aggregate-numeric": "select avg(n) from (select json_extract(label,'$.n') n from things)",
  "round-digits": "select round(count, 1) from things",
  "substr-negative": "select substr(label, -length(?)) from things where substr(label, -3, 2) = ?",
  'recursive-terms': 'with recursive t(id) as (select 1 union select 2 union select r.id from t cross join things r on r.id=t.id) select id from t',
  'update-ignore': 'update or ignore things set label=? where label=?',
  "output-star": "select * from things", "output-expression": "select count(*) from things", "output-alias": "select id runId from things",
  "integer-predicate": "select 1 where 1", typeof: "select typeof(label) from things", miss_knowledge_query: "select miss_knowledge_query(label) from things",
  parameters: "select ?", "insert-ignore": "insert or ignore into things(id) values (?)",
  "insert-replace": "insert or replace into things(id,label) values (?,?)", "on-conflict": "insert into things(id) values (?) on conflict(id) do nothing",
  "conflict-qualify": "insert into things(id,count) values (?,1) on conflict(id) do update set count=count+1",
  "is-value": "select label is not 'a' from things", "scalar-minmax": "select max(count,1) from things", char: "select char(10)",
  "json-numeric-is": "select json_extract(label,'$.a') is not 1 from things",
  "json-numeric": "select json_extract(label,'$.a')=1 from things",
  "json-parameter": "select json_set(label,'$.a',?) from things",
  "parameter-null": "select ? is null",
  "unary-plus": "select label=+id from things",
  "json-each-number": "select id from things where id in (select value from json_each(?))",
  "sqlite-catalogue": "select name from sqlite_master",
  "join-without-on": "select * from things join json_each(label) j where j.value='a'",
  "keyword-alias": "select json_extract(label,'$.month') month from things",

  "cross-join-on": "select * from things t cross join things b on t.id=b.id",
  ifnull: "select ifnull(x,0) from things", instr: "select instr(label,'a') from things", "group-concat": "select group_concat(id) from things",
  glob: "select * from things where label not glob 'a*'", nocase: "select label from things order by label collate nocase",
  "indexed-by": "select * from things indexed by things_id", "is-parameter": "select * from things where label is not ?",
  strftime: "select strftime('%s','now')", julianday: "select julianday('now')", unixepoch: "select unixepoch('now')",
  datetime: "select datetime('now','-1 day')", date: "select date('now')", json_extract: "select json_extract(label,'$.a') from things",
  json_each: "select value from json_each('[1,2]')", json_type: "select json_type(label,'$.a') from things",
  json_valid: "select json_valid(label) from things", json_array_length: "select json_array_length(label) from things",
  json_set: "select json_set(label,'$.a',1) from things", json_remove: "select json_remove(label,'$.a') from things",
  json_patch: "select json_patch(label,'{}') from things", json_insert: "select json_insert(label,'$.a',1) from things",
  json_object: "select json_object('a',1)", json_array: "select json_array(1,2)", json_group_array: "select json_group_array(id) from things",
  json_group_object: "select json_group_object(id,label) from things", json: "select json(label) from things",
  "json-arrow": "select label->>'a' from things", "jsonb-text": "select id from docs where body like '%a%'",
  "jsonb-write": "update docs set body = json_set(body,'$.a',?) where id = ?", "json-each-value": "select json_extract(j.value,'$.a') from things, json_each(label) j", rowid: "select rowid from things", "limit-negative": "select * from things limit -1", "boolean-arithmetic": "select 1 + (id in (1,2)) from things",
  division: "select id / 2 from things", concat: "select id || label from things", "coalesce-types": "select coalesce(id,'') from things",
};
const expectedSql: Record<string, string> = {
  'cast-integer': 'select cast(label as bigint) "n" from things',
  "boolean-context": "select id from things where omem_compat.truth(omem_compat.json_extract(label,'$.on')) and count>0",
  "compound-boolean": "select (label='a')::integer \"f\" from things union all select 0 as \"0\" from things",
  "aggregate-numeric": "select (avg(omem_compat.num(n)))::double precision as \"avg(n)\" from (select omem_compat.json_extract(label,'$.n') \"n\" from things) as \"__omem_shape_66\"",
  "round-digits": "select (round((omem_compat.num(count))::numeric, 1))::double precision as \"round(count, 1)\" from things",
  "substr-negative": "select omem_compat.substr(label, -length($1)) as \"substr(label, -length(?))\" from things where omem_compat.substr(label, -3, 2) = $2",
  'recursive-terms': 'with recursive t("id") as ((select 1 as "1"  union  select 2 as "2" ) union  select r.id from t  join things r on r.id=t.id) select id from t',
  'update-ignore': 'update things set label=$1 where label=$2',
  "output-star": 'select "things"."id", "things"."label", "things"."count" from things',
  "output-expression": 'select count(*) as "count(*)" from things',
  "output-alias": 'select id "runId" from things',
  "integer-predicate": "select 1 as \"1\" where (1 <> 0)",
  "typeof": "select omem_compat.typeof(label) as \"typeof(label)\" from things",
  "miss_knowledge_query": "select omem_compat.miss_knowledge_query(label) as \"miss_knowledge_query(label)\" from things",
  "parameters": "select $1 as \"?\"",
  "insert-ignore": "insert   into things(id) values ($1) on conflict do nothing",
  "insert-replace": "insert /* omem:replace */   into things(id,label) values ($1,$2) on conflict (\"id\") do update set \"label\"=excluded.\"label\",\"count\"=excluded.\"count\",\"rowid\"=excluded.\"rowid\"",
  "on-conflict": "insert into things(id) values ($1) on conflict(id) do nothing",
  "conflict-qualify": "insert into things(id,count) values ($1,1) on conflict(id) do update set count=things.\"count\"+1",
  "is-value": "select label is distinct from  'a' as \"label is not 'a'\" from things",
  "scalar-minmax": "select (case when array_position(array[count,1],null) is not null then null else greatest(count,1) end) as \"max(count,1)\" from things",
  "char": "select chr(10) as \"char(10)\"",
  "json-numeric-is": "select omem_compat.json_numeric(label,'$.a') is distinct from  1 as \"json_extract(label,'$.a') is not 1\" from things",
  "json-numeric": "select omem_compat.json_compare(label,'$.a',1,'=') as \"json_extract(label,'$.a')=1\" from things",
  "json-parameter": "select omem_compat.json_minify(omem_compat.json_mutate((label)::jsonb,('$.a')::text,($1)::jsonb,'set')) as \"json_set(label,'$.a',?)\" from things",
  "parameter-null": "select ($1)::text is null as \"? is null\"",
  "unary-plus": "select label=id as \"label=+id\" from things",
  "json-each-number": "select id from things where id in (select (value)::bigint from omem_compat.json_each($1))",
  "sqlite-catalogue": "select name from omem_compat.catalogue() as \"sqlite_master\"",
  "join-without-on": "select \"things\".\"id\", \"things\".\"label\", \"things\".\"count\", \"j\".\"key\", \"j\".\"value\", \"j\".\"type\", \"j\".\"atom\", \"j\".\"id\", \"j\".\"parent\", \"j\".\"fullkey\", \"j\".\"path\" from things cross join omem_compat.json_each(label) j where j.value='a'",
  "keyword-alias": "select omem_compat.json_extract(label,'$.month') \"month\" from things",
  "cross-join-on": "select \"t\".\"id\", \"t\".\"label\", \"t\".\"count\", \"b\".\"id\", \"b\".\"label\", \"b\".\"count\" from things t  join things b on t.id=b.id",
  "ifnull": "select coalesce(x,0) as \"ifnull(x,0)\" from things",
  "instr": "select omem_compat.instr(label,'a') as \"instr(label,'a')\" from things",
  "group-concat": "select string_agg((id)::text,',') as \"group_concat(id)\" from things",
  "glob": "select \"things\".\"id\", \"things\".\"label\", \"things\".\"count\" from things where not omem_compat.glob( 'a*',label)  ",
  "nocase": "select label from things order by lower(label collate \"C\")  ",
  "indexed-by": "select \"things\".\"id\", \"things\".\"label\", \"things\".\"count\" from things   ",
  "is-parameter": "select \"things\".\"id\", \"things\".\"label\", \"things\".\"count\" from things where label is distinct from  $1",
  "strftime": "select floor(extract(epoch from current_timestamp))::bigint::text as \"strftime('%s','now')\"",
  "julianday": "select ((round(extract(epoch from current_timestamp) * 1000) + 210866760000000)::double precision / 86400000.0) as \"julianday('now')\"",
  "unixepoch": "select floor(extract(epoch from current_timestamp))::bigint as \"unixepoch('now')\"",
  "datetime": "select to_char((current_timestamp + interval '-1 day') at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS') as \"datetime('now','-1 day')\"",
  "date": "select to_char(current_timestamp at time zone 'UTC', 'YYYY-MM-DD') as \"date('now')\"",
  "json_extract": "select omem_compat.json_extract(label,'$.a') as \"json_extract(label,'$.a')\" from things",
  "json_each": "select value from omem_compat.json_each('[1,2]')",
  "json_type": "select omem_compat.json_type(label,'$.a') as \"json_type(label,'$.a')\" from things",
  "json_valid": "select omem_compat.json_valid(label) as \"json_valid(label)\" from things",
  "json_array_length": "select omem_compat.json_array_length(label) as \"json_array_length(label)\" from things",
  "json_set": "select omem_compat.json_minify(omem_compat.json_mutate((label)::jsonb,('$.a')::text,coalesce(to_jsonb(1),'null'::jsonb),'set')) as \"json_set(label,'$.a',1)\" from things",
  "json_remove": "select omem_compat.json_minify(omem_compat.json_mutate((label)::jsonb,('$.a')::text,'null'::jsonb,'remove')) as \"json_remove(label,'$.a')\" from things",
  "json_patch": "select omem_compat.json_minify(omem_compat.json_patch((label)::jsonb,('{}')::jsonb)) as \"json_patch(label,'{}')\" from things",
  "json_insert": "select omem_compat.json_minify(omem_compat.json_mutate((label)::jsonb,('$.a')::text,coalesce(to_jsonb(1),'null'::jsonb),'insert')) as \"json_insert(label,'$.a',1)\" from things",
  "json_object": "select omem_compat.json_minify(jsonb_build_object('a',coalesce(to_jsonb(1),'null'::jsonb))) as \"json_object('a',1)\"",
  "json_array": "select omem_compat.json_minify(jsonb_build_array(coalesce(to_jsonb(1),'null'::jsonb),coalesce(to_jsonb(2),'null'::jsonb))) as \"json_array(1,2)\"",
  "json_group_array": "select omem_compat.json_minify(coalesce(jsonb_agg(coalesce(to_jsonb(id),'null'::jsonb)), '[]'::jsonb)) as \"json_group_array(id)\" from things",
  "json_group_object": "select omem_compat.json_minify(coalesce(jsonb_object_agg((id)::text,coalesce(to_jsonb(label),'null'::jsonb)), '{}'::jsonb)) as \"json_group_object(id,label)\" from things",
  "json": "select omem_compat.json(label) as \"json(label)\" from things",
  "json-arrow": "select omem_compat.json_extract(label,'$.a') as \"label->>'a'\" from things",
  "jsonb-text": "select id from docs where omem_compat.json_minify(body) like '%a%'",
  "json-each-value": "select omem_compat.json_extract(j.jvalue,'$.a') as \"json_extract(j.value,'$.a')\" from things, omem_compat.json_each_j(label) j",
  "jsonb-write": "update docs set body = omem_compat.json_mutate((body)::jsonb,('$.a')::text,($1)::jsonb,'set') where id = $2",
  "rowid": "select rowid as \"rowid\" from things",
  "limit-negative": "select \"things\".\"id\", \"things\".\"label\", \"things\".\"count\" from things limit all",
  "boolean-arithmetic": "select 1 + ((id in (1,2)))::integer as \"1 + (id in (1,2))\" from things",
  "division": "select id / 2 as \"id / 2\" from things",
  "concat": "select id || label as \"id || label\" from things",
  "coalesce-types": "select coalesce(id,'') as \"coalesce(id,'')\" from things",
};
// Ignore formatting whitespace while keeping literal contents and every SQL token.
const sqlTokens = (sql: string) => tokenize(sql).tokens.filter(t => t.kind !== "space").map(t => t.text);
describe("词法 SQL 方言", () => {
  for (const rule of RULES) {
    it(`${rule.name}：识别代码，保护字符串和注释`, () => {
      const sql = examples[rule.name]; expect(sql).toBeTruthy();
      const result = translate(sql, "postgres", { tables });
      expect(result.rules).toContain(rule.name); expect(result.unsupported).toEqual([]);
      expect(expectedSql[rule.name]).toBeTruthy();
      expect(sqlTokens(result.sql)).toEqual(sqlTokens(expectedSql[rule.name]));
      if (rule.name === "indexed-by") {
        expect(result.sql).not.toMatch(/\bindexed\s+by\b/i);
        expect(result.sql).not.toContain("things_id");
      }
      const literal = `'${sql.replaceAll("'", "''")}'`;
      const opaque = `select ${literal} as "label" -- ${sql}\n/* ${sql} */`;
      const untouched = translate(opaque, "postgres", { tables });
      expect(untouched.sql).toBe(opaque); expect(untouched.rules).toEqual([]);
      if (rule.semantic) expect(result.warnings.some(w => w.rule === rule.name)).toBe(true);
    });
  }
  it("连续位置、编号位置与三种命名参数沿 SQLite 槽位重排", () => {
    const result = translate("select ?2, ?1, ?, :name, @name, $name, :name, ?2, ?", "postgres");
    expect(result.sql).toBe('select $1 as "?2", $2 as "?1", $3 as "?", $4 as ":name", $5 as "@name", $6 as "$name", $4 as ":name", $1 as "?2", $7 as "?"');
    expect(result.parameters).toEqual([
      { postgres: 1, sqlite: 2 }, { postgres: 2, sqlite: 1 }, { postgres: 3, sqlite: 3 },
      { postgres: 4, sqlite: 4, name: ":name" }, { postgres: 5, sqlite: 5, name: "@name" },
      { postgres: 6, sqlite: 6, name: "$name" }, { postgres: 7, sqlite: 7 },
    ]);
  });
  it("字面量、引号标识符和注释均不作参数或规则匹配", () => {
    const sql = `select '? -- $.a.b', "json_extract", \`rowid\`, [glob], ? /* ?1 */ -- :name\n`;
    expect(translate(sql, "postgres").sql).toBe(sql.replace("'? -- $.a.b'", "'? -- $.a.b' as \"'? -- $.a.b'\"").replace(", ? /*", ', $1 as "?" /*'));
    expect(tokenize("select 1.2e-3, 'it''s', ?1").tokens.map(t => t.text).join("")).toBe("select 1.2e-3, 'it''s', ?1");
  });
  it("输出参数重排也保护 SQLite 方括号标识符，原生 ARRAY 内的槽位仍重排", () => {
    const result = translate("select [$9], ?2, ?1, min(?1,?2)", "postgres");
    expect(result.sql).toBe('select [$9], $1 as "?2", $2 as "?1", (case when array_position(array[$2,$1],null) is not null then null else least($2,$1) end) as "min(?1,?2)"');
    expect(result.parameters).toEqual([{ postgres: 1, sqlite: 2 }, { postgres: 2, sqlite: 1 }]);
    expect(translate("select array[$9], ?", "postgres").sql).toBe('select array[$9] as "array[$9]", $1 as "?"');
  });
  it("嵌套表达式和规则之间的注释保留", () => {
    const result = translate("select ifnull /* name */ (json_extract(x, /* path */ '$.a'), 'json_set?') from things indexed /* hint */ by idx", "postgres");
    expect(result.sql).toContain("coalesce("); expect(result.sql).toContain("omem_compat.json_extract");
    for (const comment of ["/* name */", "/* path */", "/* hint */"]) expect(result.sql).toContain(comment);
    expect(result.sql).toContain("'json_set?'");
    expect(result.sql).not.toMatch(/\bindexed\s*(?:\/\*[\s\S]*?\*\/\s*)?by\b/i);
    expect(result.sql).not.toMatch(/\bidx\b/);
  });
  it("IS 参数比较使用 NULL 安全等价操作", () => {
    expect(translate("select a is ?, b is not :v, c is null", "postgres").sql).toBe('select a is not distinct from $1 as "a is ?", b is distinct from  $2 as "b is not :v", c is null as "c is null"');
  });
  it("REPLACE 的省略列取默认值（EXCLUDED 带着默认值和新抽的 rowid）；目标表未知时返回原因；两个冲突键时自己删冲突行", () => {
    expect(translate(examples["insert-replace"], "postgres", { tables }).sql).toContain('"count"=excluded."count","rowid"=excluded."rowid"');
    expect(translate(examples["insert-replace"], "postgres").unsupported[0].code).toBe("replace-key");
    const twoKeys = translate(examples["insert-replace"], "postgres", { tables: [{ ...tables[0], uniqueKeys: [["label"]] }] });
    expect(twoKeys.unsupported).toEqual([]); expect(twoKeys.sql).toMatch(/^with "__omem_replace_rows"\("id","label"\) as \(values \(cast\(\$1 as bigint\),cast\(\$2 as text\)\)\)/);
    expect(translate("insert or replace into things(label) values (?)", "postgres", { tables: [{ ...tables[0], uniqueKeys: [["label"]] }] }).unsupported[0].code).toBe("replace-key");
  });
  it("REPLACE 拒绝条件与表达式唯一键，避免只处理主键冲突", () => {
    for (const index of [{ unique: 1, partial: 1, columns: [{ name: "label" }] }, { unique: 1, partial: 0, columns: [{ name: null }] }]) {
      expect(translate(examples["insert-replace"], "postgres", { tables: [{ ...tables[0], indexes: [index] }] }).unsupported[0].code).toBe("replace-key");
    }
  });
  it.each([
    ["select strftime('%Q','now')", "time-format"], ["select datetime('now', 'unsupported')", "time-modifier"],
    ["insert into things values (?) on conflict do update set label=excluded.label", "conflict-target"],
    ["select json_extract(x,'$.a','$.b')", "function-arity"], ["select ?0", "parameter-index"], ["insert or replace", "insert-shape"],
    ["select 'unfinished", "unterminated-quote"], ["select 1 /* unfinished", "unterminated-comment"],
  ])("无法翻译时保留结构化原因：%s", (sql, code) => expect(translate(sql, "postgres").unsupported.some(e => e.code === code)).toBe(true));
  it("整数主键的 rowid 读别名按表元数据改写", () => {
    expect(translate("select t.rowid from things t", "postgres", { tables: [{ ...tables[0], rowid: "id" }] }).sql).toBe('select t."id" as "id" from things t');
  });
  it("JSON 参数标记编码，路径参数保持 text；尾部追加和倒数路径都保留", () => {
    const result = translate("select json_set(label, ?, ?, '$[#-1].at', ?) from things", "postgres", { tables });
    expect(result.sql).toBe("select omem_compat.json_minify(omem_compat.json_mutate(omem_compat.json_mutate((label)::jsonb,( $1)::text,( $2)::jsonb,'set'),( '$[#-1].at')::text,( $3)::jsonb,'set')) as \"json_set(label, ?, ?, '$[#-1].at', ?)\" from things");
    expect(result.parameters).toEqual([{ postgres: 1, sqlite: 1 }, { postgres: 2, sqlite: 2, encoding: "json" }, { postgres: 3, sqlite: 3, encoding: "json" }]);
    expect(translate("select json_insert(label,'$[#]',json(?))", "postgres").sql).toBe("select omem_compat.json_minify(omem_compat.json_mutate((label)::jsonb,('$[#]')::text,coalesce(to_jsonb(($1)::jsonb),'null'::jsonb),'insert')) as \"json_insert(label,'$[#]',json(?))\"");
    const repeated = translate("update things set label=json_set(label,'$.a',:v) where label=:v", "postgres");
    expect(repeated.sql).toBe("update things set label=omem_compat.json_minify(omem_compat.json_mutate((label)::jsonb,('$.a')::text,($1)::jsonb,'set')) where label=$2");
    expect(repeated.parameters).toEqual([{ postgres: 1, sqlite: 1, name: ":v", encoding: "json" }, { postgres: 2, sqlite: 1, name: ":v" }]);
  });
  it("explain 后面的语句和单独时一样改写（递归 CTE、输出列名）", () => {
    const sql = "with recursive tree(id) as (select ? union select r.id from tree join runs r on r.parent_id=tree.id union select r.id from tree join runs r on json_extract(r.input,'$.continueFrom')=tree.id) select id from tree";
    const alone = translate(sql, "postgres").sql;
    expect(alone).toContain("cross join lateral");
    for (const prefix of ["explain ", "explain analyze verbose ", "explain (format text) "]) expect(translate(prefix + sql, "postgres").sql).toBe(prefix + alone);
  });
  it("json(x) 保持成员顺序，放进其他 JSON 函数时仍取 jsonb", () => {
    expect(translate("select json(label) j from things", "postgres").sql).toBe('select omem_compat.json(label) "j" from things');
    expect(translate("select json_array(json(label)) j from things", "postgres").sql).toBe(`select omem_compat.json_minify(jsonb_build_array(coalesce(to_jsonb((label)::jsonb),'null'::jsonb))) "j" from things`);
    expect(translate("select instr(json(label), 'x') from things", "postgres").sql).toContain("omem_compat.instr(omem_compat.json(label), 'x')");
  });
  it("一元加号跟在 and、or、where、on 后面也去掉，两个值相加的不动", () => {
    expect(translate("select s.id from sources s join spaces p on +p.id=s.space_id where +s.visibility='space' and s.id=? and +s.space_id=? or not +s.kind='chat'", "postgres").sql)
      .toBe("select s.id from sources s join spaces p on p.id=s.space_id where s.visibility='space' and s.id=$1 and s.space_id=$2 or not s.kind='chat'");
    expect(translate("select id from things where count + 1 > ? and count+2 < ?", "postgres").sql).toBe("select id from things where count + 1 > $1 and count+2 < $2");
  });
  it("MySQL 保留位置占位符", () => expect(translate("select ?", "mysql")).toMatchObject({
    sql: 'select ? as "?"', mysql: { slots: [1] }, unsupported: [],
  }));
  it("MySQL 按向量索引表达式筛选待处理和已处理的分块", () => {
    for (const state of ["is null", "is not null"]) {
      const sql = `select c.id from chunks c where c.embedding ${state}`;
      expect(translate(sql, "mysql").sql).toContain(`((c.embedding ${state})=1)`);
    }
  });
});

it("数值常量只在条件边界比较非零，不改变 SELECT/BETWEEN/参数", () => {
  for (const sql of ["select * from t where 1", "select * from t where (0) or 1", "select case when 1 then 2 end", "select * from t where not 1"]) {
    const out = translate(sql, "postgres"); expect(out.sql).toMatch(/<> 0/); expect(out.rules).toContain("integer-predicate");
  }
  expect(translate("select n from t where n between coalesce(x,y,z) and 1", "postgres").sql).not.toContain("<> 0");
  expect(translate("select 1, n from t where n between 0 and 1", "postgres").sql).not.toContain("<> 0");
  expect(translate("select 1 where ?", "postgres").sql).toBe('select 1 as "1" where $1');
  expect(translate("select typeof(name) from t", "postgres").sql).toContain("omem_compat.typeof(name)");
});

it("嵌套条件的数值谓词只改一次", () => {
  expect(sqlTokens(translate("select * from (select 1 as n where 1 and 1 order by n) q", "postgres").sql)).toEqual(sqlTokens('select "q"."n" from (select 1 as "n" where (1 <> 0) and (1 <> 0) order by n) q'));
});

it("JSON 与负数条件在左右两边保持存储类比较",()=>{
  expect(translate("select json_extract(x,'$.n')>-1 n","postgres").sql).toBe("select omem_compat.json_compare(x,'$.n',-1,'>') \"n\"");
  expect(translate("select -1<json_extract(x,'$.n') n","postgres").sql).toBe("select omem_compat.json_compare(x,'$.n', -1,'>') \"n\"");
});

it("无偏移日期在兼容边界按 UTC 解释",()=>{
  expect(translate("select date('1970-01-01') n","postgres").sql).toBe("select to_char(omem_compat.time_input(('1970-01-01')::text) at time zone 'UTC', 'YYYY-MM-DD') \"n\"");
});
