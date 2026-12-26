import { expect, it } from 'vitest';
import { readFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { all, exec, openDb, sqliteFunction, type Db } from '../../../../src/core/db.ts';
import { encodeValue, compareRows, type ValueRow } from '../../../../src/kernel/db/sql-values.ts';
import { translate } from '../../../../src/kernel/db/sql-dialect/index.ts';
import { findPostgres, withPostgres, type PgInstance } from '../../../../scripts/sql-pg-check.ts';
import { inspectSchema, quoteName, type CheckSchema } from '../../../../scripts/sql-pg-schema.ts';
import { importSnapshot, parsePgRows, syncDefaultColumns, affectedTables } from '../../../../scripts/sql-pg-diff.ts';
import { triggerValueComparison, derivedIdentityRows } from '../../../../scripts/sql-pg-trigger-values.ts';
import { triggerCases } from '../../../fixtures/sql-pg-triggers.fixture.ts';
import { sqliteErrorKind } from '../../../../src/kernel/db/sql-record.ts';

const tools = findPostgres();
const skip = !tools || process.getuid?.() === 0;
const values = (rows: Record<string, unknown>[]): ValueRow[] => rows.map(row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, encodeValue(v)])));
async function pgRows(pg: PgInstance, sql: string): Promise<ValueRow[]> {
  const r = await pg.psql(`select coalesce(json_agg(row_to_json(t.*)),'[]'::json) from (${sql}) t`, true);
  return parsePgRows(r.stdout.trim());
}
const identityKeys: Record<string, string[]> = {
  ask_vectors: ['target_type', 'target_id', 'ask'], code_task_run_history: ['work_id', 'seq', 'run_id'],
  mock_set_sites: ['set_id', 'host_pattern', 'path_prefix'], search_seen: ['ref'],
  change_log: [], situation_feedback: [], vector_log: [],
};

it.skipIf(skip)('关注时间在连续同事务写入中严格增加，未来旧值精确加毫秒，显式时间保留', async () => {
  const db = openDb(':memory:');
  try {
    await withPostgres(tools!, async pg => {
      for (const f of ['compat', 'baseline', 'triggers']) await pg.psql(readFileSync(`schema/postgres/${f}.sql`, 'utf8'), true);
      const seed = "insert into spaces(id,name,created_at,updated_at) values('time-space','项目 A','2026-01-01','2026-01-01');insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at,attention_at,attention_reason,attention_run) values('time-source','time-space','note','fixture:time','标题','','','2026-01-01','2026-01-01','2099-01-01T00:00:00.000Z','旧理由','old-run')";
      await exec(db, seed);
      await pg.psql(seed, true);
      const queries: string[] = [];
      for (const attention of ['high', 'low', 'high']) {
        const sql = `update sources set attention='${attention}' where id='time-source'`;
        await exec(db, sql);
        queries.push(sql + ";select attention_at,attention_reason,attention_run from sources where id='time-source';");
      }
      const out = await pg.psql('begin;' + queries.join('\n') + 'commit;', true);
      expect(out.stdout.trim().split('\n')).toEqual([1, 2, 3].map(n => `2099-01-01T00:00:00.00${n}Z||`));
      expect(await all(db, "select attention_at,attention_reason,attention_run from sources where id='time-source'")).toEqual([{ attention_at: '2099-01-01T00:00:00.003Z', attention_reason: '', attention_run: null }]);
    });
  } finally { db.close(); }
}, 30000);

it('易变列只接受格式、唯一性和时间范围正确的值，显式值仍严格比较', () => {
  const columns = new Set(['sync_key', 'sync_updated_at']);
  const window = { start: Date.parse('2026-01-01'), end: Date.parse('2026-01-02') };
  const left = [{ sync_key: 'a'.repeat(32), sync_updated_at: '2026-01-01T00:00:00.001Z' }];
  expect(triggerValueComparison(left, [{ sync_key: 'b'.repeat(32), sync_updated_at: '2026-01-01T00:00:00.002Z' }], columns, window, false).category).toBe('same');
  expect(triggerValueComparison(left, [{ sync_key: 'broken', sync_updated_at: '2026-01-01T00:00:00.002Z' }], columns, window, false).category).toBe('different');
  expect(triggerValueComparison(left, [{ sync_key: 'b'.repeat(32), sync_updated_at: '2027-01-01T00:00:00.002Z' }], columns, window, false).category).toBe('different');
  expect(triggerValueComparison([{ sync_key: 'explicit' }], [{ sync_key: 'changed' }], columns, window, false).category).toBe('different');
  const ledger = new Map<string, string>();
  triggerValueComparison(left, [{ sync_key: 'b'.repeat(32), sync_updated_at: '2026-01-01T00:00:00.002Z' }], columns, window, false, ledger);
  expect(triggerValueComparison(left, [{ sync_key: 'c'.repeat(32), sync_updated_at: '2026-01-01T00:00:00.003Z' }], columns, window, false, ledger).category).toBe('different');
  expect(triggerValueComparison([{id:1,sync_key:'a'.repeat(32)},{id:2,sync_key:'c'.repeat(32)}], [{id:1,sync_key:'b'.repeat(32)},{id:2,sync_key:'b'.repeat(32)}], columns, window, false).category).toBe('different');
  const imported = new Map([['a'.repeat(32),'c'.repeat(32)],['b'.repeat(32),'d'.repeat(32)]]);
  expect(triggerValueComparison([{id:1,sync_key:'a'.repeat(32)},{id:2,sync_key:'b'.repeat(32)}], [{id:1,sync_key:'d'.repeat(32)},{id:2,sync_key:'c'.repeat(32)}], columns, window, false, imported).category).toBe('different');
  const large = [{id:{bigint:'9007199254740993'},sync_key:'a'.repeat(32)},{id:{bigint:'9007199254740994'},sync_key:'b'.repeat(32)}];
  expect(triggerValueComparison(large, [{id:{bigint:'9007199254740994'},sync_key:'d'.repeat(32)},{id:{bigint:'9007199254740993'},sync_key:'c'.repeat(32)}], columns, window, false, new Map([['a'.repeat(32),'c'.repeat(32)],['b'.repeat(32),'d'.repeat(32)]])).category).toBe('same');
  expect(triggerValueComparison([{question:'A',sync_key:'a'.repeat(32)},{question:'B',sync_key:'b'.repeat(32)}], [{question:'A',sync_key:'d'.repeat(32)},{question:'B',sync_key:'c'.repeat(32)}], columns, window, false, new Map([['a'.repeat(32),'c'.repeat(32)],['b'.repeat(32),'d'.repeat(32)]])).category).toBe('different');
  const natural = [{message_id:'A',rowid:1,sync_key:'a'.repeat(32)},{message_id:'B',rowid:2,sync_key:'b'.repeat(32)}];
  const moved = [{message_id:'B',rowid:4,sync_key:'d'.repeat(32)},{message_id:'A',rowid:3,sync_key:'c'.repeat(32)}];
  const mapping = new Map([['a'.repeat(32),'c'.repeat(32)],['b'.repeat(32),'d'.repeat(32)]]);
  const compared = triggerValueComparison(natural,moved,columns,window,false,mapping,['message_id']);
  expect(compared.category).toBe('different'); // Actual rowid differences remain visible.
  expect(compared.errors).toEqual([]);
  expect(triggerValueComparison(natural,[{...moved[0],sync_key:'c'.repeat(32)},{...moved[1],sync_key:'d'.repeat(32)}],columns,window,false,mapping,['message_id']).errors).toContain('sync_key 对应关系变化或重复');
});

it.skipIf(skip)('再入仅跳过当前触发器当前行；其他触发器、其他行和回滚后的写仍执行', async () => {
  await withPostgres(tools!, async pg => {
    for (const f of ['compat', 'baseline', 'triggers']) await pg.psql(readFileSync(`schema/postgres/${f}.sql`, 'utf8'), true);
    await pg.psql(`set statement_timeout='3s';
      create or replace function omem_compat.now_ms() returns text language sql stable as $$select '2026-01-01T00:00:00.001Z'::text$$;
      insert into archive_rules(id,body,sync_key,sync_updated_at) values('a','"before"','explicit-a','2026-01-01T00:00:00.001Z'),('b','"before"','explicit-b','2026-01-01');
      create table cascade_probe(id text);
      create function omem_compat.cascade_probe() returns trigger language plpgsql as $$begin
        insert into cascade_probe values(new.id);
        if new.id='a' then
          update archive_rules set body='"cascade"' where id='b';
        end if;
        return null;
      end$$;
      create trigger z_cascade after update of sync_updated_at on archive_rules for each row execute function omem_compat.cascade_probe();
      begin;
      update archive_rules set body='"cascade"' where id='a';
      rollback;
      update archive_rules set body='"cascade"' where id='a';`, true);
    expect((await pg.psql("select count(*) from archive_rules where sync_updated_at like '%T%Z'", true)).stdout.trim()).toBe('2');
    expect((await pg.psql('select string_agg(id,\',\' order by id) from cascade_probe', true)).stdout.trim()).toBe('a,b');
    expect((await pg.psql("select coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]')", true)).stdout.trim()).toBe('[]');
  });
  const db = openDb(':memory:');
  try {
    expect((await all(db, 'pragma recursive_triggers'))[0].recursive_triggers).toBe(0);
    // The current SQLite switch suppresses the same trigger while it is active.
    // Enabling recursion makes equal-millisecond self-updates recurse forever.
    await exec(db, `insert into archive_rules(id,body,sync_key,sync_updated_at) values('a','"before"','explicit','2026-01-01'),('b','"before"','explicit-b','2026-01-01');
      create trigger cascade_probe after update of sync_updated_at on archive_rules when new.id='a' begin
        update archive_rules set body='"cascade"' where id='b';
      end;
      update archive_rules set body='"after"' where id='a';`);
    expect(await all(db, "select sync_updated_at from archive_rules where id='b'")).toEqual([{ sync_updated_at: '2026-01-01' }]);
    sqliteFunction(db, 'strftime', {varargs:true}, () => '2026-01-01T00:00:00.001Z');
    await exec(db, "update archive_rules set sync_updated_at='2026-01-01T00:00:00.001Z';pragma recursive_triggers=on");
    await expect(() => exec(db, `update archive_rules set body='"after"'`)).rejects.toThrow(/recursion/i);
  } finally { db.close(); }
}, 30000);

it.skipIf(skip)('13 组契约同输入双库执行：主表、派生表、返回、约束、回滚和递归视图', async () => {
  let dir = '', pid = 0;
  await withPostgres(tools!, async pg => {
    dir = pg.dir; pid = pg.pid;
    for (const file of ['compat', 'baseline', 'triggers']) await pg.psql(readFileSync(`schema/postgres/${file}.sql`, 'utf8'), true);
    const fresh = openDb(':memory:'); const schema = await inspectSchema(fresh); fresh.close();
    const cases = triggerCases(schema);
    expect(new Set(cases.map(c => c.group)).size).toBe(13);
    for (const [index, c] of cases.entries()) {
      if (!index || cases[index-1].group !== c.group) console.log('开始契约组：' + c.group);
      const db = openDb(':memory:');
      const folder = join(pg.dir, 'contract-' + index); mkdirSync(folder);
      try {
        for (const sql of c.seed) await exec(db, sql);
        await importSnapshot(pg, db, schema, folder, new Set(schema.tables.filter(t => t.virtual).map(t => t.name)));
        const start = Date.now() - 5;
        let leftError: string | undefined, rightError: string | undefined;
        let script = '';
        const returned: Array<{id:number; rows:ValueRow[]}> = [];
        for (const [id, sql] of c.writes.entries()) {
          const t = translate(sql, 'postgres', { tables: schema.tables });
          t.sql = t.sql.replace(/\bx'([0-9a-f]*)'/gi, (_, hex: string) => `decode('${hex}','hex')`);
          const returning = /\breturning\b/i.test(sql) || /^select/i.test(sql);
          let expected: ValueRow[] = [];
          try { if (returning) expected = values(await all(db, sql)); else await exec(db, sql); }
          catch (e) { leftError = sqliteErrorKind(e); }
          if (/as retained/.test(sql)) expect(expected, c.name + ' 活动节点保留授权').toEqual([{ retained: 1 }]);
          script += `\\echo CONTRACT_${id}\n` + (returning ? `with t as (${t.sql}) select coalesce(json_agg(t),'[]'::json) from t;` : t.sql + ';') + '\n';
          if (returning) returned.push({id,rows:expected});
        }
        const output = await pg.psql(script);
        if (output.stderr.includes('ERROR:')) rightError = /duplicate key/.test(output.stderr) ? 'unique' : /null value/.test(output.stderr) ? 'not-null' : output.stderr;
        for (const r of returned) {
          const json = output.stdout.split(`CONTRACT_${r.id}\n`)[1]?.split('CONTRACT_')[0].trim();
          if (!rightError) expect(compareRows(r.rows, parsePgRows(json!), false), `${c.group} / ${c.name} RETURNING`).toBe('same');
        }
        if (c.difference) {
          expect(leftError, c.name).toBeUndefined(); expect(rightError, c.name).toBe('not-null');
          await pg.psql('rollback');
          continue;
        }
        expect(rightError, `${c.group} / ${c.name}`).toBe(leftError);
        expect(leftError, `${c.group} / ${c.name} 错误契约`).toBe(c.error);
        const end = Date.now() + 5;
        for (const table of [...affectedTables(schema, c.tables)].filter(n => schema.tables.some(t => t.name === n && !t.virtual))) await compareState(db, pg, schema, table, start, end, `${c.group} / ${c.name}`);
        if (c.group === '凭据撤销') {
          const sql = 'select id,status,root from credential_task_runs';
          expect(compareRows(values(await all(db, sql)), await pgRows(pg, sql), false), c.name + ' 递归视图').toBe('same');
        }
        for (const check of c.checks ?? []) {
          expect(compareRows(values(await all(db, check.sql)), check.rows, false), c.name + ' SQLite 不变量').toBe('same');
          expect(compareRows(await pgRows(pg, translate(check.sql, 'postgres', { tables: schema.tables }).sql), check.rows, false), c.name + ' PG 不变量').not.toBe('different');
        }
        await pg.psql('rollback');
      } finally { db.close(); rmSync(folder, { recursive: true, force: true }); }
    }
    console.log('触发器契约夹具：' + JSON.stringify(Object.fromEntries([...new Set(cases.map(c => c.group))].map(g => [g, cases.filter(c => c.group === g).length]))));
  });
  expect(existsSync(dir)).toBe(false);
  expect(() => process.kill(pid, 0)).toThrow();
// Each of the ~250 cases truncates all tables; on Windows that file churn alone takes ~7 s per case.
}, process.platform === 'win32' ? 3_600_000 : 600000);

async function compareState(db: Db, pg: PgInstance, schema: CheckSchema, name: string, start: number, end: number, label: string) {
  const table = schema.tables.find(t => t.name === name)!;
  const columns = table.rowid === 'rowid' && !table.columns.includes('rowid') ? ['rowid', ...table.columns] : table.columns;
  const sql = `select ${columns.map(quoteName).join(',')} from ${quoteName(name)}`;
  let left = values(await all(db, sql)), right = await pgRows(pg, sql);
  right = right.map(row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, table.columnInfo.some(c => c.name === k && /blob/i.test(c.type)) && typeof v === 'string' ? { blob: v.slice(2) } : v])));
  const identity = table.rowid!;
  if (identityKeys[name] && identity) {
    const a = derivedIdentityRows(left, identity, identityKeys[name]), b = derivedIdentityRows(right, identity, identityKeys[name]);
    expect(a.valid && b.valid, label + ' ' + name + ' identity').toBe(true); left = a.rows; right = b.rows;
  }
  const volatile = syncDefaultColumns(schema, name);
  if (name === 'change_log') volatile.add('at');
  const compared = triggerValueComparison(left, right, volatile, { start, end }, ['change_log', 'vector_log', 'situation_feedback'].includes(name));
  expect(compared.errors, label + ' ' + name).toEqual([]);
  expect(compared.category, label + ' ' + name + ' ' + JSON.stringify({ left, right })).not.toBe('different');
}
