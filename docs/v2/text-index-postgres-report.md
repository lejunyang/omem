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

- **严格比较**：主夹具的过滤候选集合、载荷和生命周期成员没有放宽；C 期 308 组顺序、分数、词位和映射仍按原 gzip 基准逐项相等。
- **算法差异**：PG 与 SQLite 的顺序、原始分数不要求相等，按交办要求逐问报告前 10/60 重合率。
- **变音符**：专门的 `café` 夹具确认 PG simple 保留重音，`cafe` 不命中 `café`；SQLite unicode61 会移除这类变音符。此差异单列，没有把它改成主夹具的集合例外。

大小写、停词直查、精确标识符、无前缀匹配、OR、特殊字符及相等权重的稳定同分排序都有真实 PG 用例。

## 公开数据集与全部数字

数据沿用 [evaluation.md](evaluation.md) 的 C-MTEB/T2Retrieval dev 子集：固定种子 7，全部相关文档加 15,000 篇干扰，共 17,086 篇、400 问。许可 Apache-2.0。关闭向量、符号、插件检索和重排；每份材料只取一个片段，按材料计算指标。实际 PG 版本为 16.16。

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

历史 [evaluation.md](evaluation.md) 的 SQLite 融合为 86.61%，本轮为 86.48%。这 0.13 个百分点的历史变化还需逐项对照；本轮三个后端组合均使用相同代码、预算 240 和同一向量索引。

## BM25 测量（2026-12-07）

实际测量日期为 2026-12-06（Asia/Shanghai）。BM25 只在独立实验中使用，服务仍选 SQLite，原 PostgreSQL 后端继续使用 ts_rank(0)。

### 纯 SQL 实现

`src/search/postgres-bm25-text-index.ts` 实现独立的 TextIndexBackend，DDL 在 `schema/postgres/text-index-bm25.sql`，由 `scripts/sql-pg-bm25-schema.ts` 生成。四类文档分别保存长度表、倒排词频表、df 表和一行语料统计；不安装到应用基线，也不参与同步。

查询先经词索引取匹配行，按词汇总分数，再关联主表应用全部过滤，最后 LIMIT。统计可选 `maintained`（默认）或 `computed`。两种查询共用同一份词频；写入都维护统计，现算模式用于对照查询成本。

公式与 SQLite FTS5 对齐：`tf = 标题权重 × 标题词频 + 正文权重 × 正文词频`；`dl = 标题长度 + 正文长度`；`idf = ln((N-df+0.5)/(df+0.5))`，非正值取 1e-6；每词贡献 `idf × tf × 2.2 / (tf + 1.2 × (0.25 + 0.75 × dl/avgdl))`。默认权重按片段/页面/记忆/需求为 4:1、4:1、2:1、3:1。

put/remove 经 db.ts 的 withinTx 加入调用方事务；独立调用时自行开启事务。语料统计行锁串行化同类索引写入，词频、df、长度与计数一同提交或回滚。更新先减去旧文档，再写新文档；按文档 id 的词频索引限制删除范围。词频每次最多写 500 行，限制调用参数和 SQL 模板数量；IDF 与平均长度使用双精度，和 SQLite 的计算口径一致。

`test/text-index-bm25.test.ts` 复用 D 期原夹具，两种统计模式共 17 项通过：完整候选、每项过滤、四类生命周期、批次重建与回滚均对照 SQLite；四组问题的原始分数按 id 对照到 1e-9。保留预切词并折叠大小写；变音符保留，因此 cafe/café 与 SQLite unicode61 的折叠行为不同。

SQL 清单按要求重生成：动态语句增加 16，ON CONFLICT 增加 1，JSON 数组展开被清单记作 other-sqlite 增加 2。新增执行全部经 db.ts，连接数量保持 4；基线登记的是实验后端实际使用的 PG 写法。
