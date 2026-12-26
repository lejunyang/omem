// Test setup used only by sql-pg-diff. Each test owns its before-state and ordered calls.
import { afterEach, beforeEach, expect, vi } from "vitest";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { all, exec, one, openSqliteFile, run, type Db, type SqlParams } from "../src/core/db.ts";
import { observeSqlResults, recordCall, withoutSqlRecording, type SqlInvocation } from "../src/kernel/db/sql-record.ts";
import { quoteName } from "./sql-pg-schema.ts";
import { encodeValue, type SqlValue } from "../src/kernel/db/sql-values.ts";
// Application migrations prepare the fixture; they belong before the test segment.
const opening = vi.hoisted(()=>({depth:0}));
vi.mock('../src/core/db.ts',async importOriginal=>{
  const original=await importOriginal<typeof import('../src/core/db.ts')>();
  return {...original,openDb:(path:string)=>{opening.depth++;try{return original.openDb(path);}finally{opening.depth--;}}};
});
// Recording belongs to the test process. Sandboxed fake ACP/MCP children cannot
// write its private files and must not inherit the recording switches.
vi.mock('../src/kernel/agent/host/spawn.ts',async importOriginal=>{
  const original=await importOriginal<typeof import('../src/kernel/agent/host/spawn.ts')>();
  return {...original,launch:(command:string,args:string[],opts:Parameters<typeof original.launch>[2])=>original.launch(command,args,{...opts,env:{...opts.env,OMEM_SQL_RECORD:'',OMEM_SQL_RECORD_RESULTS:''}})};
});
const directory = process.env.OMEM_SQL_DIFF_SNAPSHOTS!;
export interface SqlSegment { snapshot: string; phase: "before"; calls: SqlInvocation[]; transaction: boolean; foreignKeys: boolean; test: string; endSnapshot?: string; lastInsertRowid?: SqlValue }
const handles = new Map<Db, SqlSegment | undefined>();
let serial = 0, takingSnapshot = false;
mkdirSync(directory, { recursive:true, mode:0o700 });
/** Copy visible state through reads. VACUUM changes last_insert_rowid(), and cannot run in a transaction. */
async function snapshot(db: Db): Promise<string> {
  return withoutSqlRecording(async ()=>{
    const path = join(directory,`${process.pid}-${serial++}.sqlite`);
    takingSnapshot = true;
    try {
      const copy = openSqliteFile(path);
      try {
        await exec(copy,'pragma foreign_keys=off;begin');
        const objects=await all<{type:string;name:string;tbl_name:string;sql:string}>(db,"select type,name,tbl_name,sql from sqlite_schema where sql is not null and name not like 'sqlite_%' order by type,name");
        const kinds=await all<{name:string;type:string;wr:number}>(db,"pragma table_list");
        const tables=objects.filter(o=>o.type==='table'&&kinds.find(k=>k.name===o.name)?.type!=='shadow');
        for(const table of tables)await exec(copy,table.sql);
        for(const table of tables) {
          if(kinds.find(k=>k.name===table.name)?.type==='virtual')continue;
          const cols=(await all<{name:string;hidden:number}>(db,`pragma table_xinfo(${quoteName(table.name)})`)).filter(c=>!c.hidden).map(c=>c.name);
          if(!kinds.find(k=>k.name===table.name)?.wr&&!cols.some(c=>['rowid','_rowid_','oid'].includes(c.toLowerCase())))cols.unshift('rowid');
          for(const row of await all<Record<string,unknown>>(db,`select ${cols.map(c=>quoteName(c)+' as '+quoteName(c)).join(',')} from ${quoteName(table.name)}`))await run(copy,`insert into ${quoteName(table.name)} (${cols.map(quoteName).join(',')}) values (${cols.map(()=>'?').join(',')})`,...cols.map(c=>row[c]) as SqlParams);
        }
        if(await one(db,"select 1 from sqlite_schema where name='sqlite_sequence'")) {
          await exec(copy,"delete from sqlite_sequence");
          for(const row of await all<{name:string;seq:number}>(db,"select name,seq from sqlite_sequence"))await run(copy,"insert into sqlite_sequence(name,seq) values(?,?)",row.name,row.seq);
        }
        for(const object of objects.filter(o=>o.type!=='table'&&!kinds.some(k=>k.type==='shadow'&&o.tbl_name===k.name)))await exec(copy,object.sql);
        await exec(copy,`pragma user_version=${(await one<{user_version:number}>(db,'pragma user_version'))!.user_version};commit`);
      } finally { copy.close(); }
      return path;
    } finally { takingSnapshot = false; }
  });
}
async function finish(db:Db):Promise<void> {
  const segment=handles.get(db);
  if(segment) {
    segment.endSnapshot=await snapshot(db);
    appendFileSync(join(directory,"snapshots.jsonl"),JSON.stringify(segment)+"\n",{mode:0o600});
    handles.set(db,undefined);
  }
}
observeSqlResults((db,call)=>{ if(!takingSnapshot)handles.get(db)?.calls.push(call); }, async db=>{
  if(takingSnapshot||opening.depth)return;
  if(!handles.has(db)) {
    handles.set(db,undefined);
    const close=db.close.bind(db), rawExec=db.exec.bind(db);
    db.close=async ()=>{try{await finish(db);}finally{handles.delete(db);close();}};
    // tx() deliberately uses the native handle; record those boundaries through the same recorder.
    db.exec=sql=>takingSnapshot?rawExec(sql):recordCall(db,"exec","exec",sql,[],()=>rawExec(sql));
  }
  if(!handles.get(db)) {
    const foreignKeys=!!(await one<{foreign_keys:number}>(db,'pragma foreign_keys'))!.foreign_keys;
    const lastInsertRowid=encodeValue((await one<{id:number|bigint}>(db,'select last_insert_rowid() id'))!.id);
    handles.set(db,{snapshot:await snapshot(db),phase:"before",calls:[],transaction:db.isTransaction,foreignKeys,lastInsertRowid,test:expect.getState().currentTestName??"测试初始化"});
  }
});
beforeEach(async ()=>{for(const db of handles.keys())await finish(db);});
afterEach(async()=>{for(const db of handles.keys())await finish(db);await new Promise<void>(resolve=>setImmediate(resolve));});
