import { seqMap } from "../../../../src/core/seq.ts";
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { all, exec, openSqliteFile, run } from "../../../../src/core/db.ts";
import { encodeValue, summarizeRows } from "../../../../src/kernel/db/sql-values.ts";
import { translate } from "../../../../src/kernel/db/sql-dialect/index.ts";
import { pgLiteral, csvValue, bindParameters, compareRows, deterministicOrder, readQuery, jsonFields, derivedTables, parsePgRows, replayBatch, importSnapshot, diffSnapshots, renderDiffReport } from "../../../../scripts/sql-pg-diff.ts";
import { inspectSchema } from "../../../../scripts/sql-pg-schema.ts";
import { findPostgres, withPostgres, installSchema, type PgInstance } from "../../../../scripts/sql-pg-check.ts";
import type { SqlInvocation } from "../../../../src/kernel/db/sql-record.ts";

it("参数字面量保留引号、反斜杠、换行、数字、NULL 与字节",()=>{
  expect(pgLiteral("a'\\b\n\r")).toBe("E'a''\\\\b\\n\\r'");
  expect(pgLiteral(null)).toBe("NULL");expect(pgLiteral(1.5)).toBe("1.5");
  expect(pgLiteral(encodeValue(Buffer.from([0,255])))).toBe("decode('00ff','hex')");
  expect(pgLiteral(encodeValue(9007199254740993n))).toBe("9007199254740993");
  expect(()=>pgLiteral("\0")).toThrow("NUL");expect(pgLiteral(NaN)).toBe("NULL");expect(pgLiteral(Infinity)).toBe("E'Infinity'::double precision");
});
it("参数按翻译槽位重排，JSON 槽位独立编码",()=>{
  const t=translate("select :x, json_object('x',:x), ?2", "postgres");
  expect(bindParameters(t,[{named:{x:"1"}},2])).toEqual(["1",'"1"',2]);
  expect(bindParameters(translate("select :x", "postgres"),[{named:{x:null}}])).toEqual([null]);
  expect(bindParameters(translate("select ?3,?1", "postgres"),[1,null,3])).toEqual([3,1]);
});
it("CSV 精确区分 NULL/空字符串，转义二进制/换行/引号",()=>{
  expect(csvValue(null)).toBe("\\N");expect(csvValue("")).toBe('""');
  expect(csvValue('a"b\n\\N')).toBe('"a""b\n\\N"');
  expect(csvValue(Buffer.from([0,255]))).toBe('"\\x00ff"');
});
it("纯比较保留行数、重复、NULL/空字符串与时间文本，JSON 按值比较",()=>{
  expect(parsePgRows('[{"n":1.00000000000000000001}]')).toEqual([{n:{decimal:"1.00000000000000000001"}}]);
  expect(compareRows([{n:1}],[{n:{decimal:"1.00000000000000000001"}}],true)).toBe("different");
  expect(parsePgRows('[{"j":{"bigint":"literal"}}]')).toEqual([{j:{json:{bigint:"literal"}}}]);
  expect(parsePgRows('[ {"x":9007199254740993,"s":"9007199254740993"} ]')).toEqual([{x:{bigint:"9007199254740993"},s:"9007199254740993"}]);
  expect(compareRows([{j:'"text"'}],[{j:{json:"text"}}],true,['j'])).toBe("same");
  expect(compareRows([{j:'1.0'}],[{j:{json:1}}],true,['j'])).toBe("same");
  expect(compareRows([{j:'null'}],[{j:{json:null}}],true,['j'])).toBe("same");
  expect(compareRows([{j:null}],[{j:{json:null}}],true,['j'])).toBe("different");
  expect(compareRows([{j:'9007199254740993'}],[{j:'9007199254740992'}],true,['j'])).toBe("different");
  expect(compareRows([{j:'{"n":9007199254740993}'}],[{j:'{"n":9007199254740992}'}],true)).toBe("different");
  expect(compareRows([{j:'{"n":1e999}'}],[{j:'{"n":null}'}],true)).toBe("different");
  expect(compareRows([{x:1}],[{x:1.0}],true)).toBe("same");
  expect(compareRows([{x:1}],[{x:"1.0"}],true)).toBe("type-only");
  expect(compareRows([{x:1}],[{x:true}],true)).toBe("type-only");
  expect(compareRows([{x:null}],[{x:""}],false)).toBe("different");
  expect(compareRows([{x:1},{x:1}],[{x:1}],false)).toBe("different");
  expect(compareRows([{x:'{"a":1,"b":[2]}' }],[{x:'{ "b": [2], "a": 1 }'}],true)).toBe("same");
  expect(compareRows([{x:"2026-01-01"}],[{x:"2026-01-01T00:00:00Z"}],true)).toBe("different");
  expect(compareRows([{x:1},{x:2}],[{x:2},{x:1}],false)).toBe("same");
  expect(compareRows([{x:1},{x:2}],[{x:2},{x:1}],true)).toBe("different");
  expect(compareRows([{x:encodeValue(9007199254740993n)}],[{x:"9007199254740993"}],true)).toBe("type-only");
  expect(compareRows([{x:encodeValue(9007199254740992n)}],[{x:"9007199254740993.0"}],true)).toBe("different");
  expect(summarizeRows([{x:1},{x:2}]).unordered).toBe(summarizeRows([{x:2},{x:1}]).unordered);
});
it("排序只使用外层、完整且无并列的键；只回放 SELECT 与只读 CTE",()=>{
  expect(deterministicOrder("select id from t order by id",[{id:1},{id:2}])).toBe(true);
  expect(deterministicOrder("select id from t order by id",[{id:1},{id:1}])).toBe(false);
  expect(deterministicOrder("select id from (select id from t order by id) t",[{id:1}])).toBe(false);
  expect(readQuery("with t as(select 1) select * from t")).toBe(true);
  expect(readQuery("with t as(delete from things returning *) select * from t")).toBe(false);
});
it("本表同步触发器保留数据，跨表派生表和依赖视图跳过",async ()=>{
  const db=openSqliteFile(":memory:");
  try {
    await exec(db,`create table base(id integer);create table derived(id integer);
      create trigger sync_base after insert on base begin update base set id=new.id where rowid=new.rowid;end;
      create trigger fill_derived after insert on base begin insert into derived values(new.id);end;
      create view derived_view as select * from derived;`);
    expect([...derivedTables(await inspectSchema(db))].sort()).toEqual(["derived","derived_view"]);
  }finally{db.close();}
});
it("JSON 投影识别显式别名，保留引号与大小写，联合/标量提取保守处理",()=>{
  expect(jsonFields('select json(?) as "Value",json_group_array(n) values_json from t')).toEqual([{sqlite:'Value',postgres:'Value',native:true},{sqlite:'values_json',postgres:'values_json',native:false}]);
  expect(jsonFields("select *,json(?) j from t")).toEqual([]);
  expect(jsonFields("select 1 j,json(?) j from t")).toEqual([]);
  expect(jsonFields("select json_extract(n,'$.x') x from t")).toEqual([]);
});
it("自建表读收到 42P01 时列范围外并保留表名，CTE 和普通执行错误分别统计",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"omem-diff-scope-")),snapshot=join(dir,"snapshot.sqlite");
  const db=openSqliteFile(snapshot);
  try {
    await exec(db,"create table things(id integer primary key);insert into things values(1)");
    const schema=await inspectSchema(db);
    await exec(db,"create table tmp_adhoc(id integer primary key);insert into tmp_adhoc values(1)");
    const queries=["select id from tmp_adhoc order by id","with tmp_adhoc as (select id from things) select t.id from tmp_adhoc t","select id from things"];
    const calls:SqlInvocation[]=await seqMap(queries, async sql=>({kind:"call",sql,entry:"all",method:"all",params:[],database:"fixture",frames:[],result:summarizeRows(await all(db,sql))}));
    db.close();
    const pg:PgInstance={dir,pid:0,connection:{host:dir,user:"postgres",database:"postgres"},useSchema:()=>"public",prepare:async()=>new Map(),psql:vi.fn(async sql=>{
      if(!sql.includes("OMEM_DIFF_BEGIN_"))return {stdout:"",stderr:""};
      return {
        stdout:'OMEM_DIFF_BEGIN_0\nOMEM_DIFF_END_0\nOMEM_DIFF_BEGIN_1\n[{"id":1}]\nOMEM_DIFF_END_1\nOMEM_DIFF_BEGIN_2\nOMEM_DIFF_END_2\n',
        stderr:'OMEM_DIFF_BEGIN_0\nERROR: 42P01: relation "tmp_adhoc" does not exist\nERROR: 26000: prepared statement "diff_0" does not exist\nOMEM_DIFF_END_0\nOMEM_DIFF_BEGIN_1\nOMEM_DIFF_END_1\nOMEM_DIFF_BEGIN_2\nERROR: 42703: column "unknown" does not exist\nOMEM_DIFF_END_2\n',
      };
    })};
    const results=await diffSnapshots(pg,schema,[{snapshot,calls}],dir);
    expect(results.map(r=>r.category)).toEqual(["out-of-scope","same","pg-error"]);
    expect(results[0].reason).toBe('missing-table: relation "tmp_adhoc" does not exist');
    expect(results[2].reason).toBe('missing-column: column "unknown" does not exist');
  }finally{if(db.isOpen)db.close();rmSync(dir,{recursive:true,force:true});}
});
it("快照缺基线表时保留 SQLite 原始导入错误，整份快照的读列范围外",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"omem-diff-scope-")),snapshot=join(dir,"snapshot.sqlite");
  const db=openSqliteFile(snapshot);
  try {
    await exec(db,"create table things(id integer primary key);create table fixture_required(id integer primary key)");
    const schema=await inspectSchema(db);
    await exec(db,"drop table fixture_required");
    db.close();
    const pg:PgInstance={dir,pid:0,connection:{host:dir,user:"postgres",database:"postgres"},useSchema:()=>"public",prepare:async()=>new Map(),psql:vi.fn(async()=>({stdout:"",stderr:""}))};
    const calls:SqlInvocation[]=["select id from things","select count(*) n from things"].map(sql=>({kind:"call",sql,entry:"all",method:"all",params:[],database:"fixture",frames:[],result:summarizeRows([])}));
    const results=await diffSnapshots(pg,schema,[{snapshot,calls}],dir);
    expect(results.map(r=>r.category)).toEqual(["out-of-scope","out-of-scope"]);
    for(const result of results)expect(result.reason).toBe("快照导入失败：Error: no such table: fixture_required");
    expect(pg.psql).not.toHaveBeenCalledWith(expect.stringContaining("PREPARE"));
  }finally{if(db.isOpen)db.close();rmSync(dir,{recursive:true,force:true});}
});
it("多行导入错误在报告中保持单行，路径脱敏且表格分隔符转义",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"omem-diff-report-")),snapshot=join(dir,"snapshot.sqlite");
  const db=openSqliteFile(snapshot);
  try {
    await exec(db,"create table things(id integer primary key);insert into things values(1)");
    const schema=await inspectSchema(db);
    db.close();
    const batchPath=join(dir,"batch-0.sql").replaceAll("\\","/");
    const error=`psql 退出 3：psql:${batchPath}:1: ERROR: invalid input syntax | integer\r\nCONTEXT: COPY things, line 1\nDETAIL: invalid value\rHINT: check input`;
    const pg:PgInstance={dir,pid:0,connection:{host:dir,user:"postgres",database:"postgres"},useSchema:()=>"public",prepare:async()=>new Map(),psql:vi.fn(async sql=>{
      if(sql.includes("\\copy"))throw new Error(error);
      return {stdout:"",stderr:""};
    })};
    const calls:SqlInvocation[]=[{kind:"call",sql:"select id from things",entry:"all",method:"all",params:[],database:"fixture",frames:[],result:summarizeRows([{id:1}])}];
    const results=await diffSnapshots(pg,schema,[{snapshot,calls}],dir);
    expect(results[0].category).toBe("out-of-scope");
    expect(results[0].reason).toBe("快照导入失败：Error: "+error);
    const report=renderDiffReport(results,["test/kernel/db/postgres/sql-pg-diff.test.ts"],1,0);
    const reasonRow=report.split("\n").find(line=>line.startsWith("| 快照导入失败："));
    expect(reasonRow).toBe("| 快照导入失败：Error: psql 退出 3：psql:<测试路径>:1: ERROR: invalid input syntax \\| integer<br>CONTEXT: COPY things, line 1<br>DETAIL: invalid value<br>HINT: check input | 1 | 逐条 SQL 的根因与处理见下一张判定表 |");
    expect(report).not.toContain(batchPath);
    expect(report).not.toContain("\r");
    expect(pg.psql).not.toHaveBeenCalledWith(expect.stringContaining("PREPARE"));
    const examples=renderDiffReport([{...results[0],category:"pg-error"}],["test/kernel/db/postgres/sql-pg-diff.test.ts"],1,0);
    expect(examples).not.toContain(batchPath);
    expect(examples).toContain("原因：快照导入失败：Error: psql 退出 3：psql:<测试路径>");
  }finally{if(db.isOpen)db.close();rmSync(dir,{recursive:true,force:true});}
});
const tools=findPostgres();
describe.skipIf(!tools || process.getuid?.()===0)("实际 PostgreSQL 导入与批量回放",()=>{
  it("CSV 导入带 rowid，序列对齐，字面量实际绑定，坏语句不吞后续结果",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"omem-diff-test-"));const db=openSqliteFile(":memory:");
    try {
      await exec(db,"create table things(id integer primary key, text text, data blob, n real)");
      const value='a"b\n\r\\N';await run(db,"insert into things values(?,?,?,?)",4,value,Buffer.from([0,255]),1.5);
      await run(db,"insert into things values(?,?,?,?)",5,"",null,null);
      const schema=await inspectSchema(db);
      await withPostgres(tools!,async pg=>{
        await pg.psql(readFileSync(resolve("src/kernel/db/sql-dialect/compat.sql"),"utf8"),true);
        await installSchema(pg,schema.objects);
        expect(await importSnapshot(pg,db,schema,dir,new Set())).toEqual({tables:1,rows:2});
        const result=await replayBatch(pg,[{sql:"select text,n,encode(data,'hex') data from things where id=$1",params:[4]}, {sql:"select nonexistent",params:[]},{sql:"select $1::text v,$2::bytea b,$3::bigint n",params:["a'\\b\n",{blob:"00ff"},7]},{sql:"select $1::bigint n",params:[{bigint:"9007199254740993"}]}]);
        expect(result[0].rows).toEqual([{text:value,n:1.5,data:"00ff"}]);expect(result[1].error).toBeTruthy();
        expect(result[2].rows).toEqual([{v:"a'\\b\n",b:"\\x00ff",n:7}]);
        const json=await replayBatch(pg,[{sql:'select $1::jsonb j,$2::jsonb k,null::jsonb z',params:['null','"text"'],jsonFields:[{sqlite:'j',postgres:'j',native:true},{sqlite:'k',postgres:'k',native:true},{sqlite:'z',postgres:'z',native:true}]}]);
        expect(json[0].rows).toEqual([{j:{json:null},k:{json:'text'},z:null}]);
        expect(result[3].rows).toEqual([{n:{bigint:"9007199254740993"}}]);
        expect((await pg.psql("insert into things(text) values('next') returning id;",true)).stdout.trim()).toBe("6");
      });
    }finally{db.close();rmSync(dir,{recursive:true,force:true});}
  },30000);
});
