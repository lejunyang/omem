# SQL 清单

由 `node scripts/sql-inventory.ts` 生成。扫描 `src/`、`plugins/`、`packages/` 的非测试 TypeScript，不连接数据库。逐条 JSON 用 `--json <路径>` 导出，不提交。

共 **5536** 个 SQL 执行点或迁移项，涉及 **491** 个文件；静态 **4908**（88.7%），动态 **628**（11.3%）。扫描 850 个文件。SQL 参数入口：`stmt`、`iterate`、`exec`、`sqliteAll`、`sqliteOne`、`sqliteRun`、`sqliteExec`、`all`、`one`、`run`。

执行点按调用位置和迁移数组元素计，不按运行次数，也不把一个 exec/迁移里的多条 SQL 拆开。变量传入即算动态，即使能追到字符串初始化；插值统一记为 `${…}`，额外保留可见静态片段。

方言基线按来源计数：共 **5477** 个像 SQL 的字符串或模板字面量，涉及 **501** 个文件。每种写法在同一个字面量内只计一次，同一来源被多个执行点使用也只计一次；不同位置的相同文本分别计数。数组元素、push、join、对象字段和函数返回值中的 SQL 片段均在自身位置识别，不依赖执行点追踪。

直接 prepare/exec 包含 db.ts 内的参数转发和迁移派发。SQL 参数还沿自定义转发函数追到调用方，带 sql 的类型化任务对象也纳入清点，因此同一执行链可以有多个位置。嵌入的 node:sqlite 子进程脚本另经 AST 扫描，标记 embedded；迁移的 map/join 保留生成模板而不执行代码。

静态、无已识别方言且为 DML 的“只换占位符”候选 **3429**（61.9%）。这是语法筛选估计，类型、排序和数据库语义仍需目标库预编译与回归；动态语句不会被判为完全标准。

## 按顶层目录

| 目录 | 语句 | 静态 | 动态 | 文件 |
| --- | ---: | ---: | ---: | ---: |
| src | 5536 | 4908 | 628 | 491 |
| plugins | 0 | 0 | 0 | 0 |
| packages | 0 | 0 | 0 | 0 |

## SQLite 特有写法

下表和方言基线均按来源字面量计数；执行点 JSON 的 sqlite 字段描述该执行点已展开的写法，用于翻译估算。两种口径不能相加。

| 写法 | 来源字面量数 | 文件数 | 前 5 个文件（字面量数） |
| --- | ---: | ---: | --- |
| json | 33 | 27 | `src/flows/engine.ts` (3)、`src/agents/credential-wait.ts` (2)、`src/agents/runs.ts` (2)、`src/core/db.ts` (2)、`src/sources/work.ts` (2) |
| json_extract | 701 | 248 | `src/core/db.ts` (40)、`src/agents/tools.ts` (25)、`src/agents/runs.ts` (17)、`src/agents/behavior-changes.ts` (15)、`src/agents/command-gate.ts` (15) |
| json_each | 296 | 136 | `src/wiki/distill.ts` (14)、`src/search/search.ts` (8)、`src/sources/profiles.ts` (8)、`src/core/db.ts` (7)、`src/agents/conversation-review.ts` (6) |
| json_tree | 0 | 0 | — |
| json_group_array | 6 | 6 | `src/agents/turn-focus.ts` (1)、`src/core/db.ts` (1)、`src/core/shares.ts` (1)、`src/remote/grants.ts` (1)、`src/search/search-log.ts` (1) |
| json_group_object | 1 | 1 | `src/insights/pairing.ts` (1) |
| json_object | 7 | 7 | `src/agents/long-tasks.ts` (1)、`src/agents/runs.ts` (1)、`src/core/db.ts` (1)、`src/core/notify.ts` (1)、`src/items/work.ts` (1) |
| json_array | 5 | 3 | `src/flows/blocker-facts.ts` (3)、`src/agents/sessions.ts` (1)、`src/core/message-origins.ts` (1) |
| json_set | 86 | 46 | `src/agents/command-gate.ts` (8)、`src/core/notify.ts` (5)、`src/agents/work-board.ts` (4)、`src/channels/lark-bot.ts` (4)、`src/core/db.ts` (4) |
| json_patch | 9 | 8 | `src/data/metrics.ts` (2)、`src/agents/asks.ts` (1)、`src/agents/auto-follow.ts` (1)、`src/agents/inbox.ts` (1)、`src/agents/supervisor-report.ts` (1) |
| json_insert | 3 | 2 | `src/agents/long-tasks.ts` (2)、`src/agents/work-board.ts` (1) |
| json_replace | 0 | 0 | — |
| json_remove | 16 | 9 | `src/agents/asks.ts` (3)、`src/core/db.ts` (3)、`src/core/notify.ts` (3)、`src/agents/behavior-changes.ts` (2)、`src/agents/long-tasks.ts` (1) |
| json_type | 27 | 19 | `src/core/db.ts` (7)、`src/agents/behavior-changes.ts` (2)、`src/agents/session-cleanup.ts` (2)、`src/agents/ai-policy.ts` (1)、`src/agents/egress-run.ts` (1) |
| json_valid | 3 | 2 | `src/core/db.ts` (2)、`src/data/omem-usage.ts` (1) |
| json_quote | 0 | 0 | — |
| json_array_length | 8 | 8 | `src/agents/behavior-changes.ts` (1)、`src/agents/code-works.ts` (1)、`src/auth/run-scope.ts` (1)、`src/core/db.ts` (1)、`src/core/message-origins.ts` (1) |
| json_error_position | 0 | 0 | — |
| json_pretty | 0 | 0 | — |
| jsonb | 0 | 0 | — |
| jsonb_extract | 0 | 0 | — |
| jsonb_set | 1 | 1 | `src/core/sql-dialect/index.ts` (1) |
| jsonb_patch | 0 | 0 | — |
| jsonb_array | 0 | 0 | — |
| jsonb_object | 0 | 0 | — |
| jsonb_group_array | 0 | 0 | — |
| jsonb_group_object | 0 | 0 | — |
| strftime | 13 | 6 | `src/core/db.ts` (8)、`src/channels/listen.ts` (1)、`src/flows/blocker-facts.ts` (1)、`src/items/store.ts` (1)、`src/server/http.ts` (1) |
| julianday | 7 | 7 | `src/agents/drift.ts` (1)、`src/agents/replay.ts` (1)、`src/agents/supervisor.ts` (1)、`src/core/db.ts` (1)、`src/core/health.ts` (1) |
| unixepoch | 2 | 2 | `src/channels/listen.ts` (1)、`src/situations/chat.ts` (1) |
| datetime | 7 | 3 | `src/channels/lark-actions.ts` (5)、`src/channels/lark-asks.ts` (1)、`src/sources/import.ts` (1) |
| date | 2 | 2 | `src/search/asks-backfill.ts` (1)、`src/wiki/questions.ts` (1) |
| time | 0 | 0 | — |
| timediff | 0 | 0 | — |
| group_concat | 5 | 5 | `src/agents/run-scope.ts` (1)、`src/channels/lark-code-progress.ts` (1)、`src/core/db.ts` (1)、`src/core/sql-dialect/index.ts` (1)、`src/situations/teaching.ts` (1) |
| bm25 | 7 | 3 | `src/search/search.ts` (4)、`src/agents/conversation-review.ts` (2)、`src/memory/quality.ts` (1) |
| snippet | 0 | 0 | — |
| highlight | 0 | 0 | — |
| ifnull | 1 | 1 | `src/core/sql-dialect/index.ts` (1) |
| iif | 0 | 0 | — |
| instr | 46 | 34 | `src/core/db.ts` (7)、`src/sources/attention.ts` (3)、`src/agents/tools.ts` (2)、`src/channels/listen-coach.ts` (2)、`src/core/space-candidates.ts` (2) |
| printf | 0 | 0 | — |
| typeof | 2 | 1 | `src/core/file-refs.ts` (2) |
| total | 0 | 0 | — |
| insert or ignore | 57 | 40 | `src/wiki/distill.ts` (5)、`src/core/db.ts` (4)、`src/situations/instances.ts` (4)、`src/memory/folders.ts` (3)、`src/agents/run-scope.ts` (2) |
| insert or replace | 33 | 25 | `src/core/media.ts` (3)、`src/search/embedding-index.ts` (3)、`src/agents/outcome-review.ts` (2)、`src/core/db.ts` (2)、`src/flows/definitions.ts` (2) |
| on conflict | 235 | 145 | `src/channels/lark-personal.ts` (11)、`src/sources/homing.ts` (7)、`src/core/sql-dialect/index.ts` (6)、`src/agents/jobs.ts` (5)、`src/auth/lark-readers-sync.ts` (5) |
| returning | 9 | 9 | `src/agents/asks.ts` (1)、`src/agents/long-tasks.ts` (1)、`src/agents/review-fix.ts` (1)、`src/browser/watch-results.ts` (1)、`src/core/sql-dialect/lexer.ts` (1) |
| rowid | 128 | 60 | `src/core/file-refs.ts` (8)、`src/core/pull-data.ts` (6)、`src/search/asks-index.ts` (6)、`src/wiki/store.ts` (6)、`src/agents/conversation-review.ts` (5) |
| glob | 28 | 23 | `src/core/db.ts` (3)、`src/agents/board-lark-read.ts` (2)、`src/items/assigned-sweep.ts` (2)、`src/items/chat-follow-state.ts` (2)、`src/agents/accounts.ts` (1) |
| pragma | 16 | 9 | `src/core/db.ts` (3)、`src/core/pull-snapshot.ts` (3)、`src/core/sqlite-file.ts` (3)、`src/core/pull-data.ts` (2)、`src/auth/vault.ts` (1) |
| match | 7 | 3 | `src/search/search.ts` (4)、`src/agents/conversation-review.ts` (2)、`src/memory/quality.ts` (1) |
| fts5 | 2 | 1 | `src/core/db.ts` (2) |
| without rowid | 2 | 2 | `src/core/file-refs.ts` (1)、`src/core/sql-dialect/lexer.ts` (1) |
| create trigger | 15 | 3 | `src/core/db.ts` (13)、`src/core/file-refs.ts` (1)、`src/situations/schema.ts` (1) |
| create view | 4 | 2 | `src/core/db.ts` (2)、`src/core/file-refs.ts` (2) |
| attach | 2 | 2 | `src/core/pull-snapshot.ts` (1)、`src/core/pull.ts` (1) |
| vacuum | 5 | 5 | `src/cli-main.ts` (1)、`src/core/pull-data.ts` (1)、`src/core/pull-snapshot.ts` (1)、`src/core/sql-dialect/index.ts` (1)、`src/core/sqlite-file.ts` (1) |
| indexed by | 65 | 26 | `src/search/embedding-index.ts` (14)、`src/agents/outcome-review.ts` (9)、`src/agents/reply-outcomes.ts` (4)、`src/agents/supervisor.ts` (4)、`src/wiki/distill.ts` (4) |
| collate nocase | 4 | 3 | `src/search/browser-context-query.ts` (2)、`src/core/db.ts` (1)、`src/core/sql-dialect/index.ts` (1) |
| partial-index | 81 | 4 | `src/core/db.ts` (78)、`src/core/file-refs.ts` (1)、`src/plugins/hook-schema.ts` (1)、`src/situations/schema.ts` (1) |
| other-sqlite | 101 | 45 | `src/core/db.ts` (22)、`src/core/pull-snapshot.ts` (7)、`src/core/file-refs.ts` (5)、`src/core/pull-data.ts` (4)、`src/core/storage-scan.ts` (4) |

## 动态语句按文件排行（前 30）

| 文件 | 动态语句 |
| --- | ---: |
| src/core/db.ts | 34 |
| src/core/pull.ts | 23 |
| src/core/pull-data.ts | 18 |
| src/agents/tools.ts | 13 |
| src/items/lifecycle.ts | 13 |
| src/search/search.ts | 11 |
| src/sources/homing.ts | 11 |
| src/agents/runs.ts | 10 |
| src/agents/code-works.ts | 9 |
| src/flows/follow.ts | 9 |
| src/items/pending.ts | 9 |
| src/agents/evolution.ts | 8 |
| src/channels/lark-knowledge.ts | 8 |
| src/core/pull-snapshot.ts | 8 |
| src/agents/work-board.ts | 7 |
| src/learn/cards.ts | 7 |
| src/mentions/reply-learn.ts | 7 |
| src/search/embedding-index.ts | 7 |
| src/situations/instances.ts | 7 |
| src/agents/profile-jobs.ts | 6 |
| src/core/notify.ts | 6 |
| src/items/places.ts | 6 |
| src/memory/recall-stats.ts | 6 |
| src/server/http.ts | 6 |
| src/sources/attention.ts | 6 |
| src/agents/ask-expiry.ts | 5 |
| src/agents/progress.ts | 5 |
| src/agents/supervisor.ts | 5 |
| src/channels/listen-assist.ts | 5 |
| src/channels/listen-http.ts | 5 |

## 直接开连接（4 处）

| 文件 | 行 | 函数 | 嵌入脚本 |
| --- | ---: | --- | --- |
| src/core/db.ts | 3196 | openSqliteFile | 否 |
| src/core/pull-snapshot.ts | 34 | 模块顶层 | 是 |
| src/core/pull-snapshot.ts | 68 | 模块顶层 | 是 |
| src/core/pull-snapshot.ts | 71 | 模块顶层 | 是 |

## 入口之外的直接调用

其余模块必须为 0；专用模块与显式例外按基线只减不增。专用模块的非嵌入连接同样必须经 openSqliteFile。

| 调用 | SQLite 文件专用模块 | 其余模块 | 显式例外 |
| --- | ---: | ---: | ---: |
| prepare | 10 | 0 | 0 |
| exec | 15 | 0 | 0 |
| connection | 3 | 0 | 0 |
| isTransaction | 0 | 0 | 0 |
| driver | 0 | 0 | 0 |

### SQLite 文件专用模块

| 文件 | 理由 |
| --- | --- |
| src/core/pull.ts | 将设备快照附加到本机文件并合并、覆盖 |
| src/core/pull-data.ts | 准备设备 SQLite 副本，按目录与行号换算标识 |
| src/core/pull-snapshot.ts | 独立子进程生成可传输的 SQLite 文件快照 |
| src/core/pull-repos.ts | 恢复随快照传输的 Git 仓库并登记文件副本 |
| src/core/storage-scan.ts | 只读扫描 SQLite 文件页、dbstat 与附件占用 |
| src/core/file-refs-worker.ts | 直接打开本机库文件执行引用索引回填 |
| src/search/read-worker.ts | 独立进程打开本机只读文件，执行检索任务 |
| src/migrate-v1.ts | 只读打开 v1 文件进行一次性导入 |
| src/auth/vault.ts | 独立密钥库文件，有自己的表结构与连接生命周期 |
| src/core/sqlite-file.ts | 按文件只读查询、空闲页统计与 vacuum 压缩 |

### 入口函数用量

按入口外的源码调用位置计，含 SQLite 文件专用模块；句柄的 get/all/run/iterate 次数由实际循环决定，不计为再次编译。

| 函数 | 调用位置 |
| --- | ---: |
| all | 1438 |
| exec | 5 |
| inTx | 4 |
| iterate | 9 |
| one | 2057 |
| openDb | 9 |
| openSqliteFile | 6 |
| run | 1599 |
| sqliteAll | 4 |
| sqliteExec | 7 |
| sqliteFunction | 3 |
| sqliteOne | 7 |
| sqliteRun | 2 |
| stmt | 44 |
| tx | 136 |
| withinTx | 85 |

### 显式例外

无。快照子进程的三处连接属于专用模块内的嵌入脚本，保留原样。

## 迁移中的 DDL（254 项迁移）

一项迁移可同时包含 DDL 和数据搬迁。下表列迁移项中已展开的写法，包含表达式索引、触发器体和生成模板；条数按迁移项计。经对象字段或任意函数返回值拼入的片段可能未展开，其方言仍在来源字面量表和基线中计数。

| 写法 | 迁移项数 | 迁移序号 |
| --- | ---: | --- |
| json | 2 | 155, 177 |
| json_extract | 43 | 15, 22, 34, 35, 38, 48, 55, 56, 61, 64, 72, 93, 94, 95, 105, 111, 114, 144, 150, 152, 153, 155, 157, 162, 166, 167, 169, 171, 172, 180, 184, 187, 190, 194, 197, 198, 204, 208, 209, 214, 215, 233, 237 |
| json_each | 7 | 155, 171, 205, 231, 237, 240, 241 |
| json_group_array | 1 | 155 |
| json_object | 1 | 95 |
| json_set | 5 | 14, 15, 155, 171, 190 |
| json_remove | 3 | 17, 28, 61 |
| json_type | 7 | 17, 163, 166, 193, 194, 207, 208 |
| json_valid | 2 | 22, 34 |
| json_array_length | 2 | 184, 231 |
| strftime | 8 | 4, 19, 33, 40, 60, 65, 110, 214 |
| julianday | 1 | 171 |
| group_concat | 1 | 38 |
| instr | 7 | 14, 17, 64, 174, 177, 209, 231 |
| typeof | 1 | 148 |
| insert or ignore | 5 | 48, 64, 148, 237, 240 |
| insert or replace | 3 | 33, 149, 240 |
| on conflict | 1 | 168 |
| rowid | 6 | 1, 40, 54, 60, 148, 149 |
| glob | 4 | 148, 169, 209, 231 |
| fts5 | 2 | 1, 54 |
| without rowid | 1 | 148 |
| create trigger | 15 | 40, 60, 65, 86, 99, 110, 148, 168, 180, 184, 205, 214, 237, 240, 241 |
| create view | 4 | 148, 149, 180, 194 |
| collate nocase | 1 | 204 |
| partial-index | 81 | 12, 35, 37, 40, 48, 52, 53, 60, 64, 67, 70, 73, 75, 93, 94, 95, 96, 98, 100, 104, 105, 110, 111, 112, 116, 140, 144, 145, 146, 148, 152, 153, 154, 157, 159, 160, 161, 162, 163, 164, 166, 167, 169, 170, 171, 172, 174, 175, 177, 178, 180, 184, 185, 188, 193, 195, 196, 197, 198, 199, 202, 204, 207, 208, 209, 213, 214, 215, 216, 217, 220, 224, 229, 230, 233, 234, 238, 240, 244, 248, 250 |
| other-sqlite | 20 | 16, 20, 22, 27, 29, 33, 34, 40, 59, 60, 63, 65, 102, 115, 117, 149, 154, 205, 230, 240 |

## 覆盖范围

执行点的静态片段通过 TypeScript 符号追踪变量初值、字符串相加、追加、分支和生成回调。SQL 参数沿转发函数向上追踪，包括嵌入模板或相加后再执行的参数；包含 88 个转发调用点和 4 个任务对象。35 个执行位置完全未展开，其他带插值的骨架也在 JSON 中标记 unresolved。

来源字面量独立扫描，以 SQL 起始关键字、条件/排序等子句，或带 SQL 语法字符的已识别方言筛选。纯表名、纯列名和拼在不同字面量之间才形成的方言词可能漏掉；SQL 形状的示例或数据文本也会保守计入。来源记录含行、列、骨架和写法，在 JSON 的 literals 中，不增加执行点总数。

直接 prepare/exec 调用和解构借出共用方法签名判断：识别 node:sqlite 声明或首参数接收字符串的结构类型；直接调用另按 SQL 关键字开头的实参兜底。RegExp.exec 始终排除，结构相同的其他 API 可能保守计入。

对象解构覆盖匿名类型、Pick、泛型约束、交叉类型、重命名及函数参数；计算键支持字符串字面量和字符串常量。isTransaction、location 和其他驱动能力借出按 node:sqlite 的 DatabaseSync / StatementSync 声明识别。catch 的 unknown/any 无法静态溯源，不在解构识别范围。db.ts 自身不纳入入口外直接调用。

执行点清单仍不展开数组 push/join、对象字段、任意函数返回值和运行时配置，不保证列出完整语句或全部执行调用；这些位置的独立 SQL 字面量会受方言基线约束。外部文件、跨语言脚本和纯运行时生成的写法不在此检查范围。SQLite 子进程脚本经单独 AST 扫描，外层脚本文本不重复计数；识别表在 SQLITE_PATTERNS 常量中，other-sqlite 收录目录表、扩展函数、IS 参数比较等可疑方言。
