# 现有测试整套在 PostgreSQL 上跑（第一次全量与归类，2026-12-09）

`OMEM_TEST_DATABASE=postgres` 时，`testApp()` 得到的应用连的是一个临时 PostgreSQL 库，其余照旧。这份报告记夹具怎么工作、两种后端各跑一次全量的数字，以及只在 PostgreSQL 上失败的用例按原因归类、每类该改哪里。数字都是 Windows 本机（PostgreSQL 16.16，conda 包）跑的。

## 1. 夹具

| 部分 | 做法 |
| --- | --- |
| 集群 | `test/global-postgres.ts`（vitest `globalSetup`，排在 `global-setup.ts` 前面）起一个临时集群，整个运行共用，结束时停掉。复用 `scripts/sql-pg-check.ts` 拆出来的 `startPostgres`（`withPostgres` 现在是它加回调）：Windows 上只听 127.0.0.1、随机端口和密码、脱离进程树的看守进程兜底；其他系统用私有 Unix 套接字目录 |
| 模板库 | `omem_template`：和 `omem setup database --init` 同一套（`initPostgres`，按 `testApp()` 的设置不配向量），装完设为模板、禁止连接 |
| 每个 home 一个库 | `testApp()` 给 home 的 `config.json` 写 `database`（host、port、user、库名；密码只在环境变量 `OMEM_POSTGRES_PASSWORD`）。同一 home 再 `App.open(home)` 连的是同一个库 |
| 库池 | Windows 上从模板复制一个库要 2–4 秒，所以库放进池子重复用：测试进程用管理连接上的 advisory 锁占住它用的库，进程一结束锁自动放开（vitest 在 Windows 上直接结束子进程，进程自己来不及清理）；下一个进程占到旧库后，先结束残留连接、等它们退出，再调模板里的 `omem_test.reset()` |
| 重置 | `omem_test.reset()` 先比较库结构的指纹（表、列、触发器、函数），结构被测试改过（建了触发器、删了表、全文索引换了排序）就回答 changed，`testApp()` 删掉这个库重新复制；没改过就关掉触发器和外键，只清统计里插入过行的表，种子行和序列回到模板的样子。复用一次约 1–1.5 秒（打开门面约 0.5 秒、`ensurePersonalSpace` 约 0.3 秒），新复制约 3–4 秒 |
| 只要 SQLite 的测试 | `testApp()` 照旧给 PostgreSQL；拿 SQLite 当对照的测试改用 `sqliteTestApp()`；只测 SQLite 文件功能的用 `describe.skipIf(sqliteOnly("原因"))` / `it.skipIf(…)`，原因在运行时打印一次 |
| 排错 | `OMEM_TEST_PG_DEBUG=<目录>`：每个测试进程把失败的应用 SQL、所在测试、SQLSTATE、翻译层拒绝的原因写成 JSONL（驱动的报错为了不泄露值只带类别和 SQLSTATE）；`OMEM_TEST_PG_LOG=<文件>`：结束时保留服务端日志，里面有每条失败语句的原文和报错 |

`test/postgres-instance.ts` 换成了这一套：共享模式下 `startPostgres()` 返回共享集群（建的库以 `omem_e_` 开头，不进池子，`stop()` 删掉）；不设变量时自己起一个集群。`db-entry-postgres` 改用它，配置里的地址取自夹具。不设 `OMEM_TEST_DATABASE` 时 SQLite 路径不变。

没覆盖到的：直接 `App.open(新目录)` 的测试（26 个文件）在 PostgreSQL 模式下仍是 SQLite；复制 home 目录再打开两份的测试会连到同一个库。

## 2. 两次全量

命令（`<…>` 换成本机路径）：

```bash
npx vitest run --maxWorkers=4                                     # SQLite
OMEM_TEST_DATABASE=postgres OMEM_SQL_DRIVER_DIR=<驱动目录> OMEM_PG_BIN=<conda PostgreSQL>/Library/bin \
  npx vitest run --maxWorkers=4                                   # PostgreSQL
```

| | 文件 失败 / 通过 / 跳过 | 用例 失败 / 通过 / 跳过 | 未处理错误 | 耗时 |
| --- | --- | --- | --- | --- |
| SQLite（改动前的 `pg-entry-merge`） | 28 / 690 / 15（733） | 56 / 6,024 / 356（6,436） | 3 | 73 分钟 |
| PostgreSQL（夹具，改测试之前） | 137 / 583 / 13（733） | 369 / 5,794 / 272（6,435） | 7 | 101 分钟 |

- **两边都失败的 54 条**是这台 Windows 上本来就红的（`spawn EFTYPE`、EPERM、`sql-pg-diff-write` 超时等），不算进下面的归类。
- **只在 PostgreSQL 上失败的 315 条**，其中 25 条在 SQLite 那次是跳过的（`text-index-*` 的真实 PostgreSQL 用例，SQLite 那次没给驱动目录）。
- **只在 SQLite 上失败的 2 条**（`flow-signals` 一条、`runs-index`），PostgreSQL 上过了，是偶发或环境问题。
- **SQLite 那次耗时偏长**：前二十分钟本机同时在试夹具。PostgreSQL 多出的时间主要在每次 `testApp()` 的约 1 秒和同步调用的往返；未处理错误里 4 条是 vitest 工作进程 “Timeout calling onTaskUpdate”（同步等待数据库时事件循环被占住），1 条是应用关掉后后台任务还在查库。

归类用的是把这 113 个文件带排错记录重跑的一次（同样的代码，313 条只在 PostgreSQL 上失败，比全量少 2 条偶发）。

## 3. 归类

| 类 | 条 | 文件 | 代表用例 | 错误 | 该改哪里 |
| --- | --- | --- | --- | --- | --- |
| A SQLite 文件专属功能 | 58 | 12 | `pull-complete`、`plugin-telemetry-pull`、`storage` | `SqliteOnlyError: 设备间拉取…只在 SQLite 数据库上可用`；`vacuum into`、`pragma wal_checkpoint` 被翻译层拒绝 | **已处理**：标 `sqliteOnly` 跳过 |
| B 拿 SQLite 当对照的测试拿到了 PG 应用 | 30 | 4 | `text-index-bm25`、`text-index-postgres`、`text-index-switch` | 对照一侧的 FTS5 查询跑到 PG 上（`relation "chunks_fts" does not exist`）；`OMEM_POSTGRES_PASSWORD` 被测试改掉后连不上（28P01） | **已处理**：改用 `sqliteTestApp()` |
| C 断言 SQLite 查询计划 | 21 | 17 | `query-plans`、`vectors`、`situation-instances` | `explain query plan …` 在 PG 上是语法错误 | 改测试：查询计划断言只在 SQLite 上做（给一个 `sqlitePlan()` 帮手，PG 上返回空并跳过那几句断言），PG 的索引另写 `EXPLAIN` 检查 |
| D 测试用 SQLite 触发器注入失败 | 10 | 6 | `db-entry-transactions`、`lark-code-progress`、`search-log` | `create trigger … begin select raise(abort, …); end` 语法错误 | 改测试：写一个 `failWrites(db, table, event, message, when?)`，SQLite 建触发器、PG 建触发器函数加触发器 |
| E 测试直接读写 SQLite 内部表或写法 | 8 | 7 | `asks-http`（`pages_fts match`）、`asks-store`（改 `memories_fts`）、`session-cleanup`（`pragma foreign_keys = off`）、`item-providers`（自己重建表）、`plugin-hooks`（递归 CTE 里 `?+num` 溢出 integer）、`storage`（`blob`/`zeroblob`） | 42601 / 42P01 / 42703 / 22003 | 改测试：用 `queryText` 查全文、用入口函数造数据；`sql-dynamic-read-lists` 把 `queryText` 模拟成 `SQLiteTextIndex`，也要换成按后端选 |
| F 数字取回成文本 | 22 | 14 | `run-trouble`（“第 11 次通知”应为第 2 次）、`distill`（`'033'` 应为 6）、`acp-permission`（`{ used: '1' }`） | `json_extract` 取出的数字和 `sum()` 等 numeric 结果以字符串返回，应用里再 `+ 1` 变成拼接 | 驱动 / 翻译层：直接 `json_extract` 的投影在嵌套、聚合、`coalesce` 里也要走数值通道；`sum`/`avg` 的 numeric 结果按 SQLite 的整数 / 浮点返回（驱动值形状的契约要补） |
| G JSON 值放在布尔上下文 | 19 | 3 | `browser-watches`（`case when ? or json_extract(…)`）、`code-land-carry-on`、`metrics`（`and 1 and …`） | 42804 `argument of OR must be type boolean, not type text` | 翻译层：布尔上下文里的 `json_extract`、整数常量、参数按 SQLite 真值转换（规则加两边等价测试） |
| H 类型推断与函数签名 | 45 | 12 | `flow-blocker-review`（UNION 里 `c.origin='owner'` 对 0/1）、`quiet-followup`（`coalesce(bigint, json_extract)`）、`pair-*-insights`（`avg(json_extract(…))`）、`metrics`（`round(double, 1)`）、`supervisor-*`（`json_compare(text, unknown, text, unknown)`）、`lark-code-progress-poll`（`total_changes()`） | 42804 / 42883；检索读进程里的同类错误报“检索查询失败” | 翻译层与 compat：比较和 UNION 两侧统一类型、聚合前转数值、`round` 先转 numeric、`json_compare` 补重载；`total_changes()` 没有对应物，改应用代码（用 `run` 的 changes 累加） |
| I 宽松 GROUP BY | 7 | 2 | `mocks-assist`、`mocks-sites` | 42803 `column "ranked.host" must appear in the GROUP BY clause` | 改产品 SQL：SQLite 允许聚合里带裸列，改成显式聚合或窗口函数，加等价测试 |
| J 文本里的 NUL 字符 | 18 | 9 | `memory-quality`（`ignoreRunId ?? "\u0000"`）、`run-setup`（指纹用 `\u0000` 分隔）、`preview`（设置里带 `\u0000`） | 22021 `invalid byte sequence for encoding "UTF8": 0x00`；22P05 | 改产品代码：哨兵和分隔符换成普通字符；驱动对含 NUL 的文本参数给出明确报错 |
| K 列类型与写入值不符 | 1 | 1 | `item-follow-places`（`item_chat_follow.checked_at` 写 ISO 时间） | 22P02 `invalid input syntax for type bigint` | 基线列类型或应用写入二选一；同类还有 `kv` 里 `cast(value as bigint)` 读 ISO 时间（服务端日志里出现，用例没红） |
| L 翻译层拒绝 REPLACE | 8 | 2 | `homing`、`homing-agent`（测试里 `insert or replace into pages`） | `replace-delete-trigger: SQLite 的 REPLACE 删除冲突行时不触发删除触发器，PostgreSQL 会触发` | 改测试：造数据改用普通插入或 upsert（`pages` 有删除触发器，语义确实不同） |
| M 游标没关时同一连接再查询 | 12 | 1 | `miss-scout-runtime` | 驱动 `available()` 拒绝（类别 sql、无 SQLSTATE） | 驱动或应用：SQLite 允许边迭代边查；要么驱动在迭代中的查询前把剩余行读完，要么应用改成先 `all()` |
| N JSON 路径带引号键 | 1 | 1 | `behavior-changes`（`$.change.files."_skills/…".after.text`） | 22023 `unsupported JSON path` | compat：`json_path` 解析补带引号的键 |
| P 超时 | 6 | 5 | `import-process`、`prompt-budget`、`homing-agent`、`search-process`（“检索进程已退出”）、`cloud-http` | 测试超时或子进程等不到 | 先等前面几类修完再看；一部分是 `testApp()` 多出的 1 秒，一部分是检索进程、导入进程在 PG 上的启动和退出 |
| Q 时间和时区 | 7 | 2 | `item-reminder-time`、`deadline-check` | `strftime('%Y-%m-%dT%H:%M:%fZ', '…+08:00')` 在 compat 里没有换算到 UTC | compat：`strftime` / `time_input` 处理带偏移的时间，加两边等价测试 |
| R 其他断言不符 | 40 | 29 | `attention`（同分时的顺序）、`health`（报错里没有表名，驱动不带服务端文字）、`sql-pg-diff-cases`（`json_group_array` 的数字/文本）、`work-board-peer`、`lark-knowledge`、`progress` | 断言不符 | 逐条查。按现象看：一部分是 F（计数变成文本后比较失败）、一部分是排序（PG 同值时顺序不同，SQLite 隐含按 rowid）、`health` 是测试期待 SQLite 的报错文字 |

按该改的地方合起来：

| 去向 | 类 | 条 |
| --- | --- | --- |
| 测试（已处理） | A、B | 88 |
| 测试（未处理） | C、D、E、L | 47 |
| 翻译层 / compat | G、H（除 `total_changes`）、N、Q | 71 |
| 驱动 | F、M | 34 |
| 产品代码 | I、J、K、H 里的 `total_changes` | 27 |
| 未定 | P、R | 46 |

## 4. 这一轮改了什么

| 改动 | 文件 |
| --- | --- |
| 后端可切换的夹具（共享集群、模板库、库池、重置、排错记录和服务端日志） | `test/global-postgres.ts`、`test/postgres-test-db.ts`、`test/postgres-debug.ts`、`test/helpers.ts`、`test/setup.ts`、`vitest.config.ts` |
| `withPostgres` 拆出可长期持有的 `startPostgres`，可以覆盖集群设置 | `scripts/sql-pg-check.ts` |
| `test/postgres-instance.ts` 换成新夹具，`db-entry-postgres` 改用它；它的浏览器对照一侧明确开 SQLite | `test/postgres-instance.ts`、`test/db-entry-postgres.test.ts` |
| 拿 SQLite 当对照的六个全文测试改用 `sqliteTestApp()` | `test/text-index*.test.ts` |
| 只测 SQLite 文件功能的标 `sqliteOnly`：设备间拉取（`pull`、`pull-complete`、`plugin-telemetry-pull` 和五个“随事项拉取”）、占用扫描（`storage`，`media` 里那两句）、从旧版 SQLite 文件迁移（`session-cleanup` 一条）、WAL 检查点（`homing-scale` 的准备步骤） | 对应测试文件 |
| 测试里的 SQLite 写法：`wiki-corrections` 的 `right` 列加引号；`sql-pg-semantic-cases` 只在 SQLite 上注册 `miss_knowledge_query` | 对应测试文件 |

改后在 PostgreSQL 上重跑这 21 个文件：189 过、68 跳过、3 失败（`session-cleanup` 两条属于 E 和 R；`sql-pg-semantic-cases` 剩 `json('…')` 的格式不同，属于 F）。同一批文件在 SQLite 上照样通过，见第 6 节。

## 5. 建议怎么分派

可以并行，互相不碰同一处：

1. **翻译层：布尔上下文和类型统一**（G、H）：一条规则一组等价测试，从 `browser-watches`、`flow-blocker-review`、`pair-*-insights`、`metrics` 的语句开始。估 2–3 日。
2. **驱动值形状**（F、M）：`json_extract` 和聚合结果的数值通道、迭代中查询。要先在 `postgres-driver.md` 的“值与错误”里写清约定。估 2 日。
3. **compat 函数**（N、Q 和 H 里的 `json_compare`、`round`）：估 1 日。
4. **测试写法**（C、D、E、L）：三个帮手（查询计划、失败注入、全文命中）加逐个文件替换，约 25 个文件。估 1–2 日。
5. **产品代码**（I、J、K、`total_changes`）：每处很小，但要确认语义，估 1 日。

这几条做完后再跑一次全量，看 P、R 还剩多少。

## 6. 验证

| 命令 | 结果 |
| --- | --- |
| SQLite 全量（改动前） | 见第 2 节 |
| PostgreSQL 全量（夹具，改测试前） | 见第 2 节 |
| PostgreSQL 重跑失败的 113 个文件（带排错记录） | 325 失败 / 858 过 / 41 跳过，17 分钟 |
| PostgreSQL 重跑改过的 21 个文件 | 3 失败 / 189 过 / 68 跳过 |
| SQLite 跑改过的 21 个文件加 `archive`、`tool-help`、`permissions`、`config-merge`、`esm`、`sql-inventory`、`sql-pg-check` | 28 个文件：341 过、12 跳过、0 失败（`db-entry-postgres` 等真实 PG 用例用自己起的集群） |
| `npm run typecheck`、`node scripts/sql-inventory.ts --check` | 通过 |

## 7. 第二轮：按类修了四批

第 5 节的 1–5 条并行做完、合在一起（1 和 3 合成一批）。改了什么见变更记录“只在 PostgreSQL 上失败的测试，按类修了四批”。各批只跑自己那一类涉及的文件：

| 批 | 范围 | 文件 | PostgreSQL 失败 改前 → 改后 |
| --- | --- | --- | --- |
| 翻译层与 compat | G、H（除 `total_changes`）、N、Q | 18 | 65 → 14 |
| 驱动值形状和迭代中再查询 | F、M，顺带 R 里约 25 条 | 27 | 77 → 23 |
| 测试写法 | C、D、E、L，加上测试自己建的目录 | 45 | 87 → 36 |
| 产品代码 | I、J、`total_changes`（测试改成数写入行数） | 6 | 只剩别的类 |

Q 类的真实原因和第 3 节写的不同：带偏移的时间本来换算对了，错在 to_char 把格式里 `DDTHH24` 的 `TH` 当成序数后缀。K 类和 `preview` 的 NUL 都是测试自己写进去的：前者改成写毫秒数，后者 NUL 就是被测的东西，那一段标 `sqliteOnly`。

### 这一轮查出来、还没处理的

| 问题 | 在哪 | 影响 |
| --- | --- | --- |
| ~~约 72 个文件用 `boot(mkdtemp 目录)` 启动，PostgreSQL 模式下仍是 SQLite~~：已改 | 测试 | 74 个文件改走 `readyHome`；设备间拉取的 14 条标 `sqliteOnly`；只在 PostgreSQL 上失败的 6 条（`substr` 负起点 4、`Infinity` 参数 1、NULL 排序 1）已修 |
| `explain` 后面跟递归 CTE 时翻译层不改写，PostgreSQL 报 0A000 | `sql-dialect/recursive.ts` | 只影响查计划的测试 |
| `instr(json(actions), '"fullAccess":true')` 这类在 JSON 文本里找片段的写法，PostgreSQL 的 jsonb 文本格式不同 | `own-run` 的完全访问规则清单 | 驱动那批加了 `json_minify` 之后可能已好，待第二次全量确认 |
| ~~PostgreSQL 基线缺外键~~：核实后不成立 | 生成器在基线末尾用 `alter table … add foreign key` 补外键 | SQLite 的 70 个外键 PostgreSQL 都有，`on update` / `on delete` 一致；守卫在 `test/pg-json-indexes.test.ts` |
| ~~JSON 表达式索引和查询表达式对不上~~：核实后不成立 | 基线和查询走同一个翻译层，`omem_compat.json_extract` 是可内联的 immutable SQL 函数，两边都展开成 `json_scalar(…#>…)` | 39 个 JSON 索引里 38 个有产品查询按条件用上；`credential_ask_expiry` 两种库都用不上（部分索引条件只含一种 handler）。守卫 `test/pg-json-indexes.test.ts` 给每个索引配一条产品代码里的代表查询 |
| EXPLAIN 的结果被驱动按内层查询第一列的约定解析，第一列是 JSON 值时报 `Unexpected token` | `sql-driver/values.ts` | 只影响查计划的测试（`progress` 一条） |
| JSON 里的毫秒数和 `Date.now()` 比较时按文本比（`flow_runner_deadlines`） | 翻译层 | 位数相同时结果碰巧对，位数变了会错 |
| `json_compare` 只补了文本版，右值是 double precision 列时仍找不到函数 | compat | 这一轮用例没碰到 |
| 翻译层的别名不分作用域（CTE 的 `t` 和别处的表 `t` 混在一起） | `sql-dialect` | 这一轮靠 `json_compare` 按实际类型选版本兜住 |
| `sql-pg-semantic-cases` 的 `json('…')` 投影：jsonb 会重排对象键 | 驱动 | 写进“值与错误”的缺口 |
| 排序差异：NULL 在 `desc` 里 PostgreSQL 排前面（`memory-recall-scope`、`sql-dynamic-coverage`），同分时的先后（`attention`、`quality-audit`） | R 类 | 待第二次全量统计 |
