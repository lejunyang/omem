# 把 SQLite 库搬进 PostgreSQL

已经在用 SQLite 的数据目录，要换成 PostgreSQL 时，用 `omem setup database --import-sqlite` 把 `omem.db` 整库搬进一个刚初始化的 PostgreSQL 库，搬完逐表核对，核对通过才让服务用它。SQLite 文件只读打开，不改、不删。

搬入和核对在 `src/kernel/db/sql-driver/import-sqlite.ts`，PostgreSQL 操作在同目录的 `import-postgres.ts`。命令入口在 `src/app/setup/database.ts` 的 `setupDatabaseSection`，测试在 `test/kernel/db/postgres-import.test.ts`。驱动、配置和初始化见 [PostgreSQL 驱动与服务入口](postgres-driver.md)。

## 1. 怎么搬

```bash
omem service stop                                     # 搬的时候服务不能在跑
omem setup database --backend postgres --install-driver --check   # 装驱动、填好连接（或交互的 omem setup database）
omem setup database --init                            # 在空库里装表
omem setup database --import-sqlite                   # 搬数据目录的 omem.db 并核对
omem setup database --import-sqlite <文件> --switch    # 搬别的文件；核对通过后把 database.backend 改成 postgres
```

| 选项 | 作用 |
| --- | --- |
| `--import-sqlite [文件]` | 源文件，默认数据目录的 `omem.db` |
| `--restart` | 上次没搬完、又不想接着搬时：清掉已搬的内容从头搬 |
| `--switch` | 核对通过后把 `config.json` 的 `database.backend` 改成 `postgres`；不加就只提示怎么改 |

连接设置读 `config.json` 的 `database.postgres`（密码照旧来自环境变量或 `secrets/postgres.json`），不管 `database.backend` 现在选的是什么，所以可以先搬、核对完再切换。

## 2. 前提（不满足就拒绝，什么都不写）

| 检查 | 不满足时 |
| --- | --- |
| 数据目录配置的端口上没有 omem 服务应答（`/api/diag`，和设备配对时判断服务在不在跑的办法相同） | 让先 `omem service stop` |
| 源文件的结构版本（`pragma user_version`）等于这一版 omem 的 `SCHEMA_VERSION` | 低于第 296 版的库先用提交 `dbece9793` 打开一次，升到 296。仍低于当前版本时，用这一版 omem 打开 SQLite 库完成升级。源文件版本更高时先升级 omem |
| 目标库是这一版的结构版本，只有 `--init` 写入的三行种子数据（本人账号和两条 kv） | 让换一个新 `--init` 的库 |
| 目标库没有别的连接 | 让停掉连着它的服务或程序 |
| 两边的表和列对得上 | 列出对不上的列，一行不搬 |

逐表比列：源有、目标没有的列会丢数据，拒绝；目标有、源没有的列，能为空或有默认值的用默认值并在报告里列出，不能为空又没有默认值的拒绝。没有对应表的照下面处理，都写进报告：

- **跳过**：`sqlite_*`、SQLite 的全文索引虚拟表和它们的影子表（PostgreSQL 另建全文索引）、视图（基线里有同名视图）。源里有行、目标里却没有的普通表算对不上，拒绝。
- **模块的结构版本**（`omem_module_versions`）：记的是目标库自己的结构，初始化时已经写好，留着不动，不算“已有数据”，也不从源搬。源文件里各模块的版本要和这一版 omem 相同，否则拒绝，先用这一版打开一次 SQLite 让它升级。
- **目标独有**：版本表、`text_index_state`、全文索引表，不从源搬。
- **基线给的隐藏 `rowid` 列**（没有整数主键的表）：搬 SQLite 的 rowid 进去，应用里按 rowid 的读写照常成立。

## 3. 搬的过程

- **顺序和分批**：表按外键依赖排序（被引用的先搬）。每张表按 rowid（WITHOUT ROWID 表按主键）分页读，一批默认从 1,000 行起，按每批约 8 MB 自动放大或缩小。读下一批和 PostgreSQL 写这一批同时进行。
- **写入**：用驱动目录里的 `pg` 异步客户端，每批一条 `insert … select * from unnest($1::类型[], …)`。目标列的类型每次从 `information_schema` 现查，不写死哪列是 text、哪列是 jsonb。
- **触发器**：会话设 `session_replication_role = replica`，PostgreSQL 的触发器（`vector_log`、`change_log`、`stored_file_refs`、同步键、`ask_vectors` 等派生行，以及外键检查）这次都不触发。这些派生表在 SQLite 里已经由同一套触发器写好了，全部直接从源复制，不重算。
- **账号设不了 replica 时**（不是超级用户，也没有 `GRANT SET ON PARAMETER session_replication_role`）：改为对每张表 `alter table … disable trigger user`，搬完再打开。这时外键仍检查，靠外键顺序保证；外键成环或源里本来就有悬空引用会写不进去，报出哪张表。账号要是表的属主（`--init` 建的表本来就是）。
- **整数**：超出 JS 安全范围的整数按文本取出再写，不丢精度。

### 值的转换

| 源里的值 | 目标列 | 处理 |
| --- | --- | --- |
| 文本、整数、实数 | 同类 | 照原样 |
| BLOB | `bytea` | 按字节 |
| 文本里的 NUL 字符 | 文本类 | PostgreSQL 的文本存不了 NUL：去掉，按表和列计数 |
| BLOB | 文本类 | 按 UTF-8 转成文字，计数 |
| 合法 JSON | `json` / `jsonb` | 照原样 |
| JSON 里转义的 NUL（`\u0000`）或单个代理字符（`\ud800`） | `jsonb`，以及被 JSON 表达式索引读的文本列 | 去掉 NUL 转义、代理字符换成 U+FFFD，其余原样，计数（`jsonEscape`）；`json` 列保留 NUL 转义 |
| 根本不是 JSON | `json` / `jsonb` | 存成这段原文的 JSON 字符串（`"原文"`），计数（`invalidJson`）并在报告里列出表和列 |
| 别的写不进的值（比如整数列里的文字） | 任意 | 停下，报出表、这一行的 rowid 或主键、列名和 PostgreSQL 的类型；不跳过行 |
| 每列单独都能转，但整行被拒（表达式索引、约束、触发器） | 任意 | 停下，逐行重试找出是哪一行，报出它的 rowid 或主键和 PostgreSQL 的错误 |

**被 JSON 表达式索引读的文本列**：基线里有约 40 个索引建在 `omem_compat.json_extract(列, …)` 这类表达式上，PostgreSQL 每写一行都把这一列转成 jsonb 算索引值。SQLite 的 JSON 函数接受 `\u0000`，jsonb 不接受，这样的行在 PostgreSQL 上整行写不进（实测 `run_events.data` 就有）。导入时从目标库的索引定义里找出这些列（表达式里提到 json 的索引读到的列），只对它们做上表那种最小改动。服务在 PostgreSQL 上写这样的行同样会失败，这是产品写入的问题，不在导入里解决。

非法 JSON 存成 JSON 字符串的理由：不丢原文（解析出来就是原来的文本），整行照样搬，非空约束也成立；直接丢掉或写 NULL 都会悄悄丢数据，整批失败又会让一个坏值卡住整个搬家。“PostgreSQL 认的 JSON”指：`JSON.parse` 能解析；转义的单个代理字符（`\ud800`）两种类型都不认；`\u0000` jsonb 不认。

## 4. 续跑

选的是“从断点接着”。每一批和它所在表的游标、累计行数、计数在同一条语句里提交（`with ins as (insert …) update omem_import_progress …`），断电、断线、Ctrl-C 最多丢掉还没提交的那一批，再运行同一条命令就从最后提交的游标接着读。18 GB 的库搬一次要很久，整库清空重来代价太大，所以没选它；要从头来用 `--restart`。

- **Ctrl-C**：写完手上这一批就停，报告里是 `stopped`；再按一次才强行退出（也能续）。
- **搬到一半时库的状态**：`omem_import_progress` 表在，版本表里那一行先移进它的 `@meta` 记录。服务、`--migrate`、`--init` 都认得这个状态（`readSchemaState` 返回 `importing`），拒绝并提示接着搬。
- **源文件变了**：记下了源文件的大小、修改时间和 WAL 的大小，续跑时不一样就拒绝，提示用 `--restart`。搬的过程中用 `pragma data_version` 看有没有别的连接写过源文件，写过就不进核对。
- **`--restart`**：清空所有要搬的表（`truncate`），游标归零，从头搬。

## 5. 搬完以后

依次做这几步，每步都记在报告的 `phases` 里：

1. **序列**：每个 identity 列的序列推到“已有最大值”和“SQLite 的 AUTOINCREMENT 计数（`sqlite_sequence`）”中较大的那个之后，下一次默认分配一定大于已有的行号，也不会重用 SQLite 删掉过的 id（写契约二）。
2. **ANALYZE**：整个库更新一次统计，免得刚装进去的大表用错计划。
3. **核对**：每张表比行数；每张表抽查默认 200 行（rowid 表在 rowid 范围上均匀取点，WITHOUT ROWID 表取主键两头），按主键（或隐藏 rowid）到 PostgreSQL 取回，逐列比较：JSON 按解析后的值比，`bytea` 按字节，数字按数值，其余按文本。比较的是“转换后应写进去的值”，所以按上表转换过的值也在核对范围里。不通过就报错退出，库保持“没搬完”，配置不动。
4. **收尾**（一个事务）：版本行写回（和 `--init` 时同一个版本和基线摘要），`omem_import_progress` 删掉，触发器停用过的打开。
5. **全文索引**：复制过来的表里没有 PostgreSQL 的全文索引行。收尾时把 `text_index_state` 设成“从头建”（`active` 空、`building` 为 `--init` 选的排序），再用服务自己的协调器（`PostgresTextSwitch.step`，四类材料按游标分批）建完。中途停下也没关系：游标在 `text_index_state` 里，服务启动后在后台接着建，建完之前全文查询返回空（服务首次建索引时的规则）。Wiki 页面的正文从数据目录的页面文件读，没有文件的页面不进索引，和 SQLite 上重建时一样。
6. **报告**：终端打印汇总，完整报告写在数据目录的 `postgres-import-report.json`（每张表的行数、耗时、字节、转换计数、抽查数、差异数，跳过的表和列，各阶段耗时）。报告里没有表里的值。
7. **切换**：加了 `--switch` 就把 `database.backend` 改成 `postgres`；没加只提示 `omem setup database --backend postgres --check`。SQLite 文件留着，要退回去把 `backend` 改回 `sqlite` 即可（之后在 PostgreSQL 上写的内容不会回到 SQLite）。

**向量**：`chunks.embedding` 照字节搬，`vector_log` 连同序号一起复制。数据目录的 `cache/vectors` 快照不动：检索读进程打开空间时照旧读快照，再按快照记下的日志位置重放 `vector_log`，并用行数和抽样核对快照；序号和向量都和 SQLite 里一样，快照照常可用，对不上时它自己整空间重读。

## 6. 已知限制

- 搬入时先停服务。目标为 MySQL 时见 [MySQL 搬入步骤](mysql.md#从-sqlite-搬入)。
- rowid 超出 JS 安全整数范围（±2^53）的表搬不了（应用里没有这样的表）。
- 抽查不是全量比较；行数是全量比的。
- 文本里的 NUL 去掉以后，和 SQLite 里的原文不再相同（只在报告里计数）。
- 设不了 `session_replication_role` 的账号走停用触发器的办法，要求账号是表的属主；外键成环时会失败。
- 全文索引在大库上要建很久（实测 bm25 一个多小时还在片段那一类），建完之前全文查询为空，向量检索不受影响；bm25 遇到超长的词会失败（见实测）。

## 7. 实测（2026-12-11，Windows 本机，PostgreSQL 16.16）

常驻服务器一份 18.4 GB 的备份库（只读打开，向量已去掉），搬进本机临时集群（`fsync` 开，`shared_buffers` 1 GB，`max_wal_size` 8 GB；导入会话自己关 `synchronous_commit`）。备份库是 274 版、这一版是 278 版：测量脚本放宽了源版本检查，后加的 3 张表在目标里留空，1 个后加的列用默认值。

| 阶段 | 耗时 |
| --- | --- |
| 比结构、准备 | 1.6 秒 |
| 搬数据：242 张表（117 张有行），17,592,743 行，约 10.2 GB 的值 | 614 秒（10.2 分钟） |
| 序列（241 个 identity 列） | 2.2 秒 |
| ANALYZE | 20.6 秒 |
| 核对：全部表行数一致，抽查 16,724 行，0 处不同 | 37.6 秒 |
| 到“核对通过、版本写回”合计 | 约 11.3 分钟 |
| 全文索引（bm25） | 87.6 分钟后在片段那一类失败，见下 |

| 大表 | 行数 | 耗时 | 值的大小 |
| --- | ---: | ---: | ---: |
| run_events | 7,023,995 | 207.5 秒 | 3.7 GB |
| chunks | 2,679,191 | 144.2 秒 | 2.7 GB |
| sources | 202,646 | 112.4 秒 | 2.3 GB |
| code_refs | 4,503,117 | 67.6 秒 | 0.6 GB |
| symbols | 1,211,176 | 28.9 秒 | 0.2 GB |
| lark_messages | 351,726 | 14.8 秒 | 0.2 GB |
| runs | 43,229 | 12.9 秒 | 0.1 GB |

- **转换计数**：`run_events.data` 62 个值带 jsonb 不认的 `\u0000` 转义（这一列有 JSON 表达式索引，第一次实测就是卡在这里）；`sources.text` 2 个、`chunks.text` 3 个值含 NUL 字符。当时基线里没有 json / jsonb 列，所以没有“非法 JSON”计数；另把基线里默认值为 `'{}'` / `'[]'` 的 135 列（1,574,277 个值）按 jsonb 的规则扫了一遍，语法错误、NUL 转义、单个代理字符都是 0，用时 66 秒。
- **目标库大小**：结束时 23 GB，其中没建完的全文索引占约 12.5 GB（`chunks_bm25_terms` 11 GB、`chunks_bm25_df` 1.4 GB）；业务表最大的是 run_events 4.6 GB、chunks 2.9 GB、sources 1.5 GB、code_refs 1.0 GB。
- **内存**：导入进程常驻内存峰值约 1.2 GB。
- **全文索引没建完**：bm25 在片段那一类建了 87.6 分钟后，写 `chunks_bm25_terms` 时 PostgreSQL 报 54000（主键索引的一行超过 btree 的上限）。分词（`search/tokenize.ts` 的 `terms`）对连续的字母数字不截长度，某个片段里有一个特别长的“词”。这和导入无关，服务自己在后台建索引时也会卡在同一个片段上、反复失败；要在 PostgreSQL 的全文索引一侧限制词长才能解决。导入把它记在报告里（数据和核对不受影响），全文查询在建完之前为空。
