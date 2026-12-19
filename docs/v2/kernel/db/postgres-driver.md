# PostgreSQL 驱动与服务入口

`config.json` 的 `database.backend` 选 `postgres`（或环境变量 `OMEM_DATABASE_BACKEND=postgres`）时，服务和它的工作进程都用 PostgreSQL：`App.open` 打开同步门面，`src/core/db.ts` 的执行入口照常使用。默认仍是 SQLite，SQLite 路径不变。

PostgreSQL 起不来时服务不启动，也不退回 SQLite，免得数据分成两份。初始化、升级和 SQLite 专用功能的去向见下面的[服务入口](#服务入口2026-12-09)。现有测试整套在 PostgreSQL 上还没全过，见[已知缺口](#已知缺口)和 [PostgreSQL 全量测试报告](pg-suite-report.md)。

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

升级完成后仅在选择 PostgreSQL 时检测并重装（用刚构建好的代码检测；装不上只提示，不中断更新），接着执行表结构升级脚本。启动只检测，不联网安装：缺包时服务不启动，报错里写要跑的命令。服务运行中驱动目录被改坏时，服务状态提醒“下次启动会因此失败”。入口见 [依赖](../../../../src/kernel/db/sql-driver/dependencies.ts)、[配置](../../../../src/kernel/db/sql-driver/config.ts)、[检测](../../../../src/kernel/db/sql-driver/setup.ts)、[打开](../../../../src/kernel/db/sql-driver/open.ts)。

## 全文排序与切换（2026-12-07）

PostgreSQL 一侧提供三种全文排序和启动工厂 `preparePostgresTextIndex(app)`。服务在 PostgreSQL 上启动时由 `App.open` 在后台调用它：选出排序，和库里记录的不同时在旁边重建，期间查询照用旧索引；`textIndex(app)` 返回同一个协调器（`postgresTextSwitch(app)`）。

`config.json` 的 `database.postgres.textRanking` 可选 `auto`（默认）、`ts_rank`、`bm25`、`pg_textsearch`。它不作为连接参数传给 PostgreSQL。

| 配置与条件 | 选中的排序 | 理由 |
| --- | --- | --- |
| `auto`，PG 17+、扩展可用、慢问题已处理 | `pg_textsearch` | 全文质量接近 SQLite，容量与写入成本低于纯 SQL BM25 |
| `auto`，扩展条件不满足，向量可用 | `ts_rank` | 沿用 `ts_rank(0)`，融合后的质量差距较小 |
| `auto`，扩展条件不满足，向量不可用 | `bm25` | 采用维护统计的纯 SQL BM25，保留全文质量 |
| 强制指定且条件满足 | 指定的排序 | 尊重配置；扩展的慢问题开关只限制 `auto` |
| 强制扩展但版本、预加载或权限不满足 | 回到 `auto` 的结果 | 记录 `postgres-text-ranking-fallback` 事故，服务继续启动 |

选择函数是 `src/context/search/postgres/postgres-text-ranking.ts` 的 `selectTextRanking`。应用层通过检索已有的 `getEmbedder` 探测向量提供者，不再另写一套提供者判断。当向量能力会改变选择时才调用 getEmbedder；扩展已经胜出或手动指定其他排序时不会额外加载模型。纯函数接收探测的结果、服务器版本、扩展能力、慢问题开关和配置，返回排序与理由。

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

`omem setup database --check` 打印选中的排序和理由，只读元数据，不安装扩展、不建表、不保存配置。服务状态的只读结果包含排序、理由和已有重建状态；强制回退沿用 `judgeSqlDriver` 的提醒路径。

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

同一 SQL 的翻译计划缓存在门面内，最多 1,024 条；句柄可复用自己的计划和列信息。参数按 SQLite 的槽位、命名与匿名位置重排一次。迭代器按 256 行缓冲，提前结束关闭 portal；迭代中同一连接上要跑别的语句时，先把这个游标剩下的行读进内存再执行，见下面“值与错误”里的迭代一条。大结果没有固定大小缓冲。

输出元数据按外层操作定位 SELECT 或 RETURNING。INSERT SELECT 的输入表达式不参与输出类型转换；直接 JSON RETURNING 与 SELECT 用相同的标量通道。

同步期限到达后通过独立共享状态退役线程，工作线程在约 10 ms 的检查周期退出并关闭连接；迟到结果不再复用。synckit 自身的失败通知和有限等待覆盖线程异常退出。服务端可能在当前查询下一次 I/O 才发现断线，退役不会重放写入。`cancel()` 的传输实现临时开第二条连接；同步等待期间主线程不能处理取消按钮。

### 值与错误

**JSON 列是 jsonb（2026-12-11）**：基线里 173 个只存 JSON 的列（134 个带 `{}` / `[]` 默认值，39 个没有默认值、清单在 `scripts/sql-pg-schema.ts` 的 `JSON_COLUMNS_WITHOUT_DEFAULT`）是 jsonb；`runs.output`、`run_events.data` 仍是 text（直接收回答和工具输出，留 text 也免得升级时重写七百万行的表），`columns.json` 里记作 `jsonText`。读回时驱动把 jsonb 打成紧凑文本（`compactJson`），应用拿到的仍是 JSON 文本；jsonb 会重排对象键、去掉重复键，比较或算哈希读回的 JSON 要用 `sameJson` / `stableJson`（`src/core/util.ts`）。写 JSON 列的参数经 `jsonbSafe` 去掉 jsonb 不收的 `\u0000` 转义、把落单的代理项换成 U+FFFD（只在 PostgreSQL 上改值）。翻译层按位置决定 jsonb 列保持 jsonb（JSON 函数的参数、输出列、比较、分组排序）还是转成紧凑文本（`like`、`instr`、`length` 等），细节和对照见 `external-services.md`“JSON 列改 jsonb”。


| 输出 | 处理 |
| --- | --- |
| int8/影响行数/内部 rowid | 安全范围转 number，越界报 `range` |
| boolean | 0/1，NULL 为 null |
| bytea | Uint8Array，保留视图中的字节；输入转 Buffer 时保留偏移和长度 |
| JSON、时间 OID | 原始文本解析器，不转对象或 Date，不改变文本中的时区/精度 |
| 直接 json_extract | 走已有 `json_value`，数字/布尔为 number，字符串为 string，JSON null 为 null，数组/对象为无损 JSON 文本；`json_extract(…) n` 这种不写 AS 的别名同样走这条 |
| 直接 json_each.key/value/atom | 使用函数给出的 type/fullkey/path 转换，区分数组下标与对象键、数字与数字文本；`from t, json_each(…) w` 逗号连接的 `w.value` 同样走这条 |
| numeric | 按 SQLite 的 INTEGER / REAL 读成 number：整数值在安全范围内为整数，超出报 `range`（同 int8）；带小数的取最近的 double；NaN/Infinity 保留。显式 `exact-numeric` 输出契约保留精确文本，`decimal-number` 只接受十进制往返一致的值 |
| `json_set` / `json_insert` / `json_remove` / `json_patch` / `json_object` / `json_array` / `json_group_array` / `json_group_object` | 翻译层用 `omem_compat.json_minify` 输出和 SQLite 一样的紧凑文本（jsonb 的文本形式在 `,` `:` 后带空格），写进库里的也是紧凑文本；嵌套时直接传 jsonb，不来回转文本。对象成员的顺序是 jsonb 的（按键长再按字节），SQLite 保留写入顺序；单独投影的 `json(…)` 是 jsonb，顺序同样不同。`json_minify` 是新加的兼容函数，已有的库要重装兼容函数（`setup database --check` 会列为缺的函数） |
| float8 非有限值 | 保持 NaN/Infinity，不变成 JSON null |
| get 零行 | undefined，与一行 NULL 区分 |

**数字怎么回到 number**。SQLite 的值只有整数、浮点、文本、BLOB，应用里拿到的计数、求和、JSON 里的数字都是 number，接着会 `+ 1`、比大小、`toBe(6)`。PostgreSQL 一侧按来源分几条通道，都在驱动或翻译层里定，不看文本长得像不像数字：

| 来源 | PostgreSQL 的类型 | 读回来 |
| --- | --- | --- |
| `count(*)`、整数列、`length` 等 | bigint / integer | number（bigint 超出安全范围报 `range`） |
| `sum`、`avg` 对整数列，numeric 字面量（`1.5`）、`round(…, n)` | numeric | number（上表 numeric 一行） |
| `sum` / `avg` 对浮点列，`julianday` | double precision | number |
| 投影里直接的 `json_extract`（带不带 AS），以及只投影一个直接 `json_extract` 的标量子查询 `(select json_extract(…) from … limit 1) n` | 改写成 `json_value`（jsonb） | JSON 数字为 number，字符串为 string |
| 数值上下文里的 `json_extract`：和数字比较、算术、`coalesce(json_extract(…), 0)` | 翻译层改写成 `json_numeric`（numeric） | number |
| 其他含 `json_extract` 的派生表达式：`coalesce` 两边都是 JSON、`case` 分支、`max`、带别的运算的标量子查询 | text | 文本。驱动不猜；应用要数字时自己 `Number()`，或者让表达式落进上面某条通道 |

**迭代中再查询**。SQLite 允许边 `iterate` 边在同一连接上跑别的语句（应用里常见“逐行读、每行再查一次或写一次”），PostgreSQL 一条连接上 portal 没读完时不能插进别的查询。门面在别的语句（查询、写入、`exec`、BEGIN / COMMIT、另一个迭代器）用到连接前，把打开的游标剩下的行按每次 1,024 行读完、关掉 portal，迭代器接着从内存里吐这些行；嵌套迭代时外层先读完。代价：只有被打断的迭代多占内存，占的是它还没读到的那部分行（已转成线路值，按 256 行一批转成对象）；从头到尾不被打断的迭代仍按 256 行流式读。在一个超大结果的迭代里每行都查库，等于整个结果进内存，这种写法在 SQLite 上没有这份内存开销，要避免时改成分页查询。读完是在 portal 的快照上读的，迭代中自己写入的行不会出现在剩下的结果里，和 PostgreSQL 的游标语义一致；SQLite 在这一点上没有保证。

`SqlDriverError` 保留 category、sqlState、constraint、table、column。错误正文显示类别、SQLSTATE 和表、列、约束名，不带服务端 detail 或绑定值；表或列不存在（42P01、42703）时服务端不填这两个字段，名字从英文报错的固定格式里取，服务端设成别的语言时就不带。唯一/非空/检查/外键对应 `23505/23502/23514/23503`，提供 SQLite 的 `errcode` 特征；失败事务是 `25P02`，语句/锁超时是 `57014/55P03`，会话终止及连接类别统一为断线。提交中断线或期限到达为 `unknown-result`，不自动重放。

错误后等待协议回到 ReadyForQuery；等待期间再断线也保留原异常的 SQLSTATE。真实测试在延迟提交时由另一连接终止会话，得到 `unknown-result` / `57P01`，重新查询确认没有重放写入。

Node 的 EPIPE/ETIMEDOUT 按断线/网络超时处理，不冒充 SQLSTATE。只有断线或没有服务器确认的期限错误把提交标为未知；服务器明确返回 57014 时仍是已知拒绝，保留健康连接。PG 16.16 的延迟提交触发器实验没有触发 statement_timeout，提交等待由独立同步期限限制。

当前应用的约束分类在 `src/kernel/db/sql-record.ts`，按 SQLite 数字 errcode 判定；没有按约束报错文字恢复业务的调用。`src/kernel/base/diagnostics/tool-bugs.ts` 的数据库异常识别已纳入 `ERR_SQL_DRIVER`，新错误仍能进服务状态。驱动不把数据库错误的 detail 和绑定值带进日志或报告。

### 事务与写入契约

BEGIN、查询、COMMIT、ROLLBACK 使用同一连接。COMMIT 如果回答 ROLLBACK 就抛失败；回滚失败退役连接，tx 保留回调或提交原异常。事务内断线后，回调继续调用也不会悄悄转到新连接。异常结束后下一次独立操作才能重新连。

`immediate`（`tx` 的默认）在 BEGIN 之后取事务级 advisory 锁 `pg_advisory_xact_lock(WRITER_LOCK_KEY)`，固定键是 ASCII 的“omem”。所有 omem 进程的 immediate 事务互相排队，效果同 SQLite 的全库写锁：应用里依赖“读完再写不会被插队”的地方照常成立。`deferred` 不取锁。等锁受 `lock_timeout`（默认 5000 毫秒，同 SQLite 的 busy_timeout，超时报 55P03）和主线程期限 `deadlineMillis` 限制，取锁失败时事务回滚。锁只约束 omem 自己的事务，库外直接写入的人不受它管。事务内语句错误进入 failed 状态，宿主不自动加保存点；调用者可明确选择 SAVEPOINT、ROLLBACK TO、RELEASE，或整体回滚。

有 rowid 元数据的 INSERT 自动补 RETURNING，尾部两列用于插入行号和真正插入标记，应用结果与 columns 都隐藏它们。影响行数来自 command/rowCount。默认使用 PG 16 的 xmax 标记区分 UPSERT 插入/更新；忽略、更新、删除保留连接历史，真正插入才更新最后插入值。多行 INSERT 和 INSERT…SELECT 取返回的最后一个插入行号，SELECT 没出行时历史不变。两条连接并发 UPSERT 同一键时 xmax 判分支的结果已在真实 PG 上验过（前一条提交走更新、回滚走插入）。

| 写入 | 驱动做的事（2026-12-09） |
| --- | --- |
| 显式写了 rowid 列的 INSERT / UPSERT / REPLACE / INSERT…SELECT | 隐藏 RETURNING 的行号经 `omem_compat.advance_identity`：小差距用 `nextval` 追上，大跳在咨询锁下 `setval`，下一次默认分配一定大于已写的行号（写契约二） |
| REPLACE | 翻译层按 `columns.json` 的唯一键、`triggers`、`referencedBy` 选 DO UPDATE（换新行号）或单条“删冲突行再插入”；INSERT 后的 `/* omem:replace */` 让两个分支都算插入 |
| `exec` 脚本 | `scriptWithHistory` 把顶层 INSERT 改写成只回“最后插入行号”一行的查询；传输层 `script` 只带回这些行，`exec` 按顺序更新连接历史 |

`MetadataProvider` 返回 `StatementMetadata`：可替换 SQL（保持参数槽）、rowid 表达式、插入标记和逐列输出契约。`advance_identity` 在 `compat.sql` 里，已有的库要重装兼容函数（`checkPostgres` 会把它列为缺的函数）。逐表判定、并发说明、代价和缺口见 [外部服务](external-services.md) 的写契约一、二；用例在 `test/kernel/db/postgres/sql-pg-write-contracts.test.ts`，SQLite 与临时 PG 两边逐项比较。

## 插件与剩余边界

插件仅预留传输模块描述 `TransportModule { module, dialect }` 和 `TransportProvider.open(config): Promise<Transport>`。将来 module 在已信任的插件目录中解析，工作线程加载；传可克隆配置，不传 App、连接或闭包。内置传输在宿主的 `postgres.ts`，依赖从数据目录解析。MySQL 可复用安装/检查/传输类型；本期不加载插件驱动。

驱动层还留着这些边界：

- **写语义**：UPSERT/REPLACE 的行号历史、identity 与 SQLite 显式 id/回滚后的分配差异、业务捕获事务错误的恢复策略；由写契约那一条（序列水位、REPLACE）收敛。
- **复杂值形状**：派生/复合 JSON 投影需要翻译层的结果类型描述；普通 text 不猜类型。无列/CAST 上下文的裸参数会被 PG 推断为 text，动态参数输出需扩展元数据。PG 数组当前报 type，域、自定义 OID、精确 numeric 字段和 `run` 非 DML 的 SQLite 历史 changes 另立契约。
- **部署验证**：macOS/Linux 真机、TLS/连接代理、远端 RTT、断线写的幂等核对；目前只做了选项透传、本地故障验证和 Windows 本机的入口测试。

## 服务入口（2026-12-09）

### 选择与启动

| 情况 | 服务怎么做 |
| --- | --- |
| `database.backend` 是 `sqlite`（默认） | 打开数据目录的 `omem.db`，启动时自己迁移，和以前一样 |
| 选了 PostgreSQL，驱动依赖没装好 | 不启动，报缺的包和 `omem setup database --install-driver --check` |
| 连接设置有误、密钥文件权限不对 | 不启动，报原因和 `omem setup database --check` |
| 连不上 | 不启动，报驱动的错误类别和 `omem setup database --check` |
| 库是空的 | 不启动，提示 `omem setup database --init` |
| 库里有表但没有 omem 的版本记录 | 不启动，不接管别人的库 |
| 结构版本比这一版旧 | 不启动，提示 `omem setup database --migrate` |
| 结构版本比这一版新 | 不启动，提示先升级 omem |

所有情况都不会退回 SQLite，也不会在数据目录建 `omem.db`。打开逻辑在 `src/kernel/db/database.ts` 的 `openDatabase(home, config)`，服务、导入进程、检索读进程和附件引用线程都从这里开库，用的后端一定相同。启动只读版本，不建表、不改表；唯一例外是全文索引：选出的排序和库里记录的不同时，后台建新索引表，建完删旧表（派生数据，和以前的设计一样）。

`app.db` 在 PostgreSQL 上是 `sqlDriverDb(driver)` 的适配对象，实现 `prepare`、`exec`、`isTransaction`、`isOpen`、`close`。`Db` 类型仍写作 `DatabaseSync`，普通模块只经 `db.ts` 的入口函数用它，不用改。`dbBackend(db)` 区分两种后端；`sqliteAll` / `sqliteOne` / `sqliteRun` / `sqliteExec` / `sqliteFunction` 在 PostgreSQL 上直接抛 `SqliteOnlyError`（HTTP 409），说明这是 SQLite 文件才有的功能，不会走到 SQL 报错。计时照旧：每条语句经 `stmt` 计时，BEGIN（含等写锁）和 COMMIT 由门面的 `timing` 钩子记到同一个卡顿日志里。SQL 录制照常经过入口。

### 初始化和版本

```bash
omem setup database --backend postgres --install-driver --check   # 装驱动、检查连接
omem setup database --init       # 空库：装基线、记版本
omem setup database --migrate    # 旧库：执行之后各版的升级脚本
omem setup database --check      # 打印连接、表结构版本、全文排序
```

`--init` 只在空库上做（当前 schema 和 `omem_compat` 里都没有表），在一个事务里依次装 `compat.sql`、`baseline.sql`、`triggers.sql`、`text-index-state.sql` 和选中排序的全文 DDL，写入种子行（本人账号和两条 kv，和新 SQLite 文件迁移完的内容一致，测试会核对），再建版本表：

| 表 | 内容 |
| --- | --- |
| `omem_schema_version` | 一行：方言 `postgres`、结构版本（对应的 SQLite 迁移序号）、初始化时的基线版本和摘要、时间 |
| `omem_schema_migrations` | 每执行一个升级脚本记一行：版本、脚本摘要、时间 |

全文排序按服务的规则选（配置了向量提供者就当向量可用）；首次启动时服务再按实际情况选一次，不同就在旁边重建，空库上几秒完成。交互的 `omem setup database` 检查到空库时会问要不要现在初始化。`setup database` 不经 `App.open`，所以库还没初始化时也能用。

### 升级

`migrations` 数组以后还会在末尾追加。新库总是装当前基线，基线由 `node scripts/sql-pg-schema.ts` 从迁移完的 SQLite 重新生成，版本写在 `baseline.sql` 第二行。已有的 PostgreSQL 库靠升级脚本跟上：

- **每版一个脚本**：`POSTGRES_FIRST_VERSION`（264，第一份基线的版本）之后的每一版 SQLite 迁移，都要有 `schema/postgres/migrations/<四位版本号>.sql`。
- **生成**：`node scripts/sql-pg-migration.ts <版本>`。它把迁移到上一版和这一版的两个新 SQLite 文件分别生成 PostgreSQL 对象（和基线用同一个生成器），比较出新表、新列、索引、外键和视图；迁移里的数据语句（insert/update/delete）经翻译层翻译。推不出来的（已有列或约束变了、去掉外键、SQLite 触发器变了、翻译不了的语句）写成 TODO，并留一条会失败的语句，手写完删掉。用 264 版（加列加更新）和 263 版（新表加索引）试过，都不需要手写。
- **执行**：`omem setup database --migrate` 每个脚本一个事务，脚本、版本更新和记录同时提交，并先取写锁，两处同时升级也只执行一次。`scripts/upgrade.ts` 在选了 PostgreSQL 时装完驱动就自动执行；失败只提示，服务因版本不符不启动，错误信息说明原因。
- **兼容函数**：`omem_compat` 的函数不算进结构版本。`--migrate` 每次先在一个事务里把 `compat.sql` 按 `create or replace` 重放一遍（`refreshCompat`），新加的函数补上、改过的函数体换成新的；参数名或返回类型变了的函数不能原地替换，PostgreSQL 会拒绝，升级停在这里并报出原因。`--check` 报缺函数时提示运行 `--migrate`。
- **兼容函数变了要重建索引**：JSON 表达式索引存的是兼容函数算出的值，换掉函数体不会重算，旧值留在索引里，按索引查就会漏行。所以重放前后各取一次每个函数的定义摘要，有任何一个变了，就在同一个事务里 `reindex` 所有用到 `omem_compat` 函数的索引（现在约 40 个）。不只重建直接写了那个函数的索引：SQL 函数体里调用的别的函数（`json_extract` 调 `json_scalar`、`json_path`）PostgreSQL 不记依赖。函数没变时什么都不做。重建期间这些表的写入要等，大库上可能要几分钟。
- **守卫**：`test/kernel/db/db-entry-postgres.test.ts` 不需要 PostgreSQL 就检查两件事：基线版本等于 `migrations.length`，264 之后每版都有脚本。缺了就失败，信息里给出生成命令。

第一份基线是 264 版。版本脚本从 `0265` 接到当前版本。`0279` 把 JSON 列改成 jsonb，先删涉及的索引和视图，换完列类型后按基线重建。旧值无法转为 JSON 时，整个事务回滚。

`--migrate` 跑完版本脚本后执行 PostgreSQL 专用的 `0297-compat-indexes.sql`。它检查 `rules_full_access` 对 `omem_compat.json(jsonb)` 的依赖和 `flow_runner_deadlines` 的索引键类型。只有旧定义才重建，版本已相同的库也能更新。共享结构版本由主库迁移数决定。

### 基线里的 JSON 表达式索引和外键

- **索引和查询走同一条翻译**：生成器（`scripts/sql-pg-schema.ts` 的 `schemaObjects`）把 SQLite 的建索引语句整条交给翻译层，和运行时的查询是同一个 `translate`。`json_extract(input,'$.itemId')` 在两边都变成 `omem_compat.json_extract(input,'$.itemId')`；它是可内联的 SQL 函数，规划器在查询和索引两边都把它展开成 `omem_compat.json_scalar((input)::jsonb #> '{itemId}'::text[])`，所以能对上。计划里看到的就是展开后的样子，并不是两边写法不同。
- **数值比较**。JSON 值和数值列比较时，翻译层给 `json_compare` 传入列标记，完整数字字符串先转成数值。和数字常量或表达式比较时，字符串排在数字之后。
- **运行器期限**。运行器向 `item_stages.control` 写入毫秒数。翻译层把 `$.runnerDeadline` 的取值、排序和 `flow_runner_deadlines` 都译成 `json_numeric`，`$.reported` 的过滤条件两边也一致。
- **哪些查询用不上**。只建在 `json_extract` 上的索引和 `json_compare`、`json_numeric` 的表达式不同。`credential_ask_expiry` 的部分索引限一种 handler，到期查询按两种 handler 取，两种库都用不上。
- **外键**：生成器按 SQLite 的 `pragma foreign_key_list` 对每张表生成 `alter table … add foreign key`（放在基线末尾，不在建表语句里），`on update` / `on delete` 照抄。全表对照过一次，SQLite 的 70 个外键在 PostgreSQL 上都有，列、被引用列和动作一致（`long_tasks` 的三个也在）；PostgreSQL 多出的 4 个是 BM25 全文索引自己的表。
- **守卫**：`test/kernel/db/pg-json-indexes.test.ts`。基线里每个 JSON 表达式索引都要在表里有一条取自产品代码的查询（列出来源文件，文件里还得有这些 JSON 路径），在 PostgreSQL 上按条件用上它（`postgresPlan` / `usesIndex`）；只靠 JSON 条件挑行的部分索引只要求读到它。用不上的列在 `unused` 里并写明原因，一旦能用上测试会提示挪走。新加的 JSON 索引没有对应查询就失败。外键两边逐条对照；兼容函数换了函数体后，索引能按新函数查到行。

### 工作进程

| 进程 | PostgreSQL 时怎么开库 |
| --- | --- |
| 检索读进程（`search/read-worker.ts`） | 启动参数是 `{home, database}` 的 JSON，自己开一个门面连接。全文查询用自己的协调器，要取状态行的共享锁，所以这个连接不设只读；它只执行服务进程发来的读任务 |
| 导入进程（`sources/import-worker.ts`） | `openDatabase(home, config)`，和服务同一个函数 |
| 附件引用线程（`core/file-refs-worker.ts`） | `workerData` 是 `{home, database}`，自己开连接 |

密码不进参数：子进程从继承的环境变量或数据目录的 `secrets/postgres.json` 读。

### SQLite 专用功能的去向

| 功能 | 位置 | PostgreSQL 上 |
| --- | --- | --- |
| 应用注册的 `browser_host` / `browser_match` | `search/browser-context-query.ts` | 匹配移到读进程的应用代码（`browserMatch`、`browserHostname`），SQL 只取按索引范围过滤后的候选和可见性；两种后端同一条路径。测试用同一批数据比 SQLite 和 PostgreSQL 的结果 |
| `miss_knowledge_query` | `wiki/miss-leads.ts` | 只在 SQLite 上注册；PostgreSQL 用 `compat.sql` 里的同名函数（翻译层改写调用），测试实际执行对比 |
| 设备间拉取（attach、vacuum into、按文件合并） | `core/pull*.ts` | 打包快照、合并、`omem pull` 一开始就拒绝，说明只支持 SQLite；PostgreSQL 版拉取另做，现在用数据库自己的备份和只读副本 |
| `omem db`（文件大小、空闲页、vacuum） | `cli-main.ts`、`core/sqlite-file.ts` | 拒绝，提示用数据库自己的工具 |
| 占用扫描（dbstat） | `core/storage.ts`、`core/storage-scan.ts` | 不扫，在占用页的错误里说明原因 |
| 设备的只读 SQL（`peer call … sql`） | `core/peer-exec.ts` | 用服务的连接在只读事务里执行（翻译层照常改写） |
| 事项提供方的旧表判断 | `items/provider-schema.ts` | 只在 SQLite 的 `openDb` 里跑；PostgreSQL 的基线已是最终结构，按版本表处理 |
| 凭据库 | `auth/vault.ts` | 独立的 SQLite 文件，不变 |
| `sqlite_master` / `pragma table_info` 枚举 | `core/spaces.ts`、`sources/duplicates.ts`、`sources/profile-coverage.ts` | 翻译层改写成 `omem_compat.catalogue()` / `table_info()`，照用；差别见缺口 |

### 向量

向量存在 `chunks.embedding`（PostgreSQL 是 bytea），变化由触发器写进 `vector_log`，检索读进程按日志把它们读进内存矩阵，快照文件在数据目录的 `cache/vectors`。这些都不依赖 SQLite，PostgreSQL 上照用；测试写入一条向量后检查 `vector_log` 和内存索引的检索结果。pgvector 后端没有做。

### 已知缺口

- **已有 SQLite 库搬进来**：`omem setup database --import-sqlite`，见 [从 SQLite 搬到 PostgreSQL](postgres-import.md)。搬的过程中库处于 `importing` 状态（版本行暂存在 `omem_import_progress`），服务、`--init`、`--migrate` 都拒绝；搬完序列推过最大 id 和 `sqlite_sequence`（写契约二）。

- **现有测试整套在 PostgreSQL 上跑**：夹具已有（`OMEM_TEST_DATABASE=postgres`，共享临时集群、模板库和库池），第一次全量有 315 条只在 PostgreSQL 上失败，已按原因归类，见 [PostgreSQL 全量测试报告](pg-suite-report.md)。翻译层、驱动值形状、compat 函数和少数产品 SQL 还要按类修。
- **写契约**：显式主键后的序列水位、REPLACE 的删除再插入已对齐，见“事务与写入契约”；剩下的少数差别列在写契约一节的缺口里。
- **目录枚举会看到派生表**：`omem_compat.catalogue()` 列出当前 schema 的全部表，包括全文索引表（`chunks_text`、`*_bm25*` 等，带 `space_id`）和版本表。空间内容统计（`spaceContent`）可能把索引表算进去、按表名显示；有材料片段时它们才有行，所以“空间是否为空”的判断不受影响。
- **设备间拉取、占用扫描**：PostgreSQL 上只拒绝，没有对应的实现。
- **jsonb 的分组和排序**：`group by` / `order by` 一个 jsonb 列时按 jsonb 的规则比较，和 SQLite 按文本排的先后不同；翻译层对 jsonb 列位置的判断靠写法规则，CTE 原样传出的 jsonb 列碰到 `like` / `length` 仍会报错（`instr`、`glob` 有 jsonb 版兜住）。
- **检索统计的 1 秒线**。检索结果的 `ref` 由写入方保证是字符串。翻译层对 `search_log.results` 直接展开数组，按 `->>'ref'` 取值。六万条下的耗时和执行计划见[第四轮测试](pg-suite-report.md)。
- ~~**检索读进程的连接**：不是只读会话，靠代码只发读任务。~~ 已改（2026-12-11）：读进程用启动参数 `default_transaction_read_only=on` 连库（重连也保留），经它发的写语句被 PostgreSQL 拒绝；只有全文检索那一步单开 `set transaction read write` 的事务（它要拿索引状态的 `FOR SHARE` 行锁，状态表可能要建）。每个任务开始前按剩余时间设 `statement_timeout`（剩余加 1 秒，至少 1 秒），服务因超时杀掉读进程后服务端的查询也会停；读进程收到 57014 时按检索超时报回。
- **连接数**：服务一个连接，检索读进程每个通道一个，导入进程和附件引用线程用时各一个；没有连接池。


### 验证记录（2026-12-09，Windows 本机，PostgreSQL 16.16）

| 命令 | 结果 |
| --- | --- |
| `npx vitest run test/kernel/db/db-entry-postgres.test.ts`（`OMEM_SQL_DRIVER_DIR`、`OMEM_PG_BIN` 指向本机驱动和 PostgreSQL） | 12 通过：结构版本 3 条不需要 PostgreSQL，入口 9 条用临时实例（127.0.0.1、随机端口和密码，结束后停掉） |
| 指定回归 `test/kernel/db/coverage/sql-*.test.ts test/kernel/db/dialect/sql-*.test.ts test/kernel/db/postgres/sql-*.test.ts test/kernel/db/db-entry*.test.ts test/context/search/text-index/text-index*.test.ts` 加 esm、tool-help、role-tools、permissions、config-merge、setup、health、run-setup、threads、browser-context、miss-scout 三个、pull 六个、storage、stored-file-access、search-process、import-process、vectors，`--maxWorkers=4` | 61 文件、783 条：676 通过、105 跳过、2 失败。`sql-inventory` 是跑的时候基线还没更新，更新后单跑通过；`sql-pg-diff-write` 的“段前快照缺少应用同步表”在这台 Windows 上超时（20 秒），改动前的代码同样超时 |
| `node scripts/sql-inventory.ts --check` | 更新基线后通过：动态 SQL 672 → 677（设备只读 SQL 的 PostgreSQL 分支 1、门面的原生语句和写锁 3、浏览器候选和引用页面两条查询 2，减去旧的一条），`json_each` 298 → 299 |
| `npm run typecheck`、`npm run build` | 通过；构建产物能找到 `schema/postgres`，`node dist/src/cli.js setup database --init / --migrate / --check` 在临时库上实测 |
| `omem serve` 接 PostgreSQL 跑 90 秒 | 后台任务照常启动，`/api/health`、`/api/spaces`、`/api/search` 正常，事故表为空 |

PostgreSQL 的现有测试（`sql-driver-postgres`、`text-index-postgres` 等）仍用 Unix socket 夹具，这台 Windows 上跳过。整套测试在 PostgreSQL 上的结果另见 [PostgreSQL 全量测试报告](pg-suite-report.md)。

## 验证记录（2026-12-06）

在临时驱动目录设置 `OMEM_SQL_DRIVER_DIR` 后执行以下指定回归：

```bash
npx vitest run test/kernel/db/coverage/sql-*.test.ts test/kernel/db/dialect/sql-*.test.ts test/kernel/db/postgres/sql-*.test.ts test/kernel/db/db-entry*.test.ts test/esm.test.ts test/kernel/tools/tool-help.test.ts test/kernel/agent/role-tools.test.ts test/kernel/identity/permissions.test.ts test/kernel/peers/pull-complete.test.ts test/kernel/config/config-merge.test.ts test/threads.test.ts test/app/setup.test.ts test/kernel/base/health.test.ts test/kernel/config/settings-sections.test.ts test/kernel/runs/run-setup.test.ts --maxWorkers=2
```

指定回归共 34 文件、441 用例，441 通过、0 失败、0 跳过。新驱动测试为 68 个纯用例和 24 个真实 PG 用例。

Windows 上同样能跑真实 PG 测试：临时实例只监听 127.0.0.1 的空闲端口，用随机密码（scram）登录，密码经环境变量交给 psql 和驱动；另起一个分离的看守进程，测试进程被强行结束时由它停库、删目录。initdb 在 Windows 上要 8 秒左右，所以每套工具只在临时目录建一个模板库，各实例复制它再设自己的密码。osdk 的 `initdb` 等命令入口是 `.cmd` 和无后缀文件，Node 不能直接起，要把 `OMEM_PG_BIN` 设为含 `initdb.exe` 的目录（conda 包在安装目录的 `Library/bin`）。

另将 `OMEM_SQL_DRIVER_DIR` 指向不存在的临时目录，运行四个 `test/kernel/db/dialect/sql-driver*.test.ts` 文件及 `test/esm.test.ts`：74 通过、0 失败、24 跳过。跳过原因是临时驱动未安装；纯逻辑、SQLite 服务启动和原生 ESM 加载照常通过。

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过 |
| `npx vitest run test/kernel/db/dialect/sql-driver-dependencies.test.ts --maxWorkers=2` | 20 通过 |
| `npx vitest run test/kernel/db/dialect/sql-driver.test.ts --maxWorkers=2` | 44 通过 |
| `npx vitest run test/kernel/db/dialect/sql-driver-setup.test.ts --maxWorkers=2` | 4 通过；含真实 CLI 缺包检查，无网络安装 |
| `npx vitest run test/kernel/db/dialect/sql-driver-postgres.test.ts --maxWorkers=2` | 驱动已安装时 24 通过；未给临时驱动目录时按条件跳过，打印原因 |
| `node scripts/sql-inventory.ts --check` | 通过；SQL 5,617、静态 4,981、动态 636；连接 4。基线仅增加门面内 4 个动态转发点，事务控制字面量属于标准 PG SQL |
| `npm run build` | 通过；构建后缺包加载及实际 PG 小查询、迭代、错误/零行列描述通过 |
| `npm pack --dry-run --json` | 含清单、公开源锁、构建后的检测清单及驱动代码；无依赖安装目录或实验文件 |

完整测试只跑上面列出的文件，没有启动真实 Agent 或浏览器。三平台实际安装、TLS/代理和全套现有测试在 PG 运行仍属后续验收。
