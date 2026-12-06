import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { all, iterate, openDb, openSqliteFile, sqliteFunction, type SqlParams } from "../src/core/db.ts";
import { decodeValue, encodeValue, compareRows, summarizeRows, jsonProjections, parseJsonExact, type SqlValue, type ValueRow } from "../src/core/sql-values.ts";
import type { SqlInvocation } from "../src/core/sql-record.ts";
import { translate, RULES, type Translation } from "../src/core/sql-dialect/index.ts";
import { tokenize, isCode, word, identifier } from "../src/core/sql-dialect/lexer.ts";
import { findPostgres, withPostgres, PG_NOT_FOUND, errorKind, type PgInstance } from "./sql-pg-check.ts";
import { inspectSchema, quoteName, type CheckSchema } from "./sql-pg-schema.ts";
import { knowledgeQuery } from "../src/wiki/miss-leads.ts";
import { registerBrowserUrlFunctions } from "../src/search/browser-context-query.ts";
export { compareRows } from "../src/core/sql-values.ts";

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
    tokens.forEach((t,n)=>{if(word(t)==="into" && tokens.slice(Math.max(0,n-3),n).some(p=>word(p)==="insert")){const name=identifier(tokens[n+1]);if(name!==trigger.table && schema.tables.some(t=>t.name===name))names.add(name);}});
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
export function queryScope(sql: string, schema: CheckSchema, skipped: Set<string>): string | undefined {
  const names=tokenize(sql).tokens.filter(isCode).map(t=>identifier(t));
  if(names.some(n=>skipped.has(n)))return "全文检索/触发器维护表";
  if(names.some(n=>["browser_host","browser_match"].includes(n)))return "WHATWG URL 应用函数待适配";
  if(names.some(n=>["random","randomblob","current_timestamp"].includes(n)) || /\b(?:datetime|date|strftime|unixepoch|julianday)\s*\([^)]*'now'/i.test(sql))return "数据库当前时间/随机值";
  if(names.some(n=>n.startsWith("sqlite_") || n.startsWith("pragma_")))return "SQLite 文件元数据";
  return undefined;
}
export async function importSnapshot(pg: PgInstance, db: ReturnType<typeof openSqliteFile>, schema: CheckSchema, directory: string, skipped = derivedTables(schema)) {
  const ordinary=schema.tables.filter(t=>!t.virtual&&!skipped.has(t.name));
  let script="set session_replication_role=replica;\n";
  script+=`truncate ${schema.tables.filter(t=>!t.virtual).map(t=>quoteName(t.name)).join(",")} restart identity cascade;\n`;
  let tables=0, rows=0;
  for(const table of ordinary) {
    const columns=table.columns.includes("rowid") || table.rowid!=="rowid" ? table.columns : ["rowid",...table.columns];
    const csv:string[]=[];
    for(const row of iterate<Record<string,unknown>>(db,`select ${columns.map(quoteName).join(",")} from ${quoteName(table.name)}`))csv.push(columns.map(c=>csvValue(row[c])).join(","));
    if(!csv.length)continue;
    const file=join(directory,`table-${tables++}.csv`);writeFileSync(file,csv.join("\n")+"\n",{mode:0o600});rows+=csv.length;
    script+=`\\copy ${quoteName(table.name)} (${columns.map(quoteName).join(",")}) from '${file.replaceAll("'","''")}' with (format csv, null '\\N')\n`;
  }
  for(const table of ordinary.filter(t=>t.rowid)) {
    const column=table.rowid!;
    script+=`select setval(pg_get_serial_sequence(${pgLiteral(quoteName(table.name))},${pgLiteral(column)}),greatest(coalesce(max(${quoteName(column)}),0),1),coalesce(max(${quoteName(column)}),0)>=1) from ${quoteName(table.name)};\n`;
  }
  script+="set session_replication_role=origin;\n";
  await pg.psql(script,true);return {tables,rows};
}
export interface JsonField { sqlite: string; postgres: string; native: boolean }
export function jsonFields(sql: string): JsonField[] {
  return jsonProjections(sql).map(f=>({sqlite:f.name,postgres:f.quoted?f.name:f.name.toLowerCase(),native:f.function==='json'}));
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
    const jsonRow=q.jsonFields?.length?`json_build_array(row_to_json(t),json_build_object(${q.jsonFields.flatMap(f=>[pgLiteral(f.postgres),`t.${quoteName(f.postgres)} is null`]).join(',')}))`:'row_to_json(t)';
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
export type DiffCategory="same"|"type-only"|"different"|"pg-error"|"out-of-scope";
export interface DiffResult { sql: string; entry:string; method:string; location?:string; shape:string[]; category:DiffCategory; reason?:string; rules:string[]; warnings:string[]; sqlite?:ReturnType<typeof summarizeRows>; postgres?:ReturnType<typeof summarizeRows>; ordered?:boolean; valueDiagnostic?: "same"|"type-only"|"different"; }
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
function redactReportPaths(value: string): string {
  return value.replace(/(?<![A-Za-z0-9])(?:[A-Za-z]:)?(?:\/[A-Za-z0-9_.-]+){3,}/g,"<测试路径>");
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
  const categories:DiffCategory[]=["same","type-only","different","pg-error","out-of-scope"];
  const label={same:"结果一样","type-only":"只有类型表示不同",different:"不一样","pg-error":"PostgreSQL 执行报错","out-of-scope":"范围外"};
  const distinct=new Set(results.filter(r=>r.category!=="out-of-scope").map(r=>r.sql)).size;
  const lines=["# PostgreSQL 同数据只读差分回归", "", `日期：${new Date().toISOString().slice(0,10)}（UTC）。测试：${tests.map(t=>'`'+t+'`').join('、')}。快照 ${snapshots} 份，用时 ${(duration/1000).toFixed(1)} 秒。不同的范围内读查询 ${distinct} 条，读候选 ${results.length} 次，实际回放 ${results.filter(r=>r.category!=="out-of-scope").length} 次。`,"", "同一份测试结束前快照导入 PostgreSQL，SQLite 也在该快照重新执行原语句与原参数。调用时录下的结果摘要供排查时点变化；不把测试中的中间状态当作终态快照的基准。每条回放都只读，写调用只录影响行数。", "", "| 类别 | 调用次数 | 不同 SQL |","| --- | ---: | ---: |"];
  for(const c of categories){const group=results.filter(r=>r.category===c);lines.push(`| ${label[c]} | ${group.length} | ${new Set(group.map(r=>r.sql)).size} |`);}
  lines.push("", "同一条 SQL 在不同参数或快照下可落入不同类别，表中不同 SQL 列不能相加；调用次数互斥。", "", "## 比较规则", "", "行数、列名、NULL/空字符串严格比较。JSON 对象/数组文本解析后按值比较，时间文本逐字比较。数值 1/1.0 相同；整数文本与数字、布尔与 0/1 相同值归为类型表示差异，单列且不计通过。BLOB 按字节。无外层排序或排序键在结果中有并列时比较保留重复次数的多重集合；只有投影中可确认且唯一的外层排序键才逐行比较。未投影、复杂排序表达式保守按集合。", "", "## 语义提醒规则覆盖", "", "第二轮有 1,035 个语义待复核执行点；下面统计实际回放 SQL 和调用，不能与执行点直接相减。所有语义提醒规则都列出，0 表示未回放。规则可重叠，行数不相加。诊断列只校正新增 rowid 与别名大小写，主分类仍计失败；用于识别被列形状差异遮住的值差异。", "", "| 规则 | 不同 SQL | 调用 | 不一样 | 列形状校正后仍不同（诊断） | 类型表示 | PG 报错 |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  for(const rule of RULES.filter(r=>r.semantic).map(r=>r.name).sort()){const g=results.filter(r=>r.warnings.includes(rule)&&r.category!=="out-of-scope");lines.push(`| ${rule} | ${new Set(g.map(r=>r.sql)).size} | ${g.length} | ${g.filter(r=>r.category==='different').length} | ${g.filter(r=>r.valueDiagnostic==='different').length} | ${g.filter(r=>r.category==='type-only').length} | ${g.filter(r=>r.category==='pg-error').length} |`);}
  lines.push("", "## 差异与范围外的原因", "", "| 类别 / 原因 | 调用 | 处理建议 |", "| --- | ---: | --- |");
  for(const reason of [...new Set(results.filter(r=>r.category!=="same").map(r=>r.reason??r.category))].sort()){const g=results.filter(r=>(r.reason??r.category)===reason);lines.push(`| ${reportReason(reason)} | ${g.length} | ${DIFFERENCE_ACTIONS[reason]??"按具体 SQLSTATE 与值边界补回归"} |`);}
  for(const category of ["different","type-only","pg-error"]){if(!results.some(r=>r.category===category))continue;lines.push("",`## ${label[category as DiffCategory]}例子`,"");for(const r of [...new Set(results.filter(r=>r.category===category).map(r=>r.reason??r.category))].flatMap(reason=>[...new Map(results.filter(r=>r.category===category&&(r.reason??r.category)===reason).map(r=>[r.sql,r])).values()].slice(0,2))){lines.push(`- **规则**：${r.rules.join(', ')}；位置 ${r.location?"omem · "+r.location:"测试夹具"}；入口 ${r.entry}/${r.method}；参数形状 ${r.shape.join(', ')}。`,"", "```sql",r.sql,"```", "", `原因：${reportReason(r.reason??r.category)}。SQLite：${reportPreview(r.sqlite?exampleRows(r.sqlite,r.postgres).sqlite:r.reason)}；PostgreSQL：${reportPreview(r.postgres?exampleRows(r.sqlite,r.postgres).postgres:r.reason)}。`,"");}}
  lines.push("## 覆盖范围", "", "| 来源模块 | 不同 SQL | 范围内调用 | 范围外调用 |", "| --- | ---: | ---: | ---: |");
  const moduleOf=(r:DiffResult)=>r.location?.split('/').slice(0,2).join('/')??"测试夹具";
  for(const module of [...new Set(results.map(moduleOf))].sort()){
    const g=results.filter(r=>moduleOf(r)===module);lines.push(`| ${module} | ${new Set(g.map(r=>r.sql)).size} | ${g.filter(r=>r.category!=="out-of-scope").length} | ${g.filter(r=>r.category==="out-of-scope").length} |`);
  }
  if(skipped.length)lines.push("", "导入跳过的 FTS/派生表及相关视图："+skipped.sort().map(n=>'`'+n+'`').join('、')+"。", "");
  lines.push("## 范围与后续", "", "普通表导入跳过 FTS 与触发器写入的表，关联查询也列范围外。URL 应用函数、当前时间/随机函数和 SQLite 元数据另列。快照中的非基线表不导入；回放返回 missing-table（42P01）时列范围外，原因保留 PostgreSQL 给出的表名和错误文本。快照缺基线表等导入失败使该快照的读调用列范围外，原因保留完整错误内容；报告中的换行转为 `<br>`，绝对路径替换为测试路径占位符，表格分隔符转义。", "", "写操作下一版按测试用例分段：段前双库同快照，按调用次序执行写，比较变化数和约束类别；段后核对所有受影响普通表及序列，再恢复下一段快照。FTS 和派生表待统一能力后纳入。", "");return lines.join("\n");
}
const DEFAULT_TESTS=["test/miss-scout.test.ts","test/pending.test.ts","test/rules.test.ts","test/sql-pg-diff-cases.test.ts"];
async function runTests(root:string, directory:string, tests:string[]) {
  const config=join(directory,"vitest.config.mts");
  const url=(p:string)=>pathToFileURL(join(root,p)).href;
  writeFileSync(config,`import base from '${url('vitest.config.ts')}';export default {...base,root:${JSON.stringify(root)},test:{...base.test,setupFiles:[${JSON.stringify(join(root,'test/setup.ts'))},${JSON.stringify(join(root,'scripts/sql-pg-diff-capture.ts'))}]}};`);
  const child=spawn(process.execPath,[join(root,"node_modules/vitest/vitest.mjs"),"run",...tests,"--config",config,"--maxWorkers=2"],{cwd:root,env:{...process.env,OMEM_SQL_RECORD:join(directory,"sql.jsonl"),OMEM_SQL_RECORD_RESULTS:join(directory,"results.jsonl"),OMEM_SQL_DIFF_SNAPSHOTS:join(directory,"snapshots")},stdio:"inherit"});
  await new Promise<void>((resolveDone,reject)=>{child.on("error",reject);child.on("close",code=>code ? reject(new Error(`录制测试退出 ${code}`)) : resolveDone());});
}
export async function diffSnapshots(pg:PgInstance, schema:CheckSchema, manifests:Array<{snapshot:string;calls:SqlInvocation[]}>, directory:string):Promise<DiffResult[]> {
  const results:DiffResult[]=[];const skipped=derivedTables(schema);
  await pg.psql(readFileSync(resolve("schema/postgres/compat.sql"),"utf8"),true);
  await pg.psql(readFileSync(resolve("schema/postgres/baseline.sql"),"utf8"),true);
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
          let rows=all<Record<string,unknown>>(db,call.sql,...params).map(row=>Object.fromEntries(Object.entries(row).map(([k,v])=>[k,encodeValue(v)])) as ValueRow);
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
        if(result.category==='different')result.reason=differenceReason(expected[n],rows,result.sql,result.warnings);
      }
    }finally{db.close();}
  }return results;
}
async function main(args:string[]) {
  const tools=findPostgres();if(!tools||process.platform==='win32'){console.error("没找到 PostgreSQL 或平台不支持临时 Unix socket；跳过");process.exitCode=PG_NOT_FOUND;return;}
  const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");const dir=mkdtempSync(join(tmpdir(),"omem-sql-diff-")),start=performance.now();
  const tests=args.filter(a=>a.endsWith('.test.ts'));if(!tests.length)tests.push(...DEFAULT_TESTS);
  try {
    await runTests(root,dir,tests);
    const manifests=readFileSync(join(dir,"snapshots/snapshots.jsonl"),"utf8").trim().split('\n').map(line=>JSON.parse(line));
    const fresh=openDb(join(dir,"schema.sqlite"));let schema:CheckSchema;try{schema=inspectSchema(fresh);}finally{fresh.close();}
    const results=await withPostgres(tools,pg=>diffSnapshots(pg,schema,manifests,dir));
    const jsonAt=args.indexOf("--json");
    if(jsonAt>=0){if(!args[jsonAt+1])throw new Error("--json 需要临时输出路径");writeFileSync(args[jsonAt+1],JSON.stringify({results,tests,snapshots:manifests.length,durationMs:performance.now()-start,skipped:[...derivedTables(schema)]}),{mode:0o600});}
    writeFileSync(join(root,"docs/v2/sql-pg-diff-report.md"),renderDiffReport(results,tests,manifests.length,performance.now()-start,[...derivedTables(schema)]));
    console.log(JSON.stringify({snapshots:manifests.length,distinct:new Set(results.filter(r=>r.category!=='out-of-scope').map(r=>r.sql)).size,calls:results.length,categories:Object.fromEntries(["same","type-only","different","pg-error","out-of-scope"].map(c=>[c,results.filter(r=>r.category===c).length])),durationMs:performance.now()-start},null,2));
  }finally{rmSync(dir,{recursive:true,force:true});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main(process.argv.slice(2)).catch(e=>{console.error(e);process.exitCode=1;});
