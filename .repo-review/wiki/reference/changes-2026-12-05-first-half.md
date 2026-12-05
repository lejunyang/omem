---
title: 2026-12-05 上半天的变化
kind: reference
updated: 2026-12-05
---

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
