import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { findPostgres, withPostgres } from '../scripts/sql-pg-check.ts';
import { instrumentTriggerSql } from '../scripts/sql-pg-trigger-audit.ts';

const tools=findPostgres();
it.skipIf(!tools||process.platform==='win32'||process.getuid?.()===0)('测试通道记录实际条件分支和再入后的写表，回滚前能读到记录',async()=>{
  await withPostgres(tools!,async pg=>{
    for(const f of ['compat','baseline'])await pg.psql(readFileSync(`schema/postgres/${f}.sql`,'utf8'),true);
    await pg.psql(instrumentTriggerSql(readFileSync('schema/postgres/triggers.sql','utf8')),true);
    const out=await pg.psql(`begin;
      select set_config('omem_compat.diff_call','7',false);
      insert into lark_messages(message_id,chat_id,create_ms,sender_kind,resources) values('example','group-a',1000,'bot','[{"file":"example.png"}]');
      select name||' → '||target from omem_compat.trigger_audit where call_id=7 order by name;
      rollback;
      select count(*) from stored_file_refs;`,true);
    expect(out.stdout.trim().split('\n')).toEqual(['7','file_refs_lark_messages_insert → stored_file_refs','lark_messages_sync_insert → lark_messages','0']);
    expect((await pg.psql('select count(*) from omem_compat.trigger_audit',true)).stdout.trim()).toBe('0');
    expect((await pg.psql("select count(*) from pg_trigger where not tgisinternal and tgname='situation_human_insert'",true)).stdout.trim()).toBe('1');
  });
},30000);
