import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { all, openSqliteFile, type SqlParams } from "../src/core/db.ts";
import { translate, tokenize, type Translation } from "../src/kernel/db/sql-dialect/index.ts";
import { lit, nameSql } from "../src/kernel/db/sql-dialect/expressions.ts";
import { decodeValue, encodeValue, jsonProjections, rowKey, summarizeRows, type SqlValue, type ValueRow } from "../src/kernel/db/sql-values.ts";
import known from "./sql-mysql-known.json" with {type:"json"};
import { sqlFingerprint, bindParameters, deterministicOrder, readQuery, runTests, DEFAULT_TESTS } from "./sql-diff-common.ts";
import type { SqlInvocation } from "../src/kernel/db/sql-record.ts";
import { readRecording, recordedEntry } from "./sql-record-check.ts";
import type { SqlSegment } from "./sql-pg-diff-capture.ts";
import { findMysql, withMysql, type startMysql } from "./sql-mysql-check.ts";
import type { Statement } from "../src/kernel/db/sql-dialect/mysql/write.ts";
import type { TableShape } from "../src/kernel/db/sql-dialect/index.ts";
const tables:TableShape[]=(JSON.parse(readFileSync(new URL("../schema/mysql/columns.json",import.meta.url),"utf8")) as TableShape[]).filter(t=>"addedRowid" in t);

type Client = Awaited<ReturnType<typeof startMysql>>["mysql"];

function literal(v: SqlValue) {
  if (typeof v==="string") return v.includes("\0") || v.includes("\n") || v.includes("\r")
    ? `convert(x'${Buffer.from(v).toString("hex")}' using utf8mb4) collate utf8mb4_0900_bin` : lit(v);
  if (v && typeof v==="object") {
    if ("blob" in v) return "x'"+v.blob+"'";
    if ("bigint" in v) return v.bigint;
    throw new Error("参数类型不支持");
  }
  return String(v);
}

export function bindMysql(t: Translation, params: SqlInvocation["params"], step:Statement={sql:t.sql,slots:t.mysql!.slots}) {
  const args=bindParameters(t,params);
  let i=0;
  return tokenize(step.sql).tokens.map(tok=>{
    if (tok.kind!=="parameter") return tok.text;
    const slot=step.slots[i++];
    if(slot==="keys") return "@keys";
    return typeof slot==="number" ? literal(args[slot-1]) : lit(JSON.stringify(args[slot.json-1]));
  }).join("");
}

// CLI 每行一个 JSON 对象，保留 SQL 数字和文本的类型。二进制值用和录制器一样的十六进制。
export function mysqlRows(t: Translation, sql: string) {
  const {columns}=t.mysql!;
  const fields=columns.map(c=>lit(c)+","+nameSql(c));
  return `select json_object(${fields}) from (${sql}) as _result`;
}

export function readMysqlRow(t: Translation, line: string): ValueRow {
  const row=JSON.parse(line);
  for (const [key,value] of Object.entries(row)) {
    if (t.mysql!.json.includes(key) && value!==null) {
      const v=JSON.parse(String(value));
      row[key]=typeof v==="boolean"?Number(v):v!==null && typeof v==="object"?JSON.stringify(v):v;
    } else if (t.mysql!.compact.includes(key) && value!==null) {
      row[key]=JSON.stringify(typeof value==="string" ? JSON.parse(value) : value);
    } else if (typeof value==="boolean") row[key]=Number(value);
    else if (typeof value==="string" && value.startsWith("base64:type")) row[key]={blob:Buffer.from(value.split(":").at(-1)!,"base64").toString("hex")};
  }
  return row;
}

async function snapshot(path: string,calls:SqlInvocation[]) {
  const db=openSqliteFile(path,{readOnly:true});
  const script=["set foreign_key_checks=0;"];
  const inserts=new Set(calls.map(c=>/^\s*(?:insert(?: or \w+)?|replace) into ["`]?([a-z_]+)/i.exec(c.sql)?.[1]));
  for(const table of tables) if(inserts.has(table.name) && table.rowid &&
    (table.rowid!=="rowid" || calls.some(c=>/\browid\b/i.test(c.sql)&&c.sql.includes(table.name)))) script.push("alter table "+nameSql(table.name)+" auto_increment=1;");
  script.push("start transaction; savepoint _record;");
  try {
    const names=new Set((await all<{name:string}>(db,"select name from sqlite_master where type='table'")).map(r=>r.name));
    for (const table of tables) {
      if (!names.has(table.name)) continue;
      const cols=table.rowid==="rowid" && !table.columns.includes("rowid")?["rowid",...table.columns]:table.columns;
      const sql=cols.map(nameSql).join(",");
      const rows=await all<ValueRow>(db,`select ${sql} from ${nameSql(table.name)}`);
      if (!rows.length) continue;
      script.push(`replace into ${nameSql(table.name)}(${sql}) values ${rows.map(r=>"("+cols.map(c=>literal(encodeValue(r[c])))+")")};`);
    }
  } finally {db.close();}
  return script.join("\n");
}

// 已知差异单独计数。生成列以外的字段、行数或错误类别变化仍报差异。
function knownRead(sql:string, expected:number, actual:number, fields:string[]) {
  const hash=sqlFingerprint(sql);
  const entry=known.cases.find(c=>c.hash===hash);
  if(!entry) return;
  const {mode,columns}=entry;
  if(mode==="catalogue") return mode;
  if(mode==="pull" || mode==="generated-ref") return expected>0 && !actual ? mode:undefined;
  if(mode==="workspace" && !columns.length) return !actual && expected>0 || fields.join()==="n" ? mode:undefined;
  if(expected===actual && fields.every(k=>columns.includes(k))) return mode;
}

// 在同一个 CLI 会话中重放，按标记分隔结果。-vv 同时输出 OK 包的匹配行数。
export function replayCalls(mysql:Client,setup:string,calls:SqlInvocation[],cache=new Map<string,Translation>()) {
  const script=[setup];
  const pending=new Map<number,{t:Translation;call:SqlInvocation;rows:ValueRow[];changes?:number;error?:string;skip?:boolean}>();
  const lines:number[]=[];
  let line=setup.split("\n").length+5;
  const outcomes:Array<{sql:string;reason:string;detail?:string}>=[];
  for(const [id,call] of calls.entries()) {
    const sql=call.sql;
    const info=/^pragma (?:main\.)?table_info\("?(\w+)"?\)/i.exec(sql);
    const tableInfo=info && tables.some(t=>t.name===info[1]);
    if (!tableInfo && (/\bpull_entry_\w+|\b(?:from|join)\s+r\.|\b(?:from|into|update)\s+connections\b/i.test(sql) || /\b(?:\w+_fts|chunks_vec|vec_chunks|sqlite_sequence|sqlite_schema|pragma_table_xinfo)\b|^\s*(?:explain|attach|detach|pragma|create|drop|alter|vacuum)\b|\b(?:main|temp)\./i.test(sql))) {
      outcomes.push({sql,reason:"sqlite"});continue;
    }
    const t=cache.get(sql)??translate(tableInfo?sql.replace("main.",""):sql,"mysql");cache.set(sql,t);
    if(t.unsupported.length) {outcomes.push({sql,reason:t.unsupported[0].code}); continue;}
    const bind=(s?:Statement)=>bindMysql(t,call.params,s);
    const body=bind(),w=t.mysql!.write;
    const cmds=[`select '@${id}'`];
    if (tableInfo || readQuery(sql)) cmds.push(mysqlRows(t,body));
    else if (/^begin/i.test(sql)) cmds.push("savepoint _record");
    else if (/^commit/i.test(sql)) cmds.push("release savepoint _record");
    else if (/^rollback$/i.test(sql)) cmds.push("rollback to _record");
    else if(w) {
      const skip=w.before?.purpose==="skip";
      if(w.before) {
        const lock=bind(w.before);
        if (skip) cmds.push("set @skip=exists("+lock+")","select if(@skip,'SKIP','GO')");
        else {
          if (w.before.purpose==="rows") cmds.push(mysqlRows(t,lock));
          cmds.push("set @keys=(select json_arrayagg(__key) from ("+lock+") as _locked)");
        }
      }
      if(w.setup) cmds.push(w.setup);
      cmds.push("select 'WRITE'");
      if (skip) cmds.push("set @dml=if(@skip,'do 0',"+lit(body)+")","prepare dml from @dml","execute dml");
      else cmds.push(body);
      if(w.cleanup) cmds.push("select 'DONE'",w.cleanup);
      if(w.after) cmds.push(mysqlRows(t,bind(w.after))+(skip?" where not @skip":""));
    } else cmds.push(body);
    pending.set(id,{t,call,rows:[]});
    const item=cmds.join(";\n")+";";
    script.push(item);
    for (const _ of item.split("\n")) lines[line++]=id;
  }
  script.push("select 'DONE'; rollback;");
  const {stdout,stderr}=mysql(script.join("\n"),true,true);
  for(const m of stderr.matchAll(/^ERROR (\d+) .*?at line (\d+): (.*)$/gm)) {
    const id=lines[Number(m[2])];
    if(id===undefined) throw new Error("快照导入失败 "+m[0].slice(0,120));
    const entry=pending.get(id)!;
    if(entry.t.mysql!.write?.ignore?.includes(Number(m[1]))) {entry.skip=true;continue;}
    entry.error=m[1]+" "+m[3].slice(0,110);
  }
  let id=-1,writing=false;
  for(const row of stdout.replace(/^--------------\n[\s\S]*?^--------------\n/gm,"").split("\n")) {
    if(/^@\d+$/.test(row)) {id=Number(row.slice(1));writing=false;continue;}
    if(id<0) continue;
    const q=pending.get(id)!;
    if(row==="SKIP") q.skip=true;
    if(row==="WRITE") writing=true;
    if(row==="DONE") writing=false;
    if(row.startsWith("{") && !q.skip) q.rows.push(readMysqlRow(q.t,row));
    const info=/^Rows matched: (\d+)/.exec(row);
    const ok=/^Query OK, (\d+) row/.exec(row);
    if(writing && (ok||info)) q.changes=Number((info??ok)![1]);
  }
  for(const {t,call,rows,error,skip,changes} of pending.values()) {
    const {sql,result}=call;
    if(error || call.error) {
      const kind:Record<string,string>={"1062":"unique","1048":"not-null","3819":"check","1451":"foreign-key","1452":"foreign-key"};
      if (!error || !call.error || kind[error.slice(0,4)]!==call.error) {
        outcomes.push({sql,reason:"mysql",detail:error??call.error});continue;
      }
    } else if ("rows" in result) {
      const actual=call.method==="get"?rows.slice(0,1):rows;
      const fields=jsonProjections(sql).map(f=>f.name);
      const hash=summarizeRows(actual,fields);
      const key=deterministicOrder(sql,result.preview)?"ordered":"unordered";
      if(hash[key]!==result[key]) {
        const changed=Object.keys(result.preview[0]??{}).filter(k=>result.preview.some((r,i)=>
          !actual[i] || rowKey({[k]:r[k]},false,fields)!==rowKey({[k]:actual[i][k]},false,fields)));
        const known=knownRead(sql,result.rows,actual.length,changed);
        outcomes.push({sql,reason:known?"known-"+known:"different",detail:`${result.rows}/${actual.length} ${changed.join(",")}`});continue;
      }
    } else if(result.changes!==null && t.mysql!.write) {
      const mode=t.mysql!.write.changes;
      const count=skip?0:mode==="one"?1:mode==="replace"?Number(!!changes):changes;
      if(count!==result.changes) {outcomes.push({sql,reason:"changes",detail:`${result.changes}/${count}`});continue;}
    }
    outcomes.push({sql,reason:"same"});
  }
  return outcomes;
}

// 录制器在建库前就开始记录，测试段只包含建库后的调用。
// 逐个准备录到的完整语句，包括锁行和读回步骤。
function prepareRecording(mysql: Client, directory:string, cache:Map<string,Translation>, recorded:Set<string>) {
  const statements:string[]=[];
  for (const query of readRecording(join(directory,"sql.jsonl"))) {
    const {sql,file,kind}=recordedEntry(query);
    // 工作线程的调用会写入 SQL 清单，主线程的快照观察器拿不到它的结果。
    const worker=!recorded.has(sql) && file==="src/kernel/db/turn.ts" && ["select","insert","update","delete"].includes(kind);
    const t=cache.get(sql) ?? (worker ? translate(sql,"mysql") : undefined);
    if(!t || /^start transaction$/i.test(t.sql) || t.unsupported.some(u=>u.code==="virtual-table")) continue;
    if(t.unsupported.length) throw new Error(t.unsupported[0].message);
    const w=t.mysql!.write;
    for(const step of [w?.before?.sql,w?.setup,t.sql,w?.cleanup,w?.after?.sql]) if(step)
      statements.push("set @s=0x"+Buffer.from(step).toString("hex")+"; prepare stmt from @s;");
  }
  const {stderr}=mysql(statements.join("\n"),true);
  if(stderr) throw new Error(stderr.slice(0,800));
}

// 段末再读一遍同一份快照，区分写入产生的键、其他连接的写入和查询本身的差异。
async function endReads(manifest:SqlSegment) {
  const db=openSqliteFile(manifest.endSnapshot!,{readOnly:true});
  const reads:SqlInvocation[]=[];
  try {
    for(const call of manifest.calls) {
      if(!readQuery(call.sql) || !["get","all","iterate"].includes(call.method) || call.error ||
        /\b(?:\w+_fts|chunks_vec|vec_chunks|sqlite_sequence|sqlite_schema|pragma_table_xinfo|connections|pull_entry_\w+)\b|\b(?:from|join)\s+(?:main|temp|r)\./i.test(call.sql)) continue;
      const params=call.params.map(p=>p && typeof p==="object" && "named" in p?
        Object.fromEntries(Object.entries(p.named).map(([k,v])=>[k,decodeValue(v)])):decodeValue(p as SqlValue)) as SqlParams;
      const rows=await all<ValueRow>(db,call.sql,...params);
      const data=(call.method==="get"?rows.slice(0,1):rows).map(row=>Object.fromEntries(Object.entries(row).map(([k,v])=>[k,encodeValue(v)])));
      reads.push({...call,result:summarizeRows(data,jsonProjections(call.sql).map(f=>f.name))});
    }
  } finally {db.close();}
  return reads;
}

function segments(directory:string):SqlSegment[] {
  return readFileSync(join(directory,"snapshots/snapshots.jsonl"),"utf8").trim().split("\n").map(x=>JSON.parse(x));
}

export async function mysqlReplay(mysql: Client,directory:string) {
  const manifests=segments(directory);
  const outcomes:ReturnType<typeof replayCalls>=[];
  const cache=new Map<string,Translation>();
  for (const [index,manifest] of manifests.entries()) {
    const setup=await snapshot(manifest.snapshot,manifest.calls);
    outcomes.push(...replayCalls(mysql,setup,manifest.calls,cache).map(r=>({...r,index})));
  }
  prepareRecording(mysql,directory,cache,new Set(manifests.flatMap(m=>m.calls.map(c=>c.sql))));
  return outcomes;
}

export async function mysqlEndReads(mysql:Client,directory:string) {
  const manifests=segments(directory);
  const outcomes:ReturnType<typeof replayCalls>=[];
  const cache=new Map<string,Translation>();
  for(const [index,manifest] of manifests.entries()) {
    const calls=await endReads(manifest);
    if(!calls.length) continue;
    const setup=await snapshot(manifest.endSnapshot!,calls);
    outcomes.push(...replayCalls(mysql,setup,calls,cache).map(r=>({...r,index})));
  }
  return outcomes;
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const tools=findMysql();
  if(!tools) throw new Error("没找到 MySQL");
  const directory=mkdtempSync(join(tmpdir(),"omem-mysql-diff-"));
  try {
    const tests=process.argv.slice(2);
    await runTests(process.cwd(),directory,tests.length?tests:DEFAULT_TESTS);
    await withMysql(tools,async({mysql})=>{
      for(const file of ["compat","baseline"]) mysql(readFileSync("schema/mysql/"+file+".sql","utf8"));
      const reads=await mysqlEndReads(mysql,directory);
      mysql(readFileSync("schema/mysql/triggers.sql","utf8"));
      const rows=[...await mysqlReplay(mysql,directory),...reads];
      const counts:Record<string,number>={};
      for(const row of rows) counts[row.reason]=(counts[row.reason]??0)+1;
      console.log(counts);
      if(rows.some(r=>!["same","sqlite"].includes(r.reason) && !r.reason.startsWith("known-"))) process.exitCode=1;
    });
  } finally {rmSync(directory,{recursive:true,force:true});}
}
