import { tokenize, isCode, word, identifier } from './lexer.ts';
import type { TableShape } from './index.ts';

/** Reference retargeting changes one column to one bound value. Rows that would
 * violate a unique key stay where they are; foreign-key failures still fail. */
export function updateIgnore(sql: string, tables: TableShape[], dialect: "postgres" | "mysql" = "postgres"): { sql: string; error?: string } {
  const tokens = tokenize(sql, 'postgres').tokens.filter(isCode);
  if (word(tokens[0]) !== 'update' || word(tokens[1]) !== 'or' || word(tokens[2]) !== 'ignore') return { sql };
  const table = tables.find(t => t.name === identifier(tokens[3]));
  if (!table || word(tokens[4]) !== 'set' || tokens[6]?.text !== '=' || tokens[7]?.kind !== 'parameter' || word(tokens[8]) !== 'where')
    return { sql, error: 'UPDATE OR IGNORE 仅覆盖单列参数重定向，其他写法需逐项契约' };
  const column = identifier(tokens[5]), value = dialect === "mysql" ? tokens[7].text : `(${tokens[7].text})::${table.columnTypes?.[identifier(tokens[5])] ?? 'text'}`;
  const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';
  const current = (c: string) => quote(table.name) + '.' + quote(c);
  const keys = [table.primaryKey, ...table.uniqueKeys].filter(k => k.includes(column));
  if (table.indexes?.some(i => i.unique && i.columns.some(c => c.name === null) && i.sql && tokenize(i.sql).tokens.some(t=>identifier(t)===column)))
    return { sql, error: 'UPDATE OR IGNORE 的条件/表达式唯一索引需要单独契约' };
  const guards = keys.map(key => {
    const same = key.map(c => 'kept.' + quote(c) + '=' + (c === column ? value : current(c))).join(' and ');
    const different = table.rowid ? 'kept.' + quote(table.rowid) + '<>' + current(table.rowid)
      : table.primaryKey.map(c => 'kept.' + quote(c) + '<>' + current(c)).join(' or ');
    return `not exists(select 1 from ${quote(table.name)} kept where ${same} and (${different}))`;
  });
  for (const index of table.indexes ?? []) {
    if (!index.unique || !index.partial || !index.sql || index.columns.some(c=>c.name===null)) continue;
    const ts=tokenize(index.sql).tokens;
    const where=ts.find(t=>word(t)==='where');
    if (!where) continue;
    const predicate=index.sql.slice(where.end);
    if (!index.columns.some(c=>c.name===column) && !tokenize(predicate).tokens.some(t=>identifier(t)===column)) continue;
    const qualify=(prefix:string,updated:boolean)=>tokenize(predicate).tokens.map(t=>table.columns.includes(identifier(t)) ? updated&&identifier(t)===column ? value : prefix+'.'+quote(identifier(t)) : t.text).join('');
    const same=index.columns.map(c=>'kept.'+quote(c.name!)+'='+(c.name===column?value:current(c.name!))).join(' and ');
    const different=table.rowid?'kept.'+quote(table.rowid)+'<>'+current(table.rowid):table.primaryKey.map(c=>'kept.'+quote(c)+'<>'+current(c)).join(' or ');
    guards.push(`not ((${qualify(quote(table.name),true)}) is true) or not exists(select 1 from ${quote(table.name)} kept where (${qualify('kept',false)}) is true and ${same} and (${different}))`);
  }
  const notNull = table.columnInfo?.find(c => c.name === column)?.notnull;
  if (notNull) guards.push(`${value} is not null`);
  for (const check of table.checks ?? []) {
    if (!tokenize(check, 'postgres').tokens.some(t => identifier(t) === column)) continue;
    const changed = tokenize(check, 'postgres').tokens.map(t => identifier(t) === column ? value : t.text).join('');
    guards.push(`(${changed}) is not false`);
  }
  const returning = tokens.find(t => word(t) === 'returning'), stop = returning?.start ?? sql.length;
  const prefix = sql.slice(0, tokens[1].start) + sql.slice(tokens[3].start, stop);
  return { sql: prefix + (guards.length ? ' and ' + guards.map(g=>'('+g+')').join(' and ') : '') + (returning ? ' ' : '') + sql.slice(stop) };
}
