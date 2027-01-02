# omem v2 架构

omem 管理材料和索引，安排运行，检查权限。Agent 借助工具查证、写作或修改代码。使用入口见[按任务找功能](../../site/guide/what-is-omem.md)，分层调整见[重构方案](restructure.md)。

## 从哪里读代码

| 要查什么 | 入口 |
| --- | --- |
| 服务怎样启动 | `src/main.ts` 启动服务，`src/core/app.ts` 打开数据目录。`src/cli-main.ts` 组装命令 |
| 一项功能如何启停 | 每个模块用 `module.ts` 声明自己提供的能力。`src/app/module-list.ts` 收集清单，`src/app/module-code.ts` 加载实现 |
| 哪些资料会带给 Agent | `src/context/` 按材料、记忆等种类组织。`src/app/context-list.ts` 登记种类和使用方，`src/app/context-code.ts` 接入实现 |
| 一轮任务怎样执行 | `src/kernel/agent/` 管后端、会话和运行。`src/loops/` 放对话、规则和编码等具体环节 |
| 谁能调用工具或决定提议 | `src/kernel/identity/` 管身份和授权。`src/agents/tools.ts` 校验并调用工具。`src/kernel/proposals/` 处理提议，常驻种类在 `src/app/proposal-code.ts` 登记 |
| 消息怎样进出 | `src/kernel/channels/` 定义渠道契约，`src/adapters/channels/` 放各家实现。环节通过渠道实例和[扩展点](../../src/kernel/modules/extension-points.ts)接入 |

## 为什么重写

2026-10-12 的初稿取代了 [v1 路线](../archive/v1/reader-first/architecture.md)。这节和下一节记录当时的判断。v1 的代码保留在 `main` 分支 `12b4a55` 之前的历史里。

v1 已能收材料、查资料和整理知识，也能通过飞书跟进事项和交办编码。实际使用中暴露了三个问题。

1. **把智能放在宿主代码里。** 一次问答要宿主先检索、拼几十条规则的长 prompt、要求模型输出固定 JSON，再由宿主二次检索。模型只能在宿主给的片段里作答，读不到全貌；规则越加越多（`acp-model.ts` 一个 prompt 就有二十多条约束），彼此冲突。
2. **知识产物以文件为单位。** 每个源文件生成一篇“说明”，512 份 JSON 资产只有 6 份是面向用户的页面。用户想知道“一条消息进来后发生了什么”，得到的是“该文件以 0700 权限创建目录”。
3. **验证代替了效果。** 大量精力花在复核链、引用范围、快照副本、预算计时上，用户能读懂什么反而无人负责。

初稿把理解和写作交给有工具的 Agent，代码量目标定为 v1 的五分之一以内。

## 外部参考与取舍

| 方案 | 借鉴 | 不照搬 |
| --- | --- | --- |
| Karpathy “LLM Wiki” 模式 | 材料（raw）只读；Wiki 是 LLM 维护的 Markdown；`ingest / query / lint` 三种操作；`index.md` + `log.md` | 只适合单一主题，v2 加“空间”隔离领域 |
| DeepWiki / deepwiki-open | 先规划整套目录（页面目的 + 相关文件），再逐页写；Mermaid 图 | 不限制图表配额 |
| OpenClaw / Hermes 类个人助理 | 记忆是可读文件；心跳（heartbeat）主动检查，无事时静默；技能文件；多渠道网关 | 不做屏幕监听等全局钩子 |
| 腾讯 Octop | 专家（agent）按工作区隔离；ACP 双向：外部 Agent 可调 omem，omem 可派活给 Codex/Claude Code；渠道网关统一消息 | 不做多租户；只留了多用户的口子（用户、身份、空间成员、令牌） |
| Graphiti / Zep | 事实带有效期：新事实使旧事实失效（`valid_to`），而不是覆盖 | 不引入图数据库，SQLite 足够 |
| mem0 | 抽取后对已有记忆做 ADD / UPDATE / DELETE / NOOP 决策 | 由 Agent 调工具完成，不单独训练 |
| Letta sleep-time | “做梦”：空闲时整理记忆、合并重复、标记冲突与过期 | — |
| FSRS（ts-fsrs） | 学习卡片调度 | — |

## 核心概念

```
Space（空间/领域）
 ├─ Source（材料）     只读；文档、代码仓库、聊天、网页、图片
 │   └─ Chunk（片段） 检索单位：Markdown 按标题、代码按符号、聊天按字数在消息之间断开
 ├─ Page（Wiki 页）    Agent 维护的 Markdown；[[链接]] + 材料引用
 ├─ Memory（记忆）     一句话事实/约定/偏好/经验，带来源与有效期
 └─ Item（事项）       待办、等待回复、提醒、关注；状态机 + 时间线
Conversation（会话）   网页对话、私聊、群、话题；绑定一个 Agent 会话，带滚动摘要
Run（运行）            一次 Agent 执行：问答、整理、交办编码、评审、做梦
Agent 档案 / 技能       library/_agents、library/_skills：可复用的专门 Agent 和做法
Plugin（插件）         plugins/<id>：档案、技能、工具、内容块、插件记录和独立页面（docs/v2/plugins.md）
User（用户）           默认只有主人；登记的同事有自己的个人空间和可访问空间
入口                  Web、CLI、MCP 和聊天渠道（飞书、Telegram、OneBot）
```

飞书机器人和个人采集使用不同身份。个人采集默认只读，现有写入场景和审批要求见[渠道身份](adapters/channel-identity.md)。飞书回答里的引用和评审结论可以生成[只读分享](kernel/external-access.md)。

- **空间**隔离不同领域，检索默认在当前空间和它的相关空间，其他空间要显式指定。“个人”是默认空间；一个代码仓库、一个项目、“英语学习”各自一个空间。类型（个人 / 项目 / 代码仓库 / 学习 / 通用）只影响默认行为（代码仓库默认不自动整理）和给 Agent 的说明。
- **业务层级**用 `spaces.business_parent_id`。默认检索按上级链和下级树展开，指定业务空间时只向下展开，所有结果都受本次可读范围限制。仓库归属 `parent_id` 继续用于成员授权和交办。知识库目录拆分先预览，确认时重新核对范围，在同一事务里建空间、绑定目录、移动原文并记录审计。
- **相关空间**（`space_relations`，无方向）：互相调用的仓库、同一项目的几个空间。只管一个空间的运行（整理、复核、Wiki、学习出卡）对相关空间只读；`search` / `scan` / `find_symbol` 不传 space 时连同相关空间一起查。关联由本人在设置或 CLI 里加，或由助理、定期整理用 `relate_spaces` 加；本人移除的记为 rejected，Agent 不能再加回。
- **材料**按身份（路径/URL/会话 ID）只给最新版，改之前的文字另存一段时间，只用来回看和评测（[冻结与回放](loops/worlds.md)）；聊天和纠正是事件，保留原文。
- **Wiki 页**以文件保存。安装 Git 后，omem 会把 `library/` 初始化成仓库，页面历史、差异和回滚都依赖 Git。
- **记忆**用 `valid_from` 和 `valid_to` 标明有效期。更正时留下旧记忆，标记失效时间，用 `superseded_by` 指向新版本。
- **引用**格式统一：材料 `[文字](src:<材料id>#L10-L20)`，Wiki 页面 `[[slug]]`，记忆 `mem:<id>`；界面点击后在右侧抽屉显示原文并高亮。

## 存储布局

下图以默认的 SQLite 为例。数据目录可以用 `--home` 或 `OMEM_HOME` 指定。

```
~/.omem/                      （开发时为 ./.omem）
  config.json
  omem.db                     SQLite：材料/片段/FTS/向量/记忆（含被退回的写入、对比运行）/事项/运行/会话/用户与令牌/卡片/飞书消息与游标
  library/                    知识库文件，有 Git 时由它保留历史
    <space>/
      wiki/index.md           空间首页与目录（Agent 维护）
      wiki/**/*.md            页面，路径就是目录（a/b/c.md 是目录 a/b 里的页面 c），frontmatter 含 title/summary/kind/updated，移动过的页面还有 aliases（旧路径）
      shelved/**/*.md         收起的 Wiki 知识页，沿用原来的相对路径
      log.md                  整理日志（追加）
      SPACE.md                空间说明：用户、范围、写作要求（人可编辑）
    _agents/*.md              Agent 档案
    _skills/<名称>/SKILL.md    技能（内置技能从 skills/library 播种）
  files/                      上传与采集的原始文件（代码仓库只记录路径，不复制）
  repos/                      对话接入 Git 链接后克隆的仓库（不在知识库 Git 中）
  runs/<run-id>/              交办编码的 worktree（work/<空间>/，借用工作区时是指向它的链接）与补丁（patches/<空间>.patch）
                              问答运行另有 tape.jsonl：这次的工具调用和受管命令的返回，留 14 天（docs/v2/loops/evals.md）
  evals/<题 id>/               评测集一道题冻结的材料：case.json、sources/、pages/、memories.json、tape.jsonl（不随设备拉取同步）
  workspaces/<空间>/<n>/       omem 按需建的交办工作区，每个仓库最多 4 个（docs/v2/adapters/ide.md）
  agents/<id>/<版本>/          从 ACP 注册表下载的 Agent 程序
  client.json                 命令行记下的远程服务地址和登录凭据
  （插件页面构建在包内 web/dist/plugins/<id>/，插件记录在 omem.db 的 plugin_records / plugin_blocks）
  secrets/                    lark.json（App Secret）、peers.json（设备地址与令牌），均 0600
  service/                    后台服务的 PM2 数据与日志
```

## 检索

普通检索用 RRF 合并下面几路候选。后台怎样轮流补算向量，见[向量在后台怎么补](context/recall.md#向量在后台怎么补)。以后怎样换成远端的索引，见[统一检索](context/retrieval-index.md)。

1. 全文通过 `TextIndex`（`src/context/search/text-index.ts`）：SQLite FTS5 的写入和查询由 `src/context/search/sqlite-text-index.ts` 维护，材料的片段一张表，其余内容的检索行一张表；`src/context/search/tokenize.ts` 生成中文双字和拆开的标识符。候选查询继续走只读检索进程，和其余几路同时查；切片先只按索引排名，再从最好的往下读回，直到范围内的够数；点名的空间一共不到 80 万段时，只给这几个空间的切片排名。游标批次由 `src/context/search/text-reindex.ts` 协调；保留现有事务、排序和后置权限过滤。接口与对照见 [C 期报告](kernel/db/text-index-sqlite-report.md)。
2. 向量（可选）：本地 bge 中文模型（bge-small-zh / bge-base-zh / bge-m3，transformers.js，经 osdk 下载）或内置云端接口、插件向量提供者；SQLite 存 int8 量化后的向量；检索进程里小空间按空间存 int8 矩阵逐条比对（17 万片段常驻约 0.4GB），一万片段以上的空间有 usearch 的 HNSW 图索引，图和向量都在 `cache/vectors` 的文件里按需映射，图给出候选后按同一种打分重排（`src/context/search/vectors/vector-graph.ts`，见 evaluation.md 的“向量图索引对照”）。
3. 符号名精确匹配（代码）。
4. 页面、记忆、需求点：都写成检索行（`search_rows`，`src/context/search/rows/`），一行是能找到它的一段文字：标题和摘要、正文的一段、一条问法。按词时每类各排一路；有向量时正文排一路，问法另排一路。一条内容在一路里只算最靠前的一行。
5. 以往用过的材料（可选，跟着向量）：相近的问题那时引用或打开过的（`src/context/search/uses/uses.ts`）。以前搜过的每句话也是一行检索行。
6. 整理结果（可选，跟着向量）：问题和精读时写下的那句话比，命中的是它引用的那几行原文（`src/context/sources/rows/findings.ts`）。那句话也是一行检索行。第 4 到 6 项的做法和对照见 [context/recall.md](context/recall.md)。

每一路算几份、哪几类不查、每类最多几条、只看多久以内，都写在一份检索方式里（`src/context/search/plan/`），全局的默认值等于以前写在代码里的数。对话和任务开头列的材料走的是同一条检索线，另用一份检索方式：按整份排，不按段排（[context/recall.md](context/recall.md) 第 4 节）。

融合后可选重排（`src/context/search/rerank.ts`，默认关）：本地交叉编码器 bge-reranker-v2-m3（ONNX q8，transformers.js，经 osdk 别名 `rerank-m3` 下载）把问题和前 `rerank.top`（默认 20）条逐条打分重新排序，片段读整块（标题路径 + 正文，截到 `maxTokens`）。调用一个接一个排队，超过 `timeoutMs`（含排队）就在下一批前停下、保持融合顺序；模型在服务启动时装进 `rerank.processes`（默认 2）个子进程，`rerank.keepLoaded`（默认开）时一直留着，进程死了一分钟内补上，接连出错时等 1 到 30 分钟再补；关掉就按需加载、闲置五分钟释放。一次检索来时有几个进程闲着，就把候选按长短交错分给它们一起算，每个至少 8 条；有一份没算完，整次保持融合顺序。改模型、线程、长度或进程数马上重新安排，不用重启。T2Retrieval 子集 nDCG@10 86.61 → 91.58（evaluation.md）。对话前带上记忆默认不经重排（[context/recall.md](context/recall.md) 第 3 节）；开着重排又打开 `memory.passive.rerank` 时改为：余弦 ≥ 0.4 的最近 20 条交给重排，打分过 `rerank.passiveThreshold`（默认 0.5）的才带上。这一轮最多等重排 3 秒：从最像的开始打分，到点没排到的不带；一条都没排到时按余弦门槛，而且至少 0.7。每次怎么定的记在运行事件 `memories` 里，次数在 设置 → 检索与记忆。重排进程超时后不杀，让它把模型装完，十分钟还没回应才停掉。

### 群聊怎么分段

算向量只取一段的前 2,000 字（`src/context/search/vectors/embed-limit.ts`）。群聊照这个长度分段，bge-m3 和云端模型能读完整段。默认的 bge-small-zh 和 bge-base-zh 最多读 512 个 token，一段只有前 500 字左右能按意思搜到，后面的靠关键词。

- **在消息之间断开**（`src/context/sources/chunk.ts`）：一段 1,400 字上下，连标题不超过 2,000 字。相邻两段重叠最后几条消息，不超过一段的五分之一。一条消息自己就放不下时切成几段，行号都是这一行。
- **记下时间**：`chunks.at` 是段里最晚一条消息的时间（UTC）。认不出时间的段留空，别的材料也留空，看材料自己的更新时间。
- **搜到以后**：相邻两段都命中时各列一条，同一条长消息的几段合成一条。摘录里看得到命中的那句，消息再长也不从头截。
- **跟着正文改**（`src/context/sources/chunk-index.ts`）：来了新消息只重分最后一段，改了中间一条只重分有它的那几段。没变的段留着编号、向量和全文条目。
- **换了分法**：`sources.chat_cut` 记着这个群聊是按哪一版分的，比代码里的 `CHAT_CUT` 旧就由后台重分（`src/context/sources/jobs/recut.ts`）。最近有消息的群先做，做完一个再做下一个。一次写一小片，写完让路。最近写的 600 段里有 300 段还没有向量就停下来等，没开向量时不等。停掉服务不丢进度，下次启动接着做。

### 回答时常搜到却没人打开的知识页

近 30 天里，Wiki 知识页在回答检索的前十名里出现至少 10 次，期间从未打开或引用，回答时的融合分乘 0.7。开了重排，比较重排分时也用这个系数，负分除以 0.7。精确匹配标题、别名、页面路径或 ID 时照原分排序。

`search-log.ts` 按 `search_log.at` 读这 30 天的回答检索，每次检索每页只算一次。计数在内存里保留六小时（整段重读在主线程上，一天只做几次），期间新结果随记录累加。记下一次打开或引用，页面就恢复原分。检索时按候选页 ID 批量核对页面种类和别名。

[每晚抽检](context/quality.md)优先看这些页。数据页“知识用上了没有”列出当前页数和每页被搜到的次数。

### 向量和重排用云端接口

不安装本地模型也能使用向量检索和重排。两者可独立选择本地模型、内置云端接口或插件，向量还可以关闭。只有本人能修改这组设置和调用检测接口。

先在 AI 服务商中保存密钥，检索配置只写它的 id。密钥存在数据目录的 `secrets/ai-keys.json`，不进配置、快照、接口返回和日志。也可以使用 `apiKeyEnv` 指定的环境变量；选了 `keyRef` 时使用该服务商的密钥，不再读环境变量。地址优先取显式 `url`，其次取服务商的 `baseUrl`，最后取 `https://api.openai.com/v1`。地址填接口前缀，不带 `/embeddings` 或 `/rerank`。

```json
{
  "embeddings": {
    "provider": "api", "keyRef": "remote", "model": "embedding-model",
    "dimensions": 1024, "batch": 32, "timeoutMs": 5000
  },
  "rerank": {
    "enabled": true, "provider": "api", "top": 20, "maxTokens": 512,
    "api": { "keyRef": "remote", "model": "rerank-model", "timeoutMs": 5000 },
    "pluginPassiveThreshold": 0.3
  }
}
```

向量配置的保存和检测都支持部分更新。省略字段会沿用已保存值。传 `"keyRef": null` 切回环境变量，传 `"url": null` 恢复默认地址，传 `"dimensions": null` 使用模型默认维度。保存时按合并后实际使用的地址、模型和维度判断是否需要确认重建。

示例中的维度和门槛需按所选模型调整。`dimensions` 可省略，支持变长向量的模型才填写。向量一次请求的 `batch` 为 1–256，默认 32；`timeoutMs` 默认 5000 ms（1–120000 ms）。旧 `provider: "openai"` 读取时归一成 `api`，原有 `url` 和 `apiKeyEnv` 继续有效。

云端向量会收到材料分块、记忆正文和查询；云端重排会收到查询和候选正文。确认外发内容可接受后再启用。向量请求为 `POST <url>/embeddings`，包含 `model`、`input: string[]` 和可选 `dimensions`。宿主按批核对条数、索引、维度和有限数值，都对才归一化。429、5xx 和超时最多试三次，退避也包含在总时限内。其他 4xx 不重试。查询失败退回没有向量的检索。写入时服务只是不收其中几段，就找出这几段隔一阵单独再试，别的照常落库；整批都没成时保留积压，暂停 30 秒后再试，不切换模型（[后台怎么补](context/recall.md#向量在后台怎么补)）。

本地、云端和插件向量共享同一组索引。改变模型、维度或服务地址会清空旧的分块和记忆向量，并重新排队。关闭向量保留索引。通过 `PUT /api/settings` 保存时先返回 HTTP 409 和 `{ confirmation: "embedding-model", clear, rebuild, pending, token, to }`，配置仍未生效；确认后用相同内容和 `?confirmEmbedding=<token>` 再保存。同名服务返回不同长度时，查询降级、写入暂停，旧向量保留。核对服务后可重新保存当前向量配置，确认数量后按新维度重建。这个确认也用于本地模型。命令行换本地模型使用 `--confirm-rebuild <token>`，setup 向导会列出数量再询问。

重排请求为 `POST <url>/rerank`，内容是 `{ model, query, documents: string[], top_n }`。接受 `results` 或 `data` 数组，每项的分数接受 `relevance_score` 或 `score`，`index` 对应输入顺序。缺项、重复索引和无效分数使整次作废。候选最多为 `rerank.top`，每条按 `maxTokens × 2` 个 UTF-16 代码单元截断（约按两个字符一个 token 估算）。失败或超时保持融合后的顺序。

被动记忆默认不经过重排，打开 `memory.passive.rerank` 才用下面两个门槛。`passiveThreshold` 只用于本地重排。兼容键 `pluginPassiveThreshold` 现在表示所有非本地重排的门槛，可填任意有限分数；空着按原来的余弦门槛筛选，再按外部分数排序。插件回退到本地时使用本地门槛。更换云端或插件重排模型后，要按其分数重新校准门槛。

检测只发固定示例，不读库里的内容，也不保存配置或向量：

| 接口 | 请求体 | 返回 |
| --- | --- | --- |
| `POST /api/search/embeddings/test` | 未保存的 `embeddings` 字段；省略的字段沿用当前配置 | `{ ok, dimensions, elapsedMs, error }` |
| `POST /api/search/rerank/test` | 未保存的 `rerank` 字段，云端字段放在 `api` 下 | `{ ok, results: [{ index, score }], elapsedMs, error }`；成功时按分数降序 |
| `GET /api/search/providers` | 无 | `embeddings`、`rerank` 当前状态，以及 `embedders`、`retrievers`、`rerankers` 可选列表和 `config` |

检测失败返回 `ok: false` 和最多 500 字符的脱敏错误。向量状态包含来源、模型、维度、最近耗时和错误、`pending` 积压、按类拆开的 `queues`（`[{ id, label, pending, refused?, reason? }]`，关着的类不在里面）、`excludedSpaces`、`excludedReason`、`recut`（等着重新分段的群聊数）；`state` 为 `off / idle / ready / failed / paused / unavailable / model-changed`。重排状态包含当前来源、插件名称、`lastProvider` 实际评分来源、`lastMs` 和 `lastError`。插件自己算向量的注册方法和升级处理见 [plugins.md](plugins.md#自己算向量)。

网页入口在 **设置 → 知识 → 检索与记忆**。`web/src/modules/settings/views/Search.vue` 同时挂载两张卡。两者都能选本机模型或云端接口。有对应插件时还会列出插件，云端配置可以先点“试一下”再保存。

| 卡片 | 已接入的操作 | 实现 |
| --- | --- | --- |
| 向量检索 | 可以选“不用”。按类列出还差多少，显示错误、服务不收的条数和没有向量的空间。保存遇到 409 时列出清空和重算数量，点“换并重算”才带确认令牌重发 | `web/src/modules/search/components/EmbeddingSettings.vue` |
| 重排 | 开启后选择来源，调整条数、长度和超时。记忆重排及本机和非本机的门槛在“对话前带上相关记忆”里单独设 | `web/src/modules/search/components/RerankSettings.vue` |

### 检索结果和材料范围

结果带章节标题路径或所在函数，可以用 `read_source` 指定材料和行段补读。

**关注程度与标注**（`src/context/sources/intake/attention.ts`）。材料分四档：重点关注（检索权重 ×1.6，整理时先读）、一般（默认）、仅检索（×0.55，不交给整理）、忽略（不进检索、不整理，按 id 仍能读）。谁定的有先后：本人 > Agent > 规则，低的不覆盖高的。关注程度规则（条件和归档规则同一套写法）给新材料定级，也能用到已入库的材料。一份文档部分过时时，在行上加标注（已过时 / 有误 / 关键 / 备注 / 不检索，可写“以哪份为准”），标注随命中和 `read_source` 一起给出，过时和有误的命中附上 ref 指向的那几行（可读空间内，前 200 字）。系数按标注盖住命中片段的比例生效：`w ^ (强度 × 比例)`，w 为过时 0.5、有误 0.35、不检索 0.2、关键 1.3，比例 = 重叠行数 / 片段行数，至少 0.25，整份标注为 1；强度：本人的和本人确认过的 1，Agent 的待确认 0.5，被否定或失效的 0。本人的（或确认过的）“有误”“不检索”盖住片段一半以上（或整份）时片段直接不进结果。标注存 `quote`（被标段落，前 200 字）和 `quote_hash`：文档重读（`upsertSource`）后在新正文里找回这段（`anchor.ts` 的 `locate`，最近的同一段，其次以 quote 开头的窗口），找不到就记 `stale_at`，不参与排序，列进复核；聊天只追加，不处理。本人否定的标注 Agent 不能再加同一条。每次检索记下哪些标注影响了返回的结果（`source_note_hits`，本机统计），“待复核”（`GET /api/sources/review`）按它和目录下的份数排序。被引用次数（回答里的 `src:`，`source_cites`，加上引用它的 Wiki 页面数）给一点加分：`1 + 0.1 × min(1, ln(1+n) / ln(21))`，最多 ×1.1。没有定级、标注和引用时排序不变。

**材料目录**（`src/context/sources/catalog.ts`）。每份材料按种类有一条节点链，节点 key 稳定、标题可变：仓库路径 `dir:`；飞书知识库 `wiki:<知识库>` → `wn:<节点>`…（文档本身就是节点）；知识库外的云文档 `lark-drive` → `from:<链接它的材料>` 或“直接导入”；聊天 `chat:<类型>` → `chat:<会话>` → 各月份，会话的图片在 `chat:<会话>:images`；网页 `site:<域名>` → 路径首段；会议、日程按年月，笔记、工作文件、对话按月。知识库的层级存在 `wiki_nodes` / `wiki_spaces`：采集和只读目录的刷新（`lark-docs-refresh` 的 `metadataOnly`，`unchecked` 只挑没读过位置的）把读到的节点和全部祖先写进去，列子页面时看到的子节点也写进去；没采集的节点 `source_id` 为空，材料页显示为灰色，点“采集”走普通导入。迁移只用已有 meta 填表，不联网。空间的目录树建好后缓存在内存里，材料有变化时先局部更新，位置和顺序无法确定时再重建。没有知识库页面的空间跳过知识库查询。有页面的空间共享一份父子索引，沿树里已有的父节点补未采集的子节点。`GET /api/sources/tree?space=&node=` 每次返回一层（份数、各档数量、标注数），`list_sources(under, depth)`、`search(under)` 用同一棵树。关注程度可以设在节点上（`source_node_levels`，`setNodeLevel`）：子树里的材料和以后进来的都按最近的节点档，写进 `sources.node_level` 供检索在 SQL 里过滤；材料自己的档在同级或更高的人定时优先（本人的目录档压过 Agent 给单份定的档，本人给单份定的档压过目录档）。Agent 设的目录档本人可以确认或否定，否定后 Agent 不能再设同一档。

**重复材料**（`src/context/sources/links/duplicates.ts`）。同一篇飞书文档以 /docx/ 和 /wiki/ 两个链接各存了一份时，知识库那份留下：采集时 `importLarkDocument` 读到文档在知识库里就按 /wiki/ 链接保存，从知识库链接读到的文档若已有同一 document id 的 /docx/ 副本，就把那份的 uri 改成 /wiki/ 链接接着用（不新建）。以前留下的成对副本由显式任务合并（`mergeDuplicateDocs`，`omem lark docs-dedupe`、远程 `sources-merge-duplicates`，默认只列出）：每对一个事务，docx 那份的标注按段落移到知识库那份（找不到的记失效）、关注程度在更高的人定时带过去、其他表里指向它的 `source_id` 改过去，自身变成保留正文的墓碑（索引删掉），`source_aliases` 记下旧 id → 新 id 和移动了什么（`detail`）。旧 id 由 `getSource`、`read_source`、引用抽屉、分享快照、飞书引用链接和 Wiki 引用解析到新 id；正文里的 `src:<旧id>` 不改写。合并过的不再成对，重复执行没有影响。内容完全相同的不同文档不合并：检索时同一段只留排名最高的一份，`sameAs` 列出其余几份（命令面板可展开，工具输出“另有 N 份相同内容”）。同一个聊天或文档在几个空间各有一份（各人的副本、镜像）时按 `origin_key` 只显示一条，`elsewhere` 列出其余（“同一个聊天或文档另有 N 处”）；用户看不到的副本先去掉（`SearchOptions.visible`）。

**检索只负责给 Agent 线索**，回答前由 Agent 自己决定继续搜、读全文还是看 Wiki——不再由宿主替它做多轮规划。

## Agent 运行时

### 后端接入

`src/core/config.ts` 的 `builtinProfiles` 把内置启动配置排在一起。`src/kernel/agent/backends/availability.ts` 检查当前安装和授权，`src/kernel/agent/run/dispatch.ts` 负责实际调用。找到本机程序后，还要确认账号能用。

| 后端 | 怎样接入 | 工具和会话 |
| --- | --- | --- |
| 本机 ACP | `src/kernel/agent/backends/catalog.ts` 的 `acpCatalog` 在 2026-12-27 有 29 个内置条目，含 Codex、Claude Code 和 Gemini CLI。按登记的启动命令查找 | 通过标准输入输出连接，按 Agent 报告的能力传入 MCP 服务、选择模型和恢复会话 |
| 原生 CLI | `claude-cli` 用 `claude -p`。`codex-cli` 和 `traex-cli` 走各自的 `exec` 命令 | 由 `src/kernel/agent/backends/cli.ts` 调用，和同一账号的 ACP 后端共用额度 |
| 本机豆包 CLI | `doubao-cli` 单独登记。`src/adapters/backends/doubao/doubao-cli.ts` 从帮助信息识别能力 | 支持 `doubao acp serve` 就用 ACP 和 MCP。旧版用 `doubao -p` 读取最终答复，`--resume` 续聊，通过本轮专用命令调用工具 |
| 豆包 OpenAPI | `doubao` 使用飞书应用的用户授权。用 `omem doubao status` 检查权限，`omem doubao auth` 授权 | 会话在云端。默认只收到宿主提供的内容，工具由[探测和确认](kernel/external-access.md#豆包按人探测和运行票)决定 |

豆包 CLI 的多个终端会共用后台服务。omem 不把运行令牌放进这类进程的环境。ACP 模式下每次运行用不同的 MCP 服务名。清理临时会话时，支持 `doubao delete` 就用本机命令，旧版走已授权的 OpenAPI。清理失败的记录留在 `session_cleanup`，不扫描账号里的其他会话。

云端后端从 L1 起能核对原文。L2 经独立身份和本轮运行票调用获准的角色工具。L3 还需打开 Git 开关，才能接单仓库编码和只读评审。代码会进入云端沙箱。账号及任务限制见[豆包云端后端](adapters/doubao-cloud-backend.md)。

### 添加目录以外的 Agent

- **官方注册表**用 `omem agents registry` 查看，`omem agents add <id>` 添加。按注册表和平台选择 npx、uvx 或二进制程序。二进制下载到数据目录的 `agents/<id>/<版本>/`，注册表提供 SHA-256 时才对照校验。
- **自定义配置**写在 `agents.profiles`，也可以由信任并启用的插件[声明 ACP 后端](plugins.md)。`omem agents --all` 查看本机识别的命令和安装提示。
- **API key** 可以为兼容的 Agent 生成独立后端。`keyedProfiles` 复用对应程序的启动配置，`backendAvailable` 同时检查密钥和命令。语音、决策和图片等模型另走[模型服务](kernel/ai-models.md#三类模型)。

### 模型与排队

ACP 优先从会话的 config options 读取模型和思考强度，旧接口用 `session.models` 和 `session/set_model`。有些后端要选中某个模型才返回它支持的强度。探测时逐个切换，记进 `effortsByModel`，界面按所选模型列出。

- **服务端排队**期间，能上报队列的后端会显示位置和等待时间。这段时间不计入空闲超时。`agents.queueTimeoutMinutes` 控制默认等待时间，`agents.queue` 可按后端与模型覆盖。
- 同一账号的同一模型达到 `dailyAfter` 后会**暂时停用**，到下次重置时恢复。`GET /api/agents/load` 的 `queue` 返回次数和恢复时间。目录和插件还能声明只读额度命令，见[排队和额度](kernel/ai-models.md#服务端排队每日避让与额度读取)。
- **空闲超时**由 `src/kernel/agent/host/spawn.ts` 的 `idleTimeoutFor` 按后端配置 `idleTimeoutMs` 计算。一般默认 10 分钟，思考强度为 `xhigh` 时乘 2，`max` 时乘 3。豆包 CLI 的内置值是 30 分钟。
- **权限模式**按别名映射到各家后端，优先用 `category=mode` 配置，旧后端用 session modes。`agents.backendFullAccess` 按账号来源给本人和成员的可写 ACP 运行选择后端的完全访问模式。这个开关不影响只读和访客运行，也不影响影子运行与复盘。omem 的工具权限和沙箱仍生效。

### 工具与角色

`src/app/agent-tools.ts` 登记常驻工具，模块在自己的 `tools/` 里提供其他工具。ACP 通过 `newSession.mcpServers` 接入。能使用本机运行令牌的终端还可以通过 `omem tool` 调用同一套工具。

`src/agents/tool-help.ts` 按本轮实际可用的工具拆清单。不超过 `DIRECT_ALL`（30）个时全部列出。更多时直接列出 `CORE_TOOLS` 里的常用工具和角色交结果的工具。其余工具按用途列在 `omem_call` 里。直接列出的工具也可以通过 `Tool.brief` 精简不常用参数的说明。

`omem_help` 按分组、节名或工具名查 `skills/omem/references/`，能拿到用法和完整参数。调用仍须经过 `src/agents/tools.ts` 的 `callTool` 核对身份和权限。

角色说明在所属模块的 `roles/*.md`，共同约定在 `src/kernel/agent/roles/_common.md`。常驻角色由 `src/kernel/agent/role-catalog.ts` 定位，可关闭的模块在清单里登记角色。一个角色可以处理几种运行，例如 `item-follow` 会按场景读取跟进、收尾或临期预查的说明。角色用哪个后端可在 `agents.roles` 指定。

- **按场景选小节**。共同说明、内置角色（包括本人自定义的副本）、档案正文与工作约定使用同一套二级标题条件。在标题正下方写 `<!-- when: chat !awareness -->` 表示有人等回答且没有会话感知。另一行 `<!-- when: background flow-stage -->` 可以让后台流程阶段也读到这一节。每行所有词都要满足，多行任选其一。原有 `tools:` 和 `needs:` 仍须满足。没有条件的小节照常发送，未知场景词会报错。一行末尾也可以带 `<!-- tools: a b -->`，这次运行没有这些工具时去掉这一行；一节的列表里每行都带标注、又都去掉了，就不发这一节，还有别的行照发。
  - `chat` 与 `background` 互斥。本人或同事的对话用前者；盯群批次、唤醒、交办回传用后者，即使它们共用同一个问答会话。`ask`、`code`、`flow-review` 等取自运行类型，完整列表在 `src/kernel/agent/run/run-kinds.ts`。`memory-write` 表示最终工具集里有写入或更正记忆的工具。`awareness` 表示本轮带了 TurnContext 或相关工作的说明。`help` 表示这次能用 `omem_help` 按需读做法：有它的运行只带要点和去处，读不了的（工具不超过 30 个、只经 HTTP 调工具的）带全文。
  - 群里被 @ 的回复方式、同事提问和相关工作的提示随当轮消息发送。会话从对话切到后台、或又切回来时，继续原会话，在当轮消息补上适用的场景小节。运行的 `prompt.scene` 记录本轮场景词，`via` 和 `systemSent` 记录常驻说明的发送方式。
  - 查资料、写记忆、问本人、选择 AI、委派、编码评审、流程验收、飞书文档和关注、方案撰写与复盘的具体步骤放在 `skills/omem/references/`。角色说明标出什么时候读哪一节，按节名读：`omem_help("按任务选择 AI")`，终端可用 `omem tool help 节名`。主助手把很少用到的做法集中列在“不常做的事，先看做法”一节，每行写一种情形和要读的节名。
- **Agent 档案与技能**：本人或助理建的专门 Agent（`library/_agents`，可指定后端、工具、写权限、技能、额外 MCP、工作目录）用 `run_agent` 或 `/as` 调用；技能（`library/_skills`）按名称列在提示里，Agent 需要时用 `read_skill` 读取。

### 会话与清理

`src/kernel/agent/session/` 管会话。`threads.ts` 管理对话记录，`inbox.ts` 合并连发的消息并排队，`sessions.ts` 复用在线会话。断线后先尝试恢复，恢复不了再从摘要开新会话。普通问答在同一会话内串行，不同会话可以并行。

| 场景 | 处理方式 |
| --- | --- |
| 只发了图片、文件或转发内容 | 额外等 `contentWaitMs`，给补充文字留时间。飞书机器人按消息 ID 去重，重复投递不会多排一轮 |
| 助手还在处理时又收到消息 | 发起人在前三分钟补的话通常由 `src/loops/chat/steer.ts` 送入本轮。需要先问进度、转交或另办的消息，由 `src/loops/chat/front-desk.ts` 排一个独立的 `front` 运行 |
| 斜杠命令 | `src/loops/chat/commands.ts` 先处理命令。`/new 任务` 和 `/topic 任务` 再把任务交给模型 |
| 飞书另开话题 | `/topic` 从群聊或机器人私聊主界面开话题，已有话题内拒绝。拿到话题 ID 后绑定独立会话，进度和答案都回复到这个话题 |

**后台会话池**在 `src/kernel/agent/session/background-sessions.ts`。复用时要核对角色说明、账号与权限，也要核对模型设置、工作目录和额外 MCP 服务。启用了本轮专用沙箱或成员账号隔离时，单独启动。忙碌的会话不接第二个任务。

- **复用**要求上轮正常结束并报告有效上下文用量。默认用量不得超过窗口的 60%，也不得超过 120,000 个 token。`sessions.background.maxContextTokens` 设为 0 后只看比例。
- 复用时把**工具令牌**指向当前运行，只发时间和本轮独立任务。说明或范围变了就另开。默认空闲 60 分钟释放，池内超过 3 个时优先释放空闲最久的会话。
- **清理**由 `src/kernel/agent/session/session-cleanup.ts` 负责。拿到会话 ID 即登记。临时会话用完后清理，续聊、编码和评审会话在明确退役后清理。后台池正常停服时一并释放。
- ACP 后端声明支持 `session/delete` 时优先用它，未声明时才用配置的归档命令。删除失败留待**重试**。重启后按登记的账号和后端配置恢复清理，配置变化时不换另一个身份去删。登记表只留在本机。

### 身份与写权限

- [运行归属](restructure/identity.md)由 `src/kernel/identity/run-subjects.ts` 读取。运行可以为一名成员办事，用他自己的平台连接，AI 额度由另一个获准的账号承担。
- **成员权限**由全局角色和空间角色共同决定。工具清单按本轮身份裁剪，活动范围还要核对可访问空间和材料的可见性。成员可以在授权范围内维护知识、管理事项或交办编码，见[多人使用](kernel/multi-user.md)。
- 模型经工具**写入** omem，调用记在运行里。需要批准的操作通过 `src/kernel/tools/approval.ts` 向有决定权的人提问。提议的采纳和撤销另走 `src/kernel/proposals/`。

## 主要流程

### 1. 保存与问答
导入（文件/目录/URL/飞书文档/粘贴文本/聊天）→ 转文本（Markdown 直读；PDF/DOCX 调可选的 Docling 或 `pdftotext`；飞书走 `lark-cli`）→ 切片入索引 → 触发 `ingest` 角色：读新材料，查已有记忆与页面，决定新增/更新/作废记忆、更新相关 Wiki 页、建立或推进事项。设置和归档规则定不了放哪个空间的新材料，由同一次整理先判断归属（`classify_source`）再写，判到别的空间的交给那边的整理；整理不读的和要重新判断的交给 `archivist`（[archive-routing.md](loops/archive-routing.md)“整理时一起判断归属”）。

问答由 `assistant` 角色带工具调查后作答，答案带脚注引用。对话本身作为聊天材料保存，供后续“之前说过什么”。

### 2. 代码仓库 Wiki

聊天工具 `generate_wiki`、网页和 CLI 共用 `wiki/generate.ts` 入口。目标空间须可写，材料空间须可读，生成运行保存发起用户和只读范围；规划后每个写作子运行继承用户、材料范围和完整要求，不能扩大到新关联的空间。助手只负责发起与核验，正文由 Wiki 角色提交。当前实现以代码为准，文档补充背景和设计意图，冲突处标明过时说法。
1. `wiki-planner`：Agent 在仓库只读副本中自由浏览（原生工具），产出目录：每页的用户问题、类型（入门/机制/操作/参考）、入口文件。目录写入 `wiki/index.md`，人可在界面里改。
2. `wiki-writer`：逐页调查并写作，要求：先给一个真实例子走完整条路径，再讲概念和取舍，最后给“要改 X 去哪里”。引用落到文件行号。
3. `wiki-linter`：材料变化后检查受影响的页面（页面引用的材料哈希与写作时不同，或材料已删除），只改受影响的部分，仍然成立的用 `confirm_page` 记一笔。
4. `wiki-organizer`：把顶层散落的页面和直接放了 40 页以上的目录整理进目录（`move_page`，必要时给新目录写一页 `<目录>/index`）。
5. `wiki-checker`：写作运行里的页面发布前逐条核对（论断与引用、流程与代码、否定说法、相关空间的重复与冲突、写法和篇幅），结论交回写作者，最多 3 轮；写入时的确定性检查由宿主做（docs/v2/context/wiki-verify.md）。
6. `wiki-gate`：新写的页在核对之前判一次该不该单独成页，也用来找已发布的页里不必单独成页的（docs/v2/context/wiki-outline.md）。

**目录**：页面的路径就是目录，没有单独的目录表。网页的目录树由 `buildNav`（`wiki/store.ts`）从路径生成，目录名取自它自己的 `index` 页标题（点目录名打开这页），没有就用路径最后一段；空间的 `index` 是首页，不进树。`move_page`（`movePages`）移动页面或整个目录：内容和“引用的材料在写作时是什么状态”不变，旧路径写进页面的 `aliases` 并进 `page_aliases` 表（可从文件重建），其他页面里的 `[[链接]]` 和 `](wiki:…)` 改成新路径，`readPage` / `pageContext` 对旧路径也能打开。目录提纲里栏目的目录整个搬走时，栏目跟着改（docs/v2/context/wiki-outline.md“目录改名”）。全部改动一起成或者都不变，一次一个提交。重写页面（`writePage`）保留文件里已有的 `aliases`，写作者只给标题、摘要和类型时旧路径也不会丢；之前因重写丢掉的旧路径用 `restoreAliases` 从知识库的 Git 历史补回（远程 `wiki-restore-aliases`，默认只列出）。规划和写作角色按“页面按用户问题分目录、顶层只放总览入门”写 slug。

**收起和恢复**（`wiki/pages/shelved.ts`）。收起时把知识页从 `wiki/` 移到同一空间的 `shelved/`，在文件头写入 `shelved`（时间）、`shelvedBy`（用户 ID）和 `shelvedWhy`（原因）。`removeIndex` 清掉页面、全文索引、向量、别名和引用，别的页指向它的链接保留。按路径打开时从文件读取正文和可见范围。

恢复时去掉这三项，文件移回原处，由 `indexPage` 重新入库。页面 ID 仍是 `<空间>/<slug>`。两种操作都按批提交到知识库 Git，审计记录列出成功的路径。备份和设备拉取随 `library/` 带上这些文件。

**材料变化后的自动检查**（`wiki/upkeep.ts`）：宿主只决定什么时候、多少。每次有材料变化时开一个 30 分钟的防抖计时，另有启动 3 分钟后和每小时各看一次：某页引用的材料变了或被删，材料已安静 30 分钟，该页 24 小时内没被检查过，空间 3 小时内没跑过检查，就为这个空间排一个 `wiki-linter` 运行，一次最多 10 页（最久没处理的先）；聊天、会话、动态、会议这类只追加的材料变化不触发；空间设置 `autoLint: false` 关闭。顶层页面 ≥ 6 页或某目录直接页面 > 40 页时同样排 `wiki-organize`（6 小时一次，一轮没移动任何页面则一周后再看，`autoOrganize: false` 关闭）。手动检查（网页“现在检查全部”、`omem wiki lint`）不受这些限制。

### 3. 记忆与纠正
记忆只能经 `remember` / `supersede` / `forget` 工具写入。用户说“不对，是 120 元”时，Agent 找到旧记忆，调用 `supersede(old, new)`；旧记忆保留并标为失效。界面展示一条记忆的演变链。

记忆质量分三层，都不需要本人逐条看（`src/context/memory/quality.ts`）：

1. **写入检查**：`remember` / `supersede` 先过确定性规则——主体是免责/不确定、超长（默认 400 字以上；几条独立结论应拆开，整套规则或流程应写成页面）、转述材料（“截至…收录的《…》说明”）、“日期 + 某人说了什么”式事件复述、助理自己的汇报、运行流水、后台角色没有来源或来源不存在、与有效记忆几乎相同。不通过就把理由作为工具错误还给模型（该建事项、该 supersede、或者不记），并按模型记一笔拒绝。
2. **复核**：每小时 `memory-review` 运行把新写的 Agent 记忆交给 `memory-reviewer` 角色，盲评（看不到是哪个模型写的）后保留、改写（supersede）、拆分或撤回。复核的后端/模型在 `memory.review` 里单独配置，最好和写入的不是同一个。只有复核保留或本人写的经验、偏好会被放进每次运行的提示。
3. **按模型比较**：记忆记录写入它的后端、模型、强度和运行；`memory.compare` 让每次整理再用别的模型跑一遍（`ingest-shadow`），写入只记录到 `shadow_writes` 不生效，经过同样的检查和复核。网页“记忆 → 质量”和 `omem memories stats` 按模型给出写入、拒绝、复核结果，以及同一份材料各模型的写法对照。

记忆有目录（`memories.folder`，空间内的路径，最多三层，空字符串表示未归档），`memory_folders` 存每个目录的说明和暂时为空的目录（`src/context/memory/folders.ts`）。目录回答“这条属于哪个领域”，给人按层翻；标签只表达跨目录的人、项目、时期；类型（kind）是记忆的形态。`remember(folder, folder_description)` 写入时选目录，Agent 新建目录必须写说明，与同级目录只差空格或标点、超过三层、名字过长的会被拒绝；更正沿用原目录。`list_memory_folders` 查看目录树，`organize_memories` 新建、改说明、移动（连同版本链）、改名或合并、删除（内容上移一层）。`memory-organize` 运行每两小时把上次之后新出现的未归档记忆交给 `memory-organizer` 归档，每周看一遍整体结构；旧记忆一批 60 条接续处理。

记忆可以带标签（`tags`），Agent 档案写的经验和偏好默认只属于那个档案（`agent` 字段），其他档案看不到，助理能看到全部。主助手可用 `remember(agent="档案名")` 教任意档案、`recall(agent="…")` 查看该档案的专属记忆；网页档案详情可直接挂/卸技能、查看和撤回专属记忆。

### 4. 事项与跟进

事项有六种。工作线（`line`）把同一目标下的事放在一起。需要自己行动的记成待办（`todo`）、待决定（`decision`）或提醒（`reminder`）。涉及别人的进展，可以记成等待回复（`waiting`）或持续关注（`watch`）。类型和状态分开记。例如，等对方回话的事项办完后，类型仍是 `waiting`，状态变成 `done`。

- 需要按阶段推进时，给事项选[流程](loops/flows.md)。阶段决定接下来交给谁做、何时请人确认。[研究](loops/studies.md)用流程记录方向、试验和发现。
- [团队跟踪](loops/team-tracking.md)按空间订阅外部系统的单据，和本地事项关联。要跟进群里反复发生的同一类事，用[持续跟进](loops/situations.md)，每次发生单独记进展。

**自动收尾**由 `src/context/items/changes/expiry.ts` 判断。定时任务 `item-sweep` 默认每小时检查一次。工作线、按工作线展示的顶层事项，以及由持续跟进或长任务单独管理的事项，有各自的收尾条件。

| 情况 | 如何处理 |
| --- | --- |
| 一直没有新进展 | 从用户操作或时间线出现新依据时重新计算。默认待办和等待回复 14 天，待决定和关注 7 天。提醒默认多留 1 天，期限在 `items.days` 里调。设了截止或提醒时间的事项会留到相应时间过后 |
| 一天内将过期 | `item-settle` 在没有待核对的已办线索时，检查将过期的事项。有新依据可以保留，也可以放到“以后再说”，后者至少保留 90 天 |
| 已过期 | 记作 `expired`，与完成分开统计。新依据或备注能重新打开事项。启用功能前积压的事项先给主人预览，选好要留下的再调 `POST /api/items-expiry/backlog` 处理 |
| 有线索表明已经办过 | 按用户分别建 `item-settle` 运行。由 `item-follow` 角色用 `settle_items` 交处理决定和依据，可以完成、取消或保留 |

核对是否已办时，先读和事项或子项有关的[整理结果](context/source-findings.md)（`owner_reply`、`result` 或 `decision`）。没挂事项但引用了当事人后续回复的结果也算。整理没读过的行，直接核对同一会话或话题里的后续原话。待整理的批次最多等 12 小时。

`item_checks` 保存已看过的行和整理结果，作废的结果不再采用。核对主人的事项时，还会查他对来源消息回的表情。成员的事项不查表情。遇到 DONE 等完成标记，直接记为已办。

定时任务 `item-digest` 每天汇总已自动收尾的事项和工作线，误收的可以恢复。主人开启“今天”时，自己的清点并入那张卡片。通知的 `context` 保留发送时的来源，定时提醒用设定时的来源。后来补充的引用不会改掉已发通知的依据。

- 跨空间发现进展用 `itemDiscoverySpaces`，不扩大普通检索和写入范围。`item_update_proposals` 保存处理记录。主人的未完事项默认追加进展和引用，成员的等有写权限的人处理。已结束的事项不会因此重开。见 `src/context/items/changes/update-proposals.ts`。
- 纠正来源要保留旧来源和原因。历史关联维护先存 `item_repairs` 快照，再迁移选定的事件，保留其余事件共用的来源。旧交互先失效，卡片刷新成功且交互未变才重新开放。见[维护步骤](context/item-maintenance.md)。

### 4b. 变化记录

同一条群消息会被几路看到（采集整理、规则、有人找你、关注的批次、item-follow、巡检）。`item_changes` 统一保存变化记录，三件事保证“一件事只记一次、谁在管、本人说过什么”：

- **幂等写入**（`src/context/items/changes/changes.ts` `recordChange`，所有写入方走它）。键 = 来源 + 事项 + 变化类型。来源取各写入方都拿得到的：聊天的行换成飞书消息 id，文档的行用那几行文本的哈希（挪了位置还是同一个键），宿主自己的事件用自己的键（`problem:<id>`、`metric:<id>@<点的时间>`、`stage:<段>:<状态>@<时间>`、`review:<运行>`、`commits:<仓库>/<分支>@<运行>`、`meeting:<id>#L<行>`）；各写入方的来源表写在 `changes.ts` 开头。同一个键再来：说法相同不动；更具体的更新原行，`added` 记谁补了什么，`origin / run_id / at` 仍是最先记的那一个；本人处理过的不改说法；同一次运行交的两种说法、提议不同日期的是两条。一条变化写到最贴近的那件事项，线的时间线由 `lineTimeline` 汇总子项，不逐层各写一条。旧行没有键，读的时候照常。
- **处理归属**（`src/kernel/runs/handling.ts`）。飞书默认按人、按消息选一个入口负责回复（`replyClaim: single`）。`CLAIM_ORDER` 依次是直接 @ 机器人、规则、持续跟进、关注、有人找你。只读消息或记下变化不占回复机会。旧记录仍用 `REPLY_ORDER` 读，持续跟进的信号归在规则里。
  - `handled_messages` 记下各入口做了什么和产生的变化。让位时会记下原因。规则还要读 `rule_handled` 和 `rule_firings`。
  - 助手读群聊时从 `read_source` 看这一段的处理记录，从 `TurnContext.handled` 看本轮的触发消息。工作线上的每条变化都能查到记录人和补充人。
- **本人取舍**（`src/context/items/choices.ts`，表 `owner_choices`）。按人、种类、对象（事项、线、指标名、档案改动、会议和事项……的稳定标识或内容指纹）记保留 / 不要 / 以后再说 / 并进，带原因、期限和对象版本。回答提问的共同路径记下（提问上下文的 `choice`，或按处理器登记的读取），网页上的取舍在各自的领域函数里记。各域提出前查 `mayPropose`，“情况变了”的标准只写在 `CHANGED`：说过不用建的线名、说过还没完的线、说过不要的同名候选两周；指标换了查法、档案改动内容变了才再提；会议结果说过不记到某事的不再问。成员的取舍只影响自己。`TurnContext.choices` 带这条线最近的取舍。

会议结束后，会后整理用 `meeting_outcomes` 交决定、待办和没定的问题（`src/loops/improve/meeting-outcomes.ts`），宿主只写到已确认关联的事项（关注交给的事项、会议群挂的事项、会议记录已是其材料的事项），只是像的先问本人；不在宿主里从纪要抠决定。关注学到的案例和经验也给同群直接 @ 机器人的那一轮（`watch-trial.ts` `watchExperience` / `directExperience`，同一个选择和预算，访客不带）。

### 5. 交办 Agent

一次交办可以改多个仓库。宿主为每个仓库准备工作分支和工作区，编码 Agent 在同一任务里修改它们。托管的 Git worktree 用完归还，满足条件的下次可复用。见 `src/loops/coding/branch/workspaces.ts`。

1. 每轮改动提交到工作分支。宿主按仓库执行配置的检查，按[评审计划](loops/coding/review.md)核对改动。交办详情按仓库列出提交和差异，附检查输出和评审结论。
2. 确认时可以选仓库推送，或只确认、保留本地分支。推送逐个仓库执行，有 `origin` 的推到远端，没有的尝试在本地快进合入。一个仓库失败，先前推送的提交仍在远端。
3. `src/loops/coding/branch/code-branch.ts` 负责确认和归还工作区。旧交办仍可经 `src/loops/coding/run/apply.ts` 应用补丁。编码和评审如何接着跑，见[编码流程](loops/coding/coding-loop.md)。

工作区里新增和修改的文件索引到临时空间 `wt-<运行id>-<仓库空间>`，删除的文件只记路径。评审和后续问答用 `search`、`find_symbol` 就能查到改动。临时空间只读，普通空间列表里看不到。拉取可恢复的编码工作区时，`omem peer pull` 会带上对应材料。

**分支。** 仓库空间的索引可以按基线（默认远端默认分支的提交，不受目录检出影响）或按目录现状建，见 [code-index.md](context/code-index.md)；其他分支用同样的临时空间叠在仓库上：

- **评审已有分支**时，工具 `review_branch`、接口 `POST /api/review-branch` 和命令 `omem review-branch` 都创建 `code` 运行。`branches` 按仓库指定分支和基线。宿主分离检出分支，再用 `reset --soft` 回到分叉点，把要评审的差异放进暂存区。评审只出意见，清理工作区也不会改动原分支。
  - 还要对照别处的需求或代码时，传 `read_spaces`（运行输入 `readSpaces`）。评审和编码交办都按发起人的空间权限校验。
  - 按意见修改时，给 `delegate_code` 传 `from_branch`（`fromBranches`）。复用已有分支时，`changeBase` 按它与远端同名分支的共同提交计算差异。没有对应的远端提交时用开工时的提交，见 `src/loops/coding/branch/worktrees.ts`。
- **按分支检索**（`search` / `find_symbol` 的 `branch`、`/api/search?branch=`、`omem search --branch`）：`indexBranch` 用 `git show` 读分支相对基线新增和修改的文件（不检出），记下删除的文件，建分支索引空间 `br-<仓库>-<分支>`；分支或基线没动就不重读，仓库同步时更新，分支删了随清理删除。
- **叠加规则**：检索的空间里同时有仓库和它的工作区 / 分支索引时，仓库里被改过或删掉的同名文件不出现（`shadowedFiles`），读到的就是分支上的样子；只在明确列出这些空间时生效。不指定分支时检索只看仓库的基线：`space: "*"` 或不限空间的检索排除所有叠加索引，只有属于那次交办或分支评审的运行自动带上它自己的工作区索引（`withOverlays`、`runOverlaySpaces`）。工作区和分支索引跟着仓库的读权限走：能读仓库就能读它们。
- **过期**：交办结束（应用、确认、丢弃、被接替）时删掉它每一轮的工作区索引，14 天没动静的也删；按提交 sha 建的分支索引 3 天没用就删，没登记为“跟的分支”的 14 天；`repo-sync` 每小时和启动时清理。

### 5b. 多 Agent 协同与长任务
复杂的委派（要调查、产出较长、可能再交办、或中途要本人定夺）不再直接在主会话里跑：`run_agent` 带 `own_topic=true` 时建立一条“工作会话”（`src/context/work/agent-work.ts`）——网页里是主会话的子会话，飞书里是由原消息开出的新话题；工作会话以发起的 ask 运行为锚，记录轮次（累计最多 30 轮）。专门 Agent 的完整产出只留在工作会话；每轮完成（或失败）后，报告作为该 Agent 的消息放进工作会话，并在工作会话的通道里排一个“协调”回合（`ask` 带 `coordinate`）：主助手作为这项工作的负责人读报告，决定继续交办（可以换 Agent）、整理结论给本人、或请本人决定；本人在话题里的新消息和报告合并成同一回合。本人上次说话以后最多自动推进 `agents.autoAdvance.turns` 次（默认 6），到上限时工具拒绝再交办、提示词要求汇报。回复只发一处：工作会话已经是飞书话题时发在话题里，各 Agent 的完整报告折叠在同一张卡片下面；没有话题（网页、私聊）时发回主会话。同一个 Agent 的下一轮接着它上一轮的会话（`persistSession` + `resumeSessionId`），任务前面附上这项工作到目前为止的经过（本人的话、其他 Agent 的报告）。Agent 之间可以 `ask_agent` 同步请教（在提问的工具调用里直接运行，是一条可见的子运行，被请教的不能再请教或交办）。飞书里每个 Agent 的回合、请教和协调回合都有自己的原生思考气泡，按顺序显示在话题里（`lark-agent-cot.ts`）。编码交办停下（通过、到自动轮数上限、失败、无改动）时，发起的主助手在原会话接手一回合（`handoff`），不给编码工具，避免绕过轮数上限。话题键沿用飞书的 `omt_…` 原样（迁移会把旧的去前缀键改回来，并把同一话题的重复会话并到最早那个），本人在话题里的回复因此落在同一个工作会话；在话题里再委派会续在同一项工作上。主助手据此判断继续推进（`run_agent` 带 `work_id`，或 `own_topic=true` 不带 `name`，在原话题续轮，不新开）或请本人介入；在话题里本人直接回复即在工作会话里继续。简单一次性的委派仍直接回主会话。编码交办走自己的链和“编码交办”卡片（见 5）。

并行调查用 `dispatch_work` 把 2～6 个有独立验收条件的子任务挂到同一个工作会话。每块有稳定的 id，运行只是一次尝试。运行队列同时遵守会话、模型容量和每板并发限制（`agents.workBoard.concurrency` 默认 3）。主助手派出后结束回合。必选块全部交回报告、失败或取消后，宿主在原工作通道排一次验收；可选块晚到时更新任务板。主助手用 `work_review` 接受、标阻塞或退回，退回沿用原 id，可以换模型，每块最多重做两次。截止时间从每次派出算起，默认 30 分钟。运行超时或服务重启中断时记录失败原因，照常收齐验收。执行记录保存在本机的 `agent_work_tasks`，从 `src/context/work/work-board.ts` 读起。

跨设备任务仍挂在同一张任务板。每块可指定 `device`，默认 `mode: "borrow"` 借对方 ACP 在本机执行，只读本机工具与库；`remote` 在对方启动，用对方目录、库和账号。设备必须在线并支持派单协议，同名空间与配对映射权限必须在两边对上。远端档案按名字匹配，找不到用对方主助手；后端由对方选择，本机模型与强度是偏好。`remote` 默认只读，写模式只开放记忆、页面和事项，经对方工具令牌与空间权限裁剪。

两种模式都能通过宿主读取执行空间的材料、技能和已授权的平台。远端调查还可使用接活档案中标为 `readOnly: true` 的 MCP，认证信息留在接活设备。借后端只转发宿主工具调用。

接活任务的飞书读取由 `src/adapters/channels/lark/board-lark-read.ts` 按接活设备上现存材料的空间授权。文档链接、群和消息 ID 核验通过后才读取现文；任一目标无法归属到可读空间时，整条请求被拒绝。

接活走 `peerCommands` 的 `work-info`、`work-accept`、`work-status`、`work-cancel`，在既有 `POST /api/peer/exec` 内严格校验参数，不执行传来的 shell。`node.acceptWork` 是 off / read / write，默认 off；`node.acceptWorkFrom` 用配对令牌的公开标识覆盖。只接受配对令牌在对方映射为本人的设备；发起方自报身份不参与授权。

远端尝试以本地运行 id 作幂等键，对方只建一条运行。尝试记录设备、模式、期限、远端运行 id 与网页地址。本地表 `board_peer_polls` 只保存待轮询的尝试，按索引每批最多 4 条、约每 10 秒查询；请求期间租约 60 秒。短时失联继续查，超过一小时或到期记失败，允许重派。任务已取消或重派后，旧结果只记 `lateAt`。取消尽力发送，离线留待恢复后处理；对方还受原期限限制。本机重启继续轮询远端尝试。

远端回答与 token 用量并入本地运行。产物复用课题的证据传输：单文件 2 MB、合计 8 MB，文本超限带回开头，其他超限文件留在对方并附运行页。回答最多带回 64,000 字符。对方 `src:` 引用改成注明设备的文字；本地可读产物仍用本地引用。`readBoard` 与统一进度的 attempts 带 `deviceName`、`mode`、`remoteRunId`、`remoteUrl`、`deadline`、`lateAt`，飞书进度卡并列显示设备。跨设备编码交办和自动均衡另行设计。

运行详情顶层的 `board: { workId, taskId? }` 连接到 `GET /api/agent-work/:id/board`。任务板返回标题、发起运行、原会话、工作会话及按序排列的 `tasks`。每块的 `attempts` 按尝试时间排列，`backend` 和 `model` 记录实际执行配置，`device` 标识设备，`queuedMs` 和 `executionMs` 以毫秒计，`used` 取该运行最后一条上下文用量事件。整体 `status` 依次为 `running`、`review`、`summarized`，退回时重新进入执行阶段。必选块及已退回的块都已接受、阻塞或取消时即显示已汇总。订阅 `/api/events` 的 `{type:"work", workId}` 可刷新任务板，事件和查询均按发起运行的可见范围过滤。

过程消息（`agents.progress`，设置 → 通知与打扰 → 过程消息）：`messages` 默认 `milestones`。这一档下，协调回合（以及工作会话里的唤醒回合）若“只是接着推进”——这一轮里有运行以它的 id 排出下一轮（`queueAgentRound` 的 `queuedBy`，`run_agent` 新开和续轮都会带上）、这一轮没有给本人的提问或审批（`asks.run_id`）、回答的消息里没有本人自己的话、工作也不在等本人——回复只存进工作会话（`meta.progressOnly`），不发到飞书（`agent-work.ts` 的 `onlyMovedOn`，`jobs.ts` 的 `deliverCoordination`）。话题里改为一张原地更新的进度卡（`src/adapters/channels/lark/cards/lark-work-progress.ts`：第几轮、谁在做什么、最近一步、运行记录链接，卡片消息 id 存在发起 ask 运行的 `output.workProgress`）。做完（这一轮没排出下一轮）、问本人、交办失败或到上限、回答本人在话题里的话，照常发消息。`all` 保持每个协调回复都发。`thinking` 三档（`all` / `own` / `off`，默认 `own`）统一管两处起气泡的地方：回答消息的那一轮（`lark-progress.ts` 的 `startReplyProgress`，`bubble: false` 时只加“处理中”表情，不起气泡也不发兜底卡片）和后台运行（`lark-agent-cot.ts`）；`own` 只给回答本人自己消息的那一轮。交办时可借工具：`run_agent` 的 `extra_tools` 只能是发起这次交办的运行自己能用的工具（令牌里的工具清单，已去掉它被禁用的），以本人身份写飞书、在群里发消息、再交办和 `ROLE_TOOLS` 一律不借（`tools.ts` 的 `lendTools`）；借出的工具记在这一轮运行的 `input.extraTools`，运行时去掉这次运行被禁用的再作为 `addTools` 交给 `prepareRun`，之后照常按本人权限裁剪，空间范围不变。

### 6. 学习
从材料或对话生成卡片（问答/完形/例句），FSRS 调度；每日到期卡片在 Web 与机器人里复习（聊天里 `/review` 逐张出题打分）。学习目标（`src/loops/learn/goals.ts`）记录方向、每日张数和提醒时间：提醒前从该空间新材料出卡，反复忘的卡换角度补卡，统计记住率与连续天数。

### 6b. 存量材料的整理

新材料按采集设置交给 `ingest`。整批回溯的群聊或导入的知识库，可以从 **材料 → 整理**、`digest_sources` 或 `omem digest` 发起整理任务。进度保存在 `digest_jobs`，也可用远程命令 `digest-status` 查看。

| 做什么 | 角色和默认批量 | 结果 |
| --- | --- | --- |
| 分级 `triage` | `triager` 每批读 150 份材料的标题、目录和开头 | 标注材料的关注程度 |
| 精读 `digest` | `distiller` 每批最多 40 份，按约 15 万字分批，没附完的行可用 `read_source` 继续读 | 读重点和一般材料，写主题页和案例页，给材料加标注，按需记下经验。指定了档案时，排查经验记到该档案名下 |

新任务用发起人的账号。整理需要 `sources.digest`、`space.read`、`sources.view` 和 `memory.write`，分级还要 `sources.edit`。工作区临时空间不能整理。主人能在自己可读的空间查看、暂停或停止其他成员的任务，恢复和调速由发起人操作。

`src/context/memory/digest.ts` 在排批时检查权限。默认一次跑一批，`parallel` 可调，并行的批次各读不同材料。可以用 `after` 让精读等分级结束。已读材料按内容哈希记录，改过的重新读。每批结束和每 10 分钟的定时任务都会补排。连续 3 批失败，任务暂停并通知发起人。

### 7. 做梦（整理）
每晚（定时 `dream`，3:30；新库默认开，已有的库保持原来的开关）：合并重复记忆、标记冲突（两条同时有效又互相矛盾）、过期提醒、Wiki 断链与孤立页、从运行记录提炼可复用技能建议。从上次整理（kv `dream_at`）看起，第一次只看最近 7 天。存量整理（digest）写下的大批 experience 记忆按“同一空间与档案、向量相近”分组（每组成员都和组里第一条相近，不顺着近邻串成大组；没有向量时按同一材料），每晚先处理最大的几组（`src/context/memory/digest-merge.ts`），合并成一条可复用的结论或撤回，逐步消化。其余较早的有效记忆每晚轮到一批（`DREAM_STOCK_BATCH` = 80 条，位置记在 kv `dream_stock_cursor`，轮完从头再来），和当天变化的记忆一样找相近的对交给 dreamer 判断重复和冲突。空间关联候选的依赖迹象按依赖名整词匹配（package.json 看依赖字段，go.mod、Cargo.toml、pyproject、pom、gradle 各按自己的写法），多个空间发布同名包时不算；dreamer 判断无关的用 `relate_spaces` 的 `decline` 记下（表 `space_relation_declines`，记依据的类型、不计数字），之后只有出现新一类依据才再列出。报告取 Agent 的最后一条消息。定时任务的计时器错过了某次（或服务当时没在运行）：每分钟检查一次，上一个时间点过去 90 秒到 6 小时内还没跑的补跑一次并写日志，一小时内会再跑的高频任务和从没跑过的不补（`catchUpSchedules`）。后台任务的 Agent 刚启动就断开（EPIPE、connection closed，两分钟内、还没调用工具）时重试一次。记忆页“不足”一栏显示开关、上次整理时间和待合并条数，关着且有不足时提示一次。结果写进“整理报告”，变更走工具并可回滚（Git）。

## 界面

网页是 Vue 3 和 TypeScript 写的单页应用。`web/src/main.ts` 注册路由，`web/src/App.vue` 结合模块、空间权限和账号显示导航。页面开关见 `web/src/modules/pages.ts`，设计和团队跟踪等模块提供的路由见 `web/src/modules/index.ts`。

| 入口 | 怎么找 |
| --- | --- |
| 工作、流程 | 首页展示工作线（`lines`）。开不了首页时进入问答。主人在工作页选“按阶段”看流程，有权限的成员从“流程”打开看板。工作近况（`work`）另有开关 |
| 事项 | 在工作线、需要你决定、待办与提醒、等待回复、持续关注各栏找进行中的事。已完成、取消和过期的另列。详情里看时间线和来源 |
| 团队跟踪 | 工作和事项页都能打开，空间设置和账号页也有入口 |
| 问答、材料、记忆 | 问答点引用回到原文。材料按来源查看，聊天能定位到消息。记忆按目录和标签筛选，可核对旧版本 |
| Wiki | 目录选页，在正文里读图文，沿引用回到材料。页面可查看 Git 历史和版本差异 |
| 编码、设计 | 交办、方案、需求是编码页的三个页签，逐个判断权限和开关。界面原型和走查从“设计”进 |
| 进化、抽检、数据 | 在进化查看提议。主人还可以看变化记录，开启“评测与复盘”（`improve`）后可用评测集。抽检核对页面内容和材料定级。数据页按模块和权限显示用量、omem 自己和工作指标 |
| 运行 | 查看有权读取的运行、步骤和工具调用。编码交办还可查检查输出和评审结论 |

日常操作见[按任务找功能](../../site/guide/what-is-omem.md)。组件和交互约定见 [omem-design](../../.agents/skills/omem-design/SKILL.md)。

## 验证

- **代码 Wiki**：以本仓库与一个陌生开源仓库生成，人工按“能否讲清流程、找到修改入口”打分；问答用一组真实问题（不进索引）。
- **检索**用 `scripts/eval-retrieval.ts` 在同一份公开语料和问题上比较改动前后的 nDCG@10，列出对照组。脚本还报告 Recall@10、Recall@50、MRR@10 和每问平均耗时，见[评测记录](evaluation.md)。
- **记忆**：LongMemEval 的知识更新与时间推理子集抽样，比较答对率。
- **角色和工具**先用本地测试和假 Agent 验证。改运行时要保留 `test/fake-acp-agent.ts` 的测试路径。关键行为无法覆盖时，再选一两个问题交给真实 Agent。

## 多台设备

### 账号、配对和空间共享

| 需要做什么 | 怎么连 | 权限 |
| --- | --- | --- |
| 在另一台电脑用同一个服务 | `omem login` 后用 `omem tool` 或 `omem mcp`。可用 `--url` 指定地址或 `--remote` 选已保存的服务 | 按登录账号和空间授权，成员需要 `tools.external`。见[远程客户端](app/remote-clients.md) |
| 让自己的两台服务互相调用 | 用一次性配对码绑定双方公钥。完整版支持 `omem peer call` 和 `--peer` | 按主人的权限调用。新配对的请求从发起端到目标端都走 TLS 1.3，直连、反向连接和经设备中转都核对双方公钥 |
| 查别人开放的资料 | 对方按空间授权，本机用服务账号在线引用、取回单份材料或订阅镜像 | 在线引用只保存地址，每次打开向对方核对权限。同步订阅按变更更新镜像，见 `src/kernel/peers/federation.ts` |

远程命令登记在 `src/kernel/peers/peer-exec.ts` 的 `peerCommands`。模块也可以登记命令。每条命令校验参数，调用方不能传入任意 shell 脚本。

### 外部 Agent 怎么调工具

`src/kernel/agent/host/peer-agent.ts` 按调用者确定默认空间和可读范围，过滤未启用或无权使用的工具。普通客户端用 `/api/tools` 或 `/mcp`。配对设备用 `GET /api/peer/tools` 和 `POST /api/peer/tool`，只接受主人凭据。命令行直接读取配对信息，发起端的网页服务可以不开。

- **工具范围**从内置分组中选。排除插件、`PEER_DENY` 中的工具和大部分角色交结果的工具。允许检索和整理类写入，禁止直接对外发消息、改采集设置或批量生成知识页。`readOnly` 进一步限定到只读清单。分组和限制由 `test/kernel/peers/peer-tools.test.ts` 检查。
- **运行记录**按账号、调用方和会话名归到同一条 `peer-agent` 运行，空闲 15 分钟收尾，下次调用再打开。工具事件记录调用结果，写入另记 `tool-write`。`omem_help` 单独查说明时不会新建运行。调用方可以用 `--agent`、`--model`、`--effort` 标明自己用的模型与强度。
- **请对方运行 Agent** 时，`run_agent` 和 `ask_agent` 都把工作排到目标服务，先返回运行编号，再用 `read_run` 取结果。交给主助手时，工具范围仍受调用方限制。

外部 Agent 也能自己做分支评审或编码。对应的交结果工具列在 `PEER_REVIEW_TOOLS`，只能接着处理自己发起的工作。

| 入口 | 目标服务做到哪里 | 调用方接下来做什么 |
| --- | --- | --- |
| `review_branch` | 检出分支后为差异建索引，定好计划后进入 `awaiting-peer` | 用 `review_task` 分页读材料，按运行和评审项交 `submit_review`、`submit_change_points`。交齐后服务排队汇总 |
| `delegate_code` | 准备分支、工作区和依赖，进入 `awaiting-peer-code` | 通过 `code_workspace` 读写、提交或执行仓库允许的命令。交 `finish` 后服务接着检查、建索引和评审，见 `src/loops/coding/peer-code.ts` |

### 镜像和备份

自己的设备之间，主机保存原件，另一台可以订阅空间镜像。主人在镜像里写记忆、笔记或页面时，`src/kernel/peers/mesh-write.ts` 会把 `remember`、`supersede`、`forget`、`save_note` 和 `write_page` 转给主机，换算引用编号，写完再同步。

主机暂时连不上时，写入先存入 `fed_outbox`，下次同步时补发。主机明确拒绝的请求不自动重试。标注、关注程度和事项仍留在本机。其他人共享的镜像不支持转写。

`omem peer pull` 单向拉取，自动备份也走这条路。只有本人配对的设备能取快照。拉取方每次给出新的临时公钥，来源端用它封装本轮随机密钥。设备认证用的长期私钥不参与快照解密。设备同步不接受旧版明文协议。

`pull-snapshot.ts` 在独立进程的一次 SQLite 读事务中按表导出，跳过本机凭据、登录授权和采集状态。`secure/produce.ts` 把数据行、知识库、仓库历史和工作文件依次压缩、分块加密。来源端不生成明文数据库副本、补丁或归档。已检出的子模块和编码工作区各自保留独立的 Git 历史。

设备经双向认证的通道发送 `POST /api/peer/snapshot`，带协议版本、接收公钥和拉取范围。`GET /api/peer/snapshot/:id` 查进度，`GET …/:id/data` 按 `Range` 取已写完的密文块，`DELETE` 清除缓存。只有发起请求的配对设备能用这个编号。手动指定 SSH 主机时，命令行把同一套导出程序送给远端 Node，数据库只读。SSH 来源端能写入临时目录时会暂存密文，断线后按字节续传。

`pull-transfer.ts` 总是取数据库，`--only` 可选 `library`、`files`、`repos` 和 `runs`。合并时省去检索分块和代码大纲。材料与运行事件从上次成功拉取的时间往前一小时取，`--full` 取全部。附件清单随快照加密，只补本机缺少或没写完的，每批至多 500 个，单独用一把密钥。`--own` 还整份替换备份目录里的凭据类型、判断方案改动和评测题。

接收端验证所有块和结束标记后，再逐块解密、解压。清单保存在内存中。`tmp/pull-import/` 里的临时库按本机表结构接收记录，SQLite3MC 逐页加密。普通合并把各批写入放进同一个本机事务。整库替换先备份本机，再直接分批写入最终数据库。

预览时用单独的加密临时库模拟本机写入，不传文件正文。`assets/delta.ts` 比对已选文件的块摘要和 Git 对象编号。`assets/store.ts` 将文件路径、内容块和 Git 数据写入加密临时库。接收端在库里处理删除和引用，流式写到最终文件和 Git 仓库，不展开明文临时目录。断点和密钥的保留时间见[设备组网](./kernel/mesh.md)。

`pull-data.ts` 明确列出全部业务表：除了材料、记忆、事项、会话和运行，还合并规则、定时任务、归档和标注、结构化聊天、学习、记忆质量与召回、材料关联、评审与问题等记录。自增主键表使用 `sync_key` / `sync_updated_at` 跨设备识别与比较；导入时重新分配本地主键，换算问题合并关系和可操作的问题编号。旧副本按自然键对上后，设备本地 `pull_aliases` 保留标识映射。材料按空间和 URI 对上，普通正文取较新版本，聊天保留本机行号并追加远端缺行，加密临时库保存材料 ID 和行号的对应关系，数据库记录和 Wiki 文件据此换算引用。物理删除不传播，已有墓碑和撤回状态按记录更新。

`pull-repos.ts` 把新仓库放到 `repos/pulled/`，关联空间并换算运行和档案中的路径；已有仓库只在干净、同分支且可快进时更新，否则保留本机和远端分支、工作区副本。Wiki 和档案等走 Git 合并，冲突留本地并保存 `.remote` 文件。`--overwrite` 备份数据库、知识库、附件、运行目录和托管仓库，恢复失败则回滚；附件已在本机也会进入新库。配置、密钥、采集游标和服务状态不参与合并；检索索引重建，向量由本机补齐。新导入的任务规则、定时任务停用，存量整理暂停，排队和运行中的远端任务取消，不覆盖本机活跃任务的进程状态。覆盖模式同样停用任务规则和定时任务。

[组网方案](kernel/mesh.md)还列了后续设想。目前每个镜像空间只有一个主机写原件。采集和提醒也不能在一台离线时自动转给另一台。

## 实现状态

每项能力做到哪一步、入口文件在哪，在 [status.md](status.md)。那张表很长，按关键词搜对应的行，不用整份读；编码交办的失败与恢复、材料归档的数据路径两节也在那里。
