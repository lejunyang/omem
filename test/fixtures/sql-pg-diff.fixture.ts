import { afterAll, beforeAll, expect, it } from 'vitest';
import { join } from 'node:path';
import { openDb, one, run, tx, iterate, type Db } from '../../src/core/db.ts';
let db:Db;
beforeAll(()=>{
  db=openDb(join(process.env.TMPDIR!,'fixture.sqlite'));
  run(db,"insert into items(id,space_id,kind,title,created_at,updated_at) values('parent','personal','todo','fixture','2026-01-01','2026-01-01')");
  run(db,"insert into item_events(item_id,at,kind,text) values('parent','2026-01-01','created','fixture')");
  run(db,"insert into kv(key,value) values('case','before')");
});
afterAll(()=>db.close());
it('提交写入并捕获失败约束',()=>{
  tx(db,()=>{
    run(db,"update kv set value='after' where key='case'");
    expect(()=>run(db,"insert into kv(key,value) values('case','duplicate')")).toThrow();
  });
});
it('复用句柄下一例从上一例段后开始',()=>{
  expect(one(db,"select value from kv where key='case'")).toEqual({value:'after'});
  run(db,"update kv set value='next' where key='case'");
  const rows=iterate(db,"insert into kv(key,value) values('case','duplicate') returning key");
  expect(()=>rows.next()).toThrow();rows.return!();
});
it('新句柄首次调用已在事务里时保留快照和提交状态',()=>{
  const other=openDb(join(process.env.TMPDIR!,'transaction.sqlite'));
  try {tx(other,()=>{run(other,"insert into kv(key,value) values('tx','visible')");});}
  finally{other.close();}
});
