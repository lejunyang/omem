import type { CheckSchema } from '../../scripts/sql-pg-schema.ts';
const literal = (v: SqlValue): string => v === null ? 'null' : typeof v === 'string' ? "'" + v.replaceAll("'", "''") + "'" : typeof v === 'object' && 'blob' in v ? "x'" + v.blob + "'" : String(v);
import type { SqlValue, ValueRow } from '../../src/kernel/db/sql-values.ts';

export const AT = '2026-01-02T03:04:05.006Z';
export interface TriggerCase {
  group: string; name: string; seed: string[]; writes: string[]; tables: string[];
  checks?: Array<{ sql: string; rows: ValueRow[] }>;
  error?: string;
  difference?: string;
}
/** Required columns come from the real schema; all fixture values are invented. */
export function triggerCases(schema: CheckSchema): TriggerCase[] {
  const row = (name: string, values: Record<string, SqlValue> = {}) => {
    const table = schema.tables.find(t => t.name === name)!;
    const fields: Record<string, SqlValue> = {};
    for (const c of table.columnInfo.filter(c => (c.notnull || c.pk) && c.dflt_value === null && c.name !== table.rowid)) {
      // A JSON column (jsonb on PostgreSQL) takes a JSON value.
      fields[c.name] = /INT|REAL/i.test(c.type) ? 1 : schema.jsonColumns.some(j => j.table === name && j.column === c.name) ? '{}' : /(?:_at|^at$)/.test(c.name) ? AT : '示例';
    }
    Object.assign(fields, values);
    return `insert into ${name}(${Object.keys(fields).join(',')}) values(${Object.values(fields).map(literal).join(',')})`;
  };
  const seed = [
    row('spaces', { id: 'space-a', name: '项目 A' }), row('spaces', { id: 'space-b', name: '项目 B' }),
    row('runs', { id: 'root', kind: 'code', status: 'running' }),
    row('runs', { id: 'child', kind: 'code', parent_id: 'root', status: 'running' }),
    row('conversations', { id: 'chat-a', space_id: 'space-a' }),
    ...['item-a', 'item-b', 'item-c'].map(id => row('items', { id, space_id: 'space-a', kind: 'todo' })),
    row('sources', { id: 'source-a', space_id: 'space-a', uri: 'fixture:a', kind: 'note' }),
    row('sources', { id: 'source-b', space_id: 'space-a', uri: 'fixture:b', kind: 'note' }),
    row('digest_jobs', { id: 'job-a', space_id: 'space-a' }),
    row('reviews', { id: 'review-a', code_run_id: 'root', check_name: 'example', verdict: 'pass' }),
  ];
  const cases: TriggerCase[] = [];
  const add = (group: string, name: string, writes: string[], tables: string[], extra: Partial<TriggerCase> = {}) =>
    cases.push({ group, name, writes, tables, seed, ...extra });
  const syncValues: Record<string, Record<string, SqlValue>> = {
    archive_rules: { id: 'sync-a' }, attention_rules: { id: 'sync-a' }, asks: { id: 'sync-a', kind: 'choice' },
    chat_settings: { channel: 'example', chat_id: 'sync-a' }, code_tasks: { work_id: 'root', seq: 1, kind: 'change', state: 'pending' },
    digest_done: { job_id: 'job-a', source_id: 'source-a' }, item_checks: { item_id: 'item-a' },
    item_events: { item_id: 'item-a', kind: 'created' }, item_materials: { item_id: 'item-a', kind: 'source', ref: 'source-a' },
    item_update_proposals: { id: 'sync-a', item_id: 'item-a', source_refs: '[]' },
    lark_messages: { message_id: 'sync-a', chat_id: 'chat-a', create_ms: 1000 }, memory_recalls: { memory_id: 'memory-a' },
    profile_proposals: { id: 'sync-a', target: 'example', kind: 'change' }, review_findings: { review_id: 'review-a', severity: 'minor' },
    reviews: { id: 'sync-a', code_run_id: 'root', check_name: 'example', verdict: 'pass' },
    rule_firings: { rule_id: 'rule-a', event_key: 'event-a' },
    source_locations: { origin_space: 'space-a', source_id: 'source-a', uri: 'fixture:b' },
    source_moves: { source_id: 'source-a', from_space: 'space-a', to_space: 'space-b' },
    source_notes: { source_id: 'source-a', kind: 'note' },
    source_routes: { source_id: 'source-a', origin_space: 'space-a', mode: 'copy' },
  };
  for (const [table, values] of Object.entries(syncValues)) {
    const ins = (more: Record<string, SqlValue> = {}) => row(table, { ...values, ...more });
    const key = table === 'reviews' ? "id='sync-a'" : '1=1';
    add('同步列', `${table}：空键及 AFTER 返回`, [ins() + ' returning sync_key,sync_updated_at'], [table]);
    add('同步列', `${table}：显式键时间`, [ins({ sync_key: 'explicit-key', sync_updated_at: AT })], [table]);
    add('同步列', `${table}：更新未改时间`, [ins({ sync_key: 'explicit-key', sync_updated_at: AT }), `update ${table} set sync_key=sync_key where ${key}`], [table]);
    const second: Record<string, SqlValue> = { ...(typeof values.id === 'string' ? {id:'sync-b'} : {}),
      ...(table==='chat_settings'?{chat_id:'sync-b'}:{}), ...(table==='code_tasks'?{seq:2}:{}),
      ...(table==='digest_done'?{source_id:'source-b'}:{}), ...(table==='item_checks'?{item_id:'item-b'}:{}),
      ...(table==='item_materials'?{ref:'source-b'}:{}), ...(table==='lark_messages'?{message_id:'sync-b'}:{}),
      ...(table==='rule_firings'?{event_key:'event-b'}:{}), ...(table==='source_locations'?{uri:'fixture:c'}:{}),
      ...(table==='source_routes'?{source_id:'source-b',origin_space:'space-b'}:{}) };
    const bulk = table==='reviews'?"id in ('sync-a','sync-b')":'1=1';
    add('同步列', `${table}：同语句批量更新`, [ins(), ins(second), `update ${table} set sync_updated_at=sync_updated_at where ${bulk}`, `update ${table} set sync_updated_at=sync_updated_at where ${bulk}`], [table]);
    add('同步列', `${table}：导入已有同步键和时间`, [], [table], {seed:[...seed,ins()]});
    add('同步列', `${table}：显式时间与换键`, [ins(), `update ${table} set sync_updated_at='2099-01-01T00:00:00.000Z' where ${key}`, `update ${table} set sync_key='replacement' where ${key}`], [table]);
    add('同步列', `${table}：回滚`, ['begin', ins(), 'rollback'], [table]);
  }
  const originRows: Record<string, Record<string, SqlValue>> = {
    sources: { id: 'file-a', space_id: 'space-a', uri: 'fixture:file', kind: 'note' },
    messages: { id: 'file-a', conversation_id: 'chat-a', role: 'user' },
    lark_messages: { message_id: 'file-a', chat_id: 'chat-a', create_ms: 1000 },
    run_events: { run_id: 'root', seq: 1, type: 'image', data: '{}' },
  };
  const metadata = (origin: string, value: unknown): Record<string, SqlValue> => {
    if (origin === 'sources') return { meta: JSON.stringify({ original: value, media: [value, value, '', 42, true, null] }) };
    if (origin === 'messages') return { meta: JSON.stringify({ attachments: [{ name: value }, { name: value }, { name: 42 }, { name: true }, { name: '' }, null] }) };
    if (origin === 'lark_messages') return { resources: JSON.stringify([{ file: value }, { file: value }, { file: 42 }, { file: true }, null]) };
    return { data: JSON.stringify({ name: value }) };
  };
  for (const [table, values] of Object.entries(originRows)) {
    const ins = (value: unknown) => row(table, { ...values, ...metadata(table, value) });
    const ref = table === 'run_events' ? "run_id='root' and seq=1" : `${table === 'lark_messages' ? 'message_id' : 'id'}='file-a'`;
    const update = (value: unknown) => `update ${table} set ${Object.entries(metadata(table, value)).map(([k, v]) => `${k}=${literal(v)}`).join(',')} where ${ref}`;
    const tables = [table, 'stored_file_refs'];
    add('附件引用', `${table}：重复附件及无效标量`, [ins('example.png')], tables);
    add('附件引用', `${table}：对象数组仍按 SQLite 文本类型保留`, [ins({ b: 2, a: 1 }), update(['one', { b: 2, a: 1 }])], tables);
    add('附件引用', `${table}：空附件`, [ins('example.png'), update('')], tables);
    add('附件引用', `${table}：正文或元数据更新`, [ins('before.png'), update('after.png')], tables);
    const rename = table === 'run_events' ? 'seq=2' : `${table === 'lark_messages' ? 'message_id' : 'id'}='file-b'`;
    add('附件引用', `${table}：记录改名`, [ins('example.png'), `update ${table} set ${rename} where ${ref}`], tables);
    add('附件引用', `${table}：删除`, [ins('example.png'), `delete from ${table} where ${ref}`], tables);
    add('附件引用', `${table}：无效 JSON 标量`, [ins(42), update(true), update(null)], tables);
    if(table==='messages')add('附件引用','消息正文与角色变化',[ins('example.png'),"update messages set text='正文二' where id='file-a'","update messages set role='assistant' where id='file-a'","update messages set role='user' where id='file-a'"],tables);
    if(table==='sources')add('附件引用','原件正文与墓碑仍保留有效附件',[ins('example.png'),"update sources set text='正文二',deleted_at='2026-01-03' where id='file-a'"],tables);
    if(table==='lark_messages')add('附件引用','结构化消息来源目标变化',[ins('example.png'),"update lark_messages set source_id='source-b' where message_id='file-a'"],tables);
    if(table==='run_events')add('附件引用','事件类型与运行主键变化',[ins('example.png'),"update run_events set type='log' where run_id='root' and seq=1","update run_events set type='image',run_id='child' where run_id='root' and seq=1"],tables);
    add('附件引用', `${table}：事务回滚恢复派生表`, [ins('before.png'), 'begin', update('after.png'), `delete from ${table} where ${ref}`, 'rollback'], tables);
  }
  add('附件引用', '会话删除级联删除消息引用', [row('messages', { ...originRows.messages, ...metadata('messages', 'example.png') }), "delete from conversations where id='chat-a'"], ['messages', 'stored_file_refs']);
  add('附件引用', '运行删除级联删除事件引用', [row('run_events', { ...originRows.run_events, ...metadata('run_events', 'example.png') }), "delete from runs where id='child'"], ['run_events', 'stored_file_refs'], { seed: [...seed, row('run_events', { run_id: 'child', seq: 1, type: 'image', data: '{"name":"child.png"}' })] });
  add('附件引用', '采集标记排除原件附件', [row('sources', { ...originRows.sources, meta: '{"original":"example.png","originKey":"example","capturedBy":"example","media":["media.png"]}' })], ['sources', 'stored_file_refs']);
  for (const table of ['memories', 'pages', 'sources']) {
    const vals: Record<string, SqlValue> = table === 'memories' ? { id: 'target-a', space_id: 'space-a', kind: 'fact' } : table === 'pages' ? { id: 'target-a', space_id: 'space-a', slug: 'example' } : { id: 'target-a', space_id: 'space-a', uri: 'fixture:target', kind: 'note' };
    const ins = row(table, vals);
    add('变更记录', `${table}：指定列与无关列`, [ins, `update ${table} set ${table === 'memories' ? "content='正文二'" : "title='标题二'"} where id='target-a'`, `update ${table} set updated_at='2026-01-03' where id='target-a'`], [table, 'change_log']);
    add('变更记录', `${table}：删除`, [ins, `delete from ${table} where id='target-a'`], [table, 'change_log']);
    add('变更记录', `${table}：回滚`, [ins, 'begin', `update ${table} set ${table === 'memories' ? "status='retracted'" : "title='回滚'"} where id='target-a'`, 'rollback'], [table, 'change_log']);
  }
  add('变更记录', '原件墓碑与跨空间双事件', [row('sources', { id: 'target-a', space_id: 'space-a', uri: 'fixture:target', kind: 'note' }), "update sources set deleted_at='2026-01-03',space_id='space-b' where id='target-a'"], ['sources', 'change_log']);
  const task = row('code_tasks', { work_id: 'root', seq: 1, kind: 'change', state: 'pending' });
  for (const [name, writes] of [
    ['首次赋值', ["update code_tasks set coder_run='child'"]], ['同值', ["update code_tasks set coder_run='child'", "update code_tasks set coder_run='child'"]],
    ['换人清空及重复换回', ["update code_tasks set coder_run='child'", "update code_tasks set coder_run='root'", 'update code_tasks set coder_run=null', "update code_tasks set coder_run='child'", "update code_tasks set coder_run='root'"]],
    ['回滚', ["update code_tasks set coder_run='child'", 'begin', "update code_tasks set coder_run='root'", 'rollback']],
  ] as Array<[string, string[]]>) add('编码任务历史', name, [task, ...writes], ['code_tasks', 'code_task_run_history']);
  const grant = row('credential_run_grants', { root: 'root', requester: 'example', holder: 'example', kind: 'example', resource: 'example' });
  for (const first of ['root', 'child']) for (const status of ['done', 'failed', 'cancelled']) {
    const other = first === 'root' ? 'child' : 'root';
    add('凭据撤销', `${first}先${status}再结束另一节点`, [grant, `update runs set status='${status}' where id='${first}'`, 'select count(*) as retained from credential_run_grants', `update runs set status='done' where id='${other}'`], ['runs', 'credential_run_grants'], { checks: [{ sql: 'select count(*) as n from credential_run_grants', rows: [{ n: 0 }] }] });
  }
  add('凭据撤销', '排队子节点仍保留授权', [grant, "update runs set status='queued' where id='child'", "update runs set status='done' where id='root'"], ['runs', 'credential_run_grants'], { checks: [{ sql: 'select count(*) as n from credential_run_grants', rows: [{ n: 1 }] }] });
  add('凭据撤销', '事务回滚恢复终态与授权', [grant, "update runs set status='done' where id='root'", 'begin', "update runs set status='done' where id='child'", 'rollback'], ['runs', 'credential_run_grants'], { checks: [{ sql: 'select count(*) as n from credential_run_grants', rows: [{ n: 1 }] }] });
  add('凭据撤销', 'continueFrom 授权链', [row('runs', { id: 'continued', kind: 'code', input: '{"continueFrom":"root"}', status: 'queued' }), grant, "update runs set status='done' where id in ('root','child')", "update runs set status='cancelled' where id='continued'"], ['runs', 'credential_run_grants']);
  add('凭据撤销', '排队孙节点延迟整树撤销', [row('runs', { id: 'grandchild', kind: 'code', parent_id: 'child', status: 'queued' }), grant, "update runs set status='done' where id in ('root','child')", 'select count(*) as retained from credential_run_grants', "update runs set status='failed' where id='grandchild'"], ['runs', 'credential_run_grants'], { checks: [{ sql: 'select count(*) as n from credential_run_grants', rows: [{ n: 0 }] }] });
  add('凭据撤销', '独立树授权不受另一树终态影响', [row('runs', { id: 'other-root', kind: 'code', status: 'running' }), grant, row('credential_run_grants', { root: 'other-root', requester: 'example', holder: 'example', kind: 'example', resource: 'example' }), "update runs set status='done' where id in ('root','child')"], ['runs', 'credential_run_grants'], { checks: [{ sql: 'select root from credential_run_grants', rows: [{ root: 'other-root' }] }] });
  const mock = row('mock_sets', { id: 'mock-a', space_id: 'space-a', sites: '[{"host":"example.test"}]', scenes: '[]' });
  add('Mock 站点和版本', '激活、默认路径、切换停用与恢复', [mock, "update mock_sets set status='disabled'", "update mock_sets set status='active',sites='[{\"host\":\"other.test\",\"pathPrefix\":\"/a\"}]'"], ['mock_sets', 'mock_set_sites']);
  add('Mock 站点和版本', '站点重复沿用唯一约束错误', [mock, "update mock_sets set sites='[{\"host\":\"example.test\"},{\"host\":\"example.test\"}]'"], ['mock_sets', 'mock_set_sites'], { error: 'unique' });
  for (const versions of [Array.from({ length: 51 }, (_, n) => n + 1), [1, 10, 100, 101]]) {
    add('Mock 站点和版本', versions.length === 51 ? '51 版裁剪' : '非连续版本按水位裁剪', [mock, ...versions.map(revision => row('mock_set_revisions', { set_id: 'mock-a', revision, snapshot: '{}' }))], ['mock_set_revisions', 'mock_set_sites']);
  }
  add('Mock 站点和版本', '多集裁剪隔离和回滚', [mock, row('mock_sets', { id: 'mock-b', space_id: 'space-a', sites: '[]', scenes: '[]' }), row('mock_set_revisions', { set_id: 'mock-b', revision: 1, snapshot: '{}' }), 'begin', row('mock_set_revisions', { set_id: 'mock-b', revision: 100, snapshot: '{}' }), 'rollback'], ['mock_set_revisions', 'mock_set_sites']);
  const log = (id: string, results: string, at = AT) => row('search_log', { id, at, run_id: 'root', user_id: 'example', purpose: 'answer', query: '示例', query_hash: id, results });
  add('首次检索出现', '同引用多个空间只保留首次、日志删除', [log('log-a', '[{"ref":"src:example","space":"space-a"}]'), log('log-b', '[{"ref":"src:example","space":"space-b"}]', '2026-02-01'), "delete from search_log where id='log-a'"], ['search_log', 'search_seen']);
  add('首次检索出现', '空列表和缺空间忽略', [log('log-a', '[]'), log('log-b', '[{"ref":"src:example"}]')], ['search_log', 'search_seen']);
  add('首次检索出现', '无引用的 JSON 标量及数值布尔引用', [log('log-a', '[null,42,true,{}, {"ref":42,"space":"space-a"},{"ref":false,"space":"space-a"}]')], ['search_log','search_seen']);
  add('首次检索出现', '空字符串引用与重复结果', [log('log-a', '[{"ref":"","space":"space-a"},{"ref":"","space":"space-a"}]')], ['search_log', 'search_seen']);
  add('首次检索出现', '回滚', ['begin', log('log-a', '[{"ref":"src:example","space":"space-a"}]'), 'rollback'], ['search_log', 'search_seen']);
  add('首次检索出现', 'NULL 引用的主键契约差异', [log('log-a', '[{"space":"space-a"}]')], ['search_log', 'search_seen'], { difference: 'SQLite text 主键允许 NULL；PostgreSQL 主键禁止 NULL' });
  const contexts = [row('listen_contexts', { id: 'context-a', kind: 'situation', settings: '{"knobs":{"quietDays":2}}' }), row('listen_contexts', { id: 'context-b', kind: 'situation', settings: '{"knobs":{"quietDays":5}}' })];
  const instance = (id: string, item: string, context: string, chat: string, status = 'active') => row('situation_instances', { id, item_id: item, context_id: context, chat_id: chat, conversation_id: 'conversation-' + id, user_id: 'example', space_id: 'space-a', status, current: '{}' });
  const situationSeed = [...seed, ...contexts, instance('instance-a', 'item-a', 'context-a', 'group-a'), instance('instance-b', 'item-b', 'context-b', 'group-a'), instance('instance-c', 'item-c', 'context-a', 'group-b', 'ended')];
  for (const sender of ['owner', 'user', 'bot']) add('情况活跃期', `${sender}消息、设置不同、已结束和不同群`, [row('lark_messages', { message_id: 'message-a', chat_id: 'group-a', create_ms: 1760000000000, sender_kind: sender })], ['lark_messages', 'situation_instances'], { seed: situationSeed });
  add('情况活跃期', '乱序消息和事务回滚', [row('lark_messages', { message_id: 'message-a', chat_id: 'group-a', create_ms: 1760000000000, sender_kind: 'user' }), row('lark_messages', { message_id: 'message-b', chat_id: 'group-a', create_ms: 1750000000000, sender_kind: 'user' }), 'begin', row('lark_messages', { message_id: 'message-c', chat_id: 'group-a', create_ms: 1770000000000, sender_kind: 'user' }), 'rollback'], ['lark_messages', 'situation_instances'], { seed: situationSeed });
  const change = row('item_changes', { id: 'change-a', item_id: 'item-a', run_id: 'root', refs: '[]', summary: '', detail: '细节', risk: '', next: '下一步' });
  add('情况反馈', '空摘要仍记录、added 尾部来源和重复 added', [change, "update item_changes set added='[{\"runId\":\"root\",\"origin\":\"first\"},{\"runId\":\"child\",\"origin\":\"last\"}]'", 'update item_changes set added=added', "update item_changes set added='[]'"], ['item_changes', 'situation_feedback'], { seed: situationSeed });
  add('情况反馈', '空事件、非空事件、不同实例和结束实例', ...[[row('item_events', { item_id: 'item-a', kind: 'note', text: '' }), row('item_events', { item_id: 'item-a', kind: 'note', text: '事件 A' }), row('item_events', { item_id: 'item-b', kind: 'note', text: '事件 B' }), row('item_events', { item_id: 'item-c', kind: 'note', text: '事件 C' })], ['item_events', 'situation_feedback'], { seed: situationSeed }] as [string[], string[], Partial<TriggerCase>]);
  add('情况反馈', '没有活跃实例', [change, row('item_events', { item_id: 'item-a', kind: 'note', text: '事件' })], ['item_changes', 'item_events', 'situation_feedback']);
  add('情况反馈', '回滚', ['begin', change, row('item_events', { item_id: 'item-b', kind: 'note', text: '事件' }), 'rollback'], ['item_changes', 'item_events', 'situation_feedback'], { seed: situationSeed });
  for (const created_at of [undefined, null, AT]) add('页面创建时间', `创建时间 ${String(created_at)}、AFTER 返回与后续更新`, [row('pages', { id: 'page-a', space_id: 'space-a', slug: 'page-a', ...(created_at === undefined ? {} : { created_at }) }) + ' returning created_at', "update pages set updated_at='2026-02-01' where id='page-a'"], ['pages']);
  add('页面创建时间', '导入保留已补齐创建时间', [], ['pages'], {seed:[...seed,row('pages',{id:'import-page',space_id:'space-a',slug:'import-page',created_at:null})]});
  for (const attention_at of [null, AT, '2099-01-01T00:00:00.000Z']) add('原件关注时间', `旧时间 ${String(attention_at)}、连续变更与清空理由`, [row('sources', { id: 'attention-a', space_id: 'space-a', uri: 'fixture:attention', kind: 'note', attention_at, attention_reason: '旧理由', attention_run: 'root' }), "update sources set attention='high',attention_by='example' where id='attention-a'", "update sources set attention='low' where id='attention-a'"], ['sources']);
  add('原件关注时间', '显式时间保留理由、无变化不更新', ["update sources set attention_at='2026-01-01',attention_reason='保留',attention='high' where id='source-a'", "update sources set attention=attention where id='source-a'"], ['sources']);
  add('原件关注时间', '回滚', ['begin', "update sources set attention='high' where id='source-a'", 'rollback'], ['sources']);
  const chunk = row('chunks', { id: 1, source_id: 'source-a', space_id: 'space-a', kind: 'text' });
  for (const [name, writes] of [
    ['NULL 与内容更新', [chunk, "update chunks set text='内容二' where id=1", "update chunks set space_id='space-b' where id=1", 'delete from chunks where id=1']],
    ['插入非空、内容更新、向量更新、删除', [row('chunks', { id: 1, source_id: 'source-a', space_id: 'space-a', kind: 'text', embedding: { blob: '01020304' } }), "update chunks set text='内容二' where id=1", "update chunks set embedding=x'05060708' where id=1", 'delete from chunks where id=1']],
    ['跨空间与 NULL', [chunk, "update chunks set embedding=x'01020304' where id=1", "update chunks set space_id='space-b' where id=1", 'update chunks set embedding=null where id=1']],
    ['纯量化头转换跳过与再次更新', [chunk, "update chunks set embedding=x'01020304' where id=1", "update chunks set embedding=x'4F56380101020304' where id=1", "update chunks set embedding=x'4F56380105060708' where id=1"]],
    ['级联删除与回滚', [chunk, "update chunks set embedding=x'01020304' where id=1", 'begin', "delete from sources where id='source-a'", 'rollback']],
  ] as Array<[string, string[]]>) add('向量日志', name, writes, ['chunks', 'vector_log']);
  const line = (more: Record<string, SqlValue> = {}) => row('search_rows', { id: 1, kind: 'memory', item: 'memory-a', part: 'body', space_id: 'space-a', live: 1, at: AT, ...more });
  const packed = { embedding: { blob: '4F56380101020304' } }, set = (change: string) => `update search_rows set ${change} where id=1`;
  // 建索引时每次把这几列原样重写一遍。
  const same = set(`kind='memory',item='memory-a',space_id='space-a',live=1,at='${AT}'`);
  for (const [name, writes] of [
    ['没有向量时不记，补上、换掉、清空都记', [line(), set("kind='people'"), set("embedding=x'01020304'"), set("embedding=x'05060708'"), set('embedding=null'), 'delete from search_rows where id=1']],
    ['带着向量插入和删除，原样重写不记', [line(packed), same, set("title='标题二'"), 'delete from search_rows where id=1']],
    ['换种类、条目、空间，失效，改时间，各记一条', [line(packed), set("kind='people'"), set("item='memory-b'"), set("space_id='space-b'"), set('live=0'), set("at='2026-02-01T00:00:00.000Z'")]],
    ['回滚', [line(packed), 'begin', set('live=0'), 'rollback']],
  ] as Array<[string, string[]]>) add('检索行的向量日志', name, writes, ['search_rows', 'vector_log']);
  return cases;
}
