# PostgreSQL 同步驱动选型与实测

2026-12-26，PostgreSQL 驱动[已改成直接异步](postgres-driver.md)。

2026-12-06 已选定 **pg + synckit** 的工作线程桥接，迭代用 **pg-cursor**。三个包只在选择 PostgreSQL 后安装。第一期独立传输与同步门面已实现，服务仍只使用 SQLite；使用与未覆盖边界见 [PostgreSQL 驱动第一期](postgres-driver.md)。下面保留原型对照，入口接入与双后端测试预计另需 4–7 个工程日，初始化和 FTS/触发器迁移另计。

本文是选型材料，接续 [外部服务方案](external-services.md) 第 6、7 步。测量使用独立临时 PostgreSQL，没有接入应用执行路径。代码契约按 `2b278c80c` 的 `src/core/db.ts` 核对。

## 1. 候选、依赖与平台

包版本按 2026-12-06 的公开 npm 元数据核对，实测安装版本相同。Linux x64 是本次实际运行的平台；macOS、Windows 一栏依据包文档和构建配置，仍需正式接入时验证。

| 方案 | 新增 npm 包与原生要求 | Linux / macOS / Windows | 许可证 | 判断 |
| --- | --- | --- | --- | --- |
| 异步驱动在工作线程，主线程 `Atomics.wait` | `pg@8.23.1`；自建桥接可只用 Node 内置 `worker_threads`、`MessageChannel`、`SharedArrayBuffer` | 三个平台都有 Node 接口，无原生扩展；Linux 原型已实测 | pg 为 MIT，桥接沿宿主许可证 | 能保持同步入口；自建桥要维护通知、退出、超时和结果传输 |
| 上述路线使用现成桥接 | 再加 `synckit@0.12.3`；迭代加 `pg-cursor@2.22.1`，均无原生编译 | 三个平台可用；Linux 已实测 | 均 MIT | 推荐。库处理同步通信，数据库边界仍由宿主负责 |
| libpq 同步原生驱动 | `pg-native@3.9.1` → `libpq@1.11.0`、`nan`、`bindings`、`pg-types`；需要 `node-gyp`、Python、C++ 工具链、libpq 开发文件 | Linux 已构建；macOS 要 libpq 与编译工具；Windows 要 MSVC、`pg_config.exe`、libpq DLL，位数须一致 | npm 包为 MIT；libpq 为 PostgreSQL License | 小查询最快，但安装、Node ABI 与分发成本更高 |
| 常驻 `psql`，走 stdin/stdout 管道 | 零 npm 驱动；部署 PostgreSQL 客户端程序及 libpq，不必部署数据库服务端 | psql 支持三平台；本次直接同步读管道原型只支持 POSIX，Windows 要另做传输 | PostgreSQL License | 可以实现；宿主要承担参数、结果、错误和流控制协议 |
| 现在开始按模块改异步 | `pg`，需要时加 `pg-cursor`；使用 `Pool`，无需桥接 | 三个平台，无原生编译 | MIT | 长期方向。会改变事务回调及调用链，首批热点可以独立推进 |
| Postgres.js，直接异步或放进线程 | `postgres@4.2.0`，纯 JS、无运行时依赖；线程仍需桥接 | 三个平台支持 Node；Linux 直接异步已实测 | Unlicense | 可替代 pg；自动预编译、连接及值解析仍要按宿主契约配置 |
| 常驻 Node 子进程 + `sync-rpc` | `sync-rpc@1.3.7` + `pg`；每次调用再启动 `nc` 或一个 Node 传输进程 | 无原生 npm 编译；传输程序和平台影响成本 | MIT | 纯通信实测比线程桥慢约两个数量级，不推荐 |
| 嵌入式 PGlite | `@electric-sql/pglite@0.6.1`，WASM | Node/浏览器可用，不需要系统 PostgreSQL | 包为 Apache-2.0，内含 PostgreSQL 组件须保留其许可证 | 是进程内 PostgreSQL，不是连接托管库的驱动；不纳入网络驱动性能排名 |

依赖的直接与传递许可已核对：pg 链中 `pg-int8`、`split2` 为 ISC，其余本次安装的 pg/桥接/原生依赖为 MIT。`libpq` 使用 NAN，不能按稳定 Node-API 预编译包估算升级成本。本机首次安装因 PATH 中没有 `pg_config` 而失败，给构建进程提供已有 PostgreSQL 开发工具后通过。参考 [pg-native 安装及同步 API](https://github.com/brianc/node-postgres/tree/master/packages/pg-native)、[libpq 构建配置](https://github.com/brianc/node-libpq/blob/master/binding.gyp)、[PostgreSQL 许可证](https://www.postgresql.org/about/licence/)。

可核对的版本元数据：[pg](https://registry.npmjs.org/pg/8.23.1)、[synckit](https://registry.npmjs.org/synckit/0.12.3)、[pg-cursor](https://registry.npmjs.org/pg-cursor/2.22.1)、[pg-native](https://registry.npmjs.org/pg-native/3.9.1)、[libpq](https://registry.npmjs.org/libpq/1.11.0)、[postgres](https://registry.npmjs.org/postgres/4.2.0)、[sync-rpc](https://registry.npmjs.org/sync-rpc/1.3.7)、[PGlite](https://registry.npmjs.org/@electric-sql/pglite/0.6.1)。[PGlite 的定位](https://pglite.dev/docs/)是 WASM 内嵌数据库。

## 2. 测量方法与数字

### 第一期门面实现后的对照（2026-12-06）

`scripts/bench-sql-driver.ts` 使用同版本的临时安装与新 PostgreSQL，只读虚构数据。小查询预热 100 次，缓存命中与未命中分别各 3,000 次；分组测量避免热计划被冷计划驱逐。未命中用不同注释区分 SQL，包含完整翻译和输出元数据处理。大结果各 20 次，10,000 行、每行 120 字符文本；迭代每批 256 行并完整消费。耗时含同步等待和值/行归一，不含建连和结果断言。

| 实现与操作 | 样本数 | p50（ms） | p95（ms） | 平均（ms） |
| --- | ---: | ---: | ---: | ---: |
| 原型 synckit 小查询 | 3,000 | 0.0559 | 0.0779 | 0.0631 |
| 门面小查询，翻译缓存命中 | 3,000 | 0.0678 | 0.1210 | 0.0800 |
| 门面小查询，翻译缓存未命中 | 3,000 | 0.2826 | 0.5311 | 0.3178 |
| 原型 synckit，10,000 行 | 10 | 11.043 | 14.296 | — |
| 门面 all，10,000 行 | 20 | 11.768 | 14.046 | 12.153 |
| 门面 iterate，10,000 行 | 20 | 16.394 | 21.570 | 17.229 |

门面增加翻译计划、输出投影和值归一；命中缓存的小查询仍约 0.07 ms，未命中主要增加词法/元数据处理。两次测量没有固定调度，分布用于量级对照。大查询包含行对象构造，完整迭代约 40 批 RPC；原型的“首批后提前关闭”与完整迭代不是同一计时边界。

复现：先在系统临时目录安装驱动并设置 `OMEM_SQL_DRIVER_DIR`，再运行 `node scripts/bench-sql-driver.ts`。脚本自行起新库、复制临时驱动、关闭门面并清理实例；需要时 `--out <报告文件>` 保存不含路径、凭据和机器型号的结果。该脚本复用临时检查夹具的关闭刷盘配置，只做读查询；原型持久事务数字的刷盘保持开启。

环境为 Linux x64、Node 24.18.1、PostgreSQL 16.16。没有固定 CPU 或停止其他工作，尾部延迟会受调度影响。只用虚构数据，测试脚本、包、缓存、数据库和日志均在同一个系统临时目录，用后删除。

临时库仅监听回环地址及权限 `0700` 的私有 Unix socket。`shared_buffers=8MB`、`max_connections=8`、`work_mem=1MB`、`max_wal_size=64MB`、`min_wal_size=32MB`；`fsync`、`synchronous_commit`、`full_page_writes` 保持开启。下面是 Unix socket 数据，不含 TCP、TLS、连接代理或跨区网络成本。

### 2.1 小查询与纯桥接

pg、原生、线程、synckit 四条路线执行 `SELECT $1::int AS n`，绑定变化的整数并断言返回值。每条先预热 100 次，然后按轮换顺序跑三批各 1,000 次。原生参数在适配边界转为文本；pg 没有设置查询 `name`，没有命名语句缓存。计时包含调用、等待及结果接收，不含结果断言。

| 方案 | 样本数 | p50（ms） | p95（ms） | 平均（ms） |
| --- | ---: | ---: | ---: | ---: |
| 直接异步 pg | 3,000 | 0.0328 | 0.0521 | 0.0393 |
| pg-native 同步，参数边界已适配 | 3,000 | 0.0252 | 0.0309 | 0.0264 |
| pg + 自建 SAB 桥接 | 3,000 | 0.0576 | 0.0814 | 0.0659 |
| pg + synckit | 3,000 | 0.0559 | 0.0779 | 0.0631 |
| 常驻 psql + PG 16 `\bind` | 3,000 | 0.1689 | 0.1727 | 0.1678 |
| Postgres.js，`prepare: false` | 3,000 | 0.0432 | 0.0792 | 0.0495 |
| Postgres.js，`prepare: true` | 3,000 | 0.0351 | 0.0575 | 0.0419 |
| sync-rpc + pg，使用 nc 传输 | 100 | 2.4994 | 2.7407 | 2.5186 |
| SQLite 内存库，复用 `SELECT ? AS n` 句柄 | 3,000 | 0.00050 | 0.00062 | 0.00056 |

Postgres.js 和 psql 绑定版本是独立补测，不是上述四条路线的交错批次。psql 为输出机器可读结果，执行 `SELECT row_to_json(t) FROM (SELECT $1::int AS n) t`；其额外成本包含 JSON 生成、文本解析和管道轮询。直接插入整数 SQL 的 psql 原型 p50 为 0.1724 ms，不能把它当绑定测试。

纯通信 echo 返回 `[1]`，不访问数据库：自建 SAB 的 p50/p95 为 **0.0224/0.0266 ms**，synckit 为 **0.0204/0.0233 ms**，均 3,000 次。sync-rpc 的纯 echo 为 **2.4252/2.6995 ms**，100 次。线程查询与直接 pg 的平均值相差约 0.024–0.027 ms；这是本机端到端增量，不能把两个独立分布的分位数之差解释成每次开销。

自建原型用 `postMessage` 发参数，工作线程异步 pg 查询后通过 `v8.serialize` 写入 8 MiB SAB，写长度/状态并通知；主线程 `Atomics.wait` 后反序列化。synckit 使用 `MessageChannel`、`receiveMessageOnPort` 和共享通知，避免自建固定结果缓冲。这也是推荐现成桥接的原因。参考 [synckit 实现](https://github.com/un-ts/synckit)、[Node 工作线程 API](https://nodejs.org/api/worker_threads.html)。

psql 原型保持一个子进程，用 `-X -qAt -P pager=off`，每次绑定后 `\g`，再输出请求结束标记。POSIX 非阻塞管道无数据时等待 0.1 ms。原型使用 Node 私有管道 fd，不能直接移植为正式跨平台实现；数字体现的是这一实现，轮询间隔会影响结果。[PG 16 psql 文档](https://www.postgresql.org/docs/16/app-psql.html)确认 `\bind` 使用扩展查询协议。

一次初始化观察：pg 建连 3.65 ms，原生 1.56 ms；线程创建至首个结果 53.03 ms，synckit 创建至首个结果 62.48 ms。各只有一次样本，而且计时边界不同。正式设计应常驻线程和连接，不能每条查询重建。psql 首次查询等待发生在其他路线初始化之后，没有测完整启动时间。

### 2.2 大结果和提前结束

查询 `SELECT g AS n, repeat('x',120) AS txt FROM generate_series(1,10000) g`。10,000 行的 JSON 表示为 **1,398,895 字节**，约 1.33 MiB。每条路线测 10 次，样本较少，p95 就是该批最大值。

| 方案 | p50（ms） | p95（ms） | 结果处理 |
| --- | ---: | ---: | --- |
| 直接异步 pg | 6.290 | 9.267 | 整批构造 JS 行对象 |
| pg-native 同步 | 5.912 | 8.073 | 整批 libpq 结果转 JS 对象 |
| 自建 SAB | 11.667 | 17.687 | 整批结果加序列化、复制、反序列化 |
| synckit | 11.043 | 14.296 | 整批结果跨线程复制 |
| psql JSON 文本管道 | 14.693 | 17.458 | 服务端 JSON、文本输出与解析 |

`pg-cursor` 读取首批 256 行后关闭，在已开的事务内测读批次与关闭：直接 pg 为 **1.647 ms**，线程桥为 **1.580 ms**，各一次。两条都返回 256 行、成功关闭并回滚。该小样本验证了提前结束，不用于速度排名。[cursor 文档](https://node-postgres.com/apis/cursor)给出了分批读取和关闭接口。

建议 `iterate()` 在适配层缓冲每批 256 行，`return()` 关闭 portal；不能每行做一次同步线程往返。10,000 行需要约 40 批，若每批产生一次远端往返，仅 5 ms RTT 就约 200 ms。`all()` 本来就是整批返回；不能暗中截断或用固定 8 MiB 缓冲把大查询卡住。正式实现须验证 0 行、单行大 BLOB、跨多批及提前关闭。

### 2.3 事务、阻塞和连接数

每条路线建自己的普通持久表，执行 100 次 `BEGIN` → 参数化 `INSERT` → `COMMIT`，每事务写一行。WAL 和提交刷盘保持开启。下表包含本机持久化提交成本，仍不是大表、索引或生产磁盘的吞吐测试。

| 方案 | p50（ms） | p95（ms） |
| --- | ---: | ---: |
| pg | 0.3788 | 0.4722 |
| pg-native | 0.3168 | 0.4135 |
| 自建 SAB | 0.4531 | 0.5811 |
| synckit | 0.4530 | 0.6396 |
| Postgres.js，单连接 | 0.3734 | 0.5049 |

设一个 5 ms `setInterval`，执行一次 `SELECT pg_sleep(0.1)`，查询返回后立即读取计数：异步 pg 用时 100.40 ms，定时器触发 **19 次**；原生、SAB、synckit、psql 分别用时 101.52、101.99、102.07、101.68 ms，触发均为 **0 次**。

`Atomics.wait` 让主线程睡眠，但主线程的 HTTP、心跳、事件推送和取消处理都要等查询结束。原生阻塞和同步管道也如此。现在 SQLite 同步调用同样占住主线程，换成远端数据库会把占用延长到整个网络往返。增加后台连接数不能解除这条主线程限制。

线程原型还测了服务端等待：`pg_sleep($1)` 分别绑定 1、5、20 ms，每档 50 次；p50 为 **2.152、5.170、20.513 ms**。这模拟慢操作，**不是实测网络 RTT**，1 ms 档还包含服务端定时粒度。远端估算用 `N ×（RTT + 执行时间 + 约 0.025 ms 桥接）`，还要加结果复制和排队。

例如一条请求串行查 100 次，RTT 为 0.5/5/20 ms 时，仅往返与桥接约 **52.5/502.5/2,002.5 ms**。同步服务按一条查询一个往返估算，理论上限约 **1,905/199/50 次查询每秒**，尚未计执行、锁等待、消费者工作及每请求多次查询。应先测真实的查询数和同区域 RTT，再决定团队容量。

基准主程序同时保留五个会话。`pg_stat_activity` 查到 pg 直接/线程/synckit 共 3 个、原生 1 个、psql 1 个。推荐生产配置是 **每个应用进程一个数据库工作线程、一个主连接**；取消查询可能短时再开一条连接。只读专用工作者或第二个应用进程另算。异步路线才使用连接池，事务独占借出的 client，按数据库额度限定总数。

## 3. 入口、事务和值的契约

现有 `SqlStatement` 包含 `all/get/run/iterate/columns`，`SqlChanges` 包含 `changes` 和 `lastInsertRowid`。`withinTx` 加入已有事务，`tx` 默认 `BEGIN IMMEDIATE`，回调返回后提交，异常回滚。驱动不能只实现“SQL → 行数组”。入口和事务的定义在 `src/core/db.ts`。

| 边界 | 接入要求 |
| --- | --- |
| 参数 | 翻译层已有参数位置/名称映射，适配层一次完成重排及编码。用户值继续走参数绑定，不拼 SQL；`exec` 多语句无参数脚本与单语句扩展协议分开 |
| 句柄 | 本地句柄保存翻译后的 SQL、参数映射与列信息。`stmt` 的复用不等于必须建服务端命名语句；初版避免依赖跨事务的命名计划 |
| 列信息 | 保留输出名，记录 OID/来源列等可取得的信息。`columns()` 在零行时也可用，不能从第一行猜；现有可空的来源字段可为 null |
| 写结果 | 从 command/rowCount 取得影响行数，不能拿返回数组长度代替。`pg-native.querySync` 只返回 rows，变化数要从 libpq 结果读取；多语句脚本不能只保留最后一个错误 |
| 插入行号 | PostgreSQL 没有 SQLite 的连接级 `lastInsertRowid`。有主键/rowid 的插入用翻译元数据补 `RETURNING` 并隐藏内部返回列；无插入、冲突、REPLACE、显式 id 的行为须与 SQLite 差分核对，不能以 `rowCount` 或任意序列猜 |
| 事务 | 单连接处理 BEGIN/查询/COMMIT/ROLLBACK。回调在主线程同步执行，线程返回事务状态，`inTx` 从适配句柄读取；不能逐条借不同池连接 |
| 事务失败 | SQL 错误带 SQLSTATE、约束与列信息。COMMIT 若实际回答 ROLLBACK，必须向宿主报告失败。回滚失败保留原异常并使连接退役，不继续复用失败事务 |

**事务的两处差异要在接入前处理。** PostgreSQL `BEGIN` 不提供 SQLite `BEGIN IMMEDIATE` 的全库写锁，也不提供同样的快照/并发保证；单连接只保证本进程同步回调不被插队。涉及外部写者的不变量须用原子 SQL、合适隔离级别或有针对性的行锁保障，不能把 `immediate` 简单改名就宣称一致。

PostgreSQL 语句失败会使事务进入失败状态，随后查询报 `25P02`；SQLite 的某些语句级约束失败后仍可继续。如果业务在 `tx` 内捕获约束错误再接着写，需要按该路径明确使用保存点或整体回滚。不给每条 SQL 自动加保存点：它增加往返并改变所有调用成本。直接异步还须把 `tx(fn)` 改成显式等待回调完成，不能让现有同步 `tx` 收到 Promise 后提前提交。[pg 事务要求](https://node-postgres.com/features/transactions)明确全部语句必须使用同一个 client。

### 3.1 值的实测与建议

测试参数含 `00 ff 27 0a` 四字节二进制、带单引号/换行/反斜线的文本、`9007199254740993`、整数标志 1 和 NULL。以下是 pg 默认解析及本次推荐的适配边界；最终值约定还要与列形状/差分报告统一。[pg 类型说明](https://node-postgres.com/features/types)

| 值 | 实测默认返回 | 适配建议 |
| --- | --- | --- |
| bigint，包括计数、整数标志 | `"9007199254740993"`、`"1"`，string | 当前入口默认整数返回 number，安全范围内转换；越界明确抛范围错误，兼容 SQLite 默认行为。若要改为 bigint，应显式改变接口并审计调用者，不能默默丢精度 |
| float8 | `1.25`，number | 保持 number，保留约定中的非有限数处理 |
| numeric | `"1.2500"`，string | 在声明为 numeric 的边界定精度契约；不可全局 Number()。当前普通表的 INTEGER/REAL 方案不需要把 numeric 当普通浮点数 |
| 整数布尔 / PG boolean | bigint 1 返回 string；`true` 返回 boolean | 表中标志继续用整数；确为布尔输出的表达式在适配边界变成 0/1，普通 text 不做数值猜测 |
| text、JSON 文本、时间文本 | text 为 string；json/jsonb 默认为对象 | 既定 JSON/时间列保持 text。确实返回 json/jsonb 时按输出 OID/表达式契约解析，不能把普通 text 看起来像 JSON 就重新编码 |
| bytea | pg、原生适配后、自建 v8 桥返回 Buffer；synckit 返回 Uint8Array | 在结果边界统一为受现有 SQL 值类型支持的字节视图，必须保留偏移与长度；不要序列化成普通数字对象 |
| NULL、空文本 | NULL 为 null，空文本为 string | 区分两者。`get()` 零行为 undefined，不能和一行中列为 NULL 混淆 |

**原生二进制的具体问题**：`pg-native.querySync('SELECT $1::bytea AS b', [Buffer.from([0,255,39,10])])` 返回空 Buffer。该同步入口直接交给 libpq 文本参数；改为绑定 `"\\x00ff270a"` 后四字节完整返回。原生同步异常只抛 `Error(message)`，没有 `code`；`client.pq.resultErrorFields().sqlState` 能读到 `22012` 等字段。两者在原生适配层处理一次。参考 [pg-native 同步实现](https://github.com/brianc/node-postgres/blob/master/packages/pg-native/index.js)、[libpq 错误字段实现](https://github.com/brianc/node-libpq/blob/master/src/connection.cc)。

psql `\bind` 实测正确传入特殊文本和十六进制 bytea；绑定字符串 `NULL` 返回文本 `"NULL"`，并不代表 SQL NULL。正式协议需单独表达 NULL，不能把所有值 String()。用 `row_to_json` + 普通 JSON.parse 读 bigint，`9007199254740993` 实际变成 **9007199254740992**；bytea 返回 `"\\x00ff270a"` 文本。正式管道需要带类型元数据/无损数值解析的编码，不能照搬性能原型。

### 3.2 真实错误与断线

pg、原生适配后、自建线程、synckit 四条路线均实际验证：插入后回滚表中为 0 行；唯一冲突 `23505`；事务内除零 `22012`；随后查询 `25P02`；回滚后下一条查询成功。五条数据库路线（再含 Postgres.js）将 `statement_timeout` 设为 20 ms 后执行 100 ms sleep，均得到 `57014`，恢复超时设置后成功查询。

用另一条连接调用 `pg_terminate_backend`，仅终止试验会话：pg 读到 `57P01`；原生同步读到连接关闭文本，没有 SQLSTATE；未监听空闲 client 错误的自建 worker 退出，主线程只在 **300 ms** 等待上限后返回。新建 pg 连接后查询成功。这说明普通 `worker.on('exit')` 回调不能救正在 `Atomics.wait` 的主线程，退出通知要由同步协议或等待期限覆盖。

推荐连接错误统一为可识别类别并携带原始 SQLSTATE；worker 捕获空闲断线，通知等待方，关闭游标及连接。线程/RPC 截止时间到达后，本连接退役，迟到结果不得进入下一次调用。新连接重做必要初始化，下一次独立操作可以继续；**不自动重放失败的写或整个事务**。提交期间断线可能已经提交，须将结果记为未知，由幂等业务核对。

服务器端 `statement_timeout` / `lock_timeout` 与主线程等待期限分开配置。主线程被同步占住时，依赖它的 AbortSignal、setTimeout 和取消按钮不会及时执行；工作线程可以执行驱动取消，但网络或线程故障仍需要等待期限。不要以异步 `Promise.race` 包住主线程同步调用来宣称有超时。

## 4. TLS、连接代理与私有插件

| 要求 | pg / 线程方案 | libpq / psql | 接入约束 |
| --- | --- | --- | --- |
| TLS 与证书 | pg `ssl` 传给 Node TLS，支持 CA、客户端证书、主机校验、SCRAM/channel binding | libpq 支持 `sslmode=verify-full`、根 CA、客户端证书和 channel binding | 生产校验证书与主机；不要用关闭验证来兼容托管库。配置来源集中处理，避免 URL 的 sslmode 覆盖显式 ssl 对象 |
| 连接超时、空闲断线 | 驱动建连超时、client error、worker 等待期限 | libpq `connect_timeout` 与连接状态；同步调用期间主线程无事件回调 | 设置连接和查询两类期限；重新建连后清除语句/游标状态 |
| PgBouncer transaction pooling | 不设置跨事务的命名 query name；游标只在同一事务内 | SQL `PREPARE` 不跨事务；libpq 协议级预编译受代理配置约束 | 不依赖 session SET、跨事务临时表、WITH HOLD 游标或 session advisory lock；需要时使用事务内 SET LOCAL |
| 命名预编译 | 可选，初版不依赖 | 协议级计划和 SQL PREPARE 不同 | 新 PgBouncer 在 `max_prepared_statements` 非零时支持协议级计划；SQL PREPARE/DEALLOCATE 仍不适用于 transaction pooling |

参考 [pg TLS 与 channel binding](https://node-postgres.com/features/ssl)、[libpq 连接参数](https://www.postgresql.org/docs/16/libpq-connect.html)、[PgBouncer 特性表](https://www.pgbouncer.org/features.html)、[命名语句配置](https://www.pgbouncer.org/config.html#max_prepared_statements)。Postgres.js 初版可用 `max: 1, prepare: false`；若启用自动预编译，先核对代理与 schema 变更行为。[Postgres.js 连接代理说明](https://github.com/porsager/postgres#connection-pooling)

私有插件接口建议分两层：宿主同步门面保持现有 SQL 入口；插件只提供在线程里加载的异步传输模块。注册时提供模块标识和支持方言，宿主解析为已信任插件内的模块，工作线程导入它。**不把宿主的连接对象、闭包或鉴权函数 postMessage 给线程**。设置只传可克隆配置，动态取凭据在提供方建连时完成。

以下是建议的传输契约，尚不是现有插件 SDK API。参数已经由宿主翻译和重排，行数组避免列名重复时在传输层丢列，列投影与应用值归一仍由宿主负责。

```ts
type WireValue = null | string | number | bigint | boolean | Uint8Array;
type TxState = "idle" | "active" | "failed";
type Column = { name: string; type: string; table?: string; column?: string };
type Result = {
  columns: Column[];
  rows: WireValue[][];
  affected: number | bigint;
  command: string; // COMMIT 与 ROLLBACK 必须可区分
  transaction: TxState;
};
interface Cursor {
  columns: Column[];
  read(count: number): Promise<WireValue[][]>;
  close(): Promise<void>;
}
interface Transport {
  execute(sql: string, values: WireValue[]): Promise<Result>;
  describe(sql: string): Promise<Column[]>;
  script(sql: string): Promise<void>;
  cursor(sql: string, values: WireValue[]): Promise<Cursor>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}
// 插件工作模块导出 open(config): Promise<Transport>。
// BEGIN/COMMIT/ROLLBACK 用同一个 Transport.execute，不另开连接。
// 异常携带 category、sqlState、constraint、table、column、message。
```

驱动读取全部数据库数据，须有独立 SQL 驱动权限声明、本人信任和停用清理。进程内注册与加载继续走插件信任边界；工作线程不是安全隔离。退出、撤回信任或换后端时先停止新操作，再关闭游标、连接及线程。凭据不放进 SQL 日志、错误正文、性能报告或响应。服务启动时的版本检查独立于传输模块。

## 5. 推荐预算和 MySQL 差异

推荐 `pg + synckit` 是因为小查询增量小、无需原生安装、已有参数/类型/游标生态，而且同一个 pg 适配可供后续异步模块复用。自建 SAB 原型与 synckit 性能相近，不值得为节省一个纯 JS 依赖维护固定结果缓冲、超时通知和线程通信。libpq 可作为有原生工具链、能承担平台验证成本的备选。

预算按一名熟悉数据库入口的工程师估算，单位为工程日。前提是列形状/写差分、检索与触发器工作已完成；它们的修复时间不算进第 6 步。

| 工作 | 推荐路线预算 | 验收产物 |
| --- | ---: | --- |
| 同步门面、单连接 worker、参数与值、写结果及插入行号 | 2–3 日 | 现有入口行为在 PG 跑通，值/写结果差分 |
| tx、状态、事务错误边界、游标、零行列信息 | 2–3 日 | 提前结束、多批大值、外部写者和失败事务用例 |
| 截止时间、取消、断线、TLS/代理、三平台及插件生命周期 | 2–4 日 | 故障用例、三平台安装/运行、代理配置验证 |
| **第 6 步驱动合计** | **6–10 日** | 一个可接入且可维护的同步 PG 后端 |
| 版本校验、初始化种子、升级、旧 rowid/序列导入 | **另 4–7 日** | 新库/旧库升级与恢复验证 |

因此原方案“驱动与正式初始化几天到一周”建议调整为 **合计 10–17 个工程日**。若断线、事务内恢复或插入行号差分出现额外业务改写，重新估这部分；不能用小查询原型已跑通来缩掉这些验收。

| 其他路线 | 同范围估计 | 成本来源 |
| --- | --- | --- |
| 自建工作线程同步桥 | 7–12 日 | 比推荐路线多约 1–2 日通信及故障维护；不消除数据库边界工作 |
| libpq 原生 | 6–10 日，另 2–4 日平台分发 | 参数/错误/结果适配仍要做；Node ABI、DLL/libpq 和工具链矩阵 |
| 常驻 psql | 10–15 日 | 无损值编码、列元数据、错误帧、流控、跨平台管道和进程生命周期 |
| 首批热点直接异步 | 5–10 日做一个完整模块，余下逐项估 | 调用链、事务借连接、取消、并发不变量一起改；不能套到全部应用 |

建议先把实测慢请求的少量查询合并或转移到异步模块，按模块完成一条调用链。全面异步仍按现有方案以月计，函数清点不是可直接换算的工程量。同步兼容路线应部署在与数据库同区域的位置，上线前测实际请求的查询数量和等待分布。

MySQL 可用 **`mysql2@3.26.1` + 同一个线程桥**，包为 MIT、纯 JS、支持三平台；用 promise API 和单连接 `execute`，TLS、连接期限及池事务沿同样边界。正式接入仍需独立 MySQL 实例验证，PG 数字不用于估算 MySQL 性能。[版本元数据](https://registry.npmjs.org/mysql2/3.26.1)、[mysql2 文档](https://sidorares.github.io/node-mysql2/docs)

MySQL 参数用 `?`，预编译与 PG 不同；BIGINT/DECIMAL 要配置无损读取，时间按既定文本或 dateStrings 契约处理，BLOB 保持字节。`affectedRows` 的匹配/实际变化语义、`insertId`、冲突忽略/更新和缺少通用 `RETURNING` 都需单独映射。DDL 可隐式提交，不能照搬 PG 的事务化升级；事务状态与错误后的可继续性也不同。MySQL 驱动在 PG 门面已稳定后预计再 **3–5 日**，不含已有方案中 **1–2 周**的 MySQL 基线/方言/差分工作。

## 6. 核对方法与待验证项

复现实验在新建系统临时目录运行，固定上述版本：

```bash
npm init -y
npm install --registry=https://registry.npmjs.org \
  --cache=./npm-cache pg@8.23.1 pg-native@3.9.1 \
  synckit@0.12.3 pg-cursor@2.22.1 postgres@4.2.0 sync-rpc@1.3.7
initdb -D data --no-locale --encoding=UTF8 --auth=trust -U postgres
# 写入第 2 节的回环地址、临时 socket、空闲端口和资源配置。
pg_ctl -D data -l server.log -w start
node bench.mjs
node extra.mjs
node durable-extra.mjs
node pipe-bind-bench.mjs
node disconnect.mjs
node rpc-bench.cjs
pg_ctl -D data -m fast -w stop
```

脚本名称仅描述本次临时试验，不是仓库命令。脚本按第 2 节的查询、批次数、时钟 `performance.now()`、最近秩分位数和第 3 节断言编写；原生构建需要现有 pg_config 和运行时 libpq。工作线程异步初始化一次并复用 client；每个请求完成后才开始下一次。所有等待设上限，结束关闭连接/子进程/线程；最后删除整个试验目录。

本次实际完成：表中各路线的小查询、同步 RPC、10,000 行结果、两条游标提前关闭、持久普通表事务、事务回滚/错误/恢复、语句超时、主动断线和新连接恢复。`pg_ctl` 已停止本次实例，`postmaster.pid` 消失；试验包、脚本、缓存与日志在交付前清理。

正式接入还需：macOS/Windows 实测、真实 TLS/代理与同区域/跨区域 RTT、生产表及索引写入、大 BLOB/多批游标、生产模块的插入行号及事务内恢复差分。MySQL、PGlite 性能本次没跑。上述性能是传输原型数据，不是 omem 请求吞吐，也不替代 SQL 语义差分与完整服务验收。
