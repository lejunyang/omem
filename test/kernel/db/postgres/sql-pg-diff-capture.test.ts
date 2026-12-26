import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { one, openSqliteFile } from '../../../../src/core/db.ts';
import type { SqlSegment } from '../../../../scripts/sql-pg-diff-capture.ts';
import { findPostgres } from '../../../../scripts/sql-pg-check.ts';
it('真实测试生命周期捕获段前、失败调用、原生事务与复用句柄的新段',async ()=>{
  const dir=mkdtempSync(join(tmpdir(),'omem-capture-test-')),root=resolve('.');
  try {
    const snapshots=join(dir,'snapshots'),temporary=join(dir,'temporary');mkdirSync(temporary);
    const config=join(dir,'vitest.config.mts');
    writeFileSync(config,`export default {root:${JSON.stringify(root)},test:{include:['test/fixtures/sql-pg-diff.fixture.ts'],setupFiles:[${JSON.stringify(pathToFileURL(join(root,'scripts/sql-pg-diff-capture.ts')).href)}],pool:'forks',maxWorkers:1,testTimeout:20000}}`);
    const env={...process.env,TMPDIR:temporary,TMP:temporary,TEMP:temporary,OMEM_SQL_RECORD:join(dir,'sql.jsonl'),OMEM_SQL_RECORD_RESULTS:join(dir,'results.jsonl'),OMEM_SQL_DIFF_SNAPSHOTS:snapshots};
    execFileSync(process.execPath,[join(root,'node_modules/vitest/vitest.mjs'),'run','--config',config],{env,stdio:'pipe',timeout:30000});
    const segments:SqlSegment[]=readFileSync(join(snapshots,'snapshots.jsonl'),'utf8').trim().split('\n').map(s=>JSON.parse(s));
    expect(segments).toHaveLength(4);
    const writes=segments.find(s=>s.test.includes('提交写入'))!;
    expect(writes.calls.map(c=>c.sql)).toEqual(['begin immediate',"update kv set value='after' where key='case'","insert into kv(key,value) values('case','duplicate')",'commit']);
    expect(writes.calls[2].error).toBe('unique');expect(segments[0].calls.at(-1)?.result).toMatchObject({lastInsertRowid:writes.lastInsertRowid});
    expect(segments.flatMap(s=>s.calls).some(c=>/create table|alter table/i.test(c.sql))).toBe(false);
    const read=async (path:string,key='case')=>{const db=openSqliteFile(path,{readOnly:true});try{return (await one<{value:string}>(db,'select value from kv where key=?',key))?.value;}finally{db.close();}};
    expect(await read(writes.snapshot)).toBe('before');expect(await read(writes.endSnapshot!)).toBe('after');
    const next=segments.find(s=>s.test.includes('复用句柄'))!;expect(await read(next.snapshot)).toBe('after');expect(await read(next.endSnapshot!)).toBe('next');expect(next.calls.at(-1)).toMatchObject({method:'iterate',error:'unique'});
    const transaction=segments.find(s=>s.test.includes('新句柄'))!;expect(transaction.transaction).toBe(true);expect(await read(transaction.snapshot,'tx')).toBeUndefined();expect(await read(transaction.endSnapshot!,'tx')).toBe('visible');
  }finally{rmSync(dir,{recursive:true,force:true});}
},35000);

// Windows has no catchable SIGTERM (child.kill always terminates the process outright), so the interrupt path is POSIX-only.
it.skipIf(!findPostgres()||process.platform==='win32'||process.getuid?.()===0)('录制阶段收到 SIGTERM 时终止测试子进程并清理目录',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'omem-capture-stop-'));
  const child=spawn(process.execPath,['scripts/sql-pg-diff.ts','test/kernel/db/postgres/sql-pg-semantic-cases.test.ts'],{env:{...process.env,TMPDIR:dir,TMP:dir,TEMP:dir},stdio:['ignore','pipe','pipe']});
  let output='';
  try {
    const code=await new Promise<number|null>((done,reject)=>{
      child.on('error',reject);child.on('close',done);
      child.stdout.on('data',data=>{output+=data;if(output.includes('RUN'))child.kill('SIGTERM');});
      child.stderr.on('data',data=>{output+=data;});
    });
    expect(code).not.toBe(0);expect(output).toContain('录制测试被中断');
    expect(readdirSync(dir)).toEqual([]);
  }finally{child.kill('SIGTERM');rmSync(dir,{recursive:true,force:true});}
},30000);
