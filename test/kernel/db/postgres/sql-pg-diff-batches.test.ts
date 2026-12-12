import { expect, it } from "vitest";
import { ruleCoverage, renderBatches, writeQuery } from "../../../../scripts/sql-pg-diff-batches.ts";
import { jsonFields, redactReportPaths, knownDifference, type DiffResult, type SegmentResult } from "../../../../scripts/sql-pg-diff.ts";
const result=(sql:string,category:DiffResult['category'],warnings:string[],location?:string):DiffResult=>({sql,category,warnings,location,rules:warnings,entry:'all',method:'all',shape:[]});
it("规则覆盖按原 SQL 去重，结果可重叠，应用与夹具分别列出",()=>{
  const reads=[result('select json_extract(x)', 'same',['json_extract'],'src/core/example.ts:1'),result('select json_extract(x)','different',['json_extract'],'src/core/example.ts:1'),result('select json_extract(y)','type-only',['json_extract'])];
  const writes:SegmentResult[]=[{...result('insert or ignore into example values(1)','same',['insert-ignore']),phase:'call',segment:0,test:'fixture'},
    {...result('select * from example','different',['insert-ignore']),phase:'table',segment:0,test:'fixture'}];
  const rows=ruleCoverage(reads,writes,[{category:'semantic',translation:{warnings:[{rule:'json_extract'}]}},{category:'translated',translation:{warnings:[{rule:'json_extract'}]}}]);
  expect(rows.find(r=>r.rule==='json_extract')).toMatchObject({points:1,reads:2,writes:0,application:1,fixtures:1,same:1,different:1,types:1,errors:0});
  expect(rows.find(r=>r.rule==='insert-ignore')).toMatchObject({reads:0,writes:1,same:1,different:0});
  const text=renderBatches([{results:writes,reads,tests:['test/example.test.ts'],snapshots:1,durationMs:1000,skipped:[]}]);
  expect(text).toContain('第三轮与第四轮');expect(text).toContain('写操作差分');expect(text).toContain('应用 SQL 与边界夹具分别计数');
  expect(writeQuery('begin immediate')).toBe(false);
  expect(writeQuery("select 'insert' from example")).toBe(false);
  expect(writeQuery('with ids as (select id from example) delete from example where id in (select id from ids)')).toBe(true);
});
it("驼峰 JSON 输出不折叠；路径脱敏保留日志行号、网址和普通文本",()=>{
  expect(jsonFields("select json_group_array(id) eligibleIds from example")).toEqual([{sqlite:'eligibleIds',postgres:'eligibleIds',native:false}]);
  expect(redactReportPaths('psql:/tmp/example/file.sql:48: ERROR')).toBe('psql:<测试路径>:48: ERROR');
  expect(redactReportPaths('C:\\Users\\example\\fixture.json')).toBe('<测试路径>');
  expect(redactReportPaths('/tmp/fixture.json')).toBe('<测试路径>');
  expect(redactReportPaths('https://example.test/a/b/c')).toBe('https://example.test/a/b/c');
});
it('目录判定只接受已审计的内部表差异，普通表丢失继续失败',()=>{
  const sql="select name from sqlite_master where type = 'table'";
  expect(knownDifference(sql,[{name:'sources'},{name:'chunks_fts_data'}],[{name:'sources'}])).toContain('spaceContent');
  expect(knownDifference(sql,[{name:'sources'},{name:'chunks_fts_data'}],[])).toBeUndefined();
});
it('按消息自然键关联的发送记录可不同rowid，普通值和消费游标的表仍严格比较',()=>{
  const sql='select "rowid","message_id","chat_id","run_id","conversation_id","purpose","bot","at" from "lark_sent"';
  const left=[{rowid:1,message_id:'m',at:'2026-12-06'}],right=[{rowid:3,message_id:'m',at:'2026-12-06'}];
  expect(knownDifference(sql,left,right)).toContain('message_id');
  expect(knownDifference(sql,left,[{...right[0],at:'2026-12-07'}])).toBeUndefined();
  expect(knownDifference('select rowid,message_id from lark_messages',left,right)).toBeUndefined();
});
it('只消费changes的kv冲突夹具允许行号差异，影响行数变化仍失败',()=>{
  const sql="insert or replace into kv(key,value) values(?,'replaced-0')";
  expect(knownDifference(sql,[{changes:1,lastInsertRowid:5}],[{changes:1,lastInsertRowid:4}])).toContain('changes');
  expect(knownDifference(sql,[{changes:1,lastInsertRowid:5}],[{changes:0,lastInsertRowid:4}])).toBeUndefined();
});
