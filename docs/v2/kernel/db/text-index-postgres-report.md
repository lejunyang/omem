# TextIndex PostgreSQL：D 期交付

2026-12-06，分支 `feat/text-index-pg`。独立 PostgreSQL 后端、四张索引表、过滤对照和批次重建已完成。`textIndex(app)` 仍选 SQLite，服务和检索读进程沿用 C 期实现。

公开 T2 子集上，`ts_rank` 的 nDCG@10 为 **55.16%**，SQLite BM25 为 **69.01%**，差 **13.85 个百分点**。全文候选预算 60、120、240 的前十精度相同。建议在正式接入 PostgreSQL 前评估 BM25，取舍仍由用户决定。

## 实现和接口

| 文件 | 行为 |
| --- | --- |
| `src/search/postgres-text-index.ts` | 实现全部 `TextIndexBackend` 操作：业务主键 UPSERT/删除、GIN 候选、加权 ts_rank、结构化过滤和有界 owners |
| `src/search/postgres-text-schema.ts`、`schema/postgres/text-index.sql` | 四张独立索引表的唯一 DDL 源和生成结果；不并入现有基线 |
| `scripts/sql-pg-text-schema.ts` | 重生成独立 DDL，测试按字节核对 |
| `src/search/text-reindex.ts` | 增加可选执行连接，默认仍是 `app.db`；PG full 批次显式传 PG 连接，页面 asks 和索引同批提交 |
| `src/core/db.ts`、`test/db-entry-driver.test.ts` | 新增执行适配入口 `sqlDriverDb`，让既有 all/run/stmt/exec/tx 调用同步门面；事务交给门面自己的 tx，保留失败事务和断线处理 |
| `scripts/text-index-pg-experiment.ts` | 基线安装、独立实例和同步驱动的生命周期；公开/虚构主表按主键每批 200 行复制 |
| `scripts/eval-text-index-postgres.ts`、`scripts/text-index-eval-hook.ts` | 独立评测；PG 默认关闭，`--postgres` 才启动临时实例。评测专用加载钩子把所选后端的候选交给原 `search.ts` 融合代码，同时设候选预算 |
| `test/text-index-fixture.ts`、`test/text-index-postgres.test.ts` | 原 C 期相同的虚构初始化数据及 PG 对照；C 期测试和 gzip 基准原样保留 |

`TextIndex`、`TextIndexBackend`、`TextQuery`、`TextVisibility`、`TextMatch` 的字段和签名都没有改。变的是批次协调函数的第五个可选参数，不影响 SQLite 的已有调用。PG 的原始 score 为正向 ts_rank，名次从 0 开始；融合继续使用名次。

执行适配器只供独立 SQL 实验使用，不是可打开 App 的 PostgreSQL 数据库。它不提供 SQLite 文件管理、迁移或注册函数的能力。`src/core/sql-driver/` 的对外行为保持原样。

## 四类表和索引

| 类型 | 索引表 | 主键 | GIN 索引 | 默认标题:正文 |
| --- | --- | --- | --- | --- |
| 片段 | `chunks_text` | `bigint`，真实片段 id | `chunks_text_gin` | 4:1 |
| 页面 | `pages_text` | `text collate "C"`，页面 id | `pages_text_gin` | 4:1 |
| 记忆 | `memories_text` | `text collate "C"`，记忆 id | `memories_text_gin` | 2:1 |
| 需求 | `reqs_text` | `text collate "C"`，需求 id | `reqs_text_gin` | 3:1 |

每表另存 `space_id` 和 `document tsvector`。标题和正文使用应用已切好的词，分别调用 `to_tsvector('simple', …)`，标为 A 和 D 后合并。权重数组顺序为 D/C/B/A，按两项的最大值归一化；4:1 对应 `{0.25,0,0,1}`。同分按索引业务主键升序。

查询把每个输入词作为带引号的 tsquery 词，单引号和反斜线分别转义，词之间用 OR 连接。中文双字和标识符仍来自原 tokenizer；simple 不启用英语词干或停词表，但仍进行自己的标点拆分和大小写处理。

`put` 使用 `insert … on conflict(id) do update`，完整替换词向量；`remove` 按业务 id 删除。PG 不分配或读取三张旧映射表。owners 的 full 和已有索引范围按 SQLite 语义处理，需求祖先读取上限仍为 20 层；主表按主键游标读取，协调层批次上限仍为 500。

DDL 在完整 PG 基线装好后安装，重复 create 零错误；再生成逐字节一致。既有 `baseline.sql`、`deferred.json`、`compat.sql`、方言层、基线生成器和 PG 差分脚本未参与改动。

## 夹具对照

初始化使用 C 期同一份虚构数据和固定时钟/id：两个空间，120 份材料、240 个片段、120 个页面、120 条记忆、120 个需求。原 11 条查询 × 7 个搜索档共 77 组，展开为 154 次按类型的候选比较。

所有主夹具过滤后的完整候选 id 集合相同，候选正文和元数据也相同。另逐项比较排除空间、材料类型/id、显式和继承忽略档、历史状态、排除记录/运行、页面和记忆 as-of、空数组及组合条件。小 LIMIT 的结果等于完整过滤结果的前缀，过滤在截断前完成。

四类索引在新增、替换、删除、重新插入及 full 重建后，成员按业务 id 与 SQLite 相同。故障注入验证主表删除和索引写入一起回滚；页面批次已经写入索引后失败，页面 asks 和索引一起回滚，重试成功。缺页面文件会清除旧索引。owners 的游标、已有索引范围和需求祖先路径逐项一致。

下表每格为“前 10 重合数/实际条数；前 60 重合数/实际条数”。空结果记 0/0，不计作重合率 100%。

| 查询 | 片段 | 页面 | 记忆 | 需求 |
| --- | --- | --- | --- | --- |
| 退款 | 4/10；60/60 | 6/10；24/24 | 4/10；24/24 | 10/10；24/24 |
| refundPayment | 4/10；60/60 | 6/10；24/24 | 4/10；24/24 | 10/10；24/24 |
| json_extract | 4/10；60/60 | 6/10；24/24 | 4/10；24/24 | 10/10；24/24 |
| sqlQuery | 4/10；60/60 | 4/10；24/24 | 5/10；24/24 | 10/10；24/24 |
| refund | 4/10；60/60 | 6/10；24/24 | 4/10；24/24 | 10/10；24/24 |
| refun | 0/0；0/0 | 0/0；0/0 | 0/0；0/0 | 0/0；0/0 |
| 订单 事务 | 10/10；51/60 | 1/10；48/48 | 4/10；48/48 | 10/10；48/48 |
| accessToken user_id | 5/10；60/60 | 3/10；48/48 | 6/10；48/48 | 10/10；48/48 |
| wikiPage | 4/10；60/60 | 6/10；24/24 | 6/10；24/24 | 10/10；24/24 |
| 不存在的词 zzznone | 0/0；0/0 | 0/0；0/0 | 0/0；0/0 | 0/0；0/0 |
| 空查询 | 0/0；0/0 | 0/0；0/0 | 0/0；0/0 | 0/0；0/0 |


原始分数另留在夹具对照附件中。SQLite 为负向 BM25，PG 为正向 ts_rank；两者尺度不同，不把原始分数相减解释为质量差异。上表和公开集指标反映排序的实际影响。

### 比较规则与 Unicode

- **严格比较**：主夹具的过滤候选集合、载荷和生命周期成员没有放宽；C 期夹具保留的 231 组顺序、分数、词位和映射仍按原 gzip 基准逐项相等。
- **算法差异**：PG 与 SQLite 的顺序、原始分数不要求相等，按交办要求逐问报告前 10/60 重合率。
- **变音符**：专门的 `café` 夹具确认 PG simple 保留重音，`cafe` 不命中 `café`；SQLite unicode61 会移除这类变音符。此差异单列，没有把它改成主夹具的集合例外。

大小写、停词直查、精确标识符、无前缀匹配、OR、特殊字符及相等权重的稳定同分排序都有真实 PG 用例。

## 公开数据集与全部数字

数据沿用 [evaluation.md](../../evaluation.md) 的 C-MTEB/T2Retrieval dev 子集：固定种子 7，全部相关文档加 15,000 篇干扰，共 17,086 篇、400 问。许可 Apache-2.0。关闭向量、符号、插件检索和重排；每份材料只取一个片段，按材料计算指标。实际 PG 版本为 16.16。

- **语料 SHA-256**：`e50e49eda23251e3896366ab1f3c81f5331b738ab2de5d713e2650a4fe4ff91a`。
- **问题 SHA-256**：`7d65ca0787112241a737523a58d44a11d10984012c5c7456e2b5b609702afae6`。

| 方式 | 预算 | nDCG@10 (%) | Recall@10 (%) | Recall@50 (%) | MRR@10 (%) | 平均查询 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| SQLite BM25 原始全文 | 240 | 69.01 | 67.47 | 78.17 | 79.78 | 15.8 |
| SQLite BM25 现有融合 | 240 | 69.01 | 67.47 | 78.17 | 79.78 | 36.4 |
| PostgreSQL ts_rank 原始全文 | 240 | 55.16 | 53.82 | 67.43 | 70.68 | 95.5 |
| PostgreSQL ts_rank 现有融合 | 60 | 55.16 | 53.82 | 67.43 | 70.68 | 83.3 |
| PostgreSQL ts_rank 现有融合 | 120 | 55.16 | 53.82 | 67.43 | 70.68 | 84.1 |
| PostgreSQL ts_rank 现有融合 | 240 | 55.16 | 53.82 | 67.43 | 70.68 | 93.8 |


“原始全文”直接从 TextIndex 取最多 240 个候选，再按材料去重计算前 10/50 指标。“现有融合”真正执行原来的 `search.ts`：RRF、材料权重和去重流程都沿用。加载钩子只存在于独立评测脚本，服务没有这个开关，检索读进程没有改。

原评测脚本另外核对 SQLite：nDCG@10 69.01、Recall@10 67.47、Recall@50 78.17、MRR@10 79.78，平均 37.3 ms，与 C 期数字一致。直接候选读取绕过了检索读进程，耗时表中分开列出这两种口径。

| 建库阶段 | 耗时 (s) |
| --- | ---: |
| SQLite 首次写入 17,086 篇（含主表和全文） | 70.0 |
| PG 主表批量复制 | 11.0 |
| PG 17,086 片段词索引（含切词） | 37.9 |
| PG 主表复制 + 词索引合计 | 48.9 |


SQLite 初次写入包含主表、切词和 FTS；PG 的词索引耗时从主表装好后起算，主表复制另列，两者工作范围不同。不能用这组建库耗时认定哪种数据库更快。临时 PG 沿用检查实例的 8 MB shared_buffers、1 MB work_mem 和关闭持久写盘设置，耗时用于此次实验，不代表生产配置的吞吐。

### 候选预算的作用

预算从 60 增加到 240，nDCG@10 补回 **0.00 个百分点**。前 10/50 指标均不变。本子集没有其他召回路线、关注档或标注，单路 RRF 对名次单调，增加尾部候选不会把排名靠后的文档移到前十。

本次平均查询从 83.3 ms（60）到 84.1 ms（120），再到 93.8 ms（240）；60 → 240 增加 10.5 ms，约 13%。这些是共享环境的单次计时，冷暖缓存和运行负载都会影响它，按实际数字保留。

两轮公开集测量的精度完全相同，查询耗时如下；复验复用同一 SQLite 语料库，但重新创建 PG 实例和词索引。

| 测量 | SQLite 现有融合 (ms) | PG 预算60 (ms) | PG 预算120 (ms) | PG 预算240 (ms) |
| --- | ---: | ---: | ---: | ---: |
| 首测 | 36.7 | 66.7 | 73.5 | 94.8 |
| 最终复验 | 36.4 | 83.3 | 84.1 | 93.8 |

这组预算实验回答的是“只开全文时能否靠加大候选预算补回排序差异”。与向量混合时的预算收益还需另测。

## BM25 和 MySQL 的建议

以当前公开子集为依据，建议继续评估 BM25。ts_rank 在 nDCG@10 上落后 13.85 个百分点，Recall@10 落后 13.65，Recall@50 落后 10.74，MRR@10 落后 9.10；加大候选预算没有改善。以下是工程估计，不是已经实现或测过的方案。

| 方案 | 估计工作量 | 部署要求与影响 |
| --- | --- | --- |
| 应用层 BM25 原型 | 3–5 工程日 | 无 PG 扩展；需要词频、文档长度和全库 df/平均长度，候选批量读取，不能逐候选回库。只重排 ts_rank 的有限候选会保留其召回遗漏 |
| 应用层 BM25 完整实现 | 在原型上另 3–5 日 | 补事务内统计更新、删除、重建、排序候选策略和规模测试；要处理多空间统计口径。不能为了算全库分数在主线程扫大表 |
| PG BM25 扩展（例如 pg_search） | 3–5 工程日验证和适配 | 要允许安装与 PG 版本/平台匹配的扩展、创建扩展与专用索引；确认预切词、事务可见性、备份恢复、升级和托管库支持。运维要求比当前 tsvector/GIN 高 |

部署允许扩展时，建议先做扩展验证；限制扩展时，再评估应用层完整实现的统计和候选成本。两种路线都需复跑同一公开集和过滤/回滚夹具，不能预先保证达到 SQLite 的数字。

MySQL 建议先做 FULLTEXT 参数探针，再实现后端。使用 utf8mb4，核对 InnoDB 最短词长、停词表和排序规则是否保留中文双字、标识符、单字/数字及变音符。普通预切词解析和 ngram 解析分别验证，不能把 ngram 的词长设置与普通解析器混用。

同时验证 InnoDB FULLTEXT 的提交前后可见性和回滚语义，再跑同一套候选过滤夹具。实例参数满足后做数据库内 FULLTEXT；托管库限制参数或扩展时再讨论插件索引与 outbox 延迟。沿用原设计的 5–8 工程日作为初步预算，具体取决于参数和事务探针结果。

## 发现的问题、偏差和待做

- **映射取舍**：C 期报告建议 PG 分配映射行号；D 期任务明确改成业务主键，因此三张旧映射只留在基线，不供新后端使用。
- **执行边界**：现有 db.ts 入口与独立同步门面尚未互通。本轮新增执行适配器，SQL 仍经 db.ts 入口；不改服务的数据库选择。门面的事务、参数和结果类型本轮通过回归。
- **新表元数据**：未登记 TableShape 的新表，门面对 `SELECT *` 会拒绝列形状推断。后端查询显式列出载荷字段，诊断读取 tsvector 时显式转 text；无需改门面。正式接入时需把新表登记到基线元数据。
- **基线接入**：四表和 GIN 的 DDL 独立交付。并入 baseline、把 deferred 里的四张全文表标为已做、去除旧映射依赖，等触发器分支合并后处理。
- **后续范围**：BM25、MySQL、pgvector、服务选库、正式初始化和持久 full 任务没有实现。C 期记录的页面删除、记忆编辑事务和后置权限回调问题仍按原交办保留。

## 检查与复现

驱动只使用已有 `drivers/postgres` 清单和锁中的三个包；实验目录按已有锁清单安装驱动，没有新增应用依赖。测试没有驱动目录或 PostgreSQL 工具时跳过并打印原因；Windows 的 Unix socket 实例和 root 的 initdb 限制也会打印跳过原因。本次显式提供临时驱动，实际 PG 用例全部通过。另用未设置驱动目录的环境验证缺依赖路径：2 条 DDL/转义测试通过，7 条集成用例按预期跳过，输出明确原因。

```bash
node scripts/sql-pg-text-schema.ts
OMEM_SQL_DRIVER_DIR="$PWD/.scratch/text-pg-driver" node scripts/eval-text-index-postgres.ts .scratch/text-pg-input/corpus.jsonl .scratch/text-pg-input/queries.jsonl --home .scratch/text-pg-eval --postgres --output .scratch/text-pg-results-final.json
npm run typecheck
node scripts/sql-inventory.ts --update-baseline
node scripts/sql-inventory.ts --check
npm run build
```

以上均通过。再生成 DDL 与仓库文件逐字节一致。SQL 清单 5,609 个执行点，静态 4,961、动态 648，连接仍为 4。基线更新的原因：动态 641 → 648 来自执行适配器和 PG 四类表的六个共用模板；on conflict 237 → 238 是 PG 替换；other-sqlite 101 → 103 是清单保守归类两处原生 PG `json_array_elements_text`，没有增加 SQLite 特有功能或迁移。

```bash
OMEM_SQL_DRIVER_DIR="$PWD/.scratch/text-pg-driver" npx vitest run test/text-index*.test.ts test/sql-*.test.ts test/db-entry*.test.ts test/tokenize.test.ts test/asks-store.test.ts test/asks-search.test.ts test/memory-quality.test.ts test/memory-recall-scope.test.ts test/source-duplicates.test.ts test/wiki-tree.test.ts test/wiki-page-asof.test.ts test/requirements.test.ts test/pull.test.ts test/pull-incremental.test.ts test/search-process.test.ts test/search-present.test.ts test/search-providers.test.ts test/search-log.test.ts test/conversation-review.test.ts test/threads.test.ts test/library.test.ts test/source-purge-index.test.ts test/embeddings.test.ts test/attention.test.ts test/source-catalog.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile=.scratch/text-pg-tests.json
npx vitest run test/db-entry-driver.test.ts test/db-entry-transactions.test.ts test/db-entry.test.ts --maxWorkers=2
OMEM_SQL_DRIVER_DIR="$PWD/.scratch/text-pg-driver" npx vitest run test/text-index-postgres.test.ts test/text-index.test.ts --maxWorkers=2
OMEM_SQL_DRIVER_DIR="$PWD/.scratch/text-pg-driver" npx vitest run test/text-index-postgres.test.ts --maxWorkers=2
env -u OMEM_SQL_DRIVER_DIR npx vitest run test/text-index-postgres.test.ts --maxWorkers=2
```

相关大批为 **55 文件 / 581 通过 / 0 失败 / 0 跳过**，用时 347.63 秒。执行适配器的最终三文件回归为 **13 通过**；最终 PG 与 C 期双文件回归为 **13 通过**；补充 owners/路径、零权重和分数明细后 PG 单文件为 **9 通过**，失败和跳过均为 0。缺依赖路径单列为 **2 通过 / 7 按预期跳过 / 0 失败**。

所有会话、运行和检索相关测试沿用假的 ACP、假客户端或测试桩，没有启动真实 Agent 或浏览器。按任务范围跑相关测试，没有跑全量测试。

评测和建库按 200 行批次进行，总时长少于一小时。每个临时 PG 实例由 withPostgres 管理，finally 关闭驱动、停止集群并删除目录；测试断言目录消失。评测库、临时驱动和语料副本在附件交付后清理，保留逐问结果、夹具对照和验证报告作为交付产物。

## 排序测量（2026-12-06）

向量融合后的 nDCG@10 为 PG 83.94%、SQLite 86.48%，差 2.54 个百分点。单独全文的最佳 PG 排序仍是 `ts_rank(0)`，为 55.16%；归一化、覆盖密度和 C 库直接词位变体均未提高。

本节使用 D 期同一份 T2Retrieval dev 公开子集：17,086 篇、400 问，数据抽样种子 7，候选预算 240。语料和问题 SHA-256 与上文一致。排序、分词和融合变体只通过评测脚本与加载钩子选择，服务仍由 `textIndex(app)` 使用 SQLite。

### 词与词位

`scripts/text-index-pg-token-audit.ts` 用种子 7 的 LCG/Fisher–Yates 从这份子集抽 200 篇文档、100 个问题。文档经 `terms`，问题经 `queryTerms`；比较预切词与 `to_tsvector('simple', 预切词.join(' '))`，逐词核对频次、位置和查询侧 `to_tsquery`。三库使用 PostgreSQL 16.16、UTF8 编码。继承环境的库实际是 `C.UTF-8`，另建 `C` 与 `C.UTF-8` 库对照。

| 库 | lc_ctype / lc_collate | 文档词次数 | 丢掉 | 拆成多词 | 改写成另一词 | 多出词次数 | 词位不同的词条 | 查询词次数 | 查询丢掉 / 拆开或改写 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 继承环境 | C.UTF-8 / C.UTF-8 | 104,535 | 6 | 0 | 28 | 23 | 1,982 | 755 | 0 / 0 |
| C | C / C | 104,535 | 0 | 0 | 0 | 0 | 0 | 755 | 0 / 0 |
| C.UTF-8 | C.UTF-8 / C.UTF-8 | 104,535 | 6 | 0 | 28 | 23 | 1,982 | 755 | 0 / 0 |

“词位不同的词条”按每篇文档内的不同词计数，比较完整位置数组；丢词会使后续词的位置一起前移。C.UTF-8 下的变化集中在 5 篇文档，34 次丢失或改写占文档词次数 0.033%。100 个问题的词、向量位置及查询词全部一致。这里的“多出词”是实际词向量中预切词集合没有的词，改写后的词若原文中已存在就不计为多出。

中文双字在抽样中完整保留。变化主要来自应用 tokenizer 收进词里的带圈数字等编号符号。D 期使用 C 库，该样本在 C 下完全一致，因此这类解析差异多半解释不了 D 期全文精度差距。

以下为 C.UTF-8 最常见的 20 个具体变化，计数都为 1；同频按词排序。完整逐篇结果含词、位置、查询表达式，保存在 `.scratch/pg-rank/tokens.json`。

| 预切词 → PG 词 | 次数 |
| --- | ---: |
| ⑵蕲水 → 蕲水 | 1 |
| ⑶短浸溪 → 短浸溪 | 1 |
| ⑷潇潇 → 潇潇 | 1 |
| ⑸无再少 → 无再少 | 1 |
| ⑹白发 → 白发 | 1 |
| ⑺唱黄鸡 → 唱黄鸡 | 1 |
| ① → ∅ | 1 |
| ①弹力的相互作用 → 弹力的相互作用 | 1 |
| ①感染 → 感染 | 1 |
| ①有一套明确的理论作指导 → 有一套明确的理论作指导 | 1 |
| ①有一套系统的理论体系 → 有一套系统的理论体系 | 1 |
| ①社会工作知识的客观性 → 社会工作知识的客观性 | 1 |
| ①社会工作过程是对社会工作方法和技术的灵活运用 → 社会工作过程是对社会工作方法和技术的灵活运用 | 1 |
| ② → ∅ | 1 |
| ②势能 → 势能 | 1 |
| ②有严密而科学的行为规则 → 有严密而科学的行为规则 | 1 |
| ②社会工作方法的科学性 → 社会工作方法的科学性 | 1 |
| ②社会工作需要细致地分析 → 社会工作需要细致地分析 | 1 |
| ②被社会所认可 → 被社会所认可 | 1 |
| ②非感染 → 非感染 | 1 |

### 长度归一化与覆盖密度排序

`ts_rank` / `ts_rank_cd` 使用相同权重、查询表达式、GIN 条件和业务主键同分排序。归一化 1 按 `1 + log(文档长度)` 除，2 按文档长度除，8 按不同词数除，32 为 `rank / (rank + 1)`。33、34 分别表示 1|32、2|32。

| 方式 | nDCG@10 (%) | Recall@10 (%) | Recall@50 (%) | MRR@10 (%) | 平均查询 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| SQLite BM25 原始全文 | 69.01 | 67.47 | 78.17 | 79.78 | 16.1 |
| SQLite BM25 单路现有融合 | 69.01 | 67.47 | 78.17 | 79.78 | 37.4 |
| ts_rank(0) | 55.16 | 53.82 | 67.43 | 70.68 | 65.2 |
| ts_rank(1) | 53.20 | 51.83 | 67.23 | 69.03 | 60.0 |
| ts_rank(2) | 29.21 | 31.80 | 56.15 | 42.36 | 59.6 |
| ts_rank(8) | 23.15 | 27.51 | 53.70 | 32.45 | 58.8 |
| ts_rank(32) | 55.16 | 53.82 | 67.43 | 70.68 | 60.3 |
| ts_rank(33) | 53.20 | 51.83 | 67.23 | 69.03 | 60.5 |
| ts_rank(34) | 29.21 | 31.80 | 56.15 | 42.36 | 61.4 |
| ts_rank_cd(0) | 42.42 | 45.87 | 68.25 | 52.91 | 84.2 |
| ts_rank_cd(1) | 46.90 | 49.43 | 69.63 | 59.07 | 83.3 |
| ts_rank_cd(2) | 36.39 | 39.85 | 64.02 | 48.97 | 80.8 |
| ts_rank_cd(34) | 36.39 | 39.85 | 64.02 | 48.97 | 81.0 |
| ts_rank(0) 直接词位 | 55.16 | 53.82 | 67.43 | 70.68 | 93.9 |
| ts_rank(32) 直接词位 | 55.16 | 53.82 | 67.43 | 70.68 | 65.6 |

| PG 变体 | 完整匹配集合相同的问数 | 前 240 条成员相同的问数 |
| --- | ---: | ---: |
| ts_rank(0) | 400/400 | 400/400 |
| ts_rank(1) | 400/400 | 71/400 |
| ts_rank(2) | 400/400 | 70/400 |
| ts_rank(8) | 400/400 | 70/400 |
| ts_rank(32) | 400/400 | 400/400 |
| ts_rank(33) | 400/400 | 71/400 |
| ts_rank(34) | 400/400 | 70/400 |
| ts_rank_cd(0) | 400/400 | 130/400 |
| ts_rank_cd(1) | 400/400 | 70/400 |
| ts_rank_cd(2) | 400/400 | 70/400 |
| ts_rank_cd(34) | 400/400 | 70/400 |
| ts_rank(0) 直接词位 | 400/400 | 400/400 |
| ts_rank(32) 直接词位 | 400/400 | 400/400 |

单独全文的最佳结果仍是 `ts_rank(0)`，归一化 32 与它同序、四项精度相同。归一化 1、2、8 的 nDCG@10 分别下降 1.96、25.96、32.01 个百分点；叠加 32 没有改变这个结论。`ts_rank_cd` 最好的归一化 1 为 46.90%，仍低 8.27 个百分点。这些变体都没有补回 SQLite 的 13.85 个百分点优势。

候选集合分两个口径：GIN 的完整匹配集合，以及按各自分数截断的前 240 条。完整匹配集合按 id 排序后计算 SHA-256，逐问与归一化 0 对照；前 240 条仅比较成员，不比较顺序。归一化改变排序时，前 240 条的成员也会改变。这部分差异随实际排序一起计入指标。

直接词位变体把预切词构造成带 A/D 权重、频次和位置的 tsvector 字面量，再 `cast(... as tsvector)`；查询沿用原来的 `to_tsquery`。没有采用 `array_to_tsvector`，因为它省去位置，无法同口径测 `ts_rank_cd`。两个变体均在与 D 期相同的 C 库跑，具体差异见表。

### 全文与向量融合

沿用 `search.ts` 的 RRF、材料权重与去重；全文权重显式设为 0.5，向量候选预算也为 240。关闭符号、插件和重排，每份材料只取一个片段。向量使用 BGE-small-zh-v1.5 的同版本 q8 ONNX，`bge-zh` 家族（问题前缀 + CLS 池化），写入与查询都走现有向量提供者和 int8 索引。

| 全文 + 向量（全文权重 0.5） | nDCG@10 (%) | Recall@10 (%) | Recall@50 (%) | MRR@10 (%) | 平均查询 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| SQLite BM25 | 86.48 | 85.35 | 95.24 | 93.41 | 94.3 |
| PG ts_rank(0) 对照 | 83.94 | 83.66 | 94.83 | 92.37 | 183.2 |
| PG 最佳 ts_rank(0) 复验 | 83.94 | 83.66 | 94.83 | 92.37 | 148.8 |

最佳排序就是现状归一化 0，因此后两行是同一变体的两遍查询测量。与本轮 SQLite 的 nDCG@10 相差 **2.54 个百分点**。

本轮从零构建 **17,086** 个文档向量，耗时 **1387.9 秒**（23.13 分钟），剩余未嵌入数为 0，构建错误为 0。模型 ONNX SHA-256 为 `15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc`。后端比较全部使用本轮相同向量与查询流程。

### 建库、耗时和复现

| 阶段 | 耗时 (s) |
| --- | ---: |
| SQLite 初次主表和全文写入 | 239.8 |
| PG 主表复制 | 18.1 |
| PG simple 词索引 | 37.5 |
| PG 直接词位索引 | 56.4 |
| 评测主脚本合计（含向量构建与全部查询） | 2560.7 |

查询时间为同一环境的单次测量。评测进程限制两个 CPU 核心、降低调度优先级；PG 沿用 D 期 8 MB shared_buffers、1 MB work_mem 和关闭持久写盘的临时配置。耗时用于比较本轮变体，不作为生产吞吐结论。

```bash
node scripts/bench/fetch.ts t2retrieval
node --input-type=module -e 'import { installDriver } from "./src/core/sql-driver/dependencies.ts"; installDriver(".scratch/pg-rank/driver", {osdk:false});'
export OMEM_SQL_DRIVER_DIR="$PWD/.scratch/pg-rank/driver"
mkdir -p .scratch/pg-rank/model/onnx
python3 - <<'MODEL'
import urllib.request, pathlib
base = "https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/75c43b069aac4d136ba6bc1122f995fedcfd2781/"
for f in ["config.json", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "vocab.txt", "onnx/model_quantized.onnx"]:
    urllib.request.urlretrieve(base + f, pathlib.Path(".scratch/pg-rank/model") / f)
MODEL
# 把 OMEM_PG_BIN 设为 PostgreSQL 16.16 工具目录，OMEM_SQL_DRIVER_DIR 设为按仓库锁安装的独立驱动目录。
node scripts/text-index-pg-token-audit.ts .scratch/bench/t2retrieval/corpus.jsonl .scratch/bench/t2retrieval/queries.jsonl .scratch/pg-rank/tokens.json
node scripts/eval-text-index-postgres.ts .scratch/bench/t2retrieval/corpus.jsonl .scratch/bench/t2retrieval/queries.jsonl --home .scratch/pg-rank/eval --postgres --rank-sweep --token-audit .scratch/pg-rank/tokens.json --vector --model .scratch/pg-rank/model --output .scratch/pg-rank/results.json
```

`--rank-sweep` 默认关闭，关闭时仍执行 D 期原有预算测量。`--token-audit` 仅在核对结果有解析差异时加跑两个直接词位变体。`--vector` 在排序测量中按 16 篇一批补向量；模型不完整或构建失败时记录原因与剩余数量，继续交全文数字。离线模型目录包含配置、tokenizer 和 `onnx/model_quantized.onnx`，版本为 `Xenova/bge-small-zh-v1.5@75c43b069aac4d136ba6bc1122f995fedcfd2781`。

排序测量有 50 分钟上限；向量阶段在主评测开始 30 分钟时截止，以留出排序测量时间。每个变体和建库批次都让出事件循环。临时 PG 由 `withPostgres` 的 finally 和信号处理停止并删除；结果 JSON 留在 `.scratch/`，语料评测库、模型副本和实验驱动在测量及检查结束后清理。主脚本用时 42.68 分钟，结束后 PostgreSQL 进程数和临时集群目录数均为 0。

### 检查

检查时设置 `OMEM_PG_BIN` 指向 PostgreSQL 16.16 工具目录，`OMEM_SQL_DRIVER_DIR` 指向 `.scratch/pg-rank/driver`。以下命令均通过：

```bash
npm run typecheck
npx vitest run test/text-index*.test.ts test/sql-*.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile=.scratch/pg-rank/tests.json
node scripts/sql-inventory.ts --check
npm run build
```

相关回归 **34 文件 / 431 通过 / 0 失败 / 0 跳过**，418.64 秒；PG 后端原有 9 项与 SQLite 原有 4 项全部通过。最终词位核对单文件为 **3 通过 / 0 失败 / 0 跳过**；最终排序钩子与模型缺失回归为 **2 通过 / 0 失败 / 0 跳过**。SQL 清单为 5,612 个执行点（静态 4,964、动态 648、连接 4），未更新基线。类型检查与构建均通过。

### 建议与待核对

建议保留 **`ts_rank` 归一化 0**，向量开启时优先采用现有内置排序。开向量后与 SQLite 的 nDCG@10 差距为 2.54 个百分点，落在预先约定的 2–3 个百分点保留范围；32 没有精度收益，其他归一化和 `ts_rank_cd` 都更低。C 库的直接词位变体也没有收益，因此建议保留当前入库方式。

判断标准是：融合后的 nDCG@10 差距在 2–3 个百分点以内，倾向保留内置排序；超过 3 个百分点，倾向应用层 BM25：托管库多半无法安装扩展，应用层方案更易部署。全文单路仍有 13.85 个百分点差距，关闭向量或对全文质量要求更高的场景仍值得评估 BM25。取舍由用户决定。

四个问题均有实测结果。全量排序在与 D 期相同的 C 库进行；C.UTF-8 的核对为 200 篇文档和 100 问，没有测它的全量融合质量。数字对应本 T2 自然语言子集，精确代码标识符等其他语料尚需独立对照。

历史 [evaluation.md](../../evaluation.md) 的 SQLite 融合为 86.61%，本轮为 86.48%。这 0.13 个百分点的历史变化还需逐项对照；本轮三个后端组合均使用相同代码、预算 240 和同一向量索引。


## BM25 测量（2026-12-07）

实际运行日期为 2026-12-06（Asia/Shanghai）。同一 T2 子集为 17,086 篇、400 问、种子 7；语料与问题的 SHA-256 和前一节相同。候选预算 240，关闭符号、插件和重排。服务继续使用 SQLite，原 PostgreSQL 后端的默认行为保持 ts_rank(0)。

全文 nDCG@10：纯 SQL BM25 **69.01%**，pg_textsearch 最佳 **69.02%**，ts_rank(0) **55.16%**。向量融合后的相应结果为 **86.48%**、**86.47%**、**83.94%**。

### pg_textsearch 的构建与查询

版本为 `pg_textsearch@e3ca20b3d40ad0319f506c1998966b8dfcfcbf01`，扩展版本 `1.7.0-dev`，PostgreSQL 许可证。该版 README 只支持 PostgreSQL 17、18、19，因此没有在 16.16 上测扩展；通过 osdk 临时取得 conda PostgreSQL 17.12，没有修改全局选择。

源码在 `.scratch/bm25/pg_textsearch`，复制的 PostgreSQL 运行时与扩展安装目录在 `.scratch/bm25/runtime`。编译使用 conda 17.12 的 pg_config；`CC=gcc` 避免依赖 conda 构建环境里的编译器名，`with_llvm=no` 关闭 LLVM 位码。安装时显式覆盖 pkglibdir 和 datadir，扩展不进入 conda 或系统目录。

临时实例设置 `shared_preload_libraries='pg_textsearch'`，重启后 CREATE EXTENSION；查询连接使用 `default_text_search_config='simple'`。输入来自应用已切好的词并用空格连接，C 区域设置，不启用词干或停词表。`simple` 仍是 PG 解析器，保留前一节记录的 Unicode 解析边界。

扩展只对一个 text 表达式建 BM25 索引。主测把标题词重复四次后接正文，近似片段的 4:1 词频权重；另测标题一份。重复也增加长度和平均长度，因此与 FTS5 的多列权重不等价。两组都用 k1=1.2、b=0.75，与 SQLite 固定参数相同，无需另列一组相同参数。

扩展的 IDF 是 `ln(1 + (N-df+0.5)/(df+0.5))`，SQLite 则用不带 `1+` 的 Robertson IDF 并把负值压到 1e-6。扩展还使用 float4 分数与压缩长度；这些差异一起影响名次。

查询形式为 `content @@ to_tsquery('simple', OR词)`，按 `content <@> to_bm25query(查询词, 索引名)` 升序，业务 id 稳定同分。空间、材料类型/id、删除和忽略状态都在同一 SELECT 的 WHERE，LIMIT 240 在它们之后。

代表性过滤查询使用 BM25 索引扫描，其他条件在扫描取候选后、SQL LIMIT 之前过滤。扩展按过滤结果继续请求内部批次，填足 LIMIT 或耗尽匹配。内部批次不是先固定取240再过滤。

扩展的裸 Top-K 和代表性过滤查询的 EXPLAIN 都保存在结果 JSON。过滤计划投影只取 id；实际查询还读取全文载荷，耗时以指标表为准。`test/text-index-pg-bm25.test.ts` 复用 D 期片段夹具，完整候选、每项过滤和小 LIMIT 前缀相同；删除、替换与主表变更共同回滚，2 项通过。

### 纯 SQL 的表、统计和公式

入口是 `src/search/postgres-bm25-text-index.ts`，实现独立的 TextIndexBackend；DDL 是 `schema/postgres/text-index-bm25.sql`，由 `scripts/sql-pg-bm25-schema.ts` 生成。四类索引各有以下表。

| 表 | 行与索引 |
| --- | --- |
| 文档长度 | 每文档一行：业务 id、空间、标题长度和正文长度；业务 id 主键 |
| 倒排词频 | 每词/文档一行，分别存标题与正文 tf；主键 `(term,id)` 取候选，`(id)` 索引限制更新和删除范围 |
| 文档频率 | 每词一行 df，不分字段，同一文档出现于两个字段只记一次 |
| 语料统计 | 每类一行 N 与总词数，avgdl=总词数/N；包含索引中的所有空间，与 FTS5 同口径 |

`maintained` 查询读取 df 和语料统计；`computed` 在查询中聚合文档表算 N/avgdl，并只对查询词的倒排行计数算 df。两种模式共用同一份词频，实验写入都维护统计。现算方式省掉统计维护是后续可选优化，本轮写入代价按维护版测量。

默认选 **maintained**。本子集查询均值 25.05 ms，现算为 413.78 ms；维护版把查询统计限制在一行语料和查询词的 df，避免每问聚合全库。两种模式的四项精度相同，选型主要看查询和写入成本。

一条查询用倒排表取所有 OR 命中，经 CTE 汇总每词分数和每文档分数，再关联主表应用全部过滤，最后排序并 LIMIT。查询没有逐候选回库，现算平均长度的整表聚合在数据库内完成。SQL 不接服务；大语料上现算统计的成本需要重新测量。

公式按 SQLite FTS5 写：

```text
tf = 标题权重 × 标题tf + 正文权重 × 正文tf
dl = 标题长度 + 正文长度
idf = ln((N-df+0.5)/(df+0.5)); 当 idf <= 0 时取 1e-6
score = Σ idf × tf × 2.2 / (tf + 1.2 × (0.25 + 0.75 × dl/avgdl))
```

k1=1.2、b=0.75，标题/正文默认权重按片段/页面/记忆/需求为 4:1、4:1、2:1、3:1。SQL 输出正向 double precision 分数，SQLite bm25 为负向，比较时取相反数。

词频每次最多写500行（2,000参数），整篇文档仍在同一个事务中；IDF和平均长度使用双精度。17,000词的独立长页面夹具同时核对原始分数、载荷、删除后统计归还。

预切词原样保存并折叠大小写。D 期主夹具的四组问题按文档 id 与 SQLite 对照原始分数到 1e-9；两种统计共 17 项通过。四类完整候选、载荷、各项过滤、小 LIMIT、owners、生命周期与批次重建均对照；词频、df、语料计数和长度也在故障注入中回滚。变音符保留，`cafe` 不匹配 `café`，此项与 SQLite unicode61 的变音符折叠不同。

| 操作 | 修改范围与事务 |
| --- | --- |
| 插入 | 一行文档、每个不同词的一行 tf；每个词的 df +1；N +1、总词数加文档长度 |
| 更新 | 按 id 读取旧长度、按 id 索引定位旧词；减旧 df/计数/长度、删除旧 tf 和文档，再写新内容 |
| 删除 | 按 id 减 df、删除归零 df，删除 tf 与文档，N -1、总词数减旧长度 |
| 重建 | 预切词按 200 文档一批 put；空实验表包含从零填充倒排及统计；与主表复制分开计时 |

写入经 db.ts 的 withinTx 加入调用方事务；独立调用时开启事务。每类的统计行锁保护跨文档计数与 df，使同类索引写入串行。并发写入吞吐及锁等待尚需生产配置下的规模实验。

### SQLite 分数的删除差异

`scripts/text-index-bm25-sqlite-stats.ts` 用五篇短文和一篇17,000词的长文核对SQLite3.53.1。删除长文后，映射表有五篇，FTS5的统计记录仍有六篇、17,005词；目标短文分数仍为-2.198250。纯SQL按当前文档即时增减N/df/长度；因此更新、删除之后的分数对照还受SQLite内容为空的删除表统计影响。

| 状态 | 可见文档 | 评分统计文档 | 评分统计词数 | SQLite目标短文分数 |
| --- | ---: | ---: | ---: | ---: |
| 五篇短文 | 5 | 5 | 5 | -1.098612 |
| 加入长文 | 6 | 6 | 17005 | -2.198250 |
| 删除长文 | 5 | 6 | 17005 | -2.198250 |

公开评测从新建索引开始；上述删除探针单独运行。原SQLite检索和测试保持原样。

### PostgreSQL 写法与 MySQL 8.0 对应

BM25 计算使用 CTE、JOIN、GROUP BY、SUM、AVG、CASE、LN、NULLIF、LIMIT，这些在 MySQL 8.0 也有。以下列出实际 PG 边界，不把 MySQL 对应写法算作实测。

| PostgreSQL 写法 | MySQL 8.0 对应 |
| --- | --- |
| `term/id text collate "C"` | term/id 使用 utf8mb4 的二进制排序规则，如 utf8mb4_0900_bin；需选择有界 VARCHAR 长度以建立复合键 |
| `cast(... as double precision)` | 使用 DOUBLE 表达式，如乘 `1e0` |
| `ON CONFLICT(term) DO UPDATE` | `ON DUPLICATE KEY UPDATE documents=documents+1`；INSERT SELECT 的来源使用别名，避开歧义 |
| `json_array_elements_text(cast(? as json))` | `JSON_TABLE(?, '$[*]' COLUMNS(value VARCHAR(...) PATH '$'))`；空数组仍为零行 |
| `SELECT ... FOR UPDATE` | 同样使用 FOR UPDATE，InnoDB 事务内锁语料统计行 |
| CREATE INDEX IF NOT EXISTS | 安装器先查 information_schema.statistics，确认索引不存在再 CREATE INDEX |
| 实验计量的 `pg_*_size`、regclass、pg_indexes | information_schema.tables/statistics 的容量数据和索引目录；不属于 BM25 打分 SQL |

### 只开全文

| 方式 | nDCG@10 (%) | Recall@10 (%) | Recall@50 (%) | MRR@10 (%) | 平均 (ms) | P95 (ms) |
| --- | --- | --- | --- | --- | --- | --- |
| SQLite FTS5 BM25 | 69.01 | 67.47 | 78.17 | 79.78 | 14.73 | 31.60 |
| PG 16 ts_rank(0) | 55.16 | 53.82 | 67.43 | 70.68 | 111.16 | 158.72 |
| 纯 SQL BM25 maintained | 69.01 | 67.47 | 78.17 | 79.78 | 25.05 | 66.64 |
| 纯 SQL BM25 computed | 69.01 | 67.47 | 78.17 | 79.78 | 413.78 | 525.26 |
| pg_textsearch 标题 4 份 | 68.98 | 67.46 | 77.83 | 79.79 | 96.00 | 16.42 |
| pg_textsearch 标题 1 份 | 69.02 | 67.36 | 78.08 | 80.09 | 11.40 | 14.59 |
| pg_textsearch 标题 1 份（独立实例复验） | 69.02 | 67.36 | 78.08 | 80.09 | 95.19 | 17.13 |

独立实例复验有6/400问超过一秒，耗时4.81–6.31秒；这组长尾把均值拉到95.19ms，P95为17.13ms。标题1份的前一组在标题4份之后运行，均值为11.40ms。慢题的缓存和执行计划成本尚需进一步拆解；两次计时均保留。

查询耗时包括同步驱动、候选载荷和材料去重；每问计时一次，P95 为 400 次计时的第 380 个值。纯 SQL 的两种统计使用相同索引和参数。结果以材料计算，每篇只有一个片段。

### 开向量融合

沿用 search.ts 的 RRF、材料权重和去重，全文权重 0.5，全文及向量候选预算均为 240。模型为 `Xenova/bge-small-zh-v1.5@75c43b069aac4d136ba6bc1122f995fedcfd2781` 的 q8，bge-zh 问题前缀和 CLS 池化、int8 索引都沿用现有流程。

| 方式 | nDCG@10 (%) | Recall@10 (%) | Recall@50 (%) | MRR@10 (%) | 平均 (ms) | P95 (ms) |
| --- | --- | --- | --- | --- | --- | --- |
| SQLite BM25 | 86.48 | 85.35 | 95.24 | 93.41 | 106.13 | 161.95 |
| PG ts_rank(0) | 83.94 | 83.66 | 94.83 | 92.37 | 159.93 | 259.67 |
| 纯 SQL BM25 maintained | 86.48 | 85.35 | 95.24 | 93.41 | 104.38 | 167.31 |
| pg_textsearch 标题 1 份 | 86.47 | 85.68 | 95.22 | 93.34 | 81.13 | 123.33 |

从零构建 17,086 个向量，耗时 **1269.4 秒**，剩余 0，错误为 0。模型 ONNX SHA-256 为 `15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc`。所有后端共用这份文档向量。

### 建库、写入与容量

全评测2568.56秒、最终SQL复验537.91秒、扩展独立复验170.55秒，合计54.62分钟。两次复验共用首次建成的向量。

建索引表前主表已复制完成。切词只在共同准备阶段做一次；PG 的索引构建时间都从预切词起算。纯 SQL 和扩展按200篇事务写入；ts_rank 的单条 put 在本轮逐篇自动提交。SQLite 首次建库仍包含主表、切词和 FTS，因此只作流程耗时记录。

| 阶段 | 耗时 (s) |
| --- | --- |
| SQLite 主表、切词与全文 | 55.07 |
| PG 16 主表复制 | 18.20 |
| tsvector + GIN 预切词写入 | 45.03 |
| 纯 SQL 倒排、长度、df 和统计 | 204.57 |
| pg_textsearch 标题4份：装入预切词文档 | 4.75 |
| pg_textsearch 标题4份：CREATE INDEX | 10.34 |
| pg_textsearch 标题1份：装入预切词文档 | 4.16 |
| pg_textsearch 标题1份：CREATE INDEX | 9.20 |
| pg_textsearch 标题1份（独立实例）：装入预切词文档 | 4.74 |
| pg_textsearch 标题1份（独立实例）：CREATE INDEX | 9.19 |
| 三批评测主脚本合计 | 3277.02 |

| 纯SQL实现 | 建库(s) | 维护查询(ms) | 现算查询(ms) | 插入(ms) | 更新(ms) | 删除(ms) |
| --- | --- | --- | --- | --- | --- | --- |
| 原型：整篇词频一次写入、numeric | 560.54 | 31.01 | 408.83 | 37.69 | 43.80 | 8.16 |
| 最终：500行分批、double | 204.57 | 25.05 | 413.78 | 14.25 | 23.23 | 9.76 |

| 方式 | 表 (MiB) | 索引 (MiB) | 合计 (MiB) |
| --- | --- | --- | --- |
| tsvector + GIN | 107.02 | 74.84 | 181.86 |
| 纯 SQL 四表合计 | 380.97 | 350.26 | 731.23 |
| pg_textsearch 标题4份 | 42.97 | 159.99 | 202.96 |
| pg_textsearch 标题1份 | 45.37 | 159.11 | 204.48 |
| pg_textsearch 标题1份（独立实例） | 45.38 | 159.11 | 204.49 |

容量为建库完成、写入探针之前的 `pg_table_size` / `pg_indexes_size`，表容量包括 TOAST 与辅助页。纯 SQL 总量包括文档、tf、df 和统计四表；GIN 与扩展包含各自的文档表。只报其中的索引容量也不足以比较总存储成本。

| 方式 | 次数/操作 | 插入均值 (ms) | 更新均值 (ms) | 删除均值 (ms) |
| --- | --- | --- | --- | --- |
| tsvector + GIN | 1000 | 2.50 | 2.57 | 0.13 |
| 纯 SQL maintained | 1000 | 14.25 | 23.23 | 9.76 |
| pg_textsearch 标题4份 | 1000 | 1.61 | 1.98 | 0.21 |
| pg_textsearch 标题1份（独立实例） | 1000 | 1.55 | 1.90 | 0.21 |

插入/更新/删除各 1,000 次，样本取语料前 1,000 篇，沿用相同预切词和独立索引业务 id。每次是单篇调用及事务提交，计入同步驱动往返和索引/统计维护，主表不计；更新在正文加一个词，删除清除这批样本。纯 SQL 探针后 N 与总长度再次对照实际文档表。

临时 PG 沿用 8 MB shared_buffers、1 MB work_mem、关闭 fsync/synchronous_commit/full_page_writes 的配置；扩展禁止并行建索引。进程 nice=15；PG 查询阶段限制两个 CPU。向量构建使用默认 ONNX 线程数；过程中 CPU 上限从两个逐步调整至八个，以完成限时测量。所有进程保留 nice=15。容量和计时对应本轮公开小子集，不代表生产持久写盘或并发吞吐。

### 复现与检查

```bash
node scripts/bench/fetch.ts t2retrieval
node scripts/text-index-bm25-sqlite-stats.ts .scratch/bm25/sqlite-stats.json
node --input-type=module -e 'import {installDriver} from "./src/core/sql-driver/dependencies.ts"; installDriver(".scratch/bm25/driver",{osdk:false});'
osdk install conda:postgresql@17.12 -y
PG17="$(osdk where conda:postgresql@17.12)"
mkdir -p .scratch/bm25
git clone https://github.com/timescale/pg_textsearch.git .scratch/bm25/pg_textsearch
git -C .scratch/bm25/pg_textsearch checkout e3ca20b3d40ad0319f506c1998966b8dfcfcbf01
PG_CONFIG="$PG17/bin/pg_config" nice -n 15 make -C .scratch/bm25/pg_textsearch -j2 CC=gcc with_llvm=no
cp -a "$PG17" .scratch/bm25/runtime
PG_CONFIG="$PG17/bin/pg_config" make -C .scratch/bm25/pg_textsearch install CC=gcc with_llvm=no pkglibdir="$PWD/.scratch/bm25/runtime/lib" datadir="$PWD/.scratch/bm25/runtime/share"
export OMEM_PG_BIN="$(osdk where conda:postgresql@16.16)/bin"
export OMEM_SQL_DRIVER_DIR="$PWD/.scratch/bm25/driver"
export OMEM_PG_BM25_RUNTIME="$PWD/.scratch/bm25/runtime"
# 模型下载步骤沿用上一节，将文件放到 .scratch/bm25/model。
# Linux 上用 taskset -c <两个可用CPU> 限制下一条命令；子进程继承该限制。
nice -n 15 node scripts/eval-text-index-bm25.ts .scratch/bench/t2retrieval/corpus.jsonl .scratch/bench/t2retrieval/queries.jsonl --home .scratch/bm25/eval --vector --model "$PWD/.scratch/bm25/model" --extension-runtime .scratch/bm25/runtime --output .scratch/bm25/results.json
# 复验时复用同一语料库和向量，只重复指定路线。
# node scripts/eval-text-index-bm25.ts <同一corpus> <同一queries> --home .scratch/bm25/eval --vector --model "$PWD/.scratch/bm25/model" --sql-only --output .scratch/bm25/results-sql-final.json
# 扩展单独复验使用 --extension-only --extension-runtime .scratch/bm25/runtime。
nice -n 15 npm run typecheck
nice -n 15 npx vitest run test/text-index*.test.ts test/sql-*.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile=.scratch/bm25/tests.json
node scripts/sql-inventory.ts --check
nice -n 15 npm run build
```

`npm run typecheck`、上述 Vitest 命令、`node scripts/sql-inventory.ts --check`、`npm run build` 均通过。Vitest **36文件 / 450 通过 / 0 失败 / 0 跳过**；实际运行 PG16.16 与扩展 PG17.12。原 `test/text-index.test.ts` 和 `test/text-index-postgres.test.ts` 保持原样并通过。SQL 清单为 5,630 个执行点（静态4,966、动态664、连接4）。

SQL 清单按要求重生成：动态执行点增加 16，ON CONFLICT 增加 1，JSON 展开被清单记作 other-sqlite 增加 2。所有新增 SQL 经 db.ts，连接数保持 4；没有修改 PostgreSQL 基线、deferred、驱动或方言层。

临时 PG 由 withPostgres 的 finally 和信号处理停止并删除。评测与检查结束后核对 postgres 进程和本轮集群目录均为 0；源码、私有运行时、模型、实验驱动与语料/评测库副本已清理。结果 JSON 留在 `.scratch/bm25/`。

### 建议与还需测量的点

建议把 **pg_textsearch 作为可选 BM25 能力**：PG17+ 且部署允许扩展时，先解决独立实例复验的慢题，再采用它。全文69.02%、融合86.47%与SQLite接近；总容量204.49MiB，插入/更新/删除均值1.55/1.90/0.21ms。相对纯SQL，容量和写入成本更低。

**扩展不可用时，向量开启的默认路线建议保留 ts_rank(0)**。融合83.94%，与SQLite差2.54个百分点；总容量181.86MiB，写入成本较低。**需要关闭向量并保持全文精度时，建议用纯SQL maintained**：全文69.01%，平均25.05ms；代价是731.23MiB和14.25/23.23/9.76ms的插入/更新/删除。现算统计平均413.78ms，精度相同，因此默认选维护统计。

这些是选型建议，服务后端由用户决定。

扩展测的是开发版与 PG 17.12，只在片段上测量；托管数据库是否上架、稳定版升级/备份恢复、RLS 与高选择性过滤的性能尚需逐环境验证。纯 SQL 的统计行锁可能限制并发写入，现算统计在大语料上的代价也需规模实验。MySQL 对应写法只列出，未运行。纯SQL容量和写入按维护统计版测量，现算模式只对照查询成本。

本轮只量公开 T2 自然语言子集，精确代码标识符和其他语料需另做公开对照。服务接入与基线初始化仍待决定。


## 慢问题和排序选择（2026-12-07）

三种排序已实现独立的 PostgreSQL 后端、自动选择和可恢复切换。原六个慢题由缺主表统计的执行计划造成；刷新统计后，扩展恢复 Top-K，正式后端400问平均 **12.93 ms**、P95 **17.11 ms**，最慢 **30.61 ms**，nDCG@10 **69.02%**。

实际运行日期为 **2026-12-06（Asia/Shanghai）**。沿用17,086篇、400问、种子7、全文预算240的同一T2子集；两份输入SHA-256与上一轮一致。扩展为PG17.12 / pg_textsearch 1.7.0-dev，源码仍为 `e3ca20b3d40ad0319f506c1998966b8dfcfcbf01`。SQL并发写使用PG16.16。

### 慢题原因和处理

缺统计时，材料表过滤估计113行、实际17,086行。六题均先扫描片段和材料，再对全文表主键探测17,086次；匹配文档逐条调用独立BM25打分，最后Sort截断。计划没有使用BM25排序索引，因此成本落在逐行取文和打分。

补齐统计后，计划使用 `chunks_pg_textsearch_idx` 的有序索引扫描和 Incremental Sort。原六题各读取约241–243个匹配候选，正文和材料用主键取回；按业务id处理同分。没有为了凑满候选而反复扩大的长尾。

正式代码把ANALYZE接到扩展每类重建完成的位置：刷新索引表和对应主表，片段额外刷新材料表。查询保留直接JOIN、截断前过滤与完整投影；无需改默认候选预算、索引参数或服务器开关。扩展的预加载与simple配置仍是独立前提。

| 问题id | 上一轮查询(ms) | 固定缺统计复现(ms) | 复现EXPLAIN(ms) | 最终查询(ms) | 最终EXPLAIN(ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| 10884 | 6309.92 | 6353.61 | 6311.10 | 17.26 | 6.72 |
| 6132 | 5843.66 | 5778.36 | 5706.84 | 30.61 | 4.18 |
| 10252 | 5801.21 | 5566.52 | 6074.38 | 15.11 | 5.05 |
| 13622 | 5647.88 | 5954.99 | 5841.84 | 15.31 | 4.18 |
| 9742 | 4832.52 | 4857.10 | 5336.67 | 13.70 | 4.80 |
| 14387 | 4813.10 | 4844.02 | 4885.78 | 15.17 | 4.11 |

为让六题的坏计划保持稳定，复现只在临时实例关闭autovacuum；处理后的实例也保持这个条件，显式ANALYZE后再测。固定缺统计的一列只测原六题，均值5559.10ms，不能和400问均值混用。EXPLAIN在计时之后执行，包含BUFFERS；完整计划作为交付产物保留。

| 400问的方式 | nDCG@10 (%) | 平均(ms) | P95(ms) | 最慢(ms) |
| --- | ---: | ---: | ---: | ---: |
| 上一轮独立扩展复验 | 69.02 | 95.19 | 17.13 | 6309.92 |
| 本轮正式后端，重建后刷新统计 | 69.02 | 12.93 | 17.11 | 30.61 |

最终时延计入实际 `PostgresPgTextsearchIndex.query` 的查询事务、simple局部设置、同步驱动与完整载荷。393/400问的240个候选id序列与上一轮标题一份的扩展完全一致。其余7问只在第21位或之后调整顺序；400问候选集合和前10序列都保持一致。向量融合和其他两种排序的全量质量沿用上一轮；本轮复测扩展全文与并发写。

最慢10问均来自同一公开queries.jsonl：

| 问题id | 问题 | 最终查询(ms) |
| --- | --- | ---: |
| 6132 | 戒酒的过程 | 30.61 |
| 11457 | 正宗芥丝的腌制方法 | 24.65 |
| 1169 | 国家对煤矿深度有规定 | 24.60 |
| 23105 | 车载手摇千斤顶怎么用图解 | 24.16 |
| 1112 | 组织生活会流程 | 22.12 |
| 17338 | 人人争当文明使者的浓厚气氛,努力使什么基本道德规范 | 20.87 |
| 12527 | 法已规定不可违反,这是法律保护原则的要求 | 19.98 |
| 15343 | 我们党作为百年大党,为什么必须始终牢记初心和使命 | 19.18 |
| 7251 | 开衫是什么意思 | 18.47 |
| 4284 | 法制频道如何让孩子更好学习的回放 | 18.46 |

### 纯 SQL BM25 并发写

样本取同一子集前1,000篇的预切词。一个写者写1,000篇；四个写者同时各写1,000篇，业务id互不重叠。每篇单独调用put并提交；统计和倒排仍在同一事务。单写者测量与四写者测量各从空索引开始，不计主表写入。

| 计数实现 | 写者 | 篇数 | 总耗时(s) | 吞吐(篇/s) | 单篇平均(ms) | 单篇P95(ms) | 采样锁等待(写者·s) | 最多等待写者 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 单行计数 | 1 | 1000 | 25.65 | 38.99 | 25.64 | 78.98 | 0.00 | 0 |
| 单行计数 | 4 | 4000 | 129.22 | 30.95 | 128.89 | 299.73 | 377.19 | 3 |
| 16片计数 | 1 | 1000 | 32.71 | 30.57 | 32.71 | 105.00 | 0.00 | 0 |
| 16片计数 | 4 | 4000 | 76.79 | 52.09 | 76.13 | 219.51 | 33.17 | 3 |

单行计数的四写者单篇延迟是单写者的5.03倍，最多三个写者排队。N/总长度与词文档频次一起分16片后，四写者吞吐提升68.3%，单篇平均下降40.9%，采样锁等待下降91.2%。单写者代价增加，四写者仍受CPU和同片冲突影响。

按业务id的稳定散列选片，批量写入按片号升序锁定，防止跨片死锁。查询只汇总16条语料统计，并按查询词汇总各片df；N/总长度、df和词频一起回滚。四写者结束后N=4,000，总长度=2,785,128，与实际表一致；原BM25分数对照继续通过到1e-9。

锁等待每10ms查询这批写者的 `pg_stat_activity`，累计等待写者数乘采样间隔；它是采样估计，不是数据库逐次锁时间。PG临时配置仍是8MiB shared_buffers、1MiB work_mem、关闭持久写盘；评测nice=15并限制两个CPU。吞吐与容量的生产环境取舍仍需使用持久写盘和真实负载验证。

### 自动选择和切换

| 配置与条件 | 排序 | 处理 |
| --- | --- | --- |
| auto，PG17+、已预加载、扩展已装或可安装 | pg_textsearch | 本轮慢题已解决，代码开关允许auto选择 |
| auto，扩展不可用，实际向量提供者可用 | ts_rank(0) | 保留较低容量和写入成本 |
| auto，扩展不可用，向量不可用 | 纯SQL BM25 | 默认维护统计，全文质量优先 |
| 强制ts_rank / bm25 | 指定排序 | 直接采用配置 |
| 强制pg_textsearch，条件满足 | pg_textsearch | 慢题开关仅限制auto |
| 强制pg_textsearch，条件不满足 | 回到auto | 记回退事故，服务继续启动 |

配置为 `database.postgres.textRanking`，默认auto；不传给数据库连接。库内一行 `text_index_state` 记录当前排序、在建排序、类型和游标。新排序在旧索引旁按100条批次重建，同事务双写和推进游标；完成四类后原子切换并删旧表。重启从已提交游标继续，改目标则清理未完成表后重建。

三后端共用 owners、结构化可见性过滤和投影；扩展四类夹具、D期及SQL BM25夹具均保持集合与回滚断言。扩展默认一份标题词/正文词；显式字段权重按同语料的字段分数加权，与SQL BM25的加权词频公式不同。服务查询和SQLite索引仍走原入口；下一期从 `preparePostgresTextIndex` 接数据库门面。

### 复现和检查

```bash
export OMEM_SQL_DRIVER_DIR="$PWD/.scratch/pg-select/driver"
export OMEM_PG_BM25_RUNTIME="$PWD/.scratch/pg-select/runtime"
# 语料、临时驱动与PG17扩展准备沿用上一节，只换临时目录。
nice -n 15 node scripts/eval-text-index-pg-plans.ts .scratch/pg-select/bench/t2retrieval/corpus.jsonl .scratch/pg-select/bench/t2retrieval/queries.jsonl .scratch/pg-select/runtime .scratch/pg-select/eval .scratch/pg-select/results.json --slow-baseline
# 已核对过的批次可用 --only-backend 只重复正式后端400问。
nice -n 15 node scripts/bench-text-index-writes.ts .scratch/pg-select/write-records.json .scratch/pg-select/writes.json
npm run typecheck
npx vitest run test/text-index*.test.ts test/sql-*.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts test/health.test.ts test/setup.test.ts --maxWorkers=2
node scripts/sql-inventory.ts --check
npm run build
```

| 检查 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过，退出0 |
| 上述指定Vitest命令，提供临时PG驱动与扩展运行时 | 41文件：40通过、1失败；580例：579通过、1例SSH拉取超过原20秒限制、0跳过 |
| `nice -n 15 npx vitest run test/pull-complete.test.ts --maxWorkers=2` | 同一代码单独复跑：20通过、0失败、0跳过；原超时的SSH用例13.49秒 |
| `node scripts/sql-inventory.ts --check` | 通过，退出0：SQL5653、静态4981、动态672、连接4；按清单脚本更新基线，新增查询均经数据库入口 |
| `nice -n 15 npm run build` | 通过，退出0 |
| 临时环境收尾 | 本轮源码、运行时、驱动、语料副本与评测库已清理；进程表中postgres为0，保留逐问测量和测试结果附件 |

本轮没有接服务数据库入口、没有改变SQLite的全文行为。扩展仍是开发版；高选择性过滤、大规模语料、托管数据库权限及备份恢复需在部署环境验。分片后的全量容量和向量融合未重测，沿用上一轮质量与容量数据作背景。临时实例与源码/运行时的收尾结果见验证记录。
