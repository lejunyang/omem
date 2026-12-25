import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { all, exec, run, one, openSqliteFile } from '../../../../src/core/db.ts';
import { sqliteErrorKind, type SqlInvocation } from '../../../../src/kernel/db/sql-record.ts';
import { summarizeRows } from '../../../../src/kernel/db/sql-values.ts';
import { findPostgres, withPostgres, installSchema } from '../../../../scripts/sql-pg-check.ts';
import { inspectSchema } from '../../../../scripts/sql-pg-schema.ts';
import { diffWriteSegments, nextSqliteRowid, syncDefaultColumns, redactDiffResults, derivedTables, affectedTables } from '../../../../scripts/sql-pg-diff.ts';
import type { SqlSegment } from '../../../../scripts/sql-pg-diff-capture.ts';
function call(sql:string,method:SqlInvocation['method']='run',params:SqlInvocation['params']=[],error?:string):SqlInvocation {
  return {kind:'call',database:'fixture',sql,method,entry:method==='get'?'one':method==='iterate'?'iterate':method,params,frames:[],result:method==='run'?{changes:0}:summarizeRows([]),...(error?{error}:{})};
}
it('SQLite 实际自增探针保留删除后的 AUTOINCREMENT 水位且不修改原表',async ()=>{
  const db=openSqliteFile(':memory:');
  try {
    await exec(db,'create table things(id integer primary key autoincrement);insert into things values(9);delete from things');
    const table=(await inspectSchema(db)).tables[0];expect(await nextSqliteRowid(db,table)).toBe(10);
    expect(await all(db,'select * from things')).toEqual([]);expect(await one(db,"select seq from sqlite_sequence where name='things'")).toEqual({seq:9});
  }finally{db.close();}
});
it('识别同表触发维护的生成列，普通业务列仍比较',async ()=>{
  const db=openSqliteFile(':memory:');
  try {
    await exec(db,"create table things(id integer primary key,sync_key text default(lower(hex(randomblob(16)))),label text default '');create trigger sync after update on things begin update things set sync_key=lower(hex(randomblob(16))) where id=new.id;end");
    expect([...syncDefaultColumns(await inspectSchema(db),'things')]).toEqual(['sync_key']);
  }finally{db.close();}
});
it('段前快照缺少应用同步表时保留导入错误并列范围外，不继续登记缺表的键',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'omem-write-missing-')),path=join(dir,'local.sqlite');
  const db=openSqliteFile(path),baseline=openSqliteFile(':memory:');
  try {
    await exec(db,"create table fixture_local(key text);insert into fixture_local values('example')");
    await exec(baseline,'create table fixture_required(sync_key text)');
    const schema=await inspectSchema(baseline);db.close();
    const pg={dir,pid:0,connection:{host:dir,user:'postgres',database:'postgres'},useSchema:()=> 'public',prepare:async()=>new Map(),psql:async()=>({stdout:'',stderr:''})};
    const result=await diffWriteSegments(pg,schema,[{snapshot:path,phase:'before',calls:[call('select key from fixture_local','all')],transaction:false,foreignKeys:false,test:'本机表快照'}],dir);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({category:'out-of-scope',reason:'段前快照导入失败：Error: no such table: fixture_required'});
  }finally{if(db.isOpen)db.close();baseline.close();rmSync(dir,{recursive:true,force:true});}
},120_000); // diffWriteSegments first audits every lastInsertRowid in src/ (insertConsumers, ~20 s on 4 cores)
const tools=findPostgres();
describe.skipIf(!tools||process.getuid?.()===0)('实际双库分段写差分',()=>{
  async function replay(sqls:SqlInvocation[],ddl:string,seed='',mutatePg?:string,nextCalls?:SqlInvocation[],beforeReplayPg='') {
    const dir=mkdtempSync(join(tmpdir(),'omem-write-test-')),path=join(dir,'before.sqlite'),db=openSqliteFile(path);
    try {
      await exec(db,ddl);if(seed)await exec(db,seed);const schema=await inspectSchema(db);db.close();
      const manifest:SqlSegment={snapshot:path,phase:'before',calls:sqls,transaction:false,foreignKeys:true,test:'冲突写入'};
      return await withPostgres(tools!,async pg=>{
        await pg.psql(readFileSync(resolve('src/kernel/db/sql-dialect/compat.sql'),'utf8'),true);await installSchema(pg,schema.objects);
        if(mutatePg)await pg.psql(mutatePg,true);
        const replayPg={...pg,psql:(sql:string,strict?:boolean)=>pg.psql(sql.includes('OMEM_WRITE_BEGIN_')?beforeReplayPg+sql:sql,strict)};
        return diffWriteSegments(replayPg,schema,nextCalls?[manifest,{...manifest,calls:nextCalls}]:[manifest],dir);
      });
    }finally{if(db.isOpen)db.close();rmSync(dir,{recursive:true,force:true});}
  }
  it('原副本按序写、RETURNING、影响行与段后普通表相同，序列差异单列',async()=>{
    const results=await replay([
      call("insert into things(label) values(?)",'run',['a']),
      call("update things set label=? where id=? returning id,label",'all',['b',1]),
      call("delete from things where id=?",'run',[1]),
    ],'create table things(id integer primary key,label text not null)');
    expect(results.filter(r=>r.phase==='call').map(r=>r.category)).toEqual(['same','same','same']);
    expect(results.find(r=>r.phase==='table')?.category).toBe('same');
    expect(results.find(r=>r.phase==='sequence')).toMatchObject({category:'known-unneeded',sqlite:{preview:[{next:1}]},postgres:{preview:[{next:2}]}});
  });
  const insertForms=[
    "insert into things(label) values('a')",
    "with recursive n(i) as (select 1 union all select i+1 from n where i<2) insert into things(label) select 'a' from n",
    "/* insert fixture */ insert into things(label) values('a')",
    "-- insert fixture\ninsert into things(label) values('a')",
  ];
  it.each(insertForms.slice(1))('WITH 或注释开头的 run 插入比较返回 rowid：%s',async sql=>{
    const results=await replay([call(sql)],'create table things(id integer primary key,label text)');
    const changes=sql.startsWith('with')?2:1;
    expect(results.find(r=>r.phase==='call')).toMatchObject({category:'same',sqlite:{preview:[{changes,lastInsertRowid:changes}]},postgres:{preview:[{changes,lastInsertRowid:changes}]}});
  });
  it.each(insertForms)('PG 先消耗序列值时，run 插入的 rowid 差异记为 different：%s',async sql=>{
    const results=await replay([call(sql)],'create table things(id integer primary key,label text)','',undefined,undefined,
      "select nextval(pg_get_serial_sequence('things','id'));\n");
    const changes=sql.startsWith('with')?2:1;
    expect(results.find(r=>r.phase==='call')).toMatchObject({category:'different',sqlite:{preview:[{changes,lastInsertRowid:changes}]},postgres:{preview:[{changes,lastInsertRowid:changes+1}]}});
  });
  it('唯一键、NOT NULL、CHECK、FK 约束类别相同，失败后继续下一写',async()=>{
    const results=await replay([
      call("insert into things values(2,'a',1,1)",'run',[],'unique'),
      call("insert into things values(3,null,1,1)",'run',[],'not-null'),
      call("insert into things values(4,'b',-1,1)",'run',[],'check'),
      call("insert into things values(5,'c',1,9)",'run',[],'foreign-key'),
      call("insert into things values(6,'d',1,1)"),
    ],'create table parents(id integer primary key);create table things(id integer primary key,label text not null unique,n integer check(n>0),parent_id integer references parents(id))',"insert into parents values(1);insert into things values(1,'a',1,1)");
    expect(results.filter(r=>r.phase==='call').map(r=>[r.category,r.sqliteError])).toEqual([['same','unique'],['same','not-null'],['same','check'],['same','foreign-key'],['same',undefined]]);
    expect(results.filter(r=>r.phase==='table').every(r=>r.category==='same')).toBe(true);
  });
  it('REPLACE暂译更新时也只保留实际插入历史，不拿冲突目标行号覆盖',async()=>{
    const results=await replay([
      call("insert into kv(key,value) values('target','a')"),
      call("insert into other(id) values(10)"),
      call("insert or replace into kv(key,value) values('target','b')"),
    ],'create table kv(key text primary key,value text);create table other(id integer primary key)');
    expect(results.filter(r=>r.phase==='call')[2]).toMatchObject({category:'different',sqlite:{preview:[{changes:1,lastInsertRowid:2}]},postgres:{preview:[{changes:1,lastInsertRowid:10}]}});
  });
  it('AUTOINCREMENT 空表水位导入，普通表错值和返回值可被真实比较捕获',async()=>{
    const results=await replay([call("insert into things(label) values('a') returning id,label",'all')],
      "create table things(id integer primary key autoincrement,label text not null)","insert into things values(9,'old');delete from things",
      "create function change_label() returns trigger language plpgsql as $$begin NEW.label='changed';return NEW;end$$;create trigger change_label before insert on things for each row execute function change_label();");
    expect(results.find(r=>r.phase==='call')?.category).toBe('different');expect(results.find(r=>r.phase==='table')?.category).toBe('different');
    expect(results.find(r=>r.phase==='sequence')?.category).toBe('same');
  });
  it('命名参数和二进制 RETURNING、run RETURNING 都使用真实返回结果',async()=>{
    const results=await replay([
      call('insert into things(label,data) values(:label,:data) returning id,label,data','all',[{named:{label:'bytes',data:{blob:'00ff'}}}]),
      call('insert into things(label,data) values(?,?) returning id','run',['run',{blob:'abcd'}]),
    ],'create table things(id integer primary key,label text,data blob)');
    expect(results.every(r=>r.category==='same')).toBe(true);
  });
  it('范围外结构只影响对应表，其他写仍比较，下一段从快照恢复',async()=>{
    const results=await replay([call('create table extra(id integer)','exec'),call("insert into things values(1,'skipped')")],
      'create table things(id integer primary key,label text)','',undefined,[call("insert into things(label) values('next')")]);
    expect(results.find(r=>r.segment===0&&r.sql.startsWith('create'))?.category).toBe('out-of-scope');
    expect(results.find(r=>r.segment===0&&r.sql.startsWith('insert'))?.category).toBe('same');
    expect(results.filter(r=>r.segment===1).every(r=>r.category==='same')).toBe(true);
  });
  it('事务中约束失败、回滚和下一段状态按各库真实语义比较',async()=>{
    const results=await replay([call('begin immediate','exec'),call("insert into things values(1,'a')"),call("insert into things values(1,'b')",'run',[],'unique'),call("update things set label='c' where id=1"),call('rollback','exec'),call("insert into things values(2,'d')")],"create table things(id integer primary key,label text)");
    expect(results.filter(r=>r.phase==='call')[3]).toMatchObject({category:'pg-error',postgresError:'sqlstate-25P02'});
    expect(results.find(r=>r.phase==='table')?.category).toBe('same');
  });
  it('COMMIT 在 PG 失败事务里实际回滚，命令标签单列 different',async()=>{
    const results=await replay([call('begin','exec'),call("insert into things values(1,'a')"),call("insert into things values(1,'b')",'run',[],'unique'),call('commit','exec')],"create table things(id integer primary key,label text)");
    expect(results.find(r=>r.sql==='commit')).toMatchObject({category:'different',reason:'COMMIT 实际回滚',sqlite:{preview:[{command:'COMMIT'}]},postgres:{preview:[{command:'ROLLBACK'}]}});
  });
  it('冲突忽略和 UPSERT 更新保留连接历史，零行也比较行号',async()=>{
    const results=await replay([call("insert or ignore into things values(1,'first')"),call("insert into things values(9,'new')"),call("insert or ignore into things values(1,'ignored')"),call("insert into things values(1,'updated') on conflict(id) do update set label=excluded.label"),call('begin','exec'),call("insert into things values(10,'rolled back')"),call('rollback','exec'),call("insert or ignore into things values(1,'after rollback')")],"create table things(id integer primary key,label text)","insert into things values(1,'old')");
    expect(results.filter(r=>r.phase==='call').every(r=>r.category==='same')).toBe(true);
    expect(results.filter(r=>r.phase==='call')[0].postgres?.preview).toEqual([{changes:0,lastInsertRowid:0}]);
    expect(results.filter(r=>r.phase==='call').at(-1)?.postgres?.preview).toEqual([{changes:0,lastInsertRowid:10}]);
  });
  it('段后比较包含外键级联影响的普通表，不扫描未碰过的表',async()=>{
    const results=await replay([call('delete from parents where id=1')],
      'create table parents(id integer primary key);create table children(id integer primary key,parent_id integer references parents(id) on delete cascade);create table untouched(id integer primary key)',
      'insert into parents values(1);insert into children values(1,1);insert into untouched values(1)');
    expect(results.filter(r=>r.phase==='table').map(r=>r.table).sort()).toEqual(['children','parents']);
    expect(results.filter(r=>r.phase==='table').every(r=>r.category==='same')).toBe(true);
  });
});
it('范围传播覆盖触发器级联和依赖视图，保留不相关表',async ()=>{
  const db=openSqliteFile(':memory:');
  try {
    await exec(db,'create table root(id integer primary key);create table child(id integer primary key,parent integer references root(id) on delete cascade);create table derived(id integer);create table untouched(id integer);create trigger mirror after insert on child begin insert into derived values(new.id);end;create view visible as select * from derived');
    const names=affectedTables(await inspectSchema(db),['root']);
    expect([...names].sort()).toEqual(['child','derived','root','visible']);
  }finally{db.close();}
});
it('约束类别使用扩展错误码，错误正文不会进入录制结果',async ()=>{
  const db=openSqliteFile(':memory:');
  try {
    await exec(db,"create table things(key text primary key);insert into things(rowid,key) values(1,'a')");
    try{await run(db,"insert into things(rowid,key) values(1,'b')");}catch(e){expect(sqliteErrorKind(e)).toBe('unique');}
  }finally{db.close();}
});

it('跨表 UPDATE/DELETE 维护表跳过，默认空值的同表同步列标明边界',async ()=>{
  const db=openSqliteFile(':memory:');
  try {
    await exec(db,"create table things(id integer primary key,sync_key text default '',sync_updated_at text default '');create table derived(id integer);create table removed(id integer);create trigger maintain after insert on things begin update things set sync_key=lower(hex(randomblob(16))),sync_updated_at=strftime('%Y-%m-%d','now') where id=new.id;update derived set id=new.id;delete from removed where id=new.id;end");
    const schema=await inspectSchema(db);
    expect([...derivedTables(schema)].sort()).toEqual(['derived','removed']);
    expect([...syncDefaultColumns(schema,'things')].sort()).toEqual(['sync_key','sync_updated_at']);
  }finally{db.close();}
});
it('导出结果隐藏文本、JSON、二进制内容和测试绝对路径',()=>{
  const fixture=join(tmpdir(),'private','fixture');
  const rows=[{text:'private fixture',blob:{blob:'00ff'},json:{json:{text:'private fixture'}}}];
  const results=redactDiffResults([{sql:`select '${fixture}'`,phase:'table',segment:0,test:fixture,entry:'all',method:'all',shape:[],rules:[],warnings:[],category:'same',sqlite:summarizeRows(rows)}]);
  const output=JSON.stringify(results);expect(output).not.toContain('private');expect(output).not.toContain('00ff');expect(output).toContain('<文本>');
});
