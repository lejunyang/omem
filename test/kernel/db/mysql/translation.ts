import { expect } from "vitest";
import { all, type Db } from "../../../../src/core/db.ts";
import { translate } from "../../../../src/kernel/db/sql-dialect/index.ts";
import { nameSql } from "../../../../src/kernel/db/sql-dialect/expressions.ts";
import { inspectSqlPlans, tables, tableNames } from "../../../../scripts/sql-plan-guard.ts";
import { SQLITE_FILE_MODULES, type SqlEntry } from "../../../../scripts/sql-inventory.ts";
import { bindMysql, mysqlRows, readMysqlRow } from "../../../../scripts/sql-mysql-diff.ts";
import type { startMysql } from "../../../../scripts/sql-mysql-check.ts";
import type { CheckSchema } from "../../../../scripts/sql-schema.ts";

type Client = Awaited<ReturnType<typeof startMysql>>["mysql"];

export function scope(e:SqlEntry) {
  if (!e.static) return "动态";
  if (SQLITE_FILE_MODULES.some(m=>m.file===e.file)) return "SQLite 文件";
  if (e.origin==="migration" || e.file==="src/core/db.ts" && e.function==="openDb") return "历史迁移";
  if (e.file.includes("search/postgres/") || /json_array_elements_text\(/.test(e.sql)) return "PostgreSQL 检索";
  if (e.file.includes("sql-driver/") && !/^(begin|commit|rollback)$/i.test(e.sql) || e.file.endsWith("threads-worker.ts") && e.kind==="pragma") return "驱动专用";
  if (e.kind==="other" && !/^(begin|commit|rollback)/i.test(e.sql)) return "拼接片段";
}

export async function checkStatic(mysql:Client,schema:CheckSchema,entries:SqlEntry[]) {
  const selected=entries.filter(e=>!scope(e));
  const list=selected.filter(e=>!["insert","update","delete"].includes(e.kind)).flatMap(e=>{
    const t=translate(e.sql,"mysql");
    expect(t.unsupported,e.file+":"+e.line).toEqual([]);
    if (/^start transaction$/i.test(t.sql)) { mysql(t.sql+"; rollback;"); return []; }
    return [{sql:t.sql,e}];
  });
  // 模块版本表由安装器在业务表之外维护。
  mysql("create table omem_module_versions(module varchar(191) primary key,version bigint not null,updated_at longtext not null)");
  const batch=list.map(({sql})=>"set @s=0x"+Buffer.from(sql).toString("hex")+"; prepare stmt from @s;").join("\n");
  const {stderr}=mysql(batch,true);
  expect(stderr).toBe("");
  await checkPlans(mysql,schema,selected);
}

// SQLite 条件索引在 MySQL 上覆盖全部行。范围很宽或外表只有几百行时，优化器会改用扫描。
const exceptions=new Set([
  "knowledgeOrigin","speakersFrom","capturedChats","pruneSearchLog","embedPending","resolveSourceUris",
  "workFileHeld","writtenPages","idlePages","ownerSenderId","workFacts","workFactsChanged","peopleDue",
  "policyUsage","readSandboxAssets","busyDelegations","ownerMessages","readerChatSources","toolLatency",
  "publicWork","focusedHistory","queueTimedOwnerReconcile","visibleCopies",
]);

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
    const [, ,alias,,access]=line.split("\t");
    const {e,aliases,names}=cases[at];
    if (access==="ALL" && aliases.has(alias)) scans.push(`${names.get(alias)} ${e.file}#${e.function}`);
  }
  expect(scans.filter(name=>!exceptions.has(name.split("#").at(-1)!))).toEqual([]);
}

export async function readCases(mysql:Client,db:Db) {
  const cases:[string,...(number|string|null)[]][]=[
    ["select ?2 n,?1 x,?2 y",1,"甲"],
    ["select 'A' like 'a' a,'É' like 'é' b,'a\\b' like 'a\\b' c,'a.b' glob 'a?b' d,'abc' glob 'a[bc]*' e"],
    ["select length('甲a') n,substr('abc',0,2) a,substr('abc',-1,1) b,substr('abc',3,-2) c,instr('甲a','a') i,'x'||null v"],
    ["select max(2,null) a,min(1,2) b,5/2 c,round(2.5) d,iif(1,'a','b') e,total(null) f,sum(null) g"],
    ["select strftime('%Y-%m-%dT%H:%M:%fZ',1.321,'unixepoch') at,unixepoch('1970-01-02') s,julianday('1970-01-01') j,date('1970-01-01','+1 day') d,datetime('1970-01-01') dt"],
    ["select null is 0 a,null is not 1 b,1 is distinct from null c,(1,2)<(1,3) d"],
    ["with t(n) as (select 1 union all select 2) select count(*) filter(where n=1) c,group_concat(n,'|' order by n desc) g from t"],
    ["with t(n) as (select null union all select 1) select n from t order by n nulls last limit -1"],
    ["with recursive tree(x) as (values('a') union all select x||'b' from tree where length(x)<4) select x from tree"],
    ["select key,value,type,atom,fullkey from json_each(?) order by key",'[1,"1",true,false,null,{"a":1}]'],
    ["select key,value,type,atom,fullkey from json_each(?) order by key",'{"a":1,"b":false}'],
    ["select json_extract(?,'$.a') a,json_extract(?,'$.b') b,json_extract(?,'$.c') c",'{"a":true}','{"b":null}','{"c":[1,2]}'],
    ["select json_extract(?,'$.x')=? a,json_extract(?,'$.x')=? b,json_extract(?,'$.x')>0 c",'{"x":1}',1,'{"x":"1"}',1,'{"x":"0"}'],
    ["select json_group_array(json_extract(value,'$.n')) a from json_each(?)",'[{"n":true},{"n":"1"},{"n":2}]'],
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
