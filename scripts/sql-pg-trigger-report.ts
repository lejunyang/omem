import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { diffDecision, derivedTables, redactReportPaths, type DiffResult, type SegmentResult } from './sql-pg-diff.ts';
import { openDb } from '../src/core/db.ts';
import { inspectSchema } from './sql-pg-schema.ts';
import { writeQuery, type BatchResult } from './sql-pg-diff-batches.ts';
import { TRIGGER_VALUE_RULES } from './sql-pg-trigger-values.ts';
const hash = (sql: string) => createHash('sha256').update(sql).digest('hex').slice(0, 12);
const cells = (text: string) => redactReportPaths(text).replaceAll('|', '\\|').replace(/\r\n|\r|\n/g, '<br>');
function decision(r: DiffResult) {
  if (/sqlite_(?:master|schema).*type\s*=\s*'trigger'/i.test(r.sql)) return {
    kind: 'SQLite 副本目录边界', cause: 'prepareData 的文件副本准备读取同步触发器清单；catalogue 适配只列 pg_class 的表、视图和索引，未列 pg_trigger，所以录制读到 40 个名字、PG 返回 0 个',
    action: 'prepareData 保持 SQLite 文件复制入口；正式 PG 初始化走基线及关闭/恢复触发器的导入。此目录调用继续单列，后续按函数标明 SQLite 专用上下文',
  };
  if (/\bchunks\b/i.test(r.sql) && r.changedColumns?.some(c => ['id','lastInsertRowid'].includes(c))) return {
    kind: '差分生成 id 对应', cause: '原件重建先删片段再插；SQLite 可复用删除后的整数主键，PG 保持序列水位。录制里的后续参数继续使用 SQLite 编号，因此同一片段在两库的 id 不同',
    action: r.method==='run' ? '插入仍返回本库实际行号；差分按 source_id/ord 建立两库片段对应，再换算后续 id 绑定。当前保留行号差异和序列下界验收' : '后续片段读取及段后状态沿用插入时建立的 source_id/ord 对应；主键字面差异继续报告，正文、路径、行范围和向量字节保持严格比较',
  };
  if (/\bitem_materials\b/i.test(r.sql) && r.changedColumns?.includes('id')) return {
    kind: '差分生成 id 对应', cause: '材料关联重插后 SQLite 复用 id、PG 分配新 id；本轮新增的同步键/时间列为两库独立生成，格式、唯一性及时间窗检查无错误，剩余差异是 id',
    action: '按 item_id/kind/ref 建立关联记录对应，换算后续 id 消费；当前保留 id 差异，标签、meta、操作者和创建时间继续严格比较',
  };
  if (/\bprofile_proposals\b/i.test(r.sql) && r.changedColumns?.includes('rowid')) return {
    kind: '已知自增水位与投影变化', cause: '同标题提案的 ON CONFLICT UPDATE 消耗 PG 候选行号，SQLite 不消耗；三条提案的 rowid 为 1/2/3 与 1/3/4。旧投影按业务不消费 rowid 单列，新投影同时含独立生成的同步列，先按完整原始投影报不同；同步列契约通过后只剩 rowid',
    action: '业务按提案 id 定位，列表按 created_at 排序，保留既有不消费 rowid 的判定依据；本轮仍列完整投影差异和序列下界，提案正文及状态严格比较。依据 src/kernel/proposals/proposals.ts:48、src/context/profiles/profiles.ts:31',
  };
  if (/\blark_messages\b/i.test(r.sql) && r.changedColumns?.includes('rowid')) return {
    kind: '消息游标行号对应', cause: 'message_id 冲突更新消耗 PG 候选 rowid，后续消息分配值与 SQLite 不同；旧投影已有 rowid 差异，新投影增加同步列。同步键按 message_id 配对，隐藏 rowid 的不同仍严格报告',
    action: '保留 rowid 下界与单调分配；正式迁入保留原 rowid、对齐序列，跨库差分按 message_id 换算游标。doc-links 的增量扫描及 situations 的起始水位需带游标夹具复验，不能按未消费行号忽略。依据 src/adapters/channels/lark/messages/lark-messages.ts:256、src/context/sources/links/doc-links.ts:34、src/loops/situations/watch.ts:107',
  };
  if (/\bsource_locations\b/i.test(r.sql) && r.changedColumns?.includes('rowid')) return {
    kind: '已知定位表水位与投影变化', cause: 'INSERT OR IGNORE 的冲突候选消耗 PG 序列；SQLite 的后续 rowid 可更小。旧投影按业务不消费自身 rowid 单列，新完整投影同时增加同步列；按 origin_space/uri 配对后只剩 rowid',
    action: '定位与同步继续按 origin_space/uri、source_id，保留完整原始投影差异及序列契约；正式差分以自然键建立记录对应。依据 src/context/sources/intake/archive.ts:189、src/kernel/peers/pull-data.ts:77',
  };
  if (/\bsource_routes\b/i.test(r.sql) && r.changedColumns?.includes('rowid')) return {
    kind: '已知路由表水位与投影变化', cause: '同 source_id 的冲突忽略或更新消耗 PG 候选 rowid；旧投影按不消费自身 rowid 单列，新完整投影增加同步列。同步键按 source_id 配对，路由普通列相同',
    action: '路由及同步按 source_id 定位；保留完整原始投影差异和序列下界，模式、原因与决策字段保持严格比较。依据 src/context/sources/store.ts:188、src/context/sources/intake/archive.ts:187、src/kernel/peers/pull-data.ts:76',
  };
  return diffDecision(r);
}
export function renderTriggerComparison(before: BatchResult[], after: BatchResult[], wall?: { before: number; after: number; replayed?: number }, derived: string[] = []): string {
  const read = (bs: BatchResult[]) => bs.flatMap(b => b.reads);
  const calls = (bs: BatchResult[]) => bs.flatMap(b => b.results).filter(r => r.phase === 'call');
  const inside = (rs: DiffResult[]) => rs.filter(r => r.category !== 'out-of-scope');
  const cats = ['same', 'type-only', 'known-unneeded', 'different', 'pg-error', 'out-of-scope'];
  const lines = ['# PostgreSQL 触发器 A、B 期差分', '', '2026-12-06；临时 PostgreSQL 16.16。只使用虚构测试数据，六批各两个 worker、批间停 3 秒。修改前后使用相同的模块测试清单，分别录制；测试运行生成的绑定值会变化，调用数按实际结果报告。', '',
    ...(wall?.replayed ? ['完整六批跑过以后，修正生成键按表主键配对，再复验第六批。修改后统计采用前五批及第六批的复验结果，完整六批墙钟与额外复验时间分别列出。', ''] : []),
    '| 口径 | 修改前 | 修改后 |', '| --- | ---: | ---: |',
    `| 文件 / 段 | ${before.reduce((n,b)=>n+b.tests.length,0)} / ${before.reduce((n,b)=>n+b.snapshots,0)} | ${after.reduce((n,b)=>n+b.tests.length,0)} / ${after.reduce((n,b)=>n+b.snapshots,0)} |`,
    `| 子批次录制及回放秒 | ${(before.reduce((n,b)=>n+b.durationMs,0)/1000).toFixed(1)} | ${(after.reduce((n,b)=>n+b.durationMs,0)/1000).toFixed(1)} |`,
    ...(wall ? [`| 脚本总墙钟秒（含批间暂停） | ${(wall.before/1000).toFixed(1)} | ${(wall.after/1000).toFixed(1)} |`] : []),
    ...(wall?.replayed ? [`| 第六批额外复验秒 | — | ${(wall.replayed/1000).toFixed(1)} |`] : []),
    `| 终态读范围内调用 | ${inside(read(before)).length} | ${inside(read(after)).length} |`,
    `| 按序全部范围内调用 | ${inside(calls(before)).length} | ${inside(calls(after)).length} |`,
    `| 写 DML 范围内调用 | ${inside(calls(before).filter(r=>writeQuery(r.sql))).length} | ${inside(calls(after).filter(r=>writeQuery(r.sql))).length} |`, '',
    '| 阶段 / 类别 | 修改前 | 修改后 | 修改后不同 SQL |', '| --- | ---: | ---: | ---: |'];
  for (const phase of ['read', 'call', 'table', 'sequence']) for (const category of cats) {
    const select = (bs:BatchResult[]) => phase === 'read' ? read(bs) : bs.flatMap(b=>b.results).filter(r=>r.phase===phase);
    const a=select(before).filter(r=>r.category===category),b=select(after).filter(r=>r.category===category);
    lines.push(`| ${phase} / ${category} | ${a.length} | ${b.length} | ${new Set(b.map(r=>r.sql)).size} |`);
  }
  const scopeReason=(r:DiffResult)=>r.reason?.startsWith('前序范围外写入影响表：')?'前序范围外写入的表、触发器和外键闭包'
    :r.reason?.startsWith('段前快照导入失败')?'段前快照导入失败':r.reason??'其他';
  const outside=(bs:BatchResult[])=>calls(bs).filter(r=>r.category==='out-of-scope');
  lines.push('', '## 调用范围变化', '', '触发器维护表从直接范围外清单移除；FTS、SQLite 管理及非应用表仍单列。新触发器也扩大了前序范围外写入的污染闭包，因此直接恢复数与全部范围内调用净增数不同。', '', '| 范围外原因（按序调用） | 修改前 | 修改后 |', '| --- | ---: | ---: |');
  for(const reason of [...new Set([...outside(before),...outside(after)].map(scopeReason))].sort())
    lines.push(`| ${cells(reason)} | ${outside(before).filter(r=>scopeReason(r)===reason).length} | ${outside(after).filter(r=>scopeReason(r)===reason).length} |`);
  const importReasons=[...new Set(outside(after).filter(r=>r.reason?.startsWith('段前快照导入失败')).map(r=>r.reason!))];
  if(importReasons.length)lines.push('', `非应用快照的具体导入错误：${importReasons.map(cells).join('；')}。这些调用未进入语义比较。`);
  if(derived.length) {
    lines.push('', '## 派生表进入比较', '', '以下统计段后表检查，写 SQL 的调用数在前表单列。导入保留既有派生状态，写重放时恢复触发器；旧范围没有检查的表标为“未比较”。', '', '| 表 | 修改前检查 | 修改后检查 | 结果 |', '| --- | ---: | ---: | --- |');
    for(const table of derived) {
      const select=(bs:BatchResult[])=>bs.flatMap(b=>b.results).filter(r=>r.phase==='table'&&r.table===table);
      const a=select(before),b=select(after);
      lines.push(`| ${table} | ${a.length||'未比较'} | ${b.length} | ${[...new Set(b.map(r=>r.category))].map(c=>`${c} ${b.filter(r=>r.category===c).length}`).join('；')} |`);
    }
  }
  lines.push('', '## 比较规则', '', '| 列 | 契约 |', '| --- | --- |');
  for (const rule of TRIGGER_VALUE_RULES) lines.push(`| ${rule.column} | ${rule.rule} |`);
  lines.push('', '生成值保留原始摘要，同时按上述契约另列“已知且不影响”。普通列、BLOB、显式时间、输入同步键和返回列名继续严格比较。触发器派生表全部导入，导入暂时关闭触发器，重放恢复；FTS 四表继续范围外。', '', '## 逐 SQL 差异判定', '', '| 指纹 / 位置 / SQL | 修改前 | 修改后 | 判定与具体处理 |', '| --- | --- | --- | --- |');
  const allAfter=[...read(after),...after.flatMap(b=>b.results)];
  const allBefore=[...read(before),...before.flatMap(b=>b.results)];
  const different=allAfter.filter(r=>['different','pg-error'].includes(r.category));
  const tally=(rs:DiffResult[])=>[...new Set(rs.map(r=>r.category))].map(c=>`${c} ${rs.filter(r=>r.category===c).length}`).join('；');
  for(const sql of [...new Set(different.map(r=>r.sql))].sort()) {
    const group=allAfter.filter(r=>r.sql===sql),r=different.find(r=>r.sql===sql)!;
    const d=decision(r), exact=allBefore.filter(r=>r.sql===sql);
    const previous=exact.length?exact:('phase' in r&&r.phase==='table'?allBefore.filter(b=>'phase' in b&&b.phase==='table'&&'table' in b&&b.table===(r as SegmentResult).table):[]);
    lines.push(`| ${hash(sql)} · ${cells(r.location??('table' in r?String(r.table):'夹具'))} · \`${cells(sql).replaceAll('`','\\`')}\` | ${tally(previous)||'原范围未比较'}${!exact.length&&previous.length?'（同表旧投影）':''} | ${tally(group)} | ${d.kind}：${cells(d.cause)}。${cells(d.action)} |`);
  }
  lines.push('', '## 实际触发器与写入目标', '', '记录表示触发器的条件分支执行了目标表的写 SQL，行变化由段后状态比较验证。事务回滚前已输出的逐调用记录保留在回放结果中。', '', '| 写 SQL 指纹 / 位置 | 实际运行的触发器 → 写表 | 调用 |', '| --- | --- | ---: |');
  for (const sql of [...new Set(calls(after).filter(r=>r.warnings.some(w=>w.startsWith('触发器执行：'))).map(r=>r.sql))].sort()) {
    const group=calls(after).filter(r=>r.sql===sql);
    const trace=[...new Set(group.flatMap(r=>r.warnings.filter(w=>w.startsWith('触发器执行：')).map(w=>w.slice('触发器执行：'.length))))];
    lines.push(`| ${hash(sql)} · ${cells(group[0].location??'夹具')} | ${trace.map(cells).join('；')} | ${group.filter(r=>r.warnings.some(w=>w.startsWith('触发器执行：'))).length} |`);
  }
  return lines.join('\n')+'\n';
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const [before,after,out]=process.argv.slice(2);
  const a=JSON.parse(readFileSync(before,'utf8')),b=JSON.parse(readFileSync(after,'utf8'));
  const db=openDb(':memory:');
  try {
    const schema=await inspectSchema(db),names=derivedTables(schema);
    writeFileSync(out,renderTriggerComparison(a.batches,b.batches,{before:a.durationMs,after:b.durationMs,replayed:b.rerun?.durationMs},schema.tables.filter(t=>!t.virtual&&names.has(t.name)).map(t=>t.name)));
  }finally{db.close();}
}
