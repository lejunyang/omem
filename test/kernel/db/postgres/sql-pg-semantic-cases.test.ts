import { afterEach, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { all, dbBackend, run, sqliteFunction } from "../../../../src/core/db.ts";
import { knowledgeQuery } from "../../../../src/context/wiki/miss-leads.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home,{recursive:true,force:true}); } });

it("固定边界值回放每类读语义：日期、排序、JSON、动态类型与目录", async () => {
  const app=await testApp(); apps.push(app);
  // The service registers it on SQLite; PostgreSQL has it in omem_compat (schema/postgres/compat.sql).
  if(dbBackend(app.db)==="sqlite") sqliteFunction(app.db,"miss_knowledge_query",{deterministic:true},v=>knowledgeQuery(String(v))?1:0);
  for(let n=0;n<3;n++)await run(app.db,"insert into kv(key,value) values(?,?)",`semantic${n}`,JSON.stringify({n,a:[1,2],b:true}));
  const check=async (sql:string,expected:unknown,...params:number[])=>expect(await all(app.db,sql,...params),sql).toEqual(expected);
  for(let n=0;n<3;n++) {
    const doc=JSON.stringify({n,a:[1,2],b:true}),day=`1970-01-0${n+1}`;
    await check(`select char(${65+n}) n`,[{n:String.fromCharCode(65+n)}]);
    await check(`select 'A'||'b'||${n} n`,[{n:`Ab${n}`}]);
    await check(`select a.key from kv a cross join kv b on a.key=b.key where a.key='semantic${n}'`,[{key:`semantic${n}`}]);
    await check(`select date('1970-01-01','+${n} days') n`,[{n:day}]);
    await check(`select datetime('1970-01-01','+${n} days') n`,[{n:day+" 00:00:00"}]);
    await check(`select strftime('%s','1970-01-01','+${n} days') n`,[{n:String(n*86400)}]);
    await check(`select julianday('1970-01-01','+${n} days') n`,[{n:2440587.5+n}]);
    await check(`select unixepoch('1970-01-01','+${n} days') n`,[{n:n*86400}]);
    await check(`select ${5+n}/2 n`,[{n:Math.trunc((5+n)/2)}]);
    await check(`select key from kv where key glob 'semantic[${n}]'`,[{key:`semantic${n}`}]);
    await check(`select group_concat(key,'|') n from (select key from kv where key like 'semantic%' order by key) where key<='semantic${n}'`,[{n:Array.from({length:n+1},(_,i)=>`semantic${i}`).join('|')}]);
    await check(`select ifnull(null,${n}) n`,[{n}]);
    await check(`select instr('abc','b')+${n} n`,[{n:n+2}]);
    await check(`select key from kv where key='semantic${n}' and ${n+1}`,[{key:`semantic${n}`}]);
    await check(`select ${n} is not null n`,[{n:1}]);
    await check(`select json('${doc}') n`,[{n:doc}]);
    await check(`select value->>'n' n from kv where key='semantic${n}'`,[{n}]);
    await check(`select ${n} n where ${n} in (select value from json_each('[0,1,2]'))`,[{n}]);
    await check(`select json_extract(value,'$.n')>${n-1} n from kv where key='semantic${n}'`,[{n:1}]);
    await check(`select json_extract(value,'$.n') is ${n} n from kv where key='semantic${n}'`,[{n:1}]);
    expect(JSON.parse((await all(app.db,`select json_object('n',?) n where ${n}>=0`,n))[0].n as string)).toEqual({n});
    await check(`select json_array(${n},'x') n`,[{n:JSON.stringify([n,"x"])}]);
    await check(`select json_array_length('${doc}','$.a') n`,[{n:2}]);
    await check(`select value from json_each('[${n}]')`,[{value:n}]);
    await check(`select json_extract('${doc}','$.n') n`,[{n}]);
    await check(`select json_group_array(json_extract(value,'$.n') order by key) n from kv where key<='semantic${n}' and key like 'semantic%'`,[{n:JSON.stringify(Array.from({length:n+1},(_,i)=>i))}]);
    await check(`select json_group_object('k',${n}) n`,[{n:JSON.stringify({k:n})}]);
    await check(`select json_insert('[1]','$[#]',${n}) n`,[{n:JSON.stringify([1,n])}]);
    await check(`select json_object('n',${n}) n`,[{n:JSON.stringify({n})}]);
    await check(`select json_patch('{"a":1}','{"a":null,"b":${n}}') n`,[{n:JSON.stringify({b:n})}]);
    await check(`select json_remove('{"a":1,"b":${n}}','$.a') n`,[{n:JSON.stringify({b:n})}]);
    await check(`select json_set('{}','$.n',${n}) n`,[{n:JSON.stringify({n})}]);
    await check(`select json_type('${doc}','$.a') n`,[{n:"array"}]);
    await check(`select json_valid('${doc}') n`,[{n:1}]);
    await check(`select min(${n},2) lo,max(${n},2) hi`,[{lo:Math.min(n,2),hi:2}]);
    await check(`select name from sqlite_master where type='table' and name='kv' and length(name)>=${n}`,[{name:"kv"}]);
    await check(`select key from kv where key='semantic${n}' order by value collate nocase`,[{key:`semantic${n}`}]);
    await check(`select typeof(${n}) n`,[{n:"integer"}]);
    await check(`select +${n} n where +${n}>=0`,[{n}]);
    await check(`select coalesce(null,${n}) n`,[{n}]);
    await check(`select sum(key='semantic0')+${n} n from kv where key like 'semantic%'`,[{n:n+1}]);
  }
});

it("冲突、替换与 RETURNING 在同一段按参数顺序回放", async () => {
  const app=await testApp(); apps.push(app);
  for(let n=0;n<3;n++) {
    const key=`write-${n}`;
    expect((await run(app.db,"insert or ignore into kv(key,value) values(?,?)",key,"before")).changes).toBe(1);
    expect((await run(app.db,`insert or ignore into kv(key,value) values(?,'ignored-${n}')`,key)).changes).toBe(0);
    expect((await run(app.db,`insert or replace into kv(key,value) values(?,'replaced-${n}')`,key)).changes).toBe(1);
    expect(await all(app.db,`update kv set value=? where key=? returning key as "runId",value as "valueJson"`,JSON.stringify({n}),key)).toEqual([{runId:key,valueJson:JSON.stringify({n})}]);
    expect(await all(app.db,`delete from kv where key=? returning key as "runId"`,key)).toEqual([{runId:key}]);
  }
});
