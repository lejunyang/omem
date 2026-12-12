import { tokenize, isCode, word, identifier } from '../src/kernel/db/sql-dialect/lexer.ts';

/** Test-only instrumentation. Shipped SQL has no audit writes or settings. */
export function instrumentTriggerSql(sql: string): string {
  const helper = `create table omem_compat.trigger_audit(call_id integer, name text, target text);
create index trigger_audit_call on omem_compat.trigger_audit(call_id);
create function omem_compat.record_trigger(name_arg text, target_arg text) returns void language sql as $$
  insert into omem_compat.trigger_audit values(nullif(current_setting('omem_compat.diff_call',true),'')::integer,name_arg,target_arg)
$$;\n`;
  return helper + sql.replace(/(create function omem_compat\.(\w+)\(\) returns trigger[\s\S]*?as \$\$)([\s\S]*?)(end \$\$;)/g, (_all, header: string, name: string, body: string, end: string) => {
    const targets = [...new Set(tokenize(body).tokens.filter(isCode).flatMap((t, n, ts) =>
      word(t) === 'into' || word(t) === 'update' ? [identifier(ts[n + 1])] : word(t) === 'delete' && word(ts[n + 1]) === 'from' ? [identifier(ts[n + 2])] : []))];
    const audit = targets.map(target => `perform omem_compat.record_trigger('${name}','${target}');`).join('\n');
    // Conditional functions log only after their predicate; sync functions log
    // after the reentry check, immediately before the actual UPDATE.
    if (name.includes('_sync_')) body = body.replace(/(    update )/, audit + '\n$1');
    else if (/\n  if /.test(body)) body = body.replace(/( then\n)/, '$1' + audit + '\n');
    else body = body.replace(/(\nbegin\n)/, '$1' + audit + '\n');
    return header + body + end;
  });
}
