# 接 MySQL：怎么做

选了 MySQL 时，服务的全部数据放在一个 MySQL 库里，查询全部异步，不占主线程。默认仍是 SQLite。做法和 PostgreSQL 一样，业务代码只写一份 SQL（SQLite 的写法），翻译层改写，引擎执行。上层不按后端写两遍。

版本下限 8.0.31（要用 `json_table`、横向派生表、插入行别名、函数索引、`intersect` / `except`）。在 8.0.33 和 9.7.4 上验证过，流水线的机器自带 8.0，每次都跑。

## 1. 真库上确认过的限制（9.7.4，2026-12-26）

| 限制 | 对 omem 的影响 | 定下的做法 |
| --- | --- | --- |
| 没有 `returning` | 源码里 54 处 | 引擎在同一个事务里补，见第 4 节 |
| 没有条件索引 | 结构版本 331 有 144 个条件索引，其中 33 个唯一 | 唯一的改成函数索引 `((case when 条件 then 列 end))`，普通的索引全表。向量状态和空问法用筛选条件作索引首项 |
| `text` 列不能当键，联合键最长 3,072 字节 | 主键和唯一键大多是文本 | 见第 2 节“键” |
| 函数索引的结果不能是 `text` | 38 个取 JSON 字段的索引 | 外面套 `left(…,191)` 并写明排序规则，查询一侧翻译成同一个表达式才用得上 |
| 触发器不能改正在写的那张表 | 有几个触发器写自己的表 | 补列用 `before` 直接改 `new.列`，Mock 旧版本通过父键级联删除 |
| 外键级联删除不触发子表的触发器 | 靠触发器维护的派生数据会漏删 | 子表有删除触发器的，父表加 `before delete` 触发器显式删子行 |
| 建表改表会提交当前事务，不能回滚 | 初始化和升级做不到“要么全做要么不做” | 见第 5 节 |
| 同一条 `update` 里，后面的赋值看到前面改过的值 | `set a = b, b = a` 结果不同 | 翻译层检查，右边用到前面已赋值的列时改写，改写不了就报不支持 |
| 子查询不能读正在改的表（1093） | `update … where id in (select … 同一张表)` | 子查询外面再包一层派生表 |
| `is distinct from`、`limit -1`、`count(*) filter (…)` 不支持 | 几处 | `<=>`、`limit 18446744073709551615`、`case when` |
| 全文索引默认不收三个字符以下的词，还有一份英文停用词 | 中文按两字切词，会全部丢掉 | 写索引和查询时给每个词加固定前缀 `zz`，不用改服务器参数 |
| 递归默认最多 1,000 层，`group_concat` 默认最长 1,024 字节 | 会报错或悄悄截断 | 每条连接设会话参数 |

## 2. 表结构

- **连接的会话参数**用 `sql_mode='ANSI_QUOTES,PIPES_AS_CONCAT,NO_BACKSLASH_ESCAPES,STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION'`（不要 `ONLY_FULL_GROUP_BY`），字符集 `utf8mb4`、排序规则 `utf8mb4_0900_bin`（区分大小写，不补空格，按码点排，和 SQLite 一致），时区 `+00:00`，隔离级别读已提交，`cte_max_recursion_depth`、`group_concat_max_len` 调大。
- **库里只有一个 schema**，兼容函数不另放一个库，名字统一以 `omem_` 开头。
- **类型**按 `integer` → `bigint`、`real` → `double`、`blob` → `longblob` 转换。`text` 见“键”，不参与索引的一律 `longtext`。
- **JSON 列存 `longtext`**。`json` 类型会改成员顺序和空白，读回来和写进去的不一样。存文本和 SQLite 一致，JSON 函数照样能用。
- **rowid** 和 PostgreSQL 一样，用到隐含行号的表补一列 `rowid bigint not null auto_increment unique`。
- **外键**照搬，子表列和父表列的类型、长度、排序规则必须一致。
- **默认值**在 `longtext` 上写成表达式 `default ('{}')`。
- **`strftime` 之类的默认值**换成等价的表达式默认值，格式和 SQLite 逐字节一致（毫秒三位，末尾 `Z`）。

生成器从迁移完的 SQLite 空库读元数据，产出 `schema/mysql/`，不手写表清单。生成物提交进仓库，测试按字节核对有没有过期。

### 键

普通索引、唯一键、主键和外键中的文本列用 `varchar`，继承表的 `utf8mb4_0900_bin` 排序规则，索引取整列。子表的外键列跟父表列同宽。生成器按每字符 4 字节加长度标记核算每张表的 `varchar` 声明，合计超过 65,535 字节就报错。

| 字符上限 | 列数 | 选取依据 |
| --- | ---: | --- |
| 40 | 150 | 时间和日期，列名匹配 `(_at\|^at\|_day\|^day\|^date\|_until\|valid_to\|valid_from\|not_before)$` |
| 64 | 70 | 代码限定的状态、种类、权限范围和写入来源等，清单见下表 |
| 191 | 678 | 其余标识和业务键，包括 `id`、`channel`、`target`、`ref`、`key`、`slug`、`holder` 等 |

表中列数按 276 张业务表统计。辅助表 `omem_mock_revision_keys` 的外键 `set_id` 另占一列 `varchar(191)`。

`columns.json` 的 `maxLengths` 按列名给出字符上限。普通表的每一列都有一项，`null` 表示该列没有 `varchar` 长度限制。严格模式下写入超长值会报 1406。

| 64 字符的列 | 写入依据 |
| --- | --- |
| `status`、`state`、`visibility`、`outcome`、`area` | 流程状态、可见范围、模型调用结果和故障分类。登录的 `auth_states.state` 用 24 个随机字节编码 |
| `scope_kind`、`target_kind`、`source_kind` | 权限范围、采集和复盘目标、持续跟进来源 |
| 以下表的 `kind` 字段 | `distill_leads`、`distill_nominations`、`erasure_items`、`item_materials`、`learned_command_troubles`、`owner_choices`、`peer_grants`、`run_scope`、`runs`、`situation_marks`、`sources` 都有固定取值或登记清单 |
| `decision_plan_layers.scope`、`item_changes.type`、`material_decisions.result`、`uidesign_findings.level`、`card_interactions.purpose` | 决策范围、事项变化类型、采集结果、问题级别、卡片用途 |
| `model_sends.site`、`model_sends.lane`、`injection_renders.slot`、`outlet_deliveries.op` | 模型调用入口和优先级、注入位置、通知操作 |
| `peer_aliases.entity`、`stored_file_backfill.origin`、`stored_file_refs.origin` | 同步实体种类和附件来源表名 |

同名列里，`runs.lane` 存会话标识，`agent_hosts.slot` 存宿主槽位标识，`plugin_deliveries.entity` 拼接种类和 ID。通知出口 `outlet_deliveries.outlet` 由插件名和出口名组成。它们都用 191 字符。

**长文本例外**按下表保留 `longtext`。普通索引通常取前 191 个字符。空问法按 `asks` 的前两个字符定位，再核对完整数组。唯一键用 `cast(unhex(sha2(列,256)) as binary(32))` 比较全文，另建普通索引供查询。

| 列 | 保留长文本的理由 |
| --- | --- |
| `title`、`name`、`qname`、`to_name`、`from_qname`、`to_qname` | 标题、名称和代码符号由外部内容决定，限定名还包含作用域 |
| `dims`、`ai`、`roles`、`args`、`external_item_links.subjects`、`kv.value` | 维度、模型配置、角色、脚本参数、外部身份集合或任意配置值 |
| `uri`、`url`、`url_key`、`lark_doc_subscriptions.link`、`origin_key`、`source_key`、`resource` | 原始或规范化地址、来源组合键和凭据资源名 |
| `path`、`git_commit_cursors.branch`、`pulled_repositories.checkout` | 路径、分支名和检出目录由用户或仓库决定 |
| `mock_set_sites.host_pattern`、`mock_set_sites.path_prefix`、`uidesign_pairs.page`、`uidesign_pairs.root` | 站点匹配模式、路径、页面地址和 CSS 选择器 |
| `pages.asks`、`memories.asks` | 问法列表，回填按空数组筛选 |
| `search_uses.text`、`learned_command_troubles.pattern` | 最长 500 字的检索文本和最长 400 字的错误模式 |
| `search_rows.text` | 检索行可达 2,000 字，只有口径的名字按这一列找。`search_rows_name` 前面加 `part` 的前 8 个字符，代替部分索引的条件 |
| `operation_facts.op`、`outlet_deliveries.ref` | 命令操作键可达 300 字符，通知回执可达 500 字符 |
| `audit_events.target`、`remote_recordings.target`、`uidesign_checks.target` | 浏览器审计带网址路径，录制保存起始地址，界面检查还会拼入场景名 |
| `pair_notes.ref`、`capture_settings.target`、`owner_choices.target` | 提醒引用带空间和页面路径，采集设置和选择记录接受 200 字符的目标 |
| `platform_watches.target`、`item_provider_targets.target`、`external_item_links.external_key` | 平台订阅、事项来源和外部单号都接受 500 字符 |
| `flow_objects.key`、`plugin_hook_deliveries.key` | 流程对象的键可达 4,000 字符，回调幂等键可达 256 字节 |
| `plugin_records.key`、`plugin_records.id` | 插件记录的键可达 200 字符，记录 ID 还会拼入插件、用户和集合 |

基线声明的 504 个普通索引中，66 个在 57 个长文本列上取前缀。`runs.ai` 和 `runs.roles` 存长文本，位于 `runs_insights` 裁掉的尾部。

具体是哪些以 `test/kernel/db/mysql/sql-mysql-check.test.ts` 里的清单为准，多一个测试就红。

联合普通索引按原次序保留能装进 3,072 字节、16 项以内的连续左侧列，装不下的从后面去掉。会碰到的是 `runs_insights`、`script_checks_series`、`sources_uri_browser`、`sources_doc_lookup` 和 `sources_page_url`。

联合唯一键保留全部列，超宽时从右往左把文本项换成 32 字节摘要。涉及 `credential_run_grants`、`model_sends` 和 `material_decisions`。InnoDB 主键只能用列，含摘要的逻辑主键改用唯一索引。`search_seen.ref` 沿用可空唯一键。

按时间取最近几条：空间里的材料走 `sources_recent_in_space`，运行走 `runs_insights` 的首列 `created_at`，运行事件走 `run_id,seq`，都不排序、不整表扫描。

JSON 取值的索引统一转成 191 个字符。查询要写同一个表达式才用得上，值可能更长，所以还要带上原来的条件。

### M1 做完了什么、怎么跑

把 `mysqld`、`mysql`、`mysqladmin` 所在目录加入 PATH，或把 `OMEM_MYSQL_BIN` 指向这个目录。

| 命令 | 用途 |
| --- | --- |
| `node scripts/sql-mysql-schema.ts` | 从空库生成 `baseline.sql`、`columns.json`、`triggers.sql`。加 `--check` 时只逐字节核对 |
| `node scripts/sql-mysql-check.ts` | 在 127.0.0.1 的随机端口起临时库，依次安装 `compat.sql`、基线和触发器，打印版本和触发器数，退出时删除实例 |
| `npx vitest run test/kernel/db/mysql` | 核对 276 张普通表、3,032 列、766 个 SQLite 索引、85 个外键、49 条检查约束和 6 个视图。找不到 MySQL 时检查生成文件和纯翻译结果 |

Windows 把初始化后的空库放在系统临时目录的 `omem-mysql-template-*` 下。每次复制到实例目录，启动前生成随机密码。退出信号由启动脚本处理，父进程被强杀时由独立的看门狗停库并删除实例。

`columns.json` 按表列出逻辑主键 `primaryKey`、唯一索引 `uniqueIndexes` 的原列或表达式、条件和实际索引项。`triggers` 记录事件，`referencedBy` 记录引用表和删除动作，`addedRowid` 标出补了行号的 245 张表。InnoDB 还会给缺少左前缀索引的外键建索引。

MySQL 9.7.4 在 `longtext` 表达式默认值生效前计算 JSON 索引，空串会触发 3141。索引先用 `nullif(列,'')` 处理这一步，空对象和空数组上取字段的结果都是 NULL。附件视图用 `omem_file_name` 和 `omem_json_part` 保留对象成员顺序。

### 触发器和级联删除

77 个 SQLite 触发器对应 77 个 MySQL 触发器，另有 4 个辅助触发器。同表同一时机按 SQLite 的创建逆序写 `follows`。SQLite 关闭 `recursive_triggers` 时，当前触发器执行期间仍可触发别的触发器。MySQL 的补列操作直接改 `NEW`，跨表写入照常触发。

| 父表 | 显式删除的子表 | 子表触发器维护的记录 |
| --- | --- | --- |
| `sources` | `chunks` | 向量日志 |
| `conversations` | `messages` | 消息附件引用 |
| `runs` | `run_events` | 运行附件引用 |

生成器从有删除触发器的子表沿级联外键逐层找父表，每张父表生成一个 `before delete`。Mock 版本裁剪要删同表旧行。MySQL 专用的 `omem_mock_revision_keys` 只存集 ID 和版本号。插入快照前登记父键，插入后删掉比最高版本小至少 50 的父键，外键级联删除对应快照。

触发器用 `old`、`new` 判断列值变化。显式写回相同值时，按第 3 节的名单决定是否执行。

## 3. 翻译

### 查询与结果

`translate(sql, "mysql", context)` 读 `schema/mysql/columns.json`。两种后端共用词法、列来源、星号展开、输出列名和表达式边界。调用方先检查 `unsupported`，有条目就停下。

| 位置 | 译法 |
| --- | --- |
| 参数 | `mysql.slots` 按译文里的问号顺序给出 `parameters` 从 1 开始的位置。`{json:n}` 先对第 n 个绑定值做 JSON 编码，保留数字和字符串的区别 |
| 结果 | `columns` 是输出列名。`json` 列解析一次，布尔变成 1 或 0，数组和对象压成紧凑文本。`compact` 列把 JSON 整体压成文本 |
| JSON | 标量比较区分数字、文本和 NULL，判真用数字前缀。`json_each` 用 `json_table` 按序号展开数组，按键取对象成员 |
| JSON 索引 | 生成器和查询共用 `jsonIndexValue`。`left(取值,191)` 与参数前 191 字符比较，再比较完整值。写成 `cast(... as char(191))` 两个版本都会扫全表。`nullif` 里的空串要写 `_utf8mb4''`，否则 8.0 用不上索引 |
| 文本 | `LIKE`、`NOCASE` 只折叠 ASCII 大写字母，`GLOB` 译成区分大小写的正则。`length` 计字符，`substr` 换算起点和负长度，`||` 由会话模式处理 |
| 数字和日期 | 整数除法用 `div`，多参数极值用 `greatest` 和 `least`，按 UTC 计算秒数、儒略日和三位毫秒 |
| 查询 | 展开 `filter` 和 NULL 排序，递归文本种子扩大长度，`cross join` 固定次序。`rowid` 按表取别名，表目录从 `information_schema` 读取 |

### 写入与返回行

`mysql.write` 只在写入时出现。每条语句单独给出 `sql` 和 `slots`，主语句用顶层 `sql` 和 `mysql.slots`。所有步骤在同一连接、同一写事务内执行。引擎沿用第 4 节的写锁，先占锁再检查冲突条件。

1. 先执行可选的 `before`。用途为 `skip` 时，有行就跳过写入并返回空结果和 0。用途为 `keys` 或 `rows` 时，锁定匹配行，收集 `__key`，用 JSON 数组绑定后续的 `"keys"` 槽。`rows` 还要保存去掉 `__key` 的结果供删除返回。
2. 有 `setup` 就执行它，接着执行主语句，读取 OK 包，最后在 `finally` 执行配套的 `cleanup`。遇到 `ignore` 所列错误时返回空结果和 0，其余错误回滚并上报。
3. 有 `after` 就用它的行作返回值。更新按锁定的键读取，插入按指定主键、冲突目标或 `last_insert_id()` 读取。普通查询直接返回主语句的行。

| 写法 | 做法 |
| --- | --- |
| 冲突更新 | `as _incoming on duplicate key update` 引用新值。按旧值依赖重排赋值。多唯一键时首项先比较冲突目标，错键用非法 JSON 让语句失败，9.7.4 返回 3141。带条件的先锁定该键上条件为假的行 |
| 忽略 | 来源是查询时可能有多行，写成 `on duplicate key update 键=自己`，逐行跳过冲突的，空值和检查约束不过时报错。单行 `or ignore` 只接收 1062、1048、1364、3819。无目标的 `do nothing` 只接收 1062。指定目标且有多个唯一键时先查该键。外键和截断错误照常上报 |
| 替换 | 使用原生 `replace` 删除冲突行再插入，保留多个唯一键和外键动作。来源查询带 `from` 时可能有多行，数不出写了几行，拒绝。目标表有删除触发器时也拒绝，SQLite 默认关闭递归触发器，MySQL 会多执行一次删除动作 |
| 更新和删除 | `update … from` 译成连接更新。目标表子查询加派生表和行数上限，阻止优化器合并。带 `limit` 的 `in` 再套一层。删除保留前面的 CTE |
| 拒绝 | 虚表、循环引用旧值、需要逐行判断冲突的多行 VALUES、无目标冲突更新、多路径取值和未覆盖的日期格式返回 `unsupported` |

静态调用中有 232 处 `on conflict`，其中 212 处直接更新、6 处带条件更新、14 处忽略。另有 50 处 `insert or ignore`、1 处 `update or ignore` 和 27 处 `insert or replace`。

### changes

9.7.4 关闭 `FOUND_ROWS` 后，原值更新返回影响 0 行，`info` 是 `Rows matched: 1 Changed: 0`。单行冲突更新改值返回 2，同值返回 0，两者都没有匹配行信息。三行插入里两行新增、一行同值冲突时，`Records: 3 Duplicates: 0`。因此写入计划按语句选计数方法。

| `write.changes` | 数值 |
| --- | --- |
| `affected` | 普通插入、删除取影响行数 |
| `matched` | 更新取 OK 包 `info` 里的 `Rows matched` |
| `locked` | 更新或删除带返回列，取锁定行数 |
| `one` | 单行冲突更新成功计 1，包括同值更新 |
| `replace` | 单行替换有写入计 1，来源查询为空计 0 |

### 同值更新与返回列

13 个 `update of` 触发器分三组。按列名触发的 5 个由生成器写入 `columns.json` 的 `updateOf`。计划的 `setup` 设置会话变量 `@omem_update_of`，`cleanup` 清空它。

| 显式写回原值时 | 触发器 |
| --- | --- |
| 仍要写变更日志 | `change_memory_update`、`change_page_update`、`change_source_update` |
| 仍要写向量日志或回收授权 | `vector_log_update`、`credential_grant_end` |
| 自身条件要求值发生变化 | `code_task_reassigned`、`situation_item_change_added`、`sources_attention_timestamp` |
| 重建相同引用或关联，保留原结果 | `file_refs_lark_messages_update`、`file_refs_messages_update`、`file_refs_run_events_update`、`file_refs_sources_update`、`mock_sites_update` |

SQLite 的 `returning` 先于 AFTER 补列，MySQL 读回的是 BEFORE 补列后的值。受影响的列是同步表的 `sync_key`、`sync_updated_at`、`pages.created_at` 和 `sources.attention_at`。现有 7 处业务返回列都避开了这些列。6 处是更新，另 1 处按冲突目标读回提供方的 ID。

### 核对范围

清点到 6,371 处静态 SQL，其中 6,171 处进入主库翻译测试。算上锁行、会话变量和读回步骤，真库预编译 6,311 条。MySQL 的 `prepare` 拒绝 `start transaction`，4 处事务起点直接执行后回滚。其余 200 处不检查，分五类。数量是 2026-12-26 的，会随代码变。

| 数量 | 所在位置和用途 |
| ---: | --- |
| 89 | 本机 SQLite 文件操作，包括独立凭据库、文件统计、附库拉取、临时表和评测副本。其余 104 处文件模块里的普通语句也参加预编译 |
| 45 | 列名、赋值列表、条件等拼接片段，按录制中的完整语句检查 |
| 38 | SQLite 开库和历史迁移，MySQL 直接安装生成的最终结构 |
| 16 | PostgreSQL 检索扩展和专用语法 |
| 12 | SQLite 导入、工作线程设置和 PostgreSQL 驱动检查 |

`node scripts/sql-mysql-diff.ts` 使用 PostgreSQL 的录制器和默认测试，也可在命令行传入同一批测试文件。先导入段末快照比读查询，再安装触发器，从段首按调用顺序重放。差异按 SQL 指纹、列和成因列在 `scripts/sql-mysql-known.json`，单独计数。同步键、时间戳、自增编号、跨连接写入和 SQLite 专用目录会造成差异。

### 大表计划

16 张大表各放 400 行，沿用 `sql-plan-guard.ts` 里 SQLite 走索引的查询，逐条看 MySQL 有没有能用的索引。优化器最后选不选它随抽样统计变，不在测试里核对。12 张有时间列的表都能按时间取最近 10 行。没有索引能用的是下面四处。

| 表 | 调用点 | 原因 |
| --- | --- | --- |
| `sources` | knowledgeOrigin | 取最近 500 篇再按前缀归类，按时间索引读 |
| `sources` | workFileHeld | `like` 要先折叠大小写，用不上 `uri` 的前缀索引 |
| `run_artifacts` | readSandboxAssets | 先按 `sha` 汇总整张表再筛 |
| `runs` | backfillCodeFollow | 按状态筛，SQLite 用条件索引。启动时补一次 |

条件要写成 MySQL 认得出的形状才用得上索引。数字列和参数比大小译成 `列 > ? and 参数是数字`，外面套 `if` 就只能扫全表。`length(…)` 和参数比较时参数转成整数。

倒着读索引时，两头相等的一段（`列 >= ? and 列 <= ?`）要写成等值。8.0.35 起的版本对这种写法会给出正着读的结果（Bug #119198），8.4.11 和 9.7.2 才修好。

## 4. 引擎

`MysqlDriver` 用纯 JS 驱动 `mysql2`，和 PostgreSQL 共用 `Connection` 的排队、期限和事务处理。服务用一条连接串行写入，`Readers` 分配读连接。扫描独占连接，每批最多 256 行，读完的留一条给下一次用。调用方提前结束时关闭套接字。

- 参数通过 `execute` 绑定。整数显式传 `BIGINT`，小数传 `DOUBLE`。每条连接最多缓存 256 个预编译语句，淘汰时 mysql2 向服务器发 `COM_STMT_CLOSE`。
- `immediate` 事务先用 `select … for update` 锁住 `omem_writer` 的一行，最多等 5 秒。`deferred` 跳过这一步。多步写入在已有事务里执行，单独调用时由引擎开事务。
- 计数用第 3 节的五种办法。冲突更新、跳过和忽略保留上一次插入的行号。锁定和读回多行时都按行号排序。来源查询可能有多行的 `insert … select … returning` 会报错。
- `bigint` 超出安全整数范围报错，`decimal` 读成 number。日期按文本读取，二进制列读成 `Uint8Array`。
- 锁等待超时报 `timeout`，死锁报 `deadlock`，上层都当“数据库忙”处理，会重试。死锁时 MySQL 已经撤销整个事务，所以连接随即断开：后面的语句报错，不会变成一条条单独提交。
- 超过连接期限就断开，服务器上的查询用 `max_execution_time` 限在期限之后一秒。空闲太久（MySQL 默认 8 小时）被服务器断开的，用之前先重开，调用方不会收到错误。事务中断线后，后面的语句报 `disconnected`，提交时断线报 `unknown-result`。诊断里的数据库耗时分排队和执行两项。

## 5. 初始化和升级

在 `database.backend` 选 `mysql`，连接参数放在 `database.mysql`。用 `omem setup database --install-driver` 按 `drivers/mysql/package-lock.json` 安装到数据目录。

| 命令 | 做法 |
| --- | --- |
| `--check` | 核对 MySQL 版本、结构版本、表、视图和兼容函数。版本至少 8.0.31。安装账号需要 `CREATE ROUTINE` 和 `TRIGGER`，经角色授权的不检查。开着二进制日志且账号没有 `SUPER` 时，请管理员开启 `log_bin_trust_function_creators` |
| `--init` | 空库先建 `omem_schema_progress`，再按顺序执行 `compat.sql`、`baseline.sql`、全文表和索引、搬入进度表、`triggers.sql` 和初始数据。每条先登记步骤和要建的对象再执行，恰好在中间被强杀也认得出是自己建的。重跑前先查整个库，有外来对象就停下。其余情况逆序清理已登记对象，再从头安装 |
| `--import-sqlite [文件]` | 停服务后搬入空库。默认读数据目录的 `omem.db`。中断后原命令续跑，`--restart` 清掉未完成的搬入，从头再搬。核对和建索引都完成后，`--switch` 才改配置 |
| `--migrate` | 先检查全部待执行脚本，再按核心、模块依赖顺序逐版升级。每版按语句记录进度，全部完成才更新该版本 |

核心脚本在 `schema/mysql/migrations/<编号>-<名字>.sql`。模块脚本在 `schema/mysql/modules/<模块>/<四位版本>.sql`，例如 `modules/demo/0001.sql`。现在没有模块自带迁移。即使核心已升级，仍检查每个模块。模块关闭也保留结构。

`omem_schema_progress` 用模块、版本、步骤共同定位，旧表的进度全归核心。重跑从该版本下一条没有登记的语句开始。MySQL 的 DDL 会单独提交，若进程在改表成功后、登记进度之前退出，需要先核对现场。

安装结束时在同一事务里写入 `omem_schema_version` 并清除初始化记录。服务启动只读服务器、主库和模块的版本。升级脚本中函数和触发器的语句分隔符沿用 `delimiter //`。

在 `test/kernel/db/mysql` 运行真库测试时，先找 `OMEM_MYSQL_BIN`，再找 PATH。测试用临时目录安装驱动，也可把 `OMEM_MYSQL_DRIVER_DIR` 指向装好的测试驱动。和 PostgreSQL 一起测时，`OMEM_SQL_DRIVER_DIR` 指向 PostgreSQL 驱动。

### 从 SQLite 搬入

1. `import-sqlite.ts` 负责读源库、分批、核对和报告。`import-mysql.ts` 在空库先建表和索引，逐列检查 UTF-8、字符数和 JSON。错误一次列出表、列和行号。已用 `--init` 建好的空库会先卸下 omem 的触发器。建库时写入的模块结构版本（`omem_module_versions`）留着，不从源库搬，两边版本不同就拒绝。
2. 搬入会话设置 `foreign_key_checks=0`。每批数据和 `omem_import_progress` 的游标一起提交。自增值接着源库的计数走。补齐模拟数据的修订键后恢复外键检查，逐表数行、抽样比对，逐个外键查孤行。
3. 核对通过后建触发器，最后按材料片段、检索行分批建全文索引。索引也能按游标续跑。全部完成后写结构版本，清空搬入进度。报告在数据目录的 `mysql-import-report.json`。

### 全文和向量检索

公开 T2 子集共 17,086 个片段、400 问。按 `eval-text-index-bm25.ts` 的口径去重计分。MySQL 9.7.4 上原生排序低于 66 分，取前 200 条用 BM25 重排达到 68.76 分，采用这一种排序。

| 排序 | nDCG@10 | Recall@50 | 平均 ms | P95 ms | 索引 MiB | 写入片段/秒 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| SQLite FTS5 | 69.01 | 78.17 | 20.86 | 33.96 | 54.2 | 1,039 |
| InnoDB FULLTEXT | 56.95 | 72.41 | 11.86 | 29.46 | 557.6 | 847 |
| FULLTEXT 前 200 条 + BM25 | 68.76 | 76.90 | 45.03 | 87.54 | 727.6 | 158 |

写入每批 200 条。SQLite 按 dbstat 计，MySQL 算上 InnoDB 辅助文件。原生查询只取编号和分数，重排测了含过滤和读原文的完整查询。另用 30 万个短片段查全部命中的“常见”，耗时 2.63 秒，语句内存峰值 290.4 MiB。`innodb_ft_result_cache_limit` 为默认 2,000,000,000 字节。

索引约是 SQLite 的 13 倍，平均一个片段 43 KB，写入也只有它的 15% 左右。按这个比例，30 万个片段的索引约 12 GB，搬入时建索引要半小时以上，搬之前先留够磁盘。

- 标题和正文各建一个 FULLTEXT。词加 `zz`，特殊字符转成下划线包围的十六进制码点，连前缀最多 84 个字符。先过滤空间和可见范围，再截取候选，要的条数超过 200 时按要的条数取。标题的权重都是 4。全文查询不经翻译，材料编号的列表都用 `json_table` 展开。限定条目的那句查询按 SQLite 写，先译过去查出编号，再当一份列表带进来。`text_df` 按种类和词记文档数，空词行记总篇数和总词数。
- InnoDB 提交后才能查到新词。检查了全文查询入口，未发现同一事务内依赖刚写入的全文结果的调用。记忆和页面的重复检查都在写入前。
- 服务里直接查全文的几处（写入前查重、对话复盘等）走读连接，不挡正在排队的写入。
- 检索进程使用只读会话，按剩余时间设置 `max_execution_time`。向量按原字节读回，在进程内算相似度。没有向量模型时只查全文。

### 用 MySQL 跑应用测试

设置 `OMEM_TEST_DATABASE=mysql` 后运行 Vitest。例如在仓库根目录运行下面的命令。

```bash
OMEM_TEST_DATABASE=mysql pnpm exec vitest run test/kernel/db/db-entry-transactions.test.ts test/kernel/runs/run-trigger.test.ts
```

- 每次运行启动一个临时 MySQL 实例，只监听本机。各测试进程共用实例，结束后停库并删除目录。测试进程和它启动的服务都从 `OMEM_SQL_DRIVER_DIR` 读取本次的 mysql2 驱动。
- `testApp()`、`openHome()`、`readyHome()` 给每个新目录分一个库。同一用例里重开该目录仍读原库。用例结束后库回到进程内的池子，文件顶层和 `beforeAll` 打开的库保留到进程结束。
- 进程用管理连接的 `get_lock` 占库，退出时自动释放。下次取库先比对表、列、索引、约束、触发器、函数和视图。结构变了就重建。结构相同就关闭外键检查，只清有行的表，恢复自增起点和 `--init` 写入的行。
- 复用测试库时清空全文表并重建 InnoDB 的全文索引。检索的 5 秒从读取进程就绪起算，首次加载模块的时间不算在内。
- 需要 SQLite 对照时用 `sqliteTestApp()`。只测 SQLite 文件的用例用 `sqliteOnly("原因")` 标明依赖。依赖真实 PostgreSQL 集群的用例留给 PostgreSQL 运行。

在 Actions 手动运行 `database-suite`，选 `mysql` 或 `postgres`，八片各用运行机自带的 MySQL 8.0 或 PostgreSQL 16，每片 4 个进程，限时 60 分钟。各片独立报告失败用例。

测试里查库也走 `src/core/db.ts` 的入口。直接调 `app.db.prepare` 只在 SQLite 上有效。

### 应用测试里的差异

- 检索统计按时间和用户筛选日志，再把相同的结果列表合成一份。MySQL 用 `JSON_TABLE` 直接读取引用，一份列表只展开一次。
- 重建分块时自增编号会变化。恢复测试按材料编号和段序对照内容，词频按词汇总。分享测试逐列核对原文和各库的检索索引。
- 浏览器地址的范围索引与查询都只折叠 ASCII 大写字母。前 191 个字符相同时继续比较完整地址。续轮查询先用函数索引排除缺少关联字段的运行，再按完整编号连接。
- 8.0.33 重复执行含递归查询的聚合语句时，内层计数可能在第二次变成零。待交付调研先单独计数，再汇总活跃任务。
- 8.0 和 9.7 的 `EXPLAIN` 默认格式不同。测试指定表格格式，用 `possible_keys` 核对小样本的候选索引，用 `key` 核对实际选用的索引。待写入向量的片段分布在不同空间，测试核对查询选用了 `chunks_unembedded`。
- MySQL 直接转整数会四舍五入。整段除法取整用 `DIV`，按天统计在午夜前一毫秒仍算当天。结对统计按行号找中间的一行或两行。
- MySQL 的预编译协议拒绝部分事务语句。显式开始、提交和回滚使用驱动的事务操作。系统目录查询保留联合结果再按转义模式过滤。
- MySQL 8.0 在触发器里按行号查联合视图，批量导入时会反复扫描材料表。新建库的触发器直接从当前行提取附件和原文件。消息更新时先清掉旧引用，资源列表为空时省去附件视图查询。
- 关联查询再用 `json_each` 展开字段时，先执行左边的关联条件。同一张键值表里，只有选中的行需要按 JSON 读取。
- JSON 构造结果和普通文本合并时，MySQL 用文本列的 utf8mb4_0900_bin 排序规则。数组或对象嵌进另一层 JSON 时保留原类型。
- 长聊天分词后可能超过 MySQL 默认的 64 MiB 报文上限。全文索引写入按 500 行和词串 8 MiB 拆批，单行独立写入时仍受服务器上限约束。
- MySQL 序列化 JSON 会重排键，在分隔符旁加空格，算出的整数也可能带 `.0`。AI 规则提议按固定键序计算版本。更新文本列时去掉分隔符旁的空白，保留字符串里的空白；超过 10 万字符的原样写入，去空白的正则在更长的字符串上会超过 MySQL 的步数上限。读取带默认值的字段时区分数字、字符串和布尔值。
- SQLite 用 `[#-1]` 取数组末项，MySQL 用 `[last]`。翻译时只替换路径里的下标，写进字段的同名文字原样保留。

## 6. 分几件做

| 件 | 内容 | 依赖 |
| --- | --- | --- |
| M1 | 临时 MySQL 的起停、表结构和触发器的生成器、`schema/mysql/` | 无 |
| M2 | 已完成（2026-12-26）。读写翻译、静态预编译、录制重放和大表计划见第 3 节 | M1 |
| M3 | 已完成（2026-12-26）。引擎、连接设置、`omem setup database` 的安装、检查、初始化、升级 | PostgreSQL 异步化、M1 |
| M4 | 已完成（2026-12-26）。全文检索、向量读取、从 SQLite 搬入，应用测试接入 MySQL 夹具，整套由手动工作流分八片运行 | M2、M3 |
