import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { createHash } from 'node:crypto';
import knownDifferences from './sql-pg-known.json' with {type:'json'};
const knownCases:Array<{hash:string;mode:string;columns:string[];excludedTables:string[];evidence:string[];why:string}>=knownDifferences.cases;
import { all, one, run, exec, iterate, openDb, openSqliteFile, sqliteFunction, type SqlParams, type Db } from "../src/core/db.ts";
import { decodeValue, encodeValue, compareRows, summarizeRows, jsonProjections, parseJsonExact, type SqlValue, type ValueRow } from "../src/kernel/db/sql-values.ts";
import { sqliteErrorKind, type SqlInvocation } from "../src/kernel/db/sql-record.ts";
import type { SqlSegment } from "./sql-pg-diff-capture.ts";
import { translate, RULES, type Translation } from "../src/kernel/db/sql-dialect/index.ts";
import { tokenize, isCode, word, identifier } from "../src/kernel/db/sql-dialect/lexer.ts";
import { findPostgres, withPostgres, PG_NOT_FOUND, errorKind, splitStatements, type PgInstance } from "./sql-pg-check.ts";
import { inspectSchema, quoteName, type CheckSchema, type CheckTable } from "./sql-pg-schema.ts";
import { knowledgeQuery } from "../src/context/wiki/miss-leads.ts";
import { registerBrowserUrlFunctions } from "../src/context/search/browser/browser-context-query.ts";
import { insertConsumers } from './sql-write-contracts.ts';
import deferredMetadata from '../schema/postgres/deferred.json' with { type: 'json' };
import { instrumentTriggerSql } from './sql-pg-trigger-audit.ts';
import { triggerValueComparison, derivedIdentityRows } from './sql-pg-trigger-values.ts';
const implementedTriggers = new Set(deferredMetadata.objects.filter(o => o.status === 'implemented').map(o => o.name));
export function excludedTables(schema: CheckSchema): Set<string> {
  return derivedTables({ ...schema, deferred: schema.deferred.filter(t => !implementedTriggers.has(t.name)) });
}
const installedTriggers = (schema: CheckSchema) => schema.triggers.length > 0 && schema.triggers.every(n => implementedTriggers.has(n));
const triggerIdentityKeys:Record<string,string[]>={
  ask_vectors:['target_type','target_id','ask'], code_task_run_history:['work_id','seq','run_id'],
  mock_set_sites:['set_id','host_pattern','path_prefix'], search_seen:['ref'],
  change_log:[], situation_feedback:[], vector_log:[],
};
let usedRowidCache:Set<string>|undefined;
/** Where src/ reads `lastInsertRowid`. Reading all of src/ blocks for 20 s to a minute, so only a rowid that differs asks for it. */
function usedRowid():Set<string> {
  return usedRowidCache??=new Set(insertConsumers().filter(c=>c.used).flatMap(c=>[`${c.file}:${c.line}`,...(c.statementLine?[`${c.file}:${c.statementLine}`]:[])]));
}
export { compareRows } from "../src/kernel/db/sql-values.ts";

export function pgLiteral(value: SqlValue): string {
  if (value === null) return "NULL";
  if (typeof value === "number") { if (!Number.isFinite(value)) return pgLiteral(encodeValue(value)); return String(value); }
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "object") return "bigint" in value ? value.bigint : "blob" in value ? `decode('${value.blob}','hex')` : "decimal" in value ? value.decimal : "real" in value ? `${pgLiteral(value.real)}::double precision` : pgLiteral(JSON.stringify(value.json));
  if (value.includes("\0")) throw new Error("PostgreSQL text 不接受 NUL");
  // Explicit escape strings also protect newlines/backslashes and psql command boundaries.
  return "E'" + value.replaceAll("\\","\\\\").replaceAll("'","''").replaceAll("\r","\\r").replaceAll("\n","\\n") + "'";
}
export function bindParameters(translation: Translation, params: SqlInvocation["params"]): SqlValue[] {
  const named = params[0] !== null && typeof params[0] === "object" && "named" in params[0] ? params[0].named : undefined;
  const positional = named ? params.slice(1) : params;
  return translation.parameters.map(p => {
    const namedSlots = new Set(translation.parameters.filter(p=>p.name).map(p=>p.sqlite));
    const index = p.sqlite - 1 - (named ? [...namedSlots].filter(slot=>slot<p.sqlite).length : 0);
    const value = p.name && named ? Object.hasOwn(named,p.name) ? named[p.name] : named[p.name.slice(1)] : positional[index] as SqlValue;
    if (value === undefined) throw new Error(`未绑定参数槽位 ${p.sqlite}`);
    if (p.encoding === "json") {
      if(value!==null&&typeof value==='object'&&'bigint' in value)return value.bigint;
      if(value!==null&&typeof value==='object'&&'real' in value)return value.real==='-Infinity'?'-9e999':'9e999';
      return JSON.stringify(decodeValue(value));
    }
    return value;
  });
}
/** CSV NULL is unquoted; every non-NULL field is quoted, including empty strings. */
export function csvValue(value: unknown): string {
  if (value === null) return "\\N";
  const text = ArrayBuffer.isView(value) ? "\\x"+Buffer.from(value.buffer,value.byteOffset,value.byteLength).toString("hex") : String(value);
  return '"'+text.replaceAll('"','""')+'"';
}
export function readQuery(sql: string): boolean {
  const code = tokenize(sql).tokens.filter(isCode);
  return ["select","with"].includes(word(code[0])) && !code.some(t=>["insert","update","delete","create","pragma","attach"].includes(word(t))) && !code.slice(0,-1).some(t=>t.text === ";");
}
/** Compare order only if all top-level keys are projected and unique in the actual result. */
export function deterministicOrder(sql: string, rows: ValueRow[]): boolean {
  const code = tokenize(sql).tokens.filter(isCode); let depth=0, order=-1;
  code.forEach((t,n)=>{ if(t.text==="(")depth++;else if(t.text===")")depth--;else if(!depth&&word(t)==="order"&&word(code[n+1])==="by")order=n+2; });
  if(order<0) return false;
  const keys: string[]=[];
  for(let n=order;n<code.length && !["limit","offset"].includes(word(code[n]));n++) {
    const t=code[n]; if(t.text==="," || ["asc","desc","nulls","first","last"].includes(word(t)))continue;
    if(t.kind!=="identifier"&&t.kind!=="quoted"&&t.kind!=="number")return false;
    if(code[n+1]?.text===".")n+=2;
    const key=t.kind==="number" ? Object.keys(rows[0]??{})[Number(t.text)-1] : identifier(code[n]);
    if(!key || rows.some(r=>!Object.hasOwn(r,key)))return false; keys.push(key);
  }
  if(!keys.length)return false;
  const seen=new Set<string>();
  for(const row of rows){const key=JSON.stringify(keys.map(k=>row[k]));if(seen.has(key))return false;seen.add(key);}
  return true;
}
export function derivedTables(schema: CheckSchema): Set<string> {
  const names=new Set(schema.tables.filter(t=>t.virtual).map(t=>t.name));
  for(const trigger of schema.deferred) {
    const tokens=tokenize(trigger.sql).tokens.filter(isCode);
    tokens.forEach((t,n)=>{
      let name: string | undefined;
      if(word(t)==="into" && tokens.slice(Math.max(0,n-3),n).some(p=>word(p)==="insert"))name=identifier(tokens[n+1]);
      if(word(t)==="update")name=identifier(tokens[n+1]);
      if(word(t)==="delete"&&word(tokens[n+1])==="from")name=identifier(tokens[n+2]);
      if(name&&name!==trigger.table&&schema.tables.some(t=>t.name===name))names.add(name);
    });
  }
  let added = true;
  while(added){
    added=false;
    for(const view of schema.objects.filter(o=>o.kind==='view')){
      if(!names.has(view.name)&&tokenize(view.sql).tokens.filter(isCode).some(t=>names.has(identifier(t)))){names.add(view.name);added=true;}
    }
  }
  return names;
}
/** Table dependencies include trigger writes, cascades and views. A dirty
 * source taints only its reachable tables, not unrelated calls in the segment. */
export function affectedTables(schema:CheckSchema, initial:Iterable<string>):Set<string> {
  const names = new Set(initial);
  let expanded = true;
  while (expanded) {
    expanded = false;
    const add = (name:string) => { if (!names.has(name)) { names.add(name); expanded = true; } };
    for (const trigger of schema.deferred.filter(t=>names.has(t.table))) {
      const body = trigger.sql.slice(trigger.sql.toLowerCase().indexOf('begin'));
      const ts = tokenize(body).tokens.filter(isCode);
      ts.forEach((t,n)=>{
        if (word(t)==='into' || word(t)==='update') add(identifier(ts[n+1]));
        if (word(t)==='delete' && word(ts[n+1])==='from') add(identifier(ts[n+2]));
      });
    }
    for (const table of schema.tables) if (table.foreignKeys.some(f=>names.has(f.table)&&[f.on_delete,f.on_update].some(a=>['CASCADE','SET NULL','SET DEFAULT'].includes(a)))) add(table.name);
    for (const view of schema.objects.filter(o=>o.kind==='view')) if (referencedTables(view.sql,schema).some(t=>names.has(t))) add(view.name);
  }
  return names;
}
export function referencedTables(sql:string,schema:CheckSchema):string[] {
  const known = new Set([...schema.tables.map(t=>t.name),...schema.objects.filter(o=>o.kind==='view').map(o=>o.name)]);
  return [...new Set(tokenize(sql).tokens.filter(isCode).filter(t=>t.kind!=='string').map(identifier).filter(n=>known.has(n)))];
}
export function queryScope(sql: string, schema: CheckSchema, skipped: Set<string>): string | undefined {
  const names=tokenize(sql).tokens.filter(isCode).map(t=>identifier(t));
  if(names.some(n=>skipped.has(n)))return "全文检索/触发器维护表";
  if(names.some(n=>["browser_host","browser_match"].includes(n)))return "WHATWG URL 应用函数待适配";
  if(names.some(n=>["random","randomblob","current_timestamp"].includes(n)) || /\b(?:datetime|date|strftime|unixepoch|julianday)\s*\([^)]*'now'/i.test(sql))return "数据库当前时间/随机值";
  if(names.some(n=>n.startsWith("sqlite_")&&!['sqlite_master','sqlite_schema'].includes(n) || n.startsWith("pragma_")))return "SQLite 文件元数据";
  return undefined;
}
export async function importSnapshot(pg: PgInstance, db: ReturnType<typeof openSqliteFile>, schema: CheckSchema, directory: string, skipped = excludedTables(schema)) {
  const ordinary=schema.tables.filter(t=>!t.virtual&&!skipped.has(t.name));
  let script="set session_replication_role=replica;\n";
  if(schema.tables.some(t=>!t.virtual))script+=`truncate ${schema.tables.filter(t=>!t.virtual).map(t=>quoteName(t.name)).join(",")} restart identity cascade;\n`;
  let tables=0, rows=0;
  for(const table of ordinary) {
    const columns=table.columns.includes("rowid") || table.rowid!=="rowid" ? table.columns : ["rowid",...table.columns];
    const csv:string[]=[];
    for await (const row of iterate<Record<string,unknown>>(db,`select ${columns.map(quoteName).join(",")} from ${quoteName(table.name)}`))csv.push(columns.map(c=>csvValue(row[c])).join(","));
    if(!csv.length)continue;
    const file=join(directory,`table-${tables++}.csv`);writeFileSync(file,csv.join("\n")+"\n",{mode:0o600});rows+=csv.length;
    script+=`\\copy ${quoteName(table.name)} (${columns.map(quoteName).join(",")}) from '${file.replaceAll("'","''")}' with (format csv, null '\\N')\n`;
  }
  for(const table of ordinary.filter(t=>t.rowid)) {
    const column=table.rowid!;
    const sequence = /\bautoincrement\b/i.test(table.sqliteSql) && await one(db,"select 1 from sqlite_schema where name='sqlite_sequence'") ? (await one<{seq:number}>(db,"select seq from sqlite_sequence where name=?",table.name))?.seq ?? 0 : 0;
    script+=`select setval(pg_get_serial_sequence(${pgLiteral(quoteName(table.name))},${pgLiteral(column)}),greatest(coalesce(max(${quoteName(column)}),0),${sequence},1),greatest(coalesce(max(${quoteName(column)}),0),${sequence})>=1) from ${quoteName(table.name)};\n`;
  }
  script+="set session_replication_role=origin;\n";
  await pg.psql(script,true);return {tables,rows};
}
export interface JsonField { sqlite: string; postgres: string; native: boolean }
export function jsonFields(sql: string): JsonField[] {
  return jsonProjections(sql).map(f=>({sqlite:f.name,postgres:f.name,native:f.function==='json'}));
}
export function parsePgRows(json: string, fields: JsonField[] = []): ValueRow[] {
  const safe = json.replace(/"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, token => {
    if (token.startsWith('"')) return token;
    if(/^-?\d+$/.test(token))return Number.isSafeInteger(Number(token))?token:JSON.stringify({bigint:token});
    const number=Number(token);
    return Number.isFinite(number)&&compareRows([{n:token}],[{n:String(number)}],true)!=='different'?token:JSON.stringify({decimal:token});
  });
    const rows: ValueRow[] = JSON.parse(safe), ordinary = JSON.parse(json);
  const structured=fields.length||ordinary.some((row:Record<string,unknown>)=>Object.values(row).some(v=>v!==null&&typeof v==='object'));
  const exact=structured?parseJsonExact(json) as unknown[]:[];
  return rows.map((row,n)=>{
    const data=fields.length?(row as unknown as [ValueRow,Record<string,boolean>])[0]:row;
    const original=fields.length?ordinary[n][0]:ordinary[n];
    const nulls=fields.length?(row as unknown as [ValueRow,Record<string,boolean>])[1]:{};
    const exactRow=fields.length?(exact[n] as [Record<string,unknown>,unknown])[0]:exact[n] as Record<string,unknown>;
    return Object.fromEntries(Object.entries(data).map(([key,value])=>{
      const field=fields.find(f=>f.postgres===key);
      if(field)return [key,nulls[key]?null:{json:field.native?exactRow[key]:parseJsonExact(String(value))}];
      return [key,original[key]!==null&&typeof original[key]==='object'?{json:exactRow[key]}:value];
    }));
  });

}
export async function replayBatch(pg: PgInstance, queries: Array<{ sql: string; params: SqlValue[]; jsonFields?: JsonField[] }>) {
  let script="\\set VERBOSITY verbose\nset statement_timeout='10s';\n";
  for(const [id,q] of queries.entries()) {
    const jsonRow=q.jsonFields?.length?`json_build_array(row_to_json(t.*),json_build_object(${q.jsonFields.flatMap(f=>[pgLiteral(f.postgres),`t.${quoteName(f.postgres)} is null`]).join(',')}))`:'row_to_json(t.*)';
    script+=`\\echo OMEM_DIFF_BEGIN_${id}\n\\warn OMEM_DIFF_BEGIN_${id}\nPREPARE diff_${id} AS select coalesce(json_agg(${jsonRow}),'[]'::json) from (${q.sql}) t;\nEXECUTE diff_${id}${q.params.length ? '('+q.params.map(pgLiteral).join(',')+')' : ''};\nDEALLOCATE diff_${id};\n\\echo OMEM_DIFF_END_${id}\n\\warn OMEM_DIFF_END_${id}\n`;
  }
  const output=await pg.psql(script);
  return queries.map((_,id)=>{
    const block=output.stdout.split(`OMEM_DIFF_BEGIN_${id}\n`)[1]?.split(`OMEM_DIFF_END_${id}`)[0]?.trim();
    const errors=output.stderr.split(`OMEM_DIFF_BEGIN_${id}\n`)[1]?.split(`OMEM_DIFF_END_${id}`)[0]??"";
    const error=/ERROR:\s+([0-9A-Z]{5}): ([^\n]*)/.exec(errors);
    if(error)return {error:errorKind({code:error[1],message:error[2]}),detail:error[2]};
    if(!block || !block.startsWith("["))return { error:"PostgreSQL 输出缺失",detail:errors };
    try { return { rows: parsePgRows(block,queries[id].jsonFields) }; } catch { return { error:"PostgreSQL JSON 输出无效",detail:block }; }
  });
}
function parameterShape(value: SqlInvocation["params"][number]): string {
  if(value===null)return "null";
  if(typeof value!=="object")return typeof value==='string'&&/^\s*[\[{]/.test(value)?"JSON 文本":typeof value;
  if('named' in value)return "命名参数 {"+Object.entries(value.named).map(([key,v])=>key+":"+parameterShape(v)).join(',')+"}";
  if('blob' in value)return "二进制("+value.blob.length/2+"字节)";
  if('bigint' in value)return "bigint";
  return "JSON/实数";
}
export type DiffCategory="same"|"type-only"|"known-unneeded"|"different"|"pg-error"|"out-of-scope";
export interface DiffResult { sql: string; entry:string; method:string; location?:string; shape:string[]; category:DiffCategory; reason?:string; rules:string[]; warnings:string[]; sqlite?:ReturnType<typeof summarizeRows>; postgres?:ReturnType<typeof summarizeRows>; ordered?:boolean; valueDiagnostic?: "same"|"type-only"|"different"; changedColumns?:string[]; legacyOutOfScope?:boolean; }
export function differenceReason(sqlite: ValueRow[], pg: ValueRow[], sql: string, warnings: string[]): string {
  const left=Object.keys(sqlite[0]??{}),right=Object.keys(pg[0]??{});
  if(right.includes("rowid")&&!left.includes("rowid"))return "隐含 rowid 混进 SELECT *";
  if(left.length&&right.length&&JSON.stringify(left.sort())!==JSON.stringify(right.sort()) && JSON.stringify(left.map(k=>k.toLowerCase()).sort())===JSON.stringify(right.map(k=>k.toLowerCase()).sort()))return "输出别名大小写折叠";
  if(left.length&&right.length&&JSON.stringify(left.sort())!==JSON.stringify(right.sort()))return "默认表达式列名不同";
  if(sqlite.length!==pg.length)return warnings.includes("json-numeric") ? "JSON 数值文本条件" : "行数/筛选/分页差异";
  if(compareRows(sqlite,pg,false)!=="different")return "确定排序结果不同";
  if(warnings.some(w=>w.startsWith("json_group"))) {
    if(sqlite.some((row,n)=>Object.entries(row).some(([key,v])=>['[]','{}'].includes(String(v))&&pg[n]?.[key]===null)))return "JSON 空聚合";
    return "JSON 聚合标量类型/内部顺序";
  }
  if(warnings.includes("json_extract")||warnings.includes("json-arrow"))return "JSON 标量动态类型/条件";
  if(/order\s+by|limit/i.test(sql))return "排序/截断选择";
  return "普通列值差异";
}
export function diffDecision(result:DiffResult):{kind:string;cause:string;action:string} {
  if(result.category==='known-unneeded')return {kind:'已知且不影响',cause:result.reason??'契约允许的分配差异',action:'保留独立计数；实际消费的行号和序列下界仍严格验证'};
  if(result.category==='type-only')return {kind:'驱动边界',cause:'列形状相同，数值/布尔/JSON 标量的表示不同',action:'按 external-services.md 的返回值表及输出类型描述编码；普通 TEXT 不猜类型'};
  if(/sqlite_(?:master|schema)/i.test(result.sql))return {kind:'已知且不影响',cause:'SQLite 目录包含 FTS、影子表和内部表；PG 目录只列普通表',action:'清理/统计入口先筛选所需列；PG 用 current_schema 的信息目录，迁移后索引单独管理'};
  if(result.category==='pg-error')return {kind:'翻译或兼容缺陷',cause:result.reason==='约束类别不同'?(('postgresError' in result?String(result.postgresError):result.reason)??'PG 执行错误'):result.reason??'PG 执行错误',action:/25P02/.test(JSON.stringify(result))?'原失败语句抛错，tx 整体回滚；需要继续的路径显式保存点':'按该 SQL 的编译状态修复并复验，错误不计通过'};
  if(result.changedColumns?.length&&result.changedColumns.every(c=>['sync_key','sync_updated_at','attention_at'].includes(c)))return {kind:'待迁移的一致性',cause:'返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机',action:'按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列'};
  if(result.changedColumns?.includes('lastInsertRowid'))return {kind:'应用依赖或夹具语义',cause:'实际插入的行号因冲突消耗序列或 REPLACE 保留旧行而不同',action:'消费点保留失败；可选择保留 SQLite 分配或独立回放并映射生成 id，另核对 REPLACE 删除/级联'};
  if(result.changedColumns?.includes('rowid'))return {kind:'行号/REPLACE 语义',cause:'PG UPSERT 保留旧行，SQLite REPLACE 重插或普通序列分配不同',action:'依赖表保持失败；无行号消费的 REPLACE 表单列，并继续比较普通列与级联'};
  if(result.reason==='COMMIT 实际回滚')return {kind:'驱动边界',cause:'PG 前序错误使 COMMIT 返回 ROLLBACK',action:'正式驱动上报失败并回滚；不向调用方报告提交成功'};
  if(result.reason?.startsWith('前序范围外'))return {kind:'范围外',cause:result.reason,action:'只传播到该表、触发器派生表及外键级联闭包；其他表继续回放'};
  return {kind:'应用依赖待定',cause:result.reason??'返回内容不同',action:'保留失败及具体差异列，按调用方消费评估；不放宽数值、排序和普通列比较'};
}
/** Only audited SQL fingerprints get a relaxed semantic comparison. Raw result
 * digests/previews remain unchanged and the outcome has its own category. */
export function knownDifference(sql:string,expected:ValueRow[],actual:ValueRow[]):string|undefined {
  const hash=createHash('sha256').update(tokenize(sql).tokens.map(t=>t.kind==='space'?' ':t.text).join('').trim()).digest('hex');
  const known=knownCases.find(c=>c.hash===hash);
  if(!known)return;
  if(known.mode==='catalogue')return compareRows(expected.filter(r=>!known.excludedTables.includes(String(r.name))),actual,false)==='same'?known.why:undefined;
  const strip=(rows:ValueRow[])=>rows.map(row=>Object.fromEntries(Object.entries(row).filter(([k])=>!known.columns.includes(k))) as ValueRow);
  if(compareRows(strip(expected),strip(actual),false)==='different')return;
  if(known.mode==='unused-rowid')return known.why;
  const array=(v:SqlValue)=>{const value=typeof v==='string'?parseJsonExact(v):decodeValue(v);return value as unknown[];};
  for(const row of expected) {
    const match=actual.find(other=>compareRows(strip([row]),strip([other]),false)!=='different')!;
    for(const column of known.columns) {
      const left=array(row[column]).map(v=>JSON.stringify(v)).sort();
      const right=array(match[column]).map(v=>JSON.stringify(v)).sort();
      if(JSON.stringify(left)!==JSON.stringify(right))return;
    }
  }
  return known.why;
}
function valuesAfterShape(sqlite: ValueRow[], pg: ValueRow[], ordered: boolean, jsonColumns: string[]) {
  const keys=Object.keys(sqlite[0]??{});
  const adjusted=pg.map(row=>Object.fromEntries(Object.entries(row).flatMap(([key,value])=>{
    if(key==='rowid'&&!keys.includes(key))return [];
    const matches=keys.filter(k=>k.toLowerCase()===key.toLowerCase());
    return [[matches.length===1?matches[0]:key,value]];
  })) as ValueRow);
  return compareRows(sqlite,adjusted,ordered,jsonColumns);
}
function exampleRows(left: ReturnType<typeof summarizeRows>|undefined, right: ReturnType<typeof summarizeRows>|undefined) {
  const a=left?.preview??[],b=right?.preview??[];
  const keys=new Set([...a.flatMap(r=>Object.keys(r)),...b.flatMap(r=>Object.keys(r))]);
  const changed=[...keys].filter(key=>JSON.stringify(a.map(r=>r[key]))!==JSON.stringify(b.map(r=>r[key])));
  const compact=(rows:ValueRow[],count:number)=>({rowCount:count,rows:rows.map(row=>Object.fromEntries(changed.filter(k=>Object.hasOwn(row,k)).map(k=>[k,row[k]]))),missing:changed.filter(k=>!rows.some(r=>Object.hasOwn(r,k)))});
  return {sqlite:compact(a,left?.rows??0),postgres:compact(b,right?.rows??0)};
}
export function redactReportPaths(value: string): string {
  return value.replace(/(?<![A-Za-z0-9/])(?:[A-Za-z]:[\\/]|\/(?:tmp|home|Users|data\d+|private\/tmp|var\/tmp)\/)[^\s'"`<>|;:,)}\]]+/g,"<测试路径>")
    .replace(/(?<![A-Za-z0-9/])(?:\/[A-Za-z0-9_.-]+){3,}/g,"<测试路径>");
}
function reportReason(value: string): string {
  return redactReportPaths(value).replace(/\r\n|\r|\n/g,"<br>").replaceAll("|","\\|");
}
function reportPreview(value: unknown): string {
  return JSON.stringify(value,(_,v)=>typeof v==='string'?redactReportPaths(v).slice(0,250):v);
}
const DIFFERENCE_ACTIONS: Record<string,string> = {
  "隐含 rowid 混进 SELECT *": "按原 SQLite 列清单展开 * 与表别名.*，保留显式 rowid 投影；不能在结果里一律删 rowid。",
  "输出别名大小写折叠": "在翻译边界给输出别名加双引号，保留接口字段大小写，包括 CTE 与 RETURNING。",
  "默认表达式列名不同": "给未命名投影保留原 SQLite 的默认列名，或逐条补等价显式别名。",
  "JSON 数值文本条件": "本次由 JSON 数值文本触发：按字段契约收紧数据类型，混合类型比较需要单独兼容规则。",
  "JSON 空聚合": "空数组/对象聚合用 COALESCE 补 []/{}，保留有行但值为 NULL 的情形。",
  "JSON 聚合标量类型/内部顺序": "标量先保留 JSON 类型再聚合，空数组/对象聚合补默认值；内部顺序须有明确来源。",
  "type-only": "在驱动值编码边界明确数字文本、布尔与 0/1 的返回契约，继续单列直到调用方核对。",
  "SQLite 文件元数据": "保持 SQLite 文件检查专用入口，外部数据库不重放。",
};
export function renderDiffReport(results:DiffResult[], tests:string[], snapshots:number, duration:number, skipped: string[] = []) {
  const categories:DiffCategory[]=["same","type-only","known-unneeded","different","pg-error","out-of-scope"];
  const label={same:"结果一样","type-only":"只有类型表示不同","known-unneeded":"已知且不影响",different:"不一样","pg-error":"PostgreSQL 执行报错","out-of-scope":"范围外"};
  const applicationCalls=results.filter(r=>!("phase" in r)||r.phase==='call');
  const distinct=new Set(applicationCalls.filter(r=>r.category!=="out-of-scope").map(r=>r.sql)).size;
  const lines=["# PostgreSQL 分段写操作差分回归", "", `日期：${new Date().toISOString().slice(0,10)}（UTC）。测试：${tests.map(t=>'`'+t+'`').join('、')}。快照 ${snapshots} 份，用时 ${(duration/1000).toFixed(1)} 秒。范围内应用 SQL ${distinct} 条，应用调用 ${applicationCalls.length} 次，比较项（含表和序列）${results.length} 次，实际回放 ${results.filter(r=>r.category!=="out-of-scope").length} 次。`,"", "测试用例段前快照导入 PostgreSQL，SQLite 使用原快照副本。按调用顺序重放并比较影响行、RETURNING、INSERT 分配的 rowid 和约束类别；段后核对受影响普通表（含外键级联），再由两库实际分配下一自增值。UPDATE/DELETE 的 lastInsertRowid 是 SQLite 连接历史值，未纳入返回值比较。exec 脚本没有影响行数，比较约束与段后状态。", "", "| 类别 | 调用次数 | 不同 SQL |","| --- | ---: | ---: |"];
  for(const c of categories){const group=results.filter(r=>r.category===c);lines.push(`| ${label[c]} | ${group.length} | ${new Set(group.map(r=>r.sql)).size} |`);}
  const segmented=results.filter((r):r is SegmentResult=>"phase" in r);
  if(segmented.length){lines.push("", "| 比较阶段 | 项数 | 一致 | 类型表示 | 已知且不影响 | 不同 | PG 错误 | 范围外 |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");for(const phase of ["call","table","sequence"]){const g=segmented.filter(r=>r.phase===phase);lines.push(`| ${phase==='call'?'按序调用':phase==='table'?'段后普通表':'下一自增值'} | ${g.length} | ${g.filter(r=>r.category==='same').length} | ${g.filter(r=>r.category==='type-only').length} | ${g.filter(r=>r.category==='known-unneeded').length} | ${g.filter(r=>r.category==='different').length} | ${g.filter(r=>r.category==='pg-error').length} | ${g.filter(r=>r.category==='out-of-scope').length} |`);}const sync=[...new Set(segmented.flatMap(r=>r.warnings.filter(w=>w.startsWith('同步列默认值范围外')).map(w=>r.table+'：'+w)))];if(sync.length)lines.push("", "同步列比较边界：", "", ...sync.map(s=>'- '+s));}
  lines.push("", "同一条 SQL 在不同参数或快照下可落入不同类别，表中不同 SQL 列不能相加；调用次数互斥。", "", "## 比较规则", "", "行数、列名、NULL/空字符串严格比较。JSON 对象/数组文本解析后按值比较，时间文本逐字比较。数值 1/1.0 相同；整数文本与数字、布尔与 0/1 相同值归为类型表示差异，单列且不计通过。BLOB 按字节。无外层排序或排序键在结果中有并列时比较保留重复次数的多重集合；只有投影中可确认且唯一的外层排序键才逐行比较。未投影、复杂排序表达式保守按集合。", "", "## 语义提醒规则覆盖", "", "当前静态检查有 1,036 个语义待复核执行点；下面统计实际回放 SQL 和调用，不能与执行点直接相减。所有语义提醒规则都列出，0 表示未回放。规则可重叠，行数不相加。诊断列只校正新增 rowid 与别名大小写，主分类仍计失败；用于识别被列形状差异遮住的值差异。", "", "| 规则 | 不同 SQL | 调用 | 不一样 | 列形状校正后仍不同（诊断） | 类型表示 | PG 报错 |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  for(const rule of RULES.filter(r=>r.semantic).map(r=>r.name).sort()){const g=results.filter(r=>r.warnings.includes(rule)&&r.category!=="out-of-scope");lines.push(`| ${rule} | ${new Set(g.map(r=>r.sql)).size} | ${g.length} | ${g.filter(r=>r.category==='different').length} | ${g.filter(r=>r.valueDiagnostic==='different').length} | ${g.filter(r=>r.category==='type-only').length} | ${g.filter(r=>r.category==='pg-error').length} |`);}
  lines.push("", "## 差异与范围外的原因", "", "| 类别 / 原因 | 调用 | 处理建议 |", "| --- | ---: | --- |");
  for(const reason of [...new Set(results.filter(r=>r.category!=="same").map(r=>r.reason??r.category))].sort()){const g=results.filter(r=>(r.reason??r.category)===reason);lines.push(`| ${reportReason(reason)} | ${g.length} | ${DIFFERENCE_ACTIONS[reason]??'逐条 SQL 的根因与处理见下一张判定表'} |`);}
  lines.push('','## 逐条 SQL 判定','', '| 位置 / SQL | 现象 | 根因 | 归类 | 处理 |','| --- | --- | --- | --- | --- |');
  for(const sql of [...new Set(results.filter(r=>['different','pg-error','known-unneeded'].includes(r.category)).map(r=>r.sql))]) {
    const g=results.filter(r=>r.sql===sql&&r.category!=='same'),r=g.find(r=>r.category==='different'||r.category==='pg-error')??g[0],d=diffDecision(r);
    lines.push(`| ${reportReason(r.location??'段后/夹具')} · \`${reportReason(sql.replace(/\s+/g,' ').slice(0,200))}\` | ${g.length} 次；${reportReason(r.reason??r.category)}；列 ${r.changedColumns?.join(',')??''} | ${reportReason(d.cause)} | ${d.kind} | ${reportReason(d.action)} |`);
  }
  for(const category of ["different","type-only","pg-error"]){if(!results.some(r=>r.category===category))continue;lines.push("",`## ${label[category as DiffCategory]}例子`,"");for(const r of [...new Set(results.filter(r=>r.category===category).map(r=>r.reason??r.category))].flatMap(reason=>[...new Map(results.filter(r=>r.category===category&&(r.reason??r.category)===reason).map(r=>[r.sql,r])).values()].slice(0,2))){lines.push(`- **规则**：${r.rules.join(', ')}；位置 ${r.location?"omem · "+r.location:"测试夹具"}；入口 ${r.entry}/${r.method}；参数形状 ${r.shape.join(', ')}。`,"", "```sql",r.sql,"```", "", `原因：${reportReason(r.reason??r.category)}。SQLite：${reportPreview(r.sqlite?exampleRows(r.sqlite,r.postgres).sqlite:"sqliteError" in r?r.sqliteError??"成功":r.reason)}；PostgreSQL：${reportPreview(r.postgres?exampleRows(r.sqlite,r.postgres).postgres:"postgresError" in r?r.postgresError??"成功":r.reason)}。`,"");}}
  lines.push("## 覆盖范围", "", "| 来源模块 | 不同 SQL | 范围内调用 | 范围外调用 |", "| --- | ---: | ---: | ---: |");
  const moduleOf=(r:DiffResult)=>("phase" in r&&r.phase!=='call')?'段后表与序列':r.location?.split('/').slice(0,2).join('/')??"测试夹具";
  for(const module of [...new Set(results.map(moduleOf))].sort()){
    const g=results.filter(r=>moduleOf(r)===module);lines.push(`| ${module} | ${new Set(g.map(r=>r.sql)).size} | ${g.filter(r=>r.category!=="out-of-scope").length} | ${g.filter(r=>r.category==="out-of-scope").length} |`);
  }
  if(skipped.length)lines.push("", "导入跳过的 FTS/派生表及相关视图："+skipped.sort().map(n=>'`'+n+'`').join('、')+"。", "");
  lines.push("## 范围与后续", "", "普通表导入跳过 FTS 与跨表触发器派生表，关联查询列范围外。URL 应用函数、当前时间/随机函数和 SQLite 元数据另列。结构/文件管理写脚本和非基线表写入列范围外。导入失败按段单列；错误使用约束类别与 SQLSTATE，参数只展示类型，文本预览脱敏。", "", "FTS、跨表触发器派生表待共用能力后纳入。主表保留 SQLite 原触发器；段后仅剔除默认值或同表触发器赋值使用随机/当前时间的列，逐项列出列名。同步列的默认值、维护行为和显式返回仍是后续一致性边界。无法重放的写调用只把触及表、触发器目标和外键级联闭包标成范围外；其余调用继续比较，下一段重新恢复。事务失败后各库实际执行状态保留，回滚后继续比较。", "");return lines.join("\n");
}
export interface SegmentResult extends DiffResult { phase: 'call'|'table'|'sequence'; segment: number; test: string; table?: string; sqliteError?: string; postgresError?: string }
type Outcome={rows?:ValueRow[];changes?:SqlValue;lastInsertRowid?:SqlValue;error?:string};
const pgConstraint=(code:string,message:string)=>({23505:'unique',23503:'foreign-key',23514:'check',23502:'not-null',22000:'type'} as Record<string,string>)[code]??errorKind({code,message});
const valueRows=(rows:Record<string,unknown>[]):ValueRow[]=>rows.map(r=>Object.fromEntries(Object.entries(r).map(([k,v])=>[k,encodeValue(v)])) as ValueRow);
const decodeParams=(params:SqlInvocation['params']):SqlParams=>params.map(p=>p!==null&&typeof p==='object'&&'named' in p?Object.fromEntries(Object.entries(p.named).map(([k,v])=>[k,decodeValue(v)])):decodeValue(p as SqlValue)) as SqlParams;
function mainTable(sql:string,schema:CheckSchema):{table:CheckTable|undefined;operation:'insert'|'update'|'delete'}|undefined {
  const ts=tokenize(sql).tokens.filter(isCode);let depth=0;
  for(let n=0;n<ts.length;n++) {
    if(ts[n].text==='(')depth++;else if(ts[n].text===')')depth--;
    else if(!depth&&['insert','update','delete'].includes(word(ts[n]))) {
      const operation=word(ts[n]) as 'insert'|'update'|'delete';
      let at=n+1;if(word(ts[at])==='or')at+=2;if(['into','from'].includes(word(ts[at])))at++;
      return {table:schema.tables.find(t=>t.name===identifier(ts[at])),operation};
    }
  }
}
/** Compare main-table data; report each volatile default/trigger column as an explicit boundary. */
export function syncDefaultColumns(schema:CheckSchema,table:string):Set<string> {
  const volatile=(sql:string)=>/randomblob|random\s*\(|current_timestamp|\bnow\b/i.test(sql);
  const columns=new Set(schema.tables.find(t=>t.name===table)?.columnInfo.filter(c=>c.dflt_value&&volatile(c.dflt_value)).map(c=>c.name));
  for(const trigger of schema.deferred.filter(t=>t.table===table)) {
    const ts=tokenize(trigger.sql).tokens.filter(isCode);
    for(let n=0;n<ts.length;n++)if(word(ts[n])==='update'&&identifier(ts[n+1])===table&&word(ts[n+2])==='set') {
      let start=n+3,depth=0;
      for(let end=start;end<ts.length;end++) {
        const token=ts[end];if(token.text==='(')depth++;else if(token.text===')')depth--;
        if(!depth&&(token.text===','||token.text===';'||word(token)==='where')) {
          if(ts[start+1]?.text==='='&&volatile(trigger.sql.slice(ts[start+2].start,token.start)))columns.add(identifier(ts[start]));
          start=end+1;if(token.text!==',')break;
        }
      }
    }
  }
  return columns;
}
/** Ask SQLite to allocate using the real rowid contract and AUTOINCREMENT high-water mark. */
export async function nextSqliteRowid(db:Db,table:CheckTable):Promise<SqlValue> {
  await exec(db,'savepoint diff_sequence_probe');
  try {
    const auto=/\bautoincrement\b/i.test(table.sqliteSql);
    await exec(db,`create temp table diff_sequence_probe(id integer primary key${auto?' autoincrement':''})`);
    await exec(db,`insert into diff_sequence_probe(id) select ${quoteName(table.rowid!)} from ${quoteName(table.name)}`);
    if(auto) {
      const seq=(await one<{seq:number|bigint}>(db,'select seq from main.sqlite_sequence where name=?',table.name))?.seq;
      if(seq!==undefined) {
        await run(db,"delete from temp.sqlite_sequence where name='diff_sequence_probe'");
        await run(db,"insert into temp.sqlite_sequence(name,seq) values('diff_sequence_probe',?)",seq);
      }
    }
    return encodeValue((await one<{id:number|bigint}>(db,'insert into diff_sequence_probe default values returning id'))!.id);
  }finally{await exec(db,'rollback to diff_sequence_probe;release diff_sequence_probe');}
}
/** A single psql session preserves transactions, savepoints and failed-transaction state. */
export async function diffWriteSegments(pg:PgInstance,schema:CheckSchema,manifests:SqlSegment[],directory:string):Promise<SegmentResult[]> {
  const results:SegmentResult[]=[],skipped=excludedTables(schema), audit=installedTriggers(schema);
  for(const [segment,manifest] of manifests.entries()) {
    const window={start:Date.now()-5,end:0}, keyPairs=new Map<string,string>();
    const dir=join(directory,`write-${segment}`);mkdirSync(dir,{mode:0o700});
    const path=join(dir,'replay.sqlite');copyFileSync(manifest.snapshot,path);const db=openSqliteFile(path);
    registerBrowserUrlFunctions(db);sqliteFunction(db,'miss_knowledge_query',{deterministic:true},v=>knowledgeQuery(String(v))?1:0);
    const pending:Array<{result:SegmentResult;expected:Outcome;fields:JsonField[];blobs:Set<string>;insert:boolean}>=[];
    let script="\\set VERBOSITY verbose\nset statement_timeout='10s';\n",invalid:string|undefined,legacyInvalid=false;
    const dirty = new Set<string>();
    const touched = new Set<string>();
    const base=(sql:string,phase:SegmentResult['phase']):SegmentResult=>({sql,phase,segment,test:manifest.test,entry:'segment',method:phase,shape:[],rules:[],warnings:[],category:'out-of-scope'});
    const enqueue=(result:SegmentResult,expected:Outcome,body:string,fields:JsonField[]=[],blobs=new Set<string>(),insert=false)=>{
      const id=pending.length;pending.push({result,expected,fields,blobs,insert});
      script+=`\\echo OMEM_WRITE_BEGIN_${id}\n\\warn OMEM_WRITE_BEGIN_${id}\n${audit ? `select set_config('omem_compat.diff_call','${id}',false);\n` : ''}${body}\n${audit && result.phase==='call' ? `select 'OMEM_TRIGGER_TRACE:'||coalesce(json_agg(json_build_object('name',name,'target',target)),'[]'::json)::text from omem_compat.trigger_audit where call_id=${id};\n` : ''}\\echo OMEM_WRITE_END_${id}\n\\warn OMEM_WRITE_END_${id}\n`;
    };
    try {
      try{await importSnapshot(pg,db,schema,dir,skipped);}catch(e){invalid='段前快照导入失败：'+String(e);}
      if(audit)script+='truncate omem_compat.trigger_audit;\n';
      if(!invalid)for(const table of schema.tables.filter(t=>t.columns.includes('sync_key')))for(const row of await all<{sync_key:string}>(db,`select sync_key from ${quoteName(table.name)}`))keyPairs.set(row.sync_key,row.sync_key);
      if(manifest.lastInsertRowid!==undefined) {
        await exec(db,'create temp table diff_connection_state(id integer primary key)');
        await run(db,'insert into diff_connection_state(id) values(?)',...[decodeValue(manifest.lastInsertRowid)] as SqlParams);
        await exec(db,'drop table diff_connection_state');
      }
      await exec(db,`pragma foreign_keys=${manifest.foreignKeys?1:0}`);
      if(manifest.transaction){await exec(db,'begin');script+='begin;\n';}
      for(const call of manifest.calls) {
        const r:SegmentResult={...base(call.sql,'call'),entry:call.entry,method:call.method,location:call.frames[0]?`${call.frames[0].file}:${call.frames[0].line}`:undefined,shape:call.params.map(p=>p===null?'null':typeof p)};results.push(r);
        const read=readQuery(call.sql),write=mainTable(call.sql,schema),table=write?.table,transaction=/^\s*(?:begin(?:\s+(?:immediate|deferred|exclusive))?|commit|end|rollback(?:\s+to\s+\w+)?|savepoint\s+\w+|release\s+\w+)\s*;?\s*$/i.test(call.sql);
        const t=translate(call.sql.replace(/;\s*$/,''),'postgres',{tables:schema.tables});r.rules=t.rules;r.warnings=t.warnings.map(w=>w.rule);
        if (table) {
          touched.add(table.name); r.table=table.name;
          const triggers=schema.deferred.filter(o=>o.table===table.name&&!schema.tables.some(t=>t.virtual&&t.name===o.name));
          if(triggers.length)r.warnings.push('触发器主表：'+triggers.map(o=>o.name).join(','));
        }
        const scope=(read&&call.method==='run'?'run 读取返回 SQLite 历史变化数':undefined)??queryScope(call.sql,schema,skipped)??(t.unsupported.length?t.unsupported.map(u=>u.code).join(','):undefined)??(!read&&!table&&!transaction?'结构/文件管理脚本或非基线表写入':undefined);
        const dependencies=referencedTables(call.sql,schema);
        r.legacyOutOfScope=legacyInvalid;
        r.reason=invalid??scope??(dependencies.some(t=>dirty.has(t))?'前序范围外写入影响表：'+dependencies.filter(t=>dirty.has(t)).join(','):undefined);
        const expected:Outcome={};
        try {
          const params=decodeParams(call.params);
          if(call.method==='exec'){await exec(db,call.sql);expected.rows=[];}
          else if(call.method==='run'){const v=await run(db,call.sql,...params);expected.changes=encodeValue(v.changes);expected.lastInsertRowid=encodeValue(v.lastInsertRowid);}
          else {
            const rows=call.method==='iterate'?[...iterate<Record<string,unknown>>(db,call.sql,...params)]:await all<Record<string,unknown>>(db,call.sql,...params);
            expected.rows=valueRows(call.method==='get'?rows.slice(0,1):rows);
            if(call.method==='iterate'&&'rows' in call.result)expected.rows=expected.rows.slice(0,call.result.rows);
          }
        }catch(e){expected.error=sqliteErrorKind(e);}
        if(call.error!==expected.error && !scope){r.reason='SQLite 原副本重放约束与录制不同';if(!read)affectedTables(schema,dependencies).forEach(t=>dirty.add(t));continue;}
        if(r.reason){
          if(!read&&!transaction) { legacyInvalid=true;affectedTables(schema,table?[table.name]:dependencies).forEach(t=>dirty.add(t)); }
          continue;
        }
        try {
          if(transaction){enqueue(r,expected,`\\set QUIET off\n${t.sql};\n\\set QUIET on\nselect '[]'::json;`);continue;}
          const bindings=bindParameters(t,call.params);bindings.forEach(pgLiteral);
          if(splitStatements(t.sql).length!==1)throw new Error('多语句写脚本');
          const fields=jsonFields(call.sql),returning=tokenize(call.sql).tokens.filter(isCode).some(v=>word(v)==='returning');
          let sql=t.sql;
          const insert=write?.operation==='insert';
          if(!read&&!returning)sql+=insert&&table?.rowid?` returning ${quoteName(table.rowid)} as "diff_rowid"`:' returning 1 as "diff_changed"';
          else if(returning&&insert&&table?.rowid)sql+=`, ${quoteName(table.rowid)} as "diff_rowid"`;
          if(insert&&table?.rowid)sql+=`, (xmax=0) as "diff_inserted"`;
          const id=pending.length,row=fields.length?`json_build_array(row_to_json(t.*),json_build_object(${fields.flatMap(f=>[pgLiteral(f.postgres),`t.${quoteName(f.postgres)} is null`]).join(',')}))`:'row_to_json(t.*)';
          const query=read?`select coalesce(json_agg(${row}),'[]'::json) from (${sql}) t`:`with t as (${sql}) select coalesce(json_agg(${row}),'[]'::json) from t`;
          const advance=insert&&table?.rowid?`\nselect setval(pg_get_serial_sequence(${pgLiteral(quoteName(table.name))},${pgLiteral(table.rowid)}),greatest(coalesce(max(${quoteName(table.rowid)}),0),coalesce((select last_value from pg_sequences where schemaname=current_schema() and quote_ident(schemaname)||'.'||quote_ident(sequencename)=pg_get_serial_sequence(${pgLiteral(quoteName(table.name))},${pgLiteral(table.rowid)})),0),1),true) from ${quoteName(table.name)};`:'';
          const body=`PREPARE write_${id} AS ${query};\nEXECUTE write_${id}${bindings.length?'('+bindings.map(pgLiteral).join(',')+')':''};\nDEALLOCATE write_${id};${advance}`;
          enqueue(r,expected,body,fields,new Set(expected.rows?.flatMap(row=>Object.entries(row).filter(([,v])=>v!==null&&typeof v==='object'&&'blob' in v).map(([k])=>k))),write?.operation==='insert');
        }catch(e){r.reason='写调用参数/脚本无法重放：'+String(e);if(!read){legacyInvalid=true;affectedTables(schema,dependencies).forEach(t=>dirty.add(t));}}
      }
      // Cascading foreign keys can affect ordinary child tables without an
      // explicit recorded write; include their closure in the state comparison.
      affectedTables(schema,touched).forEach(name=>touched.add(name));
      const ordinary=schema.tables.filter(t=>touched.has(t.name)&&!t.virtual&&!skipped.has(t.name));
      for(const table of ordinary) {
        const columns=table.rowid==='rowid'&&!table.columns.includes('rowid')?['rowid',...table.columns]:table.columns;
        const cols=columns;
        const sql=`select ${cols.map(quoteName).join(',')} from ${quoteName(table.name)}`,r={...base(sql,'table'),table:table.name};results.push(r);
        if(invalid||dirty.has(table.name)){r.reason=invalid??'前序范围外写入影响表：'+table.name;continue;}
        enqueue(r,{rows:valueRows(await all(db,sql))},`select coalesce(json_agg(row_to_json(t.*)),'[]'::json) from (${sql}) t;`,[],new Set(table.columnInfo.filter(c=>/blob/i.test(c.type)).map(c=>c.name)));
        const volatile=syncDefaultColumns(schema,table.name);
        if(table.name==='change_log')volatile.add('at');
        if(volatile.size)r.warnings.push('生成列契约：'+[...volatile].join(','));
      }
      for(const table of ordinary.filter(t=>t.rowid)) {
        const r={...base(`下一自增值 ${table.name}.${table.rowid}`,'sequence'),table:table.name};results.push(r);
        if(invalid||dirty.has(table.name)){r.reason=invalid??'前序范围外写入影响表：'+table.name;continue;}
        const sequence=`pg_get_serial_sequence(${pgLiteral(quoteName(table.name))},${pgLiteral(table.rowid!)})`;
        enqueue(r,{rows:[{next:await nextSqliteRowid(db,table)}]},`with first as materialized (select nextval(${sequence}) n) select json_build_array(json_build_object('next',n,'diff_lower',coalesce((select max(${quoteName(table.rowid!)}) from ${quoteName(table.name)}),0)+1,'diff_second',nextval(${sequence}))) from first;`);
      }
      script+='rollback;\n';const output=await pg.psql(script);window.end=Date.now()+5;
      let history:SqlValue=manifest.lastInsertRowid??0;
      for(const [id,p] of pending.entries()) {
        const r=p.result,stdout=output.stdout.split(`OMEM_WRITE_BEGIN_${id}\n`)[1]?.split(`OMEM_WRITE_END_${id}`)[0]?.trim();
        const stderr=output.stderr.split(`OMEM_WRITE_BEGIN_${id}\n`)[1]?.split(`OMEM_WRITE_END_${id}`)[0]??'';
        const trace=stdout?.split('\n').find(line=>line.startsWith('OMEM_TRIGGER_TRACE:'));
        if(trace)for(const entry of JSON.parse(trace.slice('OMEM_TRIGGER_TRACE:'.length)))r.warnings.push(`触发器执行：${entry.name} → ${entry.target}`);
        const error=/ERROR:\s+([0-9A-Z]{5}): ([^\n]*)/.exec(stderr),pgError=error?pgConstraint(error[1],error[2]):undefined;
        r.sqliteError=p.expected.error;r.postgresError=pgError;
        if(p.expected.error||pgError){r.category=p.expected.error===pgError?'same':pgError?'pg-error':'different';r.reason=r.category==='same'?undefined:'约束类别不同';continue;}
        const command=/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)$/m.exec(stdout??'')?.[1];
        if(command) {
          const expected=/^\s*(commit|end)\b/i.test(r.sql)?'COMMIT':/^\s*begin/i.test(r.sql)?'BEGIN':/^\s*rollback/i.test(r.sql)?'ROLLBACK':/^\s*savepoint/i.test(r.sql)?'SAVEPOINT':'RELEASE';
          r.sqlite=summarizeRows([{command:expected}]);r.postgres=summarizeRows([{command}]);
          r.category=command===expected?'same':'different';r.reason=r.category==='different'?'COMMIT 实际回滚':undefined;continue;
        }
        const json=stdout?.split('\n').find(line=>line.startsWith('['));
        if(!json){r.category='pg-error';r.reason='PostgreSQL 输出缺失';continue;}
        let rows=parsePgRows(json,p.fields).map(row=>Object.fromEntries(Object.entries(row).map(([key,v])=>[key,p.blobs.has(key)&&typeof v==='string'&&v.startsWith('\\x')?{blob:v.slice(2)}:v])) as ValueRow);
        let validSequence=true;
        if(r.phase==='sequence') {
          const next=BigInt(String(decodeValue(rows[0].next))),lower=BigInt(String(decodeValue(rows[0].diff_lower))),second=BigInt(String(decodeValue(rows[0].diff_second)));
          validSequence=next>=lower&&second>next;
          r.warnings.push(`自增验证：下界 ${lower}，连续分配 ${next},${second}`);
          rows=rows.map(({next})=>({next}));
        }
        const records=rows;
        for(const row of records) if(row.diff_rowid!==undefined&&row.diff_inserted===true)history=row.diff_rowid;
        if('changes' in p.expected) {
          const actual:ValueRow={changes:rows.length},expected:ValueRow={changes:p.expected.changes!};
          if(p.insert){actual.lastInsertRowid=history;expected.lastInsertRowid=p.expected.lastInsertRowid!;}
          rows=[actual];p.expected.rows=[expected];
        }else if(r.phase==='call') {
          rows=rows.map(row=>Object.fromEntries(Object.entries(row).filter(([k])=>!['diff_rowid','diff_inserted'].includes(k))) as ValueRow);
          if(r.method==='exec'||!readQuery(r.sql)&&!tokenize(r.sql).tokens.filter(isCode).some(v=>word(v)==='returning'))rows=[];
          if(r.method==='get')rows=rows.slice(0,1);
          if(r.method==='iterate'&&p.expected.rows)rows=rows.slice(0,p.expected.rows.length);
        }
        const expected=p.expected.rows??[];r.ordered=r.phase==='sequence'||deterministicOrder(r.sql,expected);
        r.category=compareRows(expected,rows,r.ordered,p.fields.map(f=>f.sqlite));
        r.changedColumns=[...new Set([...expected.flatMap(Object.keys),...rows.flatMap(Object.keys)])].filter(k=>compareRows(expected.map(v=>({[k]:v[k]??null})),rows.map(v=>({[k]:v[k]??null})),r.ordered??false,p.fields.map(f=>f.sqlite))!=='same');
        r.sqlite=summarizeRows(expected,p.fields.map(f=>f.sqlite));r.postgres=summarizeRows(rows,p.fields.map(f=>f.postgres));
        const volatile=new Set(r.table?syncDefaultColumns(schema,r.table):[]);
        if(r.table==='change_log')volatile.add('at');
        if(r.phase==='call')for(const name of referencedTables(r.sql,schema)) {
          syncDefaultColumns(schema,name).forEach(c=>volatile.add(c));
          if(name==='change_log')volatile.add('at');
        }
        if(r.category==='different'&&volatile.size) {
          const primaryKey=r.table?schema.tables.find(t=>t.name===r.table)!.primaryKey:[];
          const compared=triggerValueComparison(expected,rows,volatile,window,r.ordered??false,keyPairs,primaryKey);
          if(compared.category!=='different'){r.category='known-unneeded';r.reason='生成列契约通过：格式、唯一性、对应关系和回放时间窗';}
          else if(compared.errors.length)r.warnings.push(...compared.errors);
        }
        if(r.phase==='table'&&r.category==='different'&&r.table&&triggerIdentityKeys[r.table]) {
          const table=schema.tables.find(t=>t.name===r.table)!;
          const a=derivedIdentityRows(expected,table.rowid!,triggerIdentityKeys[r.table]),b=derivedIdentityRows(rows,table.rowid!,triggerIdentityKeys[r.table]);
          const compared=triggerValueComparison(a.rows,b.rows,volatile,window,r.ordered??false,keyPairs);
          if(a.valid&&b.valid&&compared.category!=='different'){r.category='known-unneeded';r.reason='派生行 identity 对应通过；主表关系、事件次序与普通列相同';}
        }
        const known=r.category==='different'?knownDifference(r.sql,expected,rows):undefined;
        if(known){r.category='known-unneeded';r.reason=known;}
        if(r.category==='different')r.reason=r.phase==='sequence'?'下一自增值不同':r.phase==='table'?'段后普通表不同':differenceReason(expected,rows,r.sql,r.warnings);
        if(r.category==='different'&&r.phase==='call'&&r.changedColumns?.length===1&&r.changedColumns[0]==='lastInsertRowid'&&r.location&&!usedRowid().has(r.location)) {r.category='known-unneeded';r.reason='应用不读该次 run 的插入行号';}
        if(r.phase==='sequence'&&r.category==='different') {
          const left=BigInt(String(decodeValue(expected[0].next))),right=BigInt(String(decodeValue(rows[0].next)));
          if(right>=left&&validSequence){r.category='known-unneeded';r.reason='序列跳号在契约内：不低于两库下界，连续实际分配单调';}
        }
        if(r.phase==='sequence'&&!validSequence){r.category='different';r.reason='序列低于已有行号或连续分配不单调';}
      }
    }finally{db.close();rmSync(dir,{recursive:true,force:true});}
  }
  return results;
}

export function redactDiffResults<T extends DiffResult>(results:T[]):T[] {
  const preview=(summary:ReturnType<typeof summarizeRows>|undefined)=>summary?{...summary,preview:summary.preview.map(row=>Object.fromEntries(Object.entries(row).map(([key,v])=>[key,typeof v==='string'?'<文本>':v!==null&&typeof v==='object'&&'blob' in v?{blob:'<二进制>'}:v!==null&&typeof v==='object'&&'json' in v?{json:'<JSON>'}:v])) as ValueRow)}:undefined;
  return JSON.parse(JSON.stringify(results.map(r=>({...r,sqlite:preview(r.sqlite),postgres:preview(r.postgres)})),(_key,value)=>{
    if(value!==null&&typeof value==='object'&&!Array.isArray(value))return Object.fromEntries(Object.entries(value).map(([k,v])=>[redactReportPaths(k),v]));
    return typeof value==='string'?redactReportPaths(value):value;
  }));
}
const DEFAULT_TESTS=["test/context/wiki/miss-scout.test.ts","test/context/items/pending.test.ts","test/loops/rules/rules.test.ts","test/kernel/db/postgres/sql-pg-diff-cases.test.ts"];
async function runTests(root:string, directory:string, tests:string[]) {
  const config=join(directory,"vitest.config.mts"),testTmp=join(directory,"test-tmp");mkdirSync(testTmp,{mode:0o700});
  const url=(p:string)=>pathToFileURL(join(root,p)).href;
  writeFileSync(config,`import base from '${url('vitest.config.ts')}';export default {...base,root:${JSON.stringify(root)},test:{...base.test,setupFiles:[${JSON.stringify(join(root,'test/setup.ts'))},${JSON.stringify(join(root,'scripts/sql-pg-diff-capture.ts'))}]}};`);
  const child=spawn(process.execPath,[join(root,"node_modules/vitest/vitest.mjs"),"run",...tests,"--config",config,"--maxWorkers=2"],{cwd:root,env:{...process.env,TMPDIR:testTmp,TMP:testTmp,TEMP:testTmp,OMEM_SQL_RECORD:join(directory,"sql.jsonl"),OMEM_SQL_RECORD_RESULTS:join(directory,"results.jsonl"),OMEM_SQL_DIFF_SNAPSHOTS:join(directory,"snapshots")},stdio:["ignore","pipe","pipe"]});
  child.stdout.on("data",data=>process.stdout.write(redactReportPaths(String(data))));
  child.stderr.on("data",data=>process.stderr.write(redactReportPaths(String(data))));
  const signals=['SIGINT','SIGTERM','SIGHUP'] as const;
  let interrupted=false;
  const stop=()=>{interrupted=true;child.kill('SIGTERM');};
  signals.forEach(signal=>process.on(signal,stop));
  try {
    await new Promise<void>((resolveDone,reject)=>{child.on("error",reject);child.on("close",code=>code||interrupted ? reject(new Error(interrupted?'录制测试被中断':`录制测试退出 ${code}`)) : resolveDone());});
  }finally{signals.forEach(signal=>process.off(signal,stop));}
}
export async function diffSnapshots(pg:PgInstance, schema:CheckSchema, manifests:Array<{snapshot:string;calls:SqlInvocation[]}>, directory:string):Promise<DiffResult[]> {
  const results:DiffResult[]=[];const skipped=excludedTables(schema);
  await pg.psql(readFileSync(resolve("schema/postgres/compat.sql"),"utf8"),true);
  await pg.psql(readFileSync(resolve("schema/postgres/baseline.sql"),"utf8"),true);
  if(installedTriggers(schema))await pg.psql(instrumentTriggerSql(readFileSync(resolve('schema/postgres/triggers.sql'),'utf8')),true);
  for(const [index,manifest] of manifests.entries()) {
    const calls=manifest.calls.filter(c=>["all","get","iterate"].includes(c.method)&&readQuery(c.sql));if(!calls.length)continue;
    const db=openSqliteFile(manifest.snapshot,{readOnly:true});registerBrowserUrlFunctions(db);sqliteFunction(db,"miss_knowledge_query",{deterministic:true},v=>knowledgeQuery(String(v))?1:0);
    const batch:Array<{sql:string;params:SqlValue[];jsonFields?:JsonField[]}>=[], expected:ValueRow[][]=[], pending:DiffResult[]=[];
    try {
      let importError:string|undefined;
      const dir=join(directory,`import-${index}`);mkdirSync(dir,{mode:0o700});
      try {await importSnapshot(pg,db,schema,dir,skipped);}catch(e){importError=String(e);}
      for(const call of calls){
        const translation=translate(call.sql.replace(/;\s*$/,""),"postgres",{tables:schema.tables});
        const result:DiffResult={sql:call.sql,entry:call.entry,method:call.method,location:call.frames?.[0]?`${call.frames[0].file}:${call.frames[0].line}`:undefined,shape:call.params.map(parameterShape),category:"out-of-scope",rules:translation.rules,warnings:translation.warnings.map(w=>w.rule)};
        results.push(result);
        result.reason=queryScope(call.sql,schema,skipped) ?? (tokenize(translation.sql,"postgres").tokens.some(t=>word(t)==="current_timestamp") ? "数据库当前时间/随机值" : undefined) ?? (importError ? "快照导入失败："+importError : translation.unsupported.length ? translation.unsupported.map(u=>u.code).join(',') : undefined);
        if(result.reason)continue;
        try {
          const params=call.params.map(p=>p!==null&&typeof p==='object'&&'named' in p?Object.fromEntries(Object.entries(p.named).map(([k,v])=>[k,decodeValue(v)])):decodeValue(p as SqlValue)) as SqlParams;
          let rows=(await all<Record<string,unknown>>(db,call.sql,...params)).map(row=>Object.fromEntries(Object.entries(row).map(([k,v])=>[k,encodeValue(v)])) as ValueRow);
          if(call.method==='get')rows=rows.slice(0,1);
          const bindings=bindParameters(translation,call.params);
          bindings.forEach(pgLiteral);
          expected.push(rows);pending.push(result);batch.push({sql:translation.sql,params:bindings,jsonFields:jsonFields(call.sql)});
        }catch(e){result.reason="SQLite 回读/参数编码失败："+String(e).split('\n')[0];}
      }
      const replay=await replayBatch(pg,batch);
      for(const [n,actual] of replay.entries()){
        const result=pending[n];
        if(actual.error){result.category=actual.error==="missing-table"?"out-of-scope":"pg-error";result.reason=actual.error+": "+actual.detail;continue;}
        let rows=actual.rows!;if(result.method==='get')rows=rows.slice(0,1);
        const binaryColumns=new Set(expected[n].flatMap(row=>Object.entries(row).filter(([,v])=>v!==null&&typeof v==='object'&&'blob' in v).map(([key])=>key)));
        rows=rows.map(row=>Object.fromEntries(Object.entries(row).map(([key,value])=>[key,binaryColumns.has(key)&&typeof value==='string'&&value.startsWith('\\x')?{blob:value.slice(2)}:value])) as ValueRow);
        const ordered=deterministicOrder(result.sql,expected[n]);
        result.valueDiagnostic=valuesAfterShape(expected[n],rows,ordered,jsonFields(result.sql).map(f=>f.sqlite));result.ordered=ordered;result.sqlite=summarizeRows(expected[n],jsonFields(result.sql).map(f=>f.sqlite));result.postgres=summarizeRows(rows,jsonFields(result.sql).map(f=>f.postgres));result.category=compareRows(expected[n],rows,ordered,jsonFields(result.sql).map(f=>f.sqlite));
        result.changedColumns=[...new Set([...expected[n].flatMap(Object.keys),...rows.flatMap(Object.keys)])].filter(k=>compareRows(expected[n].map(v=>({[k]:v[k]??null})),rows.map(v=>({[k]:v[k]??null})),ordered,jsonFields(result.sql).map(f=>f.sqlite))!=='same');
        const known=result.category==='different'?knownDifference(result.sql,expected[n],rows):undefined;
        if(known){result.category='known-unneeded';result.reason=known;}
        if(result.category==='different')result.reason=differenceReason(expected[n],rows,result.sql,result.warnings);
      }
    }finally{db.close();}
  }return results;
}
async function main(args:string[]) {
  const tools=findPostgres();if(!tools){console.error("没找到 PostgreSQL；跳过");process.exitCode=PG_NOT_FOUND;return;}
  const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");const dir=mkdtempSync(join(tmpdir(),"omem-sql-diff-")),start=performance.now();
  const tests=args.filter(a=>a.endsWith('.test.ts'));if(!tests.length)tests.push(...DEFAULT_TESTS);
  try {
    await runTests(root,dir,tests);
    const manifests=readFileSync(join(dir,"snapshots/snapshots.jsonl"),"utf8").trim().split('\n').map(line=>JSON.parse(line));
    const fresh=openDb(join(dir,"schema.sqlite"));let schema:CheckSchema;try{schema=await inspectSchema(fresh);}finally{fresh.close();}
    const replayed=await withPostgres(tools,async pg=>{
      const reads=await diffSnapshots(pg,schema,manifests.map(m=>({snapshot:m.endSnapshot??m.snapshot,calls:m.calls})),dir);
      return {reads,writes:await diffWriteSegments(pg,schema,manifests,dir)};
    });
    const results=redactDiffResults(replayed.writes),reads=redactDiffResults(replayed.reads);
    const jsonAt=args.indexOf("--json");
    if(jsonAt>=0){if(!args[jsonAt+1])throw new Error("--json 需要临时输出路径");writeFileSync(args[jsonAt+1],JSON.stringify({results,reads,tests,snapshots:manifests.length,durationMs:performance.now()-start,skipped:[...excludedTables(schema)]}),{mode:0o600});}
    const reportAt=args.indexOf("--report");
    if(reportAt>=0&&!args[reportAt+1])throw new Error("--report 需要输出路径");
    writeFileSync(reportAt>=0?args[reportAt+1]:join(root,"docs/v2/kernel/db/sql-pg-diff-report.md"),renderDiffReport(results,tests,manifests.length,performance.now()-start,[...excludedTables(schema)]));
    console.log(JSON.stringify({snapshots:manifests.length,reads:Object.fromEntries(["same","type-only","known-unneeded","different","pg-error","out-of-scope"].map(c=>[c,reads.filter(r=>r.category===c).length])),distinct:new Set(results.filter(r=>r.phase==='call'&&r.category!=='out-of-scope').map(r=>r.sql)).size,calls:results.filter(r=>r.phase==='call').length,tables:results.filter(r=>r.phase==='table').length,sequences:results.filter(r=>r.phase==='sequence').length,categories:Object.fromEntries(["same","type-only","known-unneeded","different","pg-error","out-of-scope"].map(c=>[c,results.filter(r=>r.category===c).length])),durationMs:performance.now()-start},null,2));
  }finally{rmSync(dir,{recursive:true,force:true});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main(process.argv.slice(2)).catch(e=>{console.error(redactReportPaths(String(e)));process.exitCode=1;});
