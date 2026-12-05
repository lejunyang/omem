---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-12-05
---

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

- **改了什么**：`/agy neon <链接> 任务` 以前把“neon <链接>”整段当模型名，回“找不到模型”；`/gemini-4-neon …` 被当成 `/gemini` 加模型“-4-neon …”。现在只有第一行里中文和链接之前的词能当模型，取其中能对上模型的最长一段，强度可以跟在后面，剩下的是任务；都对不上时照旧报“找不到模型”（英文任务照旧写在下一行）。后端名后面紧跟 `-`、`_`、`.` 时不算这个后端；整串模型 id、显示名或换了顺序的词（`gemini-neon-4`）都能找到模型和它的后端。
- **命令页**：设置 → 系统 → 命令（`GET /api/commands`，谁都能看）列出内置命令、各后端的命令名、别名和模型、AI 组、私聊指令；可加删后端别名。新增“我的命令” `commands.shortcuts`（`{ name, text, description? }`，设置区域 ai）：`/名字 后面的话` 在 `receive` 里先换成 `text 后面的话`，只展开一次，访客、旁听、卡片回答和材料不展开；保存时 `validateCommandNames` 和命令、后端、组名查重。
- **从哪读起**：`src/agents/ai-spec.ts` 的 `argumentsOf`、`modelOwner`、`sameWords`；`src/agents/commands.ts` 的 `expandShortcut`、`builtinCommands`；`web/src/views/settings/Commands.vue`；`test/ai-spec.test.ts`。

## 记忆也记团队的经验（2026-12-05）

- **改了什么**：“怎么写记忆”的第一问从“这和本人有关吗”改成“这对本人或这个团队以后有用吗”。本人的事照旧；群里同事之间问出来、查出来的结论（原因和机制、系统的行为与限制、谁负责什么、踩过的坑怎么绕），和本人无关也记，记在材料所在的空间。公共通知、一次性的进度、某一张工单的经过、闲聊仍然不记。
- **从哪读起**：`roles/_common.md` 的“怎么写记忆”（`skills/omem/references/memory.md` 里是同一段），`roles/ingest.md` 第 2 步，`roles/memory-reviewer.md`（“和本人无关”不再是撤回的理由）。写入前的确定性检查 `src/memory/quality.ts` 没动。
- **没验**：没有用真实模型跑过；上线后看团队空间里新记忆的数量和复核的撤回比例。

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

## 谁有上下文谁提名，提名带草稿；口径线索先核查（2026-12-04）

- **现象**：12-03 一天进来 670 条数据口径提名：回扫记下的每条查数记录、整理读到的每条定义都被宿主自动变成一条提名，只有一句话，写作角色得从头调查，否掉的近一半。回扫提的案例、经验也只有一句结论加几条运行，写作要重读对话。
- **提名带草稿**：`nominate_distill` 多了 `target`（要改的工作文件、页面、记忆或技能，宿主核对存在、可读，提名写进它所在的空间）和必填的 `detail`（草稿），多一类 `file`（工作文件）。已有口径条目的对象不填 `target` 会被拒，返回那份条目的 `src:`。同一份东西已有待写提名时，后来的草稿和依据并进去。
- **谁都能提**：主助手的工具多了 `group:distill`。回答时用到的页面、条目、工作文件、记忆或技能缺了东西或过时了，就提名（来源 `run`，一次运行最多 5 条），说明在 `_common.md` 的“发现缺的或过时的就提名”（回扫和核查不带这一节）。回扫只在一件确认或纠正了条目里没有的口径时才提 data，`queries` 只是记录。
- **口径线索核查**：整理的 `definition` 结果、改动前回扫记下的查数记录写进新表 `distill_leads`，由新角色 `distill-scout`（运行 `distill-scout`，归“日常整理”类，AI 单独设）每批 12 条、每天最多 16 批核查：对照已有条目，读那次运行和原文深查，值得写的带草稿提名（`leads`），其余用新工具 `settle_leads` 交 covered / not_definition / unclear。没给结论的再等一次，两次都没有就放下。第一次巡检时，宿主以前逐条做的、还没进批的数据提名删掉，退回线索。
- **写作复核**：写作任务里每条提名带“要改的”和“提名的一方写的草稿”，说明改成复核草稿、对照依据和目标现在的内容定稿，不从头调查。多一个“工作文件”批次。
- **看得到**：“学到了什么”多一行核查了多少条线索、各是什么结论、还剩多少；存量“以前的查数记录”开始后显示的是待核查的线索数。
- **测试**：`test/distill.test.ts` 的“查数记录和整理读到的定义先进核查线索…”“核查没给结论的线索再等一次…”“日常运行发现缺的或过时的就提名”；`test/prompt-budget.test.ts` 重测了主助手、回扫和新角色。

## 原件目录树按目录列出工作文件（2026-12-04）

- **现象**：`work/数据/口径/<系统>/<对象>.md`、`work/数据/查数/…`、`work/weekly/…` 这些放在目录里的工作文件，在原件页左侧目录树里只挂在“工作文件 → 某月”下，找不到“数据 → 口径”这样的目录；只有 `work/关注/…` 有自己的目录链。
- **改法**：`src/sources/catalog.ts` 里路径带目录的工作文件挂成 `kind:work` → `work-dir:<a>` → `work-dir:<a/b>` → 文件；目录排在月份前面，目录里的文件按文件名排。直接在 `work/` 下的仍按月份放；`work/关注/…` 照旧是顶层的 `work-dir:关注`。目录节点和别的目录一样能设关注程度、计数。
- **过程记录**：`数据/查数/` 等过程记录定为“忽略”，网页的目录树把它们收在“已忽略”里，那里按同样的目录层级排；给 Agent 的目录树（`list_sources`）照常列出。
- **旧的目录定级**：以前设在 `kind:work:<月>` 上的关注程度不再管到已移进目录的文件。
- **测试**：`test/source-catalog.test.ts` 的 “files work files by their folders under 工作文件…”。

## 确认交办时推送不再卡住服务（2026-12-04）

- **现象**：确认编码交办（`POST /api/runs/:id/apply`）时，日志里事件循环卡了 22 秒：`git fetch` 11.6 秒、`git push` 10.6 秒，期间别的请求、工具调用和定时任务都在等。
- **改法**：`code-branch.ts` 的 `pushWorkBranch` 改用 `fetchBranchAsync` 和 `gitAsync`（push 超时 5 分钟），中间的本地检查照旧同步。`confirmBranchRun`、`deliverBranchWork`、`applyCodeRun` 随之变成异步，调用处（HTTP、`apply_code_run` 等工具、CI 修好后自动确认、评审链自动确认、续一轮前先应用）都改成等待。
- **并发**：同一个交办同一时间只允许一次确认或推送（`onePush`），第二次得到 409“正在推送”；确认在推送完之后、交还工作区之前再看一次，有一轮编码在推送期间排上或开始了，就报已推送的分支、先不确认。
- **测试**：`test/code-confirm-some.test.ts` 的 “refuses a second confirmation while the first is still pushing”，相关测试改成等待结果。

## 连接平台时网络失败：重试一次、说清原因、回到账号页；账号页平台一栏默认收起（2026-12-04）

- **现象**：成员在账号页连 GitHub，授权完回到 omem 显示 `fetch failed`，而且跳到了登录页。日志只有 `登录失败（connect-github）：fetch failed`；事后从这台机器连 github.com，TLS 握手要 2–4 秒，换 token 的请求能通。
- **重试**：`authFetch`（`src/auth/providers.ts`，换 token、续期、连接的 API 调用都走它）遇到连接没建起来的失败（`ECONNREFUSED`、`UND_ERR_CONNECT_TIMEOUT`、`ENOTFOUND`、`EAI_AGAIN`、主机或网络不可达），且请求体能重发（空、字符串、`URLSearchParams`），隔一秒重发一次；请求已发出去的失败不重发，POST 也不会发两遍。
- **报错**：网络失败改成“连不上 <主机>（<错误码> <原因>）……”，不再是 undici 的 `fetch failed`。
- **回到哪**：回调先按 `auth_states.purpose` 看是谁发起的，`connect`、`bind` 失败回 `/account?error=`，登录失败仍回 `/login`。
- **账号页**：“已连接的应用”每个平台一栏默认收起（`provOpen`，飞书缺权限跳来时自动展开），标题旁标“未连接 / 已连接 / 需要重新授权”，收起时一行写“已打开 M / N 项权限 · 定时同步 K 项”和最近一次错误；收起时点“连接”：没选过功能或要填 key 的先展开，选过的直接去授权。
- **测试**：`test/connections.test.ts` 的 “connects a feature…”：第一次连接失败、第二次成功仍连上，假接口调了两次；一直连不上时回 `#/account?error=连不上 …（ECONNREFUSED…`。

## 插件重新加载不再卡住服务 20 秒（2026-12-04）

- **现象**：开发中的插件带几百个技能时，每次改动重新加载，服务的事件循环卡 17–21 秒，日志里是一串 `git log _skills/<名>/…`。
- **原因**：`seedSkills` 对资料库里和插件不一样的技能，逐个文件查 Git 历史，看是不是 omem 当初写进去的样子（`canUpdateSeededSkill`）；几十个改过的技能、几千个文件，每次重载都全查一遍。
- **改法**：查下来不能刷新的技能按两边文件内容的摘要记在 `kv` 的 `plugin_skills_kept:<插件>`；下次重载两边都没变就跳过，任何一边的文件变了才再查 Git。判定结果不变：改过的副本照旧保留，改回 omem 写的样子后照旧跟上插件新版。
- **账号页**：凭据“供给 N 项”展开后，命令带上子命令（`git push`），不再把只登记 git 远端子命令的登录显示成五个 `git`。
- **测试**：`test/plugins.test.ts` 的 “refreshes seeded tutor skills…”，`test/credential-git.test.ts`。

## 旧规则卡片续办按现行 AI 选择（2026-12-04）

- **现象**：规则发出的旧卡片被点击后，续办复制旧运行的模型和强度。规则已经取消 AI 指定、后端也移除旧模型时，运行在启动校验时报错。
- **AI 选择**：`resumeAgentFromCard` 按规则当前的同档案、同静默方式动作取 `ruleAI` 的 execution；交接按原档案匹配。规则删除、动作不再匹配或没有 ai 时不带旧 execution。完全访问只收不放：旧运行带了、现行动作也打开时才保留，本人在规则里关掉或删掉规则后，旧卡续办不再带完全访问；现行动作新开的完全访问不追加到旧运行上。
- **失效模型**：`resumeExecution` 与 `validateExecution` 共用检测结果和模型匹配。续办发现模型已移除时去掉 model 和 effort，保留后端并写一条 status 原因。可用的本人指定原样保留，其他入口仍严格校验。
- **任务原话**：现行规则 description 与动作 task 放在前面，历史任务保留为事件和办理背景，明确旧规则要求及 AI 指定作废。原来的回复方式和草稿沿用，卡片选择与 read_run 续接提示保留；没有现行动作时保留原任务。
- **验证**：`test/card-agent-resume.test.ts` 覆盖上述路径、当前 AI 字段顺序、删除规则、静默交接与完全访问的收回。真实旧卡需要合入重启后点击验证。回答提问、自设唤醒和长任务续轮仍使用各自的旧输入复制路径。

## 凭据登录可以在账号页问人；插件可以给成员的 git 登录代码主机（2026-12-04）

- **来由**：成员的 git 要用自己的身份推送公司代码主机。那边的 SSH 公钥只能在网页上添加，原来的 `show({ url, code })` 只能给链接，没法在页面上给成员一段公钥让他复制、再等他确认。同日稍晚：那台代码主机收紧了个人访问令牌，插件只留 SSH 密钥一种方式；宿主的填写框（含密码框）作为通用能力保留。
- **SDK**：`show(step)` 加 `text`（公钥这类要复制的内容）和 `input`（`CredentialPrompt`：一行文字、密码框或 1–8 个选项）。带 `input` 时 `show` 返回 `Promise<string>`；不带时和以前一样，旧插件不用改。
- **宿主**：
  - **谁能答**：答案经 `POST /api/credentials/:kind/login/input` 提交，只认这个人自己的网页会话（`auth.via` 为 session 或 local），每题只收一次。登录结束（11 分钟、取消、退出）或下一步替换时失效。
  - **存在哪**：答案只交给插件的 `show`，不写库、日志、审计、运行事件、`asks` 和飞书。
  - **飞书**：带 `text` 或 `input` 的步骤，私聊只发账号页链接。
  - **账号页**：`CredentialList.vue` 在登录中的那一行显示要复制的文字、选项按钮或输入框。
- **git**：`command-gate.ts` 加 `remoteOnlyGit`。插件只登记 git 的远端子命令（clone、fetch、pull、push、ls-remote，不带 judge）时，垫片里本地 git 照旧当场运行；登记整个 git 或带 judge 时仍全部经宿主。远端调用照旧走执行器（只读挂 git 登录文件，本人的照样有 git-ssh-proxy）和操作规则，不加审批。
- **测试**：`test/credential-input.test.ts`、`test/credential-git.test.ts`。

## 成员运行里 aad 报“no backend provides”；read_item 太长读不进来（2026-12-04）

- **来由**：成员用自己的 TraeX 账号让助手登测试账号复现，`aad probe` 和 `aad omem-browser open` 的远程登记都报 `osdk-shim: no backend provides aad`，助手回答“需要恢复桌面与浏览器控制”；本人追问时用的是本人自己的运行，所以显得又正常了。12-03 之前成员的 aad 能用。
- **原因**：沙箱里的 aad 经桌面执行器运行，`command-executor.ts` 的 `program("aad")` 在 `toolCommand("aad")` 返回裸名 `aad` 时按服务的 PATH 找，先找到 `~/.local/share/osdk/shims/aad`（链到 osdk-shim）。shim 在宿主上能用（所以 `pathWorks` 为真），在执行器里看不到 osdk 的状态，只会报 no backend provides。
- **改法**：`core/tools.ts` 新增 `isOsdkShim`、`toolFile`（裸名时沿 PATH 跳过 shim，找不到再用 osdk 安装目录）；`program()` 对 aad 用 `toolFile`，其他命令沿 PATH 找时同样跳过 shim。
- **read_item**：一件事项有 118 条时间线、28 条流程日志，结果 9.6 万字，Claude Code 拒收（超出单次工具结果上限）。时间线只给最近 40 条，多的给 `earlierEvents: { count, before }`，用 `events_before` 往前翻；流程日志只给最近 15 条（`earlierLog` 是没列出的条数）。`skills/omem/references/items.md`、`flows.md` 同步。
- 测试：`test/tool-file.test.ts`、`test/read-item-timeline.test.ts`。

## 每天早上一条“学到了什么”；写作批次各类轮流排（2026-12-04）

- **来由**：本人想每天知道 omem 自己学到了什么、改了什么。技能、规则这类改动原本各有一条通知，回扫写成的、记忆、Wiki、评测题没有。用线上数据预览时还看到：过去一天写成的 105 条全是数据口径，知识点、经验、案例从 12-03 早上起一批都没排上。
- **汇总**（`src/insights/learning-digest.ts`，定时任务 `learning-digest`，每天 09:20）：从上一条（kv `learning_digest_at`）以来的回扫、补扫、提名和写成（查法、经验、案例、知识点列几条带结果链接，数据口径只给条数），还在等写的各类数量，行为改动（取 `behavior-change` 询问的标题和最后一句“以前 → 现在”，链到 `#/ui/<id>`），新写和被替换的记忆、业务空间里新的经验，新写和改过的 Wiki 页，新收的评测题，等本人决定的提名。每段最多几行，后面链到进化页、数据页、Wiki、评测集。没有变化不发，`plain`，普通优先级。
- **轮流排**（`src/wiki/distill.ts` 的 `nextBatch`）：原来每次挑提名最多的一类，数据口径一天新增两三百条，每天 8 批全给了它。现在先排同一空间里最久没写过的那一类，同样久的再看多少。
- 测试：`test/learning-digest.test.ts`、`test/distill.test.ts`。

## 补提名不再被回扫挤掉；重新补扫的件只补没提过的类别（2026-12-04）

- **来由**：本人 12-03 开了“以前回扫过的件补提名”，到 12-04 一批都没排。补提名只在回扫没有回答要扫时才排，而回扫在跑一个从 11-08 起的大任务，每天又有几百条新回答进来，总有回答在等。
- **改法**（`src/agents/outcome-review.ts`）：上一批是回扫时，补提名在当天份额（6 批）内先排一批，两者轮流；当天回扫额度用完后也照排补提名。
- **只补没提过的类别**（`src/wiki/distill.ts`）：查法这一类是后加的，已提名过的件放回补扫后，补扫说明里写出这件以前提名过哪几类；`nominate` 对补扫来源拒绝同一件、同一类、别的运行提过的提名（409），同一次运行里仍可替换自己刚提的。
- 测试：`test/distill.test.ts`。

## 收题默认只收这件事的几轮；查法提名不再因来自私聊留给本人；复盘知道哪些已收（2026-12-04）

- **来由**：把一段四轮排查收成题时，同一个群两个半小时后问的另一件事也被划进来，默认收出 6 轮。复盘时 Agent 也把后两轮算进去，最后还建议收一道已经收过的题。
- **默认范围**（`src/evals/turns.ts`）：可选范围仍是 6 小时内的同一段；不传起止时只取选中这轮前后停顿不超过 1 小时的连续几轮。预览列出可选范围的全部轮次，多给 `suggested`（默认的起止）；收题弹窗的第一个选项改叫“这件事 N 轮”，范围外的标“不收”，“选起止”从默认范围开始。复盘对话不传起止时同样只取这几轮。
- **`collect_eval_case`** 加 `from` / `to`（运行 id），复盘里也能改范围。复盘的上下文多一节“已在评测集里”，列出含这些轮次的题。
- **查法提名**（`src/wiki/distill.ts`）：去掉“来自个人空间、私聊或有成员读不到的空间就留给本人”的判断，查法直接进写作批次。技能里只写入口、参数和要看的信号，不抄原始输出、凭据或私人标识（`roles/wiki-writer.md` 原有要求）。
- 测试：`test/evals.test.ts`、`test/conversation-review.test.ts`、`test/distill.test.ts`。

## 收题和重答时，提问之后改过的 Wiki 页面按当时的版本给（2026-12-04）

- **来由**：把一段四轮的排查收成整段题时，其中一页案例在第 4 轮之后刚并入这次的结论。收题冻结的是现在的版本，只记了一条“提问之后改过”；重答时直接读这页，拿到的也是最新版（带一句“可能包含提问之后的信息”）。两条路都等于把答案给了重答的 Agent。
- **改法**：`wiki/store.ts` 新增 `pageAsOf`，从数据目录的 Git 历史里取提问时刻之前最后一次提交的版本。`evals/cases.ts` 的 `freezePage` 遇到提问之后改过的页面先取这个版本（`hash` 记 `git:<提交>`，不再记“材料不全”），历史里没有的才照旧冻结现在的版本；`read_page` 在重答里遇到同样的页面也先给提问时的版本。
- 测试：`test/wiki-page-asof.test.ts`。

## 多轮问答查得不好时：整段收题、复盘对话、查法进技能、命令录全（2026-12-04）

- **来由**：一段四轮的排查（问某个功能按钮为什么不能点），第一轮把查询超时当成没有日志、回头要时间；第二轮查到权限过滤就建议转交；第三轮只说“被权限系统拒绝”；以前查同一机制的记忆放在个人空间、按另一个症状写，没被找到。本人在最后一轮点“收进评测集”只收了这一轮；第三轮真正查到封禁的命令一条也没录下（`bash -lc` 重读 `~/.profile`，osdk 把真实目录插到垫片前面）。
- **整段收题**（`src/evals/turns.ts`、`cases.ts`、`run.ts`）：从任一结束的轮次向两边找同段问答（同一会话、本人的、同空间，相邻间隔不超过 6 小时；唤醒、协调、前台回应、被并进别轮的跳过不断开），`scope: session | turn` 和 `from` / `to`；每轮存提问人、原话、原回答全文、反馈、用时，`questionOf` 不再把同事标成“本人”、前文不再截到 1500 字。重答按轮喂原话，每轮后 `eval-judge` 判是否已得出参考结论（`已查到` / `未查到`），到了就停；`eval_results` 加 `turns`、`resolved_at`、`resolution_checked`，汇总有查到率和平均第几轮。收题时带参考答案会判一次原问答第几轮查到（`original.resolvedAt`）。
- **命令录全**：`command-gate-watch.ts` 比对 `execute` 工具事件和拦截请求，发现绕过记运行状态、同原因每天提醒一次（`command-gate-bypass`），`omem diag` 用 bash、zsh 的 `-lc` 检查解析；新命令 `omem setup shell-gate`（`src/agents/shell-gate.ts`）在 bash 实际读的登录文件、`.bashrc`、`.zlogin`、`.zshrc` 末尾写带标记的一段，只在设了 `OMEM_COMMAND_GATE` 时把垫片放到 PATH 最前，重复运行原地更新，`--check` / `--remove`。命令写出的文件随录像保存（`tape-files.ts`），重答还原到本配置的临时目录。
- **插件声明重放**（`packages/plugin-sdk/credential.ts` 的 `replay`）：`ignoreOptions` 只用于和录像比对；`live: [{ match, days }]` 让命中 `readOnly` 的命令在提问后若干天内实时重查（`src/evals/live-command.ts`，一次评测内同参数共用结果，不借登录、不用已有审批、不发卡），结果标“实时查询”。具体命令的规则写在私有插件里。
- **查法提名**（`src/wiki/distill.ts`）：`kind: method`，`refs` 必须带可读的 `run:`；查法单独成批，`wiki-writer` 只在这批拿到 `save_skill`（不能改挂载、录制），补进领域技能的“现象 → 怎么查”表，结果 `skill:<名>`。查法不论来自哪个空间或私聊都直接进写作批次：技能里只写入口、参数和要看的信号，不抄原始输出、凭据或私人标识（`roles/wiki-writer.md`）。
- **按调用写案例**：`read_run` 本人可见编号调用目录（`src/agents/run-calls.ts`：录像在前，录像没看到的事件调用排在后面并标“记录的输出”），`calls_from` 续列、`call` + `call_offset` 读全文，参数名 `run`（旧 `run_id` 仍可用）。规划和写作角色都拿到它；`wiki-writing` 的案例模板改成每步写入口和要看的值，“交给谁”只在写明排除了什么之后写；`_common.md` 和 `memory.md` 的经验写法改成按机制写、放业务空间、不以“交给某某值班”收尾。
- **复盘这段对话**（`src/agents/conversation-review.ts`）：`POST /api/conversations/:id/review`（只给本人）或飞书 `/复盘` 开一段复盘会话，划段和收题共用 `caseQuestions`；每轮上下文附原问答的调用、被拒、召回、建议的技能和当时已有却没用上的知识（上限约 24000 字，超了给目录）；内置技能 `conversation-review` 写做法；新工具 `collect_eval_case`；复盘会话可用 `nominate_distill`（来源 review，引用 `conv:`）。
- 测试：`test/evals.test.ts`、`test/command-replay.test.ts`、`test/shell-gate.test.ts`、`test/distill.test.ts`、`test/read-run-steps.test.ts`、`test/conversation-review.test.ts`；`test/prompt-budget.test.ts` 按合并后重量了 assistant、coder、eval-judge、ingest、triager。

## 编码排队太久时换模型接着做，别的后端上的同名模型算同一档（2026-12-04）

- **来由**：一轮编码指定 traex · example-model-a · high，排队第 190 位等了 300 秒，换后端链里没有别的，这一轮停下，提示“不会降档去用更弱的模型”。档位组里 traex 的成员没写模型（落到 profile 默认的 example-model-a），example-model-a 不在任何档位，`codingCandidateFloor` 的最低档是 -1，除了原模型什么都不算“确认不低于”；档位以下的候选（`spare`）又只在额度用完时放进链。
- **同名模型**：`code-recovery.ts` 的 `sameModel` 在后端不同时按模型名比（小写，去掉空格、下划线、连字符），`codingTierRank` 和 `codingCandidateFloor` 都用它。“GPT 6.1 Sol”和“example-model-a”同档；Codex 上的 example-model-a 接得住 TraeX 上的 example-model-a，不算降档。
- **排队太久也换**：`runner.ts` 链里最后一个因 `isRetryableAgentError`（排队、限流）离开时，`codeOnQuota = switch` 同样 `takeSpare("busy")`；`failover.belowFloor` 从布尔改成 `"quota" | "busy"`，`code.ts` 据此让 `noteCodeSwitched` 写“AI 后端排不上，已换成 X 接着做”（`busy:switched` 一组）。`wait` / `stop` 时排队太久仍停下，`why("busy")` 按设置说明。
- 设置项标签改为“编码时 AI 额度用完或排不上”，各档提示写明排队时的做法。
- 测试：`test/code-quota-resume.test.ts` 加两例；`test/queue-policy.test.ts` 的 cheap 假后端改用自己的模型名（原来与 standard 里的 shallow 同名 m1，现在会被认成同一模型）。

## 飞书里转个不停的思考气泡、编码卡片和进度卡片的写法（2026-12-04）

- **来由**：一个群里出现几个一直显示“Working”的思考气泡；一次只读分支评审的卡片标题是“编码交办”，被当成直接改代码；多 Agent 工作话题里的“进度 ·”卡片写着“第 6 轮 assistant：失败”。
- **撤回的气泡**：一轮以 `stay_quiet` 结束时 `lark-cot.ts` 只 DELETE 消息，飞书仍把没结束的气泡显示成进行中。现在先 `message_cot/complete`（reason error）再撤回。
- **重启留下的气泡**：气泡状态只在内存里，重启后没人结束它（12-03 有 15 个）。已发出未结束的记在 `kv.lark_cot_open`（`rememberOpen` / `forgetOpen`），`lark-bot.ts` 启动时 `closeStaleBubbles` 逐个 complete。
- **交办后的主助手一轮**：`lark-agent-cot.ts` 对 `handoff.kind = code-tasks` 的 ask（编码 Agent 有提问、修改项等助手处理）和唤醒一样 `defer`，结束有话说才整段发；气泡标题分别写“回答编码 Agent 的提问”“处理编码交办里的修改项”“看编码交办的结果”。
- **编码卡片**（`lark-code-progress.ts` 的 `snapshot`）：标题 `编码 · <根运行标题>` / `分支评审 · …`；首行粗体状态，推送、应用、放弃后用 `landedText`（读根运行的 `appliedAt`、`pushed`、`discardedAt`、`settled`），`checkpointOf` 带上它，ROWS 多查 `landed`，推送后卡片会更新（以前停在“完成，等你确认推送”）；`checkLines` 改成一行“检查通过，用时… · 改了 N 个文件，+x −y”，命令不再贴出；运行 id 和“最多自动推进到第 N 轮”去掉，页脚是网页链接和交办标识（找回丢失卡片靠它）；别人分支的评审结束写“评审完成：意见给作者”，不出“编码说明”，评审结论译成中文。
- **多 Agent 进度卡**（`lark-work-progress.ts`）：各次分派按任务首行列出（`assistant` 不再显示），状态分完成、已停、被服务重启打断、失败；最后一次因重启失败时不说“主助手的说明在下面”。
- **编码助手停在“是否按这个规划执行”**：12-03 一个助手只写了计划就结束，0 个提交，T14、T20 拖到下一轮（多花约 40 分钟）。`code-helpers.ts` 的 `runHelper` 留住会话（`persistSession`），自己的项还在 `coding` 时在同一会话再给最多两轮（每轮要有进展），结束后清理会话；`HELPER_BRIEF` 写明没人回答确认。
- **复看选到停用的后端**：`reviewPickAllowed` 现在排除 `excluded` 的后端（本人停用、额度用完等）。12-03 两次复看都因为记下的 codex（已停用）报“模型不在检测结果中”没做成。
- 测试：`test/lark-cot.test.ts`、`test/lark-code-progress.test.ts`、`test/code-loop.test.ts`（`FAKE_HELPER_ASKS`）。

## 命令失败的原因：从证实过的报告里学，攒够了提议改插件的规则（2026-12-04）

- 新模块 `src/agents/command-learning.ts`，三张新表：`command_trouble_reports`（待证实，一天）、`learned_command_troubles`（例子，`unique(plugin, program, kind, pattern)`，带 hits / misses / disabled / covered_at / proposal_id）、`command_trouble_proposals`。
- 记：`reportCredentialTrouble` 在插件没意见时、`hostLogin` 对没登录 / 过期，调 `rememberReport`；关键输出取 `why` 里原样出现在输出中的片段（`decisiveExcerpt`），`normalizeOutput` 把链接、数字、hex id、UUID、带数字或路径符号的引号值换成占位；去掉占位和通用词后不到 12 个字（汉字算 2）的不记。
- 证实：`credentialOutcome` 成功时 `commandSucceeded`（没权限：另一份登录，或同一份登录十分钟后；没登录 / 过期：同一份登录可用、隔一分钟以上）；失败时 `commandFailedElsewhere` 作废别的登录同样失败的没权限报告。不归插件的命令由垫片在 `watchOk` 时连成功也上报（`/api/command-gate` 回 `watchOk`，`commandFailed` 改成 async，退出码 0 只用来证实）。访客的运行（`runs.kind = 'guest'`）不算。
- 用：`credentialOutcome` 在插件 `outcome` 没意见后、声明的 outcomes 前 `learnedTrouble`（只看退出码非 0）；`commandFailed` 失败时也查，命中走 `hostLogin(..., learned)`。命中写运行事件“按学到的例子认出：…”，`[omem]` 一行告诉 Agent 不用报告，申请链接按 `apply_prefix` 取新输出里的。学到的没权限三十分钟内在别的登录上也认出两次 → 停用。
- 本人：`GET /api/command-troubles/learned?plugin=|host=1`、`DELETE /api/command-troubles/learned/:id`（owner）；网页 `LearnedTroubles.vue` 放在插件卡片详情和 设置 → 安全（`?card=learned-troubles`）。删除是墓碑，一天后新证据才能重学。
- 提议：同一插件三个以上没停用、插件代码还认不出、没被提议过的例子 → 一个 ask（`command-trouble-learned`）；插件目录在不是数据目录的 Git 仓库里时同意就 `queueCodeWork`（没有对应空间时建 `plugin-<id>` 仓库空间），否则回答里给例子的文字。
- 测试：`test/command-learning.test.ts`，`test/command-trouble.test.ts` 加一例。

## 工具出错进服务状态提醒，参数名写错时给出正确名字（2026-12-04）

- **来由**：TraeX 自己的记忆里攒了一批“omem 工具的坑”。查运行记录：`stay_quiet` 报 SQLite 错 73 次（已另修），`read_run` 同样的错 46 次（11-25 至 11-28，之后没再出现），`lark_read` 带 `--help` 报 `Unexpected token` 43 次。这些错都只回给了 Agent，本人一次也没收到。
- **工具出错**：`runTool` 的 catch 用 `isHostBug`（`src/core/tool-bugs.ts`）认出宿主自己的异常（非 `HttpError` 的 TypeError、RangeError、ReferenceError、SyntaxError、SQLite 错误），按工具记 `omem.health.tools`，调用栈每种每小时写一次错误日志；`health.ts` 的 `judgeTools` 每分钟看最近一小时，同一种 3 次起发“omem 的工具在出错”（提醒类型 `tool`）。
- **参数名**：`src/agents/tool-args.ts`。`callToolNow` 先比对工具 schema 的参数名：写错且认得出本意（规范化后相同、互相包含，或长名字拼写差一两个字母）就拒绝并给出正确名字；认不出的照常执行，结果末尾说明忽略了哪个。zod 默认的英文报错改成中文（缺少必填参数、太长最多几个字、只能是哪几个值）；工具自己写的报错不动。调用不存在的工具时给出名字相近的那个。
- **read_item**：没有进行中的流程时，`flow` 原来带上所有适用流程的完整定义（一件事项 19KB 里占 6.7KB），现在只列 id 和名字，详情用 `list_flows(item)`。
- **lark_read**：带 `--help` / `-h` 时按指南处理，原样返回帮助文本。它自己的报错本来就叫 Agent 用 `--help` 看命令，以前这一步必定失败。
- **命令执行器**：“沙箱命令执行结束”事件加 `stdoutHead`（标准输出前 200 字节）。有一次成员登录下 `acme-cli … | jq` 失败，标准输出开头不是 JSON，但运行记录里没留下开头，看不到是什么。
- 测试：`test/tool-args.test.ts`。

## 持续跟进的一轮用 stay_quiet 不再报 SQLite 错（2026-12-04）

- **现象**：11-21 到 12-03 有 73 次 `stay_quiet` 失败，报 “Provided value cannot be bound to SQLite parameter 1”，Agent 只好留一句话收尾，或者改报规则失败。
- **原因**：`noteQuiet`（`src/channels/watch-trial.ts`）把这一轮的消息存成“看过不回”的样例时，持续跟进的会话没有绑群，唤醒消息又是宿主写的（speaker 为“持续跟进”，没有 chatId），群 id 是 undefined，查群名时传给 SQLite 就抛错。
- **改法**：只把群里真人的消息（带 externalId）算作样例；找不到群就不记。测试：`test/watch-trial.test.ts`。

## omem 启动的 TraeX、Claude Code 不再用它们自带的记忆（2026-12-04）

- **现象**：TraeX 的 `memories` 默认开着，omem 交给它的运行在本人的 `~/.trae/cli/memories` 攒了几十组任务记忆（含成员个人空间和各个群的事），每轮先查它自己的 `MEMORY.md` 再用 omem 的工具；同一台机器上为不同的人、不同空间跑的运行读同一份。Claude Code 的自动记忆按工作目录各存一份，也不分人。
- **改法**：目录条目新增 `ownMemoryOff`（`src/agents/catalog.ts`），启动时加上：TraeX `-c features.memories=false`，Claude Code `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`。ACP 的 `openAcpOnce`、`withAcpConnection` 和命令行兜底的 `codexArgs`、`runCli` 都经 `ownMemoryOff(profile)`，按 `entryForProfile` 找条目，所以 `traex-cli`、`claude-cli` 和成员账号的运行也关；档案自己的 env 能覆盖。Codex 默认关，不设。
- **已有内容**：TraeX 记忆里本人纠正过、omem 还没有的几条偏好已写进 omem 记忆（带原话的 `msg:` 来源）；原文件不删。
- 测试：`test/catalog.test.ts`、`test/cli-args.test.ts`。

## 命令失败的原因：扩到所有经 omem 运行的命令，凭据插件可以用代码判断（2026-12-04）

- `report_command_trouble` 的 `kind` 增加 `sandbox`（`target` 写路径 / 网络地址 / 程序，路径带 `access`）和 `missing_tool`；`[omem]` 提示改成通用的一行，每轮每个程序一次（`command-record.ts` 的 `failureHint`）。
- 执行记录移到 `src/agents/command-record.ts`，多记 cwd、是否在沙箱、归哪个插件；不归凭据插件、被垫片接管的命令失败时由垫片 `POST /api/command-gate/failed` 上报（门控决定里的 `watch`，只在这一轮有这个工具时接管输出）。omem 没看到的执行，报登录或权限问题时回答“omem 没看到这条命令的执行”。
- 分流在 `src/agents/command-trouble.ts`：凭据命令照旧（`credential-report.ts`）；本人的 lark-cli 走 `ownerLoginGone()` 重发授权；其他登录、权限问题记成运行问题（`run-trouble.ts` 新增 `login` / `denied` / `missing-tool`）；沙箱按本轮计划回答（`src/agents/sandbox-access.ts` 的 `sandboxView` / `pathAccess`），本人沙箱里 HOME 内的只读路径和被默认出网策略拒绝的主机问本人（ask handler `command-trouble-setting`，写 `agents.ownSandbox.writable` 或追加一条 `egress-allow/<主机>` 规则）；`missing_tool` 查本轮 PATH。
- 凭据命令新增可选 `outcome(call, ctx)`：每次执行结束和 Agent 报告（`call.reported`）时调用，3 秒、出错算没意见；和 `outcomes` 都有答案时以它为准，对报告说 `failed` / `ok` 时宿主不按报告处理。插件工具的 ctx 多 `credential(id)`。示例 acmeauth 改用 `outcome` 并带一个演示工具。
- 工具只给 omem 看得到命令的运行：有凭据命令、启用的命令规则、受保护命令、账号沙箱或本人沙箱打开（`runner.ts`）。

## 群里的图片和文件按群成员读，只存一份（2026-12-04）

- **现象**：成员在群里 @ 机器人、同一条里贴图（富文本消息），助手用 `lark_message_file` 读图总是报“附件尚未存为原件，本次运行不能在消息所在空间保存附件”（11-27 以来 11 次，全是成员的一轮）。12-03 的改法把附件另存进成员自己的个人空间，一天里散出 8 份，同群的其他人看不到，别人读时还会再存一份。
- **原因**：12-02 的“按飞书权限放开”只覆盖群聊记录（`lark:chat:<群>`），群里的附件存成原件后不在其中；`messageFile` 又把补存附件当成调用者往群所在空间写，要求运行能写那个空间。另外机器人收消息时只保存单独发的图片和文件，富文本里的图要等读的时候才下载。
- **改法**：
  - `src/channels/lark-message-files.ts`：附件一律存进群所在的空间（撤掉 12-03 的另存）。运行就在这个群里，或飞书成员名单里有它的用户（`reader`，按他能看的历史起点），就能补存；只读运行（`writable` 为空，跨设备任务板）仍只给已存的。`tools.ts` 的 `messageFileText` 读这份原件时认同一套条件，受限原件不放开。
  - `src/auth/chat-readers.ts` 的 `chatAttachments`：地址为 `lark:<群>/…` 的非聊天原件（归档到别处也算）和群聊记录一样按成员名单可读，只从某条消息起能看的人只给那之后消息里的。检索、`read_source`、网页原件页都经 `readerAccess` 生效。
  - `src/channels/lark-bot.ts` 的 `saveResource`：机器人收到保留记录的群里的富文本消息时，保存里面的图片，地址与 `lark_message_file` 相同（`lark:<群>/<消息>/<key>/<key>`），之后读时直接用这份。
  - 12-03 另存的 8 份里，6 份所在的群本来就归成员自己的空间，原地不动；另 2 份移回了群所在的空间（本人的个人空间）。
- 测试：`test/lark-message-files.test.ts`、`test/lark-answers.test.ts`。

更早的 2026-12-03 改动见 [归档](changes-2026-12-03.md)。
