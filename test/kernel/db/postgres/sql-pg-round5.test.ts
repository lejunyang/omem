import { seqEach } from "../../../../src/core/seq.ts";
import { expect, it, describe } from 'vitest';
import { readFileSync } from 'node:fs';
import { all, exec, openSqliteFile } from '../../../../src/core/db.ts';
import { recursiveTerms } from '../../../../src/kernel/db/sql-dialect/recursive.ts';
import { translate } from '../../../../src/kernel/db/sql-dialect/index.ts';
import { inspectSchema } from '../../../../scripts/sql-pg-schema.ts';
import { findPostgres, withPostgres, installSchema } from '../../../../scripts/sql-pg-check.ts';
import { replayBatch, compareRows } from '../../../../scripts/sql-pg-diff.ts';
import type { ValueRow } from '../../../../src/kernel/db/sql-values.ts';

it('递归种子分组且两种边走有索引的关联查询，预算放在物化入口', () => {
  const sql = recursiveTerms('with recursive t(id) as (select 1 union select 2 union select n.id from t cross join nodes n on n.parent=t.id where n.id>0 union select n.id from t cross join nodes n on n.retry=t.id limit 9) select * from t');
  expect(sql).toContain('(select 1  union  select 2 ) union select edge.*');
  expect(sql).toContain('cross join lateral');
  expect(sql).toContain('where n.parent="t__walk".id and n.id>0');
  expect(sql).toContain('as materialized (select * from "t__walk" limit 9)');
});

const tools = findPostgres();
describe.skipIf(!tools || process.getuid?.() === 0)('第五轮真实 PG 兼容复验', () => {
  it('递归环、重复边、多种种子和节点预算与 SQLite 同结果', async () => {
    const db = openSqliteFile(':memory:');
    try {
      const ddl = 'create table nodes(id integer primary key,parent integer,retry integer);create index nodes_parent on nodes(parent);create index nodes_retry on nodes(retry)';
      await exec(db, ddl + ';insert into nodes values(1,3,null),(2,1,1),(3,null,2),(4,2,null)');
      await withPostgres(tools!, async pg => {
        await pg.psql(ddl + ';insert into nodes values(1,3,null),(2,1,1),(3,null,2),(4,2,null)', true);
        for (const budget of [3, 9]) {
          const original = `with recursive t(id) as (select 1 union select 2 union select n.id from t cross join nodes n on n.parent=t.id union select n.id from t cross join nodes n on n.retry=t.id limit ${budget}) select * from t`;
          const actual = await replayBatch(pg, [{ sql: recursiveTerms(original), params: [] }]);
          expect(actual[0].error).toBeUndefined();
          expect(compareRows(await all(db, original) as ValueRow[], actual[0].rows!, false)).toBe('same');
        }
      });
    } finally { db.close(); }
  });
  it('布尔 COALESCE、JSON 整数真值和 IS NOT 子查询保持 NULL 边界', async () => {
    const sqls = [
      'select coalesce(1 in (1),0) as n',
      "select 1 as n where 1 and coalesce(json_extract('{\"wake\":true}','$.wake'),0)",
      "select 1 as n where json_valid('{}')",
      "select 'a' is not (select null) as n",
      "select substr('conversation:abc',14) as n where substr('conversation:abc',14)='abc' and 1",
      "select json_extract('{\"input\":2,\"output\":3}','$.input')+json_extract('{\"input\":2,\"output\":3}','$.output') as n",
    ];
    const db = openSqliteFile(':memory:');
    try {
      await withPostgres(tools!, async pg => {
        await pg.psql(readFileSync('src/kernel/db/sql-dialect/compat.sql', 'utf8'), true);
        const actual = await replayBatch(pg, sqls.map(sql => ({ sql: translate(sql, 'postgres').sql, params: [] })));
        await seqEach(actual, async (r, i) => {
          expect(r.error, sqls[i]).toBeUndefined();
          expect(compareRows(await all(db, sqls[i]) as ValueRow[], r.rows!, false)).not.toBe('different');
        });
      });
    } finally { db.close(); }
  });
  it('儒略日使用毫秒整数转双精度，耗时差严格相同', async () => {
    const db = openSqliteFile(':memory:');
    const sqls = [120, 240, 360].map(seconds => `select (julianday('2026-12-06T00:00:00Z','+${seconds} seconds')-julianday('2026-12-06T00:00:00Z'))*86400000 as ms`);
    sqls.push("select julianday('2026-12-06T00:00:00.1236Z') as day");
    try {
      await withPostgres(tools!, async pg => {
        await pg.psql(readFileSync('src/kernel/db/sql-dialect/compat.sql', 'utf8'), true);
        const actual = await replayBatch(pg, sqls.map(sql => ({ sql: translate(sql, 'postgres').sql, params: [] })));
        await seqEach(actual, async (r, i) => {
          expect(r.error, sqls[i]).toBeUndefined();
          expect(compareRows(await all(db, sqls[i]) as ValueRow[], r.rows!, false)).toBe('same');
        });
      });
    } finally { db.close(); }
  });
  it('递归 VALUES 批量插入保留中文标题和正文', async () => {
    const db = openSqliteFile(':memory:');
    const ddl = 'create table runs(id text primary key,title text,input text)';
    const sql = "with recursive n(i) as (values(1) union all select i+1 from n where i<4) insert into runs select 'past-'||i,'旧运行','{}' from n returning id,title,input";
    try {
      await exec(db, ddl);
      await withPostgres(tools!, async pg => {
        await pg.psql(ddl, true);
        const out = await pg.psql(`with inserted as (${translate(sql, 'postgres').sql}) select json_agg(inserted) from inserted`, true);
        const actual = [{ rows: JSON.parse(out.stdout.trim()), error: undefined }];
        expect(actual[0].error).toBeUndefined();
        expect(compareRows(await all(db, sql) as ValueRow[], actual[0].rows!, false)).toBe('same');
      });
    } finally { db.close(); }
  });
  it('单列 UPDATE OR IGNORE 保留冲突行，NULL/CHECK 忽略，外键仍报错', async () => {
    const db = openSqliteFile(':memory:');
    try {
      await exec(db, "create table sources(id text primary key);insert into sources values('old'),('new');create table refs(id integer primary key,source_id text not null references sources(id) check(length(source_id)>0),kind text);create unique index refs_active on refs(source_id,kind) where kind is not null;insert into refs values(1,'old','a'),(2,'new','a'),(3,'old','b')");
      const schema = await inspectSchema(db), sql = "update or ignore refs set source_id=? where source_id=? returning id,source_id,kind";
      const t = translate(sql, 'postgres', { tables: schema.tables });
      expect(t.unsupported).toEqual([]);
      expect(t.sql).toContain('not exists');
      await withPostgres(tools!, async pg => {
        await installSchema(pg, schema.objects);
        await pg.psql("insert into sources values('old'),('new');insert into refs values(1,'old','a'),(2,'new','a'),(3,'old','b')", true);
        for (const to of ['', null, 'new']) {
          const expected = await all(db, sql, to, 'old');
          const query = `with t as (${t.sql}) select * from t`;
          const out = await pg.psql(`prepare update_refs as with t as (${t.sql}) select coalesce(json_agg(t),'[]') from t; execute update_refs(${to === null ? 'null' : "'" + to + "'"},'old'); deallocate update_refs;`, true);
          const result = [{ rows: JSON.parse(out.stdout.trim()), error: undefined }];
          expect(result[0].error).toBeUndefined();
          expect(compareRows(expected as ValueRow[], result[0].rows!, false)).toBe('same');
        }
        await expect(()=>all(db,sql,'gone','old')).rejects.toThrow();
        const failed=await pg.psql(`prepare update_refs as ${t.sql}; execute update_refs('gone','old'); deallocate update_refs;`);
        expect(failed.stderr).toContain('foreign key');
      });
    } finally { db.close(); }
  });
});
