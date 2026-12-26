# 外部服务：数据库和其他固定的东西怎么换成外部的

omem 现在几乎所有东西都在本机的数据目录里：一个 SQLite 文件、一个文件目录、一个 Git 库、几个明文的密钥文件。个人用这样最省事；要在公司云上给团队部署，就得能接托管的数据库（MySQL 或 PostgreSQL）、对象存储和密钥服务。这份文档给出把这些接口做通用的方案和先后。

本人已定（2026-12-05）：目标是通用，数据库要能接 MySQL 和 PostgreSQL，接口最好能由插件提供；先出方案，后面实施。第 0、1 步已完成。第 2 步第三轮已收尾静态编译错误并交付同数据只读差分首版；动态覆盖合并复验达到 466/577（80.8%），扩大录制后另有 38 条编译缺口。第 3 步 PostgreSQL 普通表基线已交付。当前统计见 [SQL 清单](sql-inventory.md)，实测见 [PostgreSQL 报告](sql-pg-report.md)。服务仍只跑 SQLite。

## 数据库：为什么工作量大，大在哪

| 现状 | 量 | 为什么是问题 |
| --- | --- | --- |
| 同步接口 | 第一轮 483 个文件、5,196 个 SQL 调用或任务对象位置，另有 246 项迁移。第 0 步初始 AST 清点的同步函数 22,553 个、异步函数 3,255 个（含回调） | 服务端数据库的驱动都是异步的。全改成异步，要连同每一层调用者一起改，而且现在很多代码默认“一段同步代码中间不会被别的请求插进来”，改成异步后这个保证没了 |
| 直接写 SQL | C期收口后 5,593 个执行点，静态 4,956，动态 637；收口前 5,587，第一轮为 5,442 | 方言散在各处，JSON、冲突和 rowid 写法散在业务模块中；来源字面量也包含方言层的规则说明，计数见清单 |
| 全文检索 | FTS5 历史建表仍涉及 2 项迁移，显式 `create` 增加 1 个来源字面量；`MATCH`、`bm25` 各 1 个（收口前各 7 个） | 每种数据库的全文检索语法都不一样。好在 omem 是自己先把文字切成词（中文按两字一组）再入库的，不依赖数据库的中文分词 |
| 触发器 | 初始清单 15 项迁移含触发器；最终元数据有 80 个触发器 | 各家语法不同，企业里也常要求一致性放在应用层 |
| 表结构变更 | 246 项只追加的迁移，部分通过变量或生成表达式提供，服务启动时自己执行 | 企业的托管库通常不给应用账号建表权限，变更要先出脚本、走评审 |
| 设备间同步和备份 | 直接操作 SQLite 文件 | 这部分只对个人版有意义，服务端版本用托管库自己的备份 |

清点范围是 `src/`、`plugins/`、`packages/` 的非测试 TypeScript。执行点按调用位置、SQL 任务对象或迁移数组元素计，一段迁移中的多条 SQL 不拆开。方言表与基线按来源位置计：5,387 个像 SQL 的字面量，涉及 493 个文件；同一种写法在同一个字面量内只计一次，不依赖执行点展开。SQL 参数沿转发函数追到调用方，同一执行链可有多个位置。迁移的触发器和 FTS 数量按迁移项计，重复定义和生成模板没有展开成最终数据库对象。

动态骨架中完全未展开的位置以逐条 JSON 的 sql 为 `${…}` 核对，unresolved 标记仍含插值的位置。数组 push/join、对象字段、任意函数返回值和运行时配置仍可能缺少完整语句或执行调用；独立的 SQL 字面量进入 JSON 的 literals，并受方言基线约束。纯表名、列名及跨字面量才形成的方言词可能漏掉，外部文件和纯运行时生成的 SQL 也要在后续接入时核对。

**MySQL 和 PostgreSQL 差多少**：最大的两块（同步改异步、方言）两边一样要做。方言上 MySQL 更费事一些：

| 项 | PostgreSQL | [MySQL](mysql.md) |
| --- | --- | --- |
| JSON | `jsonb` 加操作符，`jsonb_array_elements` 对应 `json_each` | 原文存 `longtext`，用 `JSON_TABLE` 展开数组 |
| 写入冲突 | `on conflict` 语法和 SQLite 几乎一样，有 `returning` | `on duplicate key update`，没有 `returning` |
| 条件索引 | 有 | 普通索引去掉条件，唯一键用 `case when` 函数索引 |
| 全文检索 | `tsvector` 配 GIN 索引，能直接吃切好的词 | `FULLTEXT`，写入和查询时给两字词加 `zz` 前缀 |
| 向量 | 有 pgvector 扩展 | 没有内置的，得另接向量库 |
| 大小写和排序 | 默认区分大小写 | 用 `utf8mb4_0900_bin` 区分大小写和尾部空格 |
| 版本下限 | 正式基线与检查按 16+，实测 16.16 | [8.0.31 起，实测 9.7.4](mysql.md) |

所以先做 PostgreSQL，MySQL 作为第二个；两个都只是“一个驱动加一份方言表”，上层不再各写一遍。

## 数据库：怎么做

思路是两件事分开做：**先把方言做通用，同步接口先留着；异步化以后按热点慢慢做。** 这样最早几周就能跑在托管库上，不用等全部改完。

| 步 | 做什么 | 说明 |
| --- | --- | --- |
| 0 清点（已完成） | `scripts/sql-inventory.ts` 用 TypeScript AST 生成 [汇总清单](sql-inventory.md)，`--json <路径>` 导出逐条清单。`test/kernel/db/dialect/sql-inventory.test.ts` 用 `scripts/sql-baseline.json` 限制直接连接、直接 prepare/exec、动态 SQL 和来源字面量中的每种 SQLite 写法只减不增 | 基线含每项在各文件中的数量，增长时说明新增文件和处理办法；下降只提示。`--check` 只检查，`--update-baseline` 更新基线，必要的增长要在提交说明写原因 |
| 1 一个入口（已完成） | `db.ts` 外收拢 146 处 prepare、28 处 exec、6 处非嵌入连接、6 处事务状态读取和 2 处 SQL 函数注册；普通模块直接调用为 0 | 预编译、迭代、脚本、事务、文件管理均经入口；快照嵌入脚本保留 prepare 10 / exec 15 / 连接 3。专用模块和例外受独立基线约束，详见下节 |
| 2 方言层（第五轮读写复验已交付） | 第一轮已做：`src/core/sql-dialect/` 提供纯函数和规则表，`scripts/sql-pg-check.ts` 用临时 PostgreSQL 预编译清单。尚未接 `db.ts` 执行路径。第二轮已定类型、参数编码与 rowid/唯一键，收敛静态失败；第三轮动态38条编译缺口已在第五轮收敛；连接历史、序列下界和失败事务有参考执行与双库回归，仍留生成id及触发器依赖差异；`json_each` 首版用兼容函数，全文检索仍走独立能力。[MySQL M2](mysql.md) 做方言和预编译检查 | 预编译检查名字和类型，语义兼容要靠同数据回归；不能只看通过率 |
| 3 表结构（PostgreSQL 和 MySQL 基线已交付） | 从迁移后的空库生成 PostgreSQL 和 [MySQL M1](mysql.md) 的基线建表脚本；以后的迁移各家各出一份脚本。服务启动时只核对版本，不自己改表；变更用单独的命令导出脚本或执行，方便走评审 | SQLite 版照旧启动时自己迁移 |
| 4 检索（SQLite 接口与独立 PG 后端已完成） | 全文检索已收成 `TextIndex`：14处写语句、七查询点、三张映射及启动/pull/重定向入口统一，SQLite 用 FTS5，PostgreSQL 用 `tsvector`（吃切好的词），[MySQL M4](mysql.md) 用 `FULLTEXT`，也可以接外部的搜索服务。向量走已有的 `VectorIndex`：pgvector、外部向量库或插件 | C期保持原事务和过滤时机，308组基准一致，T2子集 nDCG@10 69.01 → 69.01；[接口与实测](text-index-sqlite-report.md)。D 期独立 PG 后端已实现 tsvector/GIN/ts_rank 与 full 重建，仍未接服务；公开集及候选预算实测见 [D 期报告](text-index-postgres-report.md)，BM25 待取舍 |
| 5 触发器 | [MySQL M1](mysql.md) 已生成触发器和级联删除语句。PostgreSQL 的 80 个 AFTER 行级触发器已实现；13 组 247 条夹具，另验关注时间和再入。派生表导入/比较、生成列契约及实际触发器记录已接入离线差分；NULL 检索引用的主键差异单列 | 按本人选择保留各数据库触发器，页面创建时间暂留；见 `sql-triggers-fts-plan.md` |
| 6 驱动（PostgreSQL 第一期与服务入口已实现） | [MySQL M3](mysql.md) 接入驱动和初始化命令。pg + synckit 常驻线程/单连接传输与同步门面，pg-cursor 每批 256 行；依赖只在选择 PostgreSQL 后安装。值/参数/错误、列描述、事务状态及期限/断线已验证。2026-12-09 起选了 PostgreSQL 时服务和工作进程都用它：`omem setup database --init` / `--migrate` 装基线和升级脚本，启动只核对版本，起不来就不启动、不退回 SQLite；immediate 事务用 advisory 锁当全库写锁 | 还差写契约的序列水位和 REPLACE，再用现有测试在 PG 跑。同步网络等待占住主线程，容量按真实查询数与 RTT 评估；见 [服务入口](postgres-driver.md#服务入口2026-12-09) |
| 7 异步化 | 按热点把模块改成真正的异步加连接池：先是检索和运行事件这类读多写多的，再是其余。每改一个模块，同时把它依赖“不会被插队”的地方换成显式的事务或锁 | 不急，量出瓶颈再做；这一步才是“以月计”的那部分，但可以无限期地一块一块来 |

**由插件提供驱动**：驱动是一个很小的接口（方言名、执行一条语句、开事务、关连接）。内置 SQLite、PostgreSQL、MySQL 三个；另留一个插件位，企业内部要走自己的鉴权、代理或密钥服务取连接的，写在私有插件里，不进这个仓库。因为它拿到的是全部数据，只允许本人信任过、在宿主进程里运行的插件提供。

**哪些留在 SQLite 版**：设备间同步、按文件的备份和拉取、只读工作线程直接开文件。服务端版本用托管库的备份和只读副本。

**实测进度**（2026-12-06，PostgreSQL 16.16）：第 0、1 步已完成；第 2 步第二轮和第 3 步 PostgreSQL 普通表基线已交付。第一轮为 5,442 个执行点，第二轮首次交付前为 5,536，后者实测报错 375。合并后的清单为 5,580；录制分类修正前后总数相同，逐类对照见 [实测报告](sql-pg-report.md)。

| 项目 | 第一轮 | 第二轮 | 处理结果 |
| --- | ---: | ---: | --- |
| 静态编译通过 | 4,265 | 4,525 | 其中语义待复核 899 → 1,035；通过只代表名字和类型能分析 |
| 静态 PG 报错 | 365 | 1 | 类型、歧义、聚合、别名、递归与冲突问题已收敛；剩 JavaScript 注册的应用函数 |
| 静态翻译拒绝 | 25 | 0 | JSON 路径、时间与 REPLACE 已补；SQLite DDL/文件操作另列 |
| 历史迁移 | 未单列 | 271 | 包括 23 个动态历史初始化点；新 PG 库只装基线 |
| 运行脚本 | 计入 PREPARE 失败 | 2 | 隔离 schema 实执行，与普通 DML 分开 |
| 静态片段 | 26 个失败 | 23/26 已录到完整语句 | 其余 3 个片段列入待补清单，不改片段 |
| 非 SQLite 专用动态点 | 569 未查 | 202/573 覆盖（35.3%） | 位置确认 189、入口 6、骨架估计 7；当前清单比第一轮多 4 个动态点 |
| 录制新增完整 SQL | 未查 | 335 | 范围内通过 302/322（93.79%），PG 报错 20；SQLite 专用 12、FTS 1 |
| 正式表结构 | 检查对象 675/676 安装 | 690/690 安装 | 229 张普通表，4 张 FTS 元数据不建表；80 个触发器另列完整定义 |

第二轮的三批录制选自动态排行靠前的模块，共 23 个测试文件、227 个用例，全部通过。`--maxWorkers=2`，测试执行合计 232.96 秒；批间只做代码和报告核对。生成的 SQL 不包含绑定值，当时未覆盖 371 个动态执行点。

**第三轮实测**：5,587 个执行点中编译通过 4,529，语义待复核 1,036，静态 PG 报错和翻译拒绝均为 0。58 份快照回放 98 条不同读 SQL、1,378 次调用：一致 790、类型表示 28、不同 560，PG 错误 0；范围外另有 58 次。动态覆盖 466/577（80.8%）：位置/入口确认 448，骨架估计 18。新增完整 SQL 1,883 条，范围内 1,067/1,105 通过（96.6%），新暴露编译失败 38；111 个动态缺口与 3 个片段均有原因，见 sql-pg-uncovered.md。

扩大录制后的 38 条编译失败：UPDATE OR IGNORE 22、类型不匹配 5、递归项 LIMIT 4、多递归项 3、整数条件 2、SELECT 别名引用 1、IS NOT 子查询 1。这些是静态未知模板展开后新暴露的错误，和读差分结果不同分别统计。完整处理办法见 sql-pg-report.md。

560 次不同中，返回列形状占 557 次：新增 rowid 487、表达式默认列名 27、别名大小写 43。其余 3 次分别是 JSON 数字文本条件、聚合标量类型和空聚合，来自专门的读边界夹具。实际模块还需扩大数据类型边界，当前相同结果也只覆盖报告中的模块与参数。

**第五轮实测**：38条动态编译缺口收敛；完整清单5,610点、4,552通过，错误与拒绝均为0。20个模块测试文件、258段，逐SQL原因见 `sql-pg-diff-report.md`。

- **终态读**：26,703次，不同和PG错误均0；类型表示1,165次、已知不影响3次单列。
- **写DML**：一致5,747、已知不影响132、不同83（片段生成id）、PG错误0、范围外455。
- **传播与状态**：按表传播保留33,781调用，相对同一录制的旧规则恢复6,317次。段后表不同16，序列跳号100项按下界/单调契约单列。

**后续顺序与预算**：第五轮完成38条动态编译缺口与三条写契约，差分改为按表传播。触发器 A、B 期已实现；生成 id 的跨库对应、JSON 输出类型描述、TextIndex 与正式初始化继续作为接入前置项。具体根因和实测见 `sql-pg-diff-report.md`。

**触发器 A、B 期复验**：28 文件 330 项通过，13 组夹具共 247 条。六批 258 段中，范围内按序调用 33,768 → 33,919，终态读 26,706 → 26,867；读不同和 PG 错误均为 0，按序调用不同 804 → 137。十张触发器维护表新增 917 次段后检查，908 次进入比较。全量预编译 4,553 点通过，翻译拒绝和 PG 错误均为 0；细节见两份 PG 报告。

| 接下来的工作 | 做法 | 估计 |
| --- | --- | --- |
| 新录制编译失败 | 第三轮38条缺口已收敛；22表冲突过滤、递归预算与数字条件有复验 | 本轮完成；新增参数/并发分支随接入补验 |
| 返回列与 JSON 差异 | 列形状已收敛；JSON提取/展开须在正式驱动保留动态标量类型，不凭字符串猜类型 | 输出类型描述纳入驱动2–3日的参数/结果工作 |
| 读写差分与写语义收敛 | 六批分段回放已实现；继续验证生成id对应、REPLACE删除/默认值及扩大后的日期/JSON路径参数分支 | 剩余 4–7 工程日；触发器和正式初始化另算 |
| 检索与一致性 | PG 触发器 A、B 期已实现，派生数据已进入差分；剩余 TextIndex 先接 SQLite 再接 PG。七处全文查询都保留截断前的过滤 | C、D 两期原估剩余 6–10 工程日；MySQL 原估另 5–8 日，同表 AFTER 与外键级联限制需重新核对，见迁移设计 |
| 驱动与正式初始化 | 推荐 pg + synckit 单连接工作线程，保留同步门面；补游标、事务失败状态、截止时间、TLS/代理与三平台验证，初始化另做版本、种子、升级和 rowid 导入 | 驱动 6–10 工程日，初始化另 4–7 日，合计 10–17 日；详见驱动实测 |
| MySQL 基线与方言 | 复用元数据和差分框架，真实 MySQL 8.0 检查 JSON_TABLE、生成列索引、文本键及自增回读 | 1–2 周；业务改写多时追加 1 周 |

PostgreSQL 接入原估约六到九周，包含触发器 A、B 期。两期已实现，检索 C、D 期原估剩余 6–10 日，驱动与初始化原估 10–17 日，另有生成 id 对应、数据转换与差分边界的收尾。MySQL 的类型、排序和全文参数需要自己的实测。

**部署时还要另外确认的**（和选哪种数据库无关）：容器的本地盘通常不持久，数据目录里的文件要一起搬到对象存储；容器里能不能用 bubblewrap 做沙箱不一定，可能要换成远程的沙箱；访问公网模型和代码托管的出口要单独申请。

### SQLite 基线与升级

`src/core/db.ts` 的 `openDb` 按 `pragma user_version` 判断从哪一版开始升级。

| SQLite 库 | 打开时的处理 |
| --- | --- |
| 空库 | 执行 `src/kernel/db/baseline.sql`，把版本记为 296，再逐版执行后续迁移 |
| 第 1 到 295 版 | 保留原库，提示先用提交 `dbece9793` 打开一次，升到第 296 版。拉取另一台设备的快照也检查版本，对方先升级再重拉 |
| 第 296 版及以后 | 从库里记录的下一版开始执行，每版的 SQL 和版本号在同一个事务里提交 |

基线包含事项提供方的三张表和模块版本表 `omem_module_versions`。新库写入本人账号，在 `kv` 里把 `item_expiry_since` 设为建库时间，把 `asks_fts_cursor` 设为空字符串。核心迁移执行完，`migrateModules` 再按各模块自己的版本升级。

**下次合并基线**

1. 先建一个新库，保存 `select type, name, tbl_name, sql from sqlite_schema where name not like 'sqlite_%' order by type, name` 的结果作对照。
2. 运行 `node scripts/sqlite-baseline.ts`。脚本用现有基线和后续核心迁移建库，按原列序导出普通表和虚表，再依次导出索引、视图和触发器。FTS5 的影子表由 SQLite 自己建。
3. 核对种子数据，更新 `BASELINE_VERSION` 和旧库提示里的提交号，再移除已并入基线的迁移。
4. 用新基线建库，执行第 1 步的查询，逐行核对结果。重跑 `node scripts/sql-pg-schema.ts`，确认 PostgreSQL 基线相同。

### 第 3 步：PostgreSQL 正式基线（2026-12-06）

`node scripts/sql-pg-schema.ts` 创建全新 SQLite 文件，执行基线和后续迁移，再读取最终元数据。新库依次安装 `schema/postgres/` 下的 `compat.sql`、`baseline.sql` 和 `triggers.sql`。

迁移或兼容函数变化后重新运行这个脚本。它还会更新安装程序使用的 `drivers/postgres/baseline-check.json`。即使没有 PostgreSQL，测试也会核对表名和函数名，并逐字节比对 `schema/postgres/` 里的三份 SQL、`columns.json` 和 `deferred.json`。

这份基线交付普通表、约束、索引和视图。第 5 步触发器由单独的 `triggers.sql` 安装；FTS5 留待第 4 步，检查库不建占位 FTS 表。`deferred.json` 列出全部最终定义、模块、职责和 rowid 候选引用位置，供下一步逐项迁移。rowid 引用按查询层级及表别名定位，无法展开或有歧义的原语句另列。

| 取舍 | 基线做法与理由 |
| --- | --- |
| JSON 列 | 2026-12-11 起是 jsonb：有 `{}` / `[]` 默认值的 TEXT 列，加上没有默认值但只存 JSON 的列，共 173 个；`runs.output`、`run_events.data` 留 text（见下面“JSON 列改 jsonb”）。清单在 `scripts/sql-pg-schema.ts` 的 `isJsonColumn`，`columns.json` 的 `columnTypes` 写 `jsonb` |
| 整数、整数布尔 | INTEGER 用 bigint，含 0/1 标志；保留原 CHECK，不改 boolean，避免所有调用者重新编码 |
| 实数与二进制 | REAL 用 double precision；BLOB 用 bytea；无声明类型按 BLOB 亲和性处理，当前普通表没有这种列。NUMERIC 亲和性预留 numeric |
| 时间 | 文本时间保持 text，保留 UTC 字符串及原排序。兼容时间函数边界显式转换；不统一成 timestamptz |
| 隐含 rowid | 所有普通有 rowid 表加同名 bigint identity 和唯一索引；整数主键表复用该主键，翻译 rowid 别名。WITHOUT ROWID 不补列。通用动态查询也能引用 rowid，故不只给静态清单命中的表加列 |
| 游标与排序 | 导入保留原 rowid/整数主键，再把序列设到最大已导入值之后。rowid 唯一索引支持分页与倒序；默认序列递增、不复用删除值，与 SQLite 删除最大值后的自动分配不同，需差分检查 |
| 默认值 | 常量和时间默认值从元数据翻译；同步标识随机默认值用去横线的 gen_random_uuid，保留 32 位小写十六进制，接受 122 位随机熵。它用作唯一标识，不用作密钥 |
| 主键与唯一键 | 保留单列/复合主键、内联 UNIQUE 和最终唯一索引。PostgreSQL 主键隐含 NOT NULL；迁入前审计 SQLite 文本主键 NULL。唯一键的 NULL 默认仍相互不同 |
| CHECK、条件/表达式索引 | 从最终 sqlite_schema 提取并翻译，不删条件。JSON 的 IS 数值比较经 json_numeric，保留数字/布尔与字符串的区别；JSON 文本表达式排序仍需差分检查 |
| 外键 | 按 foreign_key_list 的分组与顺序生成，表和索引装完后添加，保留 UPDATE/DELETE 动作。当前元数据没有需保留的延期约束 |
| 视图 | 使用最终视图定义，翻译后安装；失败必须报错，不补空视图 |
| 触发器与 FTS | 80 个触发器、4 张 contentless FTS5 表及全部定义另列；影子表不导出。基线配合 `triggers.sql` 提供触发器行为；检索行为仍待第 4 步 |

清单语句中已按查询层级和别名定位到 30 张有 rowid 引用的表，逐条文件与行在 `deferred.json`。其中 `memory_rowids`、`page_rowids`、`req_rowids` 保留现有整数 rowid 主键；其余直接依赖隐含 rowid：

`archive_rules`、`asks`、`attention_rules`、`ci_watches`、`code_refs`、`decision_sweeps`、`designs`、`improve_goals`、`item_provider_targets`、`items`、`lark_kb_pending`、`lark_messages`、`lark_people`、`memories`、`messages`、`notifications`、`page_cites`、`page_corrections`、`plugin_hook_deliveries`、`req_tests`、`runs`、`session_cleanup`、`situation_instances`、`spaces`、`study_directions`、`study_findings`、`study_pushes`。

另有 13 个来源语句含动态表名或有歧义的 rowid，原文位置单列。基线为所有普通表保留 rowid 能力，避免这些通用生成器在接入时缺列。INTEGER PRIMARY KEY 的其他表复用原整数主键，不增加第二列。

JSON 的 NULL 安全数值比较约定：JSON 数字与布尔经 `json_numeric` 返回 numeric（true=1、false=0）；JSON 字符串、对象、数组、null 和缺失路径返回 SQL NULL。在 `IS [NOT] 数字` 中这些值都不等于数字，兼容原来的判断。数值上下文与写入参数约定见下面第 2 步第二轮。

**启动核对的设计**：将来外部数据库用独立版本表记录方言、基线版本、基线摘要和已执行脚本编号。服务启动只读取并校验与应用所需版本相同、关键结构摘要一致，版本或结构不符时停止启动并给出所需脚本，不持有 DDL 权限。SQLite 仍按现有迁移运行。这一轮只交基线，不实现启动校验。

**变更脚本的设计**：SQLite 迁移仍只追加；每次结构变化同时重新生成最终基线，另提供 PostgreSQL 的有序升级/数据搬迁脚本。脚本声明起止版本、校验前置状态，DDL 与版本更新在事务内执行。新库只装基线，旧 SQLite 历史迁移不在 PostgreSQL 重放。独立命令负责导出/执行，经部署方评审后使用；本轮不实现该命令。

### JSON 列改 jsonb（2026-12-11）

PostgreSQL 上 JSON 列用原生 jsonb，读 JSON 不用再把文本解析一遍。SQLite 不变，仍是 text。

**哪些列**：173 个，清单在 `scripts/sql-pg-schema.ts` 的 `isJsonColumn`，生成器据此写基线和 `columns.json` 的 `columnTypes`。

| 来源 | 列数 | 怎么定的 |
| --- | ---: | --- |
| 有 `'{}'` / `'[]'` 默认值的 TEXT 列 | 134 | 默认值说明它存 JSON；常驻服务器备份库里逐列查过，没有不是 JSON 的值 |
| 没有默认值、只存 JSON 的列（`JSON_COLUMNS_WITHOUT_DEFAULT`） | 39 | 备份库前 300 行全是对象或数组，再全表查没有不是 JSON 的值，写入处都是 `JSON.stringify` |
| 留 text（`JSON_TEXT_COLUMNS`） | 2 | `runs.output`、`run_events.data`：回答和工具输出原样写进来，备份库里有 jsonb 拒收的 `\u0000`（各 1 行和 103 行）和落单的代理项（`run_events.data` 30 行）。写入已经按下面的“写入时去掉 jsonb 不收的转义”处理，留 text 是为了升级时不重写这两张大表（`run_events` 约七百万行） |

`lark_messages.raw_content` 不算 JSON 列：备份库 24,212 个非空值里 9,210 个不是 JSON。

**翻译层**（规则 `jsonb-text`、`jsonb-write`、`json-each-value`）：

| 位置 | 做法 |
| --- | --- |
| JSON 函数的文档、输出列、和 JSON 值（参数、JSON 字面量、另一个 jsonb 列）比较、IS NULL、GROUP / ORDER BY、列清单 | 保持 jsonb。输出列由驱动转成紧凑文本 |
| 其他位置（LIKE、instr、`||`、length、max、CASE 分支、`json_set` 的值、和普通 text 比较） | `omem_compat.json_minify(列)`：SQLite 那样的紧凑文本 |
| 写进 jsonb 列（INSERT 的 VALUES / SELECT、UPDATE 和 DO UPDATE 的 SET） | 参数和常量由 PostgreSQL 按列类型解析；JSON 函数造出的值直接写 jsonb，不经紧凑文本；其他表达式 `(x)::jsonb` |
| JSON 函数读 json_each 的 value（`json_extract(h.value, '$.ref')`） | 这个 json_each 换成 `json_each_j`，多给一列 jsonb 的 `jvalue`，函数读它，不再把元素打印成文本再解析 |

列名按 SQL 的作用域解析：先看最内层 SELECT 的来源，来源里有 CTE、子查询或表函数又不是已知表时不当 jsonb；`excluded.x` 按 INSERT 的目标表。没有加全局的 text→jsonb 隐式转换。

**兼容函数**：`json_extract` / `json_type` / `json_numeric` / `json_value` / `json_array_length` / `json_each` / `json_compare` / `json_text` / `json` 都有 jsonb 版，直接读 jsonb；text 版留给参数、json_each 的值和留 text 的列。`json_scalar`、`json_kind`、`json_extract`、`json_type` 和 jsonb 版的 `json_numeric`、`json_value`、`json_array_length` 改成不带 strict、函数体不带 FROM，PostgreSQL 会把它们内联进查询（strict 的 SQL 函数体里有 CASE 时每行都要调用一次），传 NULL 结果照旧是 NULL。

**驱动**：jsonb 列读回的是紧凑的 JSON 文本（去掉 jsonb 文本形式在 `,` `:` 后加的空格），和 SQLite 一样是字符串。

**写入时去掉 jsonb 不收的转义**：JSON 允许 `\u0000` 和落单的 UTF-16 代理项（`JSON.stringify` 遇到这种字符串就这样写），jsonb 不收，text 列上的 JSON 表达式索引也不收，整行写不进。翻译层把写进 JSON 列（jsonb 列和 `jsonText` 里留 text 的 JSON 列）的值里的参数标成 `jsonText`，驱动绑定前用 `jsonbSafe` 去掉 `\u0000`、把落单的代理项换成 `\ufffd`；`encoding: json` 的参数（`json_set` 等的值）编码后同样处理。和 SQLite 导入（`import-sqlite.ts`）的替换一致。只在 PostgreSQL 上改值，SQLite 照原样存。

**键的顺序**：jsonb 按键长、再按字节排对象的键，去掉重复键（留最后一个），数字按 numeric 规范化。读回的对象和写进去的顺序可能不同，所以代码里拿读回的 JSON 和新构造的对象比时用 `sameJson`，要稳定文本（哈希、比对）时用 `stableJson`（键排好序）。

**效果**：`test/loops/insights/search-log-insights.test.ts` 的夹具（六万条检索记录、每条 10 个结果），Windows 本机 PostgreSQL 16.16，三次取中位数；本机同时有别的测试在跑，数字偏大。

| 查询 | 改前（text） | 改后（jsonb） | SQLite |
| --- | ---: | ---: | ---: |
| 检索漏斗 `searchFunnel` | 5,163 ms | 1,505 ms | 822 ms |
| 未打开清单 `searchMisses` | 216 ms | 292 ms | 555 ms |
| 展开结果按 kind 计数（json_each + json_extract + group by） | 8,700 ms | 832 ms | 784 ms |
| 第一个结果的 ref（json_extract + like） | 941 ms | 61 ms | 143 ms |
| 结果数求和（json_array_length） | 3,251 ms | 49 ms | 146 ms |

检索漏斗仍过不了测试的 1 秒线：60 万个元素逐个展开，json_each 每行要走对象、数组、标量三个分支（还有一层 Memoize），`json_extract` 的取值和判类型比原生 `->>` 慢几倍；物化的 `logs` CTE 复制六万行 jsonb 约 160 ms。

第 296 版 PostgreSQL 基线直接创建 jsonb 列及相关索引和视图。初始化时再用 `triggers.sql` 安装触发器。后续结构变更从 `0297.sql` 开始逐版执行。

### 第 1 步的入口与保留项（2026-12-05）

普通模块的 SQL 一律经 `src/core/db.ts`。`Db` 仍是 `DatabaseSync`，SQL 文本、迁移、查询结果和同步调用方式保持原样。调用位置与完整专用模块清单由 [SQL 清单](sql-inventory.md) 生成。

| 入口 | 用法与行为 |
| --- | --- |
| `all` / `one` / `run` | 一次性执行；每次重新编译，接受位置参数或命名参数对象 |
| `stmt` | 编译一次，返回自有 `SqlStatement`；只有 `all/get/run/iterate/columns`，不暴露驱动句柄 |
| `iterate` | 编译一次并逐行读；迭代参数在创建时绑定，提前结束时释放驱动游标 |
| `exec` | 多语句脚本与 DDL |
| `tx` / `withinTx` / `inTx` | `tx` 默认立即事务，`{ mode: "deferred" }` 保留普通 BEGIN；`withinTx` 加入已有事务；`inTx` 读取状态 |
| `openDb` / `openSqliteFile` | 前者沿用应用迁移，后者只打开文件，可只读；不设置 pragma，不跑迁移 |
| `sqliteAll` / `sqliteOne` / `sqliteRun` / `sqliteExec` / `sqliteFunction` | SQLite 文件管理、目录查询、pragma 和 SQL 函数注册 |

入口与句柄的编译、执行、取行、关闭游标均经 `noteSync`，`openSqliteFile` 的打开操作也计时。`inTx` 只读内存中的事务布尔值，不计时。句柄在创建时生成计时标签，逐行读取只计驱动操作，不把消费者处理一行的耗时算作 SQL。`all/one/run` 不加语句缓存。

SQLite 文件专用模块按用途圈定，以下路径均在 `src/` 下；完整理由在生成清单里：

- **设备快照与恢复**：`core/pull.ts`、`pull-data.ts`、`pull-snapshot.ts`、`pull-repos.ts`。
- **文件统计与回填**：`core/storage-scan.ts`、`core/file-refs-worker.ts`。
- **只读检索**：`search/read-worker.ts`。
- **密钥库**：`auth/vault.ts`。
- **文件管理命令**：`core/sqlite-file.ts`。

设备快照、Git 副本恢复、文件页占用、只读工作进程和独立密钥库不走服务端数据库。

`peer-exec.ts` 的按文件只读查询和 `cli-main.ts` 的空闲页、压缩操作已挪进 `sqlite-file.ts`，其余业务代码照常经入口。`file-refs.ts` 和 `items/provider-schema.ts` 参与应用库初始化，按普通模块管理；`browser-context-worker.ts` 使用调用方提供的连接，也按普通模块管理。

**保留项**：`pull-snapshot.ts` 的独立子进程脚本保持原样：10 处 prepare、15 处 exec、3 处连接。它属于专用模块。显式例外表为空；没有保留含 await 的手写业务事务。专用模块外直接调用必须为 0，更新基线也不放行；非嵌入连接即使在专用模块也必须经 `openSqliteFile`。

清点的 `prepare` / `exec` 直接调用与解构借出共用方法签名判断：识别 `node:sqlite` 声明或首参接收字符串的结构类型。解构覆盖匿名属性类型、`Pick<Db, …>`、泛型约束、交叉类型、重命名和函数参数，计算键支持字符串字面量及字符串常量。正则 exec 和首参只接收数值的方法仍排除。

解构借出的 `isTransaction`、`location` 和其他驱动能力沿 `node:sqlite` 的 DatabaseSync / StatementSync 声明识别。`catch` 的 `unknown/any` 无法静态溯源，保留为识别边界。入口文件自身不纳入“入口外直接调用”。

文件扫描与压缩命令共用 `sqliteFreeBytes`，空闲字节仍按空闲页数乘页大小计算。

| 事务位置 | 原来 | 现在与异常边界 |
| --- | --- | --- |
| `agents/code-chain.ts` · `settleCodeChain` | BEGIN IMMEDIATE；提前返回由 finally 提交；失败回滚 | `tx`；成功与提前返回提交，异常回滚链状态和消息 |
| `agents/review-fix.ts` · `queueStandaloneFix` | BEGIN IMMEDIATE；创建轮次、登记备注后 COMMIT，再关闭旧询问 | `tx` 返回轮次和原轮次列表；关闭询问仍在提交后。登记失败回滚，关闭询问失败保留已提交的新轮次 |
| `plugins/contributions.ts` · `seedContributions` | BEGIN；新规则与导入登记一起提交，失败回滚后继续其他规则 | `tx` 的 deferred 模式；失败后的清理和继续导入保留 |
| `core/file-refs.ts` · `backfillFileRefs` | 每批 BEGIN IMMEDIATE；无游标时先提交再退出；失败回滚 | 每批 `tx` 返回是否继续；没有游标也结束事务，当前批引用和进度一起回滚 |

四处均有 `test/kernel/db/db-entry-transactions.test.ts` 的故障注入覆盖；`test/kernel/db/db-entry.test.ts` 覆盖普通 / 立即事务、加入事务、命名参数、句柄复用、迭代提前退出、计时和无迁移只读连接。

2026-12-05 的本机内存写入小基准：每轮 10 万次，交替运行裸句柄与入口句柄，预热两轮后取六轮中位数。裸句柄 43.872 ms，入口句柄 56.282 ms，增加 12.410 ms（28.3%），每次约 124 ns。两边都只编译一次；此数只描述内存热循环，文件提交与锁等待另计。

**第 2 步接入建议**：第一轮未接入执行路径。先用检查工具确定正式列类型和绑定参数的类型契约，再让 `stmt` 与一次性 `all/one/run` 共用编译转换点，`exec` 走脚本转换点；SQLite 专用入口保留原文。句柄接口已覆盖命名参数、列信息、变化数和迭代关闭，第 6 步实现同一接口。

### 第 2 步第一轮的取舍（2026-12-05）

- **纯词法转换**：字符串、引号标识符和注释不参与匹配。占位符按 SQLite 槽位映射为 PostgreSQL 连续参数；规则表写明语义提醒和拒绝原因，MySQL 明确返回未实现。
- **兼容函数**：`instr`、`glob` 和 JSON 读取/展开用 `omem_compat`，便于处理 JSON 的实际形状；JSON 标量和展开值返回 text，数字比较、排序及布尔条件须核对类型。`json_patch` 用递归函数实现合并；其他 JSON 写入和时间用原生表达式。
- **检查结构**：从迁移完成的全新 SQLite 库读目录和 pragma，保留主键、唯一键、外键、NOT NULL、默认值、CHECK、索引和视图。INTEGER 对应 bigint，BLOB 对应 bytea，JSON 文本列保留 text（第一轮；2026-12-11 起改 jsonb）；1 个 JSON 数值条件索引编不过，原样记入报告。
- **rowid 与默认值**：普通表补同名 identity 列；整数主键的读别名改写为主键。迁入必须保留旧 rowid，序列从当前最大值续接。随机十六进制默认值检查时用去横线的 UUID，格式相同、随机位数不同，正式结构另定。
- **JSONB 对照**：130 个有 JSON 默认值的列改成 jsonb 后，新增通过 0、减少 47；40 条类型不匹配、6 条函数类型不匹配、1 条常量转换失败。先补 JSONB 读写边界和空字符串约定，再决定改列类型（已改，见“JSON 列改 jsonb”）。
- **语义回归**：使用虚构数据，覆盖 JSON 数字/字符串/布尔/NULL/嵌套对象、空字符串、布尔聚合、整数除法、拼接、冲突和 rowid 游标。比较结果值、类型、排序和写后状态，最后再接驱动。


### 测试用 SQL 录制（2026-12-06）

启动测试进程前设置 `OMEM_SQL_RECORD=<文件>`，数据库入口会追加不同 SQL 文本及其入口、仓库内调用位置；不含绑定值。语句文本按 SHA-256 去重，调用位置单独追加。多个测试 worker 的重复记录由检查器合并。开关在模块加载时读取；关闭时只多一个布尔判断；iterate 经 stmt 记录，不再额外判断。

```sh
OMEM_SQL_RECORD=<临时文件> npx vitest run <相关模块测试> --maxWorkers=2
node scripts/sql-pg-check.ts --record <临时文件> --json <逐条输出>
```

只给测试和检查使用，不要在常驻服务打开。SQL 文本本身可能含字面量，文件用 0600 创建，检查完清理。录制在入口编译/执行前发生，覆盖表示看到了完整语句，不表示所有参数分支或语义已验证。

检查按调用位置确认，再按同文件骨架估计；不同 worker 的调用位置都保留。完全未知模板只按直接 SQL 调用位置确认，骨架估计可能把同文件相同生成器的多个调用位置合并，报告单列两种数量。转发或任务对象的定义位置若只出现在祖先调用栈里，按骨架核对；未知骨架计为未覆盖。静态清单已包含的语句不重复计新增 SQL。静态片段也在完整语句里对照，未录到的动态点与片段输出到 `sql-pg-uncovered.md`。SQLite 专用、历史初始化、FTS 和运行脚本继续单列。

录制与静态清单共用 `kindOf`，识别 WITH 的外层 DML 和 pragma。同一份录制文件中，18 条 WITH 从 other 修正为 select；JSON 结果的录制候选数由 317 增至 335，排除范围外/SQLite 专用后的候选分母由 304 增至 322。静态候选分母仍为 3,385，录制完整 SQL 检查分母仍为 322；输出 SQL、检查类别和通过数均相同。

### 第 2 步第二轮：类型边界与静态语句（2026-12-06）

正式基线现在用于检查。清单中的历史迁移和 `openDb` / 提供者旧结构转换单列为历史迁移，PostgreSQL 新库只装基线。运行时 DDL/事务脚本在独立 schema 真正执行，执行后删除该 schema；普通 DML 仍只 PREPARE。26 个静态片段进入动态录制检查，不修改片段。

| 边界 | 统一约定 |
| --- | --- |
| JSON 写入/构造的参数 | `Translation.parameters` 对这些绑定标 `encoding: json`；外部执行通道须对原值 JSON.stringify，再绑定到显式 jsonb 参数。已有 `json(?)` 的参数本来就是 JSON 文本，不再编码。一个 SQLite 槽位同时作普通文本和 JSON 值时生成两个 PG 槽位，各自按编码取值 |
| 路径参数 | 保持 text；兼容写函数处理静态/动态路径、`$[#]` 追加、`$[#-1]` 倒数路径与缺失中间对象。当前覆盖未加引号的对象键、普通数组下标及尾部路径；未支持的路径执行时报错，后续差分补齐 |
| JSON 常量与子类型 | 字符串常量显式转 text；SQL NULL 写成 JSON null；直接嵌套 JSON 构造/写入保留 jsonb，JSON 提取的对象/数组保留形状，提取的布尔按 SQLite 的整数 0/1 编码 |
| 数值上下文 | JSON 标量的数字/布尔经 json_numeric 返回 numeric；数值 COALESCE、算术和比较在此边界转换。这里要求存的是数字/布尔；数字字符串、跨类型排序与非数值算术仍要差分回归 |
| JSON 展开的整数标识 | 与 bigint 主键比较或 IN 时，在展开的 value 上显式转 bigint；输入数组须只含整数标识 |
| 布尔与 NULL | 布尔 SUM/MIN/MAX 和布尔加法先转 integer；标量 min/max 用同类型数组检查 NULL，保留任一 NULL 即 NULL。裸参数 IS NULL 显式转 text；不向 PostgreSQL 添加全局隐式类型转换 |
| 元数据 | 普通业务目录查询经当前 schema 的 catalogue/table_info 兼容函数。文件管理仍只用于 SQLite；FTS 影子表和 SQLite 内部目录不进入 PG 结果 |

源 SQL 的 14 处调整都有 `test/kernel/db/dialect/sql-source-equivalence.test.ts` 的改前/改后同数据对照，实际读取交付后的源字面量。delivery 另有超过 8 个运行的边界用例，锁定下表说明的确定语义：

| 文件 | 调整 |
| --- | --- |
| agents/code-check-state.ts | WHERE 重复 JSON 提取表达式，避免引用 SELECT 别名 evidence |
| agents/drift.ts | WHERE 重复耗时表达式，避免引用别名 ms |
| agents/ui-pages.ts | 按版本倒序取一行，代替聚合时同时取非分组列 |
| channels/lark-knowledge.ts | HAVING 使用 sum(read)，代替别名 n |
| loops/flows/signals.ts | WHERE 使用 JSON 提取表达式，代替别名 signal |
| insights/learning-digest.ts | GROUP BY 加 p.title；每个页面 id 对应一个标题 |
| agents/front-desk.ts | 两条递归 UNION 合成一个递归项的 OR 连接，保留 UNION 去重和 SQLite 的去亲和性 +；两个分支都有索引 |
| plugins/notifier.ts | grant 别名用双引号 |
| wiki/corrections.ts | SELECT 与 INSERT 两处将 right 列写为带引号的标识符 |
| sources/duplicates.ts | item_materials 的 UPDATE OR IGNORE 改成按现有唯一键排除冲突；保留冲突行和其他材料类型 |
| agents/credential-confirm.ts | REPLACE 加与原表顺序一致的显式列清单 |
| loops/flows/delivery.ts | 窗口内每个运行按 at/id 取首次推送代表，再按代表 id 倒序取 8 个；重复运行和空运行 id 有回归，超过 8 个运行时按首次代表截断 |
| channels/lark-messages.ts | 排序明确用 m.line；原 SQLite 对重复输出列名 line 采用原表列排序，输出仍为合并行号 |

窗口内超过 8 个推送运行时，旧 DISTINCT 查询选择的代表行依赖 SQLite 执行计划。新查询固定为每个运行的首次推送代表，截断成员可能与旧实现不同，这是把未定义行为改为确定行为。边界用例使用 10 个运行、每个运行两条事件，首次与末次事件 id 顺序相反，固定列出 r10 至 r3；影响仅限对账报告列出的 8 个运行。

第二轮留下的静态应用函数是 `wiki/miss-leads.ts` 注册的 `miss_knowledge_query`。第三轮已实现真实 SQL 兼容函数，并回归 CTE 聚合和查询形状；函数清单及 URL 能力边界见下一节。

上一轮延后的标量 min/max NULL 传播已在这一轮补上。编译通过的语义提醒仍交差分回归，当前服务继续执行原 SQLite SQL。

### 第三轮：编译收尾（2026-12-06）

条件边界的裸数值常量改译为非零比较，不推断动态参数或 JSON 标量。`typeof` 兼容函数按 PG 列类型返回 SQLite 类型名；JSON 标量经过 text 视图后原类型已丢失，这个边界留给差分和附件一致性迁移。

| JavaScript 注册函数 | PostgreSQL 对应办法 | 本轮结果 |
| --- | --- | --- |
| `miss_knowledge_query` | SQL 实现查询形状正则，Unicode 汉字、标点、空白类展开为固定字符范围；ASCII 单词边界与应用保持一致 | 已实现并与应用函数逐项实执行比较 |
| `browser_host` | WHATWG URL 解析含 IDNA、IPv6、大小写、非法 URL；应用先规范化并传参，或驱动提供应用函数 | 需要应用/驱动能力，未用简化正则替代 |
| `browser_match` | WHATWG URL + 查询参数排序、追踪字段移除、敏感字段清理 | 需要应用/驱动能力，保留原 SQLite 注册 |

源 SQL 两处小改：`wiki/miss-leads.ts` 在 run 分组加空间与用户列（每个 run 唯一决定）；`items/places.ts` 用 min 聚合 scope 的 via，每运行仍一行、item 优先。后者原先重复 scope 时取任意代表，现明确优先级。`test/kernel/db/dialect/sql-source-equivalence.test.ts` 比较 SQLite 改前/改后；多个 scope 的旧任意选择单列为行为收敛。清单 typeof 增加 1 个来自翻译规则的说明字面量，更新基线不增加业务 SQLite 特有写法。

### 第四轮：列形状与 JSON 边界（2026-12-06）

翻译层在改写函数和参数之前解析输出列。`schema/postgres/columns.json` 从最终 SQLite 元数据生成，和 SQL 基线一起核对；包含普通表和视图的原列清单。翻译时读取这份静态清单，测试结构可以覆盖同名关系。

| 原写法 | PostgreSQL 输出 | 边界 |
| --- | --- | --- |
| `*`、`t.*` | 按原列顺序展开；排除为 PG 补的隐含行号 | 连接、USING/NATURAL 的合并列、子查询、CTE、视图和 RETURNING 使用各自作用域。未知列清单返回 output-shape |
| 无别名表达式 | 用原表达式文本补带双引号的别名 | 普通列沿用元数据短列名；INTEGER PRIMARY KEY 的 rowid 默认名称是主键名。子查询重复列按 SQLite 的 `:1` 后缀重命名 |
| `runId` 等输出别名 | 双引号保留大小写，派生列及排序引用同步改写 | CTE 的显式列清单、子查询和 RETURNING 都覆盖；表别名仍按原语法处理 |
| JSON 标量与数字比较 | 兼容函数比较值与存储类型 | 数字/布尔按数值；字符串、数组及对象文本排在数字之后，NULL 保留。算术和 IS 继续使用各自原规则 |
| JSON 聚合 | 标量保留类型；空数组/对象补 `[]`/`{}` | DISTINCT 按首次出现顺序去重；有聚合 ORDER BY 时保留它，无排序仍由输入顺序决定 |

日期文本在 `time_input` 边界固定零时区，无偏移输入与 SQLite 一样按 UTC 解释，显式偏移仍生效；非法日期返回 NULL。固定日期、unixepoch、strftime 与 +09:00 会话有双库回归。SQLite 的 Julian 数字输入、宽松日期正规化、相对词参数和未覆盖修饰词仍需专项回归。解析器标为 STABLE，固定时区没有冻结事务时钟，不把它当作不可变的索引表达式。

默认列名规则依据 [SQLite PRAGMA 文档](https://sqlite.org/pragma.html#pragma_full_column_names)，按默认 short_column_names=ON、full_column_names=OFF。SQLite 的 [column_name 接口文档](https://sqlite.org/c3ref/column_name.html) 明确说无 AS 的名称可随版本改变。测试用当前 Node SQLite 的真实列元数据核对表达式、括号、注释和参数拼写；修改这两个已弃用的 PRAGMA 不在该规则范围。

应用的 COUNT 取值使用显式 `n`/`count` 别名；`select 1` 主要判断是否有行。权限读取的 `active` 和 `mirror` 声明为 number，在业务边界转成真值。翻译规则仍统一保留 SQLite 默认名称，不按这些调用者特判。

五批共 17 个文件、216 个段，录制回放 523.1 秒。读回放 19,519 次：18,895 一致、597 仅类型不同、3 次目录范围不同、24 次已有动态递归/类型错误。三类列形状及原 JSON 三处差异为 0；所有第三轮零回放的语义规则都有至少三条 SQL，应用与边界夹具分别计数。

写候选 4,957 次，实际比较 3,955 次：3,771 一致、177 不同、7 次失败事务连带错误，另外 1,002 次范围外。不同中 175 次影响行一致、INSERT 返回 rowid 不同，2 次影响行不同；段后普通表不同 22 次，下一自增值不同 77 次。具体范围和剩余规则见 [差分报告](sql-pg-diff-report.md)。

写回放按深度 0 的 INSERT/UPDATE/DELETE 识别操作类型。run INSERT 的 rowid 比较同样覆盖 WITH、递归 CTE 和前置注释；PG 单独消耗序列后，影响行相同而 rowid 不同的调用归为 different。五批数字保留原实测口径，修复后的定点复验另列在差分报告中。

### 值的返回约定（驱动实现的边界）

第三轮的 28 次类型表示差异来自 5 条 SQL：JSON 数字/布尔提取与布尔投影。下面规定的是应用入口最终拿到的值；当前 psql 差分继续保留 PG 原始表示，类型差异单列。

| SQL 值 | 驱动返回 | 处理约定 |
| --- | --- | --- |
| INTEGER、COUNT、整数序列及影响行数 | 安全整数范围内的 number | PG int8 的数字文本先检查精度。超出安全范围按当前 SQLite 默认读取行为报范围错误；将来显式 bigint 模式另立接口，不静默舍入 |
| REAL / double precision | number | 保留浮点与 NULL；NaN、正负无穷另行约定存储边界，不能编码成 JSON null 后当作一致 |
| 布尔表达式 | number：0/1，NULL 仍为 null | `active`/`mirror` 与现有 numeric 字段契约一致，避免驱动有时返回 boolean |
| NUMERIC | 契约明确为数值且可无损表示时为 number | 超精度不得自动截断或逐列猜测；需要精确十进制的字段使用显式文本契约 |
| TEXT、时间文本、数据库中存的 JSON 文本 | string | 不凭字符串看起来像数字就转型；时间不转 Date、不改时区或精度，JSON 不自动变对象。jsonb 列读回紧凑的 JSON 文本（驱动去掉 jsonb 文本形式里 `,` `:` 后的空格），对象键是 jsonb 的顺序 |
| JSON 提取的数字/布尔 | number；JSON 字符串为 string，数组/对象为 JSON 文本，JSON null 为 null | 当前 json_extract 的 PG text 返回会丢失数字/字符串区别。驱动实现前需提供保留标量类型的结果通道或表达式类型描述，仅凭 text OID 无法恢复 |
| JSON_each 的 key、value、atom、type、id、parent | 数组 key 为 number，对象 key 为 string；value/atom 沿用 JSON 标量约定；type 为 string，id/parent 为安全整数或 null | key 的类型需要容器信息；value/atom 需要每个 JSON 值的原类型，不能把对象键名“1”误转成数组下标。嵌套输出和 UNION 也要保留这些描述 |
| JSON 箭头返回与 JSON 聚合 | `->` 返回 JSON 文本；`->>` 按标量类型；聚合数组/对象返回 JSON 文本 | 聚合中的布尔沿用 SQLite 0/1，JSON null 保留；数组成员次序只在已有消费证据明确为集合时单独判定，不全局排序 |
| BLOB / bytea | Uint8Array，按字节等价 | Buffer 可作为 Uint8Array 的实现；参数不能先转字符串 |
| SQL NULL | null | 与空字符串、JSON 文本 `null` 区分 |

### 写契约一：插入返回的行号

`SqlChanges` 沿用 `changes` 和 `lastInsertRowid`。保留连接历史：普通插入、显式整数主键插入和 REPLACE 的实际插入更新历史；忽略冲突、UPSERT 的更新分支、UPDATE/DELETE、失败语句保持旧值。连接新开且还没有插入时返回 0。事务回滚不倒退历史值，SQLite 的连接状态也是如此。

| 情况 | RETURNING 与返回值 |
| --- | --- |
| 有 rowid/整数主键的 INSERT | 适配层按表元数据补内部 RETURNING；应用原 RETURNING 列保留，内部行号和插入分支标识隐藏 |
| 多行 INSERT、INSERT…SELECT | 历史取最后实际插入的行号（按 RETURNING 的执行顺序）；SELECT 一行都没出时历史不变 |
| 冲突忽略或更新，无实际插入 | 返回连接历史；没有返回行也要返回历史，不是 undefined/NULL |
| UPSERT 的两个分支 | `xmax = 0` 判插入分支；多行 UPSERT 里插入和更新混着时，取最后一个插入的行 |
| REPLACE | 两个分支都算插入：DO UPDATE 的写法把 rowid 换成 EXCLUDED 里新抽的值，删冲突行再插入的写法本来就是新行；内部标识用 `true`，不用 `xmax = 0` |
| exec 脚本 | 每条顶层 INSERT 改写成只回一行“最后插入的行号”的查询，按脚本顺序更新历史（见下） |
| changes | 从驱动 command/rowCount 获取；参考回放的普通 DML RETURNING 计数只用于本轮实验，不替代正式驱动的命令信息 |

**驱动的实现（2026-12-09）**：`src/kernel/db/sql-driver/metadata.ts` 的 `defaultMetadata` 给写语句补两列隐藏的 RETURNING，翻译层在 REPLACE 的 INSERT 后面留注释标记 `/* omem:replace */`，元数据看到它就把插入标识定成 `true`。`exec` 用 `scriptWithHistory` 改写脚本：每条往有 rowid 的表插入的顶层语句变成 `with "__omem_script_insert" as (原 INSERT … returning 行号, 插入标识) select 最后一行`；语句自己带 WITH 时把 INSERT 接在它的 WITH 列表末尾（改动数据的 CTE 只能在顶层）。传输层的 `script` 只把这种两列结果的行带回主线程，其他结果照旧丢掉。缺口：脚本里有触发器正文或 `$` 引号时不改写，历史不跟着变；脚本中途失败时，PG 的多语句简单查询是一个隐式事务，整段回滚、历史不变，而 SQLite 的 exec 每条语句各自提交，失败之前的插入和历史都留下，这是脚本原子性本来的差别。

**并发 UPSERT 的 `xmax = 0`**：PG 16.16 实测两条连接抢同一个键。前一条连接插入还没提交时，这边的 UPSERT 等它；前一条提交后，这边走更新分支，返回的新版本行 `xmax` 是本事务的锁，不等于 0，历史不变；前一条回滚后，这边走插入分支，历史是新行号。用例在 `test/kernel/db/postgres/sql-pg-write-contracts.test.ts`。

`scripts/sql-write-contracts.ts` 从属性消费回追到 `run` 或句柄 `.run`。共 13 处代码读取属性，12 处用于应用结果，分布在 11 个文件；剩 1 处 helper 返回值的全部应用调用方均忽略。应用真正消费的 12 处全部在普通 INSERT 后，没有冲突分支读行号。

| 文件与执行位置 | 怎么使用 |
| --- | --- |
| `src/loops/coding/review/review-fix.ts:53` | 新事项事件的引用锚点 |
| `src/loops/coding/review/review.ts:476` | 新评审问题的引用锚点 |
| `src/agents/tools.ts:4171`、`:4252` | 新事项事件的引用锚点 |
| `src/context/items/work/requirements.ts:154` | 需求 FTS 映射 |
| `src/context/items/store.ts:140` | 新事项事件的引用锚点 |
| `src/context/items/changes/update-proposals.ts:37` | 新事项事件的引用锚点 |
| `src/context/memory/store.ts:97` | 记忆 FTS 映射 |
| `src/kernel/modules/plugins/hooks/event-store.ts:30` | 事件序号传给交付记录 |
| `src/context/sources/intake/attention.ts:412` | 新标注 id 返回给调用方 |
| `src/context/sources/store.ts:198`（句柄）、`:201`（执行） | 片段 id 传给 FTS |
| `src/context/wiki/store.ts:124` | 页面 FTS 映射 |
| `src/loops/situations/marks.ts:12` | INSERT OR IGNORE 后返回行号；全部应用调用方只记标记，忽略返回值 |

PG 16.16 的参考通道在 `scripts/sql-pg-diff.ts` 用内部 RETURNING 与 `xmax=0` 判插入分支，逐调用维护历史。该标识只在离线回放使用，正式驱动须把分支识别连同并发冲突、批量插入一起验证。历史不依赖序列的 currval。行号不同但该调用的应用不消费时列为“已知且不影响”，实际消费点仍严格比较；不合并进“一样”。

段后隐含行号还审计了十条投影，仅允许其rowid不同：kv、item_follow_cursors、item_stages、profile_proposals、lark_sent、source_locations、source_routes、lark_message_lines、credential_holds、credential_onboarding。各SQL的消费依据保存在 `scripts/sql-pg-known.json`。后七表分别以提案id、消息id、空间/URI、来源id、来源/消息id、用户/凭据类别、用户id定位；lark_messages自身rowid用于文档链接游标和情况水位，继续严格比较。

### 写契约二：自增值的分配

外部库允许序列跳号、回滚后不回收和删除后不复用。导入保持原 rowid；下一值必须大于表中最大行号、不小于 AUTOINCREMENT 历史水位、并且每次自动分配保持单调。显式整数主键写入后，适配层也须推进相应序列水位。不能只信任 identity 默认值，因为显式 INSERT 不自动更新 PG 序列。

差分仍实际调用两边的下一值探针。PG 同时检查表中最大值和连续两次实际分配。相等列“一样”；不低于两库下界且连续递增的跳号单列“已知且不影响”；低于下界或不单调继续失败。每次写后推进显式主键对应的水位，不回退原序列。这里只放宽允许跳号这一项，不关闭探针。

**显式行号推进序列（2026-12-09）**：INSERT、UPSERT、REPLACE（含 INSERT…SELECT 和 exec 脚本里的 INSERT）的列清单里写了表的 rowid 列（整数主键别名或隐藏的 `rowid`），或者没写列清单而 rowid 是表的真实列时，元数据把隐藏 RETURNING 的行号换成 `omem_compat.advance_identity('<表>','<列>',行号)`。函数在每行插入之后、语句结束之前执行，不多一次往返：

| 情况 | 做法 | 并发下为什么不会分出重复值 |
| --- | --- | --- |
| 行号不大于序列当前值 | 只读 `pg_sequence_last_value`，什么都不改 | 不动序列 |
| 行号比当前值大，差距不超过 1024 | 循环 `nextval` 直到拿到不小于它的值 | `nextval` 只会往前走，别的连接同时分配拿到的值各不相同，也都不会被收回 |
| 差距超过 1024（导入、跳号） | 按序列取事务级咨询锁后再读一次当前值，仍然小就 `setval` | 所有大跳在同一把锁上排队，不会互相把序列拨回去；要拨回别人的分配，得在读和 `setval` 之间有超过差距的 1024 个以上的值被抽走。即使发生，行号列有唯一索引，重复的插入报 23505，不会存成两行 |

代价：单行写入多一次函数调用。本机 PG 16.16 一条语句插 20,000 行显式行号：不推进 60–120 ms，每行推进 160–195 ms，约每行 5 微秒；一次大跳 1–2 ms。显式写入后回滚，序列不退（跳号，契约允许）。没走驱动的批量导入（`psql \copy` 一类）仍须导入后按表最大值校准序列，差分脚本就是这样做的。

**REPLACE 改成和 SQLite 同一种结果**：SQLite 的 REPLACE 删掉在任何唯一键上冲突的行再插入：省略列取默认值，行号重新分配（取删除前的最大值加一），changes 只记插入的行，外键的 ON DELETE 动作照常执行，删除触发器不触发（`recursive_triggers` 默认关，omem 没打开），插入触发器触发。翻译层按基线元数据选两种写法之一，不按表名特判；生成器给 `columns.json` 加了 `triggers`（SQLite 触发器的事件）和 `referencedBy`（指向这张表的外键及其 ON DELETE）：

| 条件 | 译成 | 说明 |
| --- | --- | --- |
| 列清单覆盖到的唯一键只有一个，表上没有插入或更新触发器，没有外键指向它 | `on conflict (键) do update set 每个非键列 = excluded.列, "rowid" = excluded."rowid"` | EXCLUDED 里已经是给的值、省略列的默认值和新抽的行号；所有列都在键里时写一个“键 = excluded.键”，这一行照样算改写，changes 记 1。PG 的 ON CONFLICT 在并发下是原子的 |
| 其余情况（多个唯一键、有插入/更新触发器、被外键引用） | 单条语句：`with 新行 as (values 或 select，按列类型 cast), 删冲突行 as (delete … where 任一键相等 returning 1) insert … select * from 新行 where (select count(*) from 删冲突行) >= 0` | 标量子查询让删除先跑完再插第一行；删除触发外键动作，和 SQLite 一样。表上有删除触发器时拒绝翻译（PG 会触发、SQLite 不会） |
| 拒绝 | 条件或表达式唯一索引、唯一键有省略的非 rowid 列、VALUES 里写 DEFAULT、带 WITH 前缀又要自己删冲突行 | 翻译报 `replace-key` / `replace-shape` / `replace-delete-trigger`，驱动不执行 |

`REPLACE INTO` 和 `INSERT OR REPLACE INTO` 一样处理；没写列清单时按表的列。

代码里用到 REPLACE 的八张表逐项判定（“原来”指改之前的 DO UPDATE 译法）：

| 表 | 省略列默认值 | 行号与连接历史 | 触发器 | 外键级联 | 多个唯一键 | 结论 |
| --- | --- | --- | --- | --- | --- | --- |
| `kv` | 调用都写全两列 | 原来留旧行号、历史不变；SQLite 换新行号并记入历史 | 无 | 没有外键指向 | 只有主键 key | 保留 DO UPDATE，补新行号和历史 |
| `credential_run_grants` | 五列都写 | 同上 | 无（`runs` 上的触发器删它，与 REPLACE 无关） | 它引用 `runs`，插入时两边都查父行；没有外键指向它 | 五列主键 | 保留 DO UPDATE。原来所有列都在键里译成 DO NOTHING，已存在时 changes 为 0，而 `credential-confirm.ts` 用 changes 判断授权是否写入，会误判没写进去；已修 |
| `agent_hosts` | 调用写全 19 列，`ai`、`relay_hash` 两边都回默认 NULL | 同 kv | 无 | 无 | 只有主键 id | 保留 DO UPDATE，补新行号和历史 |
| `stored_file_backfill` | 不写列清单，按表的三列 | 同 kv | 无 | 无 | 只有主键 origin | 保留 DO UPDATE；原来没有列清单时拒绝翻译，现在按表的列（只在迁移里用） |
| `file_variants` | 调用写 10 列，没有省略列 | 同 kv | 无 | 无 | 只有主键 original | 保留 DO UPDATE，补新行号和历史 |
| `peer_grants` | 五列都写 | 同 kv | 无 | 无 | 三列主键 | 保留 DO UPDATE，补新行号和历史 |
| `source_aliases` | 五列都写 | 同 kv | 无 | 无 | 只有主键 alias_id | 保留 DO UPDATE，补新行号和历史 |
| `page_aliases` | 三列都写 | 同 kv | 无 | 无 | 两列主键 | 保留 DO UPDATE，补新行号和历史 |

八张表都没有读自身 rowid 的地方（`deferred.json` 的 rowid 引用清单为 0，按表名再查也没有自身排序或分页），所以原来的行号差异没有影响到应用；改了之后驱动给出的行号和历史也和 SQLite 一致。差分脚本 `scripts/sql-pg-diff.ts` 仍用自己的 `xmax=0` 判分支，那里 REPLACE 的冲突分支还会记成行号不同，没有改。`test/kernel/db/postgres/sql-pg-write-contracts.test.ts` 用每张表在代码里的原句，在 SQLite 和临时 PG 上各跑插入、冲突、换键几次，比较行、行号、changes 和连接历史，全部相同。

**还不一样的地方（缺口）**：
- SQLite 的 REPLACE 把 NULL 写进有默认值的 NOT NULL 列时改用默认值，PG 报非空约束。八张表的调用都不传这种 NULL。
- 同一条 REPLACE 里几行互相冲突时，SQLite 留最后一行；PG 的 DO UPDATE 报 21000，自己删冲突行的写法报 23505。
- 自己删冲突行的写法在两条连接同时替换同一个键时，后一条看不到前一条没提交的新行，提交后报 23505。现在代码里的 REPLACE 都走 DO UPDATE，不受影响。
- UPDATE 改 rowid 列、显式插入 NULL 到 rowid 列（SQLite 会自动分配，PG 报非空）都没有处理。

### 写契约三：失败后的事务

一个事务固定一条连接。语句失败的 SQLSTATE 和事务状态一起返回；COMMIT 实际返回 ROLLBACK 时向宿主报告事务失败。捕获错误后还要继续写的路径必须显式选择冲突语句、保存点或整体回滚重做，不为所有语句自动加保存点。

| 捕获路径 | 查实行为 | 处理 |
| --- | --- | --- |
| `src/loops/supervise/auto-follow.ts:25` / `:32` | withinTx 回调捕获 startLongTask 的 HttpError；设置/业务校验失败时保留原工作方式。SQL 约束错误会重新抛出 | 当前契约保留，SQL 异常整体回滚；以后新增可继续的 SQL 错误必须放到保存点内 |
| `src/loops/mocks/proposals.ts:148` / `:162` | tx 中捕获纯内存 applyChanges 的 HttpError，转换成 MockConflict 后抛出 | 整体回滚，当前不需要保存点 |
| `src/loops/supervise/supervisor-report.ts:416` | 回放中 PG 递归错误后继续执行的段；SQLite 原调用没有失败。继续执行来自离线差分通道，不是应用吞掉 SQL 错误 | 翻译递归收敛后复验；正式驱动错误要抛出，让 tx 回滚，不能重演回放通道的继续策略 |
| `test/fixtures/sql-pg-diff.fixture.ts` 的故障夹具 | 唯一约束失败被测试捕获，同一事务最后提交 | 显式保存点可恢复语句；不把该测试行为当作应用约定 |

动态录制按“同一事务里 SQLite 调用有 error，之后还有调用，最后 COMMIT”查找，范围内模块没有应用实例。原先 25P02 是 PG 单边失败，差分继续后 COMMIT 回滚导致后续 asks 更新少行；已增加真实命令标签回归。两个静态try用于业务校验错误；SQL异常继续抛出并整体回滚。可用冲突写法消除的SQL捕获路径为0条。源SQL另做两条等价小改：进度候选分层投影、引用合并数字标记显式非零。

### 差分回归：接入执行路径之前（读写分段版，2026-12-06）

`node scripts/sql-pg-diff.ts` 同时生成同快照读差分与按序写差分。`node scripts/sql-pg-diff-batches.ts --check-json <静态检查结果> --json <临时结果>` 分六批扩大模块覆盖，每批最多两个 worker、批间暂停 3 秒，总预算一小时；每批完成即保存统计，失败时仍能核对之前完成的批次。实测数字和逐类例子见 [差分报告](sql-pg-diff-report.md)。服务执行入口继续使用 SQLite。

录制支路在 AST 清单中增加 4 个入口位置，业务查询没有新增；SQL 基线同步更新。关闭录制时保留原驱动操作，只做一次布尔判断，预编译句柄在创建时选好录制方法。

新开关 `OMEM_SQL_RECORD_RESULTS=<临时文件>` 默认关闭，记录位置/命名参数、读行数与规范化摘要、前三行、写影响行数。它可与 `OMEM_SQL_RECORD=<另一个临时文件>` 同时用，后者仍只存去重 SQL/位置。文件含测试绑定值与结果，只放系统临时目录；不要在常驻服务上打开，不提交、不导出真实运行内容。`exec` 脚本没有总影响行数，记未知；迭代器摘要只含实际消费的行。

测试 setup 在每例开始调用前和结束时复制可见状态，保留 rowid、AUTOINCREMENT 水位、事务状态与连接历史 rowid。复制不使用 VACUUM，避免改变连接的 last_insert_rowid，也支持事务内的可见快照。读差分在段后同一快照重新执行；写差分在段前快照副本按录制顺序执行，包括事务边界和失败调用。

普通表按 CSV 导入，严格区分 NULL/空串、保留二进制、引号和换行，保留 rowid 并对齐序列。

导入临时实例时关闭 FK 触发检查；外键审计留给正式迁入，写重放恢复原 SQLite 外键开关，PG 按基线约束执行；唯一、非空、检查、外键错误比较类别。测试数据的导入成功不代替正式迁入的外键审计。触发器维护的派生表全部导入，导入时关闭触发器，写重放恢复；FTS 四表及其依赖仍列范围外。

测试自建的非基线表不导入。回放收到 `missing-table`（42P01）时归为范围外，原因保留 PostgreSQL 给出的表名和错误文本；其他执行错误仍计为 PG 报错。快照缺基线表等导入失败使该快照的读调用列范围外，原因保留完整错误内容，例如 `no such table: fixture_required`。报告的原因表和例子统一把换行转为 `<br>`，绝对路径替换为测试路径占位符，并转义表格分隔符。

数值文本及 JSON 数字通过十进制系数/指数精确比较，保留超过 JS 安全范围的差异。已知 JSON 函数的独立投影按 JSON 值比较，区分 JSON null 与 SQL NULL；联合与重复列保守处理。时间文本原样比，NULL 和空串严格区分。无外层排序、排序键并列或无法从投影确认时按保留重复次数的集合比较。只有类型表示不同单列；列名严格比较。三类列形状规则已经修复，扩测不通过删列或统一小写掩盖差异。

写回放第一版已经实现；以下区分当前比较规则与正式执行接口的边界：

| 所需部分 | 做法 |
| --- | --- |
| 带参数执行通道 | 临时 PG 连接接受 SQL、位置/命名参数和动作 all/one/run；按 Translation.parameters 重排槽位，JSON 标记槽位单独编码。一个原槽位可绑定到多个 PG 槽位。返回列信息、行、变化数与错误；后续同步驱动也复用这个边界 |
| 种子来源 | 从现有模块测试的 testApp、固定夹具和故障注入用例提取小数据集；用同一份显式表/列/值清单按外键顺序装入两库，包含原 rowid。不用常驻服务的数据，不从仅有 SQL 文本的录制文件猜绑定值 |
| 时间和随机值 | 应用生成的时间/id 按原参数重放。触发器或默认值产生的易变同步列不再排除，按列检查格式、时间窗、唯一性及跨调用对应；显式值仍严格比较。段后派生 identity 按自然键/事件次序对应，调用返回行号和序列下界继续验证；逐列规则见 sql-triggers-fts-plan.md |
| 输出列名 | 先比原始列名与重复列处理，保持大小写及现有接口字段，不能通过全转小写掩盖变化。隐式 camelCase 别名和重复 line 输出都要覆盖 |
| 结果值与类型 | 按已声明的列/参数契约规范数值表示；bigint 只在安全整数范围转换成 JS number，超范围单列验证。BLOB 比字节。JSON 字段比较解析后的类型/值，并另查依赖原始文本格式的调用者；普通 text 仍逐字节比较 |
| 行顺序 | 有 ORDER BY 时逐行比较，包括并列键与 NULL；无排序时比较保留重复次数的多重集合。调用者若靠第一行做决定，补明确排序和对应回归 |
| 浮点与时间 | 整数精确比较；浮点误差按具体指标预先定绝对/相对阈值，不能在失败后放宽。时间文本与 UTC 精度逐字节比较 |
| 写入与错误 | 每例从同一段前快照恢复，SQLite 在副本执行；PG 一条长驻 psql 会话保留事务和错误状态。比较修改行数、RETURNING、INSERT 返回 rowid、受影响普通表及 FK 级联闭包、下一自增值。派生表进入比较；FTS/未实现能力的范围外写只污染其表、触发器目标及外键级联闭包；无关表继续比较，下一段恢复 |

先覆盖 JSON 数字/字符串/布尔/null、嵌套与尾部路径、空聚合、NOCASE/GLOB、时间修饰、整数除法、COALESCE、冲突、rowid 游标和无序选择。数值上下文的 JSON 数字字符串和裸整数条件是首批重点。1,036 个语义提醒是去重后的执行点数，同一条 SQL 可能同时命中几条规则，规则行数不能相加。

`miss_knowledge_query` 的应用函数仍作 SQLite 比较基准，PostgreSQL 使用本轮 SQL 兼容实现。查询形状、分组与布尔聚合有回归。两个 URL 函数继续保留应用实现，接驱动前要决定在候选处理层规范化还是提供用户函数能力。

**接入门槛**：动态38条缺口已复验；还须给生成id依赖提供验证结果（REPLACE 的删除、默认值和行号已在写契约二验证）；差分回归覆盖上述类型/语义；80个触发器已实现并纳入派生表比较，NULL引用主键与导入数据审计仍须收敛；FTS按TextIndex方案完成；版本核对、初始化种子、升级脚本和旧 rowid 导入完成。正式基线只含结构，不包含历史迁移写入的初始业务行；外部库启动需另外复现应用初始化。满足这些条件后再接 stmt/exec 和驱动。

### 同步驱动怎么选（2026-12-06 实测）

已选定 `pg + synckit`，分批读用 `pg-cursor`。三个包只在选择 PostgreSQL 后安装，根应用及 pnpm workspace 不依赖它们。服务仍只使用 SQLite，PostgreSQL 还在开发。

驱动清单和公开源锁在 `drivers/postgres/`，固定 `pg@8.23.1`、`synckit@0.12.3`、`pg-cursor@2.22.1`。2026-12-06 核对 npm 元数据，这些仍为最新版；该锁的公开源 `npm audit` 返回 0 条公告。依赖安装到数据目录的 `drivers/postgres/`，应用包仅发布清单和锁。纯检查比较所有直接/传递包的版本及安装摘要，不联网。入口见 `src/kernel/db/sql-driver/dependencies.ts`。

数据库选择是 `config.json` 的 `database.backend`，默认 `sqlite`；`OMEM_DATABASE_BACKEND` 可覆盖为 `postgres`。连接选项在 `database.postgres`，连接串不允许带密码。密码由 `database.postgres.passwordEnv`（默认 `OMEM_POSTGRES_PASSWORD`）或权限为 `0600` 的 `secrets/postgres.json` 提供；环境变量优先。`OMEM_POSTGRES_URL` 可提供整个保密连接串，不写回配置。TLS 与连接串 TLS 参数混用会报配置错误，避免 URL 覆盖证书校验。

密钥文件读取前校验普通文件，拒绝目录和符号链接。POSIX 下若 `(mode & 0o077) !== 0`，报错并提示 `chmod 600 secrets/postgres.json`；错误不包含密码和连接串。Windows 仅跳过 mode 位判断。密码环境变量已提供时不读取文件，保存权限仍为 `0600`。

有 osdk 时，在独立安装目录运行 `osdk exec --no-deps -- npm ci --omit=dev --ignore-scripts --no-audit --no-fund`。它使用该目录适用的 osdk npm 源/镜像，不改应用的 `osdk.toml`。本轮实际运行成功；无 osdk 或这条命令失败时退回 `npm ci --omit=dev --ignore-scripts --no-audit --no-fund`。安装先写入暂存目录，核对版本和原生产物后替换旧目录；失败保留旧安装。摘要涵盖清单和锁，升级后可识别版本漂移。

同步门面与工作线程传输在 `src/core/sql-driver/`。直接 JSON 标量投影使用现有 `json_value` 通道；`json_each` 的直接输出使用 type/fullkey/path 元数据，普通 text 不猜类型。INSERT 的内部 RETURNING 列隐藏，冲突更新/忽略沿用连接的插入历史。`MetadataProvider` 留出 SQL、rowid/插入标记和输出类型的接口，等待写契约分支统一 REPLACE、identity 与事务失败恢复。细节、类型未覆盖项和插件模块位置见 [PostgreSQL 驱动第一期](postgres-driver.md)。

开发中的 `omem setup database` 提供交互配置，安装前显示版本、目录、源并确认；脚本用 `--backend postgres --install-driver --check`。`--check` 缺包时只报告；依赖齐全时读取版本并检查基线表/兼容函数。升级只对 PostgreSQL 选择检测重装；启动不安装，缺包记事故并进入服务状态提醒，SQLite 服务照常打开。

| 候选 | 小查询 p50 / p95（ms） | 安装与维护 | 取舍 |
| --- | ---: | --- | --- |
| 直接异步 pg | 0.0328 / 0.0521 | pg，MIT，无原生编译，三平台 | 长期吞吐最好；现在开始须按模块改完整调用链和事务回调 |
| pg + synckit | 0.0559 / 0.0779 | 再加 synckit，MIT，无原生编译，三平台 | 推荐；纯通信 p50 0.0204 ms，已有通知和传输协议 |
| pg + 自建 Atomics.wait 桥 | 0.0576 / 0.0814 | pg + Node 内置工作线程 | 性能相近；额外维护缓冲、退出通知和故障期限 |
| pg-native / libpq 同步 | 0.0252 / 0.0309 | npm 包 MIT，libpq 为 PostgreSQL License；需要 C++、Python、libpq 开发文件 | 本机最快；Linux 已编译，macOS/Windows 安装和 Node ABI 另验 |
| 常驻 psql 管道 | 0.1689 / 0.1727 | 零 npm 驱动依赖；PostgreSQL 客户端与许可证 | PG 16 的 bind 可传参数，需自行做无损数值、NULL、错误帧和跨平台管道 |
| Postgres.js 自动预编译 | 0.0351 / 0.0575 | postgres，Unlicense，纯 JS，三平台 | 可选异步驱动；连接代理和预编译生命周期独立核对 |
| 常驻 Node 子进程 + sync-rpc | 2.4994 / 2.7407 | sync-rpc + pg，MIT；每次另起传输进程 | 通信开销大，不推荐 |

前三条 pg 路线和原生路线各预热 100 次，再交错跑三批、共 3,000 次带变化参数的小查询。psql、Postgres.js 独立补测，sync-rpc 为 100 次。Unix socket 数据不含 TLS、连接代理和远端 RTT；方法、包版本、原始资料及结果边界见 [驱动选型与实测](sql-driver-comparison.md)。

10,000 行、约 1.33 MiB 的结果，原型直接 pg 的 p50 为 6.29 ms，synckit 为 11.04 ms。第一期门面的 all 为 11.77 ms，完整 iterate 为 16.39 ms；小查询缓存命中/未命中为 0.0678/0.2826 ms，各 3,000 次。对照方法和 p95 见 [驱动实测](sql-driver-comparison.md)。`iterate()` 每批缓冲 256 行，提前结束关闭 portal；`all()` 保留完整结果。

| 接入边界 | 推荐方案的做法 |
| --- | --- |
| 事务 | 一个工作线程持有一个连接；全部 BEGIN/查询/COMMIT/ROLLBACK 走它。保留同步回调及事务状态。PG 失败事务和 SQLite 语句级恢复不同，相关路径使用明确保存点或整体回滚；BEGIN 不等价于 SQLite 的全库写锁 |
| 参数和值 | 复用翻译参数映射；BLOB 为字节视图，整数先检查安全范围，布尔投影返回 0/1。JSON 提取仍需补保留标量类型的结果通道；返回表见上一节 |
| 错误与重连 | 保留 SQLSTATE/约束/命令标签，截止时间后退役连接，关闭游标，重建时清掉旧状态。提交期间断线记结果未知，不自动重放写或事务 |
| 主线程 | Atomics.wait 期间 HTTP、心跳和取消处理都等待。100 ms 服务端 sleep 实测异步 pg 的 5 ms 定时器触发 19 次，所有同步路线为 0；现有同步 SQLite 的阻塞会延长到网络往返 |
| 连接数 | 每应用进程一个主连接，取消可短时另开连接。更多连接不解除主线程同步阻塞；真正异步模块才使用受限连接池 |
| TLS 与代理 | pg 使用 Node TLS，保留 CA、主机校验及 channel binding。事务池模式不依赖跨事务命名计划、session SET 或 WITH HOLD 游标；必要设置在事务内 SET LOCAL |
| 私有插件 | 插件提供受信任的工作线程模块 `open(config): Promise<Transport>`，有 execute/describe/script/cursor/cancel/close；返回列元数据、行数组、影响行、命令和事务状态。宿主负责翻译、值归一和同步门面，插件只持有传输连接 |

第 6 步按一名熟悉入口的工程师估为 6–10 工程日：参数/结果与单连接门面 2–3 日，事务/游标/列信息 2–3 日，故障/TLS/代理/三平台/插件生命周期 2–4 日。正式初始化另 4–7 日。推荐预算从“几天到一周”调为合计 10–17 工程日，前置的方言、写差分、检索和触发器修复另算。

MySQL 可复用同一线程桥，驱动换成 `mysql2`（MIT、纯 JS、三平台）。BIGINT/DECIMAL、日期、affectedRows/insertId、冲突写法及缺少通用 RETURNING 都另做映射；DDL 可能隐式提交。PG 门面稳定后驱动另估 3–5 日，已有 MySQL 基线/方言/差分仍估 1–2 周；这轮没有 MySQL 实测。

本轮 `psql` 是批量检查通道；正式驱动的参数、返回类型、事务和取消接口仍需独立实现。两个 URL 应用函数要么移到有索引和限额的候选处理层，要么由驱动提供完整应用函数能力。

**MySQL 那一份**：复用 SQLite 最终元数据生成器，另出类型/约束基线和真实 MySQL 8.0 检查。先定 TEXT 主键长度及二进制排序规则、条件/表达式索引的生成列方案、JSON_TABLE、冲突、RETURNING 和自增回读。契约夹具与检索接口共用；MySQL 同表 AFTER 触发器不能 UPDATE 正在写入的表，先定 BEFORE 改写 NEW 的返回契约，再做同步模板。不能把这次 PostgreSQL 的通过率套到 MySQL。

### 附：libSQL 同步驱动的本机试验（2026-12-05，libsql 同步驱动 0.5.29，Windows，本地文件，没有连远端）

- **能跑的**：235 条迁移全部通过；FTS5 无内容表和 `bm25`、JSON 函数、`on conflict`、触发器、命名参数、`vacuum into`、`ATTACH`、`user_version`、只读打开都正常。方言这一关基本没有问题。
- **不兼容的**：
  - 绑定二进制参数时驱动直接崩溃（进程退出）。向量现在就是以二进制列存的，这一条不解决就用不了；没查是不是只有 Windows 这样。
  - 每一行结果多一个 `_metadata` 属性，会混进把整行当对象用的代码；事务状态的属性名是 `inTransaction`，`node:sqlite` 是 `isTransaction`。这两条在驱动的那一个替换点里可以抹平。
- **速度**（本地文件）：按主键读 20 万次 1.07 秒，`node:sqlite` 0.50 秒；事务内写 20 万行 0.58 秒对 0.16 秒；逐条提交的写两边一样（都卡在磁盘上）。
- **没量的**：连远端主库时每次写多出的等待。这是决定丙能不能用的那个数。

## 可以拆出去的几块（常驻服务器 2026-11 的量）

| 数据 | 现在 | 量 | 接口 | 可接什么 |
| --- | --- | --- | --- | --- |
| 材料的文件（图片、视频、附件） | 数据目录的 `files/<哈希>.<扩展名>` | 约 21 GB、8 万个 | 新的 `BlobStore`：按哈希存取、给出可读的流和临时地址。多数读写已经过 `src/kernel/db/stored-files.ts`，其余直接写目录的要收进来 | S3 兼容的对象存储、WebDAV；本机留一层缓存 |
| 向量 | 分块表里的二进制列；小空间在内存里逐条比对，一万条以上的空间走 `cache/vectors` 里的 HNSW 图索引文件（usearch，按需映射，2026-12-10） | 约 260 万条；图索引上线前常驻内存约 2.7 GB | 已有 `VectorIndex` 接口（`src/context/search/vectors/vectors.ts`） | pgvector、Qdrant 这类向量库，或插件提供 |
| 运行事件 | `run_events` 表 | 上百万行、超过 1 GB，只追加 | 新的 `EventLog`：追加、按运行读、按时间清理；库里只留最近几天的 | 对象存储上的分段文件、日志或列存服务 |
| 代码工作区和仓库 | `workspaces/`、`repos/` | 约 240 GB | 不拆。它们是本机的工作目录，该做的是清理策略 | — |
| Wiki 和技能库 | 数据目录里的 Git 库 | 约 200 MB | 已经是 Git：加“推到远端”的设置即可 | 任何 Git 托管，当作这部分的云端备份 |

## 其他固定的东西

按“换成外部的值不值”排，前面的更值。

| 块 | 现在 | 建议 |
| --- | --- | --- |
| 备份的去处 | 只能备到配对的另一台设备 | 加 S3 兼容存储作为目标（就是路线乙），可设保留份数。小改动，立刻有用 |
| 密钥 | `secrets/` 下的明文 JSON；只有 OAuth 连接是加密的，密钥文件就在旁边 | 加密钥来源：环境变量、系统钥匙串、外部的密钥服务，或插件提供。读密钥的地方约 8 处，收成一个入口 |
| 日志和监控 | pm2 的日志文件，运行事件在库里 | 走[插件上报](../plugin-telemetry.md)，不另做 |
| 沙箱 | 只有 Linux 上的 bubblewrap，别的系统没有隔离 | 加沙箱提供者：容器、远程的沙箱服务。成员多了以后这是最实际的一块 |
| 登录 | 本机令牌、OAuth 提供者（飞书内置，其余可插） | 加通用的 OIDC，企业自己的登录就能接 |
| 消息渠道 | 飞书做得最全；另有两个很薄的渠道；插件只能加发出去的出口 | 插件可以提供完整的收发渠道（收消息、回消息、卡片降级成文字） |
| 对外地址 | 只是配置里的一个字符串 | 加隧道提供者，没有公网地址的机器也能收回调。可选 |
| 定时任务和队列 | 库里的表加进程内每分钟一次的定时器 | 不换。可以加一个“外部触发”的入口，让外面的调度器来点 |
| 全文检索 | SQLite 的 FTS5 | 不换。已有检索插件位，外部搜索引擎作为多一路召回接进来 |
| 向量模型、重排、模型后端、通知出口、文档解析、事项和评审同步 | 已经可以换（配置或插件） | — |

## 先后

| 批 | 内容 | 依赖 |
| --- | --- | --- |
| 一 | 数据库第 0、1 步（清点、一个入口）；文件走 `BlobStore`（S3 兼容的对象存储加本机缓存）；密钥来源收成一个入口（环境变量、密钥服务或插件提供） | 无，互不依赖 |
| 二 | 数据库第 3 步的正式表结构取舍先做；第 2 步补类型契约及差分回归；第 4、5 步检索和触发器适配 | 第一轮 PostgreSQL 实测之后，结构与语义先核对 |
| 三 | 数据库第 6 步（PostgreSQL 驱动，然后 MySQL）；向量接外部向量库 | 第二批语义回归通过后 |
| 四 | 运行事件走 `EventLog`、沙箱提供者、通用的 OIDC 登录、数据库异步化 | 按部署时的需要 |

每一步都是“默认仍是本机，配了才用外部的”，不配就和现在一样。对象存储按 S3 兼容来做；有的服务只支持“桶名放在域名里”的地址样式和第四版签名，接入时两种样式都要支持。

## 还要本人定的

1. 第二个数据库（MySQL）要不要和 PostgreSQL 同一轮做，还是等真有部署需要再做。
2. 团队部署时沙箱怎么办：容器里多半不能用 bubblewrap，是先不隔离，还是等沙箱提供者做好再部署。
