# PostgreSQL 驱动第一期

PostgreSQL 还在开发，服务不会用它。新驱动提供独立同步门面，`src/core/db.ts` 的执行入口继续使用 SQLite。

## 安装与配置

`drivers/postgres/package.json` 和 `package-lock.json` 是驱动自己的清单及锁，不属于 pnpm workspace。根应用三类依赖及 `pnpm-lock.yaml` 都不包含 pg、synckit、pg-cursor。清单/锁随应用发布，依赖装到数据目录的 `drivers/postgres/`；升级应用不会覆盖这份安装。

| 文件/选项 | 作用 |
| --- | --- |
| `config.json` 的 `database.backend` | `sqlite`（默认）或 `postgres`，打开数据库前读取 |
| `database.postgres` | pg 连接选项：连接串或 host/port/database/user、TLS、channel binding、连接/语句/锁超时；主线程期限 `deadlineMillis` 默认 30 秒 |
| `OMEM_DATABASE_BACKEND` | 覆盖数据库选择，不触发服务后端切换 |
| `OMEM_POSTGRES_URL` | 整个保密连接串，不写回配置，不显示 |
| `database.postgres.passwordEnv` | 密码环境变量名称，默认 `OMEM_POSTGRES_PASSWORD` |
| `secrets/postgres.json` | `{ "password": "…" }`，普通文件、权限 `0600`，环境变量优先 |
| `OMEM_SQL_DRIVER_DIR` | 覆盖驱动安装目录；实验指向系统临时目录 |
| `installed.json` | 记录清单与锁的 SHA-256 摘要及实际安装器 |

配置例子不含密码：

```json
{
  "database": {
    "backend": "postgres",
    "postgres": {
      "connectionString": "postgresql://omem@localhost/omem",
      "connectionTimeoutMillis": 5000,
      "deadlineMillis": 30000,
      "textRanking": "auto"
    }
  }
}
```

持久配置的 URL 禁止密码及 `password` 查询参数。密钥文件沿用已有私有文件的保存方式，不依赖需要 App/数据库的连接令牌库。配置权限归本人；成员不能改数据库位置和凭据来源。生产连接应提供可信 CA 并校验主机，显式 TLS 配置不能与 URL 的 TLS 选项混用。

读取密钥文件前用 `lstatSync` 校验普通文件，目录和符号链接均拒绝。POSIX 下要求 `(mode & 0o077) === 0`；权限过宽时提示执行 `chmod 600 secrets/postgres.json`，错误不含密码和连接串。Windows 跳过 POSIX mode 位判断，仍校验文件类型。密码环境变量已提供时直接使用，不读取文件；保存仍设置 `0600`。

```bash
omem setup database                                  # 交互：选择、检测、确认安装、检查连接
omem setup database --backend postgres --install-driver --check
omem setup database --check                          # 只检测选定后端，缺包时报告，不安装
```

交互安装前显示三个包及版本、目标目录和 npm 源。有 osdk 时在独立安装目录执行 `osdk exec --no-deps -- npm ci --omit=dev --ignore-scripts --no-audit --no-fund`，使用该目录适用的源配置；无 osdk或失败则运行相同参数的 npm。Windows 的命令 shim 经 shell。两条都不执行包脚本，安装成功还检查原生编译产物。

安装先用同一父目录的暂存目录，验证完整版本和摘要后替换。失败保留旧安装。`checkDriver()` 是纯比较，`inspectDriver()` 只读本地文件；检查直接和传递包，不联网。`setup --check` 连接一次，读取版本，按基线清单限定查询范围并检查表及兼容函数，不创建表；缺依赖或基线不完整时退出码为 1。

升级完成后仅在选择 PostgreSQL 时检测并重装（用刚构建好的代码检测；装不上只提示，不中断更新，之后由服务状态提醒）。启动只检测，不联网安装；缺包/版本不符写 `setup-sql-driver` 事故，服务状态生成提醒，SQLite 服务照常启动。所有命令明确显示开发状态。入口见 [依赖](../../src/core/sql-driver/dependencies.ts)、[配置](../../src/core/sql-driver/config.ts)、[检测](../../src/core/sql-driver/setup.ts)。

## 全文排序与切换（2026-12-07）

PostgreSQL 一侧已提供三种全文排序和独立的启动工厂 `preparePostgresTextIndex(app, db)`。服务的数据库执行入口和 `textIndex(app)` 继续使用 SQLite；当前只有数据库检查和服务状态会只读检测 PostgreSQL 的排序条件。

`config.json` 的 `database.postgres.textRanking` 可选 `auto`（默认）、`ts_rank`、`bm25`、`pg_textsearch`。它不作为连接参数传给 PostgreSQL。

| 配置与条件 | 选中的排序 | 理由 |
| --- | --- | --- |
| `auto`，PG 17+、扩展可用、慢问题已处理 | `pg_textsearch` | 全文质量接近 SQLite，容量与写入成本低于纯 SQL BM25 |
| `auto`，扩展条件不满足，向量可用 | `ts_rank` | 沿用 `ts_rank(0)`，融合后的质量差距较小 |
| `auto`，扩展条件不满足，向量不可用 | `bm25` | 采用维护统计的纯 SQL BM25，保留全文质量 |
| 强制指定且条件满足 | 指定的排序 | 尊重配置；扩展的慢问题开关只限制 `auto` |
| 强制扩展但版本、预加载或权限不满足 | 回到 `auto` 的结果 | 记录 `postgres-text-ranking-fallback` 事故，服务继续启动 |

选择函数是 `src/search/postgres-text-ranking.ts` 的 `selectTextRanking`。应用层通过检索已有的 `getEmbedder` 探测向量提供者，不再另写一套提供者判断。当向量能力会改变选择时才调用 getEmbedder；扩展已经胜出或手动指定其他排序时不会额外加载模型。纯函数接收探测的结果、服务器版本、扩展能力、慢问题开关和配置，返回排序与理由。

### 扩展启用条件

| 条件 | 要求与实测版本 |
| --- | --- |
| PostgreSQL | 最低 17；本轮实测 17.12，纯 SQL 路线实测 16.16 |
| pg_textsearch | 本轮验证 `1.7.0-dev`，源码提交 `e3ca20b3d40ad0319f506c1998966b8dfcfcbf01`；使用 `bm25` 索引方法、`<@>` 和 `to_bm25query(text,text)` |
| 预加载 | 加入 `shared_preload_libraries`，保留已有库名，再重启 PostgreSQL；omem 不改服务器设置 |
| 安装权限 | 该版本 control 未设置 trusted/superuser 例外，`CREATE EXTENSION` 需要超级用户；扩展已安装时，应用账号只需可使用其命名空间 |
| 未安装时的自动候选 | `pg_available_extension_versions` 中有默认版本，调用者确实能安装；同时满足预加载条件 |
| 索引与重建权限 | 应用账号需能创建、写入、ANALYZE 和删除自己的全文索引表；业务表需 SELECT 与 owner/MAINTAIN（ANALYZE）权限，页面问法同步需要既有 UPDATE 权限 |
| 文本配置 | 索引使用 `simple`；后端在查询事务中 `SET LOCAL default_text_search_config='simple'`，不改服务器配置 |

只读检测从可见的扩展 GUC 判断是否预加载，避免普通读者读取受限服务器设置。安装能力同时核对扩展的 superuser/trusted 属性、数据库 CREATE 和命名空间 CREATE 权限。已安装的扩展按命名空间 USAGE 与当前 search_path 判断。

DDL 分别在 `schema/postgres/text-index.sql`、`text-index-bm25.sql`、`text-index-pg-textsearch.sql`；排序元数据单独在 `text-index-state.sql`，均不并入基线。扩展源码、运行时和安装目录只用于临时实验。

扩展采用一份标题词与一份正文词组成的单字段 BM25。显式传字段权重时，对同一语料统计下的标题分数与正文分数按归一化比例加权；它与纯 SQL BM25 的加权词频公式不同。三个后端共用候选过滤、主表投影和 owners 读路径，评分各自独立。

### 重建与恢复

库内 `text_index_state` 只保存一行：当前排序、正在构建的排序、材料类型和最后提交的业务 id 游标。这是本机派生状态，不随 pull 合并。

- **重建旁路**：选出的排序与当前记录不同时，独立工厂在后台按 `text-reindex.ts` 的准备/写入机制重建，每批默认 100、上限 500。已有的完整索引继续查询。
- **写入一致**：协调器对当前和在建索引同事务写入或删除。页面批次先锁定主表行，再锁元数据，与主表写入的锁顺序一致；其他类型在元数据锁内准备。索引写入和游标同事务提交，失败后重试同一批。
- **完成切换**：四类材料都完成后，在同一事务更新当前排序并删除旧索引表。查询和写入持有元数据共享锁，切换等它们结束，避免跨进程查询遇到已删的表。
- **统计刷新**：扩展重建完成每类索引时，刷新索引表及对应主表的统计；片段还刷新材料表统计。这解决初次装入后计划误选主键逐条打分的问题。
- **中途重启**：保留当前索引、目标表和已提交游标，下一次从游标继续。配置再次变化时，删除未完成的目标表，按新目标重新开始；改回当前排序则取消在建任务。

缺少排序记录时按首次初始化重建，四张索引表存在也不作为完成凭据。首次建立索引时，查询在四类完成前返回空集；完成状态只由协调器的最后一个批次提交。

`omem setup database --check` 打印选中的排序和理由，只读元数据，不安装扩展、不建表、不保存配置。服务状态的只读结果包含排序、理由和已有重建状态；强制回退沿用 `judgeSqlDriver` 的提醒路径。实际重建工厂仍等待下一期接入数据库门面。

评测脚本直接使用正式后端；`createMs` 记录空表和空索引的DDL，`loadMs` 包含增量索引维护，不与上一轮的独立CREATE INDEX耗时混用。

纯 SQL BM25 的 N、总长度和每个词的文档频次按业务 id 分 16 片。每次写入只锁相关片；批量写入按片编号加锁，查询汇总 16 片。分片后的公式和完整分数对照不变。实测吞吐、锁等待及慢题计划见 [全文报告](text-index-postgres-report.md#慢问题和排序选择2026-12-07)。

MySQL 以后可用相同的排序配置和状态记录思路；分片统计以固定计数行和复合主键实现。本轮没有 MySQL 后端或实测。

## 传输与同步门面

| 层 | 契约与行为 |
| --- | --- |
| `types.ts` | 异步 `execute/describe/script/cursor/cancel/close`；列、行数组、影响行数、命令标签和 `idle/active/failed` 状态 |
| `postgres.ts` | 一个传输一个 pg Client；无命名计划；监听空闲断线；TLS/超时透传；Parse+Describe+Sync 获取列而不执行 SQL |
| `worker.ts` / `bridge.ts` | synckit 常驻线程/RPC；主线程期限独立于服务端 timeout；失败/期限后退役，旧线程退出，下一次独立操作用新桥；不使用按路径缓存的旧线程 |
| `index.ts` | `stmt` 的 all/get/run/iterate/columns；all/get/run/iterate 快捷入口；exec、begin/commit/rollback、tx/withinTx、inTx |
| `metadata.ts` | 翻译后的参数槽保持不变；写入元数据和输出契约可以由下一期替换；直接 JSON 投影保留标量类型 |

同一 SQL 的翻译计划缓存在门面内，最多 1,024 条；句柄可复用自己的计划和列信息。参数按 SQLite 的槽位、命名与匿名位置重排一次。迭代器按 256 行缓冲，提前结束关闭 portal；打开游标时拒绝同一连接上的其他查询。大结果没有固定大小缓冲。

输出元数据按外层操作定位 SELECT 或 RETURNING。INSERT SELECT 的输入表达式不参与输出类型转换；直接 JSON RETURNING 与 SELECT 用相同的标量通道。

同步期限到达后通过独立共享状态退役线程，工作线程在约 10 ms 的检查周期退出并关闭连接；迟到结果不再复用。synckit 自身的失败通知和有限等待覆盖线程异常退出。服务端可能在当前查询下一次 I/O 才发现断线，退役不会重放写入。`cancel()` 的传输实现临时开第二条连接；同步等待期间主线程不能处理取消按钮。

### 值与错误

| 输出 | 处理 |
| --- | --- |
| int8/影响行数/内部 rowid | 安全范围转 number，越界报 `range` |
| boolean | 0/1，NULL 为 null |
| bytea | Uint8Array，保留视图中的字节；输入转 Buffer 时保留偏移和长度 |
| JSON、时间 OID | 原始文本解析器，不转对象或 Date，不改变文本中的时区/精度 |
| 直接 json_extract | 走已有 `json_value`，数字/布尔为 number，字符串为 string，JSON null 为 null，数组/对象为无损 JSON 文本 |
| 直接 json_each.key/value/atom | 使用函数给出的 type/fullkey/path 转换，区分数组下标与对象键、数字与数字文本 |
| numeric | 默认精确文本；显式 `decimal-number` 输出契约仅接受十进制往返一致的值 |
| float8 非有限值 | 保持 NaN/Infinity，不变成 JSON null |
| get 零行 | undefined，与一行 NULL 区分 |

`SqlDriverError` 保留 category、sqlState、constraint、table、column。错误正文仅显示类别/SQLSTATE，不带服务端 detail 或绑定值。唯一/非空/检查/外键对应 `23505/23502/23514/23503`，提供 SQLite 的 `errcode` 特征；失败事务是 `25P02`，语句/锁超时是 `57014/55P03`，会话终止及连接类别统一为断线。提交中断线或期限到达为 `unknown-result`，不自动重放。

错误后等待协议回到 ReadyForQuery；等待期间再断线也保留原异常的 SQLSTATE。真实测试在延迟提交时由另一连接终止会话，得到 `unknown-result` / `57P01`，重新查询确认没有重放写入。

Node 的 EPIPE/ETIMEDOUT 按断线/网络超时处理，不冒充 SQLSTATE。只有断线或没有服务器确认的期限错误把提交标为未知；服务器明确返回 57014 时仍是已知拒绝，保留健康连接。PG 16.16 的延迟提交触发器实验没有触发 statement_timeout，提交等待由独立同步期限限制。

当前应用的约束分类在 `src/core/sql-record.ts`，按 SQLite 数字 errcode 判定；没有按约束报错文字恢复业务的调用。`src/core/tool-bugs.ts` 的数据库异常识别已纳入 `ERR_SQL_DRIVER`，新错误仍能进服务状态。驱动不把数据库错误的 detail 和绑定值带进日志或报告。

### 事务与写入契约

BEGIN、查询、COMMIT、ROLLBACK 使用同一连接。COMMIT 如果回答 ROLLBACK 就抛失败；回滚失败退役连接，tx 保留回调或提交原异常。事务内断线后，回调继续调用也不会悄悄转到新连接。异常结束后下一次独立操作才能重新连。

`immediate` 暂对应普通 BEGIN。它与 SQLite 的全库写锁不等价：外部写者的不变量仍须原子 SQL、合适隔离级别或有针对性的行锁。事务内语句错误进入 failed 状态，宿主不自动加保存点；调用者可明确选择 SAVEPOINT、ROLLBACK TO、RELEASE，或整体回滚。

有 rowid 元数据的 INSERT 自动补 RETURNING，尾部两列用于插入行号和真正插入标记，应用结果与 columns 都隐藏它们。影响行数来自 command/rowCount。默认使用 PG 16 的 xmax 标记区分 UPSERT 插入/更新；忽略、更新、删除保留连接历史，真正插入才更新最后插入值。多行 INSERT 和 INSERT…SELECT 取返回的最后一个插入行号，SELECT 没出行时历史不变。两条连接并发 UPSERT 同一键时 xmax 判分支的结果已在真实 PG 上验过（前一条提交走更新、回滚走插入）。

| 写入 | 驱动做的事（2026-12-09） |
| --- | --- |
| 显式写了 rowid 列的 INSERT / UPSERT / REPLACE / INSERT…SELECT | 隐藏 RETURNING 的行号经 `omem_compat.advance_identity`：小差距用 `nextval` 追上，大跳在咨询锁下 `setval`，下一次默认分配一定大于已写的行号（写契约二） |
| REPLACE | 翻译层按 `columns.json` 的唯一键、`triggers`、`referencedBy` 选 DO UPDATE（换新行号）或单条“删冲突行再插入”；INSERT 后的 `/* omem:replace */` 让两个分支都算插入 |
| `exec` 脚本 | `scriptWithHistory` 把顶层 INSERT 改写成只回“最后插入行号”一行的查询；传输层 `script` 只带回这些行，`exec` 按顺序更新连接历史 |

`MetadataProvider` 返回 `StatementMetadata`：可替换 SQL（保持参数槽）、rowid 表达式、插入标记和逐列输出契约。`advance_identity` 在 `compat.sql` 里，已有的库要重装兼容函数（`checkPostgres` 会把它列为缺的函数）。逐表判定、并发说明、代价和缺口见 [外部服务](external-services.md) 的写契约一、二；用例在 `test/sql-pg-write-contracts.test.ts`，SQLite 与临时 PG 两边逐项比较。

## 插件与剩余边界

插件仅预留传输模块描述 `TransportModule { module, dialect }` 和 `TransportProvider.open(config): Promise<Transport>`。将来 module 在已信任的插件目录中解析，工作线程加载；传可克隆配置，不传 App、连接或闭包。内置传输在宿主的 `postgres.ts`，依赖从数据目录解析。MySQL 可复用安装/检查/传输类型；本期不加载插件驱动。

接入前集中处理以下边界：

- **写语义**：UPSERT/REPLACE 的行号历史、identity 与 SQLite 显式 id/回滚后的分配差异、业务捕获事务错误的恢复策略；与 `feat/sql-pg-writes` 合并对齐。
- **复杂值形状**：派生/复合 JSON 投影需要翻译层的结果类型描述；普通 text 不猜类型。无列/CAST 上下文的裸参数会被 PG 推断为 text，动态参数输出需扩展元数据。PG 数组当前报 type，域、自定义 OID、精确 numeric 字段和 `run` 非 DML 的 SQLite 历史 changes 另立契约。
- **部署验证**：macOS/Windows 真机、TLS/连接代理、远端 RTT、断线写的幂等核对；本期只做选项透传与本地故障验证。
- **正式启用**：入口接门面、版本/初始化/升级、FTS/触发器与全部现有测试在 PG 运行；完成前服务继续 SQLite。

下一期建议先隔离 SQLite 文件专用 API 与主连接类型，接入入口的驱动选择，约 2–3 个工程日；再将现有测试夹具按后端运行并收敛差异，约 2–4 日。这个 4–7 日估计要求写契约、正式初始化与 FTS/触发器前置就绪，它们的迁移时间另计。

## 验证记录（2026-12-06）

在临时驱动目录设置 `OMEM_SQL_DRIVER_DIR` 后执行以下指定回归：

```bash
npx vitest run test/sql-*.test.ts test/db-entry*.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts test/threads.test.ts test/setup.test.ts test/health.test.ts test/settings-sections.test.ts test/run-setup.test.ts --maxWorkers=2
```

指定回归共 34 文件、441 用例，441 通过、0 失败、0 跳过。新驱动测试为 68 个纯用例和 24 个真实 PG 用例。

另将 `OMEM_SQL_DRIVER_DIR` 指向不存在的临时目录，运行四个 `test/sql-driver*.test.ts` 文件及 `test/esm.test.ts`：74 通过、0 失败、24 跳过。跳过原因是临时驱动未安装；纯逻辑、SQLite 服务启动和原生 ESM 加载照常通过。

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过 |
| `npx vitest run test/sql-driver-dependencies.test.ts --maxWorkers=2` | 20 通过 |
| `npx vitest run test/sql-driver.test.ts --maxWorkers=2` | 44 通过 |
| `npx vitest run test/sql-driver-setup.test.ts --maxWorkers=2` | 4 通过；含真实 CLI 缺包检查，无网络安装 |
| `npx vitest run test/sql-driver-postgres.test.ts --maxWorkers=2` | 驱动已安装时 24 通过；未给临时驱动目录时按条件跳过，打印原因 |
| `node scripts/sql-inventory.ts --check` | 通过；SQL 5,617、静态 4,981、动态 636；连接 4。基线仅增加门面内 4 个动态转发点，事务控制字面量属于标准 PG SQL |
| `npm run build` | 通过；构建后缺包加载及实际 PG 小查询、迭代、错误/零行列描述通过 |
| `npm pack --dry-run --json` | 含清单、公开源锁、构建后的检测清单及驱动代码；无依赖安装目录或实验文件 |

完整测试只跑上面列出的文件，没有启动真实 Agent 或浏览器。三平台实际安装、TLS/代理和全套现有测试在 PG 运行仍属后续验收。
