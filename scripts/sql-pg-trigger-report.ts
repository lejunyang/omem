import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { diffDecision, redactReportPaths, type DiffResult, type SegmentResult } from './sql-pg-diff.ts';
import { writeQuery, type BatchResult } from './sql-pg-diff-batches.ts';
import { TRIGGER_VALUE_RULES } from './sql-pg-trigger-values.ts';
const hash = (sql: string) => createHash('sha256').update(sql).digest('hex').slice(0, 12);
const cells = (text: string) => redactReportPaths(text).replaceAll('|', '\\|').replace(/\r\n|\r|\n/g, '<br>');
export function renderTriggerComparison(before: BatchResult[], after: BatchResult[]): string {
  const read = (bs: BatchResult[]) => bs.flatMap(b => b.reads);
  const calls = (bs: BatchResult[]) => bs.flatMap(b => b.results).filter(r => r.phase === 'call');
  const inside = (rs: DiffResult[]) => rs.filter(r => r.category !== 'out-of-scope');
  const cats = ['same', 'type-only', 'known-unneeded', 'different', 'pg-error', 'out-of-scope'];
  const lines = ['# PostgreSQL 触发器 A、B 期差分', '', '2026-12-06；临时 PostgreSQL 16.16。只使用虚构测试数据，六批各两个 worker、批间停 3 秒。修改前后使用相同的模块测试清单，分别录制；测试运行生成的绑定值会变化，调用数按实际结果报告。', '',
    '| 口径 | 修改前 | 修改后 |', '| --- | ---: | ---: |',
    `| 文件 / 段 | ${before.reduce((n,b)=>n+b.tests.length,0)} / ${before.reduce((n,b)=>n+b.snapshots,0)} | ${after.reduce((n,b)=>n+b.tests.length,0)} / ${after.reduce((n,b)=>n+b.snapshots,0)} |`,
    `| 录制及回放秒 | ${(before.reduce((n,b)=>n+b.durationMs,0)/1000).toFixed(1)} | ${(after.reduce((n,b)=>n+b.durationMs,0)/1000).toFixed(1)} |`,
    `| 终态读范围内调用 | ${inside(read(before)).length} | ${inside(read(after)).length} |`,
    `| 按序全部范围内调用 | ${inside(calls(before)).length} | ${inside(calls(after)).length} |`,
    `| 写 DML 范围内调用 | ${inside(calls(before).filter(r=>writeQuery(r.sql))).length} | ${inside(calls(after).filter(r=>writeQuery(r.sql))).length} |`, '',
    '| 阶段 / 类别 | 修改前 | 修改后 | 修改后不同 SQL |', '| --- | ---: | ---: | ---: |'];
  for (const phase of ['read', 'call', 'table', 'sequence']) for (const category of cats) {
    const select = (bs:BatchResult[]) => phase === 'read' ? read(bs) : bs.flatMap(b=>b.results).filter(r=>r.phase===phase);
    const a=select(before).filter(r=>r.category===category),b=select(after).filter(r=>r.category===category);
    lines.push(`| ${phase} / ${category} | ${a.length} | ${b.length} | ${new Set(b.map(r=>r.sql)).size} |`);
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
    const d=diffDecision(r);
    lines.push(`| ${hash(sql)} · ${cells(r.location??('table' in r?String(r.table):'夹具'))} · \`${cells(sql).replaceAll('`','\\`')}\` | ${tally(allBefore.filter(r=>r.sql===sql))||'未录到此形状'} | ${tally(group)} | ${d.kind}：${cells(d.cause)}。${cells(d.action)} |`);
  }
  lines.push('', '## 实际触发器与写入目标', '', '| 写 SQL 指纹 / 位置 | 实际运行的触发器 → 写表 | 调用 |', '| --- | --- | ---: |');
  for (const sql of [...new Set(calls(after).filter(r=>r.warnings.some(w=>w.startsWith('触发器执行：'))).map(r=>r.sql))].sort()) {
    const group=calls(after).filter(r=>r.sql===sql);
    const trace=[...new Set(group.flatMap(r=>r.warnings.filter(w=>w.startsWith('触发器执行：')).map(w=>w.slice('触发器执行：'.length))))];
    lines.push(`| ${hash(sql)} · ${cells(group[0].location??'夹具')} | ${trace.map(cells).join('；')} | ${group.length} |`);
  }
  return lines.join('\n')+'\n';
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const [before,after,out]=process.argv.slice(2);
  writeFileSync(out,renderTriggerComparison(JSON.parse(readFileSync(before,'utf8')).batches,JSON.parse(readFileSync(after,'utf8')).batches));
}
