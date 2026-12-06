# PostgreSQL 同数据只读差分回归

## 第四轮：列形状和 JSON 规则复验（2026-12-06）

原四文件重新录制并回放：58 份快照、99 条范围内不同 SQL、1,379 次范围内调用，用时 86.8 秒。三类列形状差异均为 0，原三处 JSON 值差异也为 0。当前回放脚本对驼峰 JSON 聚合字段仍按小写构造包装查询，造成 54 次 `missing-column`；需随写差分一起更新字段映射，再核对扩大后的结果。

| 结果 | 第三轮 | 列规则复验 |
| --- | ---: | ---: |
| 一样 | 790 | 1,297 |
| 只有类型表示不同 | 28 | 28 |
| 列形状不同 | 557 | 0 |
| JSON 实际值不同 | 3 | 0 |
| PG 执行错误 | 0 | 54 |
| 范围外 | 58 | 58 |

列规则和 JSON 边界另由 `test/sql-shape.test.ts` 在真实双库比较。覆盖 USING/NATURAL 合并列、FULL JOIN 未匹配行、CTE 显式列名、递归 CTE、子查询重复列、无别名子查询、视图、显式 rowid、数值文本比较、空数组/对象聚合与 DISTINCT 的首次出现顺序。

以下保留第三轮的实测范围、规则覆盖和诊断，扩大回放及写操作结果另行补齐。

第四轮列规则验证：`npm run typecheck` 通过；`npx vitest run test/sql-*.test.ts test/db-entry*.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2` 覆盖 21 个文件、276 个用例，275 通过，1 个词法断言失败。修正后 `npx vitest run test/sql-dialect.test.ts --maxWorkers=2` 的 77 个用例全部通过。列形状、JSON 与 PG 检查的三文件复验通过 103 个用例，剩下的是同一个已修正断言。`node scripts/sql-inventory.ts --check` 和 `node scripts/sql-pg-check.ts` 通过；`npx tsc -p tsconfig.build.json` 与 `npm pack --dry-run --json` 核对包内静态元数据。

日期：2026-12-05（UTC）。测试：`test/miss-scout.test.ts`、`test/pending.test.ts`、`test/rules.test.ts`、`test/sql-pg-diff-cases.test.ts`。快照 58 份，用时 86.5 秒。不同的范围内读查询 98 条，读候选 1436 次，实际回放 1378 次。

同一份测试结束前快照导入 PostgreSQL，SQLite 也在该快照重新执行原语句与原参数。调用时录下的结果摘要供排查时点变化；不把测试中的中间状态当作终态快照的基准。每条回放都只读，写调用只录影响行数。

| 类别 | 调用次数 | 不同 SQL |
| --- | ---: | ---: |
| 结果一样 | 790 | 75 |
| 只有类型表示不同 | 28 | 5 |
| 不一样 | 560 | 27 |
| PostgreSQL 执行报错 | 0 | 0 |
| 范围外 | 58 | 1 |

同一条 SQL 在不同参数或快照下可落入不同类别，表中不同 SQL 列不能相加；调用次数互斥。

## 比较规则

行数、列名、NULL/空字符串严格比较。JSON 对象/数组文本解析后按值比较，时间文本逐字比较。数值 1/1.0 相同；整数文本与数字、布尔与 0/1 相同值归为类型表示差异，单列且不计通过。BLOB 按字节。无外层排序或排序键在结果中有并列时比较保留重复次数的多重集合；只有投影中可确认且唯一的外层排序键才逐行比较。未投影、复杂排序表达式保守按集合。

## 语义提醒规则覆盖

第二轮有 1,035 个语义待复核执行点；下面统计实际回放 SQL 和调用，不能与执行点直接相减。所有语义提醒规则都列出，0 表示未回放。规则可重叠，行数不相加。诊断列只校正新增 rowid 与别名大小写，主分类仍计失败；用于识别被列形状差异遮住的值差异。

| 规则 | 不同 SQL | 调用 | 不一样 | 列形状校正后仍不同（诊断） | 类型表示 | PG 报错 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| boolean-arithmetic | 1 | 54 | 22 | 0 | 0 | 0 |
| char | 1 | 11 | 0 | 0 | 0 | 0 |
| coalesce-types | 17 | 99 | 42 | 0 | 0 | 0 |
| concat | 0 | 0 | 0 | 0 | 0 | 0 |
| cross-join-on | 0 | 0 | 0 | 0 | 0 | 0 |
| date | 0 | 0 | 0 | 0 | 0 | 0 |
| datetime | 0 | 0 | 0 | 0 | 0 | 0 |
| division | 0 | 0 | 0 | 0 | 0 | 0 |
| glob | 0 | 0 | 0 | 0 | 0 | 0 |
| group-concat | 0 | 0 | 0 | 0 | 0 | 0 |
| ifnull | 0 | 0 | 0 | 0 | 0 | 0 |
| insert-ignore | 0 | 0 | 0 | 0 | 0 | 0 |
| insert-replace | 0 | 0 | 0 | 0 | 0 | 0 |
| instr | 0 | 0 | 0 | 0 | 0 | 0 |
| integer-predicate | 8 | 29 | 17 | 0 | 0 | 0 |
| is-value | 2 | 3 | 3 | 0 | 0 | 0 |
| json | 0 | 0 | 0 | 0 | 0 | 0 |
| json-arrow | 0 | 0 | 0 | 0 | 0 | 0 |
| json-each-number | 0 | 0 | 0 | 0 | 0 | 0 |
| json-numeric | 3 | 58 | 24 | 1 | 0 | 0 |
| json-numeric-is | 2 | 3 | 3 | 0 | 0 | 0 |
| json-parameter | 0 | 0 | 0 | 0 | 0 | 0 |
| json_array | 0 | 0 | 0 | 0 | 0 | 0 |
| json_array_length | 0 | 0 | 0 | 0 | 0 | 0 |
| json_each | 20 | 195 | 48 | 0 | 1 | 0 |
| json_extract | 20 | 110 | 39 | 2 | 14 | 0 |
| json_group_array | 3 | 56 | 24 | 2 | 0 | 0 |
| json_group_object | 0 | 0 | 0 | 0 | 0 | 0 |
| json_insert | 0 | 0 | 0 | 0 | 0 | 0 |
| json_object | 0 | 0 | 0 | 0 | 0 | 0 |
| json_patch | 0 | 0 | 0 | 0 | 0 | 0 |
| json_remove | 0 | 0 | 0 | 0 | 0 | 0 |
| json_set | 0 | 0 | 0 | 0 | 0 | 0 |
| json_type | 2 | 59 | 0 | 0 | 0 | 0 |
| json_valid | 0 | 0 | 0 | 0 | 0 | 0 |
| julianday | 0 | 0 | 0 | 0 | 0 | 0 |
| miss_knowledge_query | 1 | 54 | 22 | 0 | 0 | 0 |
| nocase | 0 | 0 | 0 | 0 | 0 | 0 |
| rowid | 2 | 6 | 0 | 0 | 0 | 0 |
| scalar-minmax | 0 | 0 | 0 | 0 | 0 | 0 |
| sqlite-catalogue | 0 | 0 | 0 | 0 | 0 | 0 |
| strftime | 1 | 3 | 3 | 0 | 0 | 0 |
| typeof | 0 | 0 | 0 | 0 | 0 | 0 |
| unary-plus | 0 | 0 | 0 | 0 | 0 | 0 |
| unixepoch | 0 | 0 | 0 | 0 | 0 | 0 |

## 差异与范围外的原因

| 类别 / 原因 | 调用 | 处理建议 |
| --- | ---: | --- |
| JSON 数值文本条件 | 1 | 本次由 JSON 数值文本触发：按字段契约收紧数据类型，混合类型比较需要单独兼容规则。 |
| JSON 空聚合 | 1 | 空数组/对象聚合用 COALESCE 补 []/{}，保留有行但值为 NULL 的情形。 |
| JSON 聚合标量类型/内部顺序 | 1 | 标量先保留 JSON 类型再聚合，空数组/对象聚合补默认值；内部顺序须有明确来源。 |
| SQLite 文件元数据 | 58 | 保持 SQLite 文件检查专用入口，外部数据库不重放。 |
| type-only | 28 | 在驱动值编码边界明确数字文本、布尔与 0/1 的返回契约，继续单列直到调用方核对。 |
| 输出别名大小写折叠 | 43 | 在翻译边界给输出别名加双引号，保留接口字段大小写，包括 CTE 与 RETURNING。 |
| 隐含 rowid 混进 SELECT * | 487 | 按原 SQLite 列清单展开 * 与表别名.*，保留显式 rowid 投影；不能在结果里一律删 rowid。 |
| 默认表达式列名不同 | 27 | 给未命名投影保留原 SQLite 的默认列名，或逐条补等价显式别名。 |

## 不一样例子

- **规则**：parameters；位置 omem · src/core/spaces.ts:53；入口 one/get；参数形状 string。

```sql
select * from spaces where id = ?
```

原因：隐含 rowid 混进 SELECT *。SQLite：{"rowCount":1,"rows":[{}],"missing":["rowid"]}；PostgreSQL：{"rowCount":1,"rows":[{"rowid":2}],"missing":[]}。

- **规则**：parameters；位置 omem · src/agents/threads.ts:132；入口 one/get；参数形状 string。

```sql
select * from conversations where id = ?
```

原因：隐含 rowid 混进 SELECT *。SQLite：{"rowCount":1,"rows":[{}],"missing":["rowid"]}；PostgreSQL：{"rowCount":1,"rows":[{"rowid":1}],"missing":[]}。

- **规则**：parameters；位置 omem · src/rules/engine.ts:130；入口 one/get；参数形状 string, string。

```sql
select 1 from rule_handled where rule_id = ? and key = ?
```

原因：默认表达式列名不同。SQLite：{"rowCount":1,"rows":[{"1":1}],"missing":["?column?"]}；PostgreSQL：{"rowCount":1,"rows":[{"?column?":1}],"missing":["1"]}。

- **规则**：parameters；位置 omem · src/rules/engine.ts:242；入口 one/get；参数形状 string。

```sql
select 1 from runs where lane = ? and status = 'queued'
```

原因：默认表达式列名不同。SQLite：{"rowCount":1,"rows":[{"1":1}],"missing":["?column?"]}；PostgreSQL：{"rowCount":1,"rows":[{"?column?":1}],"missing":["1"]}。

- **规则**：parameters, json_each；位置 omem · src/wiki/miss-leads.ts:50；入口 all/all；参数形状 JSON 文本。

```sql
select distinct o.run_id runId,t.id,t.title,t.outcome,t.corrections,t.supplements
    from reply_outcomes o join reply_tasks t on t.id=o.task_id where o.run_id in (select value from json_each(?))
    order by o.run_id,t.id
```

原因：输出别名大小写折叠。SQLite：{"rowCount":1,"rows":[{"runId":"r0mxazx7pu454840c3fc"}],"missing":["runid"]}；PostgreSQL：{"rowCount":1,"rows":[{"runid":"r0mxazx7pu454840c3fc"}],"missing":["runId"]}。

- **规则**：parameters, parameter-null, json_each, indexed-by, boolean-arithmetic, json_extract, json-numeric, coalesce-types, miss_knowledge_query, json_group_array；位置 omem · src/wiki/miss-leads.ts:86；入口 stmt/all；参数形状 命名参数 {recent:string,week:string,month:string,at:string,space:null,limit:number}。

```sql
with
    recent as materialized (select s.*, r.space_id from search_log s indexed by search_log_at join runs r on r.id=s.run_id
      join spaces p on p.id=r.space_id where s.at>=:recent and s.at<:at and s.purpose='answer'
      and r.status not in ('queued','running') and p.kind<>'worktree' and (:space is null or r.space_id=:space)
      and (r.scope is null or r.space_id in (select value from json_each(r.scope)))),
    repeats as materialized (select s.query_hash, s.user_id, r.space_id, count(*) n from search_log s indexed by search_log_at
      join runs r on r.id=s.run_id where s.at>=:week and s.at<:at and s.purpose='answer'
      group by s.query_hash,s.user_id,r.space_id having count(*)>=2 and max(s.opened<>'[]' or s.opened_other>0)=0),
    cooled as materialized (select distinct json_extract(q.value,'$.hash') hash, l.space_id,
      json_extract(l.miss,'$.userId') user_id from distill_leads l, json_each(l.miss,'$.queries') q
      where l.kind='miss' and l.outcome in ('covered','nothing') and l.settled_at>=:month
      and json_extract(q.value,'$.eligible')=1),
    eligible as materialized (select s.*, coalesce(p.n,0) repeated,
      exists(select 1 from reply_outcomes o join reply_tasks t on t.id=o.task_id where o.run_id=s.run_id
        and (t.outcome='unfinished' or t.corrections>0 or t.supplements>0)) bad,
      not exists(select 1 from search_log x where x.run_id=s.run_id and (x.opened<>'[]' or x.opened_other>0)) whole
      from recent s left join repeats p on p.query_hash=s.query_hash and p.user_id=s.user_id and p.space_id=s.space_id
      where s.opened='[]' and s.opened_other=0 and miss_knowledge_query(s.query)=1
      and not exists(select 1 from cooled c where c.hash=s.query_hash and c.space_id=s.space_id and c.user_id=s.user_id)
      and not exists(select 1 from distill_leads l where l.kind='miss' and l.ref_id=s.run_id))
    select run_id runId, space_id spaceId, user_id userId, min(at) at, max(bad) bad, max(whole) wholeRun, max(repeated) repeated,
      json_group_array(id) eligibleIds from eligible where bad or whole or repeated>=2
    group by run_id, space_id, user_id order by bad desc, repeated desc, at desc, run_id limit :limit
```

原因：输出别名大小写折叠。SQLite：{"rowCount":1,"rows":[{"runId":"r0mxazx4m4bd098ddc53","spaceId":"personal","userId":"owner","wholeRun":1,"eligibleIds":"[\"r0mxazx4m4bd098ddc53-0\"]"}],"missing":["runid","spaceid","userid","wholerun","eligibleids"]}；PostgreSQL：{"rowCount":1,"rows":[{"runid":"r0mxazx4m4bd098ddc53","spaceid":"personal","userid":"owner","wholerun":1,"eligibleids":{"json":["r0mxazx4m4bd098ddc53-0"]}}],"missing":["runId","spaceId","userId","wholeRun","eligibleIds"]}。

- **规则**：json_extract, json-numeric；位置 测试夹具；入口 all/all；参数形状 。

```sql
select key from kv where key like 'diff-%' and json_extract(value,'$.n')>0 order by key
```

原因：JSON 数值文本条件。SQLite：{"rowCount":4,"rows":[{"key":"diff-0"},{"key":"diff-1"},{"key":"diff-2"}],"missing":[]}；PostgreSQL：{"rowCount":2,"rows":[{"key":"diff-0"},{"key":"diff-2"}],"missing":[]}。

- **规则**：json_extract, json_group_array；位置 测试夹具；入口 all/all；参数形状 。

```sql
select json_group_array(json_extract(value,'$.n')) values_json from (select value from kv where key like 'diff-%' order by key)
```

原因：JSON 聚合标量类型/内部顺序。SQLite：{"rowCount":1,"rows":[{"values_json":"[1,\"1\",1,null,0,\"0\"]"}],"missing":[]}；PostgreSQL：{"rowCount":1,"rows":[{"values_json":{"json":["1","1","1",null,"0","0"]}}],"missing":[]}。

- **规则**：json_group_array；位置 测试夹具；入口 all/all；参数形状 。

```sql
select json_group_array(value) values_json from kv where key='diff-missing'
```

原因：JSON 空聚合。SQLite：{"rowCount":1,"rows":[{"values_json":"[]"}],"missing":[]}；PostgreSQL：{"rowCount":1,"rows":[{"values_json":null}],"missing":[]}。


## 只有类型表示不同例子

- **规则**：parameters；位置 omem · src/auth/capabilities.ts:83；入口 one/get；参数形状 string。

```sql
select role, kind, status='active' and disabled_at is null active from users where id=?
```

原因：type-only。SQLite：{"rowCount":1,"rows":[{"active":1}],"missing":[]}；PostgreSQL：{"rowCount":1,"rows":[{"active":true}],"missing":[]}。

- **规则**：json_extract；位置 omem · src/auth/capabilities.ts:95；入口 all/all；参数形状 。

```sql
select id,kind,owner_id,parent_id,json_extract(settings,'$.mirror') is not null mirror from spaces
```

原因：type-only。SQLite：{"rowCount":2,"rows":[{"mirror":0},{"mirror":0}],"missing":[]}；PostgreSQL：{"rowCount":2,"rows":[{"mirror":false},{"mirror":false}],"missing":[]}。

## 覆盖范围

| 来源模块 | 不同 SQL | 范围内调用 | 范围外调用 |
| --- | ---: | ---: | ---: |
| src/agents | 16 | 273 | 0 |
| src/auth | 10 | 233 | 0 |
| src/channels | 5 | 10 | 0 |
| src/core | 13 | 400 | 0 |
| src/evals | 1 | 3 | 0 |
| src/items | 19 | 56 | 58 |
| src/rules | 13 | 146 | 0 |
| src/situations | 4 | 24 | 0 |
| src/sources | 1 | 11 | 0 |
| src/wiki | 6 | 199 | 0 |
| 测试夹具 | 14 | 23 | 0 |

导入跳过的 FTS/派生表及相关视图：`ask_vectors`、`change_log`、`chunks_fts`、`code_task_run_history`、`memories_fts`、`mock_set_sites`、`pages_fts`、`reqs_fts`、`search_seen`、`situation_feedback`、`stored_file_refs`、`vector_log`。

## 范围与后续

普通表导入跳过 FTS 与触发器写入的表，关联查询也列范围外。URL 应用函数、当前时间/随机函数和 SQLite 元数据另列。快照中的非基线表不导入；回放返回 missing-table（42P01）时列范围外，原因保留 PostgreSQL 给出的表名和错误文本。快照缺基线表等导入失败使该快照的读调用列范围外，原因保留完整错误内容；报告中的换行转为 `<br>`，绝对路径替换为测试路径占位符，表格分隔符转义。

写操作下一版按测试用例分段：段前双库同快照，按调用次序执行写，比较变化数和约束类别；段后核对所有受影响普通表及序列，再恢复下一段快照。FTS 和派生表待统一能力后纳入。

## 验收记录（2026-12-06，Asia/Shanghai）

| 检查 | 结果 |
| --- | --- |
| `npm run typecheck` | 合并及新增读测试后通过 |
| `npm run build` | 应用、网页及插件构建通过 |
| 指定 SQL/入口九文件批次 | 144 通过、0 失败、0 跳过 |
| 共同回归六文件批次 | 79 通过、0 失败、0 跳过 |
| 合并后受影响模块与覆盖测试十文件批次 | 115 通过、0 失败、0 跳过 |
| 当前 itemRuns 直接读测试所在文件复验 | 8 通过、0 失败、0 跳过 |
| `node scripts/sql-inventory.ts --check` | 通过，5,587 执行点：静态 4,955、动态 632、连接 4 |
| 全量 `node scripts/sql-pg-check.ts --record <临时文件> --json <临时结果>` | 27.1 秒；静态 PG 错误 0；录制新编译失败 38，见编译报告 |
| `node scripts/sql-pg-diff.ts --json <临时结果>` | 四文件 68 用例通过，整链路 86.5 秒；五类结果见开头 |

测试批次有重复用例，按各批命令报告，不相加为不同用例。以下命令的 JSON 输出路径省略；录制、测试 JSON、参数、快照和 CSV 都放系统临时目录。

```sh
npx vitest run test/sql-dialect.test.ts test/sql-pg-check.test.ts test/sql-record-check.test.ts test/sql-source-equivalence.test.ts test/sql-inventory.test.ts test/db-entry.test.ts test/sql-pg-diff.test.ts test/sql-pg-diff-cases.test.ts test/db-entry-transactions.test.ts --maxWorkers=2
npx vitest run test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2
OMEM_SQL_RECORD=<系统临时文件> npx vitest run test/db-entry.test.ts test/miss-scout.test.ts test/pending.test.ts test/sql-source-equivalence.test.ts test/sql-record-check.test.ts test/sql-record-coverage.test.ts test/sql-dynamic-coverage.test.ts test/sql-dynamic-navigation.test.ts test/sql-dynamic-read-gaps.test.ts test/sql-dynamic-read-lists.test.ts --maxWorkers=2
OMEM_SQL_RECORD=<系统临时文件> npx vitest run test/sql-dynamic-coverage.test.ts --maxWorkers=2
```

### 非基线夹具分类修正复验（T5）

自建表读回放收到 missing-table（42P01）时归为范围外，原因保留表名；快照缺基线表保留原始导入错误。两条新增回归使用 SQLite 临时库与 PostgreSQL 返回桩，不依赖 PostgreSQL。同名 CTE 正常比较，缺列错误仍计 PG 报错。

| 检查 | 结果 |
| --- | --- |
| `npm run typecheck`、`npm run build` | 均通过 |
| 下列 SQL/入口九文件批次 | 146 通过、0 失败、0 跳过（含两条新增夹具回归） |
| 下列共同回归六文件批次 | 79 通过、0 失败、0 跳过 |
| `node scripts/sql-inventory.ts --check` | 通过，5,587 执行点：静态 4,955、动态 632、连接 4 |
| `node scripts/sql-pg-check.ts --json <系统临时目录>/pg-check.json` | 13.7 秒；4,529 编译通过，语义提醒 1,036，PG 报错 0 |
| `node scripts/sql-pg-diff.ts --json <系统临时目录>/diff.json` | 四文件 68 用例通过、0 失败、0 跳过；89.4 秒，58 快照、98 条不同读 SQL、1,378 次范围内回放；相同 790、类型表示 28、不同 560、PG 报错 0、另有范围外 58 |

JSON 输出路径用系统临时目录占位。测试按以下原参数分批运行；没有重跑全量测试。

```sh
npx vitest run test/sql-dialect.test.ts test/sql-pg-check.test.ts test/sql-record-check.test.ts test/sql-source-equivalence.test.ts test/sql-inventory.test.ts test/db-entry.test.ts test/sql-pg-diff.test.ts test/sql-pg-diff-cases.test.ts test/db-entry-transactions.test.ts --maxWorkers=2
npx vitest run test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2
```
