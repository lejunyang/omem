import { readFileSync } from "node:fs";
import { join } from "node:path";
import { all, openSqliteFile } from "../src/core/db.ts";
import { translate, tokenize, type Translation } from "../src/kernel/db/sql-dialect/index.ts";
import { lit, nameSql } from "../src/kernel/db/sql-dialect/expressions.ts";
import { encodeValue, jsonProjections, summarizeRows, type SqlValue, type ValueRow } from "../src/kernel/db/sql-values.ts";
import { bindParameters, deterministicOrder, readQuery } from "./sql-pg-diff.ts";
import type { SqlInvocation } from "../src/kernel/db/sql-record.ts";
import type { SqlSegment } from "./sql-pg-diff-capture.ts";
import type { startMysql } from "./sql-mysql-check.ts";
import type { TableShape } from "../src/kernel/db/sql-dialect/index.ts";
const tables:TableShape[]=JSON.parse(readFileSync(new URL("../schema/mysql/columns.json",import.meta.url),"utf8"));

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

export function bindMysql(t: Translation, params: SqlInvocation["params"]) {
  const args=bindParameters(t,params);
  let i=0;
  return tokenize(t.sql).tokens.map(tok=>{
    if (tok.kind!=="parameter") return tok.text;
    const slot=t.mysql!.slots[i++];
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

async function snapshot(path: string) {
  const db=openSqliteFile(path,{readOnly:true});
  const script=["set foreign_key_checks=0; start transaction;"];
  try {
    const names=new Set((await all<{name:string}>(db,"select name from sqlite_master where type='table'")).map(r=>r.name));
    for (const table of tables) {
      if (!names.has(table.name)) continue;
      const cols=table.rowid==="rowid"?["rowid",...table.columns]:table.columns;
      const sql=cols.map(nameSql).join(",");
      const rows=await all<ValueRow>(db,`select ${sql} from ${nameSql(table.name)}`);
      if (!rows.length) continue;
      script.push(`replace into ${nameSql(table.name)}(${sql}) values ${rows.map(r=>"("+cols.map(c=>literal(encodeValue(r[c])))+")")};`);
    }
  } finally {db.close();}
  return script.join("\n");
}

export async function mysqlReplay(mysql: Client,directory:string) {
  const manifests:SqlSegment[]=readFileSync(join(directory,"snapshots/snapshots.jsonl"),"utf8").trim().split("\n").map(x=>JSON.parse(x));
  const outcomes:Array<{sql:string;reason:string;detail?:string}>=[];
  const cache=new Map<string,Translation>();
  for (const manifest of manifests) {
    const script=[await snapshot(manifest.snapshot)];
    const pending=new Map<number,{t:Translation;call:SqlInvocation;rows:ValueRow[]}>();
    const lines=new Map<number,number>();
    let line=script[0].split("\n").length+5;
    for (const [id,call] of manifest.calls.entries()) {
      const sql=call.sql;
      const t=cache.get(sql)??translate(sql,"mysql");cache.set(sql,t);
      const body=bindMysql(t,call.params);
      let stmt=body;
      if (readQuery(sql)) stmt=mysqlRows(t,body);
      if (/^begin/i.test(sql)) stmt="savepoint _record";
      if (/^commit/i.test(sql)) stmt="release savepoint _record";
      if (/^rollback$/i.test(sql)) stmt="rollback to _record";
      if (t.unsupported.length) {
        outcomes.push({sql,reason:t.unsupported[0].code});continue;
      }
      pending.set(id,{t,call,rows:[]});
      const item=`select '@${id}';\n${stmt};`;
      lines.set(line+1,id);
      script.push(item);
      line+=item.split("\n").length;
    }
    script.push("rollback;");
    const {stdout,stderr}=mysql(script.join("\n"),true);
    const errors=new Map<number,string>();
    for (const m of stderr.matchAll(/^ERROR (\d+) .*?at line (\d+): (.*)$/gm)) {
      const id=lines.get(Number(m[2]));
      if (id===undefined) throw new Error("快照导入失败 "+m[0].slice(0,120));
      errors.set(id,m[1]+" "+m[3].slice(0,100));
    }
    let id=-1;
    for (const row of stdout.trim().split("\n")) {
      if (row.startsWith("@")) id=Number(row.slice(1));
      else if (row.startsWith("{")) {
        const q=pending.get(id)!;
        q.rows.push(readMysqlRow(q.t,row));
      }
    }
    for (const [id,{call,t,rows}] of pending) {
      const {sql,result}=call;
      if (errors.has(id)) {outcomes.push({sql,reason:"mysql",detail:errors.get(id)});continue;}
      if (!result || !("rows" in result)) continue;
      const actual=call.method==="get"?rows.slice(0,1):rows;
      const hash=summarizeRows(actual,jsonProjections(sql).map(f=>f.name));
      const key=deterministicOrder(sql,result.preview)?"ordered":"unordered";
      if (hash[key]===result[key]) outcomes.push({sql,reason:"same"});
      else outcomes.push({sql,reason:"different",detail:JSON.stringify([result.preview[0],actual[0]])?.slice(0,500)});
    }
  }
  return outcomes;
}
