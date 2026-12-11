# 重构第 0 期：重复度与未使用代码度量

| 度量 | 范围 | 行比例 | 词比例 | 克隆 / 候选 | 复核结果 |
| --- | --- | --- | --- | --- | --- |
| 重复度 | `src` / 50 token | 0.872% | 0.589% | 241 | 原文件覆盖 1.363% |
| 重复度 | `web/src` / 50 token | 1.743% | 1.058% | 221 | 原文件覆盖 4.540% |
| 重复度 | `test` / 50 token | 2.986% | 2.192% | 558 | 原文件覆盖 4.441% |
| 重复度 | `src` / 100 token | 0.161% | 0.154% | 36 | 原文件覆盖 0.273% |
| 未使用文件 | Knip 首次 → 校准 | — | — | 21 → 0 | 随机 20 个，误报 20/20 |
| 未使用导出 | Knip 当前 HEAD 首次 → 校准 | — | — | 1,446 → 1,425 | 随机 30 条，保留导出 5/30 |
| 未使用导出对照 | 扣除新合入脚本的 4 条导出 | — | — | 1,442 → 1,421 | 同种子 30 条，保留导出 6/30 |
| 结构重复 | 五个专项 × 五类入口 | — | — | 5×5 行数表 | 注册与确认相似；insights 为只读结构 |

后端的短片段重复较分散，100 token 门槛把克隆数从 241 降到 36。网页重复集中在列表编辑页的样式。迁移前值得先处理冗余导出，再收敛专项的注册与确认上下文形状；Knip 的动态入口校准结果为 0 个未使用文件。

度量日期为 **2026-12-12（Asia/Shanghai）**。第 1 节重复度与第 3 节结构清单的原始扫描代码来自 `feat/restructure-measure` 的 `d31d4d100a6149edf263653266bb0912ef289655`。

第 2 节 Knip 按 Chrome 实际入口在同日复跑，代码来自同分支的 `bb9c060d70878c13381a2271a5fa67090cda6f4e`。工具为 jscpd **5.4.3**、Knip **6.55.0**，环境为 Node **24.18.1**、pnpm **11.28.5**、Python **3.14.7**。

## 1. 按词比对的重复度

### 1.1 口径与命令

| 范围 / 最小片段 | 行重复率 | 词重复率 | 克隆数 | 重复行 / 扫描行 | 重复词 / 扫描词 |
| --- | --- | --- | --- | --- | --- |
| `src` / 50 token | 0.872% | 0.589% | 241 | 2,028 / 232,597 | 16,951 / 2,877,871 |
| `web/src` / 50 token | 1.743% | 1.058% | 221 | 2,404 / 137,888 | 16,459 / 1,556,321 |
| `test` / 50 token | 2.986% | 2.192% | 558 | 4,333 / 145,092 | 48,662 / 2,219,602 |
| `src` / 100 token | 0.161% | 0.154% | 36 | 374 / 232,436 | 4,442 / 2,877,124 |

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

## 2. 未使用文件与导出

首次 Knip 扫描报出 **21 个文件候选、1,446 条导出候选**。随机抽查的 20 个文件都有真实入口，文件样本误报率为 **100%（20/20）**；剩下的向量构建 Worker 也有调用。补齐动态入口后复扫，未使用文件为 **0**，导出候选降到 **1,425**。

当前版本的 30 条导出样本中，**5/30（16.7%）** 应保留导出：3 条 SDK 公共契约、1 条插件默认入口、1 条由动态 Worker 消费。其余 25 条仍在本文件使用，声明应保留，可评估收窄导出。若把工具结果解释成“整段代码可删”，样本误报为 **30/30（100%）**。

与评审版本对齐的范围为 **1,442 → 1,421 条导出**，差额是新合入脚本的 4 条导出。该范围用同一种子另抽 30 条，保留导出的误报为 **6/30（20%）**，整段删除误报为 **30/30（100%）**。两套样本各自计算，见第 2.4 节与附录 G。

### 2.1 入口与运行命令

按 `pnpm-workspace.yaml` 覆盖根应用和六个子包。根应用包含 `src/cli.ts`、`src/main.ts`、顶层脚本、测试、网页两个入口和插件入口；子包按各自的 `package.json`、Vite 配置及构建脚本映射到源码。Knip 只分析静态引用，没有执行应用、测试或浏览器。

| 工作区 | 入口依据与范围 |
| --- | --- |
| 根应用 | `src/cli.ts`、`src/main.ts`、`scripts/*.ts`、`scripts/*.mjs`、`test/**/*.test.ts`、假 ACP、网页两个 main、插件 server 和页面 HTML |
| `packages/cli` | `src/main.ts`、`vite.config.ts`；bin 对应构建出的单文件 |
| `packages/plugin-sdk` | client、server、blocks、charts、service；发布文件里的 telemetry、otlp |
| `packages/figma-plugin` | `src/code.ts`、`src/ui.ts`、`build.ts`、`run-tests.ts` |
| `chrome` | Vite 的 HTML/background 入口、构建脚本枚举的 19 个注入入口、`scripts/*.mjs`、`e2e/**/*.test.ts` 和 `vitest.e2e.config.ts` |
| `vscode` | `src/extension.ts`、`test/run.mjs`、`test/suite.cjs`、`test/seed.mts`；project 同时包含 cjs、mts |
| `site` | `.vitepress/config.mts`、`.vitepress/theme/index.ts` 和 Markdown 文档；project 包含 mts |

内置插件没有 `plugins/*/index.ts`。`src/plugins/registry.ts:262` 和 `:271` 用内置 `server.ts`、构建后的 `server.js` 或清单声明的入口加载；有代码的内置插件都采用 `server.ts`。`plugins/*/web/index.html` 与构建脚本对齐。纯声明插件不虚构代码入口。

Chrome 的注入构建在 `chrome/scripts/build-inject.mjs:7–23` 枚举 19 个文件，逐个单独打包；首次 entry 仅列这 19 个注入入口。E2E 匹配 `chrome/vitest.e2e.config.ts:48` 的 `e2e/**/*.test.ts`，配置由 `chrome/scripts/run-e2e.mjs:24` 通过 `--config` 加载。project 仍包含完整注入和 E2E 源码范围，辅助文件由引用图判断。

VS Code 的 `test/run.mjs:14` 用子进程启动 `test/seed.mts`，`:30` 将 `test/suite.cjs` 交给 extensionTestsPath 按路径加载。VitePress 加载 `.vitepress/config.mts` 的默认导出。以上入口均已核对存在，配置见附录 A。

临时配置全文在附录 A。以下命令使用修正后的首次扫描配置；`MEASURE_DIR` 沿用第 1 节创建的临时目录。固定公开 npm 源，避免镜像尚未同步工具版本。

```bash
export npm_config_registry=https://registry.npmjs.org
pnpm dlx knip@6.55.0 --version
pnpm dlx knip@6.55.0 --help
# 将附录 A 的 JSON 保存为 "$MEASURE_DIR/knip.json"
pnpm dlx knip@6.55.0 --config "$MEASURE_DIR/knip.json" \
  --include files,exports,types,nsExports,nsTypes --include-entry-exports \
  --reporter json --no-progress \
  > "$MEASURE_DIR/knip-result.json" 2> "$MEASURE_DIR/knip.log"
```

修正配置后，首次与入口校准扫描都正常产出 JSON，退出码为 **1**：Knip 默认发现任意候选就返回 1，这是扫描结果，不是工具启动失败。未开启 `--fix`、缓存或 suppressions。`--include-entry-exports` 主动检查入口的导出，公开包 API 因此也会进入候选。

版本对照按导出位置从两份新 JSON 中扣除 `scripts/owner-inventory.ts` 的 4 条候选。它们来自宿主合入的提交 `5a30fb9c1`，首次和校准扫描都存在：

| 位置 | 导出名 | 类别 |
| --- | --- | --- |
| `scripts/owner-inventory.ts:6` | `CATEGORIES` | exports |
| `scripts/owner-inventory.ts:305` | `OVERRIDES` | exports |
| `scripts/owner-inventory.ts:7` | `Category` | types |
| `scripts/owner-inventory.ts:8` | `GateKind` | types |

这样得到与评审时的代码范围对齐的 **1,442 → 1,421**。这是新 JSON 的子集对照，扫描工具实际产出的总数仍是 **1,446 → 1,425**；临时配置没有忽略新脚本。收紧 Chrome 入口让 3 条 E2E 命令导出退出首次清单，显式加载测试配置又新增其默认导出，旧的 1,444 条净减 2 条。

### 2.2 按目录计数

统计保留 `exports`、`nsExports`、`types`、`nsTypes` 四类，合并称为导出候选。按文件、名字、类别计数，首次的 1,446 条均对应不同导出位置。目录包含子目录；根目录文件合并单列。附录 C 分列对照范围的 1,442 条与新脚本的 4 条，合起来是首次完整清单；附录 D 给出校准后退出的 22 条和新增的 1 条。

| 目录 | 文件 | 值导出 | 命名空间值 | 类型 | 命名空间类型 | 导出合计 |
| --- | --- | --- | --- | --- | --- | --- |
| `chrome` | 1 | 74 | 0 | 52 | 0 | 126 |
| `packages/cli` | 0 | 1 | 0 | 0 | 0 | 1 |
| `packages/figma-plugin` | 0 | 2 | 0 | 1 | 0 | 3 |
| `packages/plugin-sdk` | 0 | 11 | 0 | 96 | 0 | 107 |
| `plugins/connect` | 0 | 3 | 0 | 0 | 0 | 3 |
| `plugins/english` | 0 | 5 | 0 | 7 | 0 | 12 |
| `plugins/figma` | 0 | 26 | 0 | 1 | 0 | 27 |
| `plugins/github` | 0 | 11 | 0 | 2 | 0 | 13 |
| `plugins/google` | 0 | 2 | 0 | 0 | 0 | 2 |
| `plugins/telemetryexport` | 0 | 1 | 0 | 0 | 0 | 1 |
| `scripts` | 1 | 17 | 0 | 12 | 0 | 29 |
| `site` | 0 | 2 | 0 | 0 | 0 | 2 |
| `src/agents` | 4 | 154 | 24 | 44 | 2 | 224 |
| `src/auth` | 0 | 10 | 0 | 2 | 0 | 12 |
| `src/browser` | 0 | 4 | 0 | 0 | 0 | 4 |
| `src/channels` | 0 | 91 | 0 | 13 | 0 | 104 |
| `src/core` | 1 | 90 | 2 | 17 | 0 | 109 |
| `src/data` | 0 | 8 | 0 | 5 | 0 | 13 |
| `src/designs` | 0 | 8 | 0 | 4 | 0 | 12 |
| `src/evals` | 0 | 13 | 0 | 8 | 0 | 21 |
| `src/flows` | 0 | 10 | 1 | 1 | 0 | 12 |
| `src/insights` | 0 | 14 | 0 | 5 | 0 | 19 |
| `src/items` | 0 | 59 | 0 | 14 | 0 | 73 |
| `src/memory` | 0 | 7 | 0 | 1 | 0 | 8 |
| `src/mentions` | 0 | 2 | 0 | 2 | 0 | 4 |
| `src/mocks` | 0 | 2 | 0 | 1 | 0 | 3 |
| `src/plugins` | 1 | 33 | 0 | 6 | 0 | 39 |
| `src/quality` | 0 | 1 | 0 | 1 | 0 | 2 |
| `src/remote` | 1 | 32 | 0 | 8 | 0 | 40 |
| `src/rules` | 0 | 18 | 0 | 3 | 0 | 21 |
| `src/search` | 2 | 20 | 7 | 8 | 0 | 35 |
| `src/server` | 1 | 6 | 0 | 0 | 0 | 6 |
| `src/situations` | 0 | 13 | 0 | 0 | 0 | 13 |
| `src/sources` | 1 | 57 | 0 | 11 | 0 | 68 |
| `src/studies` | 0 | 11 | 0 | 0 | 0 | 11 |
| `src/uidesign` | 0 | 56 | 0 | 26 | 0 | 82 |
| `src/web` | 0 | 1 | 0 | 3 | 0 | 4 |
| `src/wiki` | 0 | 30 | 0 | 1 | 0 | 31 |
| `src（根目录）` | 1 | 4 | 0 | 1 | 0 | 5 |
| `test` | 7 | 7 | 0 | 0 | 0 | 7 |
| `vscode` | 0 | 10 | 0 | 3 | 0 | 13 |
| `web/src` | 0 | 54 | 0 | 71 | 0 | 125 |
| 首次合计 | 21 | 980 | 34 | 430 | 2 | 1446 |
| 入口校准合计 | 0 | 964 | 31 | 428 | 2 | 1425 |
| 评审版本对照：首次 | 21 | 978 | 34 | 428 | 2 | 1442 |
| 评审版本对照：校准 | 0 | 962 | 31 | 426 | 2 | 1421 |

对照范围的目录分布只有 `scripts` 一行不同：1 个文件、15 个值导出、10 个类型，导出合计 25 条；其他目录与上表相同。

### 2.3 随机文件抽查：20 个

首次文件清单共 21 个，Chrome 的动态上传辅助入口取代原来的测试配置文件；先按文件名排序，再用 Python 3 的 `random.Random(20261212).sample(files, 20)` 无放回抽取。按原文件读入口行为，再查调用方；下面按抽取顺序列出。

| 序号 | 文件 | 实际引用 | 判定 |
| --- | --- | --- | --- |
| 1 | `src/plugins/sandbox-runner.ts` | `src/plugins/sandbox.ts:29`、`:63` | 误报；路径数组选择 runner 后 `fork` |
| 2 | `src/remote/recording-worker.ts` | `src/remote/recording-evidence.ts:38` | 误报；后缀插值的 URL 交给 Worker |
| 3 | `test/fixture-mcp-server.ts` | `test/mcp-servers.test.ts:21` | 误报；路径字符串放进 MCP 命令参数 |
| 4 | `src/agents/egress-relay.ts` | `src/agents/mount-plan.ts:12` | 误报；路径常量进入沙箱挂载和启动计划 |
| 5 | `src/agents/sandbox-conformance-probe.ts` | `src/agents/sandbox-conformance.ts:110` | 误报；TS/JS 条件路径的探针程序 |
| 6 | `test/fake-claude-cli.ts` | `test/cli-events.test.ts:23` | 误报；假后端命令参数 |
| 7 | `src/search/read-worker.ts` | `src/search/read-process.ts:54` | 误报；URL 转路径后 `fork` |
| 8 | `test/session-cleanup-child.ts` | `test/session-cleanup.test.ts:59` | 误报；`execFileSync` 执行测试子程序 |
| 9 | `test/fake-session-archive.ts` | `test/background-sessions.test.ts:173` | 误报；archiveArgs 指向假归档程序 |
| 10 | `test/fake-aad.ts` | `test/remote.test.ts:20` | 误报；工具解析器返回假程序的路径 |
| 11 | `chrome/e2e/actuator-upload-helper.ts` | `chrome/e2e/actuator-upload-command.ts:23`、`:32` | 误报；按字符串路径单独打包，再用 addScriptTag 注入 |
| 12 | `scripts/bench/fetch.ts` | `docs/v2/evaluation.md:18`、脚本 `:4` | 误报；文档声明的手动命令；不经 import |
| 13 | `src/agents/desktop-worker.ts` | `src/agents/desktop-executor.ts:134` | 误报；桌面执行器的条件 URL 路径 |
| 14 | `test/fake-codex-cli.ts` | `test/cli-events.test.ts:8` | 误报；假后端命令参数 |
| 15 | `src/mcp-bridge.ts` | `src/agents/runner.ts:189` | 误报；后端启动的 stdio MCP 桥接程序 |
| 16 | `test/fake-doubao-cli.ts` | `test/doubao-cli.test.ts:34` | 误报；假后端命令参数 |
| 17 | `src/server/ide-launch.ts` | `src/server/ide-process.ts:71`、`:80` | 误报；启动器路径交给 `spawn` |
| 18 | `src/core/spawner-worker.ts` | `src/core/spawner.ts:42` | 误报；常驻辅助子进程的条件 URL |
| 19 | `src/agents/git-ssh-proxy.ts` | `src/agents/command-executor.ts:234` | 误报；SSH ProxyCommand 的程序路径 |
| 20 | `src/sources/import-worker.ts` | `src/sources/import-process.ts:34`、`:35` | 误报；URL 转路径后 `fork` |

没有抽中的 `src/search/vector-graph-worker.ts` 也由 `src/search/read-worker.ts:53` 选择路径并启动。首次 21 个文件都是动态进程入口、动态打包入口或文档命令；这一批可删除的完整文件为 **0**。按名字加载的角色、工具还核对了 `roles/*.md`、`skills/omem` 和插件清单，样本中的文件误报没有来自这类加载。

### 2.4 随机导出抽查：当前 HEAD 的 30 条

从当前 HEAD 的 1,446 条首次候选中，按 `(file, category, name)` 排序，用新的 `random.Random(20261212).sample(exports, 30)` 抽取。**本地使用**表示导出无人从模块外消费，声明仍需保留；**公共契约/插件入口/动态消费者**表示导出应保留；**无引用**才是整段删除候选。名字相同的其他模块不算该导出的消费者。

| 序号 | 位置 | 导出 | 核对结果 |
| --- | --- | --- | --- |
| 1 | `src/auth/connections.ts:102` | `connectionView`（exports） | 本地使用；同文件 `:117` 的 connectionsOf 调用 |
| 2 | `src/channels/lark-message-action.ts:60` | `ActionMessage`（types） | 本地使用；同文件 `:72`、`:134`、`:192`、`:414`；网页同名类型是独立声明 |
| 3 | `src/channels/lark-cli.ts:226` | `assertLarkResult`（exports） | 本地使用；同文件 `:90`、`:107`、`:132`、`:139` |
| 4 | `packages/plugin-sdk/server.ts:2` | `CloudIdentity`（types） | 公共契约；误报；`packages/plugin-sdk/package.json:10` 发布 server，`packages/plugin-sdk/README.md:225` 明确从 server 导出此类型 |
| 5 | `scripts/structure-layers.ts:11` | `Edge`（types） | 本地使用；同文件 `:12` 的 LayerInventory 引用；其他模块的 Edge 为不同类型 |
| 6 | `web/src/lib/source-display.ts:26` | `linesOf`（exports） | 本地使用；同文件 `:33` 的 recordBody 调用；后端同名函数各自定义 |
| 7 | `web/src/api.ts:267` | `ModelQuality`（types） | 本地使用；同文件 `:269`；后端同名类型独立定义 |
| 8 | `src/remote/browser-steps.ts:9` | `MAX_BROWSER_STEPS_CHARS`（exports） | 本地使用；同文件 `:83` 的长度检查 |
| 9 | `test/text-index-fixture.ts:7` | `words`（exports） | 本地使用；同文件 `:14`、`:15` 的夹具初始化；测试同名数组自行声明 |
| 10 | `src/sources/archive.ts:78` | `archiveChannel`（exports） | 本地使用；同文件 `:96` 的归档条件匹配 |
| 11 | `src/uidesign/walk.ts:46` | `WalkProto`（types） | 本地使用；同文件 `:72`、`:83`、`:167`；Chrome 同名类型来自 shared/walk |
| 12 | `web/src/api.ts:19` | `ViewComponent`（types） | 本地使用；同文件 `:16` 导入，`:194`、`:212` 使用；可评估移除类型转发，保留导入 |
| 13 | `chrome/src/background/watch-marks.ts:19` | `markFor`（exports） | 本地使用；同文件 `:72` 的 map 调用 |
| 14 | `packages/plugin-sdk/client.ts:23` | `PluginObjectAction`（types） | 公共契约；误报；`packages/plugin-sdk/client.ts:23` 发布对象动作，`packages/plugin-sdk/README.md:103` 说明按钮契约 |
| 15 | `plugins/figma/server.ts:24` | `default`（exports） | 插件入口；误报；`src/plugins/registry.ts:262`、`:266`、`:268` 按路径加载并返回默认注册函数 |
| 16 | `src/core/sql-driver/dependencies.ts:55` | `hasOsdk`（exports） | 本地使用；同文件 `:57`、`:87` 探测安装工具 |
| 17 | `src/plugins/fresh-import.ts:21` | `withVersion`（exports） | 本地使用；同文件 `:40` 的 registerHooks 解析器调用 |
| 18 | `src/agents/replay-view.ts:30` | `MemoryFilter`（types） | 本地使用；同文件 `:34` 的 RunView 字段引用 |
| 19 | `src/remote/correlate.ts:60` | `RequestCorrelation`（types） | 本地使用；同文件 `:68`、`:202` |
| 20 | `src/core/tools.ts:223` | `toolVersion`（exports） | 本地使用；同文件 `:235` 的工具安装状态查询 |
| 21 | `src/channels/lark-knowledge.ts:51` | `NEW_SPACE_KINDS`（exports） | 本地使用；同文件 `:56` 的空间创建校验 |
| 22 | `src/uidesign/checks-http.ts:142` | `readBaseline`（exports） | 本地使用；同文件 `:164` 的 compareView 调用 |
| 23 | `packages/plugin-sdk/otlp.ts:32` | `OtlpNumberDataPoint`（types） | 公共契约；误报；`packages/plugin-sdk/server.ts:3`、`client.ts:8` 发布 OTLP 类型，`packages/plugin-sdk/README.md:47` 说明出口契约 |
| 24 | `src/rules/probes.ts:241` | `proposalCard`（exports） | 本地使用；同文件 `:269`、`:280`、`:284` 准备提议卡片 |
| 25 | `src/items/lifecycle.ts:123` | `quietGuards`（exports） | 本地使用；同文件 `:447`、`:453`、`:563` 检查线的结束条件 |
| 26 | `src/sources/chat-copies.ts:30` | `chatOfSource`（exports） | 本地使用；同文件 `:78`、`:203` 解析聊天材料 |
| 27 | `src/remote/correlate.ts:4` | `RECORDING_LIMITS`（exports） | 动态消费者；误报；`src/remote/recording-worker.ts:7` 导入，`:76`、`:77`、`:78` 使用；Worker 由 `src/remote/recording-evidence.ts:38` 动态启动，校准后退出候选 |
| 28 | `web/src/lib/cloud-tools.ts:10` | `CloudIdentity`（types） | 本地使用；同文件 `:18` 的 CloudProbe 字段引用；SDK 同名类型是另一份声明 |
| 29 | `src/agents/work-state-job.ts:262` | `workStateTask`（exports） | 本地使用；同文件 `:318` 的 work-state 运行任务调用 |
| 30 | `src/core/ai-relay-addr.ts:34` | `CONVERSATION_RELAY_WAIT_MS`（exports） | 本地使用；同文件 `:45` 的 answerRelay 使用；`:43` 是注释 |

这套样本的 25 条本地使用可评估收窄导出，4 条公共契约或插件入口保留。`RECORDING_LIMITS` 有真实动态消费者，加入 Worker 入口后退出静态候选；另外 29 条仍存在。保留导出的实务误报共 **5/30（16.7%）**，整段删除误报为 **30/30（100%）**，样本中没有整段删除候选。

与评审版本对齐的 1,442 条范围用同一种子另抽 30 条，详见附录 G。两套抽样分别反映两个版本范围，不沿用旧清单的样本或比例，不把比例套到全仓库。

旧样本的 `vscode/src/connection.ts:23` 的 `MODE_LABEL`、`src/core/ai-relay-addr.ts:14` 的 `relayBase`，以及更早样本的 `src/remote/lending.ts:352` 的 `lendById`，定义外仍没查到引用，继续作为候选；它们没有计入新样本的比例。其他候选未逐条人工复核，删除前仍需查实际消费者。

核对范围为 `src / web/src / chrome / vscode / packages / plugins / scripts / test` 的源码，以及 `roles/*.md`、`skills/omem` 和插件清单。按文件和导入关系区分同名声明；动态加载模块并不会让其中每个导出都成为入口。

### 2.5 动态入口校准

把已查实的 21 个入口补进临时配置后复扫，保留原 project 范围。Chrome 的 `actuator-upload-helper.ts` 根据 `actuator-upload-command.ts:23`、`:32` 的打包与注入调用加入校准 entry。

两套样本各有 1 条因动态消费者被识别而退出复扫清单：当前样本的 `RECORDING_LIMITS`、对照样本的 `hookMetadata`。

```bash
python3 - "$MEASURE_DIR" <<'PY'
import json, sys
from pathlib import Path
r = Path(sys.argv[1])
cfg = json.loads((r / "knip.json").read_text())
issues = json.loads((r / "knip-result.json").read_text())["issues"]
for issue in issues:
    if not issue["files"]:
        continue
    file = issue["file"]
    workspace = "chrome" if file.startswith("chrome/") else "."
    entry = file[len(workspace) + 1:] if workspace != "." else file
    cfg["workspaces"][workspace]["entry"].append(entry)
(r / "knip-calibrated.json").write_text(json.dumps(cfg, indent=2))
PY
pnpm dlx knip@6.55.0 --config "$MEASURE_DIR/knip-calibrated.json" \
  --include files,exports,types,nsExports,nsTypes --include-entry-exports \
  --reporter json --no-progress \
  > "$MEASURE_DIR/knip-calibrated-result.json" 2> "$MEASURE_DIR/knip-calibrated.log"
```

## 3. 五个专项的结构重复

**四个专项都有注册与确认流程，`insights` 以只读统计为主。** 结构重复最明显的是模块各自接入设置、HTTP、工具和确认入口；提议的业务载荷仍有差异。飞书的底层绘制和投递已共用 `src/channels/lark-asks.ts`，这里统计专项准备的内容与确认上下文。

### 3.1 5×5 行数表

计数为含首尾的物理行，包含选中范围内的空行、注释和 import。专项独立的 HTTP、设置、提议文件按整文件计；交织在大文件里的代码只取相关注册、函数和建表区间。每格对文件行号取并集，避免格内重复。卡片内容有时在工具或提议函数里，列间会重叠，五列不能相加当成可删代码量。

| 专项 | 设置段 | HTTP 接口 | 工具定义 | 提议表与采纳入口 | 飞书卡片业务内容 |
| --- | --- | --- | --- | --- | --- |
| `src/uidesign` | 62 | 824 | 492 | 256 | 41 |
| `src/studies` | 116 | 83 | 114 | 111 | 28 |
| `src/mocks` | 18 | 121 | 55 | 185 | 6 |
| `src/insights` | 0 | 49 | 0 | 0 | 0 |
| `src/designs` | 2 | 124 | 129 | 101 | 41 |

`uidesign` 工具列包含 15 个 `uidesign_*` 和 5 个 `figma_canvas_*` 定义。`studies` 为 9 个定义；`mocks` 为 3 个 Mock 定义加 `link_site`；`designs` 为提交、读取、评估、结算 4 个定义。schema 的深层解析、底层存储和通用权限工具不在工具注册列里重复计数。

`insights` 的设置、工具、提议和卡片为 0：它使用请求过滤条件和现有事件数据，没有这四类专项实现。其 8 个 HTTP 注册占 49 行。`studies` 的提议存在 `study_directions` 状态中；`designs` 的确认存在方案与版本记录中，都没有另建名为 proposals 的表。

### 3.2 写在哪里

| 专项 | 设置 | 接口 | 工具 | 提议与采纳 | 卡片 |
| --- | --- | --- | --- | --- | --- |
| `uidesign` | `src/core/config.ts:1141` 与 `src/core/spaces.ts:131` | 10 个 HTTP 文件，含 Figma 插件配对 | `src/agents/tools.ts` 的 20 个定义 | `src/uidesign/spec-proposals.ts`、`src/core/db.ts:3277` | `briefs.ts` 的 `card`、`protos.ts` 的 `confirmCards` |
| `studies` | `src/core/config.ts:1963`、`envs.ts`、`scope.ts` | `http.ts` 与 `remote-host.ts` 的 `registerPeerTrialRoutes` | `src/agents/tools.ts` 的 9 个定义 | `store.ts` 的方向写入/确认、`service.ts` 的提案与选定、`src/core/db.ts:2073` | `service.ts:48` 的选项与问题、`auto-follow.ts` 的 `studyGate` |
| `mocks` | `site-settings.ts` 与 `src/core/spaces.ts:125` | `http.ts`、`sites.ts` 的 `registerSiteRoutes`、`assist.ts` 的 `registerMockAssistRoute` | `src/agents/tools.ts:2015`、`sites.ts` 的 `linkSiteTool` | `proposals.ts` 与 `src/core/db.ts:2666`、`:2834` | `sites.ts:107` 的站点归属审批内容 |
| `insights` | 无独立设置段 | `src/server/http.ts:4474` 起的 8 个 insights 注册 | 无 | 无 | 无 |
| `designs` | `src/core/config.ts:929`、`store.ts` 的 `designSettings` | `src/server/design-http.ts` | `src/agents/tools.ts:9899` 起的 4 个定义 | `store.ts` 的版本提交/确认入口、`src/core/db.ts:1706` | `work.ts` 的 `designConfirmation` |

上表中未写目录的文件归各专项目录。精确区间、每段行数在附录 F；按那些区间取并集可重跑 5×5 表。通用飞书绘制、权限登记和数据库其他迁移不计入专项业务内容。

### 3.3 同一件事写了几遍

- **注册模块能力写了四套入口**：`registerUiDesignSpecRoutes`、`registerStudyRoutes`、`registerMockRoutes`、`registerDesignRoutes` 都接收 server、app 和调用者解析器。工具又在 `src/agents/tools.ts` 分四处定义，设置在 config 或空间更新中另接一次。可由模块声明集中贡献这些入口；接口内的业务校验仍归各模块。位置为 `src/uidesign/http.ts:18`、`src/studies/http.ts:16`、`src/mocks/http.ts:10`、`src/server/design-http.ts:20`。

- **带旧值校验的提议采纳写了两遍**：`proposeSpecChange` / `decideSpecProposal` 与 `proposeMockChange` / `decideProposal` 都保存依据、变更内容、待处理状态和旧值 guard。接受时核对最新内容，再写入目标并更新 accepted/rejected。规范写 Git 文件，Mock 写版本化的集；可共用提议记录与状态转换，目标写入适配仍需分别保留。位置为 `src/uidesign/spec-proposals.ts:182`、`:218`、`src/mocks/proposals.ts:101`、`:147`。

- **确认通路已共用，三处保留业务上下文和状态转换**：确认记录、受理和作废已由 `src/agents/asks.ts` 的 `createAsk`、`registerAskHandler`、`cancelAsk` 共用（`:176`、`:505`、`:388`）。三处剩下的是 context 载荷和回答后的状态转换，可收敛形状，handler 的业务分支保留。研究的 `study-plan` 使用 itemId/stageId/directions，原型的 `uidesign-proto-confirm` 使用 protoId/version，方案的 `design-confirm` 使用 designId/rootId；分别负责选方向、定版本和改稿。位置为 `src/studies/service.ts:66`、`src/uidesign/protos.ts:1088`、`src/designs/work.ts:292`。

- **卡片上的问题与选项内容写了四处**：`briefs.card`、`confirmCards`、`designConfirmation` 和研究 `proposeDirections` 都把正文、选项、状态、上下文拼成 `createAsk` 能消费的描述。方案和简报还各自组织 list、markdown 与链接。这里可复用内容组织和确认模型；`lark-asks` 已经承担绘制与投递，不应再复制一层。位置为 `src/uidesign/briefs.ts:166`、`src/uidesign/protos.ts:910`、`src/designs/work.ts:231`、`src/studies/service.ts:48`。

- **参数解析和可见性包装在接口里反复出现**：`registerUiDesignSpecRoutes`、`registerUiDesignCheckRoutes`、`registerDesignRoutes` 都在函数里定义 safeParse 包装，失败抛 400，再建立本专项的读取范围。`registerStudyRoutes` 逐接口重复 safeParse；Mock 已使用 `parseMock`。输入解析可收敛到现有请求边界，空间、事项和原型三种授权对象继续按业务区别。位置为 `src/uidesign/http.ts:20`、`:24`、`src/uidesign/checks-http.ts:30`、`src/server/design-http.ts:21`、`:26`、`src/studies/http.ts:24`、`src/mocks/http.ts:17`。

### 3.4 相似到哪一步

| 部分 | 相似程度 | 可共用的内容 | 需要保留的差异 |
| --- | --- | --- | --- |
| 设置 | 形状相似，字段不同 | 默认值、保存校验、模块是否启用的接入位置 | 研究环境/范围、站点绑定、原型约定各自的业务限制 |
| 接口与工具 | 注册方式高度相似 | 描述、注册、运行范围与输入解析边界 | 授权对象、返回内容和具体动作 |
| 提议与采纳 | 规范/Mock 高度相似，方向/方案部分相似 | 提议身份、依据、状态和失效 | 旧值 guard、试验排程、版本确认、Git 或集的写入 |
| 确认 | 记录、受理和作废已由 `src/agents/asks.ts` 共用 | context 载荷和回答后状态转换的形状 | handler 中选方向、定版本、改稿的业务分支 |
| 卡片 | 内容骨架相似；绘制已共用 | 问题、选项、状态、链接和确认上下文 | 选方向、选做法、确认版本、回答方案问题 |
| 统计专项 | 结构不同 | 已有 HTTP 注册边界 | 只读事件聚合；无提议或确认流程 |

本表是结构清单，不给相似程度编一个百分比。它支持第 0 期先收敛注册与提议通路的判断；具体删除多少行，要等模块搬迁和行为对照后再量。

## 附录 A. 首次 Knip 临时配置

此 JSON 只用于复跑，保存在临时目录，仓库不新增配置文件。

```json
{
  "workspaces": {
    ".": {
      "entry": [
        "src/cli.ts",
        "src/main.ts",
        "scripts/*.ts",
        "scripts/*.mjs",
        "test/**/*.test.ts",
        "test/fake-acp-agent.ts",
        "web/src/main.ts",
        "web/src/lark/main.ts",
        "plugins/*/server.ts",
        "plugins/*/web/index.html"
      ],
      "project": [
        "src/**/*.ts",
        "scripts/**/*.{ts,mjs,js}",
        "test/**/*.{ts,mjs,js}",
        "web/src/**/*.{ts,vue}",
        "web/vite*.ts",
        "plugins/**/*.{ts,mjs,js,vue}"
      ],
      "vite": {
        "config": [
          "web/vite.config.ts"
        ]
      },
      "vitest": {
        "config": [
          "vitest.config.ts"
        ]
      }
    },
    "packages/cli": {
      "entry": [
        "src/main.ts",
        "vite.config.ts"
      ],
      "project": [
        "**/*.{ts,mjs,js}"
      ]
    },
    "packages/plugin-sdk": {
      "entry": [
        "client.ts",
        "server.ts",
        "blocks.ts",
        "charts.ts",
        "service.mjs",
        "telemetry.ts",
        "otlp.ts"
      ],
      "project": [
        "**/*.{ts,mjs,js}"
      ]
    },
    "packages/figma-plugin": {
      "entry": [
        "src/code.ts",
        "src/ui.ts",
        "build.ts",
        "run-tests.ts"
      ],
      "project": [
        "**/*.{ts,mjs,js}"
      ]
    },
    "chrome": {
      "entry": [
        "src/*.html",
        "src/background.ts",
        "src/inject/page-hook.ts",
        "src/inject/page-hook-observer.ts",
        "src/inject/page-bridge.ts",
        "src/inject/dom-actuator.ts",
        "src/inject/file-chooser.ts",
        "src/inject/agent-capsule.ts",
        "src/inject/browser-fetch.ts",
        "src/inject/runtime-buffer.ts",
        "src/inject/runtime-buffer-late.ts",
        "src/inject/runtime-console.ts",
        "src/inject/diagnostic-bridge.ts",
        "src/inject/simulator-env.ts",
        "src/inject/pick-overlay.ts",
        "src/inject/watch.ts",
        "src/inject/watch-marks.ts",
        "src/inject/recorder.ts",
        "src/inject/user-state-storage-hook.ts",
        "src/inject/ui-probe.ts",
        "src/inject/walk-marks.ts",
        "scripts/*.mjs",
        "e2e/**/*.test.ts",
        "vitest.e2e.config.ts"
      ],
      "project": [
        "src/**/*.{ts,vue}",
        "scripts/*.mjs",
        "e2e/**/*.ts",
        "*.ts"
      ]
    },
    "vscode": {
      "entry": [
        "src/extension.ts",
        "test/run.mjs",
        "test/suite.cjs",
        "test/seed.mts"
      ],
      "project": [
        "src/**/*.ts",
        "test/**/*.{ts,mts,mjs,cjs,js}"
      ]
    },
    "site": {
      "entry": [
        ".vitepress/config.mts",
        ".vitepress/theme/index.ts"
      ],
      "project": [
        ".vitepress/**/*.{ts,mts,vue}",
        "**/*.md"
      ]
    }
  },
  "ignore": [
    "**/node_modules/**",
    "**/dist/**",
    "**/out/**",
    "**/*.d.ts",
    "test/fixtures/**",
    "schema/postgres/**",
    "scripts/*.json"
  ]
}
```

## 附录 B. 首次未使用文件候选完整清单

以下 21 个文件在动态入口校准后全部退出清单。

| 文件 |
| --- |
| `chrome/e2e/actuator-upload-helper.ts` |
| `scripts/bench/fetch.ts` |
| `src/agents/desktop-worker.ts` |
| `src/agents/egress-relay.ts` |
| `src/agents/git-ssh-proxy.ts` |
| `src/agents/sandbox-conformance-probe.ts` |
| `src/core/spawner-worker.ts` |
| `src/mcp-bridge.ts` |
| `src/plugins/sandbox-runner.ts` |
| `src/remote/recording-worker.ts` |
| `src/search/read-worker.ts` |
| `src/search/vector-graph-worker.ts` |
| `src/server/ide-launch.ts` |
| `src/sources/import-worker.ts` |
| `test/fake-aad.ts` |
| `test/fake-claude-cli.ts` |
| `test/fake-codex-cli.ts` |
| `test/fake-doubao-cli.ts` |
| `test/fake-session-archive.ts` |
| `test/fixture-mcp-server.ts` |
| `test/session-cleanup-child.ts` |

## 附录 C. 首次未使用导出完整清单

共 **1,446 条**，分成与评审版本对齐的 1,442 条和新合入脚本的 4 条。类型及命名空间类别保留原样；这些是静态候选，核对结果见第 2.4 节与附录 G。位置按源码行号，转发导出的行号指向转发处。

### C.1 与评审版本对齐的 1,442 条

| 位置 | 导出名 | 类别 |
| --- | --- | --- |
| `chrome/e2e/browser-commands.ts:701` | `setCdpModeForTest` | exports |
| `chrome/e2e/diagnostic-panel-commands.ts:35` | `routeDiagnosticFixture` | exports |
| `chrome/e2e/mock-ui-browser-commands.ts:43` | `DEMO_CONTENT` | exports |
| `chrome/scripts/shots-mock.mjs:17` | `DEMO_SET` | exports |
| `chrome/src/background/actuator-service.ts:20` | `OWNED_TABS_KEY` | exports |
| `chrome/src/background/agent-capsule-service.ts:15` | `AGENT_CAPSULE_FILE` | exports |
| `chrome/src/background/agent-capsule-service.ts:16` | `AGENT_CAPSULE_MESSAGE` | exports |
| `chrome/src/background/agent-capsule-service.ts:24` | `capsuleViewFor` | exports |
| `chrome/src/background/bridge-gate.ts:21` | `BRIDGE_LEASES_KEY` | exports |
| `chrome/src/background/bridge-gate.ts:22` | `BRIDGE_TAIL_MS` | exports |
| `chrome/src/background/bridge-service.ts:16` | `BRIDGE_ALARM` | exports |
| `chrome/src/background/page-hook-registration.ts:6` | `PAGE_HOOK_SCRIPT_ID` | exports |
| `chrome/src/background/page-hook-registration.ts:7` | `PAGE_BRIDGE_SCRIPT_ID` | exports |
| `chrome/src/background/page-hook-registration.ts:8` | `SIMULATOR_ENV_SCRIPT_ID` | exports |
| `chrome/src/background/page-hook-registration.ts:14` | `PAGE_HOOK_FILE` | exports |
| `chrome/src/background/page-hook-registration.ts:15` | `PAGE_BRIDGE_FILE` | exports |
| `chrome/src/background/page-hook-registration.ts:16` | `SIMULATOR_ENV_FILE` | exports |
| `chrome/src/background/pick-service.ts:19` | `PICK_COMMAND_ELEMENT` | exports |
| `chrome/src/background/resource-search-service.ts:377` | `ResourceSearchService` | types |
| `chrome/src/background/tab-tidy-assistant.ts:8` | `TAB_ASK_INTERVAL` | exports |
| `chrome/src/background/tab-tidy-assistant.ts:9` | `TAB_ASK_TIMEOUT` | exports |
| `chrome/src/background/tab-tidy-assistant.ts:10` | `TabPlanResponse` | types |
| `chrome/src/background/tab-tidy-assistant.ts:22` | `tabTidyDelay` | exports |
| `chrome/src/background/upload-source.ts:10` | `UPLOAD_FILE_LIMIT` | exports |
| `chrome/src/background/upload-source.ts:11` | `UPLOAD_TASK_LIMIT` | exports |
| `chrome/src/background/upload-source.ts:14` | `UploadTicket` | types |
| `chrome/src/background/watch-checks.ts:6` | `WATCH_PARALLEL` | exports |
| `chrome/src/background/watch-marks.ts:19` | `markFor` | exports |
| `chrome/src/background/watch-service.ts:16` | `WATCH_ALARM` | exports |
| `chrome/src/inject/actuator-dom.ts:9` | `roleOf` | exports |
| `chrome/src/inject/actuator-dom.ts:23` | `actuatorCssPath` | exports |
| `chrome/src/inject/agent-capsule-view.ts:24` | `AGENT_CAPSULE_CSS` | exports |
| `chrome/src/inject/agent-capsule-view.ts:42` | `capsuleText` | exports |
| `chrome/src/inject/pick-overlay.ts:32` | `PickRelocate` | types |
| `chrome/src/inject/walk-marks.ts:11` | `WALK_MARKS_PORT` | exports |
| `chrome/src/inject/watch-form.ts:37` | `watchElement` | exports |
| `chrome/src/shared/bridge-messages.ts:41` | `BridgeSideMessage` | types |
| `chrome/src/shared/bridge-view.ts:103` | `stepFallback` | exports |
| `chrome/src/shared/bridge-view.ts:121` | `stepNumbers` | exports |
| `chrome/src/shared/bridge-view.ts:213` | `recordBasis` | exports |
| `chrome/src/shared/cdp-mode.ts:30` | `CDP_DISABLED_ERROR_NAME` | exports |
| `chrome/src/shared/cdp-mode.ts:32` | `CDP_DISABLED_MESSAGE` | exports |
| `chrome/src/shared/connections.ts:14` | `ConnectionKind` | types |
| `chrome/src/shared/data-disclosure.ts:11` | `DisclosureItem` | types |
| `chrome/src/shared/device-emulation-messages.ts:55` | `isDeviceEmulationMessage` | exports |
| `chrome/src/shared/device-emulation.ts:26` | `DeviceMetricNumberOverride` | types |
| `chrome/src/shared/device-emulation.ts:31` | `DeviceMetricBooleanOverride` | types |
| `chrome/src/shared/device-emulation.ts:130` | `DEFAULT_DEVICE_METRICS_ADVANCED_SETTINGS` | exports |
| `chrome/src/shared/device-emulation.ts:285` | `normalizeDeviceMetricsAdvancedSettings` | exports |
| `chrome/src/shared/device-emulation.ts:339` | `calculateDeviceScale` | exports |
| `chrome/src/shared/device-simulator.ts:3` | `SIMULATOR_FRAME_NAME` | exports |
| `chrome/src/shared/diagnostic-messages.ts:1` | `DiagnosticErrorType` | types |
| `chrome/src/shared/diagnostic-messages.ts:68` | `DiagnosticChanged` | types |
| `chrome/src/shared/filter-presets.ts:89` | `matchesFilterPreset` | exports |
| `chrome/src/shared/json-viewer.ts:1` | `JsonPrimitive` | types |
| `chrome/src/shared/json-viewer.ts:3` | `JsonTreeNodeType` | types |
| `chrome/src/shared/keyboard.ts:1` | `isComposingKeyboardEvent` | exports |
| `chrome/src/shared/mock-conversations.ts:22` | `MOCK_REPLY_MESSAGES` | exports |
| `chrome/src/shared/mock-conversations.ts:25` | `MOCK_SITE_CONVERSATIONS` | exports |
| `chrome/src/shared/mock-conversations.ts:152` | `withMockConversation` | exports |
| `chrome/src/shared/mock-history.ts:21` | `turnFromMessage` | exports |
| `chrome/src/shared/mock-script.ts:24` | `MockScriptResponse` | types |
| `chrome/src/shared/mock-sync-types.ts:72` | `MockConversation` | types |
| `chrome/src/shared/mock-view.ts:35` | `codeRef` | exports |
| `chrome/src/shared/network-controls.ts:27` | `DEFAULT_NETWORK_CONTROL_SETTINGS` | exports |
| `chrome/src/shared/network-controls.ts:89` | `getThrottlingProfile` | exports |
| `chrome/src/shared/network.ts:3` | `BodyState` | types |
| `chrome/src/shared/network.ts:36` | `NameValuePair` | types |
| `chrome/src/shared/network.ts:103` | `DevtoolsGetContent` | types |
| `chrome/src/shared/page-context.ts:109` | `ContextSource` | types |
| `chrome/src/shared/page-context.ts:117` | `ContextPage` | types |
| `chrome/src/shared/page-context.ts:125` | `ContextMemory` | types |
| `chrome/src/shared/page-context.ts:132` | `ContextSkill` | types |
| `chrome/src/shared/page-context.ts:138` | `ContextWatch` | types |
| `chrome/src/shared/page-context.ts:155` | `ContextGroup` | types |
| `chrome/src/shared/page-context.ts:304` | `PageContextStatus` | types |
| `chrome/src/shared/pick.ts:16` | `PickStyleItem` | types |
| `chrome/src/shared/pick.ts:79` | `PickRecordInput` | types |
| `chrome/src/shared/pick.ts:423` | `recordToMarkdown` | exports |
| `chrome/src/shared/recording-messages.ts:9` | `RECORD_POINTED_MESSAGE` | exports |
| `chrome/src/shared/recording.ts:6` | `StepKind` | types |
| `chrome/src/shared/recording.ts:89` | `MAX_UPLOAD_REQUESTS` | exports |
| `chrome/src/shared/recording.ts:90` | `BODY_BUDGET` | exports |
| `chrome/src/shared/resource-search.ts:3` | `RESOURCE_SEARCH_RESULT_LIMIT` | exports |
| `chrome/src/shared/resource-search.ts:4` | `RESOURCE_SEARCH_RESULT_LIMIT_PER_FILE` | exports |
| `chrome/src/shared/resource-search.ts:7` | `ResourceSource` | types |
| `chrome/src/shared/resource-tree.ts:4` | `ResourceTreeNodeType` | types |
| `chrome/src/shared/resource-tree.ts:5` | `ResourceTreeFileKind` | types |
| `chrome/src/shared/tab-tidy-messages.ts:33` | `TabTidyFailure` | types |
| `chrome/src/shared/tab-tidy-messages.ts:34` | `TabProposalState` | types |
| `chrome/src/shared/tab-tidy-messages.ts:60` | `TabSelection` | types |
| `chrome/src/shared/tab-tidy.ts:16` | `CLOSED_LIMIT` | exports |
| `chrome/src/shared/tab-tidy.ts:57` | `proposalSchema` | exports |
| `chrome/src/shared/tab-tidy.ts:86` | `tabStashName` | exports |
| `chrome/src/shared/ui/code.ts:4` | `CodeTokenKind` | types |
| `chrome/src/shared/ui/index.ts:17` | `UiIcon` | exports |
| `chrome/src/shared/ui/index.ts:23` | `UiSheet` | exports |
| `chrome/src/shared/ui/index.ts:28` | `DiffLine` | types |
| `chrome/src/shared/ui/index.ts:29` | `IconName` | types |
| `chrome/src/shared/ui/index.ts:30` | `SelectOption` | types |
| `chrome/src/shared/use-bridge-state.ts:16` | `bridgeCommand` | exports |
| `chrome/src/shared/use-mock-tab.ts:28` | `runMockCommand` | exports |
| `chrome/src/shared/use-user-state-context.ts:40` | `UserStateProfilePatch` | types |
| `chrome/src/shared/user-state-settings.ts:8` | `userStateSettingsSchema` | exports |
| `chrome/src/shared/walk.ts:27` | `WalkStatus` | types |
| `chrome/src/shared/walk.ts:51` | `WalkCheckInfo` | types |
| `chrome/src/shared/watch-messages.ts:39` | `WatchChanged` | types |
| `chrome/src/shared/watch-messages.ts:45` | `WatchPrepareMessage` | types |
| `chrome/src/shared/watch-messages.ts:89` | `WATCH_REQUEST_TTL_MS` | exports |
| `chrome/src/shared/watch-task.ts:14` | `WATCH_DEFAULT_INTERVAL` | exports |
| `chrome/src/shared/watch-task.ts:20` | `WatchState` | types |
| `chrome/src/shared/watch-task.ts:35` | `WatchResultStatus` | types |
| `chrome/src/shared/watch-text.ts:13` | `WATCH_TIME_RULES` | exports |
| `chrome/src/shared/watch-view.ts:37` | `watchNeedsAction` | exports |
| `chrome/src/shared/watch-view.ts:107` | `watchVerdictOf` | exports |
| `chrome/src/shared/watch-view.ts:121` | `watchResultFits` | exports |
| `chrome/src/sidepanel/login-pending.ts:8` | `LoginPendingRow` | types |
| `chrome/src/sidepanel/tabs-view.ts:38` | `PlanBlockGroup` | types |
| `chrome/src/sidepanel/tabs-view.ts:39` | `PlanBlockStash` | types |
| `chrome/src/sidepanel/tabs-view.ts:95` | `planTabIds` | exports |
| `chrome/src/sidepanel/use-mock-assist.ts:64` | `bridgeBrowserId` | exports |
| `chrome/src/sidepanel/use-recording.ts:201` | `RecordingContext` | types |
| `chrome/src/sidepanel/use-walk.ts:23` | `WalkPhase` | types |
| `chrome/src/sidepanel/use-walk.ts:271` | `WalkContext` | types |
| `chrome/src/sidepanel/use-watch.ts:287` | `WatchContext` | types |
| `chrome/vitest.e2e.config.ts:22` | `default` | exports |
| `packages/cli/vite.config.ts:11` | `default` | exports |
| `packages/figma-plugin/src/client.ts:9` | `API` | exports |
| `packages/figma-plugin/src/executor.ts:286` | `exportNodes` | exports |
| `packages/figma-plugin/src/protocol.ts:7` | `TaskKind` | types |
| `packages/plugin-sdk/agent-login.ts:26` | `AgentLoginContext` | types |
| `packages/plugin-sdk/agent-login.ts:39` | `AgentLoginResult` | types |
| `packages/plugin-sdk/agent-login.ts:52` | `AgentLoginApi` | types |
| `packages/plugin-sdk/blocks.ts:20` | `GENERIC_KINDS` | exports |
| `packages/plugin-sdk/blocks.ts:22` | `Card` | types |
| `packages/plugin-sdk/blocks.ts:24` | `Metric` | types |
| `packages/plugin-sdk/blocks.ts:28` | `ListItem` | types |
| `packages/plugin-sdk/charts.ts:208` | `ensureChartStyle` | exports |
| `packages/plugin-sdk/charts.ts:247` | `setChartMotion` | exports |
| `packages/plugin-sdk/charts.ts:308` | `withUnit` | exports |
| `packages/plugin-sdk/charts.ts:414` | `seriesColor` | exports |
| `packages/plugin-sdk/charts.ts:1127` | `trendOf` | exports |
| `packages/plugin-sdk/client.ts:7` | `OTLP_ATTRIBUTES` | exports |
| `packages/plugin-sdk/client.ts:7` | `toOtlp` | exports |
| `packages/plugin-sdk/client.ts:9` | `OmemEvent` | types |
| `packages/plugin-sdk/client.ts:13` | `GENERIC_KINDS` | exports |
| `packages/plugin-sdk/client.ts:13` | `UiField` | types |
| `packages/plugin-sdk/client.ts:13` | `ViewComponent` | types |
| `packages/plugin-sdk/client.ts:13` | `renderView` | exports |
| `packages/plugin-sdk/client.ts:14` | `PluginSlot` | types |
| `packages/plugin-sdk/client.ts:14` | `PluginSlotApi` | types |
| `packages/plugin-sdk/client.ts:14` | `PluginSlotContext` | types |
| `packages/plugin-sdk/client.ts:14` | `PluginSlotPlace` | types |
| `packages/plugin-sdk/client.ts:14` | `PluginSlotWhen` | types |
| `packages/plugin-sdk/client.ts:19` | `PluginSlotView` | types |
| `packages/plugin-sdk/client.ts:21` | `PluginSlotBlock` | types |
| `packages/plugin-sdk/client.ts:23` | `PluginArtifact` | types |
| `packages/plugin-sdk/client.ts:23` | `PluginArtifactInput` | types |
| `packages/plugin-sdk/client.ts:23` | `PluginConnection` | types |
| `packages/plugin-sdk/client.ts:23` | `PluginHook` | types |
| `packages/plugin-sdk/client.ts:23` | `PluginHookRequest` | types |
| `packages/plugin-sdk/client.ts:23` | `PluginHookResult` | types |
| `packages/plugin-sdk/client.ts:23` | `PluginObject` | types |
| `packages/plugin-sdk/client.ts:23` | `PluginObjectAction` | types |
| `packages/plugin-sdk/client.ts:23` | `PluginObjectApi` | types |
| `packages/plugin-sdk/client.ts:23` | `PluginObjectContext` | types |
| `packages/plugin-sdk/client.ts:23` | `PluginObjectState` | types |
| `packages/plugin-sdk/client.ts:23` | `PluginSignal` | types |
| `packages/plugin-sdk/client.ts:25` | `AgentLoginApi` | types |
| `packages/plugin-sdk/client.ts:25` | `AgentLoginContext` | types |
| `packages/plugin-sdk/client.ts:25` | `AgentLoginDef` | types |
| `packages/plugin-sdk/client.ts:25` | `AgentLoginResult` | types |
| `packages/plugin-sdk/client.ts:26` | `CommandDescription` | types |
| `packages/plugin-sdk/client.ts:26` | `CommandJudgeCall` | types |
| `packages/plugin-sdk/client.ts:26` | `CommandVerdict` | types |
| `packages/plugin-sdk/client.ts:26` | `CredentialApi` | types |
| `packages/plugin-sdk/client.ts:26` | `CredentialCommand` | types |
| `packages/plugin-sdk/client.ts:26` | `CredentialContext` | types |
| `packages/plugin-sdk/client.ts:26` | `CredentialDef` | types |
| `packages/plugin-sdk/client.ts:26` | `CredentialOutcome` | types |
| `packages/plugin-sdk/client.ts:26` | `CredentialPrompt` | types |
| `packages/plugin-sdk/client.ts:26` | `CredentialShow` | types |
| `packages/plugin-sdk/client.ts:26` | `CredentialStep` | types |
| `packages/plugin-sdk/client.ts:57` | `VoiceState` | types |
| `packages/plugin-sdk/client.ts:60` | `VoiceRecord` | types |
| `packages/plugin-sdk/client.ts:69` | `OmemStream` | types |
| `packages/plugin-sdk/cloud-identity.ts:2` | `CloudIdentity` | types |
| `packages/plugin-sdk/credential.ts:241` | `CredentialApi` | types |
| `packages/plugin-sdk/hook.ts:5` | `PluginHookResponse` | types |
| `packages/plugin-sdk/objects.ts:34` | `PluginRunAs` | types |
| `packages/plugin-sdk/objects.ts:46` | `PluginSignal` | types |
| `packages/plugin-sdk/objects.ts:51` | `PluginObjectState` | types |
| `packages/plugin-sdk/objects.ts:58` | `PluginObjectAction` | types |
| `packages/plugin-sdk/objects.ts:67` | `PluginHookResult` | types |
| `packages/plugin-sdk/objects.ts:70` | `PluginObjectApi` | types |
| `packages/plugin-sdk/otlp.ts:21` | `OtlpAttribute` | types |
| `packages/plugin-sdk/otlp.ts:25` | `OtlpSpan` | types |
| `packages/plugin-sdk/otlp.ts:29` | `OtlpLogRecord` | types |
| `packages/plugin-sdk/otlp.ts:32` | `OtlpNumberDataPoint` | types |
| `packages/plugin-sdk/otlp.ts:35` | `OtlpMetric` | types |
| `packages/plugin-sdk/otlp.ts:39` | `ExportTraceServiceRequest` | types |
| `packages/plugin-sdk/otlp.ts:40` | `ExportLogsServiceRequest` | types |
| `packages/plugin-sdk/otlp.ts:41` | `ExportMetricsServiceRequest` | types |
| `packages/plugin-sdk/server.ts:2` | `CloudIdentity` | types |
| `packages/plugin-sdk/server.ts:4` | `TelemetryContent` | types |
| `packages/plugin-sdk/server.ts:4` | `TelemetryContext` | types |
| `packages/plugin-sdk/server.ts:4` | `TelemetryPattern` | types |
| `packages/plugin-sdk/server.ts:4` | `TelemetryType` | types |
| `packages/plugin-sdk/server.ts:7` | `CommandDescription` | types |
| `packages/plugin-sdk/server.ts:7` | `CommandJudgeCall` | types |
| `packages/plugin-sdk/server.ts:7` | `CommandOutcomeCall` | types |
| `packages/plugin-sdk/server.ts:7` | `CommandOutcomeVerdict` | types |
| `packages/plugin-sdk/server.ts:7` | `CommandVerdict` | types |
| `packages/plugin-sdk/server.ts:7` | `CredentialApi` | types |
| `packages/plugin-sdk/server.ts:7` | `CredentialCommand` | types |
| `packages/plugin-sdk/server.ts:7` | `CredentialContext` | types |
| `packages/plugin-sdk/server.ts:7` | `CredentialDef` | types |
| `packages/plugin-sdk/server.ts:7` | `CredentialOutcome` | types |
| `packages/plugin-sdk/server.ts:7` | `CredentialPrompt` | types |
| `packages/plugin-sdk/server.ts:7` | `CredentialShow` | types |
| `packages/plugin-sdk/server.ts:7` | `CredentialStep` | types |
| `packages/plugin-sdk/server.ts:17` | `EventType` | types |
| `packages/plugin-sdk/server.ts:46` | `CommentRef` | types |
| `packages/plugin-sdk/server.ts:101` | `ParsedSource` | types |
| `packages/plugin-sdk/server.ts:113` | `OutletRecipient` | types |
| `packages/plugin-sdk/server.ts:119` | `OutAsk` | types |
| `packages/plugin-sdk/server.ts:131` | `OutletAnswer` | types |
| `packages/plugin-sdk/server.ts:136` | `FlowContext` | types |
| `packages/plugin-sdk/server.ts:142` | `FlowProvider` | types |
| `packages/plugin-sdk/server.ts:146` | `RunnerResult` | types |
| `packages/plugin-sdk/server.ts:153` | `GateScope` | types |
| `packages/plugin-sdk/service.mjs:21` | `serve` | exports |
| `packages/plugin-sdk/slots.ts:17` | `PluginSlotPlace` | types |
| `packages/plugin-sdk/slots.ts:23` | `PluginSlotWhen` | types |
| `packages/plugin-sdk/slots.ts:33` | `PluginSlotApi` | types |
| `packages/plugin-sdk/telemetry.ts:3` | `TelemetryDomain` | types |
| `packages/plugin-sdk/telemetry.ts:13` | `TelemetryPattern` | types |
| `plugins/connect/engine.ts:78` | `fill` | exports |
| `plugins/connect/nango.ts:71` | `CAPTURE_GROUPS` | exports |
| `plugins/connect/server.ts:50` | `default` | exports |
| `plugins/english/learner.ts:15` | `PROFILE_SKILLS` | exports |
| `plugins/english/learner.ts:17` | `Skill` | types |
| `plugins/english/learner.ts:19` | `DIFFICULTY` | exports |
| `plugins/english/learner.ts:20` | `START_RATING` | exports |
| `plugins/english/materials.ts:14` | `Expression` | types |
| `plugins/english/server.ts:39` | `ItemResult` | types |
| `plugins/english/server.ts:145` | `speakingInstructions` | exports |
| `plugins/english/server.ts:184` | `default` | exports |
| `plugins/english/web/types.ts:5` | `Expression` | types |
| `plugins/english/web/types.ts:22` | `ItemResult` | types |
| `plugins/english/web/types.ts:56` | `SpeakingAssessment` | types |
| `plugins/english/web/types.ts:57` | `SpeakingResult` | types |
| `plugins/figma/components.ts:27` | `variantValues` | exports |
| `plugins/figma/pages.ts:29` | `PAGE_BYTES` | exports |
| `plugins/figma/pages.ts:33` | `FRAME_CHARS` | exports |
| `plugins/figma/pages.ts:35` | `FILE_CHARS` | exports |
| `plugins/figma/pages.ts:43` | `isDivider` | exports |
| `plugins/figma/pages.ts:102` | `fileMeta` | exports |
| `plugins/figma/pages.ts:139` | `pageRef` | exports |
| `plugins/figma/pages.ts:263` | `richText` | exports |
| `plugins/figma/pages.ts:411` | `commentsText` | exports |
| `plugins/figma/read-tools.ts:19` | `DEPTH` | exports |
| `plugins/figma/read-tools.ts:20` | `MAX_CHARS` | exports |
| `plugins/figma/read-tools.ts:21` | `MAX_NODES` | exports |
| `plugins/figma/read-tools.ts:22` | `MAX_RENDER` | exports |
| `plugins/figma/server.ts:6` | `fileKey` | exports |
| `plugins/figma/server.ts:6` | `nodeId` | exports |
| `plugins/figma/server.ts:7` | `figmaColor` | exports |
| `plugins/figma/server.ts:7` | `figmaToProbe` | exports |
| `plugins/figma/server.ts:7` | `fitProbes` | exports |
| `plugins/figma/server.ts:8` | `stylesToTokens` | exports |
| `plugins/figma/server.ts:8` | `variablesToTokens` | exports |
| `plugins/figma/server.ts:9` | `componentCatalog` | exports |
| `plugins/figma/server.ts:10` | `commentsText` | exports |
| `plugins/figma/server.ts:10` | `readPage` | exports |
| `plugins/figma/server.ts:10` | `renderPage` | exports |
| `plugins/figma/server.ts:10` | `richText` | exports |
| `plugins/figma/server.ts:24` | `default` | exports |
| `plugins/figma/tokens.ts:14` | `FigmaCollection` | types |
| `plugins/github/actions.ts:9` | `Step` | types |
| `plugins/github/actions.ts:10` | `Job` | types |
| `plugins/github/actions.ts:14` | `failedJob` | exports |
| `plugins/github/actions.ts:16` | `runJobs` | exports |
| `plugins/github/api.ts:9` | `PROVIDER` | exports |
| `plugins/github/ci.ts:57` | `commitChecks` | exports |
| `plugins/github/ci.ts:68` | `stripLog` | exports |
| `plugins/github/ci.ts:150` | `jobCause` | exports |
| `plugins/github/ci.ts:157` | `failureOf` | exports |
| `plugins/github/server.ts:9` | `issueRef` | exports |
| `plugins/github/server.ts:11` | `failedRunSummary` | exports |
| `plugins/github/server.ts:12` | `commitChecks` | exports |
| `plugins/github/server.ts:12` | `verdictOf` | exports |
| `plugins/google/server.ts:25` | `driveId` | exports |
| `plugins/google/server.ts:54` | `default` | exports |
| `plugins/telemetryexport/server.ts:9` | `default` | exports |
| `scripts/bench-sql-driver.ts:13` | `benchmarkDriver` | exports |
| `scripts/doc-screens-uidesign.ts:29` | `seedFigmaPlugin` | exports |
| `scripts/sql-inventory.ts:23` | `DirectAccess` | types |
| `scripts/sql-inventory.ts:29` | `SQLITE_PATTERNS` | exports |
| `scripts/sql-inventory.ts:42` | `Location` | types |
| `scripts/sql-inventory.ts:54` | `SqlLiteral` | types |
| `scripts/sql-inventory.ts:78` | `normalizeSql` | exports |
| `scripts/sql-inventory.ts:442` | `BaselineMetric` | types |
| `scripts/sql-pg-check.ts:206` | `Category` | types |
| `scripts/sql-pg-check.ts:208` | `ACTIONS` | exports |
| `scripts/sql-pg-check.ts:252` | `scopeReason` | exports |
| `scripts/sql-pg-check.ts:423` | `fullCheck` | exports |
| `scripts/sql-pg-diff-batches.ts:11` | `DIFF_BATCHES` | exports |
| `scripts/sql-pg-diff.ts:24` | `excludedTables` | exports |
| `scripts/sql-pg-diff.ts:131` | `referencedTables` | exports |
| `scripts/sql-pg-diff.ts:135` | `queryScope` | exports |
| `scripts/sql-pg-diff.ts:215` | `DiffCategory` | types |
| `scripts/sql-pg-diff.ts:217` | `differenceReason` | exports |
| `scripts/sql-pg-schema.ts:16` | `DeferredObject` | types |
| `scripts/sql-pg-schema.ts:228` | `writeBaseline` | exports |
| `scripts/sql-pg-trigger-report.ts:43` | `renderTriggerComparison` | exports |
| `scripts/sql-record-check.ts:39` | `CoveragePoint` | types |
| `scripts/structure-layers.ts:9` | `Layer` | types |
| `scripts/structure-layers.ts:11` | `Edge` | types |
| `scripts/structure-layers.ts:192` | `renderLayers` | exports |
| `site/.vitepress/config.mts:6` | `default` | exports |
| `site/.vitepress/theme/index.ts:8` | `default` | exports |
| `src/agents/accounts.ts:57` | `AccountState` | nsTypes |
| `src/agents/accounts.ts:94` | `accountRoot` | nsExports |
| `src/agents/accounts.ts:254` | `accountToken` | nsExports |
| `src/agents/accounts.ts:653` | `loginMethods` | nsExports |
| `src/agents/accounts.ts:921` | `refreshPluginLogin` | nsExports |
| `src/agents/acp.ts:33` | `COMMAND_IDLE_MS` | nsExports |
| `src/agents/acp.ts:35` | `COMMAND_IDLE_UNMEASURED_MS` | nsExports |
| `src/agents/acp.ts:93` | `safeguardRefusal` | nsExports |
| `src/agents/acp.ts:127` | `modelNotes` | nsExports |
| `src/agents/acp.ts:1283` | `queueStatusOf` | nsExports |
| `src/agents/acp.ts:1334` | `keptInput` | nsExports |
| `src/agents/agent-logins.ts:23` | `AgentLoginResult` | types |
| `src/agents/agent-skills.ts:38` | `expandPath` | exports |
| `src/agents/agent-skills.ts:274` | `groupDescription` | exports |
| `src/agents/agent-skills.ts:685` | `lastSweep` | exports |
| `src/agents/agent-work.ts:45` | `workOfRun` | exports |
| `src/agents/ai-policy-proposal.ts:208` | `selectorText` | exports |
| `src/agents/artifacts.ts:27` | `ArtifactKind` | types |
| `src/agents/artifacts.ts:28` | `ArtifactSource` | types |
| `src/agents/artifacts.ts:52` | `MAX_FILE` | exports |
| `src/agents/artifacts.ts:54` | `MAX_WORK` | exports |
| `src/agents/ask-expiry.ts:24` | `LAPSE_REASON` | exports |
| `src/agents/ask-expiry.ts:152` | `DEFAULT_STALE_DAYS` | exports |
| `src/agents/asks.ts:14` | `forOwner` | exports |
| `src/agents/asks.ts:325` | `askText` | exports |
| `src/agents/asks.ts:348` | `ShownView` | types |
| `src/agents/assistants.ts:73` | `assistantOwner` | exports |
| `src/agents/attachments.ts:18` | `MAX_ATTACHMENTS` | exports |
| `src/agents/awareness.ts:49` | `isBackground` | exports |
| `src/agents/backend-names.ts:7` | `commandName` | exports |
| `src/agents/behavior-changes.ts:25` | `BEHAVIOR_CHANGE` | exports |
| `src/agents/behavior-changes.ts:129` | `ownerPresent` | exports |
| `src/agents/brief.ts:8` | `BRIEF_RULE` | exports |
| `src/agents/builtin-roles.ts:378` | `simplifyRoleCopy` | exports |
| `src/agents/capacity.ts:228` | `msSinceMidnight` | exports |
| `src/agents/catalog.ts:389` | `REGISTRY_URL` | exports |
| `src/agents/choose-ai.ts:33` | `AiChoice` | types |
| `src/agents/choose-ai.ts:408` | `choiceText` | exports |
| `src/agents/cloud-probe.ts:23` | `CloudHttp` | types |
| `src/agents/cloud-probe.ts:36` | `cloudIdentityNotice` | exports |
| `src/agents/code-branch.ts:77` | `sharedWithOrigin` | exports |
| `src/agents/code-branch.ts:524` | `rewrittenNote` | exports |
| `src/agents/code-branch.ts:861` | `ownerOnly` | exports |
| `src/agents/code-ci.ts:26` | `CiState` | types |
| `src/agents/code-ci.ts:301` | `fixWatch` | exports |
| `src/agents/code-delivery.ts:13` | `PARTIAL_PUSH` | exports |
| `src/agents/code-delivery.ts:14` | `PARTIAL_SKIP` | exports |
| `src/agents/code-git.ts:24` | `CodeGitOperation` | types |
| `src/agents/code-lessons.ts:23` | `repository` | exports |
| `src/agents/code-lessons.ts:70` | `codeRoot` | exports |
| `src/agents/code-lessons.ts:128` | `LESSON_HEADING` | exports |
| `src/agents/code-round-sync.ts:28` | `codeRoot` | exports |
| `src/agents/code-sync.ts:290` | `behindOrigin` | exports |
| `src/agents/code-tasks.ts:38` | `TaskKind` | types |
| `src/agents/code-tasks.ts:79` | `MAX_FOLLOW_DEPTH` | exports |
| `src/agents/code-tasks.ts:85` | `MAX_ATTEMPTS` | exports |
| `src/agents/code-tasks.ts:211` | `clampBudget` | exports |
| `src/agents/code-tasks.ts:384` | `ASSISTANT_OVERRULES` | exports |
| `src/agents/code-tasks.ts:387` | `overrules` | exports |
| `src/agents/code-tasks.ts:406` | `notReached` | exports |
| `src/agents/code-tasks.ts:570` | `startHeads` | exports |
| `src/agents/code-works.ts:19` | `WorkGroup` | types |
| `src/agents/code-works.ts:20` | `WorkStage` | types |
| `src/agents/code-works.ts:22` | `WorkAction` | types |
| `src/agents/code-works.ts:23` | `WorkRepo` | types |
| `src/agents/code-works.ts:24` | `WorkRound` | types |
| `src/agents/code-works.ts:31` | `WorkPhase` | types |
| `src/agents/code-works.ts:78` | `STALE_MS` | exports |
| `src/agents/code-works.ts:265` | `roundPhase` | exports |
| `src/agents/code.ts:194` | `authoredByOthers` | exports |
| `src/agents/code.ts:1555` | `conflictTask` | exports |
| `src/agents/command-executor.ts:211` | `executorCwd` | nsExports |
| `src/agents/command-gate-watch.ts:16` | `GATE_PROFILE_FIX` | exports |
| `src/agents/command-gate.ts:163` | `GATE_SCRIPT` | nsExports |
| `src/agents/command-gate.ts:1490` | `commandCard` | nsExports |
| `src/agents/command-learning.ts:64` | `meaning` | exports |
| `src/agents/command-trouble.ts:44` | `TROUBLE_KINDS` | exports |
| `src/agents/commands.ts:47` | `stopConversationRuns` | exports |
| `src/agents/commands.ts:964` | `lastMessages` | exports |
| `src/agents/commands.ts:979` | `parseModelArgs` | exports |
| `src/agents/credential-execution.ts:246` | `ownerSaid` | exports |
| `src/agents/credential-outcome.ts:223` | `ExecutedCommand` | types |
| `src/agents/credential-outcome.ts:223` | `executedCommands` | exports |
| `src/agents/credential-registry.ts:13` | `CredentialContext` | types |
| `src/agents/credentials.ts:38` | `CredentialSharing` | types |
| `src/agents/credentials.ts:312` | `loginLink` | exports |
| `src/agents/credentials.ts:743` | `CredentialState` | types |
| `src/agents/desktop-executor.ts:194` | `refusedNavigation` | exports |
| `src/agents/digest.ts:33` | `digestInput` | exports |
| `src/agents/digest.ts:52` | `DigestInput` | types |
| `src/agents/doubao-cli.ts:29` | `doubaoAppRoot` | exports |
| `src/agents/doubao-cli.ts:319` | `DOUBAO_SERVICE_BUSY` | exports |
| `src/agents/egress-ca.ts:15` | `rootDir` | exports |
| `src/agents/evolution-follow.ts:26` | `followKeys` | exports |
| `src/agents/evolution.ts:64` | `EvolutionRef` | types |
| `src/agents/evolution.ts:67` | `ReplaySample` | types |
| `src/agents/evolution.ts:301` | `reviseNote` | exports |
| `src/agents/front-desk.ts:235` | `answersColleague` | exports |
| `src/agents/front-desk.ts:237` | `memberTurn` | exports |
| `src/agents/heartbeat-material.ts:25` | `newChatLines` | exports |
| `src/agents/heartbeat-material.ts:36` | `freshLine` | exports |
| `src/agents/improve.ts:27` | `VERDICTS` | exports |
| `src/agents/jobs.ts:158` | `addMessage` | nsExports |
| `src/agents/jobs.ts:158` | `ensureConversation` | nsExports |
| `src/agents/jobs.ts:1870` | `DREAM_STOCK_BATCH` | nsExports |
| `src/agents/login-slots.ts:23` | `loginsRoot` | exports |
| `src/agents/login-slots.ts:37` | `folderEnv` | exports |
| `src/agents/models.ts:15` | `reviewModelAllowed` | exports |
| `src/agents/models.ts:51` | `modelMatches` | exports |
| `src/agents/network-policy.ts:85` | `parseNetworkIdentity` | exports |
| `src/agents/operation-policy.ts:15` | `HttpSource` | types |
| `src/agents/outcome-review.ts:54` | `sweepJob` | exports |
| `src/agents/outcome-review.ts:81` | `pendingAnswers` | exports |
| `src/agents/outcome-review.ts:96` | `nextBatch` | exports |
| `src/agents/outcome-review.ts:145` | `sweepOpen` | exports |
| `src/agents/outcome-review.ts:332` | `TASK_OUTCOMES` | exports |
| `src/agents/owner-now.ts:156` | `toldOwnerText` | exports |
| `src/agents/pair-scout.ts:27` | `CHECK_TOOLS` | exports |
| `src/agents/pair-signals.ts:4` | `toolFingerprint` | exports |
| `src/agents/pair-watch.ts:19` | `WATCH_TOOLS` | exports |
| `src/agents/peer-agent.ts:53` | `PEER_REVIEW_TOOLS` | exports |
| `src/agents/peer-agent.ts:223` | `stopPeerAgentTimers` | exports |
| `src/agents/peer-code.ts:99` | `peerCommands` | exports |
| `src/agents/person-sessions.ts:20` | `PersonState` | types |
| `src/agents/person-sessions.ts:57` | `syncLatest` | exports |
| `src/agents/preview-access.ts:67` | `directOrigin` | exports |
| `src/agents/preview-access.ts:232` | `forgetPreviewChecks` | exports |
| `src/agents/previews.ts:26` | `PreviewPort` | types |
| `src/agents/previews.ts:35` | `DIRECT_LINGER_MS` | exports |
| `src/agents/previews.ts:209` | `pathPreviews` | exports |
| `src/agents/proactive.ts:24` | `knobsLine` | exports |
| `src/agents/proactive.ts:43` | `corrected` | exports |
| `src/agents/proactive.ts:104` | `autoItemDigest` | exports |
| `src/agents/proactive.ts:138` | `ruleDigest` | exports |
| `src/agents/proactive.ts:180` | `coverageText` | exports |
| `src/agents/proactive.ts:195` | `recentDreamProposals` | exports |
| `src/agents/probe.ts:194` | `nameRunModels` | nsExports |
| `src/agents/profiles.ts:47` | `profileUsage` | exports |
| `src/agents/progress.ts:29` | `ProgressTask` | types |
| `src/agents/prompt-log.ts:17` | `PROMPT_LOG_MAX` | exports |
| `src/agents/prompt-log.ts:38` | `PromptTexts` | types |
| `src/agents/proposals.ts:18` | `proposalTarget` | exports |
| `src/agents/proposals.ts:364` | `PROPOSAL_NOTICE_DAYS` | exports |
| `src/agents/proposals.ts:366` | `proposalExpiresAt` | exports |
| `src/agents/quota.ts:223` | `codexCommand` | exports |
| `src/agents/registry-update.ts:117` | `upgradeRegistryAgent` | exports |
| `src/agents/replay-view.ts:30` | `MemoryFilter` | types |
| `src/agents/replay-view.ts:54` | `DEFAULT_LEVELS` | exports |
| `src/agents/replay-view.ts:218` | `asOfLabel` | exports |
| `src/agents/replay.ts:63` | `AXIS_LABEL` | exports |
| `src/agents/replay.ts:88` | `VERDICT_LABEL` | exports |
| `src/agents/replay.ts:284` | `researchProfiles` | exports |
| `src/agents/replay.ts:312` | `baseAI` | exports |
| `src/agents/replay.ts:344` | `chooseAxis` | exports |
| `src/agents/replay.ts:441` | `Cite` | types |
| `src/agents/reply-outcomes.ts:314` | `ownerJudged` | exports |
| `src/agents/reply-outcomes.ts:321` | `reviewable` | exports |
| `src/agents/reply-outcomes.ts:353` | `CHECK_LABELS` | exports |
| `src/agents/reply-outcomes.ts:354` | `CheckLabel` | types |
| `src/agents/reply-outcomes.ts:361` | `checkReply` | exports |
| `src/agents/rereview.ts:21` | `Resolution` | types |
| `src/agents/rereview.ts:22` | `RESOLUTION_LABEL` | exports |
| `src/agents/rereview.ts:225` | `rereviewRequest` | exports |
| `src/agents/review-chain.ts:197` | `splitChangePoints` | nsExports |
| `src/agents/review-chain.ts:284` | `currentPoints` | nsExports |
| `src/agents/review-chain.ts:668` | `REVIEW_RETRY_DELAY_MS` | nsExports |
| `src/agents/review-chain.ts:795` | `ReviewConclusion` | nsTypes |
| `src/agents/review-fix.ts:202` | `ownerDecisions` | exports |
| `src/agents/review-fix.ts:273` | `OTHERS_BRANCH` | exports |
| `src/agents/review.ts:25` | `BUILTIN_CHECKS` | exports |
| `src/agents/review.ts:34` | `SEVERITIES` | exports |
| `src/agents/review.ts:64` | `reviewCondition` | exports |
| `src/agents/review.ts:128` | `tierSchema` | exports |
| `src/agents/review.ts:151` | `rotationSchema` | exports |
| `src/agents/review.ts:152` | `checkSettingSchema` | exports |
| `src/agents/review.ts:153` | `reviewSettingsSchema` | exports |
| `src/agents/review.ts:194` | `LOOK_MARK` | exports |
| `src/agents/review.ts:567` | `findingKey` | exports |
| `src/agents/review.ts:574` | `blockingAccepted` | exports |
| `src/agents/run-calls.ts:62` | `callText` | exports |
| `src/agents/run-scope.ts:18` | `RECENT_MINUTES` | exports |
| `src/agents/run-scope.ts:33` | `deriveScope` | exports |
| `src/agents/run-scope.ts:116` | `RelatedRun` | types |
| `src/agents/run-scope.ts:190` | `relatedRuns` | exports |
| `src/agents/run-writes.ts:11` | `WriteTarget` | types |
| `src/agents/run-writes.ts:17` | `WriteAction` | types |
| `src/agents/runs.ts:508` | `bulkSlots` | nsExports |
| `src/agents/runs.ts:576` | `RESTART_RESUME_MS` | nsExports |
| `src/agents/sandbox-conformance.ts:78` | `conformanceBackends` | exports |
| `src/agents/sandbox-conformance.ts:115` | `ConformanceView` | types |
| `src/agents/sandbox-conformance.ts:116` | `ConformanceOpened` | types |
| `src/agents/sandbox-conformance.ts:123` | `ConformancePlanResult` | types |
| `src/agents/sandbox-conformance.ts:147` | `CONFORMANCE_TOTAL_MS` | exports |
| `src/agents/sandbox-conformance.ts:256` | `failuresOf` | exports |
| `src/agents/sandbox-conformance.ts:329` | `NamedVerdict` | types |
| `src/agents/shell-gate.ts:28` | `ShellName` | types |
| `src/agents/skill-groups.ts:15` | `GroupState` | types |
| `src/agents/skill-groups.ts:22` | `SkillState` | types |
| `src/agents/skill-share.ts:29` | `shareRefsOutside` | exports |
| `src/agents/spawn.ts:235` | `EFFORT_IDLE_FACTOR` | nsExports |
| `src/agents/task-types.ts:28` | `getTaskType` | exports |
| `src/agents/task-types.ts:116` | `taskTypeAppliesTo` | exports |
| `src/agents/threads.ts:188` | `WatchDecision` | types |
| `src/agents/tool-args.ts:13` | `argNames` | exports |
| `src/agents/tool-help.ts:283` | `SHELL_NOTE` | exports |
| `src/agents/tools.ts:2540` | `calledThrough` | nsExports |
| `src/agents/types.ts:161` | `withInstructions` | exports |
| `src/agents/ui-blocks.ts:126` | `viewComponent` | exports |
| `src/agents/ui-blocks.ts:189` | `CardHead` | types |
| `src/agents/ui-blocks.ts:237` | `visible` | exports |
| `src/agents/ui-pages.ts:16` | `PAGE_MAX` | exports |
| `src/agents/ui-pages.ts:45` | `pageTitle` | exports |
| `src/agents/wakes.ts:22` | `MAX_PENDING` | exports |
| `src/agents/wakes.ts:23` | `MAX_DAYS` | exports |
| `src/agents/weekly-report.ts:24` | `WEEKLY_DIR` | exports |
| `src/agents/weekly-report.ts:116` | `linesEnded` | exports |
| `src/agents/work-state-job.ts:115` | `workFactsChanged` | exports |
| `src/agents/work-state-job.ts:215` | `markPeopleSeen` | exports |
| `src/agents/work-state-job.ts:224` | `linesText` | exports |
| `src/agents/work-state-job.ts:241` | `chatsToProfile` | exports |
| `src/agents/work-state-job.ts:262` | `workStateTask` | exports |
| `src/agents/work-state.ts:20` | `SUMMARY_SECTION` | exports |
| `src/agents/work-state.ts:55` | `MERGED_SECTION` | exports |
| `src/agents/workspaces.ts:26` | `WorkspaceSettings` | types |
| `src/auth/audit-view.ts:19` | `AuditTone` | types |
| `src/auth/authenticators.ts:24` | `AuthenticatedIdentity` | types |
| `src/auth/chat-readers.ts:150` | `chatLinesSince` | exports |
| `src/auth/connections.ts:102` | `connectionView` | exports |
| `src/auth/external-tools.ts:19` | `CLIENT_HEADERS` | exports |
| `src/auth/http.ts:87` | `callbackUrl` | exports |
| `src/auth/login.ts:162` | `claimByEmail` | exports |
| `src/auth/permissions.ts:48` | `BUILTIN_ROLES` | exports |
| `src/auth/routes.ts:850` | `routeKey` | exports |
| `src/auth/vault.ts:119` | `getConnection` | exports |
| `src/auth/visibility.ts:32` | `feishuBase` | exports |
| `src/auth/visibility.ts:43` | `hasFeishuIdentity` | exports |
| `src/browser/watches.ts:21` | `watchSchema` | exports |
| `src/browser/watches.ts:27` | `watchPatchSchema` | exports |
| `src/browser/watches.ts:29` | `watchCheckedSchema` | exports |
| `src/browser/watches.ts:30` | `watchChangedSchema` | exports |
| `src/channels/citations.ts:66` | `citationMark` | exports |
| `src/channels/common.ts:70` | `citationUrl` | exports |
| `src/channels/common.ts:70` | `externalUrl` | exports |
| `src/channels/doubao-send.ts:31` | `DoubaoOutcome` | types |
| `src/channels/doubao-send.ts:72` | `doubaoSendReady` | exports |
| `src/channels/doubao-send.ts:101` | `doubaoSendPrompt` | exports |
| `src/channels/item-notification.ts:141` | `flowProgressCard` | exports |
| `src/channels/item-notification.ts:163` | `refName` | exports |
| `src/channels/lark-actions.ts:25` | `CALLBACK_WAIT_MS` | exports |
| `src/channels/lark-actions.ts:71` | `mayAct` | exports |
| `src/channels/lark-actions.ts:605` | `rawCard` | exports |
| `src/channels/lark-auth.ts:20` | `USER_FEATURES` | exports |
| `src/channels/lark-bot.ts:189` | `CONTENT_ONLY_TYPES` | exports |
| `src/channels/lark-bot.ts:255` | `goneReplyPlace` | exports |
| `src/channels/lark-chat-roll.ts:43` | `liveLastMonth` | exports |
| `src/channels/lark-cli-tools.ts:39` | `riskOf` | exports |
| `src/channels/lark-cli.ts:226` | `assertLarkResult` | exports |
| `src/channels/lark-doc-events.ts:290` | `CellValue` | types |
| `src/channels/lark-doc-events.ts:473` | `cellText` | exports |
| `src/channels/lark-doc-events.ts:541` | `rowText` | exports |
| `src/channels/lark-doc-events.ts:591` | `rowChanges` | exports |
| `src/channels/lark-doc-write.ts:162` | `UPDATE_COMMANDS` | exports |
| `src/channels/lark-doc-write.ts:163` | `UpdateCommand` | types |
| `src/channels/lark-doc-write.ts:193` | `updateFormat` | exports |
| `src/channels/lark-doc-write.ts:201` | `ownBot` | exports |
| `src/channels/lark-docs.ts:644` | `refreshLarkWikiLocation` | exports |
| `src/channels/lark-docs.ts:836` | `isPermanent` | exports |
| `src/channels/lark-docs.ts:929` | `unreadableReason` | exports |
| `src/channels/lark-docs.ts:1140` | `UNCHECKED_SQL` | exports |
| `src/channels/lark-feedback.ts:107` | `feedbackId` | exports |
| `src/channels/lark-feedback.ts:185` | `runProfileName` | exports |
| `src/channels/lark-feedback.ts:191` | `runModelLabel` | exports |
| `src/channels/lark-guest.ts:110` | `recentAsks` | exports |
| `src/channels/lark-invite.ts:23` | `Invitee` | types |
| `src/channels/lark-knowledge.ts:45` | `KB_STATUSES` | exports |
| `src/channels/lark-knowledge.ts:47` | `PRIORITIES` | exports |
| `src/channels/lark-knowledge.ts:49` | `KB_LEVELS` | exports |
| `src/channels/lark-knowledge.ts:51` | `NEW_SPACE_KINDS` | exports |
| `src/channels/lark-knowledge.ts:155` | `KB_SAMPLE` | exports |
| `src/channels/lark-knowledge.ts:176` | `directionHash` | exports |
| `src/channels/lark-knowledge.ts:308` | `lastDiscovery` | exports |
| `src/channels/lark-knowledge.ts:309` | `discoveryRunning` | exports |
| `src/channels/lark-knowledge.ts:327` | `scheduleScout` | exports |
| `src/channels/lark-knowledge.ts:435` | `acceptProposal` | exports |
| `src/channels/lark-knowledge.ts:446` | `applyMapping` | exports |
| `src/channels/lark-knowledge.ts:507` | `ensureCrawl` | exports |
| `src/channels/lark-knowledge.ts:542` | `KbAction` | types |
| `src/channels/lark-knowledge.ts:649` | `KbReadResult` | types |
| `src/channels/lark-knowledge.ts:745` | `lastReading` | exports |
| `src/channels/lark-knowledge.ts:746` | `readingRunning` | exports |
| `src/channels/lark-knowledge.ts:769` | `paceHold` | exports |
| `src/channels/lark-knowledge.ts:821` | `digestBudget` | exports |
| `src/channels/lark-knowledge.ts:894` | `lastDigest` | exports |
| `src/channels/lark-knowledge.ts:1036` | `KbProgress` | types |
| `src/channels/lark-member-capture.ts:62` | `chatTypes` | exports |
| `src/channels/lark-message-action.ts:60` | `ActionMessage` | types |
| `src/channels/lark-message-action.ts:134` | `describeMessages` | exports |
| `src/channels/lark-messages.ts:27` | `LarkResource` | types |
| `src/channels/lark-messages.ts:58` | `fmtTime` | exports |
| `src/channels/lark-messages.ts:114` | `withoutOpenIds` | exports |
| `src/channels/lark-messages.ts:116` | `MENTION_WITH_ID` | exports |
| `src/channels/lark-messages.ts:215` | `linesWritten` | exports |
| `src/channels/lark-personal.ts:48` | `setSubscriptions` | exports |
| `src/channels/lark-personal.ts:87` | `chatKind` | exports |
| `src/channels/lark-send.ts:48` | `larkBotOpenId` | exports |
| `src/channels/lark-send.ts:77` | `CardOption` | types |
| `src/channels/lark-send.ts:174` | `mentionInCard` | exports |
| `src/channels/lark-send.ts:313` | `TAG_COLOR` | exports |
| `src/channels/lark-send.ts:535` | `replyTargetGone` | exports |
| `src/channels/lark-send.ts:632` | `urgentLark` | exports |
| `src/channels/lark-send.ts:643` | `asCard` | exports |
| `src/channels/lark-send.ts:778` | `openInteractions` | exports |
| `src/channels/lark-setup.ts:392` | `larkSecretsExist` | exports |
| `src/channels/lark-ui.ts:280` | `STORED_IMAGE` | exports |
| `src/channels/lark-watch.ts:26` | `DEFAULT_BATCH_MINUTES` | exports |
| `src/channels/lark-watch.ts:328` | `listenedChats` | exports |
| `src/channels/listen-coach.ts:20` | `COACH_AFTER` | exports |
| `src/channels/listen-items.ts:90` | `syncItemContext` | exports |
| `src/channels/listen-problems.ts:25` | `ProblemState` | types |
| `src/channels/listen-problems.ts:48` | `STATE_WORDS` | exports |
| `src/channels/listen-problems.ts:50` | `FOLLOW_BATCH_MS` | exports |
| `src/channels/listen-problems.ts:65` | `getProblem` | exports |
| `src/channels/listen-problems.ts:198` | `newLines` | exports |
| `src/channels/listen-problems.ts:212` | `worthLooking` | exports |
| `src/channels/listen-triage.ts:35` | `TriageInput` | types |
| `src/channels/listen-triage.ts:51` | `triagePerson` | exports |
| `src/channels/listen.ts:129` | `DEFAULT_BATCH_MINUTES` | exports |
| `src/channels/listen.ts:130` | `DEFAULT_KNOBS` | exports |
| `src/channels/listen.ts:263` | `isMemberContext` | exports |
| `src/channels/listen.ts:452` | `ADOPT_RELEASE_MS` | exports |
| `src/channels/meeting-answers.ts:34` | `ANSWER_MAX_CHARS` | exports |
| `src/channels/meeting-answers.ts:76` | `answerState` | exports |
| `src/channels/meeting-answers.ts:106` | `callNames` | exports |
| `src/channels/meeting-answers.ts:321` | `clip` | exports |
| `src/channels/meeting-answers.ts:373` | `draftAnswerCard` | exports |
| `src/channels/mention-card.ts:52` | `ORIGIN_TEXT` | exports |
| `src/channels/mention-card.ts:53` | `BACKGROUND_TEXT` | exports |
| `src/channels/notify-read.ts:26` | `notificationsOfCard` | exports |
| `src/channels/watch-trial.ts:27` | `WATCH_DROP_REASONS` | exports |
| `src/channels/watch-trial.ts:93` | `personCard` | exports |
| `src/channels/watch-trial.ts:149` | `Verdict` | types |
| `src/channels/watch-trial.ts:164` | `WATCH_EXPERIENCE` | exports |
| `src/channels/watch-trial.ts:282` | `askOf` | exports |
| `src/channels/watch-trial.ts:372` | `maybeAskPromotion` | exports |
| `src/core/ai-errors.ts:21` | `errorParts` | exports |
| `src/core/ai-keys.ts:53` | `keyVars` | exports |
| `src/core/ai-keys.ts:128` | `DEFAULT_BASE` | exports |
| `src/core/ai-keys.ts:252` | `ERROR_WORD` | exports |
| `src/core/ai-keys.ts:262` | `defaultModel` | exports |
| `src/core/ai-keys.ts:274` | `decisionMedia` | exports |
| `src/core/ai-keys.ts:305` | `decisionChoices` | exports |
| `src/core/ai-keys.ts:453` | `listModels` | exports |
| `src/core/ai-keys.ts:507` | `builtinDefault` | exports |
| `src/core/ai-keys.ts:562` | `keysFileExists` | exports |
| `src/core/ai-relay-addr.ts:14` | `relayBase` | exports |
| `src/core/ai-relay-addr.ts:34` | `CONVERSATION_RELAY_WAIT_MS` | exports |
| `src/core/ai-relay-addr.ts:70` | `relayActivity` | exports |
| `src/core/ai-relay.ts:37` | `RelayError` | types |
| `src/core/ai-relay.ts:126` | `BACKGROUND_WAIT_MINUTES` | exports |
| `src/core/autostart.ts:31` | `autostartLabel` | exports |
| `src/core/bot-context.ts:9` | `botContext` | exports |
| `src/core/decision-log.ts:21` | `takeDecision` | nsExports |
| `src/core/decision-log.ts:28` | `capMaterial` | nsExports |
| `src/core/decision-scenes.ts:18` | `DecisionSceneReport` | types |
| `src/core/decision.ts:33` | `DecisionMediaInput` | types |
| `src/core/federation.ts:30` | `DEFAULT_KINDS` | exports |
| `src/core/federation.ts:202` | `mirrorOf` | exports |
| `src/core/federation.ts:236` | `PeerHit` | types |
| `src/core/health.ts:46` | `TIMES_USUAL` | exports |
| `src/core/health.ts:48` | `USUAL_DAYS` | exports |
| `src/core/health.ts:53` | `MIN_STALLS` | exports |
| `src/core/health.ts:58` | `STALL_MS_BAD` | exports |
| `src/core/health.ts:60` | `P99_BAD_MS` | exports |
| `src/core/health.ts:62` | `MIN_SLOW_SEARCHES` | exports |
| `src/core/health.ts:64` | `SLOW_SHARE_MIN_SEARCHES` | exports |
| `src/core/health.ts:66` | `CRASHES_BAD` | exports |
| `src/core/health.ts:68` | `HEAP_FULL` | exports |
| `src/core/health.ts:70` | `MEM_AVAILABLE_LOW` | exports |
| `src/core/health.ts:129` | `memorySample` | exports |
| `src/core/health.ts:262` | `stallSources` | exports |
| `src/core/health.ts:273` | `searchStages` | exports |
| `src/core/health.ts:359` | `judgeNow` | exports |
| `src/core/heap-sampling.ts:140` | `summarize` | exports |
| `src/core/images.ts:22` | `imageReady` | exports |
| `src/core/incidents.ts:10` | `incidentAreas` | exports |
| `src/core/item-push.ts:26` | `assistantItemNotice` | exports |
| `src/core/listening.ts:156` | `dialHost` | exports |
| `src/core/loop-monitor.ts:24` | `Stall` | types |
| `src/core/media.ts:224` | `VIDEO_MAX_SIDE` | exports |
| `src/core/member-assist.ts:27` | `SELF_KEYS` | exports |
| `src/core/mesh-write.ts:23` | `FORWARDED` | exports |
| `src/core/mesh.ts:230` | `lentToday` | exports |
| `src/core/message-origins.ts:88` | `watchRunSourceSpaces` | exports |
| `src/core/node-mode.ts:15` | `BACKUP_SCHEDULES` | exports |
| `src/core/notify.ts:35` | `NOTIFY_NEEDS` | exports |
| `src/core/notify.ts:40` | `laterOrSilent` | exports |
| `src/core/notify.ts:47` | `ChannelGate` | types |
| `src/core/notify.ts:49` | `registerNotificationGate` | exports |
| `src/core/notify.ts:52` | `channelAllows` | exports |
| `src/core/notify.ts:467` | `RECUR_HOURS` | exports |
| `src/core/notify.ts:508` | `REPEAT_HOURS` | exports |
| `src/core/notify.ts:536` | `LIVE_HOURS` | exports |
| `src/core/notify.ts:543` | `liveItemCard` | exports |
| `src/core/notify.ts:555` | `sameAsk` | exports |
| `src/core/peer-acp.ts:89` | `servableAgent` | exports |
| `src/core/peer-back.ts:32` | `BACK_PATH` | exports |
| `src/core/peer-backup.ts:183` | `tellElsewhere` | exports |
| `src/core/peer-exec.ts:34` | `SLOW_TOOL_MS` | exports |
| `src/core/peer-inspect.ts:93` | `SEARCH_PREVIEW_MAX` | exports |
| `src/core/peer-inspect.ts:117` | `PROMPT_PREVIEW_MAX` | exports |
| `src/core/pull-data.ts:205` | `rewriteRefs` | exports |
| `src/core/pull-held.ts:18` | `HeldState` | types |
| `src/core/pull-transfer.ts:31` | `PullSelection` | types |
| `src/core/pull.ts:27` | `PullPart` | types |
| `src/core/pull.ts:27` | `PullSelection` | types |
| `src/core/pull.ts:27` | `filesStream` | exports |
| `src/core/pull.ts:32` | `PullOptions` | types |
| `src/core/run-trigger.ts:32` | `VIA_LABEL` | exports |
| `src/core/shares.ts:36` | `ReviewShareFinding` | types |
| `src/core/shares.ts:45` | `SHARE_TOKEN` | exports |
| `src/core/shares.ts:52` | `shareScope` | exports |
| `src/core/shares.ts:64` | `stripRefs` | exports |
| `src/core/spaces.ts:18` | `SPACE_KIND_LABELS` | exports |
| `src/core/sql-dialect/lexer.ts:1` | `TokenKind` | types |
| `src/core/sql-driver/dependencies.ts:55` | `hasOsdk` | exports |
| `src/core/sql-driver/import-sqlite.ts:134` | `serviceAnswering` | exports |
| `src/core/sql-driver/import-sqlite.ts:168` | `jsonbSafe` | exports |
| `src/core/sql-driver/metadata.ts:8` | `StatementMetadata` | types |
| `src/core/sql-driver/open.ts:10` | `DatabaseStartError` | exports |
| `src/core/sql-driver/open.ts:36` | `readWrite` | exports |
| `src/core/sql-driver/open.ts:48` | `openPostgres` | exports |
| `src/core/sql-driver/schema.ts:17` | `SCHEMA_MIGRATIONS_TABLE` | exports |
| `src/core/sql-driver/schema.ts:22` | `MIGRATE_COMMAND` | exports |
| `src/core/sql-driver/schema.ts:26` | `IMPORT_COMMAND` | exports |
| `src/core/sql-driver/schema.ts:29` | `schemaDir` | exports |
| `src/core/sql-driver/schema.ts:42` | `migrationPath` | exports |
| `src/core/sql-driver/types.ts:20` | `TransportModule` | types |
| `src/core/sql-driver/types.ts:21` | `TransportProvider` | types |
| `src/core/sql-record.ts:10` | `SQL_RESULT_RECORDING` | exports |
| `src/core/sql-values.ts:65` | `normalizedValue` | exports |
| `src/core/sql-values.ts:89` | `rowKey` | exports |
| `src/core/storage-scan.ts:34` | `FileOrigin` | types |
| `src/core/tool-bugs.ts:33` | `bugSignature` | exports |
| `src/core/tools.ts:19` | `OSDK_TOOLS` | exports |
| `src/core/tools.ts:223` | `toolVersion` | exports |
| `src/core/util.ts:80` | `lineCount` | exports |
| `src/core/voice.ts:30` | `VOICE_TOOLS` | exports |
| `src/core/voice.ts:51` | `voiceInstructions` | exports |
| `src/core/voice.ts:171` | `getVoiceSession` | exports |
| `src/core/wal-checkpoint.ts:27` | `WAL_CHECKPOINT_DEFAULTS` | exports |
| `src/core/wal-checkpoint.ts:156` | `WAL_BAD_BYTES` | exports |
| `src/core/wal-checkpoint.ts:158` | `WAL_CHECKPOINT_STALE_MS` | exports |
| `src/core/work-hours.ts:70` | `workCalendar` | exports |
| `src/data/definitions.ts:23` | `PROCESS_DIRS` | exports |
| `src/data/definitions.ts:42` | `parseDefinition` | exports |
| `src/data/metrics.ts:30` | `MetricSchedule` | types |
| `src/data/metrics.ts:31` | `MetricStatus` | types |
| `src/data/metrics.ts:32` | `MetricDefiner` | types |
| `src/data/metrics.ts:39` | `VIEW_KINDS` | exports |
| `src/data/metrics.ts:41` | `MetricView` | types |
| `src/data/metrics.ts:104` | `COLLECTED` | exports |
| `src/data/metrics.ts:377` | `additive` | exports |
| `src/data/metrics.ts:434` | `metricCharts` | exports |
| `src/data/metrics.ts:467` | `figureSeries` | exports |
| `src/data/metrics.ts:621` | `MetricDecision` | types |
| `src/data/metrics.ts:624` | `metricDecisions` | exports |
| `src/designs/types.ts:13` | `Field` | types |
| `src/designs/types.ts:52` | `DESIGN_ORIGINS` | exports |
| `src/designs/types.ts:53` | `DESIGN_STATUSES` | exports |
| `src/designs/types.ts:99` | `tableSchema` | exports |
| `src/designs/types.ts:103` | `fieldSchema` | exports |
| `src/designs/types.ts:110` | `concernSchema` | exports |
| `src/designs/types.ts:119` | `decisionSchema` | exports |
| `src/designs/types.ts:153` | `DesignBodyInput` | types |
| `src/designs/work.ts:32` | `DesignMode` | types |
| `src/designs/work.ts:34` | `DesignWait` | types |
| `src/designs/work.ts:42` | `wantsDesign` | exports |
| `src/designs/work.ts:176` | `tasksOf` | exports |
| `src/evals/cases.ts:35` | `Materials` | types |
| `src/evals/cases.ts:98` | `NIGHTLY_MAX` | exports |
| `src/evals/cases.ts:99` | `AUTO_KEEP` | exports |
| `src/evals/cases.ts:101` | `evalsDir` | exports |
| `src/evals/cases.ts:118` | `citedIn` | exports |
| `src/evals/retrieval.ts:29` | `RetrievalRow` | types |
| `src/evals/run.ts:50` | `EvalAI` | types |
| `src/evals/run.ts:51` | `EvalSkill` | types |
| `src/evals/run.ts:67` | `MAX_CONFIGS` | exports |
| `src/evals/run.ts:68` | `MAX_CASES` | exports |
| `src/evals/run.ts:200` | `EVAL_JUDGE_NOT_CHOSEN` | exports |
| `src/evals/run.ts:203` | `evalJudge` | exports |
| `src/evals/run.ts:671` | `ConfigSummary` | types |
| `src/evals/run.ts:672` | `PairSummary` | types |
| `src/evals/run.ts:734` | `CaseRow` | types |
| `src/evals/run.ts:811` | `LIVE_TOOLS` | exports |
| `src/evals/tape-files.ts:11` | `TapeRestore` | types |
| `src/evals/tape.ts:51` | `TAPED_KINDS` | exports |
| `src/evals/tape.ts:55` | `ENTRY_MAX` | exports |
| `src/evals/tape.ts:59` | `RUN_MAX` | exports |
| `src/evals/tape.ts:61` | `KEEP_DAYS` | exports |
| `src/flows/commits.ts:105` | `withdrawLegacyAsks` | exports |
| `src/flows/definitions.ts:27` | `tierSchema` | exports |
| `src/flows/engine.ts:1264` | `stageCaller` | nsExports |
| `src/flows/objects.ts:95` | `flowObjects` | exports |
| `src/flows/people.ts:30` | `personOf` | exports |
| `src/flows/people.ts:41` | `usablePerson` | exports |
| `src/flows/people.ts:94` | `stageAssignee` | exports |
| `src/flows/plugin-objects.ts:12` | `ObjectRow` | types |
| `src/flows/review.ts:91` | `inferEvent` | exports |
| `src/flows/review.ts:195` | `computeReview` | exports |
| `src/flows/review.ts:287` | `reviewText` | exports |
| `src/flows/stage-card.ts:36` | `ownHeadings` | exports |
| `src/hooks.ts:38` | `claudeTranscript` | exports |
| `src/insights/insights.ts:32` | `RUN_COLUMNS` | exports |
| `src/insights/insights.ts:99` | `modelKey` | exports |
| `src/insights/insights.ts:128` | `usageSection` | exports |
| `src/insights/insights.ts:167` | `coverageSection` | exports |
| `src/insights/insights.ts:183` | `shieldSection` | exports |
| `src/insights/insights.ts:210` | `othersSection` | exports |
| `src/insights/insights.ts:229` | `qualitySection` | exports |
| `src/insights/insights.ts:336` | `deliverySection` | exports |
| `src/insights/insights.ts:356` | `flowsSection` | exports |
| `src/insights/insights.ts:433` | `studySection` | exports |
| `src/insights/insights.ts:498` | `knowledgeSection` | exports |
| `src/insights/insights.ts:556` | `distillSection` | exports |
| `src/insights/insights.ts:594` | `costSection` | exports |
| `src/insights/scenes.ts:21` | `profileScenes` | exports |
| `src/insights/search-funnel.ts:5` | `FunnelKind` | types |
| `src/insights/search-funnel.ts:6` | `FunnelCounts` | types |
| `src/insights/search-funnel.ts:7` | `NeverFound` | types |
| `src/insights/types.ts:7` | `Chart` | types |
| `src/insights/types.ts:16` | `BreakdownDim` | types |
| `src/items/auto-cases.ts:59` | `noteItemCase` | exports |
| `src/items/auto.ts:46` | `citesOwner` | exports |
| `src/items/auto.ts:73` | `namedRule` | exports |
| `src/items/auto.ts:80` | `namedListen` | exports |
| `src/items/auto.ts:94` | `gateMaterial` | exports |
| `src/items/chain.ts:38` | `ChainKind` | types |
| `src/items/chain.ts:39` | `ChainEntry` | types |
| `src/items/chain.ts:57` | `ChainSegments` | types |
| `src/items/chain.ts:58` | `ChainGroup` | types |
| `src/items/change-step-store.ts:8` | `changeStepsSchema` | exports |
| `src/items/changes.ts:57` | `ChangeAddition` | types |
| `src/items/choices.ts:13` | `CHOICE_KINDS` | exports |
| `src/items/choices.ts:32` | `CHANGED` | exports |
| `src/items/choices.ts:45` | `LATER_DAYS` | exports |
| `src/items/choices.ts:96` | `choiceLine` | exports |
| `src/items/choices.ts:105` | `ChoiceDescriptor` | types |
| `src/items/choices.ts:115` | `labelChoice` | exports |
| `src/items/deadline-check.ts:16` | `DEADLINE_WINDOW_MS` | exports |
| `src/items/deadline-check.ts:148` | `deadlineAlreadyOffered` | exports |
| `src/items/expiry.ts:40` | `kindLabel` | exports |
| `src/items/expiry.ts:50` | `lastActivity` | exports |
| `src/items/expiry.ts:164` | `recentFindings` | exports |
| `src/items/expiry.ts:221` | `OwnerLine` | types |
| `src/items/lifecycle.ts:41` | `KEEP_DAYS` | exports |
| `src/items/lifecycle.ts:53` | `CONFIDENCE` | exports |
| `src/items/lifecycle.ts:62` | `watchDays` | exports |
| `src/items/lifecycle.ts:68` | `keptAt` | exports |
| `src/items/lifecycle.ts:123` | `quietGuards` | exports |
| `src/items/lifecycle.ts:128` | `holdText` | exports |
| `src/items/lifecycle.ts:158` | `recordOutcome` | exports |
| `src/items/lifecycle.ts:172` | `outcomeOf` | exports |
| `src/items/lifecycle.ts:212` | `backToActive` | exports |
| `src/items/lifecycle.ts:231` | `keepWatching` | exports |
| `src/items/lifecycle.ts:280` | `reopenLine` | exports |
| `src/items/line-schemas.ts:8` | `focusSchema` | exports |
| `src/items/lines.ts:75` | `getNext` | exports |
| `src/items/lines.ts:234` | `nextDenied` | exports |
| `src/items/lines.ts:508` | `lineOf` | exports |
| `src/items/materials.ts:25` | `MATERIAL_KINDS` | exports |
| `src/items/member-progress.ts:23` | `PROGRESS_HANDLER` | exports |
| `src/items/member-progress.ts:24` | `UNABLE_OPTION` | exports |
| `src/items/member-routine.ts:31` | `RoutineSource` | types |
| `src/items/member-work.ts:51` | `seesItem` | exports |
| `src/items/member-work.ts:103` | `scrubTargets` | exports |
| `src/items/member-work.ts:160` | `memberLineView` | exports |
| `src/items/people.ts:34` | `FOCUS_TYPE_LABEL` | exports |
| `src/items/people.ts:40` | `parseFocus` | exports |
| `src/items/people.ts:75` | `hasPeople` | exports |
| `src/items/places.ts:177` | `placeCandidates` | exports |
| `src/items/read-for.ts:27` | `mayHangFor` | exports |
| `src/items/reminders.ts:9` | `itemIsUrgent` | exports |
| `src/items/req-tests.ts:17` | `TEST_STATUS` | exports |
| `src/items/req-tests.ts:84` | `pruneTest` | exports |
| `src/items/requirements.ts:28` | `REQ_KINDS` | exports |
| `src/items/requirements.ts:53` | `ReqLink` | types |
| `src/items/requirements.ts:121` | `reqLinks` | exports |
| `src/items/requirements.ts:160` | `ReqFields` | types |
| `src/items/shared-lines.ts:57` | `copyIn` | exports |
| `src/items/shared-lines.ts:382` | `sharedLinesOf` | exports |
| `src/items/shared-lines.ts:397` | `sharedLinesReading` | exports |
| `src/items/store.ts:21` | `LinePhase` | types |
| `src/items/today-time.ts:17` | `nextTodayAt` | exports |
| `src/items/today.ts:76` | `cardLine` | exports |
| `src/items/tree.ts:16` | `parentOf` | exports |
| `src/items/tree.ts:32` | `childIds` | exports |
| `src/items/tree.ts:60` | `hasOpenChildren` | exports |
| `src/items/update-proposals.ts:25` | `settleItemUpdate` | exports |
| `src/items/work-http.ts:39` | `StageLite` | types |
| `src/items/work-http.ts:54` | `GateLite` | types |
| `src/items/work-http.ts:153` | `workActivities` | exports |
| `src/items/work-http.ts:194` | `chatActivity` | exports |
| `src/items/work-http.ts:267` | `addNext` | exports |
| `src/items/work.ts:19` | `WorkStage` | types |
| `src/memory/folders.ts:12` | `FOLDER_DEPTH` | exports |
| `src/memory/folders.ts:13` | `FOLDER_NAME_MAX` | exports |
| `src/memory/folders.ts:24` | `parentFolder` | exports |
| `src/memory/quality.ts:37` | `hedgeClauses` | exports |
| `src/memory/quality.ts:42` | `isHedging` | exports |
| `src/memory/quality.ts:94` | `memoryLimits` | exports |
| `src/memory/recall-stats.ts:46` | `ViaStats` | types |
| `src/memory/store.ts:218` | `cleanTags` | exports |
| `src/mentions/decide.ts:19` | `MENTION_DECIDE` | exports |
| `src/mentions/reply-learn.ts:23` | `DropReason` | types |
| `src/mentions/triage.ts:28` | `TriageAction` | types |
| `src/mentions/triage.ts:114` | `handlerOptions` | exports |
| `src/mocks/conversation.ts:10` | `MockConversationMessage` | types |
| `src/mocks/hosts.ts:5` | `hostName` | exports |
| `src/mocks/hosts.ts:6` | `hostPatternSchema` | exports |
| `src/plugins/blocks.ts:60` | `pluginChannel` | exports |
| `src/plugins/blocks.ts:63` | `sessionLink` | exports |
| `src/plugins/contributions.ts:48` | `seedFlows` | exports |
| `src/plugins/formats.ts:102` | `parseSource` | exports |
| `src/plugins/formats.ts:127` | `pageKind` | exports |
| `src/plugins/fresh-import.ts:21` | `withVersion` | exports |
| `src/plugins/hook-request.ts:8` | `HOOK_KEY_MAX` | exports |
| `src/plugins/hook-request.ts:9` | `HOOK_WINDOW_MAX_HOURS` | exports |
| `src/plugins/hook-request.ts:11` | `HOOK_RATE_MAX` | exports |
| `src/plugins/hooks.ts:21` | `validateHook` | exports |
| `src/plugins/hooks.ts:28` | `hookMetadata` | exports |
| `src/plugins/hooks.ts:45` | `pluginHooks` | exports |
| `src/plugins/install.ts:35` | `sourceText` | exports |
| `src/plugins/links.ts:37` | `localPluginDir` | exports |
| `src/plugins/objects.ts:7` | `validateObject` | exports |
| `src/plugins/objects.ts:42` | `objectActionOf` | exports |
| `src/plugins/objects.ts:84` | `auditArgs` | exports |
| `src/plugins/platforms.ts:40` | `platformOf` | exports |
| `src/plugins/platforms.ts:42` | `readerOf` | exports |
| `src/plugins/platforms.ts:50` | `platformName` | exports |
| `src/plugins/platforms.ts:51` | `sourceUri` | exports |
| `src/plugins/registry.ts:193` | `PLUGIN_TOOLS` | exports |
| `src/plugins/registry.ts:226` | `connectedTo` | exports |
| `src/plugins/registry.ts:273` | `serverFile` | exports |
| `src/plugins/registry.ts:275` | `hasCode` | exports |
| `src/plugins/registry.ts:808` | `pluginIcon` | exports |
| `src/plugins/registry.ts:931` | `hasOwnPage` | exports |
| `src/plugins/services.ts:43` | `StreamSpec` | types |
| `src/plugins/slots.ts:16` | `SLOT_PLACES` | exports |
| `src/plugins/telemetry-destinations.ts:9` | `UNSET_DESTINATION` | exports |
| `src/plugins/telemetry-schema.ts:3` | `telemetryLevel` | exports |
| `src/plugins/telemetry-schema.ts:4` | `telemetryContent` | exports |
| `src/plugins/telemetry.ts:32` | `durableTelemetry` | exports |
| `src/plugins/trust.ts:21` | `codeFiles` | exports |
| `src/plugins/types.ts:4` | `CloudIdentity` | types |
| `src/plugins/types.ts:163` | `PluginSharedConnection` | types |
| `src/plugins/types.ts:248` | `BlockGrade` | types |
| `src/plugins/types.ts:282` | `PluginSlotWhen` | types |
| `src/plugins/types.ts:286` | `PluginSlotView` | types |
| `src/quality/audit.ts:343` | `reportText` | exports |
| `src/quality/levels.ts:15` | `LevelCheck` | types |
| `src/remote-client.ts:14` | `RemoteEntry` | types |
| `src/remote-client.ts:17` | `clientPath` | exports |
| `src/remote-client.ts:105` | `runAuthCommand` | exports |
| `src/remote/aad.ts:11` | `aadCommand` | exports |
| `src/remote/browser-bridge.ts:22` | `TaskKind` | types |
| `src/remote/browser-bridge.ts:29` | `Cancel` | types |
| `src/remote/browser-bridge.ts:77` | `BrowserBridge` | exports |
| `src/remote/browser-files.ts:16` | `MAX_UPLOAD_TASK` | exports |
| `src/remote/browser-files.ts:29` | `uploadType` | exports |
| `src/remote/browser-files.ts:32` | `UploadFileTicket` | types |
| `src/remote/browser-replay.ts:32` | `replayStepResult` | exports |
| `src/remote/browser-steps.ts:9` | `MAX_BROWSER_STEPS_CHARS` | exports |
| `src/remote/browser-steps.ts:65` | `secretLabel` | exports |
| `src/remote/browser-steps.ts:112` | `recordedLocator` | exports |
| `src/remote/browser-tabs-contract.ts:12` | `tabGroupColors` | exports |
| `src/remote/browser-tabs-contract.ts:16` | `tabInfoSchema` | exports |
| `src/remote/browser-tools.ts:15` | `ActuatorStep` | types |
| `src/remote/browser-tools.ts:15` | `actuatorStep` | exports |
| `src/remote/browser-tools.ts:30` | `siteHint` | exports |
| `src/remote/browser-tools.ts:31` | `allowed` | exports |
| `src/remote/correlate.ts:4` | `RECORDING_LIMITS` | exports |
| `src/remote/correlate.ts:60` | `RequestCorrelation` | types |
| `src/remote/correlate.ts:66` | `PageCorrelation` | types |
| `src/remote/demos.ts:24` | `DEMO_CHANNEL` | exports |
| `src/remote/demos.ts:52` | `goalFile` | exports |
| `src/remote/demos.ts:276` | `organizeDemoText` | exports |
| `src/remote/http.ts:20` | `REMOTE_BASE` | exports |
| `src/remote/lending.ts:36` | `LendMode` | types |
| `src/remote/lending.ts:44` | `LENT_PREFIX` | exports |
| `src/remote/lending.ts:82` | `lenderProfile` | exports |
| `src/remote/lending.ts:322` | `endLend` | exports |
| `src/remote/lending.ts:352` | `lendById` | exports |
| `src/remote/lending.ts:412` | `watched` | exports |
| `src/remote/profiles.ts:21` | `PROFILE_NAME` | exports |
| `src/remote/profiles.ts:54` | `writeMeta` | exports |
| `src/remote/profiles.ts:57` | `expiryIn` | exports |
| `src/remote/profiles.ts:83` | `holders` | exports |
| `src/remote/recording-submissions.ts:17` | `recordingSubmissions` | exports |
| `src/remote/requests.ts:34` | `toReq` | exports |
| `src/remote/requests.ts:120` | `example` | exports |
| `src/remote/sessions.ts:26` | `RemoteKind` | types |
| `src/remote/sessions.ts:560` | `devtoolsNavigate` | exports |
| `src/remote/settings.ts:13` | `VIDEO_CODECS` | exports |
| `src/rules/actions.ts:34` | `ruleLane` | exports |
| `src/rules/first-look-material.ts:53` | `deepAnswerOf` | exports |
| `src/rules/first-look.ts:37` | `FIRST_LOOK_BUDGET_MS` | exports |
| `src/rules/first-look.ts:88` | `withholdFirst` | exports |
| `src/rules/first-look.ts:105` | `firstLookAI` | exports |
| `src/rules/first-look.ts:385` | `DIRECTION_FIELD` | exports |
| `src/rules/first-look.ts:724` | `ruleLooksToday` | exports |
| `src/rules/forward.ts:19` | `forwardText` | exports |
| `src/rules/own-writes.ts:16` | `OWN_WRITE_WINDOW_MS` | exports |
| `src/rules/permissions.ts:11` | `PermissionIssue` | types |
| `src/rules/permissions.ts:89` | `MEETING_ID_SCOPES` | exports |
| `src/rules/probes.ts:30` | `PROBE_TEXT_LIMIT` | exports |
| `src/rules/probes.ts:33` | `PROPOSAL_CODE_MAX` | exports |
| `src/rules/probes.ts:227` | `proposalSchema` | exports |
| `src/rules/probes.ts:241` | `proposalCard` | exports |
| `src/rules/quiet-stats.ts:7` | `QuietWindow` | types |
| `src/rules/quiet-stats.ts:10` | `emptyQuietStats` | exports |
| `src/rules/script.ts:126` | `scriptCard` | exports |
| `src/rules/store.ts:377` | `releaseEvent` | exports |
| `src/rules/types.ts:119` | `Op` | types |
| `src/rules/types.ts:147` | `agentReply` | exports |
| `src/search/ask-vectors.ts:21` | `scanAskVectors` | exports |
| `src/search/ask-vectors.ts:48` | `scanMemoryVectors` | exports |
| `src/search/browser-context-query.ts:7` | `BrowserWatchContext` | types |
| `src/search/browser-context-query.ts:8` | `BrowserSource` | types |
| `src/search/browser-context-query.ts:9` | `BrowserPage` | types |
| `src/search/browser-context-query.ts:13` | `BrowserContextGroup` | types |
| `src/search/browser-context-query.ts:23` | `browserMatch` | exports |
| `src/search/browser-context-worker.ts:8` | `queryBrowserContext` | exports |
| `src/search/browser-context.ts:20` | `BROWSER_SEARCH_TIMEOUT_MS` | exports |
| `src/search/browser-url.ts:4` | `BROWSER_TRACKING_PARAMS` | exports |
| `src/search/embeddings.ts:157` | `invalidateVectors` | nsExports |
| `src/search/embeddings.ts:343` | `embedLocally` | nsExports |
| `src/search/postgres-bm25-schema.ts:3` | `BM25_SHARDS` | exports |
| `src/search/postgres-text-state.ts:3` | `POSTGRES_TEXT_STATE_TABLE` | exports |
| `src/search/present.ts:14` | `HitDisplay` | types |
| `src/search/rerank.ts:80` | `apiScores` | nsExports |
| `src/search/rerank.ts:176` | `rerankLocally` | nsExports |
| `src/search/rerank.ts:222` | `rerankLoadError` | nsExports |
| `src/search/scan-lines.ts:9` | `ScanLinesRow` | types |
| `src/search/scan-lines.ts:11` | `scanLines` | exports |
| `src/search/search-log.ts:44` | `searchResultRef` | exports |
| `src/search/search.ts:103` | `overlaySpaces` | nsExports |
| `src/search/search.ts:122` | `snippet` | nsExports |
| `src/search/text-index.ts:12` | `TextVisibility` | types |
| `src/search/tokenize.ts:71` | `hasCjk` | exports |
| `src/search/vector-codec.ts:22` | `asFloats` | exports |
| `src/search/vector-codec.ts:28` | `quantize` | exports |
| `src/search/vector-graph-build.ts:14` | `buildThreads` | exports |
| `src/search/vector-graph.ts:27` | `GRAPH_CONNECTIVITY` | exports |
| `src/search/vector-graph.ts:28` | `GRAPH_EXPANSION_ADD` | exports |
| `src/search/vector-graph.ts:29` | `GRAPH_EXPANSION_SEARCH` | exports |
| `src/search/vector-graph.ts:33` | `GraphMatches` | types |
| `src/search/vector-graph.ts:67` | `rowsFileSize` | exports |
| `src/search/vector-graph.ts:75` | `buildingFile` | exports |
| `src/search/vector-graph.ts:77` | `readPointer` | exports |
| `src/server/ide-locale.ts:129` | `nlsPath` | exports |
| `src/server/ide-setup.ts:210` | `desktopUserDir` | exports |
| `src/server/ide-web.ts:251` | `ideDownloadState` | exports |
| `src/server/ide-web.ts:437` | `ideAllowed` | exports |
| `src/server/secure.ts:66` | `certificateNames` | exports |
| `src/server/secure.ts:103` | `fingerprint` | exports |
| `src/setup.ts:375` | `setupAgentsSection` | exports |
| `src/situations/awareness.ts:17` | `ACTIVE_FOLLOWS` | exports |
| `src/situations/awareness.ts:26` | `situationOwnerMoves` | exports |
| `src/situations/awareness.ts:58` | `deliverFeedback` | exports |
| `src/situations/awareness.ts:70` | `relayOwnerMoves` | exports |
| `src/situations/escalation-schema.ts:4` | `escalationSchema` | exports |
| `src/situations/instances.ts:21` | `WINDOW_MS` | exports |
| `src/situations/instances.ts:25` | `CLOSE_GRACE_MS` | exports |
| `src/situations/instances.ts:136` | `eventRefs` | exports |
| `src/situations/settings.ts:15` | `FOLLOW_WHAT` | exports |
| `src/situations/teaching.ts:15` | `MIN_STEPS` | exports |
| `src/situations/teaching.ts:16` | `TEACH_CHOICES` | exports |
| `src/situations/watch.ts:18` | `THROTTLE_MS` | exports |
| `src/situations/watch.ts:55` | `watchedRounds` | exports |
| `src/sources/archive.ts:78` | `archiveChannel` | exports |
| `src/sources/archive.ts:108` | `routedSource` | exports |
| `src/sources/archive.ts:122` | `PRIVATE_CHAT_REASON` | exports |
| `src/sources/archive.ts:197` | `ingestReads` | exports |
| `src/sources/archive.ts:225` | `PENDING_GRACE_MS` | exports |
| `src/sources/archive.ts:271` | `ARCHIVE_WAIT_MS` | exports |
| `src/sources/attention.ts:33` | `NOTE_WEIGHT` | exports |
| `src/sources/attention.ts:250` | `LEVELS_LATER_MS` | exports |
| `src/sources/attention.ts:368` | `matchAttention` | exports |
| `src/sources/attention.ts:571` | `levelAuditReviews` | exports |
| `src/sources/catalog.ts:28` | `NodeKind` | types |
| `src/sources/catalog.ts:29` | `CatalogNode` | types |
| `src/sources/catalog.ts:78` | `ROOT` | exports |
| `src/sources/catalog.ts:254` | `catalogRenamed` | exports |
| `src/sources/catalog.ts:1087` | `LOOSE` | exports |
| `src/sources/chat-brief.ts:23` | `KNOWLEDGE_KINDS` | exports |
| `src/sources/chat-brief.ts:28` | `chatIdOf` | exports |
| `src/sources/chat-brief.ts:118` | `CHAT_HEADING` | exports |
| `src/sources/chat-brief.ts:159` | `ingestLevelOf` | exports |
| `src/sources/chat-copies.ts:30` | `chatOfSource` | exports |
| `src/sources/chat-copies.ts:77` | `sharedCopies` | exports |
| `src/sources/chunk.ts:66` | `chunkPlain` | exports |
| `src/sources/chunk.ts:73` | `chunkChat` | exports |
| `src/sources/chunk.ts:96` | `chunkCode` | exports |
| `src/sources/cite-anchors.ts:50` | `SNAPSHOT_BYTES` | exports |
| `src/sources/cite-anchors.ts:58` | `HOLDERS` | exports |
| `src/sources/cite-anchors.ts:202` | `CodeAt` | types |
| `src/sources/cite-anchors.ts:255` | `Added` | types |
| `src/sources/cite-anchors.ts:256` | `Skipped` | types |
| `src/sources/cite-anchors.ts:635` | `RECHECK_KINDS` | exports |
| `src/sources/cite-backfill.ts:507` | `stopCiteBackfill` | exports |
| `src/sources/cites.ts:16` | `CITE_CAP` | exports |
| `src/sources/code-baseline.ts:66` | `indexable` | exports |
| `src/sources/code-baseline.ts:106` | `commitInfo` | exports |
| `src/sources/code-baseline.ts:287` | `workKey` | exports |
| `src/sources/code-index.ts:330` | `spacesForNotice` | exports |
| `src/sources/doc-copies.ts:76` | `docPeople` | exports |
| `src/sources/duplicates.ts:182` | `listAliases` | exports |
| `src/sources/findings.ts:27` | `PersonRole` | types |
| `src/sources/findings.ts:121` | `larkNames` | exports |
| `src/sources/homing.ts:115` | `docToken` | exports |
| `src/sources/homing.ts:193` | `evidenceFingerprint` | exports |
| `src/sources/homing.ts:213` | `isEligible` | exports |
| `src/sources/homing.ts:377` | `SWEEP_MAX_MS` | exports |
| `src/sources/homing.ts:413` | `sweepProgress` | exports |
| `src/sources/homing.ts:541` | `MovedEntry` | types |
| `src/sources/import-process.ts:11` | `ImportMessage` | types |
| `src/sources/import.ts:279` | `importDirectoryLocally` | exports |
| `src/sources/import.ts:357` | `recordImport` | exports |
| `src/sources/ingest-homing.ts:39` | `deferToArchive` | exports |
| `src/sources/ingest-homing.ts:64` | `judgeSection` | exports |
| `src/sources/judge.ts:41` | `judgeStatus` | exports |
| `src/sources/kb-home.ts:25` | `IMPORTED` | exports |
| `src/sources/kb-home.ts:189` | `allKbStrays` | exports |
| `src/sources/people-work.ts:20` | `WorkItemRef` | types |
| `src/sources/people-work.ts:48` | `ownerSubject` | exports |
| `src/sources/people-work.ts:52` | `OWNER_ID_KEY` | exports |
| `src/sources/profiles.ts:25` | `ProfileAspect` | types |
| `src/sources/profiles.ts:27` | `TOPIC_ASPECTS` | exports |
| `src/sources/profiles.ts:31` | `STALE_DAYS` | exports |
| `src/sources/profiles.ts:119` | `subjectsOf` | exports |
| `src/sources/profiles.ts:477` | `speakersOf` | exports |
| `src/sources/reach.ts:18` | `ReachEntry` | types |
| `src/sources/reach.ts:33` | `spaceReaders` | exports |
| `src/sources/run-context.ts:48` | `CONTEXT_HEADING` | exports |
| `src/sources/work.ts:38` | `PROCESS_DAYS` | exports |
| `src/sources/work.ts:39` | `PROCESS_REASON` | exports |
| `src/sources/work.ts:49` | `workFileHeld` | exports |
| `src/studies/envs.ts:8` | `studyEnvs` | exports |
| `src/studies/fixes.ts:32` | `unverifiedFixes` | exports |
| `src/studies/remote-host.ts:35` | `peerTrialRequestSchema` | exports |
| `src/studies/remote-host.ts:57` | `MAX_EVIDENCE_TOTAL` | exports |
| `src/studies/remote-host.ts:103` | `peerTrialResult` | exports |
| `src/studies/remote-host.ts:131` | `cancelPeerTrialRun` | exports |
| `src/studies/remote.ts:35` | `PEER_DEFAULT_MINUTES` | exports |
| `src/studies/remote.ts:48` | `remotesOf` | exports |
| `src/studies/schema.ts:9` | `findingSchema` | exports |
| `src/studies/store.ts:93` | `similarTitle` | exports |
| `src/studies/trials.ts:24` | `trialMinutes` | exports |
| `src/uidesign/briefs.ts:25` | `BriefCovered` | types |
| `src/uidesign/briefs.ts:32` | `BriefOption` | types |
| `src/uidesign/canvas-layers.ts:15` | `CanvasLayout` | types |
| `src/uidesign/canvas-layers.ts:26` | `CanvasSizing` | types |
| `src/uidesign/canvas-layers.ts:27` | `CanvasFont` | types |
| `src/uidesign/canvas-layers.ts:28` | `CanvasShadow` | types |
| `src/uidesign/canvas-layers.ts:96` | `paintSchema` | exports |
| `src/uidesign/canvas-layers.ts:97` | `numberSchema` | exports |
| `src/uidesign/check/scan.ts:113` | `scanSheet` | exports |
| `src/uidesign/check/values.ts:95` | `isNamedColor` | exports |
| `src/uidesign/checks-http.ts:71` | `FixTarget` | types |
| `src/uidesign/checks-http.ts:116` | `BaselineView` | types |
| `src/uidesign/checks-http.ts:124` | `PairSide` | types |
| `src/uidesign/checks-http.ts:125` | `UsedPair` | types |
| `src/uidesign/checks-http.ts:142` | `readBaseline` | exports |
| `src/uidesign/checks.ts:96` | `lastCheckOf` | exports |
| `src/uidesign/checks.ts:127` | `summarize` | exports |
| `src/uidesign/comment-overlay.ts:42` | `cssQuote` | exports |
| `src/uidesign/comment-overlay.ts:158` | `overlayMain` | exports |
| `src/uidesign/comments-preview.ts:25` | `OVERLAY_PREFIX` | exports |
| `src/uidesign/compare-migrated.ts:21` | `ProductionPages` | types |
| `src/uidesign/compare-migrated.ts:30` | `setMigratedWaitForTests` | exports |
| `src/uidesign/figma-plugin/channel.ts:26` | `PluginHello` | types |
| `src/uidesign/figma-plugin/channel.ts:35` | `CanvasTaskKind` | types |
| `src/uidesign/figma-plugin/channel.ts:56` | `FigmaPluginChannel` | exports |
| `src/uidesign/figma-plugin/http.ts:24` | `FIGMA_PLUGIN_CHANNEL` | exports |
| `src/uidesign/figma-plugin/http.ts:27` | `CORS_HEADERS` | exports |
| `src/uidesign/figma-plugin/pairing.ts:13` | `CODE_MINUTES` | exports |
| `src/uidesign/figma-plugin/pairing.ts:16` | `TOKEN_PREFIX` | exports |
| `src/uidesign/figma-plugin/pairing.ts:41` | `normalizeCode` | exports |
| `src/uidesign/fix-runs.ts:19` | `fixRepoOfRun` | exports |
| `src/uidesign/lint.ts:185` | `SpecGroup` | types |
| `src/uidesign/lint.ts:208` | `lintGrouped` | exports |
| `src/uidesign/patches.ts:20` | `PATCH_PROPS` | exports |
| `src/uidesign/patches.ts:31` | `patchChangeSchema` | exports |
| `src/uidesign/patches.ts:40` | `PatchChange` | types |
| `src/uidesign/patches.ts:42` | `stylePatchSchema` | exports |
| `src/uidesign/patches.ts:77` | `elementLabel` | exports |
| `src/uidesign/patches.ts:87` | `changeText` | exports |
| `src/uidesign/probe-browser.ts:13` | `PROBE_CAPABILITY` | exports |
| `src/uidesign/probe-to-layers.ts:16` | `ProbeLayersStats` | types |
| `src/uidesign/probe-to-layers.ts:22` | `rgbaHex` | exports |
| `src/uidesign/probe/collect.ts:43` | `DEFAULT_SRC_ATTRS` | exports |
| `src/uidesign/probe/collect.ts:44` | `DEFAULT_MAX_NODES` | exports |
| `src/uidesign/probe/collect.ts:45` | `DEFAULT_MAX_DEPTH` | exports |
| `src/uidesign/probe/collect.ts:172` | `PROBE_PARTS` | exports |
| `src/uidesign/promote.ts:30` | `STAGES` | exports |
| `src/uidesign/promote.ts:31` | `STAGE_LABEL` | exports |
| `src/uidesign/promote.ts:32` | `PROMOTE_SKILL` | exports |
| `src/uidesign/promote.ts:113` | `recordText` | exports |
| `src/uidesign/promote.ts:279` | `promoteTask` | exports |
| `src/uidesign/repo-proto.ts:15` | `repoProtoSchema` | exports |
| `src/uidesign/repo-proto.ts:91` | `fixPathsSchema` | exports |
| `src/uidesign/spec-proposals.ts:26` | `specChangeSchema` | exports |
| `src/uidesign/spec-proposals.ts:77` | `nextFile` | exports |
| `src/uidesign/spec-proposals.ts:165` | `proposalSpec` | exports |
| `src/uidesign/spec-scope.ts:23` | `specScopeSchema` | exports |
| `src/uidesign/spec-scope.ts:31` | `specScopesSchema` | exports |
| `src/uidesign/spec-scope.ts:61` | `pathHit` | exports |
| `src/uidesign/spec-scope.ts:88` | `pageHit` | exports |
| `src/uidesign/spec-text.ts:5` | `SPEC_TEXT_MAX` | exports |
| `src/uidesign/spec.ts:31` | `SPEC_DIR` | exports |
| `src/uidesign/spec.ts:32` | `SPEC_NAME` | exports |
| `src/uidesign/spec.ts:32` | `checkSpecScopes` | exports |
| `src/uidesign/spec.ts:32` | `scopeTakes` | exports |
| `src/uidesign/spec.ts:32` | `spaceScopesSetting` | exports |
| `src/uidesign/spec.ts:123` | `RulesFile` | types |
| `src/uidesign/spec.ts:126` | `patternMetaSchema` | exports |
| `src/uidesign/spec.ts:139` | `specsDir` | exports |
| `src/uidesign/spec.ts:333` | `mergeSpec` | exports |
| `src/uidesign/spec.ts:370` | `forgetSpecCache` | exports |
| `src/uidesign/spec.ts:451` | `spaceSpecSetting` | exports |
| `src/uidesign/stats.ts:19` | `STATS_CAP` | exports |
| `src/uidesign/types.ts:26` | `ComponentOverride` | types |
| `src/uidesign/types.ts:49` | `RuleLevel` | types |
| `src/uidesign/types.ts:121` | `ProbeSource` | types |
| `src/uidesign/types.ts:128` | `FindingLayer` | types |
| `src/uidesign/walk.ts:44` | `WalkSpace` | types |
| `src/uidesign/walk.ts:46` | `WalkProto` | types |
| `src/uidesign/walk.ts:52` | `WalkFinding` | types |
| `src/uidesign/walk.ts:64` | `WalkCheck` | types |
| `src/uidesign/walk.ts:66` | `WalkSpec` | types |
| `src/web/service.ts:12` | `READ_LIMIT` | exports |
| `src/web/types.ts:1` | `Purpose` | types |
| `src/web/types.ts:4` | `SearchResult` | types |
| `src/web/types.ts:6` | `ResearchDepth` | types |
| `src/wiki/checks.ts:64` | `restoreEntries` | exports |
| `src/wiki/distill.ts:45` | `NOMINATION_KINDS` | exports |
| `src/wiki/distill.ts:364` | `distillSince` | exports |
| `src/wiki/distill.ts:371` | `backlogParts` | exports |
| `src/wiki/distill.ts:413` | `SCOUT_BATCH` | exports |
| `src/wiki/distill.ts:608` | `writerBlocked` | exports |
| `src/wiki/distill.ts:673` | `nominationText` | exports |
| `src/wiki/distill.ts:851` | `settleWrites` | exports |
| `src/wiki/distill.ts:968` | `backfillPending` | exports |
| `src/wiki/migrate.ts:23` | `MIGRATE_BATCH` | exports |
| `src/wiki/miss-leads.ts:9` | `MissQuery` | types |
| `src/wiki/miss-scout.ts:10` | `missScoutConfig` | exports |
| `src/wiki/questions.ts:44` | `UNSETTLED` | exports |
| `src/wiki/questions.ts:48` | `RETRY_DAYS` | exports |
| `src/wiki/store.ts:385` | `FOLDER_NAMES` | exports |
| `src/wiki/store.ts:451` | `LOOSE_PAGES` | exports |
| `src/wiki/store.ts:452` | `CROWDED_PAGES` | exports |
| `src/wiki/store.ts:516` | `expandMoves` | exports |
| `src/wiki/upkeep.ts:31` | `ORGANIZE_GAP_MS` | exports |
| `src/wiki/upkeep.ts:32` | `ORGANIZE_IDLE_GAP_MS` | exports |
| `src/wiki/upkeep.ts:33` | `APPEND_ONLY` | exports |
| `src/wiki/verify.ts:36` | `CHECK_ROUNDS` | exports |
| `src/wiki/verify.ts:38` | `WRITE_ATTEMPTS` | exports |
| `src/wiki/verify.ts:40` | `CHECK_ATTEMPTS` | exports |
| `src/wiki/verify.ts:145` | `citedExcerpts` | exports |
| `src/wiki/verify.ts:495` | `generationReport` | exports |
| `src/wiki/verify.ts:531` | `standoffs` | exports |
| `src/wiki/verify.ts:538` | `questionsLink` | exports |
| `src/wiki/verify.ts:589` | `generationOf` | exports |
| `src/wiki/verify.ts:698` | `RECHECK_BATCH` | exports |
| `src/wiki/verify.ts:699` | `RECHECK_MAX` | exports |
| `test/browser-tabs-plan.test.ts:16` | `snapshot` | exports |
| `test/doubao-cloud-p2.test.ts:34` | `cloudP2App` | exports |
| `test/doubao-cloud-p2.test.ts:48` | `receiveP2` | exports |
| `test/postgres-test-db.ts:44` | `adminDriver` | exports |
| `test/postgres-test-db.ts:58` | `claimTestDatabase` | exports |
| `test/sql-driver-postgres.test.ts:208` | `parityQueries` | exports |
| `test/text-index-fixture.ts:7` | `words` | exports |
| `vscode/src/api.ts:61` | `Review` | types |
| `vscode/src/connection.ts:23` | `MODE_LABEL` | exports |
| `vscode/src/design.ts:187` | `sectionOf` | exports |
| `vscode/src/extension.ts:20` | `activate` | exports |
| `vscode/src/extension.ts:229` | `deactivate` | exports |
| `vscode/src/review.ts:333` | `FindingItem` | exports |
| `vscode/src/review.ts:345` | `FixPointItem` | exports |
| `vscode/src/tasks.ts:14` | `TaskState` | types |
| `vscode/src/tasks.ts:17` | `Work` | types |
| `vscode/src/tasks.ts:22` | `WORKTREE` | exports |
| `vscode/src/tasks.ts:24` | `TASK_STATE` | exports |
| `vscode/src/tasks.ts:42` | `patchFiles` | exports |
| `vscode/test/suite.cjs:15` | `run` | exports |
| `web/src/api.ts:18` | `InsightRecord` | types |
| `web/src/api.ts:19` | `UiField` | types |
| `web/src/api.ts:19` | `ViewComponent` | types |
| `web/src/api.ts:53` | `toLogin` | exports |
| `web/src/api.ts:233` | `HitDisplay` | types |
| `web/src/api.ts:267` | `ModelQuality` | types |
| `web/src/api.ts:297` | `RunAccount` | types |
| `web/src/components/AgentAiScope.vue:20` | `SpecAi` | types |
| `web/src/components/AiKeyLimits.vue:11` | `MinuteLimits` | types |
| `web/src/components/AskAboutRun.vue:19` | `AskContext` | types |
| `web/src/components/BehaviorChange.vue:3` | `ChangeBlock` | types |
| `web/src/components/CodeTabs.vue:13` | `CodeTab` | types |
| `web/src/components/DiffTree.vue:11` | `TreeFile` | types |
| `web/src/components/LarkCapturedChats.vue:12` | `Policy` | types |
| `web/src/components/ProfileLearning.vue:19` | `Proposal` | types |
| `web/src/components/ProviderApps.vue:18` | `AppField` | types |
| `web/src/components/SourceTree.vue:23` | `TreeEntry` | types |
| `web/src/components/WikiChecks.vue:6` | `Finding` | types |
| `web/src/lib/ai-policy.ts:18` | `RunClassInfo` | types |
| `web/src/lib/ai-policy.ts:28` | `PolicyUsage` | types |
| `web/src/lib/ai-policy.ts:115` | `backendName` | exports |
| `web/src/lib/ai-policy.ts:119` | `modelLabel` | exports |
| `web/src/lib/ai-policy.ts:132` | `splitSelector` | exports |
| `web/src/lib/ai-policy.ts:194` | `selectorMatches` | exports |
| `web/src/lib/ai-policy.ts:212` | `useMembers` | exports |
| `web/src/lib/artifacts.ts:8` | `CLASS_LABEL` | exports |
| `web/src/lib/artifacts.ts:31` | `worthSeeing` | exports |
| `web/src/lib/capability-areas.ts:5` | `CAPABILITY_AREAS` | exports |
| `web/src/lib/chain.ts:5` | `ChainKind` | types |
| `web/src/lib/cite-state.ts:5` | `CiteState` | types |
| `web/src/lib/cloud-tools.ts:10` | `CloudIdentity` | types |
| `web/src/lib/credentials.ts:48` | `CredentialInput` | types |
| `web/src/lib/credentials.ts:53` | `STATE_LABEL` | exports |
| `web/src/lib/credentials.ts:63` | `span` | exports |
| `web/src/lib/designs.ts:7` | `Field` | types |
| `web/src/lib/designs.ts:61` | `DECISION_KINDS` | exports |
| `web/src/lib/designs.ts:62` | `CONCERN_LEVELS` | exports |
| `web/src/lib/designs.ts:70` | `STATUS_LABELS` | exports |
| `web/src/lib/designs.ts:141` | `looksLikeId` | exports |
| `web/src/lib/designs.ts:180` | `isCodeFile` | exports |
| `web/src/lib/egress.ts:5` | `EgressMode` | types |
| `web/src/lib/evals.ts:4` | `RubricPoint` | types |
| `web/src/lib/evals.ts:29` | `Health` | types |
| `web/src/lib/evals.ts:31` | `EvalTurn` | types |
| `web/src/lib/evals.ts:44` | `Resolution` | types |
| `web/src/lib/evals.ts:45` | `ConfigSummary` | types |
| `web/src/lib/evals.ts:46` | `EvalSummary` | types |
| `web/src/lib/evals.ts:48` | `PointVerdict` | types |
| `web/src/lib/evals.ts:59` | `SIGNAL` | exports |
| `web/src/lib/evals.ts:79` | `resolutionText` | exports |
| `web/src/lib/findings.ts:32` | `PERSON_ROLE_LABEL` | exports |
| `web/src/lib/flow-hooks.ts:93` | `setStageKeys` | exports |
| `web/src/lib/flow-hooks.ts:147` | `fieldValue` | exports |
| `web/src/lib/flow.ts:55` | `StageReview` | types |
| `web/src/lib/flow.ts:112` | `FollowPlace` | types |
| `web/src/lib/item-sync.ts:13` | `ExternalWrite` | types |
| `web/src/lib/listen.ts:29` | `ListenBrief` | types |
| `web/src/lib/live.ts:17` | `HIDDEN_CLOSE_MS` | exports |
| `web/src/lib/member-assist.ts:11` | `SelfSwitch` | types |
| `web/src/lib/member-assist.ts:34` | `SWITCHES` | exports |
| `web/src/lib/metrics.ts:10` | `MetricChange` | types |
| `web/src/lib/metrics.ts:11` | `MetricStatus` | types |
| `web/src/lib/metrics.ts:22` | `MetricTable` | types |
| `web/src/lib/operation-rules.ts:20` | `Approval` | types |
| `web/src/lib/pairing.ts:14` | `PairMerge` | types |
| `web/src/lib/pairing.ts:29` | `PairMeta` | types |
| `web/src/lib/pairing.ts:34` | `PAIR_LABEL_DEFAULTS` | exports |
| `web/src/lib/pairing.ts:87` | `composePairLine` | exports |
| `web/src/lib/probes.ts:23` | `INPUT_LABEL` | exports |
| `web/src/lib/progress.ts:15` | `ProgressAttempt` | types |
| `web/src/lib/progress.ts:17` | `EvidenceTarget` | types |
| `web/src/lib/progress.ts:20` | `ProgressDecision` | types |
| `web/src/lib/progress.ts:176` | `EVIDENCE_KIND` | exports |
| `web/src/lib/quota-load.ts:11` | `QuotaWindowView` | types |
| `web/src/lib/reviews.ts:22` | `EXTERNAL_STATE` | exports |
| `web/src/lib/reviews.ts:41` | `Lead` | types |
| `web/src/lib/reviews.ts:42` | `AskInfo` | types |
| `web/src/lib/reviews.ts:137` | `NewerWork` | types |
| `web/src/lib/reviews.ts:142` | `CheckState` | types |
| `web/src/lib/round-phases.ts:33` | `eventKind` | exports |
| `web/src/lib/routine.ts:6` | `RoutineSource` | types |
| `web/src/lib/search-settings.ts:7` | `LOCAL_EMBEDDING_MODEL` | exports |
| `web/src/lib/search-settings.ts:8` | `DEFAULT_KEY_ENV` | exports |
| `web/src/lib/search-settings.ts:26` | `sourceOf` | exports |
| `web/src/lib/search-settings.ts:125` | `RerankApi` | types |
| `web/src/lib/settings-access.ts:9` | `SectionGrant` | types |
| `web/src/lib/settings-access.ts:12` | `SECTION_NAMES` | exports |
| `web/src/lib/settings-access.ts:27` | `isOwnerOnly` | exports |
| `web/src/lib/skill-mark.ts:11` | `markUndo` | exports |
| `web/src/lib/source-display.ts:26` | `linesOf` | exports |
| `web/src/lib/study.ts:29` | `StudyPush` | types |
| `web/src/lib/study.ts:62` | `findingWords` | exports |
| `web/src/lib/study.ts:63` | `resultWords` | exports |
| `web/src/lib/telemetry.ts:27` | `DOMAIN_NAME` | exports |
| `web/src/lib/time.ts:10` | `validZone` | exports |
| `web/src/lib/uidesign.ts:10` | `RuleSetting` | types |
| `web/src/lib/uidesign.ts:10` | `Tokens` | types |
| `web/src/lib/uidesign.ts:50` | `SPEC_FILE_ORDER` | exports |
| `web/src/lib/uidesign.ts:140` | `RULE_LABEL` | exports |
| `web/src/lib/uidesign.ts:219` | `lineBlocks` | exports |
| `web/src/lib/uidesign.ts:302` | `ProtoChecks` | types |
| `web/src/lib/uidesign.ts:312` | `StageRecord` | types |
| `web/src/lib/uidesign.ts:313` | `ProtoCan` | types |
| `web/src/lib/uidesign.ts:381` | `PatchChange` | types |
| `web/src/lib/uidesign.ts:394` | `PATCH_PROPS` | exports |
| `web/src/lib/uidesign.ts:436` | `FixTarget` | types |
| `web/src/lib/uidesign.ts:444` | `PairSide` | types |
| `web/src/lib/uidesign.ts:509` | `COMPARE_PARTS` | exports |
| `web/src/lib/uidesign.ts:517` | `ComparePart` | types |
| `web/src/lib/uidesign.ts:519` | `comparePart` | exports |
| `web/src/lib/uidesign.ts:527` | `COMPARE_PROP` | exports |
| `web/src/lib/uidesign.ts:534` | `compareRuleText` | exports |
| `web/src/lib/uidesign.ts:601` | `fixable` | exports |
| `web/src/lib/uidesign.ts:693` | `udRoute` | exports |
| `web/src/lib/uidesign.ts:748` | `durationFigure` | exports |
| `web/src/lib/work.ts:52` | `LineYou` | types |
| `web/src/lib/work.ts:85` | `originLabel` | exports |
| `web/src/lib/work.ts:204` | `weeksAgo` | exports |
| `web/src/lib/works.ts:7` | `WorkPhase` | types |
| `web/src/lib/works.ts:9` | `WorkRepo` | types |
| `web/src/lib/works.ts:37` | `WorkRound` | types |
| `web/src/lib/works.ts:49` | `WorkDesign` | types |
| `web/src/preload.ts:15` | `registerPreload` | exports |
| `web/src/views/settings/ctx.ts:19` | `UnavailableBackend` | types |
| `web/src/views/settings/ctx.ts:25` | `SaveResult` | types |

### C.2 新合入脚本的 4 条

| 位置 | 导出名 | 类别 |
| --- | --- | --- |
| `scripts/owner-inventory.ts:6` | `CATEGORIES` | exports |
| `scripts/owner-inventory.ts:7` | `Category` | types |
| `scripts/owner-inventory.ts:8` | `GateKind` | types |
| `scripts/owner-inventory.ts:305` | `OVERRIDES` | exports |

## 附录 D. 动态入口校准后的导出变化

首次完整清单减去下列 22 条，再加入后表的 1 条，即为新 JSON 的 **1,425 条**校准完整清单。对照范围按同样的进出项得到 **1,421 条**；C.2 的 4 条首次与校准扫描均存在。

| 位置 | 导出名 | 类别 |
| --- | --- | --- |
| `src/core/message-origins.ts:88` | `watchRunSourceSpaces` | exports |
| `src/core/sql-driver/open.ts:48` | `openPostgres` | exports |
| `src/core/sql-driver/open.ts:36` | `readWrite` | exports |
| `src/plugins/hooks.ts:28` | `hookMetadata` | exports |
| `src/plugins/hooks.ts:21` | `validateHook` | exports |
| `src/plugins/objects.ts:7` | `validateObject` | exports |
| `src/remote/browser-steps.ts:112` | `recordedLocator` | exports |
| `src/remote/correlate.ts:4` | `RECORDING_LIMITS` | exports |
| `src/remote/recording-submissions.ts:17` | `recordingSubmissions` | exports |
| `src/remote/requests.ts:120` | `example` | exports |
| `src/search/ask-vectors.ts:21` | `scanAskVectors` | exports |
| `src/search/ask-vectors.ts:48` | `scanMemoryVectors` | exports |
| `src/search/browser-context-worker.ts:8` | `queryBrowserContext` | exports |
| `src/search/embeddings.ts:343` | `embedLocally` | nsExports |
| `src/search/rerank.ts:222` | `rerankLoadError` | nsExports |
| `src/search/rerank.ts:176` | `rerankLocally` | nsExports |
| `src/search/scan-lines.ts:11` | `scanLines` | exports |
| `src/search/scan-lines.ts:9` | `ScanLinesRow` | types |
| `src/search/vector-graph-build.ts:14` | `buildThreads` | exports |
| `src/search/vector-graph.ts:75` | `buildingFile` | exports |
| `src/sources/import-process.ts:11` | `ImportMessage` | types |
| `src/sources/import.ts:279` | `importDirectoryLocally` | exports |

新增 1 条来自补成入口后开启的入口导出检查。

| 位置 | 导出名 | 类别 |
| --- | --- | --- |
| `src/mcp-bridge.ts:11` | `runBridge` | exports |

## 附录 E. 汇总与抽样的重跑方法

检测结果来自工具 JSON，原文件行数来自源码。下面复算原文件覆盖率、目录分布、文件对排名、最长片段和 Knip 固定样本。三个范围之间不做交叉匹配；100 token 只作单独对照。Python 脚本通过源码文件和原始行号求并集，不使用额外依赖。

```bash
python3 - "$MEASURE_DIR" <<'PY'
import collections, json, random, sys
from pathlib import Path
r = Path(sys.argv[1])
pairs, clones = collections.defaultdict(lambda: [0, 0]), []
for label, scope in [("src-50", "src"), ("web-src-50", "web/src"),
                     ("test-50", "test"), ("src-100", "src")]:
    data = json.loads((r / label / "jscpd-report.json").read_text())
    spans = collections.defaultdict(set)
    for clone in data["duplicates"]:
        for side in ["firstFile", "secondFile"]:
            file = clone[side]
            spans[file["name"]].update(range(file["start"], file["end"] + 1))
        if label != "src-100":
            a, b = sorted(scope + "/" + clone[side]["name"]
                          for side in ["firstFile", "secondFile"])
            pairs[a, b][0] += 1
            pairs[a, b][1] += clone["lines"]
            clones.append((label, clone))
    files = {str(p.relative_to(scope)): len(p.read_text().splitlines())
             for p in Path(scope).rglob("*")
             if p.suffix in [".ts", ".vue"] and not p.name.endswith(".d.ts")
             and "fixtures" not in p.parts}
    print(label, data["statistics"]["total"])
    print("physical", len(files), sum(files.values()),
          sum(len(lines) for lines in spans.values()))
    if label == "src-50":
        dirs = collections.defaultdict(lambda: [0, 0, 0, 0])
        key = lambda f: f.split("/")[0] if "/" in f else "（根目录）"
        for file, lines in files.items():
            dirs[key(file)][0] += 1
            dirs[key(file)][1] += lines
            dirs[key(file)][2] += len(spans.get(file, []))
        for clone in data["duplicates"]:
            for directory in {key(clone[side]["name"])
                              for side in ["firstFile", "secondFile"]}:
                dirs[directory][3] += 1
        print("directories", dict(dirs))
print("top pairs", sorted(pairs.items(),
      key=lambda x: (-x[1][0], -x[1][1], x[0]))[:30])
print("longest", sorted(clones, key=lambda x: (-x[1]["lines"],
      -x[1]["tokens"], x[0], x[1]["firstFile"]["name"],
      x[1]["firstFile"]["start"]))[:20])
issues = json.loads((r / "knip-result.json").read_text())["issues"]
files = sorted(i["file"] for i in issues if i["files"])
exports = [dict(file=i["file"], category=kind, **value)
           for i in issues for kind in ["exports", "types", "nsExports", "nsTypes"]
           for value in i[kind]]
exports.sort(key=lambda e: (e["file"], e["category"], e["name"]))
print("file sample", random.Random(20261212).sample(files, 20))
print("export sample", random.Random(20261212).sample(exports, 30))
PY
```

仅复跑 Knip 时，用下面的脚本核对目录汇总、完整清单、校准进出项和新样本。它读取附录 A 配置产生的两份 JSON，与正文逐项核对。

```bash
python3 - "$MEASURE_DIR" <<'PY'
import collections, json, random, re, sys
from pathlib import Path
r = Path(sys.argv[1])
s = Path('docs/v2/restructure-measure.md').read_text()
kinds = ['exports', 'nsExports', 'types', 'nsTypes']
def read(name):
    issues = json.loads((r / name).read_text())['issues']
    files = sorted(i['file'] for i in issues if i['files'])
    exports = [dict(file=i['file'], category=k, **e)
               for i in issues for k in kinds for e in i[k]]
    return files, exports
files, exports = read('knip-result.json')
calfiles, calexports = read('knip-calibrated-result.json')
key = lambda e: (e['file'], e['category'], e['name'], e['line'])
pattern = r'^\| `([^:`]+):(\d+)` \| `([^`]+)` \| (exports|types|nsExports|nsTypes) \|$'
def rows(part):
    return {(f, k, n, int(line)) for f, line, n, k in re.findall(pattern, part, re.M)}
c = s.split('## 附录 C.', 1)[1].split('## 附录 D.', 1)[0]
d = s.split('## 附录 D.', 1)[1].split('## 附录 E.', 1)[0]
a, b = set(map(key, exports)), set(map(key, calexports))
assert len(exports) == len(a) == 1446 and rows(c) == a
removed, added = d.split('新增 1 条', 1)
assert rows(removed) == a - b and rows(added) == b - a
assert len(a - b) == 22 and len(b - a) == 1
assert len(calexports) == len(b) == 1425 and not calfiles
assert (rows(c) - rows(removed)) | rows(added) == b
base = [e for e in exports if e['file'] != 'scripts/owner-inventory.ts']
calbase = [e for e in calexports if e['file'] != 'scripts/owner-inventory.ts']
assert len(base) == 1442 and len(calbase) == 1421
assert rows(c.split('### C.1', 1)[1].split('### C.2', 1)[0]) == set(map(key, base))
assert rows(c.split('### C.2', 1)[1]) == a - set(map(key, base))
assert a - set(map(key, base)) == b - set(map(key, calbase))
assert files == sorted(re.findall(r'^\| `([^`]+)` \|$', s.split('## 附录 B.', 1)[1].split('## 附录 C.', 1)[0], re.M))
filepart = s.split('### 2.3', 1)[1].split('### 2.4', 1)[0]
file_rows = re.findall(r'^\| (\d+) \| `([^`]+)` \| (.+) \| (.+) \|$', filepart, re.M)
assert [row[1] for row in file_rows] == random.Random(20261212).sample(files, 20)
assert all('误报；' in row[3] for row in file_rows)
def check_sample(candidates, part, false_count, local_count, transfer_count, exited):
    candidates = sorted(candidates, key=lambda e: (e['file'], e['category'], e['name']))
    sample = random.Random(20261212).sample(candidates, 30)
    pattern = r'^\| (\d+) \| `([^:`]+):(\d+)` \| `([^`]+)`（([^）]+)） \| (.+) \|$'
    sample_rows = re.findall(pattern, part, re.M)
    assert len(sample_rows) == 30
    for number, (e, row) in enumerate(zip(sample, sample_rows), 1):
        n, file, line, name, category, proof = row
        assert int(n) == number and key(e) == (file, category, name, int(line))
        assert 1 <= e['line'] <= len(Path(file).read_text().splitlines()) and proof
    assert {key(e) for e in sample if key(e) not in b} == exited
    assert sum('；误报；' in row[5] for row in sample_rows) == false_count
    assert sum(row[5].startswith('本地使用；') for row in sample_rows) == local_count
    assert sum(row[5].startswith('多余转发导出；') for row in sample_rows) == transfer_count
    assert not any(row[5].startswith('无引用；') for row in sample_rows)
check_sample(exports, s.split('### 2.4', 1)[1].split('### 2.5', 1)[0], 5, 25, 0,
             {('src/remote/correlate.ts', 'exports', 'RECORDING_LIMITS', 4)})
check_sample(base, s.split('\n## 附录 G.', 1)[1].split('\n## 附录 H.', 1)[0], 6, 23, 1,
             {('src/plugins/hooks.ts', 'exports', 'hookMetadata', 28)})
directory = lambda f: ('src（根目录）' if f.startswith('src/') and f.count('/') == 1
    else '/'.join(f.split('/')[:2]) if f.startswith(('src/', 'web/', 'plugins/', 'packages/'))
    else f.split('/')[0])
counts = collections.defaultdict(lambda: [0] * 6)
for f in files:
    counts[directory(f)][0] += 1
for e in exports:
    counts[directory(e['file'])][1 + kinds.index(e['category'])] += 1
for values in counts.values():
    values[5] = sum(values[1:5])
part = s.split('### 2.2', 1)[1].split('### 2.3', 1)[0]
for f, values in counts.items():
    assert '| `' + f + '` | ' + ' | '.join(map(str, values)) + ' |' in part
for label, fs, es in [('首次合计', files, exports), ('入口校准合计', calfiles, calexports),
                      ('评审版本对照：首次', files, base), ('评审版本对照：校准', calfiles, calbase)]:
    values = [len(fs), *[sum(e['category'] == k for e in es) for k in kinds], len(es)]
    assert '| ' + label + ' | ' + ' | '.join(map(str, values)) + ' |' in part
cfg = json.loads((r / 'knip.json').read_text())
assert cfg == json.loads(re.search(r'```json\n(.*?)\n```', s.split('## 附录 A.', 1)[1], re.S)[1])
entries = json.loads(re.search(r'const entries = (\[.*?\]);', Path('chrome/scripts/build-inject.mjs').read_text())[1])
chrome = cfg['workspaces']['chrome']
assert len(entries) == 19
assert [e for e in chrome['entry'] if e.startswith('src/inject/')] == [f'src/inject/{name}.ts' for name in entries]
assert 'e2e/**/*.test.ts' in chrome['entry'] and 'vitest.e2e.config.ts' in chrome['entry']
assert 'e2e/**/*.ts' not in chrome['entry'] and 'src/inject/*.ts' not in chrome['entry']
assert 'src/**/*.{ts,vue}' in chrome['project'] and 'e2e/**/*.ts' in chrome['project']
assert all(Path('chrome', f'src/inject/{name}.ts').exists() for name in entries)
calcfg = json.loads((r / 'knip-calibrated.json').read_text())
for workspace, ws in cfg['workspaces'].items():
    added_entries = set(calcfg['workspaces'][workspace]['entry']) - set(ws['entry'])
    expected = {f[7:] for f in files if f.startswith('chrome/')} if workspace == 'chrome' else {f for f in files if not f.startswith('chrome/')} if workspace == '.' else set()
    assert added_entries == expected
    assert calcfg['workspaces'][workspace]['project'] == ws['project']
assert 'e2e/actuator-upload-helper.ts' not in chrome['entry']
assert 'e2e/actuator-upload-helper.ts' in calcfg['workspaces']['chrome']['entry']
print('Knip: 21/1446 -> 0/1425; comparison 1442 -> 1421; removed 22, added 1; file samples 20; export samples 30+30; false positives 5/30 and 6/30; whole-deletion false positives 30/30 in both')
PY
```

## 附录 F. 结构表的精确区间

表中每行就是一个计数区间，范围含首尾；工具按一整个 `def(...)` 注册表达式计。单格内按 `(文件, 行号)` 去重得到第 3.1 节。HTTP 整文件包含辅助函数，提议列只列专项独立文件和交织文件里的流程入口，未沿调用图把共用 helper 全部摊入。

| 专项 | 类别 | 区间 | 行数 | 工具名 |
| --- | --- | --- | --- | --- |
| uidesign | 设置段 | `src/core/config.ts:1141–1144` | 4 |  |
| uidesign | 设置段 | `src/core/spaces.ts:131–188` | 58 |  |
| uidesign | HTTP 接口 | `src/uidesign/briefs-http.ts:1–29` | 29 |  |
| uidesign | HTTP 接口 | `src/uidesign/checks-http.ts:1–251` | 251 |  |
| uidesign | HTTP 接口 | `src/uidesign/comments-http.ts:1–95` | 95 |  |
| uidesign | HTTP 接口 | `src/uidesign/compare-http.ts:1–50` | 50 |  |
| uidesign | HTTP 接口 | `src/uidesign/fix-http.ts:1–28` | 28 |  |
| uidesign | HTTP 接口 | `src/uidesign/http.ts:1–106` | 106 |  |
| uidesign | HTTP 接口 | `src/uidesign/protos-http.ts:1–98` | 98 |  |
| uidesign | HTTP 接口 | `src/uidesign/stats-http.ts:1–20` | 20 |  |
| uidesign | HTTP 接口 | `src/uidesign/walk-http.ts:1–34` | 34 |  |
| uidesign | HTTP 接口 | `src/uidesign/figma-plugin/http.ts:1–113` | 113 |  |
| uidesign | 工具定义 | `src/agents/tools.ts:2046–2079` | 34 | uidesign_spec |
| uidesign | 工具定义 | `src/agents/tools.ts:2080–2088` | 9 | uidesign_spec_propose |
| uidesign | 工具定义 | `src/agents/tools.ts:6682–6700` | 19 | uidesign_brief |
| uidesign | 工具定义 | `src/agents/tools.ts:6703–6723` | 21 | uidesign_proto_start |
| uidesign | 工具定义 | `src/agents/tools.ts:6724–6744` | 21 | uidesign_proto_continue |
| uidesign | 工具定义 | `src/agents/tools.ts:6745–6755` | 11 | uidesign_proto_snapshot |
| uidesign | 工具定义 | `src/agents/tools.ts:6756–6766` | 11 | uidesign_proto_handoff |
| uidesign | 工具定义 | `src/agents/tools.ts:6767–6791` | 25 | uidesign_proto_comments |
| uidesign | 工具定义 | `src/agents/tools.ts:6792–6800` | 9 | uidesign_proto_status |
| uidesign | 工具定义 | `src/agents/tools.ts:6801–6820` | 20 | uidesign_proto_promote |
| uidesign | 工具定义 | `src/agents/tools.ts:6821–6840` | 20 | uidesign_fix |
| uidesign | 工具定义 | `src/agents/tools.ts:9452–9503` | 52 | uidesign_lint |
| uidesign | 工具定义 | `src/agents/tools.ts:9506–9576` | 71 | uidesign_check |
| uidesign | 工具定义 | `src/agents/tools.ts:9582–9587` | 6 | figma_canvas_status |
| uidesign | 工具定义 | `src/agents/tools.ts:9588–9593` | 6 | figma_canvas_selection |
| uidesign | 工具定义 | `src/agents/tools.ts:9594–9600` | 7 | figma_canvas_draw |
| uidesign | 工具定义 | `src/agents/tools.ts:9601–9607` | 7 | figma_canvas_annotate |
| uidesign | 工具定义 | `src/agents/tools.ts:9608–9614` | 7 | figma_canvas_from_proto |
| uidesign | 工具定义 | `src/agents/tools.ts:9640–9740` | 101 | uidesign_probe |
| uidesign | 工具定义 | `src/agents/tools.ts:9742–9776` | 35 | uidesign_findings |
| uidesign | 提议表与采纳入口 | `src/uidesign/spec-proposals.ts:1–233` | 233 |  |
| uidesign | 提议表与采纳入口 | `src/core/db.ts:3277–3299` | 23 |  |
| uidesign | 卡片业务内容 | `src/uidesign/briefs.ts:166–192` | 27 |  |
| uidesign | 卡片业务内容 | `src/uidesign/protos.ts:910–923` | 14 |  |
| studies | 设置段 | `src/core/config.ts:1963–1979` | 17 |  |
| studies | 设置段 | `src/studies/envs.ts:1–43` | 43 |  |
| studies | 设置段 | `src/studies/scope.ts:1–56` | 56 |  |
| studies | HTTP 接口 | `src/studies/http.ts:1–71` | 71 |  |
| studies | HTTP 接口 | `src/studies/remote-host.ts:234–245` | 12 |  |
| studies | 工具定义 | `src/agents/tools.ts:3481–3487` | 7 | propose_directions |
| studies | 工具定义 | `src/agents/tools.ts:3488–3500` | 13 | trial_report |
| studies | 工具定义 | `src/agents/tools.ts:3501–3508` | 8 | study_push |
| studies | 工具定义 | `src/agents/tools.ts:3509–3515` | 7 | read_ledger |
| studies | 工具定义 | `src/agents/tools.ts:3516–3535` | 20 | record_finding |
| studies | 工具定义 | `src/agents/tools.ts:3536–3542` | 7 | record_follow_trial |
| studies | 工具定义 | `src/agents/tools.ts:3555–3569` | 15 | revise_study_finding |
| studies | 工具定义 | `src/agents/tools.ts:3570–3587` | 18 | queue_study_fixes |
| studies | 工具定义 | `src/agents/tools.ts:3588–3606` | 19 | close_direction |
| studies | 提议表与采纳入口 | `src/core/db.ts:2073–2079` | 7 |  |
| studies | 提议表与采纳入口 | `src/studies/store.ts:43–51` | 9 |  |
| studies | 提议表与采纳入口 | `src/studies/store.ts:52–64` | 13 |  |
| studies | 提议表与采纳入口 | `src/studies/service.ts:35–99` | 65 |  |
| studies | 提议表与采纳入口 | `src/studies/service.ts:208–224` | 17 |  |
| studies | 卡片业务内容 | `src/studies/service.ts:48–61` | 14 |  |
| studies | 卡片业务内容 | `src/studies/auto-follow.ts:66–79` | 14 |  |
| mocks | 设置段 | `src/mocks/site-settings.ts:1–12` | 12 |  |
| mocks | 设置段 | `src/core/spaces.ts:125–130` | 6 |  |
| mocks | HTTP 接口 | `src/mocks/http.ts:1–56` | 56 |  |
| mocks | HTTP 接口 | `src/mocks/sites.ts:117–136` | 20 |  |
| mocks | HTTP 接口 | `src/mocks/assist.ts:55–99` | 45 |  |
| mocks | 工具定义 | `src/agents/tools.ts:2015–2021` | 7 | list_mock_sets |
| mocks | 工具定义 | `src/agents/tools.ts:2022–2034` | 13 | read_mock_set |
| mocks | 工具定义 | `src/agents/tools.ts:2035–2043` | 9 | propose_mock_change |
| mocks | 工具定义 | `src/mocks/sites.ts:90–115` | 26 | link_site |
| mocks | 提议表与采纳入口 | `src/mocks/proposals.ts:1–178` | 178 |  |
| mocks | 提议表与采纳入口 | `src/core/db.ts:2666–2671` | 6 |  |
| mocks | 提议表与采纳入口 | `src/core/db.ts:2834–2834` | 1 |  |
| mocks | 卡片业务内容 | `src/mocks/sites.ts:107–112` | 6 |  |
| insights | HTTP 接口 | `src/server/http.ts:4474–4477` | 4 |  |
| insights | HTTP 接口 | `src/server/http.ts:4482–4487` | 6 |  |
| insights | HTTP 接口 | `src/server/http.ts:4488–4495` | 8 |  |
| insights | HTTP 接口 | `src/server/http.ts:4496–4502` | 7 |  |
| insights | HTTP 接口 | `src/server/http.ts:4503–4508` | 6 |  |
| insights | HTTP 接口 | `src/server/http.ts:4509–4513` | 5 |  |
| insights | HTTP 接口 | `src/server/http.ts:4515–4522` | 8 |  |
| insights | HTTP 接口 | `src/server/http.ts:4523–4527` | 5 |  |
| designs | 设置段 | `src/core/config.ts:929–929` | 1 |  |
| designs | 设置段 | `src/designs/store.ts:236–236` | 1 |  |
| designs | HTTP 接口 | `src/server/design-http.ts:1–124` | 124 |  |
| designs | 工具定义 | `src/agents/tools.ts:9899–9927` | 29 | submit_design |
| designs | 工具定义 | `src/agents/tools.ts:9929–9955` | 27 | read_design |
| designs | 工具定义 | `src/agents/tools.ts:9957–9985` | 29 | assess_design |
| designs | 工具定义 | `src/agents/tools.ts:9987–10030` | 44 | settle_design |
| designs | 提议表与采纳入口 | `src/core/db.ts:1706–1732` | 27 |  |
| designs | 提议表与采纳入口 | `src/designs/store.ts:245–264` | 20 |  |
| designs | 提议表与采纳入口 | `src/designs/store.ts:270–276` | 7 |  |
| designs | 提议表与采纳入口 | `src/designs/store.ts:369–375` | 7 |  |
| designs | 提议表与采纳入口 | `src/designs/store.ts:377–385` | 9 |  |
| designs | 提议表与采纳入口 | `src/designs/store.ts:410–440` | 31 |  |
| designs | 卡片业务内容 | `src/designs/work.ts:231–271` | 41 |  |

在仓库根目录运行下面的脚本验证这张表的计数。它同时核对每个区间没有越过源码末行。

```bash
python3 - <<'PY'
import collections, re
from pathlib import Path
text = Path("docs/v2/restructure-measure.md").read_text().split("## 附录 F.")[1]
spans = collections.defaultdict(lambda: collections.defaultdict(set))
pattern = r"^\| (uidesign|studies|mocks|insights|designs) \| ([^|]+) \| `([^:]+):(\d+)–(\d+)` \| (\d+) \|"
for module, category, file, start, end, count in re.findall(pattern, text, re.M):
    start, end = int(start), int(end)
    assert end - start + 1 == int(count)
    assert 1 <= start <= end <= len(Path(file).read_text().splitlines())
    spans[module, category.strip()][file].update(range(start, end + 1))
for key, files in spans.items():
    print(key, sum(len(lines) for lines in files.values()))
PY
```

## 附录 G. 与评审版本对齐的 30 条固定样本

从新首次 JSON 中仅扣除 C.2 的 4 条新脚本导出，得到 1,442 条范围。按 `(file, category, name)` 排序，用独立的 `random.Random(20261212).sample(exports, 30)` 抽取。此范围与附录 C.1 一致，与当前 HEAD 的 1,446 条抽样分开。

| 序号 | 位置 | 导出 | 核对结果 |
| --- | --- | --- | --- |
| 1 | `src/auth/permissions.ts:48` | `BUILTIN_ROLES`（exports） | 本地使用；同文件 `:66`、`:73` |
| 2 | `src/channels/lark-messages.ts:114` | `withoutOpenIds`（exports） | 本地使用；同文件 `:131`、`:136`、`:323`、`:427`、`:429` |
| 3 | `src/channels/lark-doc-events.ts:290` | `CellValue`（types） | 本地使用；同文件 `:288`、`:473`、`:514` |
| 4 | `packages/plugin-sdk/server.ts:2` | `CloudIdentity`（types） | 公共契约；误报；`packages/plugin-sdk/package.json:10` 发布 server，`packages/plugin-sdk/README.md:225` 明确从 server 导出此类型 |
| 5 | `src/agents/accounts.ts:94` | `accountRoot`（nsExports） | 本地使用；同文件 `:99`、`:1098`、`:1127` |
| 6 | `web/src/lib/telemetry.ts:27` | `DOMAIN_NAME`（exports） | 本地使用；同文件 `:30` 的 domains 映射 |
| 7 | `web/src/components/AgentAiScope.vue:20` | `SpecAi`（types） | 本地使用；同文件 `:21` 的 props 与 `:22` 的事件类型 |
| 8 | `src/remote/browser-tabs-contract.ts:16` | `tabInfoSchema`（exports） | 本地使用；同文件 `:37`、`:64` |
| 9 | `vscode/src/extension.ts:20` | `activate`（exports） | 框架入口；误报；`vscode/package.json:15`、`:16` 声明扩展入口和激活事件，`vscode/test/suite.cjs:20` 经 ext.activate 调用 |
| 10 | `src/sources/attention.ts:33` | `NOTE_WEIGHT`（exports） | 本地使用；同文件 `:538` 的材料权重计算 |
| 11 | `src/web/types.ts:1` | `Purpose`（types） | 本地使用；同文件 `:3` 的 SearchInput 引用；登录模块的同名类型另行定义 |
| 12 | `web/src/components/BehaviorChange.vue:3` | `ChangeBlock`（types） | 多余转发导出；同文件 `:2` 导入、`:3` 转发，没有本地使用；真正定义及消费者使用 `web/src/components/ChangeBlocks.vue:2` |
| 13 | `chrome/src/background/watch-marks.ts:19` | `markFor`（exports） | 本地使用；同文件 `:72` 的 map 调用 |
| 14 | `packages/plugin-sdk/client.ts:23` | `PluginObjectAction`（types） | 公共契约；误报；`packages/plugin-sdk/client.ts:23` 发布对象动作，`packages/plugin-sdk/README.md:103` 说明按钮契约 |
| 15 | `plugins/figma/server.ts:24` | `default`（exports） | 插件入口；误报；`src/plugins/registry.ts:262`、`:266`、`:268` 按路径加载并返回默认注册函数 |
| 16 | `src/core/sql-driver/open.ts:10` | `DatabaseStartError`（exports） | 本地使用；同文件 `:24`、`:27`、`:53`、`:55` 创建数据库错误 |
| 17 | `src/plugins/hooks.ts:28` | `hookMetadata`（exports） | 动态消费者；误报；`src/plugins/sandbox-runner.ts:7` 导入、`:195` 调用；`src/plugins/sandbox.ts:29`、`:63` 按路径 fork，校准后退出候选 |
| 18 | `src/agents/replay.ts:344` | `chooseAxis`（exports） | 本地使用；同文件 `:394`、`:834` |
| 19 | `src/remote/http.ts:20` | `REMOTE_BASE`（exports） | 本地使用；同文件 `:19` 导入、`:238`、`:239` 使用；可评估移除 `:20` 的转发，保留导入；定义在 `src/remote/proxy.ts:13` |
| 20 | `src/core/voice.ts:51` | `voiceInstructions`（exports） | 本地使用；同文件 `:84`、`:104` |
| 21 | `src/channels/lark-knowledge.ts:821` | `digestBudget`（exports） | 本地使用；同文件 `:856`、`:1084` |
| 22 | `src/uidesign/checks-http.ts:125` | `UsedPair`（types） | 本地使用；同文件 `:133`、`:239`、`:245`；网页同名类型独立定义 |
| 23 | `packages/plugin-sdk/otlp.ts:32` | `OtlpNumberDataPoint`（types） | 公共契约；误报；`packages/plugin-sdk/server.ts:3`、`client.ts:8` 发布 OTLP 类型，`packages/plugin-sdk/README.md:47` 说明出口契约 |
| 24 | `src/rules/script.ts:126` | `scriptCard`（exports） | 本地使用；同文件 `:148`、`:157`、`:160`、`:166`、`:169` |
| 25 | `src/items/line-schemas.ts:8` | `focusSchema`（exports） | 本地使用；同文件 `:44` 的线模式校验 |
| 26 | `src/sources/chunk.ts:66` | `chunkPlain`（exports） | 本地使用；同文件 `:157`、`:161` |
| 27 | `src/remote/demos.ts:52` | `goalFile`（exports） | 本地使用；同文件 `:56`、`:285` |
| 28 | `web/src/lib/designs.ts:62` | `CONCERN_LEVELS`（exports） | 本地使用；同文件 `:112`、`:123`；后端同名常量自行声明 |
| 29 | `src/auth/audit-view.ts:19` | `AuditTone`（types） | 本地使用；同文件 `:30`、`:80`、`:147` |
| 30 | `src/core/ai-relay.ts:37` | `RelayError`（types） | 本地使用；同文件 `:41`、`:88` 的错误记录 |

5 条公共契约或框架/插件入口、1 条动态消费者应保留导出，误报率为 **6/30（20%）**。23 条仍在本文件使用，1 条是多余的类型转发；整段删除误报率为 **30/30（100%）**。`hookMetadata` 在动态入口校准后退出，其他 29 条仍在校准清单中。

## 附录 H. 回执与清理

原 jscpd 四次主扫描退出 0；这次按修正入口重跑 Knip 两次，均退出 1 并产出完整 JSON。报告中的克隆、文件、导出和结构区间都与原始结果或源码核对。按此次只度量的要求，测试、类型检查和构建均不运行。

另跑了一次带 summary 的 `src` 辅助扫描，用于核对工具的原文件/格式统计，退出 0。它不并入四组主结果，命令如下：

```bash
pnpm dlx jscpd@5.4.3 src --summary --summary-top 100 --summary-by lines \
  --min-tokens 50 --min-lines 5 --mode weak --ignore-identifiers=consistent \
  --format typescript,vue --ignore "$IGNORE" --max-lines 100000 \
  --max-size 10mb --workers 2 --reporters json \
  --output "$MEASURE_DIR/src-summary" --no-colors --no-tips
```

附录 E 的 Knip 独立脚本核对了两份新 JSON：21 个文件、1,446 条首次导出、1,425 条校准导出，以及 1,442 → 1,421 的子集对照均一致。目录汇总、两套 30 条固定样本、22 条退出与 1 条新增均通过断言。附录 F 的区间计数与 25 格表格一致，`git diff --check` 通过。

复跑后清理临时目录：

```bash
rm -rf "$MEASURE_DIR"
git diff --check
git diff --name-only
```

交付文件只有 `docs/v2/restructure-measure.md`。项目依赖清单、锁文件和运行代码保持原样；不保留工具配置、原始 JSON 或输出目录。
