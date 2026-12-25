import { afterAll, beforeAll, expect, it } from 'vitest';
import { join } from 'node:path';
import { openDb, one, run, tx, iterate, type Db } from '../../src/core/db.ts';
import { launch } from '../../src/kernel/agent/host/spawn.ts';
import { once } from 'node:events';
let db:Db;
beforeAll(async ()=>{
  db=openDb(join(process.env.TMPDIR!,'fixture.sqlite'));
  await run(db,"insert into items(id,space_id,kind,title,created_at,updated_at) values('parent','personal','todo','fixture','2026-01-01','2026-01-01')");
  await run(db,"insert into item_events(item_id,at,kind,text) values('parent','2026-01-01','created','fixture')");
  await run(db,"insert into kv(key,value) values('case','before')");
});
afterAll(()=>db.close());
it('提交写入并捕获失败约束',async ()=>{
  await tx(db,async ()=>{
    await run(db,"update kv set value='after' where key='case'");
    await expect(()=>run(db,"insert into kv(key,value) values('case','duplicate')")).rejects.toThrow();
  });
});
it('复用句柄下一例从上一例段后开始',async ()=>{
  expect(await one(db,"select value from kv where key='case'")).toEqual({value:'after'});
  await run(db,"update kv set value='next' where key='case'");
  const rows=iterate(db,"insert into kv(key,value) values('case','duplicate') returning key");
  await expect(rows.next()).rejects.toThrow();await rows.return(undefined);
});
it('新句柄首次调用已在事务里时保留快照和提交状态',async ()=>{
  const other=openDb(join(process.env.TMPDIR!,'transaction.sqlite'));
  try {await tx(other,async ()=>{await run(other,"insert into kv(key,value) values('tx','visible')");});}
  finally{other.close();}
});
it('子进程不继承测试录制文件',async()=>{
  const child=launch(process.execPath,['-e',"process.stdout.write(JSON.stringify({sql:process.env.OMEM_SQL_RECORD,results:process.env.OMEM_SQL_RECORD_RESULTS}))"],{cwd:process.cwd(),env:{}});
  let out='';child.stdout.on('data',data=>{out+=data;});
  const [code]=await once(child,'close');expect(code).toBe(0);expect(JSON.parse(out)).toEqual({sql:'',results:''});
});
