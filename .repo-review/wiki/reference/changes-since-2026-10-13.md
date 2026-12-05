---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-12-05
---

## 2026-12-05：编码交办回到本人指定的 AI，不再一直沿用接手过的后端

- **出过的事**：交办指定 traex 的 example-model-a。有一轮 traex 排满，编码换到豆包命令行的同一个模型。之后每一轮都去接那个会话，接不上就在豆包命令行上开新会话，连着三轮刚连上就“Local wait timed out”，一直没回到 traex。
- **原因**：接着上一轮的会话时，只要接手的后端不低于原编码档位就沿用它。同一个模型在别的后端上算同档，所以永远沿用。
- **现在**：本人指定了编码的 AI（`execution.source = user`）时，上一轮的会话在指定范围以外的后端上，只有指定的那个额度还没恢复才沿用；否则这一轮回到指定的 AI、开新会话从工作分支接着做，运行里写一句“回到本人指定的 AI”。指定的又排满时照常换备选。
- **从哪读起**：`src/agents/runner.ts` 里 `coding.resumeAI` 那段；`test/code-quota-resume.test.ts` 的“goes back to the named AI”。

## 2026-12-05：拉取不再把对方合并掉的副本认成同地址的新原件

- **出过的事**：备份拉取报 `UNIQUE constraint failed: source_aliases.alias_id`，整次回滚。对方把一份重复的副本合并掉（`source_aliases` 记一行）并已彻底删掉它的行，之后同一地址又采集到一份新原件、再被合并掉；本机还留着旧副本，拉取按地址把新原件对到旧副本的 id，对方两行别名改写成同一个 `alias_id`。
- **怎么改的**：`prepareData` 认原件时，本机原件的 id 出现在对方的 `source_aliases` 里，就当它在对方是另一份，不拿来对应对方同地址的原件（和“对方有同 id 的原件”同样处理）。合并时对方合并掉的副本在本机还活着（对方的墓碑已删、传不过来），本机改成墓碑并清掉索引。
- **从哪读起**：`src/core/pull-data.ts` 的 `taken`，`src/core/pull.ts` 里“Copies the other side has since merged”那段；`test/pull-incremental.test.ts` 的最后一条。

## 2026-12-05：检查通过率仅计成功结束的完整清单

从 `src/insights/pairing.ts` 的 `check_runs` 与 `check_stats` 读起。检查运行状态随候选进入聚合，completed/passed 只计成功结束且留有五项清单的运行；交齐通过清单后失败、取消或仍在运行都排除，rounds 与用量继续保留。`test/pair-check-insights.test.ts` 覆盖这些状态、成功但缺项及完整成功对照；统计口径与验收已同步。

## 2026-12-05：自定义搭档档位随独立开关保存

从 `src/auth/settings-sections.ts` 的 `settingsPatch` 读起。明确提交 `preset: custom` 时保留自定义档，包括已有预设也是 custom 的情况；分别切换帮查和检查不再切成固定档。旧客户端回传未变固定预设时仍按开关推导。`test/pair-check-settings.test.ts` 覆盖四种初始开关组合和连续单独保存，规则与验收同步到搭档文档。

## 2026-12-05：检查统计和网页接入约定

从 `src/insights/pairing.ts` 读起：原接口增加 `checks`，列检查轮数、完整清单通过率、五项缺口分布、must 占比、改答、实际等待与用量。查询在只读子进程按索引聚合，缺报单列；`src/server/http.ts` 的 `/api/pairing/display` 从统一模块提供名称与命令别名。网页的设置、消息小字、检查运行摘要和数据块字段写在 `docs/v2/pairing.md`。

类型只由事后回扫写进 `reply_tasks` 并关联旧回答，提问入口没有当前类型绑定；本期暂缓自动开，不增加提问前模型调用，不自动改名单。实际模型与飞书手工验收步骤在 `docs/v2/acceptance.md`。

## 2026-12-05：搭档第二期清单检查共用一次补答

从 `src/agents/pair-scout.ts` 的 `startReader` 与 `finishPairAnswer` 读起：检查在答案生成后起，和帮查共享进展、停止、发送回执及一次 `pair-followup`。任一先拦时等待取较长上限，包含补答；先发后补只在 must 或晚到提醒需要时排补答。`roles/pair-checker.md` 用固定五项清单，`pair_verdict` 只给该角色；`pair-checks.ts` 记录各项、依据、严重程度和是否改答，新增本机表保留 90 天。短回答、主动不回、关闭及成员渠道限制均在入口处理。

## 2026-12-05：搭档检查配置、预设和会话命令

先从 `src/core/config.ts` 的 `pairingSchema` 读起，再看 `src/auth/settings-sections.ts` 的部分保存规则和 `src/agents/commands.ts`。新增检查设置、关/省/稳/自定义；旧配置按开关推导，改变预设的请求优先；旧网页回传未变预设并改开关时重新推导。会话可独立开检查、选发法或切预设。宿主展示名称集中到 `src/agents/pair-labels.ts`，飞书小字使用同一入口。

## 2026-12-05：跟进每天的轮数，失败的不算，本人发起的不受限

- **出过的事**：一件研究的跟进一天 41 轮（其中 6 轮失败，多是跟进的 AI 排队超时），撞上每日 40 次的上限，下一轮排到零点；这期间交办的问题没人答，本人也没有办法叫它一轮。
- **失败不计数**：`runSupervisor` 里一轮开始时照旧记一次（`counted`），这一轮失败（AI 没排上、没交报告、被取消）就退回；交了报告的照算。隔天才失败的不退。
- **本人发起的不受限**：叫醒事件带 `owner`（本人的补充、回答问题、继续、确认任务书、改预算或换 AI）。当天次数用完后，宿主自己起的轮次仍排到零点，带 `owner` 的照样跑并计数。
- **现在跟进一轮**：`PATCH /api/long-tasks/:id {"action":"wake"}`；次数用完时进度卡写明“今天的 N 轮跟进用完了”，多这个按钮（`long-task:wake:<id>`），并新发一条，一天一次。暂停着的任务不能点。
- **从哪读起**：`src/agents/supervisor.ts`（`runSupervisor`、`refundWake`、`wakesToday`、`wakeSupervisor`）、`src/agents/long-tasks.ts`、`src/agents/supervisor-report.ts` 的 `ownerNotice`、`src/channels/long-task-card.ts`；`test/supervisor.test.ts`。卡片的新按钮没有用 `scripts/card-preview.ts` 看过。

## 2026-12-05：跟进角色能看 PR、检查和失败日志（只读）

- **改了什么**：`roles/supervisor.md` 的工具清单加了 `github_pull`、`github_checks`、`github_run` 三个只读工具，和一节“已经开了 PR 的交付”（只在这三个工具有的运行里出现）。开 PR、推送、合并仍由本人定，写入工具没有给。起因是一件研究的跟进看不到自己交付的 PR 检查结果，向本人要 GitHub 写入口。
- **顺带的通用处理**：角色直接写了某个插件的工具名、而插件停用或没装时，`prepareRun` 把没注册的工具名从这次运行里去掉，角色里只给这些工具看的小节也跟着不出现（原来名字会留在工具集里，说明照样进提示词）。
- **从哪读起**：`roles/supervisor.md`，`src/agents/runner.ts` 的 `prepareRun`（`dropUnavailable` 之后），`test/github-tools.test.ts` 的“跟进角色”。

## 2026-12-05：SQL 解构与直接调用共用签名判断，补齐驱动能力借出

从 `scripts/sql-inventory.ts` 的 `databaseMethod` 读起。prepare / exec 的调用和对象解构共用方法签名判断，首参接收字符串的结构类型、泛型约束及 Db 交叉类型均纳入入口外清单；正则 exec 和数值参数方法保持排除。解构借出的 isTransaction、location 和其他驱动能力沿 node:sqlite 声明识别，包含 StatementSync 的设置方法。

`test/sql-inventory.test.ts` 验证这些写法被归为 other，compareBaseline 即使拿更新后的基线也失败，并验证同名非驱动属性的排除。方案、状态、验收与生成清单已同步。

## 2026-12-05：SQL 解构清点沿方法声明识别类型与计算键

从 `scripts/sql-inventory.ts` 的 `sqliteMember` 和 `bindingKey` 读起。解构借出的 prepare / exec 沿方法签名回到 `node:sqlite` 的 DatabaseSync 声明，覆盖匿名属性类型、Pick、泛型约束、嵌套解构与字符串计算键。普通模块出现这些写法，更新基线仍失败。

`catch` 的 unknown/any 无法静态溯源，保留为识别边界。同名自定义类的数值参数方法不计入。验证在 `test/sql-inventory.test.ts`，方案、状态、生成清单和验收已同步。

## 2026-12-05：SQL 清点补齐解构识别，文件空闲页统计共用入口

从 `scripts/sql-inventory.ts` 的 `visit` 读起。对象解构借出的 prepare / exec 纳入入口外调用，包括重命名和 Db 类型的函数参数解构；普通模块出现这些写法，更新基线仍会失败。入口文件自身不写入直接调用分类，统计口径保持一致。

`src/core/db.ts` 的 inTx 直接返回事务状态，不读时钟；openSqliteFile 的计时保留。`src/core/storage-scan.ts` 共用 sqliteFreeBytes，空闲字节仍为空闲页数乘页大小。验证在 `test/sql-inventory.test.ts`、`test/db-entry.test.ts`、`test/storage.test.ts`，清单与验收已同步。

## 2026-12-05：数据库通用化第 1 步，SQL 收到统一入口

从 `src/core/db.ts` 读起：增加自有预编译句柄、逐行读取、脚本执行、事务状态、无迁移文件连接与 SQLite 专用入口。循环预编译仍只做一次，每次执行计时；位置与命名参数、查询结果、SQL 原文和迁移保持原样。

普通模块直接 prepare / exec / 连接 / 事务状态读取为 0。`src/core/sqlite-file.ts` 承接远程按文件查询和 CLI 空闲页、压缩操作，大文件不整体划入专用模块。文件引用与提供方初始化经普通入口。五处手写事务改用 tx，保留普通 BEGIN、立即事务、提前返回与先提交再关闭询问的边界。

`scripts/sql-inventory.ts` 明列 10 个 SQLite 文件专用模块及理由；专用调用和显式例外只减不增，普通调用硬性为 0。快照嵌入脚本保留 prepare 10 / exec 15 / 连接 3，显式例外为空。说明和逐处事务核对见 `docs/v2/external-services.md`，验证见 `test/db-entry.test.ts`、`test/db-entry-transactions.test.ts` 和 SQL 清单测试。

## 2026-12-05：重启后接回的运行不再因为查不到问法向量而失败

从 `src/agents/runner.ts` 的 `taskLessons` 读起。运行开始前按任务挑经验时，要到检索进程的向量通道查这些记忆的问法向量（`askVectorMatches`，等 30 秒）。服务重启后这条通道先装载全部向量（`src/main.ts` 发的 `prepare`），向量上百万条的库要几分钟，别的请求都排在它后面。

- **原来**：这次查询超时或检索进程断开时没人接住，`runRole` 直接抛“检索通道超时”或“检索进程通信失败”。被“重启不打断”接回的编码轮、跟进轮还没走到接回 Agent 就失败了，只能手动重试那一轮。
- **现在**：查不到就只按经验自己的向量挑（有问法向量之前的做法），日志里留一句“挑经验时没查到问法向量”，运行照常开始。
- **同一段路上的其他向量查询**：任务的相关记忆、相近的技能、`search` 里的问法向量，本来就是查不到就不带，没有改。

`test/memory-recall-scope.test.ts` 用假 ACP 复现：向量通道每次都超时，这一轮照常跑完，共享经验仍在说明里。真实大库重启后的预热没有在开发机上复现过。

## 2026-12-05：无任务页面保存可恢复握手

- **行为**：无租约时后台按 Chrome 的 documentId 直接确认无任务，不等 omem 或站点设置。首次握手失败后，下一笔写请求重新查询，并发请求共用一次握手；未确认的默认 inactive 仍挡写请求。
- **入口**：先读 `chrome/src/inject/gate-bridge.ts`、`hook-gate.ts`，后台租约判断在 `chrome/src/background/bridge-gate.ts`。页面钩子的自动注册依据是 Chrome 授权站点，见 `page-hook-registration.ts`；录制、采样可补注入，DevTools 单独补注入沿用观察模式。
- **诊断与恢复**：后台七秒无响应提示刷新页面；状态查询、文档编号、启动确认和超时失败进入现有诊断报错缓冲，console 关闭时也可见。查询 Promise 有七秒上限，下一笔保存能重查。BFCache 恢复重新握手，迟到回包和旧许可不复活。
- **回归**：`gate-bridge.test.ts` 复现首次回包失败后保存不再查询后台的路径，`bridge-gate.test.ts` 检查无连接、无租约不读连接和站点设置，以及 worker 重启后旧请求撤销和手动请求恢复。`chrome/e2e/bridge-handshake.e2e.test.ts` 用真实扩展验证无任务页面 PUT。有任务、缺文档编号和启动确认失败仍保留原保护。

## 2026-12-05：任务还没开始就失败时提醒本人

从 `src/core/run-setup.ts` 读起。运行在 Agent 启动前因 omem 自己的配置失败（缺少必需工具、范围内没有能接的 AI）时，`src/agents/runner.ts` 抛 `RunSetupError` 并记一条 run/setup-* 异常，按角色、运行类型和原因归并。`src/core/health.ts` 的 `judgeRunSetup` 每分钟看最近一天的这类异常：缺工具第一次就提醒本人，没有能接的 AI 出现 3 次起提醒；第二天还在发生再提醒一次，一天没再出现后发“已恢复”。提醒走服务状态那一套（只给本人，数据页“服务状态”同时显示），状态存在异常表里，重启不丢。测试在 `test/run-setup.test.ts`。

## 2026-12-05：收窄过工具的运行不再被要求带着被拿走的交结果工具

从 `src/agents/runner.ts` 的 `handInTools` 读起。一次运行必须带着的工具，原来是角色声明的全部交结果工具；用 `investigationTools` 收窄的运行（沉淀里“查法”那一批只留技能工具）把角色平时用的 `settle_wiki_question` 拿走了，却仍被要求带着它，于是每次都以“本次运行缺少必需工具”失败。现在被收窄拿走的不再要求。`test/distill.test.ts` 的假角色直接调 `prepareRun`、绕过了这项检查，所以以前没测出来；新测试在 `test/role-tools.test.ts`。

## 2026-12-05：按运行的 Git 交换仓库

从 `src/agents/run-git.ts` 读起。运行的交办工作区只导出工作分支和基线到数据目录里的裸仓库，`run-git-hook.ts` 生成跨平台 Node 钩子限制推送。回传提交只快进导回干净工作区；保留 origin 的现有确认推送流程。配置 `agents.cloudTools.git` 默认关，`gitMaxInputMB` 默认 50。真实 Git 验证见 `test/run-git.test.ts`，设计和验收同步到 `docs/v2/`。

`run-git-http.ts` 流式转发 smart HTTP 与 gzip 请求。`cloud-tools.ts` 的运行票新增 Git 读写范围，Basic 与 Bearer 只绑定一个活跃运行，核对当前用户和空间；运行结束撤销票、清理交换仓库，启动清理一天前的残留。HTTP 路由在 `src/auth/routes.ts` 登记为独立凭据校验，真实往返见 `test/run-git-http.test.ts`。

`src/remote-commands.ts` 给完整和轻量 CLI 提供共用的 `omem git-credential`，只从 `OMEM_RUN_TICKET` 读取票，不保存票。用法同步到工具说明 `skills/omem/references/code.md`、文档站 CLI 页和外部访问说明；往返测试直接使用轻量 CLI 的助手。

## 2026-12-05：问法分支只保留本次功能提交

- **改了什么**：分支以最新主干为基线，依次重放问法接口、补写设置、文档和未同步页面索引修复。清除旧历史与误收的合并核对临时文件，保留各项 `Omem-Task` 标记；提交消息和 trailers 不带自动署名。
- **临时文件**：`.merge-review/` 与 `.review-tmp/` 都排除版本管理。SQL 基线保留本功能在合并时补入的计数和索引项。
- **从哪读起**：`.gitignore`、`docs/v2/acceptance.md` 的 `REPO-01`；功能契约仍见 `docs/v2/asks.md`。

## 2026-12-05：保存问法保留未同步的文件差异

- **改了什么**：页面 hash 只在它与保存前文件一致时推进。手工改文件后尚未同步，替换或追加问法保留旧 hash，下一次同步会按文件重建标题、摘要、正文、链接、别名和引用索引。已同步页面只改问法仍跳过重建。
- **从哪读起**：`src/wiki/store.ts` 的 `replacePageAsks`，回归在 `test/asks-store.test.ts`；保存契约见 `docs/v2/asks.md`，验收见 `docs/v2/acceptance.md`。

## 2026-12-05：改问法使用专用接口

- **保存问法**：新增 `PUT /api/wiki/:space/asks/*` 与 `PUT /api/memories/:id/asks`，只传数组、整组替换或清空，返回修剪后的问法。页面保留日期、写入记录和引用复核状态，Git 提交说明为“改问法”；记忆保留作者、复核、正文向量和版本链。成功保存记录调用者、对象与前后条数的审计。
- **补写设置**：`GET /api/schedules` 增加可见空间里的 `pending` 总数，查询使用部分索引。无调度行时显示关闭、每日 5 批，保存时才建行。数量包含所有现行有效记忆，补写候选仍只取事实和经验。
- **SQL 基线**：将缺问法计数的两条动态查询、一个 `json_each` 来源和两个部分索引所在的一个迁移项纳入 `scripts/sql-baseline.json`。这部分在 SQL 清点建立基线前并行开发，其他数量限制保持不变。
- **从哪读起**：`src/server/http.ts` 的 Wiki、记忆与 schedules 路由，`src/auth/routes.ts` 的权限登记，`src/wiki/store.ts` 和 `src/memory/store.ts` 的问法保存；网页入口是 `web/src/lib/asks.ts` 与 `web/src/components/AsksBackfillSettings.vue`。说明见 `docs/v2/asks.md`，回归见 `test/asks-http.test.ts`、`test/asks-settings-http.test.ts`、`test/web-asks.test.ts`。

## Wiki 巡检和写作分成两类，各配各的 AI（2026-12-05）

- **改了什么**：AI 规则里的类别多了“Wiki 巡检”（`lint`：`wiki-lint` 运行、`wiki-linter` 角色），从“写作”里拆出来。写作类的规则（只用哪些、排除哪些、要不要只在范围里换）不再管巡检；巡检没有自己的规则时不受限，照角色的设置和省的那一组走。
- **已有设置**：原来写在“写作”上的规则继续只对写作生效，不会自动复制给巡检。
- **从哪读起**：`src/agents/run-classes.ts`；说明在 `docs/v2/ai-policy.md` 的类别表。

## 提名、核查与写作的批次可以在设置里改（2026-12-05）

- **改了什么**：写作每天几批、一批几条（口径类单独）、一批最多写几页，两个核查角色每天几次、一次几条、同时几次，补提名每天几次、一次几件事，原来都写死在 `src/wiki/distill.ts`，现在是配置 `wiki.distill`（默认值不变）。设成 0 是先停掉那一项，提名照常攒着。
- **在哪改**：设置 → 检索与记忆 →“提名、核查与写作的批次”（`web/src/components/DistillLimitsSettings.vue`，卡片 `distill-limits`）。
- **从哪读起**：`src/core/config.ts` 的 `distillLimitsSchema`，`src/wiki/distill.ts` 里 `limits(app)` 和 `scoutLimit` 的几处调用；测试 `test/distill-limits.test.ts`。

## 搭档 · 帮查接上网页（2026-12-05）

- **设置**：设置 → 自检与复盘 加一张“搭档：帮查”卡（`#/settings?card=pairing`，`keys: ['pairing']`，助手区域）：开关、先发后补 / 查完再发、帮查时限、查完再发时的等待上限（只在选了查完再发时出现，不超过时限；时限改小时等待跟着改小）、每轮条数、渠道多选、成员。用哪个 AI 不在这里选，链到 Agent 页的 `pair-scout`。
- **对话和运行页**：回答消息带 `meta.pairing` 且提醒数大于 0 时，正文下一行“搭档提醒了 N 条，回答前送到 M 条”，链到帮查运行；`meta.pairFollowup` 的消息顶上标“补充 · 搭档后来查到的”。`pair-scout` 运行页按 `output.pairing.states` 列四种去向；父轮的“后续任务”给 `pair-scout`、`pair-followup` 写中文名（`runKindLabel` 也补了 `front`）。
- **数据页**：omem 自己 → 回答 一节下多一块“搭档 · 帮查”，读 `/api/insights/pairing`，只给本人；从没开过时是空状态并链到设置卡。
- **没有的**：逐条提醒没有网页接口，页面只有计数。
- **从哪读起**：`web/src/components/PairScoutSettings.vue`、`PairNoteLine.vue`、`PairScoutSummary.vue`、`PairingInsights.vue`、`web/src/lib/pairing.ts`；演示数据在 `scripts/doc-screens.ts` 的“搭档 · 帮查”一段，截图 `ask-pairing`、`settings-pairing`、`insights-pairing`。

## 数据库方言层估算排除隐含 rowid 依赖（2026-12-05）

- **改了什么**：固定映射的静态 DML 候选从 4,252 条扣除 81 条 rowid 语句，改为 4,171 条（77.4%）。rowid 单列，依赖第 3 步建表时补同名自增列并核对游标和排序语义，或逐条改写。
- **从哪读起**：`docs/v2/external-services.md` 的第 2 步估算表；`docs/v2/acceptance.md` 的 JSON 复算口径。来源方言基线与执行点估算继续分别计数。

## SQL 清点补齐结构类型的数据库句柄（2026-12-05）

- **改了什么**：直接 prepare/exec 除 DatabaseSync 外，也识别首参数接收字符串的结构类型及 SQL 关键字开头的字面量参数；RegExp.exec（含交叉类型）排除。模型探测缓存的两处 prepare 入清单，db.ts 外直接 prepare 从 154 到 156；总执行点或迁移项 5,387，静态 4,778，动态 609。
- **基线**：重建直接调用基线源于补齐遗漏。方言已按来源扫描，saveProbe 的 on conflict 来源此前已计入，来源数量仍为 226。
- **从哪读起**：`scripts/sql-inventory.ts` 的 databaseCall；`test/sql-inventory.test.ts` 的结构类型与前缀用例；`docs/v2/sql-inventory.md`、`docs/v2/external-services.md`。

## SQL 方言在来源字面量处计数（2026-12-05）

- **改了什么**：方言基线独立扫描像 SQL 的字面量，每个来源位置计一次；数组 push/join、对象字段和返回值中的片段不再依赖执行点追踪。JSON 增加 literals；模板和相加前缀中的 SQL 参数也认作转发，包含返回对象再解构的 rows。
- **清单**：5,385 个执行点或迁移项（静态 4,776、动态 609），5,316 个来源字面量；json_each 283、json_extract 690。基线重建源于覆盖修正；完整语句仍有未展开的数据流，范围见清单末尾。
- **从哪读起**：`scripts/sql-inventory.ts` 的 registerParameter、来源扫描和 createBaseline；`test/sql-inventory.test.ts` 的四类片段增长用例；`docs/v2/sql-inventory.md` 与 `docs/v2/external-services.md`。

## SQL 入口分类兼容 Windows 路径（2026-12-05）

- **改了什么**：入口所属文件与 TypeScript 的数据库文件名比较，避免 Windows 反斜杠把 all、one、run 的调用误记为转发。
- **从哪读起**：`scripts/sql-inventory.ts` 的 helper/forwarded 分类，`test/sql-inventory.test.ts` 的入口别名与命名空间用例。

## 数据库通用化先清点 SQL，数量只减不增（2026-12-05）

- **改了什么**：新增 TypeScript AST 清点工具，汇总 5,332 个 SQL 调用点、任务对象或迁移项（静态 4,743、动态 589），支持逐条 JSON 导出。SQL 参数沿转发函数追到调用方，含快照的嵌入脚本；共 10 处连接，`db.ts` 外直接 prepare 154、exec 43。
- **基线**：连接、直接调用、动态 SQL 和每种 SQLite 写法分别限量；增长报类别和新增文件，减少只提示下调，`--update-baseline` 可更新。业务 SQL、数据库运行方式和网页保持原行为。
- **从哪读起**：`docs/v2/sql-inventory.md` 的口径和汇总，`scripts/sql-inventory.ts` 的识别常量及 AST 入口，`scripts/sql-baseline.json` 和 `test/sql-inventory.test.ts`。后续入口收拢及方言层的估计更新在 `docs/v2/external-services.md`。

## 换 AI 的命令不再把链接和任务当成模型名；设置里加了命令页（2026-12-05）

- **改了什么**：`/agy neon <链接> 任务` 以前把“neon <链接>”整段当模型名，回“找不到模型”；`/gemini-4-neon …` 被当成 `/gemini` 加模型“-4-neon …”。现在只有第一行里中文和链接之前的词能当模型，取其中能对上模型的最长一段，强度可以跟在后面，剩下的是任务；都对不上时照旧报“找不到模型”（英文任务照旧写在下一行）。后端名后面紧跟 `-`、`_`、`.` 时不算这个后端；整串模型 id、显示名或换了顺序的词（`gemini-neon-4`、`neon 4`）都能找到模型和它的后端；字母和数字连写时拆成两个词（`/neon4`、`/4neon`）。
- **命令页**：设置 → 系统 → 命令（`GET /api/commands`，谁都能看）列出内置命令、各后端的命令名、别名和模型、AI 组、私聊指令；可加删后端别名。新增“我的命令” `commands.shortcuts`（`{ name, text, description? }`，设置区域 ai）：`/名字 后面的话` 在 `receive` 里先换成 `text 后面的话`，只展开一次，访客、旁听、卡片回答和材料不展开；保存时 `validateCommandNames` 和命令、后端、组名查重。
- **匹配方式可调**：`commands.match.bareModel`（off / exact / words / prefix，默认 prefix）管只写模型名时认得多宽，words 及以上要求每个纯字母的词至少 3 个字母（`/g1` 不认，`/agy g1` 照常）；`commands.match.typo` 关掉拼写纠正；`commands.prefer` 给几个后端同认的命令名或模型指定后端（排在自动顺序之前，选了就不再提示“还有…”），保存时检查后端存在。`commandConflicts` 算出这些词给命令页，同一程序的 ACP 和命令行版算一个。
- **从哪读起**：`src/agents/ai-spec.ts` 的 `argumentsOf`、`modelOwner`、`sameWords`、`commandConflicts`；`src/agents/commands.ts` 的 `expandShortcut`、`builtinCommands`；`web/src/views/settings/Commands.vue`；`test/ai-spec.test.ts`。

## 搭档第一期：帮查遗漏的材料（2026-12-05）

- **行为**：默认关闭。普通回答旁并行运行只读帮查，继承工作轮身份和范围，提醒经现有递话通道送达。先发后补档有变化才补一句；查完再发档在时限内核对，失败仍发原回答。
- **记录与展示**：本机 `pair_notes` 留九十天，回填打开、引用和改答；回答 meta 与飞书末尾小字带提醒数。本人统计接口 `/api/insights/pairing` 汇总状态占比、采纳率、等待时间与用量。网页设置卡和数据区待接入。
- **从哪读起**：`docs/v2/pairing.md`、`src/agents/pair-scout.ts`、`pair-notes.ts`、`src/insights/pairing.ts`。`test/pair-scout*.test.ts` 使用假 ACP 验证并发、身份、两种发法和统计；真实模型验收办法写在设计文档。

## 记忆也记团队的经验（2026-12-05）

- **改了什么**：“怎么写记忆”的第一问从“这和本人有关吗”改成“这对本人或这个团队以后有用吗”。本人的事照旧；群里同事之间问出来、查出来的结论（原因和机制、系统的行为与限制、谁负责什么、踩过的坑怎么绕），和本人无关也记，记在材料所在的空间。公共通知、一次性的进度、某一张工单的经过、闲聊仍然不记。
- **从哪读起**：`roles/_common.md` 的“怎么写记忆”（`skills/omem/references/memory.md` 里是同一段），`roles/ingest.md` 第 2 步，`roles/memory-reviewer.md`（“和本人无关”不再是撤回的理由）。写入前的确定性检查 `src/memory/quality.ts` 没动。
- **没验**：没有用真实模型跑过；上线后看团队空间里新记忆的数量和复核的撤回比例。

## 跟进说“等本人决定”却没带问题的报告拒收（2026-12-05）

- **出过的事**：一件研究的跟进在报告的 decisions 里写“已请本人选择”，状态写 `needs-owner`，`askOwner` 却是空的。交办里那一项一直停在等跟进，本人没有收到任何问题卡，后面几轮报告还写着“等本人答复”。
- **改了什么**：`submitSupervisorReport` 收到 `needs-owner` 且 `askOwner` 为空的报告时，查这件长任务各交办里还在等跟进的修改项问题（`code_tasks.state='assistant'`，`supervisor.ts` 的 `waitingTaskQuestions`）；有既没在本人的问题卡上、这一轮也没答的，就拒收，报错里列出编号和 `questionId`，说明要本人定的写进 `askOwner`、能答的写 `answers`、只是等已发出的卡时状态不要写 `needs-owner`。角色说明加了一句“本人只看得到 askOwner 里的问题”。
- **没管的**：报告带着别的问题、却漏了这一个的情况不拦（跟进可以有意先压着一个下游问题）。
- **从哪读起**：`src/agents/supervisor-report.ts` 的 `submitSupervisorReport`，`roles/supervisor.md`，`test/supervisor-code.test.ts`。

## GitHub 失败日志的摘要不再花在运行器的输出上（2026-12-05）

- **改了什么**：`github_run logs="failed"` 和推送后盯 CI 的失败摘要，原来有一半以上是步骤开头的 `env:` 变量表和出错之后的收尾清理（恢复缓存、清 git 配置）。现在 `env:` 块收成一行“env: …（N 个变量）”，最后一个 `##[error]` 之后从“Post job cleanup.”起的内容不要；收尾步骤自己失败时它的报错在后面，照常保留。
- **从哪读起**：`plugins/github/ci.ts` 的 `dropRunnerNoise`（`logExcerpt` 和 `actions.ts` 的 `cutLog` 都先过它），`test/github-ci-provider.test.ts`。

## 连平台的请求在网络不稳时多试两次（2026-12-05）

- **改了什么**：`authFetch`（登录换令牌、刷新、连接的 API 调用、插件的 `api.fetch` 都走它）原来只对“连接没建立”的几种错误重试一次。现在最多再试两次（隔 0.5 秒、1.5 秒）：TLS 握手完成前被重置的请求什么都没发出去，写请求也重发；读请求（GET / HEAD、没有请求体）在中途断开时重发；中途断开的写请求仍然不重发。调用方自己的超时不重试。
- **为什么**：GitHub 插件第一次连真实账号时，常驻服务器到 `api.github.com` 和日志存储的连接隔几次就在握手前被重置，`github_runs` 偶尔失败，`github_run logs="failed"` 的日志取不到。
- **从哪读起**：`src/auth/providers.ts` 的 `authFetch`，`test/auth-fetch.test.ts`。

## 2026-12-05：问法和检索漏斗接上网页

- **问法**：Wiki 页面标题下列“怎么会被问到”，写作者可增删改；记忆行有“问法”按钮；搜索面板对靠问法找到的结果标“按问法命中”。编辑器在保存前按服务端规则提示（4–80 字、去重、页面 8 条、记忆 5 条）。设置 → 检索与记忆 加“给旧知识补写问法”卡片，管 `asks-backfill` 定时任务的开关和每日批数。
- **检索漏斗**：数据页“知识用上了没有”画页面、记忆、口径条目三张漏斗，列出写成两周以上从没被搜到的知识（页面和记忆可就地补问法），本人另看“搜了什么都没打开”的占比和候选。
- **从哪读起**：`web/src/lib/asks.ts`、`web/src/components/AsksEditor.vue`、`web/src/components/SearchFunnel.vue`、`web/src/components/AsksBackfillSettings.vue`；说明在 `docs/v2/asks.md`“网页”与 `docs/v2/learning-loop.md` B 节。演示数据和截图 `insights-knowledge` 在 `scripts/doc-screens.ts`。

## 设备拉取插件设置也检查上报地址（2026-12-05）

从另一台设备合并或整库替换 `_settings` 时，宿主只解析内置、数据和链接目录的本机插件清单，不执行插件代码或播种空间。合并在事务提交后比较本人的接收地址；整库替换完成后比较备份库和新库，缺项取清单默认值。地址改变写审计，已打开的内容级别授权同时关闭并通知本人重新查看；其他级别保留授权。地址不变、成员设置、预演及回滚不触发撤回，合并仍按时间保留新记录。

服务运行时，CLI 合并后调用本人专用的授权刷新接口；服务读入配置里的撤回结果后，命令才报告合并完成。后续事件与排队内容批按新授权裁剪。整库替换要求先停服务，撤回写入本机配置，重启后即生效。

先读 `src/core/pull.ts`、`src/plugins/registry.ts`、`src/cli-main.ts` 和 `src/plugins/http.ts`。`test/plugin-telemetry-pull.test.ts` 用临时库、假插件和真实 CLI 验证两条拉取路径、清单发现、授权同步及上述边界；规则见 `docs/v2/plugin-telemetry.md`，验收见 `docs/v2/acceptance.md`。

## 插件密钥保存失败保留输入（2026-12-05）

- **表单行为**：`PluginSettings.vue` 等保存成功后才清空密码框。保存失败保留输入并显示错误提示，可以再次保存。
- **验证入口**：`test/web-plugin-settings.test.ts` 用现有 Vue 组件测试方式覆盖保存中、成功、网络错误、HTTP 400、失败后重试，以及普通字段和空密钥。

## 内置运行数据导出 telemetryexport（2026-12-05）

插件默认启用、上报授权默认关闭。获准概况事件写到 `plugin-data/telemetryexport/` 的 UTC 日文件，按大小续序号、每小时最多清一次过期文件；可同时发送 JSONL 或 SDK 转换的 OTLP，带密钥鉴权，远端 10 秒超时，失败交宿主重试，最近一批 id 避免重复写本地。进程内插件新增 `api.dataDir` 路径，加载时不创建目录；发布清单加入 `otlp.js`。先读 `plugins/telemetryexport/plugin.yaml`、`server.ts` 和 `test/telemetryexport.test.ts`，设置与格式见 `docs/v2/plugins.md`。

## 上报接收地址引用插件设置（2026-12-05）

`sendsTo` 支持 `setting:<键名>`，视图解析本插件的本人设置，未填显示“还没填地址”；`sendsToDeclared` 保留原条目，信任比较不随设置改变。修改地址写审计，已打开的内容级别授权关闭并通知本人重新打开；其他级别保持授权。先读 `src/plugins/telemetry-destinations.ts`、`settings.ts`、`telemetry.ts`、`http.ts` 和 `test/plugin-telemetry-destinations.test.ts`。

## 插件字符串密钥设置（2026-12-05）

字符串设置支持 `secret: true`。读写接口只返回是否已填，插件仍读真实值；密钥留在本机 `secrets/plugin-settings.json`，不进普通设置和场景包，写入立即使遮盖缓存失效。网页密码框留空保留，明确清除发送空串。先读 `src/plugins/settings.ts`、`setting-secrets.ts`、`http.ts`、`pack.ts` 和 `test/plugin-setting-secrets.test.ts`。

场景包扫描插件设置密钥时沿用 AI / MCP 密钥的收集入口：只匹配至少 8 字符的值，JSON 内的值递归展开。短值出现在普通文本时可打包；长密钥及 JSON 展开的长密钥仍拒绝导出，`allow` 不放行密钥。回归在 `test/plugin-pack.test.ts`，验收见 PL4b。

## 2026-12-05：按回答运行保留没搜到的问题和知识缺口

- **线索**：最近三天的整轮未打开、结果不好的事项、七天反复未打开的查询合并为每轮一条 miss 线索。宿主排除编号和具体消息/文件请求，保留包含文件名、消息ID术语和短数字术语的技术问题；裸长十六进制编号、含连续五位数字的单词不排，按优先级每天最多排六十条，保留最多八条查询。
- **核查**：miss-scout 每批十条、并行二、每天默认六批，定时默认关闭；手动 wiki miss-scout 支持 limit/dry-run，AI 不可用时先输出原因，不排新线索。核查按原提问人和原回答范围分批，也读相关空间；空范围访客不排，失权旧线索直接跳过，判缺资料前用 space="*" 查全部可读空间；跨空间答案交 covered，同空间页面或记忆补问法，后来有答案就提名，剩下交缺口或不算知识。
- **缺口**：仅本人可读的 knowledge-gaps 接口按查询 hash 列 nothing 备注、出现次数、最近时间和当前事项结果。核查材料、缺口和进化条目读取时批量关联原回答的回扫结果。
- **补提名进度**：口径等待条数只计查数和定义线索，工作文件和检索线索各自核查。
- **学习产出**：早报按昨天的结论计核查、实际补问法、提名与确认缺口；进化接口只列实际补问法、提名和确认缺口的 search-miss 条目，带查询、结论和备注，界面清单待接。
- **从哪读起**：`src/wiki/miss-leads.ts`、`src/wiki/miss-scout.ts`、`src/insights/learning-digest.ts`、`src/agents/evolution.ts`，设计和验收在 `docs/v2/learning-loop.md` 与 `docs/v2/acceptance.md`。

## 2026-12-05：评审临时副本排除版本管理

- **历史清理**：问法分支移除误提交的 `.review-tmp/` 副本及其日志，清除提交消息中的内部署名。其他文件的内容、后续合并结果和任务标记保持不变。
- **从哪读起**：`.gitignore` 新增 `.review-tmp/`；`docs/v2/acceptance.md` 的交办验收覆盖目录忽略、历史清理和完整提交消息核对。

## 2026-12-05：补写等待和停机中断不计入尝试

问法补写在模型正常返回，或已发出提示词、建立会话后失败时计次。等待后端重排、启动前失败和服务停机中断保留原次数，取消后对象仍可入选。从 src/search/asks-backfill.ts 读起；test/asks-backfill-lifecycle.test.ts 用真实 runRole 验证 strict 范围满载重排，并单独覆盖停机异常。

## 2026-12-05：取消问法补写不消耗尝试次数

补写排队只登记运行，模型正常结束或失败才增加对象的尝试次数。排队后取消和运行中取消均不计次，未写成的对象仍可再次补写；真正尝试两次后仍无问法才跳过。每日批次上限沿用原口径。

从 src/search/asks-backfill.ts 读起；test/asks-backfill.test.ts 覆盖两轮排队取消、运行中取消、正常结束与失败计次，以及重启后的候选保留。

## 2026-12-05：手动补写上限改为对象总数

wiki asks-backfill 与兼容入口 asks backfill 的 --limit 统一指本次最多处理的页面和记忆总数，默认 20。候选受剩余每日运行额度约束，每批最多 20 个；25 个可分为 20＋5。预览与执行共用规划。入口为 src/cli-asks.ts、src/search/asks-backfill.ts；验收覆盖小批、跨批、额度截断和预览一致性。

## 2026-12-05：记忆首句后说明适用范围

roles/_common.md 与 skills/omem/references/memory.md 同步要求经验、知识类记忆在首句后写适用范围，可带 0–3 条问法。保留来源、宁可不记等原有要求；按 test/prompt-budget.test.ts 实测更新受影响的角色预算。

## 2026-12-05：记忆复核角色可补问法

roles/memory-reviewer.md 增加 add_asks，复核后为保留、改写或拆出的真实记忆补问法，使用工具返回的新 id；对比提案不补。同步工具说明及 test/role-tools.test.ts、test/prompt-budget.test.ts。

## 2026-12-05：补写优先级按页面阅读和记忆引用分别判断

页面近 30 天没人打开即进优先档，记忆近 30 天没有实际引用即进优先档，同档按更新时间排序。候选不再查询页面入链数，被带进回答但未引用的记忆也保留优先级。从 src/search/asks-backfill.ts 读起；test/asks-backfill.test.ts 覆盖首页链接和仅召回两种情况。test/asks-backfill-index.test.ts 保留反向链接索引的升级与重复打开检查，同时验证补写候选不再访问 page_links。

## 2026-12-05：口径条目模板补齐问法

skills/library/data-sources/SKILL.md 的条目模板增加“问法”小节，写法要求把别名和适用问题改成读者的自然提问。对话中直接按技能写条目与 scout 草稿、沉淀批次使用同一结构。

## 2026-12-05：一次中断取消整次问法补写

手动补写排出多批后，Ctrl+C 同时取消本次所有运行中和排队批次，保留已结束的结果。src/cli-main.ts 的 runJob 在常驻服务模式下携带配置令牌调用服务的取消接口，由持有运行的进程执行中止；临时服务仍在本进程取消。共用入口的编码运行沿用服务接口的“本人停下”语义，不再自动续轮。

test/asks-cli.test.ts 用假 ACP 覆盖临时服务的不同并发，以及独立 serve 进程下两批全在运行、两批运行一批排队的取消与 CLI 退出。

## 2026-12-05：Wiki 功能页统一补写命令说明

site/features/wiki.md 的“给旧知识补问法”改用 wiki asks-backfill，补齐 --limit 的批数、默认值和每日上限说明，候选优先级写明近 30 天。与 site/guide/cli.md、docs/v2/asks.md 保持一致。

## 2026-12-05：补齐问法补写命令的批数和标准入口

手动入口为 omem wiki asks-backfill，兼容 omem asks backfill；--limit 指定最多多少批，默认 1，每批最多 20 个。预览和执行共用候选规划，按同一每日剩余额度选取；执行等待全部批次完成再关闭临时服务。入口为 src/cli-asks.ts、src/cli-main.ts、src/search/asks-backfill.ts；验收见 test/asks-cli.test.ts 和 test/asks-backfill.test.ts。

## 2026-12-05：学习闭环文档标明问法已实现

learning-loop.md 的六段表、缺口第 1 项、A 节和先后表按已实现的存储、索引、写作、补写与评测更新，并链接 asks.md。第一批分开标出 A 已完成、B 检索记录由另一件交办推进。状态表的对应行命名为“学习闭环 A”。

## 2026-12-05：补写问法按近 30 天使用情况排序

页面阅读和记忆作答召回、引用计数只看近 30 天，较早的使用记录不再压低冷知识的补写优先级。日期边界包含 30 天前当天，沿用现有复合索引；页面现存链接计数保持原口径。入口为 src/search/asks-backfill.ts，回归见 test/asks-backfill.test.ts。

## 2026-12-05：写作和核查角色补齐问法

Wiki 写作者、两个 scout 和 dreamer 可用 add_asks 补已有知识的问法。memory-reviewer 保留集中交复核结论的流程。wiki-writing 将案例标题、摘要、问法与适用范围合在“让人搜得到”一节；scout 草稿统一带 asks，口径写作将别名和适用问题转成问法。

从 roles/wiki-writer.md、roles/distill-scout.md、roles/file-scout.md、src/wiki/distill.ts 和 skills/library/wiki-writing/SKILL.md 读起。角色工具和提示词预算见 test/role-tools.test.ts、test/prompt-budget.test.ts。

## 2026-12-05：页面和记忆的问法

页面头部和记忆保存 asks，全文索引收录问法及记忆标签，独立问法向量接回所属对象。检索、被动召回和任务经验按最高相似度使用问法；无问法沿用原排序。write_page、remember、supersede 支持问法，add_asks 只追加元数据并检查对应写权限，不新建记忆版本。见 skills/omem/references/wiki.md、memory.md 与 test/asks-*.test.ts。

补写入口为 `omem asks backfill [--dry-run] [--space <id>]`。定时任务 `asks-backfill` 默认关闭，04:20 触发，每批最多 20 个、同空间，默认每天 5 批；配置 `batchesPerDay` 调上限。读取和引用计数优先照顾未使用的对象，同档按更新时间降序；两次没写成的跳过。状态写在 kv，运行及写入照常留事件。后台分类注册了新运行类型。

现有页面与记忆 HTTP 编辑接口支持 asks，页面用 replaceAsks 显式替换；读取返回已保存问法，搜索可返回 matchedAsk 供界面提示。存储、接口和界面配合见 docs/v2/asks.md。公开集前 100 问全文 nDCG@10 70.79 → 70.79；合成集 24 条改写问题 26.05 → 65.27，标题对照不变，口径见 docs/v2/evaluation.md。

## 扩展的「标签页」页：整理标签页的界面（2026-12-05）

- **侧边栏**：导航第七格「标签页」（页面 id `tabs`，`chrome/src/sidepanel/TabsPanel.vue`）。上面是三条本地规则的按钮（带数）和「让助手整理」（可附一句话、能取消）；中间是方案（`TabsPlan.vue`：分组、收起、关掉三块，逐页勾选、组名和收起名就地改，固定 / 出声 / 当前默认不勾），应用后是结果和「撤销上一次」（`TabsOutcome.vue`）；下面是收起来的和最近关掉的（`TabsLibrary.vue`）。导航角标是待处理方案的数。
- **只在点「应用」时动标签页**：界面只发 `omem-tabs:` 消息（`use-tabs.ts`），apply 的 selection 由纯函数 `tabs-view.ts` 的 `buildSelection` 拼：亲自勾的保护项进 `explicitTabIds`，只带改过的名字。勾中的里有分组又没 `tabGroups` 权限时，「应用」的点击里先 `chrome.permissions.request`，拒绝了照样应用。
- **popup 和管理页**：popup 开关区最后一行“标签页 · N 个开着”（`popup/PopupTabs.vue`），有待处理方案时一个蓝点；管理页新分类「标签页」（`options/TabsSection.vue`）四项设置。
- **从哪读起**：接法表在 `chrome/docs/changes/tab-tidy/design.md`「界面」；e2e `chrome/e2e/tabs-ui.e2e.test.ts`，截图 `chrome/scripts/shots-tabs.mjs`；用户说明在文档站 `site/features/chrome.md` 第 8 节。

## 记忆查询只为记录的前十条记打开（2026-12-05）

- **统计口径**：`recall(query)` 返回的记忆仍最多二十条，只对写进检索记录的前十条记打开。第十一条起不再增加 `opened_other`，也不归到更早的检索；无查询的目录浏览仍逐条记打开。
- **从哪读起**：`src/agents/tools.ts` 的 `recall`；`test/search-log-recall.test.ts` 验证二十条正文、前十记录与打开、结果外计数为零，以及无查询浏览的打开记数。

## 成员读到正文也计入检索打开（2026-12-05）

- **打开统计**：`read_source` 在权限核对和群历史过滤后统一记打开。可读全部历史的群聊和借阅文档进入使用统计；请求区间全被挡时仍提前返回。
- **从哪读起**：`src/agents/tools.ts` 的 `read_source`；`test/search-log-source-read.test.ts` 覆盖三种群历史范围、借阅文档、最近匹配归属与未打开候选统计。

## 插件上报的网页（2026-12-05）

- **插件卡片**：`web/src/components/PluginTelemetry.vue` 在 设置 → 插件 的卡片正面常显一行上报状态（级别、域、范围、24 小时交出 / 失败 / 丢弃），内容级别带“含会话内容”标记；“上报设置”展开授权，每次改动整份 `PUT /api/plugins/:id/telemetry`。升到内容级、重新打开内容级或多勾类别时先 `confirmDialog`，再带 `confirmContent: true`；服务端仍返回 400 时把原因写在设置下面。信任弹窗的权限清单加了声明（`lib/telemetry.ts` 的 `declaredLine`）。
- **成员账号页**：`views/Account.vue` 读 `/api/me` 的 `telemetry`，列出插件、级别和内容类别；没有就不显示。
- **最近的错误**：`components/IncidentList.vue` 放在数据页服务状态（`ServiceHealth.vue`）下面，读 `/api/incidents`，按来源筛选、链到运行；403 时自己隐藏，服务状态和错误记录各自判断。
- **演示数据**：`scripts/doc-screens.ts` 加了虚构插件“示例运行监控”（进程内，授权概况级）和八条错误记录。

## SDK 把插件上报事件转成 OTLP（2026-12-05）

- **做了什么**：新增纯函数 `toOtlp` 与 `OTLP_ATTRIBUTES`，SDK 主入口和 `/server` 都导出。运行结束、工具调用成 span，日志与内容保留 AnyValue，服务采样按字段含义成 gauge 或 delta sum；未知类型成 log。
- **从哪读**：`packages/plugin-sdk/otlp.ts`；映射与属性表在 `docs/v2/plugins.md` 的“转成 OTLP/HTTP JSON”，用例在 `test/plugin-otlp.test.ts`。
- **内置导出**：`telemetryexport` 已实现，默认启用而上报授权默认关闭；密钥设置和动态地址由宿主提供，按现状在宿主进程运行。设置、格式和文件位置见同页“内置的运行数据导出 telemetryexport”。

## 记忆查询按最终返回补齐检索记录（2026-12-05）

- **记录时机**：`recall(query)` 完成权限、回放视图、目录、标签、主题、档案过滤和截断后写一行 `search_log`，仅保留实际返回前十条及原命中的分数和途径。筛完为空也记一行，无查询的目录浏览不计检索。
- **使用统计**：先记命中再记前十条已打开，记忆归到这次召回；第十一条起仍返回，不计结果外读取，无查询浏览继续逐条记打开；只用 recall 的回答进入记忆漏斗和首次命中表，旧记忆不再被列成从没搜到。查询使用 recall 的规范化结果，空间沿用该次查询范围。
- **从哪读起**：`src/agents/tools.ts` 的 recall；`test/search-log-recall.test.ts` 覆盖最终筛选、成员权限、前十排名、打开归属、空结果和失败隔离，假 ACP/MCP 覆盖引用回填与漏斗。

## 检索记录跟随调用者最终可见结果（2026-12-05）

- **记录时机**：从 `src/search/search.ts` 出口移到 `src/agents/tools.ts` 的 `search` 工具最终列表。成员能力过滤和 reader 补检索合并后，一次工具调用只记一行，隐藏的页面和记忆不进入 `search_log` 或 `search_seen`。
- **空间与排序**：记录实际返回前十条的顺序，空间数取主检索与 reader 补检索范围的并集。底层检索的运行诊断仍照常记录。
- **验证入口**：`test/search-log-members.test.ts` 覆盖权限过滤、reader 合并、返回条数限制和打开归属；`test/search-log.test.ts` 覆盖假 ACP/MCP 与记录失败隔离。

## 原件打开记录统一入口（2026-12-05）

- **打开归属**：`src/agents/tools.ts` 的 `read_source` 先生成借用群身份可见的正文，再经过唯一的 `recordSearchOpen` 调用。普通阅读和通过权限核对的借用身份阅读均在返回正文时记录，包含全部群历史、部分可见行和借阅文档。
- **沿用的边界**：请求区间全被历史起点挡住、重答和影子运行不记录。
- **验证入口**：`test/search-log-source-read.test.ts` 通过成员上下文验证四种借用身份阅读；`test/search-log.test.ts` 覆盖普通原件、页面、记忆打开与引用回填。

## 回答类检索记录、知识使用漏斗与未打开候选（2026-12-05）

- **记录**：`search_log` 记回答类检索前十结果、打开和引用，按运行内存归属；失败只警告，小时清理30天前明细。`search_seen` 保留各引用的首次命中，两张表为本机表；页面补首次写成时间，旧页以迁移时更新时间起算。
- **统计**：`GET /api/insights/search-funnel` 按可见空间返回页面、有效记忆、口径工作文件的漏斗与最多50条旧知识清单；成员期间使用只计自己的检索。本人专用 `search-misses` 返回未打开次数、占比、整轮数和候选，结果经 `reply_outcomes.task_id` 对上回扫任务；`reply_tasks.run_id` 是回扫运行。
- **摘要与界面**：早上“学到了什么”加配置时区的昨日未打开占比和旧页面未搜到数量，缺数据省略。数据页已有字段保留，新增漏斗和指标；旧知识清单与候选界面待接。
- **从哪读起**：`src/search/search-log.ts`；检索出口 `src/search/search.ts`，打开 `src/agents/tools.ts`，回答提取 `src/sources/cites.ts` / `src/agents/threads.ts`，收尾 `src/agents/runs.ts`，统计 `src/insights/search-funnel.ts`，摘要 `src/insights/learning-digest.ts`。做法和返回结构见 `docs/v2/learning-loop.md` 的 B。
- **验证**：`test/search-log.test.ts` 用假的 ACP/MCP 跑搜索、打开和引用；`test/search-log-insights.test.ts` 验口径、权限、六万次检索的耗时；`test/search-log-digest.test.ts` 验本地昨日边界。

## 整理标签页复用通用的受限运行参数（2026-12-05）

- **运行**：`src/remote/browser-tabs-plan.ts` 的 `runTabPlan` 用 `investigationTools: ["submit_tab_plan"]` 限定工具。`src/agents/runner.ts` 删除按整理角色名清空工具的分支，通用入口同时按只读处理，禁用浏览器资料目录、桌面工具和完全访问。
- **MCP**：保留整理角色不挂额外 MCP 的条件；本人给这个角色配置只读 MCP 时仍不挂载。必交工具沿用角色声明，方案接口、通道和共用契约不变。
- **验证入口**：`test/browser-tabs-plan.test.ts` 覆盖追加工具、完全访问和只读 MCP 配置下的限制，并用假 ACP 交方案；`test/prompt-budget.test.ts` 传相同的受限工具清单。

## 整理标签页：omem 这边的角色、接口和两个工具（2026-12-05）

- **做了什么**：`docs/v2/browser-extension.md` 第十节的第一步。扩展把全部标签页的清单交给 omem 出方案，或助手在对话里看清单、把方案放进侧边栏；只有本人在扩展里点应用才动标签页。扩展后台和界面还没做。
- **接口**：`POST /api/browser/tabs/plan`、`GET /api/browser/tabs/plan/:runId`，只给本人（`src/remote/browser-tabs-plan.ts`）。运行类型 `tab-plan`，排在 `tab-plan:<本人>` 队列，新请求取消旧的；审计 `browser.tabs.plan` 只记数量。
- **角色**：`tab-organizer`（`roles/tab-organizer.md`，“对话与代答”一组，用 `quickRoleAI` 选的便宜 AI），工具只有 `submit_tab_plan`、不挂额外 MCP。宿主把本人最近活动的 20 条进行中事项标题放进任务；方案由 `tabPlanProblems` 核对，两次不过以失败结束。
- **通道和工具**：能力 `bridge-v1:tabs`，任务 `tabs-overview`（结果上限 4 MB）和 `tabs-propose`（150 秒）。工具 `browser_tabs_overview` / `browser_tabs_propose`（分组 `browser`，`src/remote/browser-tabs-tools.ts`）只给本人对话里的主助手，配对设备不给；提议前要本轮看过同一台浏览器的清单，审计 `browser.tabs.propose` 只记数量。
- **测试**：`test/browser-tabs-plan.test.ts`、`test/browser-tabs-tools.test.ts`；`test/prompt-budget.test.ts` 加了新角色。

## 插件上报补齐指标敏感键与错误代码的回归（2026-12-05）

- **覆盖**：三级遮盖用例在 metrics 中加入带标记的 token、错误 code 和数值指标。所有级别都检查无密钥标记，错误事件的 code 原样保留；内容级工具参数中的 code 和 otp 继续遮盖。
- **从哪读**：`test/plugin-telemetry.test.ts` 的 `clips and redacts` 参数化用例，验收见 `docs/v2/acceptance.md` 的“字段与密钥”。

## 插件上报复用密钥集合与遮盖正则（2026-12-05）

- **变化**：开启上报后不再每条事件读 secrets 目录、解密全部连接。密钥集合与正则按 App 缓存 5 秒，事件仍逐条清洗；已知密钥按长度优先合成正则，一次匹配完成遮盖。
- **更新**：连接保存、刷新、删除和配置写盘使对应数据目录的缓存失效。直接改文件或环境变量由 TTL 更新，无额外定时器。
- **从哪读**：`src/plugins/telemetry-redact.ts`、`src/core/secret-revision.ts`、`src/auth/vault.ts`、`src/core/config.ts`。回归在 `test/plugin-telemetry-cache.test.ts`，用 100 个连接与 8 个文件验证连续 500 条事件只扫描一次，并覆盖到期和写入失效。

## 插件接收运行数据、内容和统一错误（2026-12-05）

- **能力**：新增 `api.telemetry`，按指标、概况、内容三级裁剪。运行状态、工具、上下文用量、排队、切换、错误、服务状态、审计、通知和提问都有统一入口；内容和成员运行也已接入。
- **授权**：`permissions.telemetry` 声明，`plugins.telemetry` 独立授权；旧六种事件继续用 `eventSpaces`。内容升级或扩类要确认，声明变宽要求信任复核；永久信任保留，但关闭上报授权并提醒。
- **投递**：持久事件沿用现有队列，支持无空间、无实体；尽力事件每订阅缓冲 5,000 条，批量投递、超时不并发，丢弃用下一批首条报告。隔离插件通过 IPC 收同一批。
- **错误**：本机 `incidents` 按 10 分钟窗口合并，保留 30 天、最多 20,000 行；保留原日志和通知，默认进程退出行为不变。服务设置查看者可读错误列表。
- **接口与口径**：插件列表给声明、授权、有效范围和内存计数；本人 PUT 独立授权，成员账号接口只给名字、级别、类别。上下文快照不冒充计费用量；工具标题只在内容级给。网页、OTLP 转换和示例插件另做。
- **从哪读**：`docs/v2/plugin-telemetry.md` 有最终字段表和边界；代码从 `src/core/incidents.ts`、`src/plugins/telemetry.ts`、`telemetry-runs.ts`、`telemetry-schema.ts`、`src/plugins/http.ts` 和 `packages/plugin-sdk/telemetry.ts` 读起。测试为 `test/plugin-telemetry*.test.ts`、`test/incidents.test.ts`，并回归原插件事件。

## 登录检查要求先验证账号时给出链接（2026-12-05）

- **现象**：在设置里重新登录 Antigravity 后仍显示没登录，下面只有半截 JSON 和一段链接。登录其实成功了，是 Google 的使用资格检查要求先在浏览器里验证账号，`agy -p /usage` 一直失败；原来只截输出最后 300 字，把原因截掉了。
- **现在**：`checkFailure`（`src/agents/accounts.ts`）取 JSON 回复的 `error` 字段，输出里的 https 链接单独存为 `verifyUrl`。“这台机器的登录”和“我的 AI 账号”显示提示、原因和可点的完整链接，处理完点“检查”；登录结束后的检查第一次发现时发通知（成员的发到他私聊）。成员卡片没登录时也能点“检查”。
- **测试**：`test/machine-login.test.ts` 的“a check that wants a link opened first”。

## 以前写的工作文件也核查一遍；核查批次放大、可以并排跑（2026-12-05）

- **工作文件**：上线时已有的工作文件每份一条线索（`distill_leads.kind = file`，kv `distill_file_leads_at` 记一次），新角色 `file-scout`（运行 `file-scout`）逐份对照现在的材料看过时没有、里面该留到口径条目、页面、记忆、技能的留了没有，带草稿提名，一份可以提几条；没什么要留的交 `settle_leads` 的新结论 `nothing`。之后新写的工作文件由写它的运行负责，不再排。
- **批次**：两种核查写在 `SCOUTS`：口径线索每批 20 条、工作文件每批 8 份，各每天最多 60 批，同时最多 3 个（AI 没有名额时不排）。
- **失败重来**：运行失败或取消时线索回到队列，不算“没结论”（新列 `failures`），失败 5 次才放下；运行完了却没给结论的仍是两次放下。给常报错但额度足的 AI 用。
- **整理能提名**：ingest 的工具去掉一个月只调用过一次的 `forget`，加上 `nominate_distill`，工具数仍在 30 个以内，全部直接列出。
- **测试**：`test/distill.test.ts` 的“核查以前写的工作文件”；`test/prompt-budget.test.ts` 重测了 ingest 和新角色。
