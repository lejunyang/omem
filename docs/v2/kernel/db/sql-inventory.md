# SQL 清单

由 `node scripts/sql-inventory.ts` 生成。扫描 `src/`、`plugins/`、`packages/` 的非测试 TypeScript，不连接数据库。逐条 JSON 用 `--json <路径>` 导出，不提交。

共 **7155** 个 SQL 执行点或迁移项，涉及 **1000** 个文件；静态 **6346**（88.7%），动态 **809**（11.3%）。扫描 2177 个文件。SQL 参数入口：`stmt`、`iterate`、`exec`、`sqliteAll`、`sqliteOne`、`sqliteRun`、`sqliteExec`、`all`、`one`、`run`。

执行点按调用位置和迁移数组元素计，不按运行次数，也不把一个 exec/迁移里的多条 SQL 拆开。变量传入即算动态，即使能追到字符串初始化；插值统一记为 `${…}`，额外保留可见静态片段。

方言基线按来源计数：共 **7122** 个像 SQL 的字符串或模板字面量，涉及 **1030** 个文件。每种写法在同一个字面量内只计一次，同一来源被多个执行点使用也只计一次；不同位置的相同文本分别计数。数组元素、push、join、对象字段和函数返回值中的 SQL 片段均在自身位置识别，不依赖执行点追踪。

直接 prepare/exec 包含 db.ts 内的参数转发和迁移派发。SQL 参数还沿自定义转发函数追到调用方，带 sql 的类型化任务对象也纳入清点，因此同一执行链可以有多个位置。嵌入的 node:sqlite 子进程脚本另经 AST 扫描，标记 embedded；迁移的 map/join 保留生成模板而不执行代码。

静态、无已识别方言且为 DML 的“只换占位符”候选 **5017**（70.1%）。这是语法筛选估计，类型、排序和数据库语义仍需目标库预编译与回归；动态语句不会被判为完全标准。

## 按顶层目录

| 目录 | 语句 | 静态 | 动态 | 文件 |
| --- | ---: | ---: | ---: | ---: |
| src | 7155 | 6346 | 809 | 1000 |
| plugins | 0 | 0 | 0 | 0 |
| packages | 0 | 0 | 0 | 0 |

## SQLite 特有写法

下表和方言基线均按来源字面量计数；执行点 JSON 的 sqlite 字段描述该执行点已展开的写法，用于翻译估算。两种口径不能相加。

| 写法 | 来源字面量数 | 文件数 | 前 5 个文件（字面量数） |
| --- | ---: | ---: | --- |
| json | 33 | 28 | `src/context/sources/work.ts` (2)、`src/kernel/agent/credentials/credential-wait.ts` (2)、`src/kernel/agent/run/runs.ts` (2)、`src/kernel/asks/group/steps.ts` (2)、`src/loops/flows/engine/execution.ts` (2) |
| json_extract | 689 | 317 | `src/loops/improve/behavior-changes.ts` (14)、`src/adapters/channels/lark/cards/lark-asks.ts` (11)、`src/kernel/asks/ask-expiry.ts` (11)、`src/kernel/asks/asks.ts` (11)、`src/kernel/asks/notify.ts` (11) |
| json_each | 309 | 166 | `src/context/sources/profiles.ts` (8)、`src/context/wiki/distill.ts` (7)、`src/kernel/identity/chat-readers.ts` (7)、`src/context/search/search.ts` (6)、`src/context/sources/run-context.ts` (6) |
| json_tree | 0 | 0 | — |
| json_group_array | 6 | 6 | `src/adapters/remote/grants.ts` (1)、`src/context/wiki/miss-leads.ts` (1)、`src/kernel/agent/session/turn-focus.ts` (1)、`src/kernel/db/migrations/0322-0346/0322.ts` (1)、`src/kernel/db/migrations/0322-0346/0327.ts` (1) |
| json_group_object | 1 | 1 | `src/loops/insights/pairing.ts` (1) |
| json_object | 5 | 5 | `src/context/items/work/work.ts` (1)、`src/context/search/asks/asks-backfill.ts` (1)、`src/kernel/agent/runs/read.ts` (1)、`src/kernel/asks/notify.ts` (1)、`src/loops/supervise/long-tasks.ts` (1) |
| json_array | 5 | 3 | `src/loops/flows/blocker-facts.ts` (3)、`src/kernel/agent/session/history.ts` (1)、`src/kernel/base/message-origins.ts` (1) |
| json_set | 89 | 52 | `src/kernel/agent/command-gate/requests.ts` (6)、`src/kernel/asks/notify.ts` (5)、`src/context/work/work-board.ts` (4)、`src/adapters/channels/lark/bot/replies.ts` (3)、`src/context/sources/work.ts` (3) |
| json_patch | 9 | 9 | `src/adapters/channels/lark/messages/lark-messages.ts` (1)、`src/context/metrics/agent-collection.ts` (1)、`src/context/metrics/collect.ts` (1)、`src/kernel/agent/session/inbox.ts` (1)、`src/kernel/asks/asks.ts` (1) |
| json_insert | 3 | 2 | `src/loops/supervise/long-tasks.ts` (2)、`src/context/work/work-board.ts` (1) |
| json_replace | 0 | 0 | — |
| json_remove | 16 | 11 | `src/kernel/asks/asks.ts` (3)、`src/kernel/asks/notify.ts` (3)、`src/loops/improve/behavior-changes.ts` (2)、`src/adapters/channels/lark/bot/messages.ts` (1)、`src/context/items/today.ts` (1) |
| json_type | 24 | 21 | `src/context/work/peer-work.ts` (2)、`src/kernel/agent/session/session-cleanup.ts` (2)、`src/loops/improve/behavior-changes.ts` (2)、`src/adapters/remote/bridge/browser-bridge-gate.ts` (1)、`src/context/metrics/omem-usage.ts` (1) |
| json_valid | 2 | 1 | `src/context/metrics/omem-usage.ts` (2) |
| json_quote | 0 | 0 | — |
| json_array_length | 6 | 6 | `src/kernel/base/message-origins.ts` (1)、`src/kernel/identity/run-scope.ts` (1)、`src/loops/coding/tasks/code-works.ts` (1)、`src/loops/flows/engine/view.ts` (1)、`src/loops/improve/behavior-changes.ts` (1) |
| json_error_position | 0 | 0 | — |
| json_pretty | 0 | 0 | — |
| jsonb | 0 | 0 | — |
| jsonb_extract | 0 | 0 | — |
| jsonb_set | 0 | 0 | — |
| jsonb_patch | 0 | 0 | — |
| jsonb_array | 0 | 0 | — |
| jsonb_object | 0 | 0 | — |
| jsonb_group_array | 0 | 0 | — |
| jsonb_group_object | 0 | 0 | — |
| strftime | 5 | 5 | `src/adapters/channels/lark/http/capture.ts` (1)、`src/context/items/store.ts` (1)、`src/loops/flows/blocker-facts.ts` (1)、`src/loops/intake/listen.ts` (1)、`src/loops/situations/chat.ts` (1) |
| julianday | 6 | 6 | `src/context/metrics/omem-usage.ts` (1)、`src/context/search/browser/browser-context-query.ts` (1)、`src/kernel/base/diagnostics/health.ts` (1)、`src/loops/improve/drift.ts` (1)、`src/loops/improve/replay/questions.ts` (1) |
| unixepoch | 2 | 2 | `src/loops/intake/listen.ts` (1)、`src/loops/situations/chat.ts` (1) |
| datetime | 6 | 3 | `src/adapters/channels/lark/bot/actions/context.ts` (4)、`src/adapters/channels/lark/bot/actions/chat.ts` (1)、`src/adapters/channels/lark/cards/lark-asks.ts` (1) |
| date | 0 | 0 | — |
| time | 0 | 0 | — |
| timediff | 0 | 0 | — |
| group_concat | 4 | 4 | `src/adapters/channels/lark/cards/lark-code-progress.ts` (1)、`src/kernel/agent/run/run-scope.ts` (1)、`src/kernel/db/sql-dialect/rules.ts` (1)、`src/loops/situations/teaching.ts` (1) |
| bm25 | 2 | 2 | `src/context/search/postgres/postgres-pg-textsearch-schema.ts` (1)、`src/context/search/sqlite-text-index.ts` (1) |
| snippet | 0 | 0 | — |
| highlight | 0 | 0 | — |
| ifnull | 1 | 1 | `src/kernel/db/sql-dialect/rules.ts` (1) |
| iif | 0 | 0 | — |
| instr | 37 | 30 | `src/context/sources/intake/attention.ts` (3)、`src/app/tools/search.ts` (2)、`src/context/sources/work.ts` (2)、`src/kernel/identity/space-candidates.ts` (2)、`src/loops/intake/listen-coach.ts` (2) |
| printf | 0 | 0 | — |
| typeof | 3 | 3 | `src/kernel/db/file-refs.ts` (1)、`src/kernel/db/sql-dialect/rules.ts` (1)、`src/kernel/db/sql-driver/import-sqlite.ts` (1) |
| total | 0 | 0 | — |
| insert or ignore | 53 | 43 | `src/context/wiki/distill.ts` (4)、`src/context/memory/folders.ts` (3)、`src/loops/situations/instances.ts` (3)、`src/adapters/channels/lark/messages/lark-watch.ts` (2)、`src/context/sources/intake/archive.ts` (2) |
| insert or replace | 29 | 23 | `src/kernel/base/media/media.ts` (3)、`src/context/search/vectors/embedding-index.ts` (2)、`src/loops/flows/definitions.ts` (2)、`src/loops/flows/signals.ts` (2)、`src/loops/improve/outcome-review.ts` (2) |
| on conflict | 247 | 165 | `src/adapters/channels/lark/lark-personal.ts` (8)、`src/context/sources/intake/homing.ts` (7)、`src/adapters/channels/lark/auth/lark-readers-sync.ts` (5)、`src/adapters/channels/lark/docs/lark-wiki.ts` (5)、`src/context/sources/intake/archive.ts` (4) |
| returning | 9 | 9 | `src/adapters/remote/watch/watch-results.ts` (1)、`src/context/items/providers.ts` (1)、`src/kernel/asks/asks.ts` (1)、`src/kernel/db/sql-dialect/lexer.ts` (1)、`src/kernel/db/sql-dialect/shape.ts` (1) |
| rowid | 102 | 60 | `src/context/search/sqlite-text-index.ts` (8)、`src/kernel/peers/pull-data.ts` (6)、`src/loops/coding/checks/code-ci.ts` (4)、`src/loops/improve/replay/questions.ts` (4)、`src/adapters/channels/lark/identity/lark-people.ts` (3) |
| glob | 23 | 20 | `src/adapters/channels/lark/board-lark-read.ts` (2)、`src/context/items/members/assigned-sweep.ts` (2)、`src/context/items/work/chat-follow-state.ts` (2)、`src/adapters/channels/lark/docs/import.ts` (1)、`src/adapters/channels/lark/identity/grants.ts` (1) |
| pragma | 25 | 12 | `src/kernel/db/sqlite-file.ts` (5)、`src/core/db.ts` (3)、`src/kernel/db/sql-driver/import-sqlite.ts` (3)、`src/kernel/peers/pull-snapshot.ts` (3)、`src/loops/improve/worlds/build.ts` (3) |
| match | 2 | 1 | `src/context/search/sqlite-text-index.ts` (2) |
| fts5 | 1 | 1 | `src/context/search/sqlite-text-index.ts` (1) |
| without rowid | 1 | 1 | `src/kernel/db/sql-dialect/lexer.ts` (1) |
| create trigger | 0 | 0 | — |
| create view | 0 | 0 | — |
| attach | 3 | 3 | `src/kernel/peers/pull-data.ts` (1)、`src/kernel/peers/pull-snapshot.ts` (1)、`src/kernel/peers/pull.ts` (1) |
| vacuum | 5 | 5 | `src/app/cli/service.ts` (1)、`src/kernel/db/sql-dialect/index.ts` (1)、`src/kernel/db/sqlite-file.ts` (1)、`src/kernel/peers/pull-data.ts` (1)、`src/kernel/peers/pull-snapshot.ts` (1) |
| indexed by | 70 | 35 | `src/context/search/vectors/embedding-index.ts` (12)、`src/loops/improve/outcome-review.ts` (9)、`src/loops/chat/reply-outcomes.ts` (4)、`src/loops/supervise/supervisor.ts` (4)、`src/context/search/browser/browser-context-query.ts` (3) |
| collate nocase | 3 | 2 | `src/context/search/browser/browser-context-query.ts` (2)、`src/kernel/db/sql-dialect/rules.ts` (1) |
| partial-index | 4 | 4 | `src/kernel/db/migrations/0300.ts` (1)、`src/kernel/db/migrations/0322-0346/0322.ts` (1)、`src/kernel/db/migrations/0322-0346/0323.ts` (1)、`src/kernel/db/migrations/0322-0346/0327.ts` (1) |
| other-sqlite | 78 | 47 | `src/kernel/peers/pull-snapshot.ts` (7)、`src/kernel/peers/pull-data.ts` (5)、`src/kernel/db/storage-scan.ts` (4)、`src/context/sources/work.ts` (3)、`src/kernel/base/media/media.ts` (3) |

## 动态语句按文件排行（前 30）

| 文件 | 动态语句 |
| --- | ---: |
| src/kernel/peers/pull.ts | 24 |
| src/core/db.ts | 18 |
| src/kernel/peers/pull-data.ts | 18 |
| src/context/items/changes/lifecycle.ts | 13 |
| src/context/search/postgres/postgres-bm25-text-index.ts | 13 |
| src/context/search/sqlite-text-index.ts | 13 |
| src/context/sources/intake/homing.ts | 11 |
| src/context/items/pending.ts | 9 |
| src/kernel/peers/pull-snapshot.ts | 9 |
| src/loops/coding/tasks/code-works.ts | 9 |
| src/adapters/channels/lark/hooks/erasure.ts | 8 |
| src/context/erasure/cited.ts | 8 |
| src/context/search/vectors/embedding-index.ts | 8 |
| src/loops/flows/follow/sources.ts | 8 |
| src/loops/improve/evolution.ts | 8 |
| src/loops/mentions/reply-learn.ts | 8 |
| src/context/erasure/held.ts | 7 |
| src/context/search/search.ts | 7 |
| src/context/work/work-board.ts | 7 |
| src/kernel/db/sql-driver/import-sqlite.ts | 7 |
| src/kernel/db/sql-driver/index.ts | 7 |
| src/loops/situations/instances.ts | 7 |
| src/context/items/members/places.ts | 6 |
| src/context/memory/recall-stats.ts | 6 |
| src/context/sources/intake/attention.ts | 6 |
| src/kernel/asks/notify.ts | 6 |
| src/loops/learn/cards.ts | 6 |
| src/adapters/channels/lark/messages/lark-mentions.ts | 5 |
| src/adapters/remote/grants.ts | 5 |
| src/context/erasure/plan.ts | 5 |

## 直接开连接（4 处）

| 文件 | 行 | 函数 | 嵌入脚本 |
| --- | ---: | --- | --- |
| src/core/db.ts | 96 | openSqliteFile | 否 |
| src/kernel/peers/pull-snapshot.ts | 34 | 模块顶层 | 是 |
| src/kernel/peers/pull-snapshot.ts | 70 | 模块顶层 | 是 |
| src/kernel/peers/pull-snapshot.ts | 73 | 模块顶层 | 是 |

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
| src/kernel/peers/pull.ts | 将设备快照附加到本机文件并合并、覆盖 |
| src/kernel/peers/pull-data.ts | 准备设备 SQLite 副本，按目录与行号换算标识 |
| src/kernel/peers/pull-snapshot.ts | 独立子进程生成可传输的 SQLite 文件快照 |
| src/kernel/peers/pull-repos.ts | 恢复随快照传输的 Git 仓库并登记文件副本 |
| src/kernel/db/storage-scan.ts | 只读扫描 SQLite 文件页、dbstat 与附件占用 |
| src/kernel/db/file-refs-worker.ts | 直接打开本机库文件执行引用索引回填 |
| src/context/search/read-worker.ts | 独立进程打开本机只读文件，执行检索任务 |
| src/kernel/identity/vault.ts | 独立密钥库文件，有自己的表结构与连接生命周期 |
| src/kernel/db/sqlite-file.ts | 按文件只读查询、空闲页统计与 vacuum 压缩 |
| src/loops/improve/worlds/scope.ts | 只读打开冻结的来源库，按它实际有的表和列圈出范围 |
| src/loops/improve/worlds/freeze.ts | 只读打开冻结的来源库，在一个读事务里逐表导出 |
| src/loops/improve/worlds/build.ts | 把冻结的行灌进刚建的 SQLite 数据目录 |

### 入口函数用量

按入口外的源码调用位置计，含 SQLite 文件专用模块；句柄的 get/all/run/iterate 次数由实际循环决定，不计为再次编译。

| 函数 | 调用位置 |
| --- | ---: |
| all | 1995 |
| dbBackend | 10 |
| exec | 21 |
| inTx | 6 |
| iterate | 51 |
| noteWalUse | 1 |
| one | 2715 |
| openDb | 9 |
| openSqliteFile | 11 |
| requireSqlite | 3 |
| run | 2088 |
| setKv | 62 |
| sqlDriverDb | 5 |
| sqliteAll | 10 |
| sqliteExec | 11 |
| sqliteFilePath | 2 |
| sqliteFunction | 3 |
| sqliteOne | 17 |
| sqliteRun | 3 |
| sqliteUpgradeMessage | 1 |
| stmt | 58 |
| tx | 195 |
| walFileBytes | 3 |
| walFrameBytes | 1 |
| withinTx | 142 |

### 显式例外

无。快照子进程的三处连接属于专用模块内的嵌入脚本，保留原样。

## 迁移中的 DDL（31 项迁移）

只统计 SQLite 基线之后追加的迁移，序号沿用 user_version。每项可同时包含 DDL 和数据搬迁。下表按迁移项统计已展开的表达式索引、触发器体和生成模板。经对象字段或函数返回值拼入的片段可能未展开，其方言仍在来源字面量表和基线中计数。

| 写法 | 迁移项数 | 迁移序号 |
| --- | ---: | --- |
| json_extract | 7 | 298, 300, 306, 322, 323, 325, 327 |
| json_each | 3 | 306, 322, 325 |
| json_group_array | 2 | 322, 327 |
| json_set | 1 | 298 |
| json_remove | 1 | 306 |
| on conflict | 1 | 306 |
| partial-index | 4 | 300, 322, 323, 327 |

## 覆盖范围

执行点的静态片段通过 TypeScript 符号追踪变量初值、字符串相加、追加、分支和生成回调。SQL 参数沿转发函数向上追踪，包括嵌入模板或相加后再执行的参数；包含 129 个转发调用点和 24 个任务对象。62 个执行位置完全未展开，其他带插值的骨架也在 JSON 中标记 unresolved。

来源字面量独立扫描，以 SQL 起始关键字、条件/排序等子句，或带 SQL 语法字符的已识别方言筛选。纯表名、纯列名和拼在不同字面量之间才形成的方言词可能漏掉；SQL 形状的示例或数据文本也会保守计入。来源记录含行、列、骨架和写法，在 JSON 的 literals 中，不增加执行点总数。

直接 prepare/exec 调用和解构借出共用方法签名判断：识别 node:sqlite 声明或首参数接收字符串的结构类型；直接调用另按 SQL 关键字开头的实参兜底。RegExp.exec 始终排除，结构相同的其他 API 可能保守计入。

对象解构覆盖匿名类型、Pick、泛型约束、交叉类型、重命名及函数参数；计算键支持字符串字面量和字符串常量。isTransaction、location 和其他驱动能力借出按 node:sqlite 的 DatabaseSync / StatementSync 声明识别。catch 的 unknown/any 无法静态溯源，不在解构识别范围。db.ts 自身不纳入入口外直接调用。

执行点清单仍不展开数组 push/join、对象字段、任意函数返回值和运行时配置，不保证列出完整语句或全部执行调用；这些位置的独立 SQL 字面量会受方言基线约束。外部文件、跨语言脚本和纯运行时生成的写法不在此检查范围。SQLite 子进程脚本经单独 AST 扫描，外层脚本文本不重复计数；识别表在 SQLITE_PATTERNS 常量中，other-sqlite 收录目录表、扩展函数、IS 参数比较等可疑方言。
