# TextIndex SQLite：C 期交付

2026-12-06。分支 `feat/text-index`。四类全文索引的写入、查询和三张行号映射集中到 SQLite 实现；现有候选、排序、分数和事务边界保持不变。

从 `src/search/text-index.ts` 读接口，`src/search/sqlite-text-index.ts` 读 SQLite，`src/search/text-reindex.ts` 读批次。对照测试是 `test/text-index.test.ts`，改前数据固定在 `test/fixtures/text-index-baseline.json.gz`（gzip 压缩的 JSON）。原始清单见 [迁移设计](sql-triggers-fts-plan.md)。

## 14 处写语句与独立入口

下表编号按设计文档“原始写语句与调用路径”的顺序；位置保留抽取前的行号，便于对照。索引实现通过 `src/core/db.ts` 的入口执行 SQL。

| 编号 | 原始位置 | 原操作 | 现在经过的入口 |
| --- | --- | --- | --- |
| 1 | `src/sources/store.ts:199` | 片段 FTS INSERT | `writeIndex` → `put('chunk')`，id 取片段 INSERT 的实际结果 |
| 2 | `src/sources/store.ts:222` | 片段 FTS DELETE | `clearIndex` → `remove('chunk')`，仍先删索引再删主表 |
| 3 | `src/sources/duplicates.ts:134` | 重定向 FTS DELETE | `mergePair` → `remove('chunk')`，保留合并事务 |
| 4 | `src/wiki/store.ts:123` | 页面 FTS DELETE | `indexPageText` → `put('page')` 内部替换 |
| 5 | `src/wiki/store.ts:125` | 页面 FTS INSERT | 同上，复用或分配映射 |
| 6 | `src/wiki/store.ts:173` | 页面删除 FTS DELETE | `removeIndex` → `remove('page')` |
| 7 | `src/search/asks-index.ts:22` | 启动页面批次 FTS DELETE | `reindex('page', job: 'asks-upgrade')` → `put` 内部替换 |
| 8 | `src/search/asks-index.ts:23` | 启动页面批次 FTS INSERT | 同上，问法、索引和游标同批提交 |
| 9 | `src/memory/store.ts:96` | 记忆 FTS DELETE | `reindexMemory` → `put('memory')` 内部替换 |
| 10 | `src/memory/store.ts:98` | 记忆 FTS INSERT | 同上，复用或分配映射 |
| 11 | `src/search/asks-index.ts:35` | 启动记忆批次 FTS DELETE | `reindex('memory', job: 'asks-upgrade')` → `put` 内部替换 |
| 12 | `src/search/asks-index.ts:36` | 启动记忆批次 FTS INSERT | 同上，保留 `asks=asks` 触发更新 |
| 13 | `src/items/requirements.ts:149` | 需求 FTS DELETE | active 且非 test 走 `put` 替换，其余走 `remove` |
| 14 | `src/items/requirements.ts:155` | 需求 FTS INSERT | `indexReq` → `put('requirement')` |

独立调用路径也全部沿用上述入口：

- **材料**：新增、覆盖、`reindexSource`、墓碑删除、单个和批量清除；重复文档合并、普通重定向及 pull 的覆盖与重定向清理。
- **页面**：保存、文件同步、移动、链接和别名改写、追加或替换问法；删除、同步清理、移动旧路径。pull 后文件合并仍在数据事务结束后同步页面。
- **记忆**：新增、更正、正文编辑、问法修改及 pull 后重建。取代和撤回仍保留旧索引与映射，由查询的状态条件过滤。
- **需求**：批量新增、修改、删除、恢复、祖先路径变化及 pull 后重建，仍只索引 active 的非 test 节点。
- **启动**：`rebuildAsksIndexBatch` 只读 checkpoint 并调用批次接口，不再访问 FTS 或映射。

`page_rowids`、`memory_rowids`、`req_rowids` 的分配、复用、删除、查询 JOIN 和升级扫描 JOIN 都在 SQLite 实现中。`put` 保留已有映射；`remove` 删除对应索引和映射。片段直接使用真实整数主键，接口传十进制字符串。

## 实际接口与草案差异

```ts
type TextKind = 'chunk' | 'page' | 'memory' | 'requirement';
type TextRecord = {
  id: string; spaceId: string; titleTerms: string[]; bodyTerms: string[];
};
type TextQuery = {
  terms: string[]; spaces?: string[]; limit: number;
  visibility?: TextVisibility; weights?: [number, number];
};
type TextBatch = { job: 'asks-upgrade' | 'full'; after: string; limit: number };
type TextBatchResult = {
  scanned: number; indexed: number; nextCursor: string; done: boolean;
};
interface TextIndex {
  create(kind: TextKind): void;
  put(kind: TextKind, records: TextRecord[]): void;
  remove(kind: TextKind, ids: string[]): void;
  query<K extends TextKind>(kind: K, args: TextQuery): TextMatch<K>[];
  rebuild(kind: TextKind): Promise<void>;
  reindex(kind: TextKind, args: TextBatch): TextBatchResult;
}
// TextMatch<K>: { id: string; rank: number; score: number; data: TextData[K] }
```

- **候选载荷**：`query` 附带该类候选所需正文和元数据，避免按 id 逐条回库。名次从 0 开始，score 是原始排序分数；RRF 继续只用名次。相似记忆对外仍返回原来的四个字段。
- **默认参数**：`spaces` 缺省查全部，空数组无候选。`visibility` 和标题/正文比例可省略；默认比例仍是片段和页面 4:1、记忆 2:1、需求 3:1。
- **结构化过滤**：`TextVisibility` 提供排除空间、材料类型、材料 id、忽略档、历史状态、排除记录、排除运行和 as-of 时间，不接受 SQL 或回调。它只承接原查询中的过滤，不提前执行原来的后置权限回调。
- **批次与全重建**：每批 1–500 条，默认全重建每批 100 条；`rebuild` 返回 Promise，在批次间让出事件循环。`full` 读取全部主表对应记录并修复缺映射；页面缺文件时删除索引和映射。它不重新切分材料，材料片段重建仍用 `reindexSource`。
- **游标归属**：升级任务持久化原 `asks_fts_cursor`，空页面批次转记忆，空记忆批次删除 checkpoint。`full` 的 `nextCursor` 交给调用者，便捷 `rebuild` 从头逐批执行，没有新增持久任务或管理命令。

`queryTerms` 保留原来的去重、停词回退和 64 词上限。接口只传词数组；SQLite 内部生成原 OR 查询、BM25、整数行号及两列词表。前缀字符串仍按原来的整词规则检索，没有新增前缀操作符。

写操作不额外开事务。`put('chunk')` 支持按稳定主键替换，内部先删后插；正常材料写入的 id 来自新插入的片段，删除没有旧匹配行。`create` 供显式初始化使用，启动升级不调用 DDL；历史迁移原样保留。

## 行为对照结果

初始夹具有两个空间、120 份材料、240 个片段、120 个页面、120 条记忆、120 个需求。中文、英文、驼峰和下划线词混合，11 条查询与 7 种过滤组合，共 77 组。

初始、删改后、升级后、pull 后四个 checkpoint 的 **308 组融合候选 id、顺序和分数完全相同**。四张索引的成员、三张映射的逐行记录，以及所有词、列和词位也完全相同。额外用七个原始查询契约比较新接口的业务 id、名次和 BM25 分数，全部相同。

回滚和恢复覆盖：缺页面文件仍推进扫描游标；缺映射不扩大升级范围；批次失败回滚问法、索引和 checkpoint，重新打开库后继续；pull dry-run 不改索引，合并中索引写失败后五张主表、映射和索引整体回滚。

## 公开集与规模耗时

语料沿用 [evaluation.md](../../evaluation.md) 的 C-MTEB/T2Retrieval dev 固定种子 7 子集：17,086 篇、400 问。前后分别建独立库，只开全文检索，关闭向量和重排。

| 指标 | 改前 | 改后 |
| --- | ---: | ---: |
| nDCG@10（%） | 69.01 | 69.01 |
| Recall@10（%） | 67.47 | 67.47 |
| Recall@50（%） | 78.17 | 78.17 |
| MRR@10（%） | 79.78 | 79.78 |
| 平均查询（ms） | 39.8 | 40.3 |
| 索引 17,086 篇（s） | 59.4 | 65.1 |

规模测试复制同一语料 4 份，共 68,344 份材料、68,344 个片段，库约 710 MB；30 条查询。脚本其余通道使用 8 维随机测试向量，不加载模型。建库总耗时包括索引和测试向量准备。

| 指标 | 改前 | 改后 |
| --- | ---: | ---: |
| 建库总耗时（s） | 284 | 252 |
| 单空间全文 p50 / p90（ms） | 24 / 70 | 19 / 63 |
| 全空间全文 p50 / p90（ms） | 28 / 85 | 27 / 79 |

查询延迟保持同一量级，规模测量未出现退化。耗时是共享机器上的单次运行，公开集建索引的增加与规模建库的减少都保留实测值；这些数字不作为稳定性能提升的结论。

## 检查命令与结果

下列路径均相对仓库根。语料在独立的 `.scratch/text-index/` 中，前后库分别创建；没有访问服务的数据目录。

```bash
node scripts/eval-retrieval.ts .scratch/text-index/corpus.jsonl .scratch/text-index/queries.jsonl --home .scratch/text-index/eval-before
node scripts/eval-retrieval.ts .scratch/text-index/corpus.jsonl .scratch/text-index/queries.jsonl --home .scratch/text-index/eval-after
node scripts/bench-scale.ts .scratch/text-index/corpus.jsonl --copies 4 --dims 8 --queries .scratch/text-index/queries.jsonl --home .scratch/text-index/bench-before
node scripts/bench-scale.ts .scratch/text-index/corpus.jsonl --copies 4 --dims 8 --queries .scratch/text-index/queries.jsonl --home .scratch/text-index/bench-after
npm run typecheck
node scripts/sql-inventory.ts --update-baseline
node scripts/sql-inventory.ts --check
npm run build
```

以上命令均通过。SQL 清单 5,593 个执行点，静态 4,956、动态 637；`MATCH`、`bm25` 来源字面量各 7 → 1，rowid 128 → 108。动态语句 632 → 637 来自四类索引共用表名模板，FTS5 字面量 2 → 3 来自显式 `create`；没有新增迁移。

```bash
npx vitest run test/text-index.test.ts test/sql-inventory.test.ts test/core-v2.test.ts test/tokenize.test.ts test/asks-store.test.ts test/asks-search.test.ts test/memory-quality.test.ts test/memory-recall-scope.test.ts test/source-duplicates.test.ts test/wiki-tree.test.ts test/wiki-page-asof.test.ts test/requirements.test.ts test/pull.test.ts test/pull-incremental.test.ts test/search-process.test.ts test/search-present.test.ts test/search-providers.test.ts test/search-log.test.ts test/conversation-review.test.ts test/threads.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2
npx vitest run test/text-index.test.ts test/library.test.ts test/source-purge-index.test.ts test/embeddings.test.ts test/attention.test.ts test/source-catalog.test.ts --maxWorkers=2
npx vitest run test/text-index.test.ts test/memory-quality.test.ts --maxWorkers=2
```

三批分别为 **25 文件 / 218 通过、6 文件 / 34 通过、2 文件 / 12 通过**，失败和跳过均为 0。第一条命令里的 `test/core-v2.test.ts` 在当前仓库不存在，Vitest 没有计入文件数；材料主测试实际在第二批的 `test/library.test.ts`。共覆盖 30 个不同文件，重复的文件按最新一批结果核对。会话、召回和运行路径使用假 ACP 或测试桩。

## 保留的现有问题与 D 期建议

| 现有问题 | 本轮行为 | 建议另做的修正 |
| --- | --- | --- |
| 页面删除、文件同步清理、移动旧 id 的数据库删除没有外层事务 | 原来的逐条提交；`removeIndex` 仍先删索引和映射，再删页面、链接、引用 | 把数据库删除整体包进 `tx`；文件操作按原流程独立处理，增加故障注入回滚用例 |
| `updateMemoryText`、`replaceMemoryAsks` 主表 UPDATE 和索引替换分开提交 | 保留原时机；新增和更正仍在原事务内 | 让主表、索引和问法触发更新进入同一 `tx`，再验编辑失败整体回滚 |
| `shared.filter` 和 `opts.visible` 在各召回路由 topN 后执行 | 空间、类型和主表状态仍在 SQL 截断前；权限回调仍在原处 | 把可表达的授权范围转成结构化过滤，在索引候选截断前生效；单独验高排名不可见记录不会挤掉可见命中 |
| 记忆复核的 `replacing` 在候选截断后排除 | 原样保留 | 独立改为查询过滤，再验重复检测候选预算 |

本轮仅交付 SQLite。PostgreSQL、MySQL、外部检索、驱动选择、正式初始化命令和持久 full 重建任务均没有接入；现有故障修正另行交办。索引和映射仍在历史 SQLite 迁移中建表，没有新迁移、依赖、网页、README 或文档站改动。

D 期建议实现 `TextIndexBackend`，共用批次协调和序列化查询参数。PostgreSQL 先用 `simple` 的 tsvector、GIN 和 ts_rank，按标题/正文比例归一化权重；映射分配用真实 `RETURNING` 结果，主表与索引仍同连接、同事务。

先跑 Unicode 变音符、中文双字、标识符、停词、同分排序和七类过滤夹具。再用这份公开子集报告 SQLite、PG 和融合后的数字，观察 topN 候选预算；达到可接受的结果后再决定 BM25。PG 排序与 SQLite 是否足够接近，仍需 D 期实测。
