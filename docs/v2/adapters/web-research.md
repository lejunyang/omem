# 外部搜索与调研 Agent

第 1、2 期已实现（2026-12-05）。插件提供方和网页设置入口还没接，现有设置通过 API 修改。网页所需接口与字段见“网页接入清单”。

## 一、现状和缺口

- **有的**：内置技能 `research`（`skills/library/research`）写了调研的做法：拆问题、库里查、外部搜、核对、写报告。
- **外部搜索**：宿主提供 `web_search` / `web_read`，统一密钥、参数、用量和运行记录。档案上挂的 MCP（`mcpServers`）和后端自带的搜索作补充；网页入口留到后续界面改动。
- **插件召回**（`search.retrievers`）只返回库内 id，不能接外部网页搜索。
- 发送 `/调研 <问题>` 可以开一个跟进助手负责的长任务。单次调用 `web_research` 只向一家外部服务发起异步调研，使用独立的费用预算。

## 二、做成什么样

| 部分 | 做什么 |
| --- | --- |
| **搜索提供方** | 在设置里登记外部服务，密钥存 `secrets/`。可以按搜索用途指定服务顺序 |
| **四个工具** | `web_search` 搜索，`web_read` 读原文，`web_research` 发起异步调研，`web_research_status` 按编号查结果 |
| **插件提供方**（计划） | 插件登记搜索或读取能力，注明哪些是内部来源 |
| **调研角色** | `researcher`：按 `research` 技能做调研，主助手可交给它，也可 `/调研 <问题>` 直接发起 |
| **用量和预算** | 按提供方记每天、每月的次数和估算花费，对照免费额度；深度调研有每次和每月上限 |
| **前沿跟踪**（后期） | 固定来源（模型库、代码托管热榜、论文）定时采集成材料，按类别出日报 |

## 三、搜索提供方

### 1. 内置适配器

第一批选有免费额度、接口简单的。请求和返回字段按实施时官方文档核对；价格是本机估算，免费余额只扣本机记录，账号实际额度以提供方控制台为准。

| 提供方 | 类型 | 免费额度 | 适合 |
| --- | --- | --- | --- |
| **AnySearch** | 搜索 | 每天 1,000 次（带 Key） | 跨代码、学术、金融等垂直源 |
| **Exa** | 搜索、读原文、调研 | 每月 $10 | 语义检索，结果可带正文 |
| **Tavily** | 搜索、读原文、调研 | 每月 1,000 credits | 搜、抽取、爬站齐全 |
| **Brave** | 搜索 | 每月 $5（要绑卡） | 可按域名、日期和语言筛选 |
| **Serper** | 搜索 | 一次性 2,500 次 | 便宜取 Google 结果 |
| **Jina Reader** | 读原文 | 新 Key 送 tokens | 把网页转成 Markdown |
| **Parallel** | 调研 | 试用额度以控制台为准 | 按域名过滤调研来源 |
| **Gemini Deep Research** | 调研 | 无 | 长报告；复用 AI 提供方里的 Gemini 密钥 |

- **一个适配器一个文件**（`src/adapters/web-search/providers/<名>.ts`），统一成 `search` / `read` / `research` 三种能力，各自声明支持哪些参数（时间范围、域名、语言、结果数）。
- **兼容接口**：给一个“通用 HTTP”适配器留位置（只填网址、密钥头和字段映射），先不做，看用户要不要。
- **密钥**：和 AI 提供方一样存在 `secrets/` 下，设置只记提供方 id 和是否启用。

### 2. 选哪个

- 设置 `web.search.order`：按用途（`general`、`code`、`academic`、`news`）各排一个顺序。工具不指定 `provider` 时按顺序用第一个可用的。
- **搜索和读取正文**遇到网络中断、HTTP 402、429、5xx 或本机额度用完时会换下一家，结果里写明原因。指定了 `provider` 就只用它。
- **深度调研只交给一家**。没有指定服务时，按配置顺序选第一家已启用、有密钥且支持调研的服务。预算不足或发起失败就停止，避免重复计费。

### 3. 设置与用量接口

设置、密钥写入和连通测试都只给本人：

| 接口 | 内容 |
| --- | --- |
| `GET /api/web/settings` | `settings` 和提供方能力、参数、美元估算单价、免费额度说明、`keyHint`、`ready`、本日/本月用量、估算剩余额度、最近错误 |
| `PUT /api/web/settings` | 完整 `web.search` 设置；密钥不在配置里 |
| `PUT /api/web/providers/:id/key` | `{ key }`；传 null 删除，值只写 `secrets/web-keys.json` |
| `POST /api/web/providers/:id/test` | 搜一次通用问题；只有读取能力的提供方读 example.com，计入用量 |

未填用途顺序时按已配置的提供方顺序选择。不支持的过滤条件会跳过该提供方；明确指定时返回参数提示。AnySearch 通用搜索只支持语言和结果数，暂不支持发布日期和域名过滤。

### 4. 用量

- 表 `web_usage`（提供方、日期、次数、估算花费）。花费用适配器声明的美元单价估算，不追求和账单一致。外部请求发出前在事务里预留次数与花费，失败请求保留预留。按 UTC 日/月计数；本机以外的调用不在统计里。
- 每家服务可设 `dailyCap` 和 `monthlyCap`。超过上限就不再向这家服务发起新请求。从 `GET /api/web/settings` 可以查本月用量、估算剩余额度和最近错误。

## 四、工具

新分组 `web`（`skills/omem/references/web.md`），主助手的 `group:web` 自动可用。

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `web_search` | `query`，可选 `provider`、`purpose`、`since`、`domains`、`limit` | 标题、链接、日期、摘要，来自哪个提供方 |
| `web_read` | `url`，可选 `provider` | 正文（最多 60,000 字符，截断时写明）；插件认领留到第 3 期 |
| `web_research` | `question`，可选 `provider`、`depth`、`domains` | 立即返回任务 id；完成后报告存成工作文件，叫醒发起的运行或会话 |
| `web_research_status` | `id` | 状态、时间、估算、报告和错误 |

- **结果只是线索**：工具说明里写明。要引用的网页照旧用 `import_url` 收进空间。
- **运行记录**里有 `web` 事件。搜索、读取正文、调研发起和完成都会记录，运行详情 API 可查提供方、查询、条数、耗时和估算花费。
- **深度调研是异步的**：后台按提供方的接口轮询，完成后写 `work/research/<任务 id>.md`，用现有的唤醒把结果交回。等太久（默认 30 分钟）记失败并告诉发起人。
- **没配任何提供方时**：搜索和深度调研工具不出现；`web_read` 例外，没有提供方时用宿主自己抓取（不入库）。宿主抓取只读公网地址：域名解析到本机、内网、云元数据等保留地址的拒绝，每一跳重定向都重新检查（`src/adapters/web-search/http.ts` 的 `publicFetch`）；内网页面用 `import_url` 或浏览器工具。

### 深度调研的实际接口

`web_research(question, provider?, depth?, domains?)` 返回本机任务编号，`web_research_status(id)` 读取状态和报告链接。`depth` 是 quick / standard / deep，默认 standard。

| 提供方 | 接口与深度映射 | 域名与预算 |
| --- | --- | --- |
| Parallel | `/v1/tasks/runs`，quick/standard 用 pro，deep 用 ultra；先取状态，再取 result | source_policy 硬过滤；分别预留 $0.10 / $0.30 |
| Tavily | `/research`，quick 用 mini，其余用 pro；`GET /research/:id` | include_domains 是偏好；按官方最高 credits 预留 $0.88 / $2.00 |
| Exa | `/agent/runs`，quick/standard/deep 用 low/medium/high 固定 effort | systemPrompt 表达来源偏好；分别预留 $0.025 / $0.10 / $0.50 |
| Gemini | `/v1beta/interactions`，`deep-research-preview-04-2026`，background=true，API revision 2026-05-20 | 不支持 domains。每任务预留 $5 估算；实际 token/搜索账单可能超过估算 |

Gemini 复用 AI 提供方中 Google 官方地址的密钥。现有配置没有 Gemini 专属 kind：在 AI 提供方按 OpenAI 兼容服务配置 `https://generativelanguage.googleapis.com/v1beta/openai`；`research.geminiKeyRef` 可选该提供方 id，空着使用第一个。密钥仍留在 ai-keys，不另存一份。

- **预算**：`research.perTaskUsd` 默认 $1，`monthlyUsd` 默认 $10，按估算花费预留。超预算时不发请求，提示 Agent 用 ask_user 问本人。失败预留保留，提供方控制台的其他调用不计入。
- **恢复**：web_research_tasks 是本机表，按状态/下次轮询时间建索引，每批最多 4 条。正常后台服务每 5 秒调度，任务默认每 15 秒轮询，超时默认 30 分钟；间隔和总时长可配。
- **报告**按固定路径 `work/research/<id>.md` 写入工作文件，正文最多 300,000 字符，来源最多 100 条。报告属于过程记录，可按编号打开，默认不进普通检索。未被引用的过程记录通常保留 30 天。完成后交回发起会话或续发起运行，交回与 `delivered_at` 在同一事务里。
- **发起和保存报告前都检查空间的编辑权限**。权限已收回就记失败，不写工作文件。每次交回前再检查报告空间、发起运行和接收会话。发起人已无法访问时，交回作废，已保存的报告留在原空间。
- **交回生命周期**：只有交回目标带 spec、发起运行带 longTaskId 时，才检查该接收长任务。已结束或完成时登记 delivery_cancelled_at 和 delivery_error，保留报告并退出待交回队列。普通问答与未带 longTaskId 的新交办沿各自目标交回，不通过会话或父运行查找旧长任务。
- **续轮失败**：预算耗尽、工作满 30 轮或其他续轮错误，先回滚本次续轮，再将报告链接与停止原因持久交给跟进助手。没有跟进长任务时交给工作发起会话。交付成功登记 delivered_at，不再空重试；跟进交付等其他异常逐条回滚，持久记录错误和 60 秒后的 next_delivery_at，到期才重试。每批最多 4 条，按下次交回时间与完成时间排序。
- **中断**：拿到外部编号的继续轮询。发起时中断、尚无外部编号的标失败，先核对控制台再重试，避免重复付费。网络和 429 错误继续轮询已有任务；超时停止本机轮询，外部任务可能仍在提供方运行。
- **查询接口**：`GET /api/web/research?before=<ISO>&limit=50` 和 `GET /api/web/research/:id`，返回状态、空间、时间、估算、报告材料 id/链接、错误、发起运行/会话、交回时间。成员只读自己的任务与当前可访问空间。

## 五、往外发什么

查询文字会发到第三方。宿主做两件确定性的事，其余靠技能里的要求。

- **拦词**：设置 `web.search.blockTerms`（本人填，如公司名、项目代号）。查询里出现就拒绝，告诉 Agent 换通用说法。只用于公开提供方，插件标为内部的不拦。
- **谁能用**：访客模式没有这组工具。成员能不能用由 `web.search.members` 定：`off` / `search`（只能搜和读，默认）/ `all`。深度调研默认只给本人。
- 每次调用都在运行事件里，必要时可审计到人。

## 六、插件提供方（第 3 期，未实现）

- 插件清单声明 `permissions.webSearch: true`，用 `api.webSearchProvider({ id, scope, search?, read?, research?, claims? })` 登记。
  - `scope: "internal"`：内部来源。只在插件声明的空间可读的运行里出现；不经拦词；结果里标“内部”。
  - `claims`：它能读的网址模式，`web_read` 遇到这些网址交给它（用调用者自己的登录，走插件现有的凭据和出借）。
  - `reuse`：结果能不能整段转述。标 `summary` 的，宿主在返回给 Agent 的文字前注明“只可概述，引用请给链接”。
- 工具里用 `provider: "<插件>:<id>"` 指定，也可放进 `web.search.order` 的某个用途。
- 内网的具体接入（哪个命令行、哪个接口）写在私有插件里，不进本仓库。

## 七、调研角色

- `src/loops/chat/roles/researcher.md`，新角色组“调研”（`roleGroups` 加一组）。说明只写角色要点，做法引用 `research` 技能。
- 工具：`group:read`、`group:web`、`import_url`、`write_file`、`recall`、`remember`、`ask_user`、`write_page`。
- 入口：
  - 主助手 `run_agent researcher`（问题大、要查很久时）。
  - 会话命令 `/调研 <问题>`：建一个长任务，结论和报告链接回到发起的会话。
- 预算：沿用长任务的 `codeRounds`（工作轮数）、`hours`（实际工作时长）、`dailyWakes`（跟进每天唤醒数）。默认 8 小时、每天 40 次唤醒，轮数取 `agents.autoAdvance.codeRoundsMax`；深度调研另按 `web.search.research` 限制单次与月度估算花费。没有新增“深度调研次数”预算字段。
- 交办：`run_agent(name="researcher", task=…)` 使用内置角色，不需要先建档案。角色的 frontmatter 用 `delegate: true` 声明可独立交办；宿主专用角色仍不可交办。researcher 的工具与空间不超过调用者范围，最终工具集照常按成员权限裁剪。
- 命令：`src/adapters/web-search/command.ts` 原子创建已完成的发起运行、长任务和首个 researcher 工作轮。沿用 supervisor 起草任务书、暂停、续轮与报告链。失败时事务回滚，不留半个长任务。
- 交回：独立 Agent 发起异步调研时，报告续给同一角色，保留工具与空间范围；普通问答发起时交回原会话。`/调研` 的最终跟进报告在完成事务中登记交回，通过既有 `returnChildReport` 交给发起会话的助理，整理后发出，重复交报告不会重复唤醒。
- 等待：外部任务还未交回时计入长任务的在做项，跟进不能提前标完成。服务报告续轮走现有 `queueAgentRound`，工作板轮数与预算都记录这次续轮。
- SQL 清点：外部任务列表使用动态空间过滤与 JSON 展开，结果交回检查会话目标；用量预留和错误记录使用 upsert，待交回任务使用部分索引。T1、T2 新增的这些写法已补入 SQL 基线，驱动直接调用仍为 0；T3 另加按发起运行和交回时间的索引，供长任务检查待交回任务。
- **交回查询索引**：追加迁移将交回索引改为 next_delivery_at / updated_at，排除已交回与已作废记录。候选查询指定这个索引，避免按报告状态读取历史记录后再排序；新增的部分索引与 indexed by 已登记 SQL 基线。
- `research` 技能已优先使用 `web_search` / `web_read`，档案上挂的 MCP 作为补充。

## 网页接入清单

网页直接复用现有鉴权和请求封装。设置、密钥与连通测试只给本人；成员只查自己的异步任务，并受当前空间读权限限制。`/调研` 是 Agent 长任务，`web_research` 是第三方的一次异步请求，两者编号与状态分开显示。

### 设置、用量与检测

| 接口 | 请求 | 返回与界面用途 |
| --- | --- | --- |
| `GET /api/web/settings` | 无 | `{ settings, providers, researchBudget }`；加载全部设置、能力和估算用量 |
| `PUT /api/web/settings` | 完整 `settings` 对象，不包 `web` 或 `search` | 同 GET 返回；省略字段按 schema 默认值重置，不是局部 patch |
| `PUT /api/web/providers/:id/key` | `{ key: string \| null }` | 同 GET 返回；null 删除，原密钥不回显。Gemini 在 AI 提供方保存密钥 |
| `POST /api/web/providers/:id/test` | 无 | `{ ok, detail, result? }`；搜索/读取测试计用量，调研专用服务返回说明，不自动发起付费调研 |

| `settings` 字段 | 类型、默认值 | 界面 |
| --- | --- | --- |
| `providers` | `{ id, enabled, dailyCap?, monthlyCap? }[]`，默认空；上限为非负整数 | 启用开关、日/月请求上限 |
| `order` | `general/code/academic/news: string[]`，默认各为空 | 各用途排序；为空按 providers 顺序 |
| `blockTerms` | `string[]`，默认空 | 查询和网址的拦词列表 |
| `members` | `off/search/all`，默认 search | 成员关闭、仅搜读、全部 |
| `research.perTaskUsd`、`monthlyUsd` | 非负数，默认 1、10 | 单任务与月度估算美元预算 |
| `research.geminiKeyRef` | AI 提供方 id，默认空字符串 | Google AI 密钥来源；空着自动选首个 Google 地址提供方 |
| `research.pollSeconds` | 整数 5–300，默认 15 | 异步请求轮询间隔（秒） |
| `research.timeoutMinutes` | 整数 1–120，默认 30 | 本机停止等待的时长（分钟） |

`providers` 每行返回 `id/name/capabilities/supports/prices/free/docs`、`keyHint`（只有尾号）、`ready`。`supports` 含 `since/domains/language/limit`；`researchDomains` 为 `filter/preference/none`。不支持的选项禁用或说明为来源偏好。

用量 `usage` 是 `{ today, month, estimatedUsd, lastError: {message, at} | null }`；`freeRemaining` 是 `{ unit: requests | credits | USD, amount }` 或 null。`researchBudget` 是 `{ tasks, estimatedUsd, remainingUsd, perTaskUsd, monthlyUsd }`。次数和金额按 UTC 日/月与本机预留统计，失败请求也计；不要把它写成提供方账号的实时余额。

### 异步任务、报告与运行记录

| 接口 | 请求 | 返回与界面用途 |
| --- | --- | --- |
| `GET /api/web/research` | `before?: ISO`，`limit?: 1–100`，默认 50 | `{ tasks }`；按 createdAt 倒序，下一页用最后一条 createdAt |
| `GET /api/web/research/:id` | 本机调研编号 | 单个 task；失去权限时 404 |
| `GET /api/runs/:id` | 可选 `after` 事件序号 | 现有运行详情和 events；选择 `type: web` 展示外部调用 |

每个 task 含 `id/provider/question/depth/domains/space/status`、`estimatedUsd`、`createdAt/updatedAt/expiresAt/nextPollAt`、`reportId/reportUrl`、`error`、`runId/threadId/deliveredAt`、`deliveryCancelledAt/deliveryError/nextDeliveryAt`。状态是 `starting/pending/completed/failed/timeout`；报告未生成时两个报告字段为 null，生成后 reportUrl 是 `#/sources/<材料id>`。不暴露提供方远端任务编号和密钥。

`deliveredAt` 在结果持久交给接收者后登记。正常创建 researcher 续轮才增加工作轮数；预算耗尽、工作满 30 轮或其他续轮失败时，通过现有跟进事件交付报告链接与停止原因，跟进助手可汇总结果或提出下一步。没有跟进长任务时交回工作发起会话。暂停时事件保留在任务状态里。

任务列表需要区分报告状态与交回结果：`deliveryCancelledAt` 非空时显示“交回已作废”，原因取 `deliveryError`，报告仍可打开。交回异常时显示错误和 `nextDeliveryAt` 的重试时间；首次交回、交回成功或作废后，重试时间为 null。作废记录的 `deliveredAt` 保持 null，不再计入长任务的在做项。

`web` 事件的数据含 `operation`（search/read/research/research-complete）、`provider/query/count/elapsedMs/estimatedUsd`。搜索可能带 `switched`；异步请求带 `taskId`，完成事件另含 `status/reportId/pollElapsedMs`。完成事件估算金额为 0，避免与发起预留重复相加。

### 调研长任务入口

| 接口 | 请求 | 返回与界面用途 |
| --- | --- | --- |
| `POST /api/ask` | `{ text: "/调研 <问题>", conversationId?, space? }` | 复用问答命令；返回 `{ conversationId, messageId, runId, reply, merged }`；命令不创建普通问答轮，reply 含工作会话进度链接 |
| `GET /api/long-tasks` | `space?`、`limit`、`offset` | `{ tasks }`；通过 sourceKind=agentWork、sourceId 关联发起运行 |
| `GET /api/long-tasks/:id` | 长任务编号 | 目标、状态、AI、brief、budget、report、progress、usage、timeline、progressText |
| `PATCH /api/long-tasks/:id` | `{ action: pause/resume/end }`，或现有 brief/budget/ai/supplement 命令 | 当前任务；只有发起人可操作，复用既有长任务控件 |

工作会话用 `#/ask/<threadId>` 打开。沿用问答和长任务已有事件刷新；第三方任务状态按列表/详情接口读取，不要求新增事件协议。前端后续只接设置卡、web 事件和调研入口，不新增第二套调度、预算或报告交回流程。

## 八、前沿跟踪（第 4 期，先不做）

- 内置插件 `frontier`：定时读公开接口（模型库按任务类型的新模型和趋势、代码托管热榜、论文列表），按模型家族去重，存成材料。
- 技能 `frontier-watch`：模型档案的写法（是什么、新在哪里、开放程度、效果证据、能否用起来、原始来源），按类别（语言、多模态、生图、视频、语音、全双工、OCR 等）各列一栏。
- 日报只讲新增；对重要的候选再用 `web_research` 做专题。

## 九、分期

| 期 | 内容 | 谁做 |
| --- | --- | --- |
| 1 | 提供方框架、AnySearch / Exa / Tavily / Brave / Serper / Jina Reader 适配器、`web_search` / `web_read`、拦词、用量、运行事件、`research` 技能更新 | 编码交办 |
| 2 | `web_research` 异步调研（Parallel、Tavily、Exa、Gemini）、`researcher` 角色、`/调研`、预算 | 编码交办 |
| 3 | 插件提供方接口；私有插件里接内网检索和文章站 | 宿主部分交办，插件在插件仓库 |
| — | 设置页“外部搜索”卡、运行页 `web` 事件、长任务入口 | 本机写 |
| 4 | 前沿跟踪 | 以后 |

## 十、官方接口依据

第 1 期核对：AnySearch [Search API](https://anysearch.com/docs/api-endpoints/v1-search) 与 [价格](https://anysearch.com/pricing)、Exa [Search](https://docs.exa.ai/reference/search) / [Contents](https://docs.exa.ai/reference/get-contents)、Tavily [Search](https://docs.tavily.com/documentation/api-reference/endpoint/search) / [Extract](https://docs.tavily.com/documentation/api-reference/endpoint/extract) / [credits](https://docs.tavily.com/documentation/api-credits)、Brave [Web Search](https://api-dashboard.search.brave.com/app/documentation/web-search/query)、[Serper](https://serper.dev)、[Jina Reader](https://jina.ai/reader)。

第 2 期核对：[Parallel Task Run](https://docs.parallel.ai/api-reference/tasks/create-task-run) / [结果](https://docs.parallel.ai/api-reference/tasks/retrieve-task-run-result) / [价格](https://docs.parallel.ai/getting-started/pricing)、Tavily [Research](https://docs.tavily.com/documentation/api-reference/endpoint/research) / [状态](https://docs.tavily.com/documentation/api-reference/endpoint/research-get)、Exa [Agent Runs](https://exa.ai/docs/reference/create-a-run) / [价格](https://exa.ai/docs/admin/pricing)、[Gemini Deep Research](https://ai.google.dev/gemini-api/docs/deep-research)。

## 十一、验证

- 适配器用假 `fetch` 测请求和解析；每个提供方留一条带真实密钥的手动检查（`omem web test <提供方>`），不进自动测试。
- 用真实 Agent 跑两三个调研问题，看它是否先库里查、再外部搜、读原文、核对后写报告。
