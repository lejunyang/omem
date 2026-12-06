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
