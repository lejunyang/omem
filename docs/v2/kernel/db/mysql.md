# 接 MySQL：怎么做

选了 MySQL 时，服务的全部数据放在一个 MySQL 库里，查询全部异步，不占主线程。默认仍是 SQLite。做法和 PostgreSQL 一样，业务代码只写一份 SQL（SQLite 的写法），翻译层改写，引擎执行。上层不按后端写两遍。

版本下限 8.0.31（要用 `json_table`、横向派生表、插入行别名、函数索引、`intersect` / `except`）。本机验证用 9.7.4。

## 1. 真库上确认过的限制（9.7.4，2026-12-26）

| 限制 | 对 omem 的影响 | 定下的做法 |
| --- | --- | --- |
| 没有 `returning` | 源码里 54 处 | 引擎在同一个事务里补，见第 4 节 |
| 没有条件索引 | 结构版本 331 有 144 个条件索引，其中 33 个唯一 | 唯一的改成函数索引 `((case when 条件 then 列 end))`，普通的改成去掉条件的索引 |
| `text` 列不能当键，联合键最长 3,072 字节 | 主键和唯一键大多是文本 | 见第 2 节“键” |
| 函数索引的结果不能是 `text` | 38 个取 JSON 字段的索引 | 外面套 `cast(… as char(191))` 并写明排序规则，查询一侧翻译成同一个表达式才用得上 |
| 触发器不能改正在写的那张表 | 有几个触发器写自己的表 | 补列用 `before` 直接改 `new.列`，Mock 旧版本通过父键级联删除 |
| 外键级联删除不触发子表的触发器 | 靠触发器维护的派生数据会漏删 | 子表有删除触发器的，父表加 `before delete` 触发器显式删子行 |
| 建表改表会提交当前事务，不能回滚 | 初始化和升级做不到“要么全做要么不做” | 见第 5 节 |
| 同一条 `update` 里，后面的赋值看到前面改过的值 | `set a = b, b = a` 结果不同 | 翻译层检查，右边用到前面已赋值的列时改写，改写不了就报不支持 |
| 子查询不能读正在改的表（1093） | `update … where id in (select … 同一张表)` | 子查询外面再包一层派生表 |
| `is distinct from`、`limit -1`、`count(*) filter (…)` 不支持 | 几处 | `<=>`、`limit 18446744073709551615`、`case when` |
| 全文索引默认不收三个字符以下的词，还有一份英文停用词 | 中文按两字切词，会全部丢掉 | 写索引和查询时给每个词加固定前缀 `zz`，不用改服务器参数 |
| 递归默认最多 1,000 层，`group_concat` 默认最长 1,024 字节 | 会报错或悄悄截断 | 每条连接设会话参数 |

## 2. 表结构

- **连接的会话参数**用 `sql_mode='ANSI_QUOTES,PIPES_AS_CONCAT,STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION'`（不要 `ONLY_FULL_GROUP_BY`），字符集 `utf8mb4`、排序规则 `utf8mb4_0900_bin`（区分大小写，不补空格，按码点排，和 SQLite 一致），时区 `+00:00`，隔离级别读已提交，`cte_max_recursion_depth`、`group_concat_max_len` 调大。
- **库里只有一个 schema**，兼容函数不另放一个库，名字统一以 `omem_` 开头。
- **类型**按 `integer` → `bigint`、`real` → `double`、`blob` → `longblob` 转换。`text` 见“键”，不参与索引的一律 `longtext`。
- **JSON 列存 `longtext`**。`json` 类型会改成员顺序和空白，读回来和写进去的不一样。存文本和 SQLite 一致，JSON 函数照样能用。
- **键**
  - 有界文本主键用 `varchar(191)`。联合索引先扣除数字列的字节数，文本前缀在 3,072 字节内平分，最长 191 个字符。
  - 参与普通索引的文本列仍是 `longtext`，索引取前缀 `(列(191))`。
  - 参与唯一约束的文本列，列名在“有界”清单里的（id、状态、日期这类）用 `varchar(191)`。内容长度没有上限的（`uri`、`title`、`path` 这类）用函数索引 `((unhex(sha2(列, 256))))`，另加一个前缀索引给查询用。
  - `source_locations.uri` 和 `metric_points.dims` 是主键的一部分，已有值超过 191 字符。InnoDB 主键只能用列，这类逻辑主键改用摘要唯一索引。长文本沿用原列的非空约束，`search_seen.ref` 允许空值。
  - `runs_insights` 有 25 项。InnoDB 每个索引最多 16 项，保留前 16 项，查询其余列时回表读取。
  - `varchar` 装不下时在严格模式下会报错，不会悄悄截断。
- **rowid** 和 PostgreSQL 一样，用到隐含行号的表补一列 `rowid bigint not null auto_increment unique`。
- **外键**照搬，子表列和父表列的类型、长度、排序规则必须一致。
- **默认值**在 `longtext` 上写成表达式 `default ('{}')`。
- **`strftime` 之类的默认值**换成等价的表达式默认值，格式和 SQLite 逐字节一致（毫秒三位，末尾 `Z`）。

生成器从迁移完的 SQLite 空库读元数据，产出 `schema/mysql/`，不手写表清单。生成物提交进仓库，测试按字节核对有没有过期。

### M1 做完了什么、怎么跑

把 `mysqld`、`mysql`、`mysqladmin` 所在目录加入 PATH，或把 `OMEM_MYSQL_BIN` 指向这个目录。

| 命令 | 用途 |
| --- | --- |
| `node scripts/sql-mysql-schema.ts` | 从空库生成 `baseline.sql`、`columns.json`、`triggers.sql`。加 `--check` 时只逐字节核对 |
| `node scripts/sql-mysql-check.ts` | 在 127.0.0.1 的随机端口起临时库，依次安装 `compat.sql`、基线和触发器，打印版本和触发器数，退出时删除实例 |
| `npx vitest run test/kernel/db/mysql` | 核对 276 张普通表、3,032 列、766 个 SQLite 索引、85 个外键、49 条检查约束和 6 个视图。找不到 MySQL 时只做生成文件检查 |

Windows 把初始化后的空库放在系统临时目录的 `omem-mysql-template-*` 下。每次复制到实例目录，启动前生成随机密码。退出信号由启动脚本处理，父进程被强杀时由独立的看门狗停库并删除实例。

`columns.json` 按表列出逻辑主键 `primaryKey`、唯一索引 `uniqueIndexes` 的原列或表达式、条件和实际索引项。`triggers` 记录事件，`referencedBy` 记录引用表和删除动作，`addedRowid` 标出补了行号的 245 张表。InnoDB 还会给缺少左前缀索引的外键建索引。

MySQL 9.7.4 在 `longtext` 表达式默认值生效前计算 JSON 索引，空串会触发 3141。索引先用 `nullif(列,'')` 处理这一步，空对象和空数组上取字段的结果都是 NULL。附件视图用 `omem_file_name` 和 `omem_json_part` 保留对象成员顺序。

### 触发器和级联删除

80 个 SQLite 触发器对应 80 个 MySQL 触发器，另有 4 个辅助触发器。同表同一时机按 SQLite 的创建逆序写 `follows`。SQLite 关闭 `recursive_triggers` 时，当前触发器执行期间仍可触发别的触发器。MySQL 的补列操作直接改 `NEW`，跨表写入照常触发。

| 父表 | 显式删除的子表 | 子表触发器维护的记录 |
| --- | --- | --- |
| `sources` | `chunks` | 向量日志 |
| `conversations` | `messages` | 消息附件引用 |
| `runs` | `run_events` | 运行附件引用 |

生成器从有删除触发器的子表沿级联外键逐层找父表，每张父表生成一个 `before delete`。Mock 版本裁剪要删同表旧行。MySQL 专用的 `omem_mock_revision_keys` 只存集 ID 和版本号。插入快照前登记父键，插入后删掉比最高版本小至少 50 的父键，外键级联删除对应快照。

MySQL 没有 `update of`，触发器用 `old`、`new` 判断列值变化。SQLite 在语句指定列但值相同时也会触发。M2 要处理这类显式同值赋值，尤其是变更日志和向量日志。M3 读回 `returning` 时还要区分 SQLite 的 AFTER 补列和 MySQL 的 BEFORE 补列。

## 3. 翻译

- 入口还是 `translate(sql, dialect, context)`，按方言选规则。词法、列来源、输出形状这些和方言无关的部分共用，不复制一份 PostgreSQL 的。
- `json_extract` 的结果按 SQLite 的约定回来。字符串去引号，数字是数字，布尔是 0 / 1，JSON 的 null 是 NULL，对象和数组是 JSON 文本。能在编译时判断上下文的（和数字比、和字符串比、判空）用内置函数直接写，判断不了的用兼容函数。
- `json_each` 用 `json_table`，数组和对象都要支持，`key`、`value`、`type`、`atom`、`fullkey` 按 SQLite 的约定给。
- 写入冲突用 `on conflict (…) do update set …` → `insert … as new on duplicate key update …`，`excluded.列` → `new.列`。带 `where` 的用 `if(条件, 新值, 原值)`。`do nothing` 和 `insert or ignore` 写成“更新成自己”，不用 `insert ignore`（它会把别的错误也吞掉）。目标以外还有别的唯一键时要能分清是哪个冲突，分不清的报不支持，由调用处改写法。
- `replace` 和 PostgreSQL 一样按表的唯一键、触发器和外键决定写法。
- 不支持的写法返回 `unsupported`，不猜。

## 4. 引擎

实现和 PostgreSQL 同一个引擎接口（`read` / `write` / `scan` / `queued` / `close`），驱动用 `mysql2`（纯 JS）。

- 一条写连接，几条读连接，扫描单独一条并用流式读取。
- 全库写锁用表 `omem_writer` 一行，immediate 事务一开始 `select … for update`。等锁上限 5 秒，和 SQLite 的忙等一致。
- `changes`、`lastInsertRowid` 和 SQLite 一样。`update` 按匹配的行数算，冲突后更新算 1。
- `returning` 在 `update` / `delete` 前按条件锁行取主键，执行后按主键读回（`delete` 在执行前读）。`insert` 按主键或自增值读回。不在事务里的，引擎自己开一个。
- `bigint` 超出安全整数范围报错，`decimal` 读成 number。日期都是文本列，不经驱动的日期转换。二进制列读成 `Uint8Array`。
- 错误分类沿用 `SqlDriverError` 的类别（唯一、非空、检查、外键、死锁、锁等待超时、断线、结果未知）。

## 5. 初始化和升级

- `omem setup database --init` 只在空库上做。中途失败时库里会留下一部分表，记下“初始化到哪一步”，再运行一次从头清掉自己建的表重来。只清自己建的，不碰别人的。
- 升级按版本一份脚本，每份脚本里的语句逐条记进度。中途失败后重跑，从没做的那一条接着来。
- 服务启动只核对版本，不改表。
- 用到的权限有建表、建索引、触发器、存储函数。服务器开着二进制日志且没有开 `log_bin_trust_function_creators` 时，建函数和触发器会被拒绝，`--check` 要能说清楚缺什么。

## 6. 分几件做

| 件 | 内容 | 依赖 |
| --- | --- | --- |
| M1 | 临时 MySQL 的起停、表结构和触发器的生成器、`schema/mysql/` | 无 |
| M2 | 翻译规则和兼容函数，全部静态 SQL 在真库上预编译，读写结果和 SQLite 对照 | M1 |
| M3 | 引擎、连接设置、`omem setup database` 的安装、检查、初始化、升级 | PostgreSQL 异步化、M1 |
| M4 | 全文检索、向量读取、从 SQLite 搬入、测试整套在 MySQL 上跑一遍并修 | M2、M3 |
