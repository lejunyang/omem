# 外部搜索与调研 Agent

状态：第 1 期已做，第 2 期在做（2026-12-05）。

## 一、现状和缺口

- **有的**：内置技能 `research`（`skills/library/research`）写了调研的做法：拆问题、库里查、外部搜、核对、写报告。
- **外部搜索**：宿主提供 `web_search` / `web_read`，统一密钥、参数、用量和运行记录。档案上挂的 MCP（`mcpServers`）和后端自带的搜索作补充；网页入口留到后续界面改动。
- **插件召回**（`search.retrievers`）只返回库内 id，不能接外部网页搜索。
- **第 2 期接入前没有调研角色**：调研由主助手按技能做，没有专门的角色、长任务入口和预算。

## 二、做成什么样

| 部分 | 做什么 |
| --- | --- |
| **搜索提供方** | 设置里登记外部搜索服务（密钥存 `secrets/`），按用途排顺序，出错或额度用完换下一个 |
| **三个工具** | `web_search` 搜、`web_read` 读原文、`web_research` 交给深度调研服务（异步） |
| **插件提供方** | 插件可以登记自己的搜索和读取（内网文章、内部检索），标成内部来源 |
| **调研角色** | `researcher`：按 `research` 技能做调研，主助手可交给它，也可 `/调研 <问题>` 直接发起 |
| **用量和预算** | 按提供方记每天、每月的次数和估算花费，对照免费额度；深度调研有每次和每月上限 |
| **前沿跟踪**（后期） | 固定来源（模型库、代码托管热榜、论文）定时采集成原件，按类别出日报 |

## 三、搜索提供方

### 1. 内置适配器

第一批选有免费额度、接口简单的。请求和返回字段按实施时官方文档核对；价格是本机估算，免费余额只扣本机记录，账号实际额度以提供方控制台为准。

| 提供方 | 类型 | 免费额度 | 适合 |
| --- | --- | --- | --- |
| **AnySearch** | 搜索 | 每天 1,000 次（带 Key） | 跨代码、学术、金融等垂直源 |
| **Exa** | 搜索、读原文、调研 | 每月 $10 | 语义检索，结果可带正文 |
| **Tavily** | 搜索、读原文、调研 | 每月 1,000 credits | 搜、抽取、爬站齐全 |
| **Brave** | 搜索 | 每月 $5（要绑卡） | 独立索引，`LLM Context` 返回压缩好的证据 |
| **Serper** | 搜索 | 一次性 2,500 次 | 便宜取 Google 结果 |
| **Jina Reader** | 读原文 | 新 Key 送 tokens | 把网页转成 Markdown |
| **Parallel** | 搜索、读原文、调研 | 每月 $5（要绑卡） | 结构化深度调研 |
| **Gemini Deep Research** | 调研 | 无 | 长报告；复用 AI 提供方里的 Gemini 密钥 |

- **一个适配器一个文件**（`src/web/providers/<名>.ts`），统一成 `search` / `read` / `research` 三种能力，各自声明支持哪些参数（时间范围、域名、语言、结果数）。
- **兼容接口**：给一个“通用 HTTP”适配器留位置（只填网址、密钥头和字段映射），先不做，看用户要不要。
- **密钥**：和 AI 提供方一样存在 `secrets/` 下，设置只记提供方 id 和是否启用。

### 2. 选哪个

- 设置 `web.search.order`：按用途（`general`、`code`、`academic`、`news`）各排一个顺序。工具不指定 `provider` 时按顺序用第一个可用的。
- **换下一个的条件**：网络错误、429、额度用完（宿主自己的计数超了也算）。换了的在结果里写一句。
- 指定了 `provider` 就只用它，失败照实报错。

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
- 每个提供方可设 `dailyCap`、`monthlyCap`。超了当作不可用，换下一个。
- 设置页每个提供方一行：本月用了多少、免费额度还剩多少、最近一次出错。

## 四、工具

新分组 `web`（`skills/omem/references/web.md`），主助手的 `group:web` 自动可用。

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `web_search` | `query`，可选 `provider`、`purpose`、`since`、`domains`、`limit` | 标题、链接、日期、摘要，来自哪个提供方 |
| `web_read` | `url`，可选 `provider` | 正文（最多 60,000 字符，截断时写明）；插件认领留到第 3 期 |
| `web_research` | `question`，可选 `provider`、`depth`、`domains` | 立即返回任务 id；完成后报告存成工作文件，叫醒发起的运行或会话 |

- **结果只是线索**：工具说明里写明。要引用的网页照旧用 `import_url` 收进空间。
- **运行事件**：每次调用记一条 `web` 事件（提供方、查询、条数、耗时、估算花费），运行页能看到。
- **深度调研是异步的**：后台按提供方的接口轮询，完成后写 `work/research/<任务 id>.md`，用现有的唤醒把结果交回。等太久（默认 30 分钟）记失败并告诉发起人。
- **没配任何提供方时**：搜索和深度调研工具不出现；`web_read` 例外，没有提供方时用宿主自己抓取（同 `import_url` 的抓取，不入库）。

## 五、往外发什么

查询文字会发到第三方。宿主做两件确定性的事，其余靠技能里的要求。

- **拦词**：设置 `web.search.blockTerms`（本人填，如公司名、项目代号）。查询里出现就拒绝，告诉 Agent 换通用说法。只用于公开提供方，插件标为内部的不拦。
- **谁能用**：访客模式没有这组工具。成员能不能用由 `web.search.members` 定：`off` / `search`（只能搜和读，默认）/ `all`。深度调研默认只给本人。
- 每次调用都在运行事件里，必要时可审计到人。

## 六、插件提供方

- 插件清单声明 `permissions.webSearch: true`，用 `api.webSearchProvider({ id, scope, search?, read?, research?, claims? })` 登记。
  - `scope: "internal"`：内部来源。只在插件声明的空间可读的运行里出现；不经拦词；结果里标“内部”。
  - `claims`：它能读的网址模式，`web_read` 遇到这些网址交给它（用调用者自己的登录，走插件现有的凭据和出借）。
  - `reuse`：结果能不能整段转述。标 `summary` 的，宿主在返回给 Agent 的文字前注明“只可概述，引用请给链接”。
- 工具里用 `provider: "<插件>:<id>"` 指定，也可放进 `web.search.order` 的某个用途。
- 内网的具体接入（哪个命令行、哪个接口）写在私有插件里，不进本仓库。

## 七、调研角色

- `roles/researcher.md`，新角色组“调研”（`roleGroups` 加一组）。说明只写角色要点，做法引用 `research` 技能。
- 工具：`group:read`、`group:web`、`import_url`、`write_file`、`recall`、`remember`、`ask_user`、`write_page`。
- 入口：
  - 主助手 `run_agent researcher`（问题大、要查很久时）。
  - 会话命令 `/调研 <问题>`：建一个长任务，结论和报告链接回到发起的会话。
- 预算：每次调研默认上限（轮数、时长、深度调研次数），沿用长任务的预算字段。
- `research` 技能改一处：外部搜索先用 `web_search` / `web_read`，档案上挂的 MCP 作为补充。

## 八、前沿跟踪（第 4 期，先不做）

- 内置插件 `frontier`：定时读公开接口（模型库按任务类型的新模型和趋势、代码托管热榜、论文列表），按模型家族去重，存成原件。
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

## 十一、验证

- 适配器用假 `fetch` 测请求和解析；每个提供方留一条带真实密钥的手动检查（`omem web test <提供方>`），不进自动测试。
- 用真实 Agent 跑两三个调研问题，看它是否先库里查、再外部搜、读原文、核对后写报告。
