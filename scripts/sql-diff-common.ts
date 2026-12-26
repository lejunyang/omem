import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { decodeValue, type SqlValue, type ValueRow } from "../src/kernel/db/sql-values.ts";
import type { SqlInvocation } from "../src/kernel/db/sql-record.ts";
import type { Translation } from "../src/kernel/db/sql-dialect/index.ts";
import { tokenize, isCode, word, identifier } from "../src/kernel/db/sql-dialect/lexer.ts";

export function sqlFingerprint(sql:string) {
  const text=tokenize(sql).tokens.map(t=>t.kind==="space"?" ":t.text).join("").trim();
  return createHash("sha256").update(text).digest("hex");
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

export function redactReportPaths(value: string): string {
  return value.replace(/(?<![A-Za-z0-9/])(?:[A-Za-z]:[\\/]|\/(?:tmp|home|Users|data\d+|private\/tmp|var\/tmp)\/)[^\s'"`<>|;:,)}\]]+/g,"<测试路径>")
    .replace(/(?<![A-Za-z0-9/])(?:\/[A-Za-z0-9_.-]+){3,}/g,"<测试路径>");
}

export const DEFAULT_TESTS=["test/context/wiki/miss-scout.test.ts","test/context/items/pending.test.ts","test/loops/rules/rules.test.ts","test/kernel/db/postgres/sql-pg-diff-cases.test.ts"];
export async function runTests(root:string, directory:string, tests:string[]) {
  const config=join(directory,"vitest.config.mts"),testTmp=join(directory,"test-tmp");mkdirSync(testTmp,{mode:0o700});
  const url=(p:string)=>pathToFileURL(join(root,p)).href;
  writeFileSync(config,`import base from '${url('vitest.config.ts')}';export default {...base,root:${JSON.stringify(root)},test:{...base.test,setupFiles:[${JSON.stringify(join(root,'test/setup.ts'))},${JSON.stringify(join(root,'scripts/sql-pg-diff-capture.ts'))}]}};`);
  const child=spawn(process.execPath,[join(root,"node_modules/vitest/vitest.mjs"),"run",...tests,"--config",config,"--maxWorkers=2","--cache=false"],{cwd:root,env:{...process.env,TMPDIR:testTmp,TMP:testTmp,TEMP:testTmp,OMEM_SQL_RECORD:join(directory,"sql.jsonl"),OMEM_SQL_RECORD_RESULTS:join(directory,"results.jsonl"),OMEM_SQL_DIFF_SNAPSHOTS:join(directory,"snapshots")},stdio:["ignore","pipe","pipe"]});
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
