import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout } from "node:timers/promises";
import { RULES } from "../src/kernel/db/sql-dialect/index.ts";
import { tokenize, isCode, word } from "../src/kernel/db/sql-dialect/lexer.ts";
import { redactReportPaths, renderDiffReport, type DiffResult, type SegmentResult } from "./sql-pg-diff.ts";

export const DIFF_BATCHES = [
  ["test/context/wiki/miss-scout.test.ts","test/context/items/pending.test.ts","test/loops/rules/rules.test.ts","test/kernel/db/postgres/sql-pg-diff-cases.test.ts","test/kernel/db/postgres/sql-pg-semantic-cases.test.ts"],
  ["test/kernel/db/coverage/sql-dynamic-read-gaps.test.ts","test/kernel/db/coverage/sql-dynamic-read-lists.test.ts","test/kernel/db/coverage/sql-dynamic-navigation.test.ts"],
  ["test/loops/supervise/long-tasks.test.ts","test/loops/improve/reply-outcomes.test.ts","test/loops/flows/flow-signals.test.ts","test/loops/insights/learning-digest.test.ts"],
  ["test/loops/mocks/mocks-store.test.ts","test/kernel/agent/credentials/credentials.test.ts","test/kernel/agent/credentials/credential-sharing.test.ts"],
  ["test/context/profiles/profiles.test.ts","test/kernel/identity/spaces.test.ts","test/kernel/identity/users.test.ts"],
  ["test/context/sources/source-duplicates.test.ts","test/loops/chat/progress.test.ts","test/loops/supervise/supervisor.test.ts"],
];
interface StaticResult { category: string; translation?: { warnings: Array<{rule:string}> } }
export interface BatchResult { results: SegmentResult[]; reads: DiffResult[]; tests: string[]; snapshots: number; durationMs: number; skipped: string[] }
const distinct=(rows:DiffResult[])=>new Set(rows.map(r=>r.sql)).size;
const inside=(rows:DiffResult[])=>rows.filter(r=>r.category!=="out-of-scope");
export function writeQuery(sql:string):boolean {
  let depth=0;
  return tokenize(sql).tokens.filter(isCode).some(t=>{
    if(t.text==='(')depth++;else if(t.text===')')depth--;
    return depth===0&&['insert','update','delete'].includes(word(t));
  });
}
export function ruleCoverage(reads:DiffResult[],writes:SegmentResult[],staticResults:StaticResult[]=[]) {
  const writeCalls=writes.filter(r=>r.phase==='call'&&writeQuery(r.sql));
  return RULES.filter(r=>r.semantic).map(rule=>{
    const r=inside(reads).filter(r=>r.warnings.includes(rule.name)),w=inside(writeCalls).filter(r=>r.warnings.includes(rule.name)),all=[...r,...w];
    return {rule:rule.name,points:staticResults.filter(r=>r.category==='semantic'&&r.translation?.warnings.some(w=>w.rule===rule.name)).length,
      reads:distinct(r),writes:distinct(w),application:distinct(all.filter(r=>!!r.location)),fixtures:distinct(all.filter(r=>!r.location)),
      same:distinct(all.filter(r=>r.category==='same')),different:distinct(all.filter(r=>r.category==='different')),
      types:distinct(all.filter(r=>r.category==='type-only')),errors:distinct(all.filter(r=>r.category==='pg-error'))};
  }).sort((a,b)=>a.rule.localeCompare(b.rule));
}
export function renderBatches(batches:BatchResult[],staticResults:StaticResult[]=[]) {
  const reads=batches.flatMap(b=>b.reads),writes=batches.flatMap(b=>b.results),tests=batches.flatMap(b=>b.tests);
  const duration=batches.reduce((n,b)=>n+b.durationMs,0),snapshots=batches.reduce((n,b)=>n+b.snapshots,0);
  const cats=["same","type-only","known-unneeded","different","pg-error","out-of-scope"] as const;
  const labels={same:"结果一样","type-only":"类型表示不同","known-unneeded":"已知且不影响",different:"结果不同","pg-error":"PG 错误","out-of-scope":"范围外"};
  const lines=["# PostgreSQL 同数据读写差分回归","",`${new Date().toISOString().slice(0,10)}；${tests.length} 个测试文件，${snapshots} 个段，录制及双库回放合计 ${(duration/1000).toFixed(1)} 秒。每批两个 worker，批间停 3 秒；只使用隔离测试数据。`,"",
    "读查询在每段结束快照上重新执行，用于和第三轮的同数据只读结果对照。写差分从每段开始快照的副本执行全部录制调用，保留事务顺序、影响行、RETURNING 和约束类别；段后比较碰过的普通表、级联受影响表及实际下一自增值。", "",
    "## 第三轮与第四轮的读查询对照","","| 类别 | 第三轮调用 | 第四轮调用 | 第四轮不同 SQL |","| --- | ---: | ---: | ---: |"];
  const third={same:790,"type-only":28,"known-unneeded":0,different:560,"pg-error":0,"out-of-scope":58};
  for(const c of cats){const g=reads.filter(r=>r.category===c);lines.push(`| ${labels[c]} | ${third[c]} | ${g.length} | ${distinct(g)} |`);}
  lines.push("",`第三轮 98 条范围内不同读 SQL、1,378 次回放；第四轮 ${distinct(inside(reads))} 条、${inside(reads).length} 次。第三轮不同包含列形状 557 次和 JSON 值 3 次；第四轮的差异原因如下，类型表示继续单列。`,"",
    "## 分批实测","","| 批 | 文件 | 段 | 秒 | 读回放 | 写调用 |","| --- | --- | ---: | ---: | ---: | ---: |");
  batches.forEach((b,n)=>lines.push(`| ${n+1} | ${b.tests.map(t=>'`'+t+'`').join('、')} | ${b.snapshots} | ${(b.durationMs/1000).toFixed(1)} | ${inside(b.reads).length} | ${b.results.filter(r=>r.phase==='call'&&writeQuery(r.sql)).length} |`));
  lines.push("","## 语义提醒规则覆盖","",`完整静态检查有 ${staticResults.filter(r=>r.category==='semantic').length||1036} 个语义复核执行点。按规则列出实际回放的不同原 SQL；执行点与 SQL 不是同一口径，规则可重叠，同一 SQL 在不同参数下也可分别落入一致、类型、不同或错误。应用 SQL 与边界夹具分别计数，不能把夹具数当作应用执行点覆盖率。`,"",
    "| 规则 | 静态执行点 | 读 SQL | 写 SQL | 应用 SQL | 夹具 SQL | 一样 SQL | 不同 SQL | 类型 SQL | PG 错误 SQL |","| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for(const r of ruleCoverage(reads,writes,staticResults))lines.push(`| ${r.rule} | ${r.points} | ${r.reads} | ${r.writes} | ${r.application} | ${r.fixtures} | ${r.same} | ${r.different} | ${r.types} | ${r.errors} |`);
  lines.push("","## 读查询差异与范围","","| 原因 | 调用 | 不同 SQL |","| --- | ---: | ---: |");
  for(const reason of [...new Set(reads.filter(r=>r.category!=='same').map(r=>r.reason??r.category))].sort()){
    const g=reads.filter(r=>(r.reason??r.category)===reason);lines.push(`| ${redactReportPaths(reason).replace(/\r\n|\r|\n/g,'<br>').replaceAll('|','\\|')} | ${g.length} | ${distinct(g)} |`);
  }
  const writeReport=renderDiffReport(writes,[],snapshots,duration,[...new Set(batches.flatMap(b=>b.skipped))])
    .replace(/^日期：[^\n]*\n/m,'')
    .replace(/\n## 语义提醒规则覆盖[\s\S]*?(?=\n## 差异与范围外的原因)/u,'');
  lines.push("","## 写操作差分（第一版）","","以下只统计 INSERT/UPDATE/DELETE，包含冲突写和 RETURNING；事务命令、按序读调用、段后表和序列在后面的阶段表单列。","",
    "| 写结果 | 调用 | 不同 SQL |","| --- | ---: | ---: |");
  for(const c of cats){const g=writes.filter(r=>r.phase==='call'&&writeQuery(r.sql)&&r.category===c);lines.push(`| ${labels[c]} | ${g.length} | ${distinct(g)} |`);}
  const different=writes.filter(r=>r.phase==='call'&&writeQuery(r.sql)&&r.category==='different');
  const dimension=(r:SegmentResult)=>{
    const a=r.sqlite?.preview[0],b=r.postgres?.preview[0];
    if(r.method==='run'&&a&&b&&Object.hasOwn(a,'changes')&&Object.hasOwn(b,'changes'))
      return a.changes===b.changes?'影响行相同，INSERT 返回 rowid 不同':'影响行数不同';
    return 'RETURNING 或其他返回结果不同';
  };
  if(different.length){lines.push("","| 写差异维度 | 调用 | 不同 SQL |","| --- | ---: | ---: |");for(const d of [...new Set(different.map(dimension))]){const g=different.filter(r=>dimension(r)===d);lines.push(`| ${d} | ${g.length} | ${distinct(g)} |`);}}
  const triggerWrites=writes.filter(r=>r.phase==='call'&&writeQuery(r.sql)&&r.warnings.some(w=>w.startsWith('触发器主表：')));
  if(triggerWrites.length){lines.push("","两库均安装主表触发器；派生表已进入导入和比较。逐调用保存实际触发器执行及写入目标，下面按主表汇总入口。","",
    "| 主表 | 原触发器 | 录制写调用 |","| --- | --- | ---: |");
    for(const table of [...new Set(triggerWrites.map(r=>r.table))].sort()){
      const g=triggerWrites.filter(r=>r.table===table),names=[...new Set(g.flatMap(r=>r.warnings.filter(w=>w.startsWith('触发器主表：')).flatMap(w=>w.slice('触发器主表：'.length).split(','))))];
      lines.push(`| ${table} | ${names.join('、')} | ${g.length} |`);
    }
  }
  lines.push("",writeReport.replace(/^# .*\n/u,'').replace(/^## /gm,'### '));
  return redactReportPaths(lines.join('\n'));
}
async function main(args:string[]) {
  const root=resolve(dirname(fileURLToPath(import.meta.url)),".."),directory=mkdtempSync(join(tmpdir(),"omem-diff-batches-"));
  const started=performance.now(),batches:BatchResult[]=[];
  const checkAt=args.indexOf('--check-json'),check=checkAt<0?[]:JSON.parse(readFileSync(args[checkAt+1],'utf8')).results as StaticResult[];
  try {
    for(const [n,tests] of DIFF_BATCHES.entries()) {
      const remaining=3600000-(performance.now()-started);if(remaining<=0)throw new Error('录制和回放达到一小时预算');
      const tmp=join(directory,`batch-${n}`);mkdirSync(tmp,{mode:0o700});
      const json=join(tmp,'result.json'),report=join(tmp,'report.md');
      console.log(`开始第 ${n+1} 批：${tests.join('、')}`);
      const child=spawn(process.execPath,[join(root,'scripts/sql-pg-diff.ts'),...tests,'--json',json,'--report',report],{cwd:root,env:process.env,stdio:'inherit'});
      await new Promise<void>((done,reject)=>{
        const timeout=globalThis.setTimeout(()=>child.kill('SIGTERM'),remaining);
        child.on('error',e=>{clearTimeout(timeout);reject(e);});
        child.on('close',code=>{clearTimeout(timeout);code?reject(new Error(`第 ${n+1} 批检查退出 ${code}`)):done();});
      });
      batches.push(JSON.parse(readFileSync(json,'utf8')));
      const jsonAt=args.indexOf('--json');
      if(jsonAt>=0)writeFileSync(args[jsonAt+1],JSON.stringify({batches,durationMs:performance.now()-started}),{mode:0o600});
      rmSync(tmp,{recursive:true,force:true});
      if(n<DIFF_BATCHES.length-1)await setTimeout(3000);
    }
    writeFileSync(join(root,'docs/v2/kernel/db/sql-pg-diff-report.md'),renderBatches(batches,check));
    const jsonAt=args.indexOf('--json');if(jsonAt>=0)writeFileSync(args[jsonAt+1],JSON.stringify({batches,durationMs:performance.now()-started}),{mode:0o600});
    console.log(JSON.stringify({files:batches.flatMap(b=>b.tests).length,segments:batches.reduce((n,b)=>n+b.snapshots,0),seconds:(performance.now()-started)/1000,uncoveredRules:ruleCoverage(batches.flatMap(b=>b.reads),batches.flatMap(b=>b.results)).filter(r=>!r.reads&&!r.writes).map(r=>r.rule)}));
  }finally{rmSync(directory,{recursive:true,force:true});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main(process.argv.slice(2)).catch(e=>{console.error(redactReportPaths(String(e)));process.exitCode=1;});
