# SQL 清单

由 `node scripts/sql-inventory.ts` 生成。扫描 `src/`、`plugins/`、`packages/` 的非测试 TypeScript，不连接数据库。逐条 JSON 用 `--json <路径>` 导出，不提交。

共 **5332** 个 SQL 执行点或迁移项，涉及 **474** 个文件；静态 **4743**（89.0%），动态 **589**（11.0%）。扫描 811 个文件。SQL 参数入口：`all`、`one`、`run`。

计数按调用位置和迁移数组元素，不按运行次数，也不把一个 exec/迁移里的多条 SQL 拆开。每种特有写法在同一条内只计一次，多个类别可以重叠。变量传入即算动态，即使能追到字符串初始化；插值统一记为 `${…}`，额外保留可见静态片段。

直接 prepare/exec 包含 db.ts 内的参数转发和迁移派发。SQL 参数还沿自定义转发函数追到调用方，带 sql 的类型化任务对象也纳入清点，因此同一执行链可以有多个位置。嵌入的 node:sqlite 子进程脚本另经 AST 扫描，标记 embedded；迁移的 map/join 保留生成模板而不执行代码。

静态、无已识别方言且为 DML 的“只换占位符”候选 **3309**（62.1%）。这是语法筛选估计，类型、排序和数据库语义仍需目标库预编译与回归；动态语句不会被判为完全标准。

## 按顶层目录

| 目录 | 语句 | 静态 | 动态 | 文件 |
| --- | ---: | ---: | ---: | ---: |
| src | 5332 | 4743 | 589 | 474 |
| plugins | 0 | 0 | 0 | 0 |
| packages | 0 | 0 | 0 | 0 |

## SQLite 特有写法

| 写法 | 条数 | 文件数 | 前 5 个文件（条数） |
| --- | ---: | ---: | --- |
| json | 31 | 25 | `src/flows/engine.ts` (3)、`src/agents/credential-wait.ts` (2)、`src/agents/runs.ts` (2)、`src/core/db.ts` (2)、`src/sources/work.ts` (2) |
| json_extract | 656 | 237 | `src/core/db.ts` (43)、`src/agents/tools.ts` (23)、`src/agents/command-gate.ts` (15)、`src/agents/ask-expiry.ts` (12)、`src/agents/behavior-changes.ts` (12) |
| json_each | 250 | 123 | `src/wiki/distill.ts` (14)、`src/search/search.ts` (8)、`src/sources/profiles.ts` (8)、`src/core/db.ts` (7)、`src/auth/chat-readers.ts` (6) |
| json_tree | 0 | 0 | — |
| json_group_array | 5 | 5 | `src/agents/turn-focus.ts` (1)、`src/core/db.ts` (1)、`src/core/shares.ts` (1)、`src/remote/grants.ts` (1)、`src/search/search-log.ts` (1) |
| json_group_object | 0 | 0 | — |
| json_object | 6 | 6 | `src/agents/long-tasks.ts` (1)、`src/agents/runs.ts` (1)、`src/core/db.ts` (1)、`src/core/notify.ts` (1)、`src/items/work.ts` (1) |
| json_array | 5 | 3 | `src/flows/blocker-facts.ts` (3)、`src/agents/sessions.ts` (1)、`src/core/message-origins.ts` (1) |
| json_set | 82 | 43 | `src/agents/command-gate.ts` (8)、`src/core/db.ts` (5)、`src/core/notify.ts` (5)、`src/agents/work-board.ts` (4)、`src/channels/lark-bot.ts` (4) |
| json_patch | 9 | 8 | `src/data/metrics.ts` (2)、`src/agents/asks.ts` (1)、`src/agents/auto-follow.ts` (1)、`src/agents/inbox.ts` (1)、`src/agents/supervisor-report.ts` (1) |
| json_insert | 3 | 2 | `src/agents/long-tasks.ts` (2)、`src/agents/work-board.ts` (1) |
| json_replace | 0 | 0 | — |
| json_remove | 16 | 9 | `src/agents/asks.ts` (3)、`src/core/db.ts` (3)、`src/core/notify.ts` (3)、`src/agents/behavior-changes.ts` (2)、`src/agents/long-tasks.ts` (1) |
| json_type | 25 | 17 | `src/core/db.ts` (7)、`src/agents/behavior-changes.ts` (2)、`src/agents/session-cleanup.ts` (2)、`src/agents/ai-policy.ts` (1)、`src/agents/egress-run.ts` (1) |
| json_valid | 2 | 1 | `src/core/db.ts` (2) |
| json_quote | 0 | 0 | — |
| json_array_length | 7 | 6 | `src/core/db.ts` (2)、`src/agents/behavior-changes.ts` (1)、`src/agents/code-works.ts` (1)、`src/core/message-origins.ts` (1)、`src/flows/engine.ts` (1) |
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
| strftime | 12 | 5 | `src/core/db.ts` (8)、`src/channels/listen.ts` (1)、`src/flows/blocker-facts.ts` (1)、`src/server/http.ts` (1)、`src/situations/chat.ts` (1) |
| julianday | 5 | 5 | `src/agents/drift.ts` (1)、`src/agents/replay.ts` (1)、`src/agents/supervisor.ts` (1)、`src/core/db.ts` (1)、`src/core/health.ts` (1) |
| unixepoch | 2 | 2 | `src/channels/listen.ts` (1)、`src/situations/chat.ts` (1) |
| datetime | 7 | 3 | `src/channels/lark-actions.ts` (5)、`src/channels/lark-asks.ts` (1)、`src/sources/import.ts` (1) |
| date | 4 | 2 | `src/wiki/questions.ts` (3)、`src/search/asks-backfill.ts` (1) |
| time | 0 | 0 | — |
| timediff | 0 | 0 | — |
| group_concat | 6 | 5 | `src/channels/lark-code-progress.ts` (2)、`src/agents/jobs.ts` (1)、`src/agents/run-scope.ts` (1)、`src/core/db.ts` (1)、`src/situations/teaching.ts` (1) |
| bm25 | 7 | 3 | `src/search/search.ts` (4)、`src/agents/conversation-review.ts` (2)、`src/memory/quality.ts` (1) |
| snippet | 0 | 0 | — |
| highlight | 0 | 0 | — |
| ifnull | 0 | 0 | — |
| iif | 0 | 0 | — |
| instr | 39 | 30 | `src/core/db.ts` (7)、`src/channels/listen-coach.ts` (2)、`src/core/space-candidates.ts` (2)、`src/sources/work.ts` (2)、`src/agents/behavior-changes.ts` (1) |
| printf | 0 | 0 | — |
| typeof | 2 | 2 | `src/core/db.ts` (1)、`src/core/file-refs.ts` (1) |
| total | 0 | 0 | — |
| insert or ignore | 56 | 39 | `src/core/db.ts` (5)、`src/wiki/distill.ts` (5)、`src/situations/instances.ts` (4)、`src/memory/folders.ts` (3)、`src/agents/run-scope.ts` (2) |
| insert or replace | 32 | 23 | `src/core/db.ts` (3)、`src/core/media.ts` (3)、`src/search/embedding-index.ts` (3)、`src/agents/outcome-review.ts` (2)、`src/flows/definitions.ts` (2) |
| on conflict | 226 | 141 | `src/channels/lark-personal.ts` (11)、`src/sources/homing.ts` (8)、`src/agents/jobs.ts` (5)、`src/auth/lark-readers-sync.ts` (5)、`src/channels/lark-wiki.ts` (5) |
| returning | 8 | 8 | `src/agents/asks.ts` (1)、`src/agents/long-tasks.ts` (1)、`src/agents/review-fix.ts` (1)、`src/browser/watch-results.ts` (1)、`src/data/http.ts` (1) |
| rowid | 122 | 58 | `src/core/db.ts` (6)、`src/core/pull-data.ts` (6)、`src/search/asks-index.ts` (6)、`src/wiki/store.ts` (6)、`src/agents/conversation-review.ts` (5) |
| glob | 28 | 20 | `src/core/db.ts` (4)、`src/items/assigned-sweep.ts` (4)、`src/agents/board-lark-read.ts` (2)、`src/items/chat-follow-state.ts` (2)、`src/agents/accounts.ts` (1) |
| pragma | 18 | 10 | `src/cli-main.ts` (3)、`src/core/db.ts` (3)、`src/core/pull-snapshot.ts` (3)、`src/core/pull-data.ts` (2)、`src/core/storage-scan.ts` (2) |
| match | 7 | 3 | `src/search/search.ts` (4)、`src/agents/conversation-review.ts` (2)、`src/memory/quality.ts` (1) |
| fts5 | 2 | 1 | `src/core/db.ts` (2) |
| without rowid | 1 | 1 | `src/core/db.ts` (1) |
| create trigger | 15 | 1 | `src/core/db.ts` (15) |
| create view | 4 | 1 | `src/core/db.ts` (4) |
| attach | 2 | 2 | `src/core/pull-snapshot.ts` (1)、`src/core/pull.ts` (1) |
| vacuum | 3 | 3 | `src/cli-main.ts` (1)、`src/core/pull-data.ts` (1)、`src/core/pull-snapshot.ts` (1) |
| indexed by | 46 | 19 | `src/agents/outcome-review.ts` (9)、`src/agents/supervisor.ts` (5)、`src/agents/reply-outcomes.ts` (4)、`src/wiki/distill.ts` (4)、`src/agents/progress.ts` (3) |
| collate nocase | 1 | 1 | `src/core/db.ts` (1) |
| partial-index | 78 | 1 | `src/core/db.ts` (78) |
| other-sqlite | 95 | 43 | `src/core/db.ts` (23)、`src/core/pull-snapshot.ts` (7)、`src/core/storage-scan.ts` (4)、`src/flows/follow.ts` (4)、`src/core/media.ts` (3) |

## 动态语句按文件排行（前 30）

| 文件 | 动态语句 |
| --- | ---: |
| src/core/db.ts | 26 |
| src/core/pull.ts | 20 |
| src/core/pull-data.ts | 16 |
| src/agents/tools.ts | 13 |
| src/items/lifecycle.ts | 13 |
| src/search/search.ts | 11 |
| src/sources/homing.ts | 11 |
| src/agents/runs.ts | 10 |
| src/agents/code-works.ts | 9 |
| src/flows/follow.ts | 9 |
| src/channels/lark-knowledge.ts | 8 |
| src/core/pull-snapshot.ts | 8 |
| src/agents/evolution.ts | 7 |
| src/agents/work-board.ts | 7 |
| src/learn/cards.ts | 7 |
| src/mentions/reply-learn.ts | 7 |
| src/situations/instances.ts | 7 |
| src/agents/profile-jobs.ts | 6 |
| src/core/notify.ts | 6 |
| src/items/places.ts | 6 |
| src/memory/recall-stats.ts | 6 |
| src/server/http.ts | 6 |
| src/sources/attention.ts | 6 |
| src/agents/ask-expiry.ts | 5 |
| src/agents/progress.ts | 5 |
| src/channels/listen-assist.ts | 5 |
| src/channels/listen-http.ts | 5 |
| src/flows/reconcile.ts | 5 |
| src/insights/search-funnel.ts | 5 |
| src/items/assigned-sweep.ts | 5 |

## 直接开连接（10 处）

| 文件 | 行 | 函数 | 嵌入脚本 |
| --- | ---: | --- | --- |
| src/auth/vault.ts | 54 | db | 否 |
| src/core/db.ts | 3114 | openDb | 否 |
| src/core/file-refs-worker.ts | 5 | 模块顶层 | 否 |
| src/core/peer-exec.ts | 767 | run | 否 |
| src/core/pull-snapshot.ts | 34 | 模块顶层 | 是 |
| src/core/pull-snapshot.ts | 68 | 模块顶层 | 是 |
| src/core/pull-snapshot.ts | 71 | 模块顶层 | 是 |
| src/core/storage-scan.ts | 184 | scanStorage | 否 |
| src/migrate-v1.ts | 14 | importV1 | 否 |
| src/search/read-worker.ts | 8 | 模块顶层 | 否 |

## 迁移中的 DDL（242 项迁移）

一项迁移可同时包含 DDL 和数据搬迁。下表列迁移项中的写法，包含表达式索引、触发器体和生成模板；条数仍按迁移项计。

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
| partial-index | 78 | 12, 35, 37, 40, 48, 52, 53, 60, 64, 67, 70, 73, 75, 93, 94, 95, 96, 98, 100, 104, 105, 110, 111, 112, 116, 140, 144, 145, 146, 148, 152, 153, 154, 157, 159, 160, 161, 162, 163, 164, 166, 167, 169, 170, 171, 172, 174, 175, 177, 178, 180, 184, 185, 188, 193, 195, 196, 197, 198, 199, 202, 204, 207, 208, 209, 213, 214, 215, 216, 217, 220, 224, 229, 230, 233, 234, 238, 240 |
| other-sqlite | 20 | 16, 20, 22, 27, 29, 33, 34, 40, 59, 60, 63, 65, 102, 115, 117, 149, 154, 205, 230, 240 |

## 覆盖范围

静态片段通过 TypeScript 符号追踪变量初值、字符串相加、追加、分支和生成回调。SQL 参数沿转发函数向上追踪，包含 34 个转发调用点和 3 个任务对象。未知函数返回值、运行时配置、任意数据流与跨语言脚本不执行、不求值；20 个位置完全未展开，其他带插值的骨架也在 JSON 中标记 unresolved。SQLite 识别表在脚本的 SQLITE_PATTERNS 常量中，可继续补充；other-sqlite 收录目录表、扩展函数、IS 参数比较等可疑方言。
