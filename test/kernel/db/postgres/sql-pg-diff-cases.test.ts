import { afterEach, expect, it } from "vitest";
import { all, run } from "../../../../src/core/db.ts";
import { testApp } from "../../../helpers.ts";
import type { App } from "../../../../src/core/app.ts";
const apps: App[]=[];
afterEach(async()=>{for(const app of apps.splice(0))app.db.close();await new Promise<void>(resolve=>setImmediate(resolve));});
it("JSON 数字/数字文本/布尔/NULL 的读边界与空聚合",async ()=>{
  const app=await testApp();apps.push(app);
  for(const [n,value] of [1,"1",true,null,0,"0"].entries())await run(app.db,"insert into kv(key,value) values(?,?)",`diff-${n}`,JSON.stringify({n:value}));
  expect(await all(app.db,"select key from kv where key like 'diff-%' and json_extract(value,'$.n')>0 order by key")).toEqual([{key:"diff-0"},{key:"diff-1"},{key:"diff-2"},{key:"diff-5"}]);
  expect(await all(app.db,"select json_group_array(json_extract(value,'$.n')) values_json from (select value from kv where key like 'diff-%' order by key)")).toEqual([{values_json:'[1,"1",1,null,0,"0"]'}]);
  expect(await all(app.db,"select json_group_array(value) values_json from kv where key='diff-missing'")).toEqual([{values_json:'[]'}]);
  expect(await all(app.db,"select key,value,type,atom from json_each(?)",'[1,"1",true,null]')).toHaveLength(4);
});
