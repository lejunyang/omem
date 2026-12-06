import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckSchema } from './sql-pg-schema.ts';

/** Only sync functions share a template. Other functions are authored in SQL. */
export function generateTriggers(root: string, schema: CheckSchema): string {
  const triggers = schema.deferred.filter(t => schema.triggers.includes(t.name));
  let sql = '-- 由 node scripts/sql-pg-schema.ts 生成；不要手改。先安装 compat.sql、baseline.sql。\nbegin;\n';
  sql += readFileSync(join(root, 'scripts/sql-pg-triggers.sql'), 'utf8');
  for (const t of triggers.filter(t => t.name.includes('_sync_'))) {
    const rowid = schema.tables.find(table => table.name === t.table)!.rowid!;
    const insert = t.name.endsWith('_insert');
    sql += `\ncreate function omem_compat.${t.name}() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.${rowid}::text;
begin
  if ${insert ? "new.sync_key = ''" : 'new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at'} then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update ${t.table} set ${insert ? 'sync_key = omem_compat.sync_key(), ' : ''}sync_updated_at = omem_compat.now_ms() where ${rowid} = new.${rowid};
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;\n`;
  }
  for (const t of triggers) {
    const event = /after (.*?) on /i.exec(t.sql)![1];
    sql += `\ncreate trigger ${t.name} after ${event} on ${t.table} for each row execute function omem_compat.${t.name}();\n`;
  }
  return sql + '\ncommit;\n';
}
