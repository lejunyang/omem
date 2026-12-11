# 重构第 0 期：重复度与未使用代码度量

| 范围 / 最小片段 | 行重复率 | 词重复率 | 克隆数 | 重复行 / 扫描行 | 重复词 / 扫描词 |
| --- | --- | --- | --- | --- | --- |
| `src` / 50 token | 0.872% | 0.589% | 241 | 2,028 / 232,597 | 16,951 / 2,877,871 |
| `web/src` / 50 token | 1.743% | 1.058% | 221 | 2,404 / 137,888 | 16,459 / 1,556,321 |
| `test` / 50 token | 2.986% | 2.192% | 558 | 4,333 / 145,092 | 48,662 / 2,219,602 |
| `src` / 100 token | 0.161% | 0.154% | 36 | 374 / 232,436 | 4,442 / 2,877,124 |

后端的短片段重复较分散，100 token 门槛把克隆数从 241 降到 36。网页的重复主要集中在列表编辑页的样式，测试里的重复主要是相同契约的多实现验证。重复片段行数是定位线索，删减量还要按业务行为判断。

度量日期为 **2026-12-12（Asia/Shanghai）**，扫描代码来自 `feat/restructure-measure` 的 `d31d4d100a6149edf263653266bb0912ef289655`。工具为 jscpd **5.4.3**、Knip **6.55.0**，环境为 Node **24.18.1**、pnpm **11.28.5**。

## 1. 按词比对的重复度

### 1.1 口径与命令

jscpd 5.4.3 开启 `--ignore-identifiers=consistent`，把一一对应的标识符改名识别为 Type-2 克隆。`weak` 模式忽略空白和注释，保留字符串、数字与操作符；没有开启字面量归一或语义模型。50 token、5 行同时作为门槛，100 token 对照保留其余参数。

`src` 的 241 处包含 46 处 exact、195 处 renamed；`web/src` 的 221 处包含 72 处 exact、149 处 renamed；`test` 的 558 处各为 278、280。100 token 对照的 36 处各为 7、29。两边在同一文件里的克隆也计入。

以下命令在仓库根目录执行。临时目录由 `mktemp` 创建，下载只进入工具缓存，不改项目依赖；四次扫描退出码均为 **0**。

```bash
export npm_config_registry=https://registry.npmjs.org
MEASURE_DIR=$(mktemp -d)
node --version
pnpm --version
pnpm dlx jscpd@5.4.3 --version
pnpm dlx jscpd@5.4.3 --help

IGNORE="**/node_modules/**,**/dist/**,**/*.d.ts,**/test/fixtures/**,**/schema/postgres/**,**/scripts/*.json"
for spec in src:50 web/src:50 test:50 src:100; do
  scope=${spec%:*}
  tokens=${spec##*:}
  label=${scope//\//-}-$tokens
  pnpm dlx jscpd@5.4.3 "$scope" \
    --min-tokens "$tokens" --min-lines 5 --mode weak \
    --ignore-identifiers=consistent --format typescript,vue \
    --ignore "$IGNORE" --max-lines 100000 --max-size 10mb \
    --workers 2 --reporters json --output "$MEASURE_DIR/$label" \
    --no-colors --no-tips
done
```

总表原样采用 JSON 的 `statistics.total`。`src`、`test` 的重复行等于克隆对的 `lines` 合计，重复词均等于 `tokens` 合计；每对的 `lines` 取两边较长的行跨度。网页明细的行数合计为 2,537，工具汇总为 2,404，两者差 133 行，保留原始汇总口径。原文件覆盖量另算，不用这些合计代替。

Vue 会拆出 script、template、style，同时保留 Vue 文档本身。工具汇总的 1,322 个 sources 是格式输入数，原文件共有 420 个；行分母包含重复的虚拟输入。下面按 `firstFile`、`secondFile` 的原文件行号取并集，再除以范围内全部 TS/Vue 原文件行数，供跨范围比较。行号取含首尾的整行，空白、注释和小于门槛的文件仍进入原文件分母。

| 范围 / 门槛 | 原文件数 | 原文件行数 | 两边去重覆盖行 | 原文件覆盖率 |
| --- | --- | --- | --- | --- |
| `src` / 50 token | 959 | 232,904 | 3,174 | 1.363% |
| `web/src` / 50 token | 420 | 82,117 | 3,728 | 4.540% |
| `test` / 50 token | 824 | 145,138 | 6,445 | 4.441% |
| `src` / 100 token | 959 | 232,904 | 636 | 0.273% |

第 1.6 节按整行窗口匹配，去掉 import 和只有括号的行；这里按词匹配、允许一致改名，也计入 import、类型定义和短样式块。`src` 的 0.872% 高于原来的 0.1%（8 行）和 0.3%（5 行），主要来自这些口径变化。两种比例的分子、分母也不同，不能当成同口径增长。

### 1.2 `src` 下一级目录分布

每个目录包括其子目录；根目录文件单列。覆盖行用两边原文件行号并集。涉及克隆数按每对是否触及该目录计一次，跨目录克隆会同时出现在两个目录中。

| 目录 | 文件 | 原文件行 | 覆盖行 | 覆盖率 | 涉及克隆 |
| --- | --- | --- | --- | --- | --- |
| `src/agents` | 266 | 80,073 | 697 | 0.870% | 62 |
| `src/uidesign` | 53 | 12,338 | 385 | 3.120% | 35 |
| `src/core` | 115 | 25,611 | 378 | 1.476% | 43 |
| `src/channels` | 76 | 25,225 | 341 | 1.352% | 39 |
| `src/sources` | 42 | 12,260 | 340 | 2.773% | 28 |
| `src/search` | 43 | 4,868 | 189 | 3.882% | 12 |
| `src/memory` | 7 | 1,316 | 105 | 7.979% | 15 |
| `src/server` | 18 | 7,972 | 102 | 1.279% | 11 |
| `src/items` | 43 | 8,515 | 87 | 1.022% | 11 |
| （根目录） | 13 | 4,474 | 76 | 1.699% | 6 |
| `src/plugins` | 43 | 6,603 | 72 | 1.090% | 10 |
| `src/remote` | 34 | 5,937 | 59 | 0.994% | 9 |
| `src/mentions` | 10 | 2,274 | 52 | 2.287% | 6 |
| `src/rules` | 27 | 5,129 | 50 | 0.975% | 6 |
| `src/flows` | 35 | 7,806 | 49 | 0.628% | 5 |
| `src/auth` | 31 | 5,536 | 37 | 0.668% | 8 |
| `src/wiki` | 12 | 3,940 | 34 | 0.863% | 3 |
| `src/data` | 4 | 1,205 | 27 | 2.241% | 4 |
| `src/designs` | 7 | 1,541 | 24 | 1.557% | 2 |
| `src/situations` | 15 | 1,683 | 19 | 1.129% | 2 |
| `src/evals` | 9 | 2,619 | 15 | 0.573% | 4 |
| `src/learn` | 2 | 282 | 13 | 4.610% | 1 |
| `src/studies` | 16 | 2,042 | 10 | 0.490% | 3 |
| `src/quality` | 2 | 469 | 7 | 1.493% | 1 |
| `src/web` | 16 | 809 | 4 | 0.494% | 1 |
| `src/insights` | 6 | 1,258 | 2 | 0.159% | 1 |
| `src/browser` | 3 | 198 | 0 | 0.000% | 0 |
| `src/mocks` | 11 | 921 | 0 | 0.000% | 0 |

### 1.3 克隆最多的 30 对文件

合并三个 50 token 扫描，文件对无方向，同文件克隆保留。先按克隆数降序，再按片段行数合计、文件名排序；不同范围不互相比对。

| 序号 | 文件 A | 文件 B | 克隆数 | 片段行数合计 |
| --- | --- | --- | --- | --- |
| 1 | `test/code-loop.test.ts` | `test/code-loop.test.ts` | 20 | 148 |
| 2 | `test/text-index-bm25.test.ts` | `test/text-index-pg-textsearch.test.ts` | 13 | 224 |
| 3 | `src/core/config.ts` | `src/core/config.ts` | 9 | 90 |
| 4 | `src/agents/tools.ts` | `src/agents/tools.ts` | 9 | 77 |
| 5 | `test/text-index-bm25.test.ts` | `test/text-index-postgres.test.ts` | 8 | 146 |
| 6 | `test/sandbox-conformance.test.ts` | `test/sandbox-conformance.test.ts` | 8 | 55 |
| 7 | `test/preview-direct.test.ts` | `test/preview-open.test.ts` | 7 | 64 |
| 8 | `test/credential-execution.test.ts` | `test/credential-execution.test.ts` | 7 | 51 |
| 9 | `test/text-index-pg-textsearch.test.ts` | `test/text-index-postgres.test.ts` | 6 | 89 |
| 10 | `test/artifacts.test.ts` | `test/code-loop.test.ts` | 6 | 48 |
| 11 | `test/plugin-telemetry-pull.test.ts` | `test/plugin-telemetry-pull.test.ts` | 6 | 44 |
| 12 | `src/channels/lark-actions.ts` | `src/channels/lark-actions.ts` | 6 | 42 |
| 13 | `src/core/spaces.ts` | `src/core/spaces.ts` | 6 | 42 |
| 14 | `web/src/views/ArchiveRules.vue` | `web/src/views/Rules.vue` | 5 | 110 |
| 15 | `test/artifacts.test.ts` | `test/design-work.test.ts` | 5 | 39 |
| 16 | `test/doubao.test.ts` | `test/doubao.test.ts` | 5 | 32 |
| 17 | `test/doubao-cli.test.ts` | `test/own-sandbox-linux.test.ts` | 5 | 30 |
| 18 | `web/src/views/ArchiveRules.vue` | `web/src/views/Flows.vue` | 4 | 86 |
| 19 | `web/src/views/Probes.vue` | `web/src/views/Rules.vue` | 4 | 67 |
| 20 | `web/src/components/AiClassRules.vue` | `web/src/components/AiGroups.vue` | 4 | 57 |
| 21 | `test/uidesign-comments.test.ts` | `test/uidesign-tweak.test.ts` | 4 | 45 |
| 22 | `src/search/postgres-text-read.ts` | `src/search/sqlite-text-index.ts` | 4 | 35 |
| 23 | `web/src/components/EmbeddingSettings.vue` | `web/src/components/RerankSettings.vue` | 4 | 35 |
| 24 | `src/remote/browser-bridge.ts` | `src/uidesign/figma-plugin/channel.ts` | 4 | 32 |
| 25 | `test/pull-incremental.test.ts` | `test/pull-incremental.test.ts` | 4 | 32 |
| 26 | `test/uidesign-comments.test.ts` | `test/uidesign-protos.test.ts` | 4 | 32 |
| 27 | `test/own-run.test.ts` | `test/own-run.test.ts` | 4 | 31 |
| 28 | `test/lark-mentions.test.ts` | `test/lark-mentions.test.ts` | 4 | 30 |
| 29 | `test/fake-acp-agent.ts` | `test/fake-acp-agent.ts` | 4 | 27 |
| 30 | `test/command-judge.test.ts` | `test/command-judge.test.ts` | 4 | 25 |

### 1.4 最长的 20 处克隆

同样取三个 50 token 扫描，按工具 `lines` 降序、token 数降序、文件名和起始行排序。两边写出各自的实际行跨度，换行密度不同会让两边跨度不等；“行数”是工具的较长一边。

| 序号 | 位置 A | 位置 B | 行数 | 词数 | 类型 |
| --- | --- | --- | --- | --- | --- |
| 1 | `web/src/views/ArchiveRules.vue:246–288` | `web/src/views/Flows.vue:396–403` | 43 | 213 | exact |
| 2 | `test/text-index-pg-textsearch.test.ts:139–176` | `test/text-index-postgres.test.ts:154–191` | 38 | 623 | renamed |
| 3 | `test/text-index-bm25.test.ts:175–212` | `test/text-index-pg-textsearch.test.ts:139–176` | 38 | 611 | renamed |
| 4 | `test/text-index-bm25.test.ts:129–164` | `test/text-index-pg-textsearch.test.ts:96–131` | 36 | 528 | renamed |
| 5 | `web/src/views/ArchiveRules.vue:246–280` | `web/src/views/Probes.vue:300–334` | 35 | 170 | exact |
| 6 | `test/text-index-bm25.test.ts:131–164` | `test/text-index-postgres.test.ts:113–146` | 34 | 525 | renamed |
| 7 | `web/src/views/ArchiveRules.vue:275–308` | `web/src/views/Rules.vue:1431–1464` | 34 | 154 | exact |
| 8 | `test/text-index-bm25.test.ts:23–55` | `test/text-index-postgres.test.ts:26–58` | 33 | 524 | renamed |
| 9 | `web/src/views/ArchiveRules.vue:246–277` | `web/src/views/Rules.vue:1385–1416` | 32 | 153 | exact |
| 10 | `test/text-index-bm25.test.ts:219–249` | `test/text-index-pg-textsearch.test.ts:183–213` | 31 | 579 | exact |
| 11 | `test/text-index-bm25.test.ts:219–249` | `test/text-index-postgres.test.ts:198–228` | 31 | 579 | exact |
| 12 | `test/text-index-bm25.test.ts:25–55` | `test/text-index-pg-textsearch.test.ts:27–57` | 31 | 514 | renamed |
| 13 | `web/src/components/WikiAttention.vue:68–96` | `web/src/components/WikiQuestions.vue:173–201` | 29 | 179 | exact |
| 14 | `web/src/components/MemoryCard.vue:76–103` | `web/src/views/Memory.vue:813–840` | 28 | 121 | renamed |
| 15 | `web/src/components/AgentAiScope.vue:137–162` | `web/src/components/AiClassRules.vue:263–288` | 26 | 141 | exact |
| 16 | `test/uidesign-comments.test.ts:137–161` | `test/uidesign-playground.test.ts:19–42` | 25 | 267 | renamed |
| 17 | `src/core/config.ts:1562–1586` | `src/core/config.ts:1670–1694` | 25 | 143 | exact |
| 18 | `web/src/views/Probes.vue:369–393` | `web/src/views/Rules.vue:1454–1478` | 25 | 110 | renamed |
| 19 | `web/src/views/Items.vue:669–692` | `web/src/views/KnowledgeBases.vue:644–667` | 24 | 133 | exact |
| 20 | `web/src/components/DesignView.vue:449–472` | `web/src/components/DesignView.vue:483–485` | 24 | 74 | exact |

最长片段是 `web/src/views/ArchiveRules.vue:246–288` 与 `web/src/views/Flows.vue:396–403` 的 43 行样式克隆。后端最长是 `src/core/config.ts:1562–1586` 与 `1670–1694` 的 25 行配置对象。测试最长是三份全文索引契约测试的 38 行克隆，合并时要保留不同索引实现各自的验证。
