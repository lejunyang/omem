import { expect } from "vitest";
import { summarizeRows, type ValueRow } from "../../../../src/kernel/db/sql-values.ts";
import type { SqlInvocation } from "../../../../src/kernel/db/sql-record.ts";
import { createRequire } from "node:module";
import type { Db } from "../../../../src/core/db.ts";
import { translate } from "../../../../src/kernel/db/sql-dialect/index.ts";
import { nameSql } from "../../../../src/kernel/db/sql-dialect/expressions.ts";
import type { SqlEntry } from "../../../../scripts/sql-inventory.ts";

import type { startMysql } from "../../../../scripts/sql-mysql-check.ts";
import type { CheckSchema } from "../../../../scripts/sql-schema.ts";

export const runtime = createRequire(import.meta.url)("./runtime.ts") as typeof import("./runtime.ts");
const { all, run, dbTurn, SQLITE_FILE_MODULES } = runtime;
const { inspectSqlPlans, tables, tableNames } = await runtime.plans;
const { bindMysql, mysqlRows, readMysqlRow, replayCalls } = await runtime.mysqlDiff;

type Client = Awaited<ReturnType<typeof startMysql>>["mysql"];

function scope(e:SqlEntry) {
  if (!e.static) return "动态";
  if (SQLITE_FILE_MODULES.some(m=>m.file===e.file)) {
    const dml=["select","insert","update","delete"].includes(e.kind) || /^(begin|commit|rollback)$/i.test(e.sql);
    if(!dml || /\b(?:pull_entry_\w+|pull_(?:source_keys|assets|bytes|mappings|pairs|moves)|connections|dbstat|sqlite_sequence|sqlite_schema|pragma_table_list)\b|\b(?:from|join|into|update)\s+(?:r|main|entry_pull|src)\./i.test(e.sql)) return "SQLite 文件";
  }
  if (e.origin==="migration" || e.file==="src/core/db.ts" && e.function==="openDb") return "历史迁移";
  if (e.file.includes("search/postgres/") || /json_array_elements_text\(/.test(e.sql)) return "PostgreSQL 检索";
  if (e.file.includes("sql-driver/") && !/^(begin|commit|rollback)$/i.test(e.sql) || e.file.endsWith("threads-worker.ts") && e.kind==="pragma") return "驱动专用";
  if (e.kind==="other" && !/^(begin|commit|rollback)/i.test(e.sql)) return "拼接片段";
}

export async function checkStatic(mysql:Client,schema:CheckSchema,entries:SqlEntry[]) {
  const selected=entries.filter(e=>!scope(e));
  const list=selected.flatMap(e=>{
    const t=translate(e.sql,"mysql",{tables:[{name:"omem_module_versions",columns:["module","version","updated_at"],primaryKey:["module"],uniqueKeys:[["module"]]}]});
    expect(t.unsupported,e.file+":"+e.line).toEqual([]);
    if (/^start transaction$/i.test(t.sql)) { mysql(t.sql+"; rollback;"); return []; }
    const w=t.mysql!.write;
    return [w?.before?.sql,w?.setup,t.sql,w?.cleanup,w?.after?.sql].flatMap(sql=>sql?[{sql,e}]:[]);
  });
  // 模块版本表由安装器在业务表之外维护。
  mysql("create table omem_module_versions(module varchar(191) primary key,version bigint not null,updated_at longtext not null)");
  const batch=list.map(({sql})=>"set @s=0x"+Buffer.from(sql).toString("hex")+"; prepare stmt from @s;").join("\n");
  const {stderr}=mysql(batch,true);
  expect(stderr).toBe("");
  await checkPlans(mysql,schema,selected);
}

// 没有索引能用的几处，原因见 mysql.md「大表计划」。看的是有没有能用的索引，不看优化器最后选了哪个，后者随抽样统计变。
const exceptions=["run_artifacts#readSandboxAssets","runs#backfillCodeFollow","sources#knowledgeOrigin","sources#workFileHeld"];

async function checkPlans(mysql:Client,schema:CheckSchema,selected:SqlEntry[]) {
  const setup=["set foreign_key_checks=0; begin;"];
  for (const t of schema.tables.filter(t=>tables.has(t.name))) {
    const cols=t.columnInfo.filter(c=>c.pk || c.notnull && c.dflt_value===null || /^(input|context|created_at|updated_at|at|status|user_id|space_id|create_ms|parent_id|kind|trigger_by|work_id|lane|chat_id|sender_id|thread_id)$/.test(c.name));
    const values=cols.map(c=>c.name==="purpose"?"'answer'":c.type==="INTEGER" || c.type==="REAL"?"n":
      /^(input|context|data|meta|resources|results)$/.test(c.name)?"json_object('agentWorkId',cast(n as char))":"cast(n as char)");
    setup.push(`insert into ${nameSql(t.name)}(${cols.map(c=>nameSql(c.name))})
      with recursive nums(n) as (select 1 union all select n+1 from nums where n<400) select ${values} from nums;`);
  }
  setup.push("commit; analyze table "+[...tables].join(",")+"; select '@0';");
  const {searches}=await inspectSqlPlans(selected);
  const cases=[...searches].map(([e,aliases])=>({e,aliases,names:tableNames(e.sql)}));
  const queries=cases.map(({e},i)=>{
    const t=translate(e.sql,"mysql");
    const sql=bindMysql(t,t.parameters.map(()=>"300"));
    const paramSql=sql.replace(/\b(limit|offset) '300'/gi,"$1 20");
    return `select '@${i}'; explain format=traditional ${paramSql};`;
  });
  const recent={sources:"updated_at",source_access:"checked_at",source_reads:"at",source_viewers:"at",
    file_variants:"created_at",run_artifacts:"created_at",source_locations:"sync_updated_at",runs:"created_at",
    run_events:"at",messages:"created_at",lark_messages:"create_ms",search_log:"at"};
  const latest=Object.entries(recent).map(([table,col])=>`explain format=tree select ${col} from ${table} order by ${col} desc limit 10;`);
  const checks=mysql([...setup,...latest,"explain format=tree "+bindMysql(translate("select id from runs where json_extract(input,'$.agentWorkId')=?","mysql"),["300"])+";"].join("\n"));
  expect(checks.stdout).not.toMatch(/table scan|sort:/i);
  expect(checks.stdout).toContain("runs_agent_work");
  const {stdout,stderr}=mysql(["set foreign_key_checks=0;",...queries,...[...tables].map(t=>"delete from "+t+";")].join("\n"),true);
  expect(stderr).toBe("");
  let at=0;
  const scans:string[]=[];
  for (const line of stdout.trim().split("\n")) {
    if (line.startsWith("@")) {at=Number(line.slice(1));continue;}
    const [, ,alias,,access,possible]=line.split("\t");
    const {e,aliases,names}=cases[at];
    if (access==="ALL" && possible==="NULL" && aliases.has(alias)) scans.push(`${names.get(alias)}#${e.function}`);
  }
  expect([...new Set(scans)].sort()).toEqual(exceptions);
}

export async function readCases(mysql:Client,db:Db) {
  const cases:[string,...(number|string|null)[]][]=[
    ["select ?2 n,?1 x,?2 y",1,"甲"],
    ["select 'A' like 'a' a,'É' like 'é' b,'a\\b' like 'a\\b' c,'a.b' glob 'a?b' d,'abc' glob 'a[bc]*' e"],
    ["select length('甲a') n,substr('abc',0,2) a,substr('abc',-1,1) b,substr('abc',3,-2) c,instr('甲a','a') i,'x'||null v"],
    ["select max(2,null) a,min(1,2) b,5/2 c,round(2.5) d,iif(1,'a','b') e,total(null) f,sum(null) g"],
    ["select strftime('%Y-%m-%dT%H:%M:%fZ',1.321,'unixepoch') at,unixepoch('1970-01-02') s,julianday('1970-01-01') j,date('1970-01-01','+1 day') d,datetime('1970-01-01') dt"],
    ["select 'abc'=0 a,1='1' b, 'abc'>1 c, 2 < '0' d"],
    ["select cast((17-?)/10 as integer) a,cast((-17+?)/10 as integer) b,cast((86400000-?)/86400000 as integer) c",1,1,1],
    ["select value from json_each(?) where value='src:'||?",'["src:x"]',"x"],
    ["select cast(? as bigint) a,cast(? as numeric) b",42,"2.5"],
    ["with t as (select 'r' id) select t.id from t where json_extract(?,'$.ref')=+t.id", '{"ref":"r"}'],
    ["select 'kept' v where json_extract(?,'$.url') collate nocase < ?", JSON.stringify({url:"A".repeat(191)+"b"}),"a".repeat(191)+"C"],
    ["select 'excluded' v where json_extract(?,'$.url') collate nocase < ?", JSON.stringify({url:"a".repeat(191)+"d"}),"A".repeat(191)+"c"],
    ["select json_extract(?,'$.x')=? a,json_extract(?,'$.x')=? b",'{"x":true}',1,'{"x":false}',0],
    ["select json_extract(?1,'$[#-1].n') a,json_set(?1,'$[#-1].n','[#-1]') b",'[{"n":1},{"n":2}]'],
    ["select coalesce(json_extract(?1,'$.n'),0) a,coalesce(json_extract(?1,'$.b'),0) b,coalesce(json_extract(?1,'$.x'),0) c",'{"n":"1","b":true,"x":null}'],
    ["select json(?1) a,instr(json(?1),'\"a\":1') b",'{ "n": "x, y: z", "a": 1 }'],
    ["select value from json_each(?) j where j.value=0",'[0,"0",false,"a"]'],
    ["select null is 0 a,null is not 1 b,1 is distinct from null c,(1,2)<(1,3) d"],
    ["with t(n) as (select 1 union all select 2) select count(*) filter(where n=1) c,group_concat(n,'|' order by n desc) g from t"],
    ["with t(n) as (select null union all select 1) select n from t order by n nulls last limit -1"],
    ["with recursive tree(x) as (values('a') union all select x||'b' from tree where length(x)<4) select x from tree"],
    ["select 'Ab' collate nocase='ab' a,'É' collate nocase='é' b"],
    ["select count(*) n from schedules where (last_run_at is null) and (enabled > ?) and (enabled < ?) and not (enabled <= ?)",-1,"abc",-1],
    ["select (enabled > ?) a,(enabled < ?) b,(enabled >= ?) c,(enabled <= ?) d from schedules limit 1","abc","abc",null,"1"],
    ["select count(*) n from spaces where length(id) = ?",2],
    ["select sum(n) filter(where n=2) s from (select 1 n union all select 2) t"],
    ["select key,value,type,atom,fullkey from json_each(?) order by key",'[1,"1",true,false,null,{"a":1}]'],
    ["select key,value,type,atom,fullkey from json_each(?) order by key",'{"a":1,"b":false}'],
    ["select (select json_extract(d,'$.n') from (select ? d) x) n",'{"n":7}'],
    ["select json_extract(?,'$.a') a,json_extract(?,'$.b') b,json_extract(?,'$.c') c",'{"a":true}','{"b":null}','{"c":[1,2]}'],
    ["select json_extract(?,'$.x')=? a,json_extract(?,'$.x')=? b,json_extract(?,'$.x')>0 c",'{"x":1}',1,'{"x":"1"}',1,'{"x":"0"}'],
    ["select json_array(json_extract(?,'$.a'),json_extract(?,'$.b'),json_extract(?,'$.c')) a",'{"a":true}','{"b":2}','{"c":[1]}'],
    ["select json_object('a',json_extract(?1,'$.a'),'b',json_array(1)) j",'{"a":[2]}'],
    ["select value from kv where 0 union all select json_array('a')"],
    ["with c as (select value->>'host' host from json_each(?)) select host,?->>'n' as n from c where host='x'",'[{"host":"x"}]','{"n":2}'],
    ["select json_extract(?,'$.a')=? ok",JSON.stringify({a:"a".repeat(192)}),"a".repeat(191)+"b"],
    ["select value from json_each(?) where json_extract(value,'$.flag')",'[{"flag":true},{"flag":false},{"flag":"1x"},{"flag":"abc"}]'],
    ["select json_group_array(json_extract(value,'$.n')) a from json_each(?)",'[{"n":true},{"n":"1"},{"n":2}]'],
    // 展开的是更前面一张表的列，中间隔着别的表。
    ["select b.n,j.value from (select '[1,\"x\"]' v) a,(select 5 n) b,json_each(a.v) j order by j.key"],
    ["select b.n,j.value from (select '[1]' v) a left join (select 1 n) b on b.n=2,json_each(a.v) j where j.value=1"],
    // 只有关联上的行才是 JSON。
    ["select a.id,j.value from (select 1 id,'{\"r\":[7]}' v union all select 2,'普通文本') a join (select 1 id) b on b.id=a.id,json_each(a.v,'$.r') j"],
    ["pragma table_info(profile_facts)"],
    ["select name from sqlite_master where type='table' and name='kv'"],
  ];
  for (const [sql,...params] of cases) {
    const t=translate(sql,"mysql");
    expect(t.unsupported,sql).toEqual([]);
    const {stdout,stderr}=mysql(mysqlRows(t,bindMysql(t,params)),true);
    expect(stderr,sql).toBe("");
    expect(stdout.trim().split("\n").filter(Boolean).map(line=>readMysqlRow(t,line)),sql).toEqual(await all(db,sql,...params));
  }
}

export async function writeCases(mysql:Client,db:Db) {
  const statements=[
    "insert into kv(key,value) values('m2:a','0') returning key,value",
    "update kv set value='0' where key='m2:a'",
    "select key=0 a,0=key b,key is 0 c,value is 0 d from kv where key='m2:a'",
    "insert or ignore into kv(key,value) values('m2:a','2')",
    "insert or ignore into kv(key,value) values('m2:null',null)",
    "insert into kv(key,value) values('m2:a','0') on conflict(key) do update set value=excluded.value",
    "insert into kv(key,value) values('m2:a','1') on conflict(key) do update set value=excluded.value where value='2' returning key,value",
    "insert into kv(key,value) values('m2:a','1') on conflict(key) do update set value=excluded.value where value='0' returning key,value",
    "insert into kv(key,value) values('m2:a','2') on conflict(key) do nothing returning key",
    "insert or replace into kv(key,value) values('m2:b','2')",
    "replace into kv(key,value) values('m2:b','3')",
    "insert or replace into kv(key,value) select 'm2:b','4' where exists(select 1 from kv where key='missing')",
    "insert or ignore into kv(key,value) select 'm2:a','9' union all select 'm2:c','9'",
    "insert or ignore into kv select key,'8' from kv where key like 'm2:%'",
    "delete from kv where key='m2:c' returning key,value",
    "update kv set value=value||'!' where rowid in (select rowid from kv where key like 'm2:%' order by key limit 1)",
    "update kv set value=k.value from (select value from kv where key='m2:b') k where kv.key='m2:a'",
    "update kv set value=value||'x' where key like 'm2:%' returning key,value",
    "delete from kv where key='m2:b' returning key,value",
    "with ids as (select key from kv where key='m2:a') delete from kv where key in (select key from ids)",
    "insert into req_links(id,from_id,to_id,kind,note,created_at) values('a','a','b','old','note','0')",
    "insert into req_links(id,from_id,to_id,kind,note,created_at) values('b','a','b','new','next','1') on conflict(from_id,to_id) do update set kind=excluded.kind,note=kind returning id,kind,note",
    "update req_links set kind='last',note=kind where id='a' returning kind,note",
    "delete from req_links where id='a'",
    "insert into spaces(id,name,created_at,updated_at) values('m2','项目 A','0','0')",
    "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at) values('s','m2','doc','a','a','h','a','0','0')",
    "insert into chunks(id,source_id,space_id,ord,kind,line_start,line_end,text,embedding) values(7,'s','m2',0,'doc',1,1,'a',x'01')",
    "select ord='abc' a,ord is 'abc' b,ord is not 'abc' c from chunks where id=7",
    "update chunks set embedding=embedding where id=7",
    "update chunks set title=title where id=7",
    "select count(*) n from vector_log where chunk_id=7",
    "insert into stored_file_refs values('sources','r','n1','t')",
    "insert or ignore into stored_file_refs select 'sources','r',value,'t' from json_each('[\"n1\",\"n2\",\"n3\"]') where typeof(value)='text'",
    "select name from stored_file_refs where ref='r' order by name",
    "insert into kv(key,value) select 'm2:j'||key,json_extract(value,'$.a') from json_each('[{\"a\":\"x\"},{\"a\":2},{\"a\":true},{\"a\":[1,\"b\"]}]')",
    "with v as (select 1) insert into kv(key,value) select 'm2:k'||key,value from json_each('[\"y\",3,false]')",
    "update kv set value=(select value from json_each('[\"z\"]')) where key='m2:j0' returning key,value",
    "select key,value from kv where key like 'm2:j%' or key like 'm2:k%' order by key",
    "insert into kv(key,value) values('m2:json',json_object('a','text')) returning value",
    "update kv set value=json_set(value,'$.a','x, y: z','$.b',1) where key='m2:json' returning value",
  ];
  const calls:SqlInvocation[]=[];
  await dbTurn(async()=>{
    for(const sql of statements) {
      const read=sql.includes(" returning ") || sql.startsWith("select ");
      const result=read ? summarizeRows(await all<ValueRow>(db,sql)) : {changes:Number((await run(db,sql)).changes)};
      calls.push({sql,result,entry:read?"all":"run",method:read?"all":"run",kind:"call",params:[],frames:[],database:"test"});
    }
  });
  expect(replayCalls(mysql,"begin;",calls).filter(r=>r.reason!=="same")).toEqual([]);
  const wrong=translate("insert into req_links(id,from_id,to_id,created_at) values('b','x','y','1') on conflict(id) do update set note='wrong'","mysql");
  const {stdout,stderr}=mysql("begin; insert into req_links(id,from_id,to_id,created_at) values('a','x','y','0');"+wrong.sql+";select id,note from req_links;rollback;",true);
  expect(stderr).toMatch(/ERROR 3141/);
  expect(stdout).toBe("a\t\n");
  const foreign=translate("insert or ignore into source_viewers(source_id,user_id,at) values('missing','a','0')","mysql");
  expect(foreign.mysql!.write!.ignore).not.toContain(1452);
  expect(()=>mysql(foreign.sql)).toThrow(/1452/);
}
