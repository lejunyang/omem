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
| PostgreSQL 第二次（第 7 节四批和 `boot` 改走夹具之后，`37fb4a4e2`） | 49 / 673 / 17（739） | 78 / 6,148 / 339（6,565） | 5 | 80 分钟 |

- **两边都失败的 54 条**是这台 Windows 上本来就红的（`spawn EFTYPE`、EPERM、`sql-pg-diff-write` 超时等），不算进下面的归类。
- **只在 PostgreSQL 上失败的 315 条**，其中 25 条在 SQLite 那次是跳过的（`text-index-*` 的真实 PostgreSQL 用例，SQLite 那次没给驱动目录）。
- **只在 SQLite 上失败的 2 条**（`flow-signals` 一条、`runs-index`），PostgreSQL 上过了，是偶发或环境问题。
- **SQLite 那次耗时偏长**：前二十分钟本机同时在试夹具。PostgreSQL 多出的时间主要在每次 `testApp()` 的约 1 秒和同步调用的往返；未处理错误里 4 条是 vitest 工作进程 “Timeout calling onTaskUpdate”（同步等待数据库时事件循环被占住），1 条是应用关掉后后台任务还在查库。

第二次全量的 78 条里，把那 49 个文件在同一提交上用 SQLite 再跑一遍：52 条两边都失败（本机的 EPERM、`spawn EFTYPE`、路径等），**只在 PostgreSQL 上失败的剩 26 条**（第一次 315 条），1 条只在 SQLite 上失败（`session-cleanup`，偶发）。5 个未处理错误都是 vitest 工作进程的 “Timeout calling onTaskUpdate”。26 条的去向见第 8 节。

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
| ~~`explain` 后面跟递归 CTE 时翻译层不改写，PostgreSQL 报 0A000~~ | `sql-dialect/recursive.ts` | 已修（第 8 节） |
| ~~`instr(json(actions), '"fullAccess":true')` 这类在 JSON 文本里找片段的写法，PostgreSQL 的 jsonb 文本格式不同~~ | `own-run` 的完全访问规则清单 | 已修：`json(x)` 保持成员顺序（第 8 节） |
| ~~PostgreSQL 基线缺外键~~：核实后不成立 | 生成器在基线末尾用 `alter table … add foreign key` 补外键 | SQLite 的 70 个外键 PostgreSQL 都有，`on update` / `on delete` 一致；守卫在 `test/pg-json-indexes.test.ts` |
| ~~JSON 表达式索引和查询表达式对不上~~：核实后不成立 | 基线和查询走同一个翻译层，`omem_compat.json_extract` 是可内联的 immutable SQL 函数，两边都展开成 `json_scalar(…#>…)` | 39 个 JSON 索引里 38 个有产品查询按条件用上；`credential_ask_expiry` 两种库都用不上（部分索引条件只含一种 handler）。守卫 `test/pg-json-indexes.test.ts` 给每个索引配一条产品代码里的代表查询 |
| ~~EXPLAIN 的结果被驱动按内层查询第一列的约定解析，第一列是 JSON 值时报 `Unexpected token`~~ | `sql-driver/values.ts` | 已修：驱动对 explain 不套输出约定（第 8 节） |
| ~~JSON 里的毫秒数和 `Date.now()` 比较时按文本比（`flow_runner_deadlines`）~~ | 翻译层 | 查询和索引都按数值处理期限（第 9 节） |
| ~~`json_compare` 只补了文本版，右值是 double precision 列时仍找不到函数~~ | compat | 已修：补了实数、整数版（第 8 节） |
| ~~翻译层的别名不分作用域（CTE 的 `t` 和别处的表 `t` 混在一起）~~ | `sql-dialect` | 按子查询、CTE 和集合运算分支解析别名（第 9 节） |
| ~~`sql-pg-semantic-cases` 的 `json('…')` 投影：jsonb 会重排对象键~~ | 驱动 | 已修：`omem_compat.json`（第 8 节） |
| ~~排序差异：NULL 在 `desc` 里 PostgreSQL 排前面（`memory-recall-scope`、`sql-dynamic-coverage`），同分时的先后（`attention`、`quality-audit`）~~ | R 类 | 第二次全量里只剩 `attention` 一条，已修（第 8 节） |

## 8. 第三轮：第二次全量剩下的 26 条

第二次全量后只在 PostgreSQL 上失败的 26 条分两批并行修：一批在翻译层、驱动和查询计划一侧，一批在行为、顺序和时序一侧。

| 用例 | 原因 | 改在哪 |
| --- | --- | --- |
| `pending` | 测试里用 `lower(hex(randomblob(8)))` 造 id，PostgreSQL 没有这个函数（产品只在触发器里用，触发器另有 PostgreSQL 版） | 测试 |
| `sql-pg-semantic-cases` 的 `json('…')`、`own-run` 的完全访问规则清单 | `json(x)` 翻成 `::jsonb`，键被重排、多了空格，`instr(json(actions), '"fullAccess":true')` 找不到 | compat 加 `omem_compat.json(text)`：校验后去掉字符串外的空白，成员保持原顺序；放进别的 JSON 函数当参数时仍取 jsonb。基线重新生成 |
| `sql-dynamic-read-gaps`（42803） | `group by j.value`（json_each）时驱动把输出改写成读 `j.type` 和 `j.value`，`j.type` 不在分组里 | 驱动 `metadata.ts`：分组里有被改写的 json_each 列时一起分 `j.type`（SQLite 本来也把 1 和 '1' 分开） |
| `pair-check` / `pair-double` / `pair-scout` 的统计 | JSON 里的毫秒数取出来是文本，排序和最大值按文本算 | 产品 SQL `src/insights/pairing.ts`：先转 numeric；加了 9、10、200 的用例 |
| `progress` | 驱动按内层查询第一列的约定解析 EXPLAIN 的输出 | 驱动：explain 开头的语句不套输出或写入约定 |
| `health` | 驱动的错误文字不带表名 | 驱动 `errors.ts`：42P01 / 42703 从服务端英文报错的固定格式里取表名、列名，错误文字带上表、列、约束名，其余原文照旧丢弃 |
| `search-log-insights`（9.7 秒，要求 1 秒） | 不缺索引：compat 的 `json_each` 是 plpgsql 循环，每个元素再转文本解析一遍 | compat：`json_each` 改成可内联的 SQL 函数，文档只解析一次（60 万个元素 4.9 秒 → 1.3 秒），这条统计约 5.5 秒，**仍超线**，见下 |
| `attention` | `order by 级别 = 'focus' desc` 里普通级别是 NULL，PostgreSQL 在 desc 里把 NULL 排最前 | 产品 `src/agents/digest.ts`：改成 case，补 `s.id` 定先后 |
| `lark-history` | `pendingBackfill` 没写 order by，PostgreSQL 上被 update 过的行挪到堆末尾，超过并发数就轮不到 | 产品 `src/channels/lark-personal.ts`：按加入顺序 |
| `first-look-card`、`execution` | 经 `json_set` 写回的对象在 PostgreSQL 上键被重排，`JSON.stringify(a) === JSON.stringify(b)` 判成不同 | 产品：新增 `sameJson`（不看键的顺序），用在 `src/rules/first-look.ts`、`src/agents/jobs.ts` |
| `lark-wiki` | SQL 里拿对象的 JSON 文本和参数比，两种库打印 JSON 的格式不同，找不到已有申请又建一张卡 | 产品 `src/agents/tools.ts`：查出等批准的申请后在代码里比 |
| `cloud-http` | PostgreSQL 不按书写顺序求条件：先对 kv 里的日期值算 `cast(value as bigint)`，22P02 | 产品 `src/auth/cloud-probe-ticket.ts`：cast 放进 `case when key… then … end` |
| `session-cleanup`、`search-api-embeddings` | PostgreSQL 的测试目录里已有带 `database` 节的 config.json，`saveConfig` 合并后整节替换，测试手里的对象不再是配置里那份 | 测试 |
| `plugins` 一条 | 测的是设备间拉取怎样改写引用 | 测试：标 `sqliteOnly` |
| `eval-pairing` | 第一次检索要起检索进程（约 2 秒），和帮查固定的 1.5 秒延迟赛跑；SQLite 上也只有约 0.35 秒余量 | 测试：假 Agent 等两边都答完再记提醒 |
| `prompt-budget` | 约 500 次 `prepareRun`，PostgreSQL 22.8 秒超过默认 20 秒 | 测试：这条给 60 秒 |
| `sql-dialect-equivalence`、`pg-json-indexes`、`review-simplify-due` | 单独连跑三次都过，几十个文件一起跑时会失败（合并后的验证里前一条和后一条又失败了）。前一条是条件求值顺序：EXISTS 子查询扫 `kv` 时先对别的行（不是 JSON 的值）算 `json_extract`，22P02，和下面“条件里的 cast”是同一类。后两条是测试把表规模定成十万行后，`reviews` 走主键整表读和从 `runs_code_history` 起头代价相近，计划随统计在两者间换 | 没改 |

这一轮还修了第 7 节的三条：explain 后面跟递归 CTE 照常改写（`lexer.ts` 的 `afterExplain`，`postgresPlan` 不再拒绝递归 CTE）；`json_compare` 补了实数、整数版。

### 还开着的

| 问题 | 在哪 | 说明 |
| --- | --- | --- |
| ~~检索统计逐个判定引用类型、排序时携带三列标记~~ | `search_log.results` | 已改用 `->>` 和单列去重。第 9 节列出六万条的耗时和负载影响 |
| ~~检索读进程在 PostgreSQL 上不是只读会话~~ | `src/search/read-worker.ts` | 已改（2026-12-11）：读进程按只读连接打开，只有全文检索那一步单开读写事务；每个任务按剩余时间设 `statement_timeout`，见 `postgres-driver.md` 已知缺口 |
| 研究“改后重跑”和修改队列的先后 | `tickFixQueue` | 两种库都有：评审一通过，修改队列就把发现标成已改好，之后重跑是 unclear / blocked 也不再打开；测试只在那次 tick 没赶上时过（`study-fix`，偶发）。是产品语义，要人定 |
| ~~JSON 值和数值列比较时 JSON 字符串 '4'~~ | `json_compare` | 比较数值列时先转完整数字字符串，比较常量时保留字符串类型（第 9 节） |
| ~~代码里约 34 处 `JSON.stringify(a) === JSON.stringify(b)`~~ | 产品 | 直接比较共 24 次，另查间接比较。分支同步请求改用 `sameJson`（第 9 节） |
| ~~条件里的 cast 依赖求值顺序~~ | 产品 | 改进循环和续轮把时间戳转换放进指定键的 `case when` 分支（第 9 节） |
| ~~已有 PostgreSQL 库升级时旧索引保留~~ | `--migrate` | 0279 已重建过 `rules_full_access`。0297 专用脚本覆盖版本已相同、仍有旧索引的库，见第 9 节 |
| ~~`flow_runner_deadlines` 毫秒数按文本比、别名不分作用域~~ | 翻译层 | 期限与索引使用同一数值表达式，别名按查询作用域解析（第 9 节） |

### 验证

合并两批后，把这 26 条所在的文件加上 `sql-dialect`、`sql-driver`、`sql-inventory`、`sql-driver-dependencies`、`sql-shape`、`db-entry-postgres`、`tool-help`、`role-tools`、`permissions`、`pull-complete`、`config-merge`、`esm`、`first-look`、`cloud-probe`、`lark-backfill-entry` 一起跑：

| 后端 | 失败 |
| --- | --- |
| SQLite | 2 条，都是本机本来就红的（`cloud-http` 的通道凭据、`own-run` 的豆包沙箱路径） |
| PostgreSQL | 同样那 2 条，加 `search-log-insights`（约 7.3 秒）、`search-process`（读进程不是只读会话）、`sql-dialect-equivalence` 和 `review-simplify-due`（负载下的求值顺序和计划，见上表） |

`npm run typecheck`、`node scripts/sql-inventory.ts --check` 通过。

## 9. 第四轮（2026-12 重构和主动策略之后）

### 分片和对照

本轮用 Windows 本机的 PostgreSQL 16.16。夹具创建临时集群，只监听回环地址，结束后删除。分片从 1 到 4 依次执行。定向验证把 `--shard=<片号>/4` 换成测试文件列表。SQLite 对照去掉 `OMEM_TEST_DATABASE`。

```powershell
$env:OMEM_SQL_DRIVER_DIR = '<驱动目录>'
$env:OMEM_PG_BIN = '<conda PostgreSQL>/Library/bin'
$env:OMEM_TEST_DATABASE = 'postgres'
$env:OMEM_TEST_PG_DEBUG = '<临时日志目录>'
npx vitest run --shard=<片号>/4 --maxWorkers=2 --cache=false
```

修前在 `721db2771` 跑完第 1 片后改为先修再跑全量。281 个文件里 23 失败、253 通过、5 跳过。2,374 条用例里 64 失败、2,182 通过、128 跳过，另有 6 个未处理错误。修前数字只计这一片。

修后第一次按要求跑 SQLite 检查时，66 个文件包含修前第 1 片的全部 23 个失败文件。单取这 23 个文件，14 个失败、9 个通过，29 条失败、311 条通过、14 条跳过。与修前按用例名交叉看，26 条两边都失败，38 条只在修前的 PostgreSQL 失败。这组 SQLite 对照晚于修复，版本和负载都有变化。

- 这 38 条里，`catalog-incremental` 1 条和 `users` 2 条在修前就用两种库确认了差异。检索统计 1 条超过两秒。另有 `vectors` 的 42601 被两种库共有的目录清理错误覆盖，见下表。
- `study-fix` 的“最终 unclear”出现过一次队列先后问题，第四轮全量该文件 27 条通过。
- 其余 33 条分布在 `miss-scout-runtime` 1、`front-desk` 11、`flow-signals` 3、`replay` 3、`doubao` 13、`browser-watches` 1、`ai-keys` 1。主要是超过测试时限、状态还没出现和前一条清理未完。这 38 条在修后四片中逐条通过。

### 第一片排查

| 用例 | 原因 | 改动或对照 |
| --- | --- | --- |
| `vectors` 换库后复用旧图 | SQLite 的 `drop trigger` 在 PostgreSQL 报 42601，清理目录的 EPERM 还会覆盖原错误 | 测试保留触发器，更新向量后清空日志。两种库都能造出旧图配新向量的状态 |
| `catalog-incremental` 种子 10 第 100 步 | PostgreSQL 更新节点后，未排序查询中同名节点换位 | `catalog.ts` 按 `rowid` 读取，沿用 SQLite 原来扫描表的顺序。归档规则列表和排序共用原来的查询 |
| `users` 首次解析身份，模块开、关各一条 | 审计详情经过 jsonb 后对象键序改变 | `users.test.ts` 解析详情后核对全部字段、行数、操作者和目标 |
| `search-log-recall` 故障注入 | `failWrites` 主动抛出 P0001 | 原来六条都通过。检索记录写入失败时仍能召回 |
| `browser-watches`、`replay`、`desktop-control` | 前两处单跑通过，后一处是 Windows 路径分隔符 | 修前与目录、身份一起选跑 6 条，PostgreSQL 失败 4 条，SQLite 失败 1 条。两边共同失败的是路径 |

### 重跑合入 jsonb 时留下的用例

| 文件 | 核对结果 |
| --- | --- |
| `flow-blocker-review` | 阻塞事实里的 `UNION ALL` 合并 jsonb 列和 `CASE` 生成的 JSON 文本。翻译层统一成紧凑文本，16 条通过 |
| `mocks-conversation` | 会话查询的索引检查在内的 6 条通过 |
| `behavior-changes` | 同一档案技能提议撤回后再次提出时，版本计算受 jsonb 键序影响。读回正文后按创建时的字段顺序算版本，原用例和新加的拒绝提议用例都通过 |
| `catalog-incremental` | 第一片的节点顺序问题。与 `archive`、`users` 一起在两种库各过 43 条 |

### 读写和翻译

- `improve.ts` 清理过期锁、`code-chain.ts` 检查续轮锁都保留键的等值过滤。时间戳只在 `case when key = :key` 内转换。锁的阈值和比较符保持原样。
- `search-funnel.ts` 按相同用户、用途和时间范围读取命中、打开和引用，跳过空的打开和引用数组。按对象去重、可见范围和首次命中统计沿用原规则。`search_seen` 记录首次命中，按时段、用户统计仍读 `search_log`。
- 翻译层按每段查询绑定别名，内层可以引用外层的列，重名时取本层。集合运算中 jsonb 列与生成的 JSON 文本合并前统一成紧凑文本。
- 数值列和 JSON 字符串比较时，`json_compare` 只转换完整数字。与数字常量比较时保留字符串类型。`flow_runner_deadlines` 和查询都按毫秒数取值、排序。

### 旧库升级

本地 `main` 第一次合入 `b8d8a7f20`，结构到 0292。第二次合入 `7bfe5070d`，结构到 0293。全量结束后同步到 `0da436746`，结构到 0296。原来的入口测试把版本调低一版，用临时脚本测执行、回滚和记账。本轮在同一夹具的备用库里建出 0279 的表、索引、视图和外键，调用 `--migrate` 使用的 `migrateSchema`。

- 执行 0280–0288，在 `model_sends` 写入计数，再执行 0289–0296。核对 17 条版本记录。旧计数落在空通道，旧召回的 `helped` 为 0，旧页面写入的 `origin` 为空，旧材料的阅读档位和旧档案的 `kind_code` 为空。旧决策的 `shadow` 为 0，`adopted` 为 1。
- 0294–0296 在旧材料上补的两种空读次数都是 0，入库提示为空。新建的 `source_reading_pace` 和 `decision_plan_layers` 可以读取，初始行数都是 0。
- 版本相同时，`0297-compat-indexes.sql` 按旧定义替换 `rules_full_access`、`flow_runner_deadlines`。用 `pg_get_indexdef` 和基线逐个对照，再次升级核对索引 OID。该脚本只改 PostgreSQL 表达式索引。

### 全量前的定向验证

各组按上面的命令传文件列表，两列均按文件失败 / 通过 / 跳过、用例失败 / 通过 / 跳过排列。括号里是另计的 Vitest 回传超时。

| 文件或筛选范围 | PostgreSQL | SQLite |
| --- | --- | --- |
| 修前目录、身份、桌面操作、回放、浏览器观察选跑 | 3/2/0，4/2/82 | 1/4/0，1/5/82 |
| `vectors`、`search-log-recall` | 1/1/0，2/18/0 | 1/1/0，2/18/0 |
| `improve`、`code-round-sync` | 1/1/0，2/34/0（1） | 1/1/0，2/34/0 |
| `catalog-incremental`、`archive`、`users` | 0/3/0，0/43/0（1） | 0/3/0，0/43/0 |
| `sql-jsonb`、`sql-dialect`、`sql-shape`、流程阻塞、模拟会话、行为变化 | 1/5/0，1/168/0 | 0/6/0，0/169/0 |
| 档案选择、行为变化、档案 | 1/2/0，1/31/0 | 1/2/0，1/31/0 |
| `sql-dialect-equivalence`、`pg-json-indexes` | 0/2/0，0/22/0 | 0/2/0，0/21/1 |
| `search-log-insights` 首次定向跑 | 0/1/0，0/5/0 | 0/1/0，0/5/0 |
| 同文件分别验数组展开和按列去重，每次 | 1/0/0，1/4/0（1） | 0/1/0，0/5/0 |

向量和编码同步在两种库都遇到临时目录 EPERM。档案组两边各有一次超时，PostgreSQL 聚焦原失败路径时 2 条通过、15 条跳过。检索统计后两次在 PostgreSQL 上连同造数超过一分钟，第四轮全量通过。

### 合并后的定向检查

升级相关 4 个文件 38 条通过。新增表读写的 14 个文件 213 条通过。合并带来的另 30 个文件中 27 个通过、3 个失败，284 条通过、3 条失败。三个失败文件复跑时两种库各过 48 条。

第二次合并后补跑改动的 15 个文件和升级入口，16 个文件通过，247 条通过、6 条跳过。上述升级、读写、30 文件、3 文件和 16 文件各组的 PostgreSQL 运行另有 2、1、2、1、1 次 Vitest 回传超时。

- `agent-sends`、`oneoff-sends`、`lane-admission`、`key-pause` 和 `insights-sends` 验证 `model_sends` 的写入、按通道计数和读出。`injection-renders`、`injection-observability` 验证 `injection_renders` 写入和展示用的统计。
- `outcome-review` 核对 `memory_recalls.helped` 和 `page_helps` 的值，`memory-recall-scope` 验证召回范围。`origin` 和 `insights-page-producers` 读写 `page_writes`，核对来源。

| 用例 | 原因和处理 |
| --- | --- |
| `passive-recall` 的 90 天窗口 | 测试把宿主时钟拨快 91 天，真实时间的检索子进程算出的 `statement_timeout` 超过整数范围，报 22023。改为在 91 天前写旧记录，在当前时间检索 |
| `module-wiki-off` 的重启 | 造数语句把关键字 `right` 当列名，报 42601。沿用产品写法给 `"right"` 和 `"by"` 加双引号 |
| `heartbeat-handler` 的精读预筛 | 首次返回“还没读到”。同一个用例两库原样复跑通过 |

### 六万次检索，每次十条结果

- `search_log.results` 的元素由写入方生成，`ref` 是字符串。PostgreSQL 用 `jsonb_array_elements` 展开，直接取 `->>'ref'`。每种活动各存一列去重后的引用，与可见清单关联后计数。
- 临时夹具里用同一批数据对照。旧的三列标记随引用一起排序，执行计划把 60 万条估成 600 条，排序写盘 21,552 KiB。只排引用后写盘 11,640 KiB。主查询分别用 978.6 和 851.0 毫秒。页、记忆、口径命中数分别是 2,000、4,000、1,000，打开和引用也都一致。
- SQLite 用同一批数据交替执行 `721db2771` 和本轮主查询，各三次。原来 2,061.3、1,708.9、1,661.2 毫秒，改后 1,559.1、1,574.3、1,453.9 毫秒，逐行相同。中位数从 1,708.9 降到 1,559.1 毫秒。
- 原测试还计入未命中清单和首次观察时间。保留用例里两秒的查询断言和含造数在内的一分钟总时限。

### 四片全量与 SQLite 对照

全量固定在 `658292ad4`（0293）。下表的两个数字列都按失败、通过、跳过排列。最后一列是 Vitest 回传 `onTaskUpdate` 超时，另计。

| 运行 | 文件 | 用例 | 回传超时 |
| --- | --- | --- | --- |
| PostgreSQL 1/4 | 14 / 267 / 5 | 26 / 2,375 / 109 | 3 |
| PostgreSQL 2/4 | 18 / 259 / 9 | 44 / 2,218 / 148 | 8 |
| PostgreSQL 3/4 | 15 / 266 / 5 | 32 / 2,781 / 83 | 5 |
| PostgreSQL 4/4 | 7 / 269 / 7 | 6 / 2,354 / 107 | 1 |
| PostgreSQL 合计 | 54 / 1,061 / 26 | 108 / 9,728 / 447 | 17 |
| SQLite 重跑这 54 个文件 | 33 / 21 / 0 | 69 / 539 / 24 | 2 |

按文件路径和完整用例名比较。两边都失败 63 条，只有 SQLite 失败 6 条，只有 PostgreSQL 失败 45 条。另有 `policy-proposal-provider` 在两边都遇到临时目录清理 EPERM，计入失败文件。下面按这 45 条第一次出现的现象和复跑结果分类。

| 条数 | 用例 | 原因和复跑 |
| ---: | --- | --- |
| 3 | `sql-dialect-equivalence`、`first-look-channel`、`context-prompt-equivalence` | 分别涉及 JSON 的求值、键序和同分记忆的顺序，修法见下表 |
| 3 | `entries-search` 批量分享 1 条、`import-process` 仓库和普通目录各 1 条 | 总时限分别为 20 秒和 30 秒。全量、19 文件复跑和单 worker 都超时。给 PostgreSQL 的整条用例分别留 60 秒和 90 秒，保留 2,001 份分享、120 个文件和 HTTP 一秒响应线 |
| 5 | `channel-points`、`mocks-sites`、`rule-run-as`、`ai-spec`、`lark-code-progress` | 钩子超过 10 秒，原时限复跑通过 |
| 24 | 记忆晋升 6、指标晋升 3、`flow-commits` 4、`study-workspace` 8、`plugins` 1、`doubao-cli` 1、`entries-search` 1 | 用例超过 20 秒，原时限复跑通过 |
| 1 | `study-remote` 的改后重跑 | 用例超过 60 秒，原时限复跑通过 |
| 3 | `study-remote` 两条、`study-workspace` 一条 | 临时库重置超时和连接断开，原文件复跑 27 条通过 |
| 6 | `context-off` 未收到重排候选，`doubao-cli` 少一次清理，`pair-watch` 等待文件，`homing-scale` 和 `loop-monitor` 超过耗时线，`text-index` 快照不同 | 前五条原样复跑通过。`text-index` 两边都用 SQLite 夹具，四条原断言均通过 |

在 0296 上按原用例名逐条查复跑记录。JSON 和卡片组过 2 条，记忆和全文索引组过 2 条，19 个文件复跑过 38 条，批量组过 3 条，覆盖 45 条。三个批量用例最后用时 18,805、24,984、23,323 毫秒。全量保留第一次运行的计数。

两边共有的故障包括 Windows 路径、临时目录、进程信号和沙箱测试。`text-index-pg-token-audit` 两边都会另起临时集群，本机 PostgreSQL 拒绝环境里的 `C.UTF-8` 排序规则。研究“改后重跑”和修改队列的先后仍待产品决定。

### 四片之后的定向复跑

下面各组用 `npx vitest run <文件> --maxWorkers=2 --cache=false`。单 worker 行使用 `--maxWorkers=1` 和用例名过滤。数字顺序同上。

| 运行 | 文件 | 用例 | 回传超时 |
| --- | --- | --- | --- |
| 升级入口、JSON 真值、关闭渠道后分享，两库各 | 0 / 3 / 0 | 0 / 37 / 0 | 0 |
| 记忆、问法、提示词与全文索引，两库各 | 0 / 4 / 0 | 0 / 43 / 0 | 0 |
| PostgreSQL 其余文件和清理失败的文件 | 3 / 16 / 0 | 3 / 273 / 7 | 0 |
| PostgreSQL 原时限，单 worker，批量分享和目录导入 | 2 / 0 / 0 | 3 / 0 / 8 | 0 |
| PostgreSQL 补跑 0294–0296 的精读、判断、团队线等 | 1 / 39 / 0 | 1 / 429 / 0 | 1 |
| 团队线单文件确认，PostgreSQL | 1 / 0 / 0 | 1 / 9 / 0 | 0 |
| 团队线单文件确认，SQLite | 0 / 1 / 0 | 0 / 10 / 0 | 0 |
| 批量分享、目录导入、团队线修后，两库各 | 0 / 3 / 0 | 0 / 21 / 0 | 0 |
| PostgreSQL 补跑 `ae4e8068e` 的判断方案、定时和旧库升级 | 0 / 6 / 0 | 0 / 57 / 0 | 0 |

### 全量后修正的用例

| 用例 | 原因 | 处理 |
| --- | --- | --- |
| `sql-dialect-equivalence` 的 EXISTS | 子查询先扫描内表，启动时写入的时间戳被当成 JSON，报 22P02 | 清空测试库的 `kv` 后只写这组 JSON 样本，保留原查询和预期行 |
| `first-look-channel` 关闭渠道后分享 | jsonb 重排卡片的对象键，读出的字符串与写入前不同 | 先解析并核对完整卡片及状态，操作后把存储的原文与操作前逐字比较 |
| `context-prompt-equivalence` 的 with-vectors | 两条记忆的向量同分，PostgreSQL 更新后先读到后写的那条，提示词第 50,113 字节出现差异 | 没有问法向量时，自动召回按空间、再按写入顺序取候选。同分时沿用 SQLite 索引的顺序 |
| `team-line-ask` 的巡检（0296 补跑） | `audit_events.detail` 是 jsonb，`run_events.data` 是文本，键顺序不同 | 两边解析后核对完整对象，保留提问、目标、运行和回答的断言 |

SQLite 用 `EXPLAIN QUERY PLAN` 核对不限空间、单个空间和多个空间的查询，改前改后都用 `memories_embedded`，直接按索引读。全文索引写入和删除共用同一条编号查询。两种库各跑 4 个文件，43 条通过，含原提示词逐字节对照。

### 最后一次合并和检查

本轮最后合入本地 `main` 的 `46f46f722`，结构仍是 0296。补跑 `test/context/wiki/distill`、`test/kernel/db/db-entry-postgres.test.ts`、`test/kernel/db/dialect` 和 `test/kernel/db/postgres/sql-pg-check.test.ts`。PostgreSQL 上 16 个文件通过，354 条通过，驱动依赖测试跳过 2 条。

- `npx tsc -p tsconfig.json --noEmit` 和五个生成脚本通过。SQL 清单 6,421 条，静态 5,716、动态 705。相对合入的主分支，动态 SQL 少 1 条，`rowid` 仍是 112 处，context 的歧义数从 1,227 降到 1,226。结构和层间引用基线相同。
- SQLite 用 `npx vitest run <涉及的文件和结构检查> --maxWorkers=6 --cache=false`。第一次 19/47/0 个文件，44/1,023/20 条用例，另有 6 次回传超时。收尾时在 `ae4e8068e` 合入后跑 57 个文件，3/54/0 个文件、6/867/6 条用例，另有 4 次回传超时。失败的是 `redact-check` 两条、`vectors` 和 `code-round-sync` 清理临时目录各两条。

### 已精简的部分和后续工作（2026-12-20）

- PostgreSQL 从第 296 版开始升级。已删除 0265 到 0296 的版本脚本和每次升级时检查旧索引的脚本。升级测试在临时目录里写两版脚本，核对执行顺序、回滚和并发升级的记录。
- `json_compare` 的 8 个数值转发重载已合并到 jsonb 和 text 两个入口。数值列传入 `true`，常量和表达式省略末参，取默认值 `false`。嵌套 JSON 表达式能生成文本右值，保留两个文本比较重载。
- 后续有了等价的 SQL 失败记录功能，再清理 `OMEM_TEST_PG_DEBUG`。文件拉取、WAL 和备份仍由 `sqliteOnly` 标明依赖 SQLite 文件。

### JSON 对象键序复核

以本地 `main`（`46f46f722`）为准，路径从 `src/` 起。两侧直接调用的比较仍有 23 行、24 次。另查了单侧调用和先保存再比较的写法。

直接和间接比较中，`app/tools/coding/steering.ts:89,91` 改用 `sameJson`。同步前后都从 `runs.output` 读取 `branchSyncRequests`。同列经 `json_set` 写回时（如 `loops/coding/tasks/code-chain.ts:108`），嵌套的请求对象可能换键序。`sameJson` 忽略对象键序，保留数组顺序。

另有三处把 `profile_proposals.body` 交给 `contentVersion`。`context/profiles/proposals/apply.ts` 的拒绝、`loops/improve/proposals/learning.ts` 的撤回和 `context/items/pending.ts` 的筛选都改用 `profileBodyVersion`。

下表各处保留原比较。

| 位置 | 比较的值 | 判断依据 |
| --- | --- | --- |
| `adapters/channels/lark/doc-events/records.ts:124`（两次） | 单元格值、用户列表 | 两次都取自事件内存缓存 |
| `adapters/channels/lark/tools/documents.ts:105` | 授权范围的操作名 | `asks.context` 可经 SQL 改写，只比排好序的字符串数组 |
| `app/http/settings.ts:125,138` | 云端工具配置、启动配置 | 当前配置和请求生成的候选配置 |
| `context/items/store.ts:226,263` | 校验来源、判断来源是否变动 | `items.source_refs` 是字符串数组 |
| `context/items/tools/proposals.ts:94` | 提议预期的来源 | 来源标识排序后逐项比 |
| `context/memory/store.ts:266` | 合并前后的记忆问法 | `memories.asks` 是字符串数组 |
| `context/search/postgres/postgres-text-status.ts:12` | 两次全文排序回退信息 | 上一份状态存在内存中 |
| `context/wiki/pages/storage.ts:251,258` | 追加、替换页面问法 | 页面文件中的字符串数组 |
| `context/wiki/tools/pages.ts:386` | 补问法前后的记忆 | 比的是 `memories.asks` 字符串数组 |
| `core/config.ts:274,393` | 三方合并的配置值、后端参数 | 配置文件和参数数组 |
| `kernel/agent/prompt/ai-policy-proposal.ts:120,166` | 策略草案、可选范围 | 以原配置为底，修改数组和标量 |
| `kernel/agent/prompt/builtin-roles.ts:231,310,388` | 修改元数据、合并角色、简化副本 | 三处都取自角色文件和内存编辑结果 |
| `kernel/modules/plugins/telemetry/telemetry-destinations.ts:18` | 解析后的地址 | 字符串数组 |
| `kernel/modules/plugins/telemetry/telemetry-schema.ts:33` | 声明的发送目标 | 排好序的字符串数组 |
| `kernel/modules/plugins/trust.ts:131` | 遥测声明 | 信任文件和插件清单 |
| `loops/coding/branch/code-round-sync.ts:231` | 两次尝试的冲突路径 | Git 返回的路径数组 |

单侧调用和间接比较中，下面各处也保留原写法。

| 位置 | 比较的值 | 判断依据 |
| --- | --- | --- |
| `context/items/providers.ts:121,312` | 外部事项快照、关联身份 | `external_item_links.snapshot` 整列赋值，身份字段先按键排序 |
| `context/metrics/metrics.ts:491` | 指标维度 | `dimsKey` 先按键排序 |
| `kernel/asks/decision-log.ts:255` | 决策汇总分组 | 任务、模型和影子标记组成的标量数组 |
| `kernel/agent/commands/command-args.ts:44` | 参数脱敏前后 | 同一份参数在内存里处理 |
| `kernel/base/diagnostics/health.ts:433` | 告警处置前后 | 同一内存对象，`kv` 整体写回 |
| `kernel/modules/plugins/trust.ts:80,93` | 后端声明、凭据声明摘要 | 来自信任文件和插件声明 |
| `kernel/peers/pull-data.ts:484` | 重映射前后的记录文本 | 只处理 SQLite 文件 |
| `loops/flows/signals.ts:200` | Git 信号的目标列表 | `keys` 整体写入，`json_patch` 只改 `reconcile` 记录 |
| `setup.ts:488,504` | 向量、数据库配置 | 配置向导修改前后的内存对象 |
| `adapters/channels/lark/board-lark-read.ts:86` | 分页查询 | 参数按键排序后在内存中比较 |
| `adapters/channels/lark/cards/lark-code-progress.ts:288,479` | 卡片摘要、轮询状态 | 比对新建卡片的摘要和轮询缓存中的标量列表，`progress` 按查询返回的文本记录 |
| `adapters/channels/lark/cards/lark-cot.ts:451` | 气泡状态 | 本次组装的记录与内存缓存 |
| `adapters/channels/lark/cards/lark-work-progress.ts:138` | 工作进度卡片摘要 | `runs.output` 经 `json_set` 写入，取出的摘要是字符串 |
| `adapters/remote/bridge/browser-bridge.ts:57,58` | 浏览器结果截断前后 | 同一串文本和它的前缀 |
| `adapters/remote/ide/ide-web.ts:109` | 启动环境摘要 | 环境变量和进程记录文件 |
| `adapters/remote/recording/recording-worker.ts:73,98` | 录制文件的缓存标记 | 文件属性数组 |
| `context/search/read-worker.ts:123`、`context/search/vectors/embeddings.ts:66` | 模型缓存配置 | 内存中的向量配置 |
| `context/sources/intake/archive.ts:383` | 归档规则版本摘要 | `archive_rules.body` 整列赋值 |
| `kernel/agent/egress/network-policy.ts:132` | 网络策略 | 配置和内存缓存 |
| `kernel/agent/runs/events.ts:62` | 事件脱敏前后 | 同一串文本在内存里处理 |
| `kernel/agent/sandbox/sandbox-conformance.ts:319` | 失败清单摘要 | 每次按固定字段重建，报告整体写回 |
| `kernel/agent/session/background-sessions.ts:77`、`kernel/agent/session/live.ts:120` | 会话复用、历史范围 | 前者先排序再取摘要，后者编码会话标识数组 |
| `kernel/runs/holidays.ts:18`、`kernel/runs/work-hours.ts:60` | 节假日、工作时间缓存 | 工作时间和时区配置 |
| `loops/coding/code-helpers.ts:252` | 编码助手进度 | 任务状态和 Git 输出组成的数组 |
| `adapters/remote/emulator/client.ts:75` | 上次发送的状态 | WebSocket 内存缓存 |
| `adapters/remote/emulator/sessions.ts:55`、`context/items/members/line-overview.ts:184` | 会话摘要和分组键 | 固定顺序的标量数组 |
| `loops/mocks/proposals.ts:46` | 修改目标的摘要 | 从整份模拟数据快照取值 |
