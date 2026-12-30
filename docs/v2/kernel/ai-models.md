# AI：API key、语音、决策、图片模型

设置 → 后端与模型 分五个子页：通用（后端、默认 AI 与档位、任务选型、并行、排队与兜底）、语音、决策、图片生成、API key。

Agent 仍是理解、调查、写作和编码的主体。语音、决策、图片三类模型由 omem 自己经 HTTP 调用，各自只做一件事，配好并通过检查后才启用对应的功能和技能。

## 服务端排队、每日避让与额度读取

`agents.queue` 按后端编号或来源（`sourceOf`）匹配，可再限定模型。模型规则覆盖同后端规则里填写的字段，其余沿用后端规则（同一后端或同一模型有几条规则时按先后合并）；未设置等待秒数时沿用 `agents.queueTimeoutMinutes`，未设置位置时沿用 `agents.queueMaxPosition`（默认 800，只对会报排队位置的后端起作用）。

设置页有两处入口：

- **默认值**：后端与模型 → 通用 → 排队与兜底 的“前方超过多少位就换”，写 `agents.queueMaxPosition`。
- **某个后端或模型**：该后端卡片“用量”里的“排队时前方超过 N 位就换别的后端”和每个模型行的“排队前方超过”，写 `agents.queue` 里对应规则的 `maxPosition`；留空就删掉这个字段，规则里的等待秒数和每日次数保持不变。只填了排队位置的模型行不写 `capacity.limits`。

模型规则按实际模型 ID 匹配。ACP 探测保存模型 ID 和显示名，选型前把点名的别名或显示名按 ACP 同一套匹配方式解析。会话报告当前模型或完成切换后，确认的 ID 直接用于排队阈值、每日避让、计数、额度窗口及成功清除；旧探测目录不会重新解释它。同一模型的标准写法、别名和已报告的默认模型共用计数与停用。

运行确认的新 ID 补进实际账号已有的缓存模型目录，保留检测时间和其他模型。列表、候选及后续查询优先匹配完整 ID，再匹配大小写和分隔符，最后做宽松匹配。恢复次数或重启服务后，这个 ID 仍保留，其他模型的停用只影响它们自己。

旧式 ACP 的当前模型值先与会话目录中的完整 ID 匹配。带斜杠的 ID 保留原样；只有完整值不在目录中，且后缀是后端列出或启动时已指定的强度，才拆成模型与强度。

| 字段 | 含义 |
| --- | --- |
| `profile` | 后端编号或 source，必填 |
| `model` | 可选；不填时覆盖该后端全部模型 |
| `maxWaitSeconds` | 正数；排队超过这些秒就停止当前模型 |
| `maxPosition` | 非负整数；队列位置超过此值立即停止，等于此值仍等待；不填用 `agents.queueMaxPosition` |
| `dailyAfter` | 正整数；同来源、同模型在本地一天里因排队放弃到这个次数，记为当天暂不可用 |

例如 `{ "agents": { "queue": [{ "profile": "backend-a", "maxWaitSeconds": 45, "maxPosition": 10, "dailyAfter": 3 }] } }`。保存走 `PUT /api/settings`，每次提交完整数组，`[]` 清空。

放弃以 `kind: "queue"` 交给现有备选链，状态包含后端、模型、位置和已等秒数。排队时间不计空闲；计时从进入队列开始，位置更新不延长预算。现有对话也会换备选，包括本人点名的 AI。自动选型的对话会保存接手后端供续聊；点名的会话保留原设置，下一轮仍按原指定选择。本次保留这些行为。

计数写进 kv 的 `agent_queue_abandoned`，用来源与模型区分，成员自有账号再按持有人隔离。排队后的 15 分钟短时冷却也按实际账号隔离；成员借用本人的登录时共用同一条冷却，成功运行或手动清除只恢复对应账号的模型。

排队冷却与后端故障、上游错误分开存放，后两者沿用原来的共享避让范围。自定义来源即使以 `queue:` 开头，也不会与其他后端的排队记录相撞，成功或手动恢复只清掉各自的记录。

到 `dailyAfter` 时复用 `markOutOfQuota`，只排除该模型；有该模型的每日额度窗口时按其重置时间，否则按配置时区的下一次 0 点恢复。其他模型保持可用。

每日排队避让在没有可用备选时仍生效。会话打开后才确认默认模型已停用时，也在发提示前停止，有备选就接手。已有停用的前置拦截不增加次数、不重新设置 15 分钟冷却，恢复时间保持原值。没有可用备选时结束这次尝试，说明恢复时间；到期或手动清除后恢复。短时故障仍按原来的排序和兜底规则处理。

编码续轮按省、标准、强组的完整配置成员判断原档位，再选择可用备选。同组有多个模型时，原模型每日避让后仍保留档位身份，同档或更高档的可用模型可以接手；思考强度须不低于原选择，类别范围和排除规则继续生效。排队超限直接尝试备选，不在原模型上再排一次；后端故障或原会话丢失仍先恢复一次原选择。

### 设置页需要的读数

`GET /api/agents/load` 增加 `queue: [{ source, model, day, abandonedToday, until?, message? }]`。`day` 按 `config.timezone` 计算，`until` 为 ISO 时间；有它表示因反复排队暂时避让。`model` 返回后端确认的实际 ID；后端未报告模型 ID 时为 `""`。仅本人返回这份读数。

设置页按模型呈现今日放弃次数、恢复时间和 `message`，本地午夜恢复时写“今天排队太多，明天 0 点再用”。

“现在可以用了”调 `DELETE /api/agents/quota/<encodeURIComponent(source + "|" + model)>`，同时清除该模型的推定停用、计数及短时故障冷却。排队冷却按传入的完整账号模型键精确删除；显式 source 与成员账号前缀均保留，其他来源、账号和模型的排队冷却不变。提供方真实额度仍按最近读数避让。

`list_ai_backends` 的每个后端增加 `queue` 数组，已知模型行也带对应 `queue`；暂不可用理由沿用 `models[].unavailable`。每日读数由原有 `quota.windows[]` 返回模型、已用百分比和重置时间。查询只读 kv 主键，不扫描运行事件表；现有接口权限不变。

### TraeX 实机核对（2026-11-30）

本机版本为 TRAE CLI 0.216.0，启动 `traex acp serve -c features.headless_queue_status=true`，经 ACP 新建会话、选择已用尽每日额度的模型，再发“仅回复 OK，不读文件、不调用工具”，12 秒后取消。原始队列结构如下，位置为本次观测值：

```json
{"sessionUpdate":"session_info_update","_meta":{"trae":{"queueStatus":{"model_quota_low_priority":true,"state":"waiting","position":257,"message":"Too many current requests. Your queue position is 257. Please wait for a while."}}}}
```

开始排队时 `state` 为 `queued`，`position` 和 `message` 为 null；随后为 `waiting`，位置从 257 降到 253。本次没有预计时长或重置时间字段。`model_quota_low_priority` 是模型额度导致的低优先级标记，本例同时核对到该模型每日额度已用 100%。omem 的每日避让按配置的放弃次数判断。

`traex models --json` 只显示模型说明与当前负载。后端的模型负载查询 可读每日额度：模型条目的 `business_metadata.internal_daily_usage` 提供 `usagePercent`、`resetTime`（Unix 秒），以及额度总量、已用量和剩余量；没有每日窗口的模型此字段为 null。本机两个模型缓存也有同样的结构。命令行及 ACP 初始化未列出独立的额度读取方法，使用模型目录读取即可，无需模型回合。2026-12-25 起 omem 不再读这个字段：只剩一个模型还报每日窗口，读数一直是 0%，没有影响过选择。

目录条目的 `quota` 声明只读命令、参数和字段路径，`quota-command.ts` 将输出映射为带 `model` / `models` 的 `QuotaWindow`，接入既有 `quotaAvoid`。模型名单来自目录，运行时不按后端名或模型名分支。声明同样供受信任插件使用，读取继承账号环境、账号沙箱和网络策略，限 20 秒、1 MiB；失败保留上次窗口和错误。只在提供方报出每日窗口的模型上使用额度避让。

### 软额度与模型负载（2026-12-05）

用完后仍能请求、只是排队优先级变低的是软额度，插件声明后端时在 `quota` 上写 `soft: true`。负载在映射里用 `loadPercent`、`queueSize`、`outQpm`、`totalQpm` 四个字段路径声明（TraeX 取 `business_metadata.load` 下的 `load_percent`、`queue_size`、`out_qpm`、`total_qpm`）。负载按模型存进同一份额度快照的 `loads`，单独记 `loadReadAt`；某个模型没有额度窗口时也照样留下负载。插件声明的后端写法相同。

**读取与新鲜度**

- 自动选型（`chooseAI`）、角色运行（`runRole`）和对话的每一轮在挑模型前，各对候选里声明了负载映射的账号刷新一次（`refreshLoads`）。自动选型直接刷新参与决策的候选，包括未限定 `use` 的自定义组和 `use` 指定组，再生成各组的状态说明。同一账号同时只跑一条命令。
- 读数超过 `agents.capacity.loadMaxAgeMinutes`（默认 3 分钟）就按“负载未知”处理，界面上数值显示为空。
- 读取失败时保留上次的额度窗口和负载读取时间，过一个新鲜度间隔再试，不走只读额度时的 6 小时退避。

**阈值**（都可在 `quotaBySource.<来源>` 下按账号覆盖）

| 配置 | 默认 | 作用 |
| --- | --- | --- |
| `loadMaxAgeMinutes` | 3 | 负载读数多久内算数 |
| `softQuotaLoadBelow` | 80 | 软额度用完后，负载低于它照常用 |
| `loadAvoidAbove` | 100 | 负载达到它，有备选时排到后面；也用来解除或延长排队冷却 |

**TraeX 只看负载**

- 映射里不写 `usedPercent`、`resetsAt`、`windowMinutes`，就是不报额度的后端（`quotaless`）：额度视图带 `loadOnly: true`，没有窗口；库里以前存的窗口不再算数。
- 要求“额度读得到”的地方不拦它：组里的 `quota: ok` 照常可用；成员借用本人登录、成员空间的后台任务用本人账号，只看账号策略和凭据出借设置。
- `skipLoadAbove: 200` 是上限。超过它时，即使没有其他候选也跳过；不到时负载不影响先后，`loadAvoidAbove` 对它不起作用。重新读到负载后，按这个上限判断是否解除排队冷却。
- 目录声明 `structuredQueue` 的后端只读排队事件。按登录、模型和本地日期累计成功等待时间、放弃等待时间。收到第一个位置后到排到为止至少一秒，才用这段时间和前进位数计算速度。
- 至少两次有效记录、本次位置观察满 15 秒后，用今天和本次较快的速度估算剩余时间。超过剩余预算的 1.25 倍就提前切换。位置上限、最长等待和每日放弃上限仍然生效。

**其他后端的规则**

1. 后端故障、上游错误、手动停用、因反复排队的每日避让、硬额度用完：照旧，负载不改变它们。
2. 排队超时后的 15 分钟冷却：只有读取时间晚于这次超时的负载读数才改它。低于 `loadAvoidAbove` 立刻解除；仍然不低于时，从这次读数起再冷却 15 分钟。
3. 负载不低于 `loadAvoidAbove`：有备选时排到后面（`acquire`、分组顺序、对话首选与故障后的备选链都一样，点名的 AI 在允许换的范围内也让），换模型的提示和选型记录写“某模型负载 N%，排队可能很久”；只剩它一个时照常用。空位选择和分组排序共用 `capacity.ts` 的 `pressureRank`：正常 0、额度紧张 1、高负载 2、故障 3；分组不可用为 4，时段和满员仍为 1。
4. 软额度用完：负载低于 `softQuotaLoadBelow` 照常用；负载在两个阈值之间或未知时，按“额度快用完”排在后面，原因写“额度用完·负载 N%”或“额度用完·负载未知”。
5. 硬额度（没写 `soft` 的）：用完和快用完的判断不变，低负载不会让它变得可用。

组里标了“额度充足时才用”（`quota: ok`）的项和成员借用本人登录的判断只看账号额度本身（`quotaPressure().plan`）。负载属于模型，换个账号也一样忙，所以负载高时这些项仍算可用，只是排到后面。

自动选型交给决策模型的各组说明后面带上候选的现状（额度用完、负载、排队人数、QPM，或“负载未知”），选型记录里被排除的候选写同样的原因。

**接口字段**：额度视图（`GET /api/ai/policy` 的 `backends[].quota`、`GET /api/agents/load` 的 `quota[]`、`list_ai_backends` 的 `quota`、`peer call <设备> agents`）新增 `soft`、`loadOnly`（不报额度时才有）、`loads`（`[{ model, loadPercent, queueSize, outQpm, totalQpm }]`，过期时数值为 `null`）、`loadReadAt` 和 `loadStale`。

## 按后端选择自身完全访问

`agents.backendFullAccess: string[]` 保存后端的 source。列出的 ACP 后端在本人和成员的可写运行（`allowWrites: true`）中，选择它自身的完全访问模式，运行状态沿用“完全访问”。同 source 的后端别名同样适用。

| 运行 | 新设置是否生效 |
| --- | --- |
| 本人或成员的可写 ACP 运行 | 生效 |
| 未列入 source 名单的后端 | 保持原模式 |
| 访客、影子、复盘对比、只读检查和评审 | 保持原模式 |
| 没有 ACP 权限模式的后端 | 保持原方式 |

`prepareRun` 先按现有规则计算 omem 的沙箱、可写范围及工具权限，再选择后端模式；新设置只改变传给 ACP 的完全访问标记。`acpWritable`、命令审批、操作规则和工具令牌保持原值。

这次后端开关命中的运行，优先从 `configOptions` 中 category 为 `mode` 的选项选择完全访问；找不到时回到 `session.modes`。其他运行沿用原来的 `session.modes` 角色模式路径，包括旧的角色和沙箱完全访问设置。两条路径共用 `pickMode` 别名；没有对应模式时在状态中说明。

**界面字段**：提供每个 source 的“后端自身完全访问”开关，保存完整 `agents.backendFullAccess` 数组，`[]` 关闭全部。该字段属于安全设置，仅本人可修改；可从 `GET /api/settings?section=security` 读取，仍经 `PUT /api/settings` 保存。说明文字应区分后端自身审批与 omem 的审批规则。

### TraeX 权限模式核对（2026-11-30）

0.216.0 的 ACP 同时提供 session modes 和 category=mode 配置：`default`（Workspace Edit）、`plan`（Plan）、`auto`（Auto）、`bypass_permissions`（Full Access）。实际调用 `session/set_config_option` 切到 `bypass_permissions` 成功，再切模型后仍保持此模式。

本机用 `sandbox_mode="read-only"` 和 `approval_policy="on-request"` 启动 ACP，再切到 `plan`，发起只读 `curl -I https://example.com`。第一次因网络受限失败，后端随后对联网重试发起自身自动审批，批准后返回 200；这说明只读用途仍可能触发它自己的审批。

ACP 提供的模式里没有“只读且不询问”。独立 CLI 有 `--sandbox read-only` 与 `--ask-for-approval never` 的启动参数组合，但它们不是这次会话提供的权限模式。只读运行继续现有选择，本设置不把它们改成完全访问。

## API key 与提供方

`config.ai.providers`：编号、名称、类型、接口地址（可选）、要生成的后端；第三方的 key 另有 Anthropic 格式地址（`anthropicUrl`）和后端可用的模型（`models`，第一个是默认；旧设置的单个 `model` 当作只有它一个）。key 不进 config.json，存在 `secrets/ai-keys.json`（权限 600，不随快照和拉取同步），网页只拿到后 4 位（`src/kernel/agent/ai/ai-keys.ts`）。删掉提供方时一起删掉它的 key。

| 类型 | 默认地址 | 能用于 |
| --- | --- | --- |
| `openai` | `https://api.openai.com/v1` | Codex、OpenCode 后端，语音、决策、图片。云端向量和重排可用提供方编号 `keyRef` 引用同一个 key |
| `anthropic` | `https://api.anthropic.com` | Claude Code、OpenCode 后端 |
| `typesafe` | `https://api.typesafe.ai` | 决策（Jev） |
| `openrouter` | `https://openrouter.ai/api` | 决策（Jev 等） |
| `cloudflare` | `https://api.cloudflare.com/client/v4/accounts/<账号 ID>/ai`（要填账号 ID；填了接口地址就替换这一整段） | 决策（Clef） |
| `ark`（火山方舟） | `https://ark.cn-beijing.volces.com/api/v3`；Anthropic 格式地址按方舟的规则（`…/api/v3` → `…/api/compatible`），也可手填 | Codex、Claude Code、OpenCode 后端；认得方舟的错误码（见下文“提供方的错误”） |
| `openai-compatible`（页面上叫“第三方（OpenAI 兼容）”，各家代理、自建的兼容服务） | 必须填写 OpenAI 格式地址；Anthropic 格式地址可选 | Codex、OpenCode 后端；填了 Anthropic 格式地址时还有 Claude Code。服务也实现了 OpenAI 的图片、语音接口时，图片和语音也能选它 |

以前按“OpenAI 兼容”添加的方舟 key，这一行有“改成火山方舟”按钮。

“检查”先发无需推理的请求。OpenAI、方舟和兼容接口用 `GET /models`，Anthropic 用 `GET /v1/models`，OpenRouter 用 `GET /v1/key`，Cloudflare 用 `GET …/ai/models/search`（同时确认 token 和账号）。TypeSafe 没有已知的免费检查接口，只看 key 是否填写。

第三方（方舟和 OpenAI 兼容）的 key 检查通过后再做两件事（`/api/ai/providers/:id/test`）：

- 没填 Anthropic 格式地址时，按顺序试 `GET <候选>/v1/models`（带 Bearer 和 `x-api-key`），返回模型列表的就是（`findAnthropicUrl`）：OpenAI 地址去掉末尾 `/v数字` 后加 `/compatible`（火山方舟：`…/api/v3` → `…/api/compatible`）、加 `/anthropic`、去掉后的根地址。找到后网页存进 `anthropicUrl`，Claude Code 后端随之出现。都不应时手填。
- 用后端可用的模型（添加过的前三个；没添加就用后端默认的那个）在每种格式各发一次最多 1 个 token 的请求（`tryBackendModel`），把服务的报错原样写出来。方舟的默认地址也不算“官方”：Codex、Claude Code 照第三方配置（自定义提供方、Bearer），不会连到 OpenAI。火山方舟有的账号不允许直接用模型 ID，只能用接入点 ID（`ep-…`，在方舟控制台“在线推理”里建；API key 列不出接入点，查接入点要火山引擎的 AK/SK）。检查时添加的全是接入点（或什么都没添加）的话，还会用列表里的一个模型名试一次：被拒（`ModelIDAccessDisabled`，不计费）就把这个 key 记为“只能用接入点”（模型列表缓存的 `endpointOnly`），模型名调通了就记为可以用模型名。只能用接入点的 key 不再从列表里取模型，API key 页那一块改叫“后端用的接入点”，只能手填 `ep-…`。接入点调通时，回答里的 `model` 是它背后的模型，按名字前缀对到列表里的模型（`endpoints`），接入点的思考强度和格式取自那个模型（`noteModelAccess`）。

### 用 API key 生成后端

每个 key 按它有的 API 格式生成后端（`config.ts` 的 `providerFormats`、`keyBackendsOf`、`keyedProfiles`）：OpenAI 格式给 `codex@<编号>`、`codex-cli@<编号>`、`opencode@<编号>`，Anthropic 格式给 `claude@<编号>`、`claude-cli@<编号>`（OpenCode 两种都行，有 OpenAI 格式时用它）。`openai` 只有 OpenAI 格式，`anthropic` 只有 Anthropic 格式，第三方有 OpenAI 格式，填了（或检查时找到）Anthropic 格式地址后两种都有。它们和内置的同名后端用同一个程序，区别是：

- 启动时把 key 放进后端配置 `keyVars` 列出的环境变量（`keyEnv`），key 不写进后端配置，也不出现在设置接口的返回里：
  - Claude Code：官方或 Anthropic 的 key 用 `ANTHROPIC_API_KEY`；第三方用 `ANTHROPIC_AUTH_TOKEN`（按 Bearer 发，方舟这类服务要这样），另设 `ANTHROPIC_BASE_URL`、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`，填了模型时 `ANTHROPIC_MODEL` 和 `ANTHROPIC_DEFAULT_OPUS/SONNET/HAIKU_MODEL`、`CLAUDE_CODE_SUBAGENT_MODEL` 都设成它。
  - Codex：官方地址同时设 `CODEX_API_KEY` 和 `OPENAI_API_KEY`（codex-acp 先读前者，`codex exec` 读前者）。其他地址（第三方，或改了地址的 OpenAI key）配成 Codex 自己的模型提供方 `omem-key`（Responses 接口，key 在 `OMEM_AI_KEY`）：ACP 版经 `CODEX_CONFIG` 和 `MODEL_PROVIDER`，命令行版经 `-c model_provider=… -c model_providers.omem-key={…}`。Codex 0.169 已经不读 `OPENAI_BASE_URL`（2026-11-26 实测仍发往 api.openai.com），以前写这个变量的做法不起作用。模型用后端配置的 `model`。
  - OpenCode：`OPENCODE_CONFIG_CONTENT` 里写一个提供方 `omem-key`（第三方用 `@ai-sdk/openai-compatible`，OpenAI 官方 `@ai-sdk/openai`，Anthropic `@ai-sdk/anthropic`）和模型，`apiKey` 写成 `{env:OMEM_AI_KEY}`，不动它自己的配置文件。没有模型时（第三方没填、Anthropic 的 key）不生成；OpenAI 的 key 默认用内置 Codex 的模型。
- 服务运行时，这些后端一律经 omem 转发（见下文）：地址是 `<omem>/api/ai/relay/<编号>/<后端>/<openai|anthropic>`，后端拿到的是 omem 发的令牌，不是 key（后端配置带 `keyRelay`）。没有服务时（测试、一次性命令）直接连提供方，地址写在 `env` 里（`ANTHROPIC_BASE_URL`，Codex 和 OpenCode 的另写 `OMEM_AI_BASE_URL`），出网策略据此放行（`egress-policy.ts` 的 `backendHosts`）。
- 第三方的 Claude Code 另设 `CLAUDE_CODE_MAX_RETRIES=3`：它默认重试十次、等好几分钟，限流时这段时间不如交给下一个后端。
- 第三方的后端只在这个 key 的模型上跑（`keyedProfiles` 给后端配置带上 `keyModels`），不用 Agent 自己那家的模型：API key 页那一行的“后端可用的模型”添加过的（可以多个，从列表里挑或手填接入点 ID，第一个是默认，可改），没添加就用模型列表里适合这个后端的全部模型（文字模型、不排除工具调用；列表写了格式时，Codex 要 Responses，Claude Code 要 Anthropic 格式，OpenCode 要 Chat），默认是其中第一个。列表写明了格式时，添加的模型不支持勾选的后端，页面直接提示。
- 通用页这些后端的“检测模型”返回的就是这些模型，不启动 Agent；每个模型的思考强度取自模型列表（方舟写在 `effort.supported_levels`，按 minimal、low、medium、high 排），列表没写的模型（例如接入点 ID）不列强度，用提供方的默认；在通用页选的默认模型只要还在其中就保留，其余配置始终跟着 key 生成。运行时选中的模型在启动时给出：Codex 经 `CODEX_CONFIG`，Claude Code 经 `ANTHROPIC_MODEL` 等变量，OpenCode 经 `OPENCODE_CONFIG_CONTENT`（`keyedModelEnv`），不再经 Agent 自己的模型列表切换。Codex 另外拿到模型列表里的上下文长度（`model_context_window`，ACP 版写进 `CODEX_CONFIG`，命令行版 `-c`）：它没有第三方模型的元数据，仍会提示“Model metadata … not found”，但压缩按这个长度来。试过给 Codex 写一份模型目录（`model_catalog_json`），提示照旧，还要带上 websocket、工具模式等一批 OpenAI 模型的设定，没有采用。
- 接入点 ID 不给人看：调通时记下它背后的模型（缓存的 `endpoints`），API key 页的模型、通用页的模型下拉、运行记录（`runs` 的 `ai.modelName`）、选型说明和“已连接”状态都显示模型名，启动和请求仍用接入点 ID（`modelDisplayName`）。
- 模型列表的 `modalities.input_modalities` 存为 `inputs`：API key 页的模型和模型下拉标“能看图片、视频”或“只读文字”；运行用的模型只读文字时，环境说明里告诉 Agent 遇到图片别用图片工具打开，直接说看不了。
- 第三方 key 的 Codex 用自己的 CODEX_HOME（数据目录 `agents/keyed/<后端>`），`config.toml` 关掉插件市场（启动时从 github.com 同步 `openai/plugins`）、远程模型目录、统计和更新检查；codex-acp 只把 `CODEX_CONFIG` 里的 hooks 传给 app-server 启动参数，这些开关只能写文件。出网白名单也不再放 OpenAI 自家的地址。2026-11-27 用记录代理核对：只读、可写、完全访问三种模式下 Codex 都只连转发地址，Claude Code（带 `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`）也只连转发地址；两者没有审批或自动复核类的模型请求，附带请求只有起标题（Codex 的 `codex_output_schema`、Claude Code 的 json_schema），都转到 key 的模型。
- 第三方 key 的 Claude Code 同样用自己的配置目录（`CLAUDE_CONFIG_DIR`，`settings.json` 里 `skipWebFetchPreflight`）：WebFetch 每次抓取前会先问 api.anthropic.com 这个域名能不能抓，关掉后只连目标网页。它的 auto 模式要到 Anthropic 的服务器上逐个检查动作，经第三方 key 连不上，所有要检查的动作都被拒绝（“Classifier unavailable”），所以这类后端落到 auto 时改用 default。
- 联网工具（2026-11-27 在方舟接入点上实测）：Codex 的 `web_search` 是 Responses 接口的服务端工具，方舟照常执行并返回结果；Codex 没有读网页的工具。Claude Code 的 WebSearch 是 Anthropic 格式的服务端工具，方舟同样能执行；WebFetch 由 Claude Code 自己下载网页、再让模型摘要，也可用。换用不支持这些服务端工具的提供方时搜索会失败，读网页仍可用 omem 的 `import_url`。
- Agent 自己发的附带请求点名的是它那家的模型（Codex 给会话起标题固定用 `gpt-5.6-luna`），第三方的 key 没有，转发时改成这个后端的默认模型（`ai-relay.ts` 的 `onKeyModels`）。
- 2026-11-27 实测（方舟的两个接入点，背后分别是 doubao-seed-evolving 和 deepseek-v4-1-flash）：Codex 发出的 `reasoning.effort`、Claude Code 发出的 `output_config.effort` 都是选的强度；两者都能用自己的图片工具把本地图片发给模型并答对颜色。
- 来源是 `key:<编号>`：额度、并发和“额度用完”跟本机登录的那个分开算；它没有套餐额度，设置 → 后端与模型 → 并行 的“账号额度”只列本机登录的 Codex、Claude Code。
- key 被删掉时这个后端算“未安装”，选了它的运行直接报错，不会悄悄改用本机登录。

### 每分钟请求与 token 限额

在 设置 → 后端与模型 → API key 那一行的“每分钟限额”里设置（`web/src/modules/agent/components/AiKeyLimits.vue`，按模型单独设的行从后端可用的模型里选，也可以手填接入点 ID），或在 `config.json` 的 `ai.providers[]` 给对应的 key 加 `limits`。RPM 和 TPM 分别填写正整数，也可以只设其中一个。默认值应用于该 key 上每个模型。按模型名或接入点 ID 配置 `limits.models` 时，只覆盖该模型填了的字段。

```json
{
  "id": "example",
  "kind": "ark",
  "backends": ["codex", "claude"],
  "models": ["ep-example"],
  "limits": {
    "rpm": 60,
    "tpm": 120000,
    "models": { "ep-example": { "rpm": 30 } }
  }
}
```

同一个提供方编号和请求里的模型 ID，在当前 omem 进程内共用一个队列。接入点调用用请求里的 `ep-…` 配置；页面显示的底层模型名用于辨认。请求排在队尾，到 RPM 和 TPM 都有位置才发。方舟按桶放行，其他提供方按滚动 60 秒窗口；单个请求预估超过整个 TPM 时照发，由上游判定。怎么放行、上下文到多少就压缩（`compactAt`、`compactTimes`）、排了多久在哪里看，见 [ai-key-limits.md](./ai-key-limits.md)。

除方舟外，若预估超过整个 TPM 且上游明确按 TPM 拒绝，对话不重发。后台在等待时限内最多再试一次，给输出预留量估得偏高的请求一次空窗口。仍被拒时，中转向客户端返回 400 和错误码 `omem_request_tpm`，响应头 `x-omem-relay-status` 保留上游状态码。运行按本轮限流处理，走已有备选，不把整个后端标成不可用。

方舟的 [突发流量处理最佳实践](https://docs.volcengine.com/docs/ark/traffic-burst-handling-best-practices?lang=zh) 说明普通 TPM 计入输入和输出，按主账号下的模型或推理接入点算。[常见问题](https://docs.volcengine.com/docs/ark/modelark-faq?lang=zh) 说明在收到请求时按输入和预估输出预扣。公开资料未说明输出预扣是否严格取请求上限、服务端窗口如何对齐，也未列出可依赖的剩余额度或重置时间响应头。真实流量试出来的是一个桶：按实际用量扣，每秒回补，命中缓存的输入也算。omem 做本地预算时，输入按请求体 UTF-8 字节数除以 4 估算，输出取 `max_completion_tokens`、`max_output_tokens`、`max_tokens` 之一。未填时普通生成预留 4096、决策 256，向量、重排和图片只预估输入。音频转写按 RPM 准入，有 token 用量才计入 TPM。多模态请求的估算与提供方分词、媒体折算可能不同，同账号其他 key 和进程的用量由方舟统一计算。

收到 JSON 或流式 `usage` 后按实际 token 修正，包含 Anthropic 的 `message_start` 输入和 `message_delta` 累计输出。配置限额或为运行采集用量时，方舟和 OpenAI 的流式 Chat 请求会让上游附带 `usage`。上游省略用量、流被中断或用量所在单个响应帧超过读取上限时，当前窗口沿用已有的计数。

数据页按运行统计用量。每轮优先用后端报的输入和输出。后端没报时，omem 累加这一轮中转请求收到的分项。请求开始时就记住它属于哪一轮，轮次结束后迟到的响应不会算进下一轮。只有 `total_tokens` 或上下文占用时，数据页仍算缺报。

生成的 Agent 后端经中转共用队列。决策、图片生成、HTTP 音频转写、引用 `keyRef` 的向量和重排、API key 检查里的单 token 试调用，也走这个队列。查询模型、验证 key、发现格式地址和创建语音连接凭证无需推理。WebRTC 语音会话建立后的推理由浏览器和提供方直接交换，omem 不在数据路径中。环境变量直连、自定义后端、没有启动中转的一次性命令以及其他 omem 进程各走自己的连接。

API key 检查逐一试调用已配置的格式。同一模型的两种格式共用额度，各次请求发往上游时才开始计 30 秒超时。

单模型的决策调用默认 30 秒，有备用模型时每家最多 15 秒。等待会用完本次时限时跳过该提供方，下次仍按原顺序尝试。全部因等待时限跳过时，是否判断按失败处理，`fallback: general` 转通用模型，`fallback: none` 按否处理。直连服务各自沿用原有调用时限。Agent 等待时中转保持同一 HTTP 请求，保留最终状态码。运行事件会写“按 API key 的限额等了 N 秒”，等的时候每分钟记一次。Codex 源码的流空闲默认值是 [300 秒](https://github.com/openai/codex/blob/main/codex-rs/model-provider-info/src/lib.rs)。Claude Code 的 [API 请求默认 600 秒](https://code.claude.com/docs/en/env-vars#look-up-the-variables-claude-code-reads)，[首字节和非流式时限](https://code.claude.com/docs/en/errors#no-response-from-api)还随版本和连接方式变化。默认时限给单次分钟等待留有余量。连续多批等待、上游生成时间和自行调短的客户端时限都会影响一次 HTTP 请求能等多久。

本人的 `GET /api/ai` 在每个 `providers[]` 返回 `limits` 和 `rateLimit`。后者是 `null`（未配置时），或包含以下字段：

- `waits.count`、`waits.ms` 是最近一小时结束的等待次数和累计毫秒数。
- `windows[]` 按近期发过或排队的模型列出 `model`、生效的 `rpm` / `tpm`、此刻窗口里的 `requests` / `tokens`、排队数 `queued`，以及 `nextReleaseAt` 和 `blockedUntil`（Unix 毫秒或 `null`）。`nextReleaseAt` 是当前最早一笔用量释放的时间，实际放行还取决于队列和剩余容量。

保存仍用 `PUT /api/settings` 的 `ai.providers`。设置对象随提供方保存，旧客户端没有传 `limits` 时保留原值，清空时传 `limits: null`。直接编辑配置文件时可删除 `limits`。现有 `relay` 继续提供近一小时的错误统计。

### 提供方的错误

Agent 拿到提供方的报错后，往往不带原来的错误码，只用自己的话说：Codex 把每个 429 变成回复里的一句“exceeded retry limit, last status: 429”，把 403 写成“unexpected status 403 …”，都算正常结束；Claude Code 对 429、5xx 要重试几分钟。所以 API key 生成的后端都经 omem 转发（`src/kernel/agent/ai/ai-relay.ts`，路由 `/api/ai/relay/…`，不经登录检查，只认这个后端的令牌；出网隔离的运行也放行这个路径）。omem 换上真正的 key，并将上游响应按原字节传回。遇到错误时，按提供方自己的错误码分类（`src/kernel/agent/ai/ai-errors.ts` 的 `classifyError`）：方舟、OpenAI、Anthropic、Cloudflare 各有一张码表，其他提供方按状态码和常见字眼判断。

| 类别 | 例子 | omem 怎么做 |
| --- | --- | --- |
| `rate` 限流 | 方舟 `RateLimitExceeded.EndpointRPMExceeded`、`ModelAccountTpmRateLimitExceeded`、`ServerOverloaded`；OpenAI `rate_limit_exceeded`；Anthropic `overloaded_error`；Cloudflare 3040 | 除了上面单次请求超过 TPM 的情况，有配置限额且上游明确报每分钟限额时，同模型的队列等 60 秒（方舟先等 15、30 秒），再用同一 key 和模型发。一般最多重试三轮，后台可在设置的等待时间内继续重试。一直被拒才把 429 交给 Agent 并按原逻辑避让 1 分钟，同时记下核对限额的提示。其他临时限流或未配置限额时，沿用 2、5、10 秒重试（提供方给了不超过 15 秒的 `Retry-After` 就按它）及原有的避让 |
| `daily` 每日用量 | 方舟 `ModelAccountTpdRateLimitExceeded`；OpenAI 写明 per day 的限流；Cloudflare 3036 | 改成 400 交给 Agent（没有 Agent 会重试 400，几秒内结束），这个 key 的后端停到本人时区的午夜 |
| `quota` 额度或欠费 | 方舟 `SetLimitExceeded`、`AccountQuotaExceeded`、`QuotaExceeded.*`、`AccountOverdueError`；OpenAI `insufficient_quota`；Anthropic `billing_error` | 改成 400；停到点“检查”通过为止（最多一天）；通知本人一次（同一个 key 6 小时内不重复） |
| `auth` key 被拒 | 方舟 `AuthenticationError`；OpenAI `invalid_api_key` | 同上，状态码不改 |
| `config` / `server` / `input` | 接入点不对、提供方出错、内容被拒 | 原样交给 Agent，只记录 |

运行失败时，dispatch 用转发在本次运行期间看到的错误改写失败原因（`relayFailure`）：限流算 `rate-limit`，每日用量、额度、key 被拒算 `quota` 并带恢复时间，额度和续跑沿用原有的“额度用完”处理。Codex 把 400 的报错原文当回复交回时，同样按这次运行转发看到的错误判为失败。另外，ACP 回合结束时，回复以 Codex 的那几句报错开头的，也算失败（`acp.ts` 的 `codexErrorReply`：429、5xx 和“high demand”算限流，其余算其他错误）。

API key 页每个 key 那一行写最近一小时各类错误的次数和最近一条，暂停时写“已暂停到 …”。点“检查”通过后，错误记录和额度暂停一起清掉（决策模型的暂停也清掉）。分钟计数继续随请求到期。

决策模型（`src/kernel/asks/decision.ts`）出错时用同一套分类：限流 1 分钟、提供方出错 5 分钟，这期间排到后面；每日用量到午夜、额度和 key 被拒一天，这期间不再问，记在 kv 的 `agent_quota_exhausted` 里，重启也有效，检查通过或“试一下”成功即恢复。能答的模型都在这种暂停里时抛 `DecisionCooling`，由各处按自己的兜底处理；错误也记进 API key 页的那一行。

**恢复时先放一个。** 暂停到期后，等着的不会一起发出去，重启后也一样：

| 等着的 | 谁先走 | 其余的什么时候走 |
| --- | --- | --- |
| 决策和一次性请求（`ai/key-resume.ts`） | 第一个请求 | 它有了回答，或 10 秒内没被拒，就一起放行；它又因为额度被拒，key 重新暂停，其余的一个不发；它连接断了或提供方出错，换下一个试。等的时间算在各自的时限里 |
| 每分钟限额的队列（`ai/ai-rate-limit.ts`） | 被拒后等够时间的第一个请求（方舟 15 秒起，其他一分钟） | 同上；后台请求被拒时，对话的回答不受影响 |
| Agent 运行（`backends/capacity.ts`） | 第一个运行，照常占一个并发位 | 它的模型开始干活（第一次思考或调用工具）或运行成功，其余的开始；还是没额度，等着的去用备用后端 |

试的结果只认提供方的回答，所以记录里的暂停到期后不马上删，等到有回答才删；一周没人用就清掉。

服务的环境里本来就有 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `CODEX_API_KEY` 时，所有 Agent 都会继承它，API key 页会提示。

其他支持自带 key 的 Agent（goose、Cline、Kilo、pi、DeepAgents、Factory Droid）各有各的配置方式，还没核对过启动方式，暂不自动生成，可以在通用页编辑后端配置的 `env`。Copilot、Cursor、Amp、Junie、Devin、Gemini CLI、Qwen Code 用自家账号或自家的 key。

## 三类模型

每类一个设置（`config.ai.voice` / `decision` / `image`）：提供方、模型（留空用默认），加上各自的参数。`categoryStatus` 判断能不能用：提供方存在、类型对得上、有 key、模型能确定。不能用时各页写明缺什么。

**检测账号里的模型**：添加或更换 key、点“检查”通过、或列表超过一天时，omem 读提供方的模型列表（OpenAI 和兼容接口 `GET /models`，OpenRouter `GET /v1/models`，Cloudflare `GET …/ai/models/search?search=clef`；TypeSafe、Anthropic 没有），存模型名到数据目录的 `cache/ai-models.json`（`refreshModels`）；列表写了模型支持哪些接口（火山方舟这类服务的 `api_supported`、`domain`、`features.tools`）时一并存下（`info`：`chat` / `responses` / `anthropic`、用途、能否调用工具）。API key 页那一行点“看 N 个模型”展开列表，可按名字筛选，每个模型标出支持的格式和用途。读失败时保留旧列表，API key 页那一行写“模型列表读取失败”。各模型字段（图片、语音 Live / Realtime、转写、委托、决策）按名字筛出合用的（`modelChoices`：图片 `gpt-image-*`，Live `gpt-live*`，Realtime `gpt-realtime*` 去掉 whisper / translate，转写含 transcribe / whisper，委托是 `gpt-数字` 开头的文字模型，OpenAI 决策只有 `gpt-6-luna`（Decisions API 只接受它，2026-11），Cloudflare 是 `clef*`），设置页给下拉选，列表里没有的可以“手填其他…”。

**留空 = 默认**：用这个字段列表里最新的模型（`newestOf`：名字里版本号最大的，带日期的快照不算；版本相同的几个，比如 `gpt-image-2.6-flare` 和 `-sunburst`、`clef` 和 `clef-flash`，取和内置默认同款的那个，再不行按名字排第一个）。列表为空或提供方没有列表时用内置默认（图片 `gpt-image-2.6-flare`、Live `gpt-live-1`、Realtime `gpt-realtime-2.1`、转写 `gpt-transcribe`、委托和 OpenAI 决策 `gpt-6-luna`、Jev `jev-latest`、Clef `clef-flash`）。OpenAI 的委托字段列的是全部文字模型，留空会用版本号最大的那个，要固定用便宜的就在下拉里选定。

### 语音

三个用处：

- **问答页语音输入**：输入框旁的麦克风，录下来交给 `/v1/audio/transcriptions`（默认 `gpt-transcribe`，`ai.voice.transcribeModel`），文字填进输入框，你再改再发。和选哪种实时接口无关。
- **语音对话**：问答页的波形按钮，和助理实时说话。它能用 omem 的只读工具（`list_spaces`、`search`、`read_source`、`recall`、`list_items`、`read_page`），在你能读的空间里查，说出依据的文档名。结束后对话记录存进 `voice_sessions`。
- **插件页面的语音**：清单写了 `voice: true` 的插件，页面可以开一段语音对话（docs/v2/plugins.md 的“语音”）。说明由插件给，不带工具。英语练习的“口语对话”就是这样做的：语音模型扮演场景里的另一个人，卡住时用中文问，结束后由插件的陪练按技能 `english-speaking` 评价并记进学习画像。（2026-11-11 之前它是导航里单独的“口语”页，由 `speaking-coach` 角色评价，已并入英语练习。）

#### GPT-Live 和 Realtime 的差别，以及 omem 怎么接

| | GPT-Live（`gpt-live-1`） | Realtime（`gpt-realtime-2.1`） |
| --- | --- | --- |
| 对话方式 | 全双工：边听边说，模型自己决定何时开口，插话它会停下 | 轮流：听到停顿（`semantic_vad`）后回答，说话时可以打断 |
| 推理和工具 | 语音层只管说话；查资料、调工具交给委托的 Responses 模型（`delegation: {type: "responses"}`，默认 `gpt-6-luna`，`ai.voice.delegateModel`），等结果时它会先应一声 | 同一个模型自己调用函数工具（`session.tools`） |
| 浏览器怎么连 | 没有临时凭证：浏览器把 SDP offer 发给 omem（`POST /api/voice/live/sdp`），omem 用 key 调 `POST /v1/live/sessions`（`transport: webrtc`），把 SDP answer 交回 | omem 用 key 调 `POST /v1/realtime/client_secrets`（整套会话配置放在这里，10 分钟有效），浏览器拿临时凭证把 SDP 发到 `/v1/realtime/calls` |
| 转写事件 | 双方都是流式：`session.input_transcript.delta` / `session.output_transcript.delta`，没有“结束”事件，对方开口就算换人 | 你的话整句到：`conversation.item.input_audio_transcription.completed`；它的话是 `response.output_audio_transcript.delta` / `.done` |
| 工具调用 | 包在 `response.event` 里的 `response.output_item.done`（`item.type = function_call`）；回 `response.item.create`（`function_call_output`）再 `response.create` | `response.function_call_arguments.done`；回 `conversation.item.create`（`function_call_output`）再 `response.create` |
| 计费 | 按会话分钟（另加委托模型的 token） | 按音频 token |

两种接口在网页里共用一套（`web/src/modules/chat/lib/voice.ts`）：麦克风是 WebRTC 音轨，事件走 `oai-events` 数据通道；差别只在怎么拿到 SDP answer 和读哪些事件，读出来统一成“你 / 它的一段话”和“要调用的工具”。工具由浏览器转给 omem（`POST /api/voice/tool`），按这个用户能读的空间执行，只放行上面那几个只读工具。key 始终不进浏览器。

插件的语音对话走插件自己的接口（`/api/plugins/<id>/voice/…`），说明是插件给的，不给工具，omem 也不保存记录。麦克风和连接在网页外壳里，插件页面只拿到转写。

GPT-Live 的“client 委托”（`delegation.type = "client"`，由应用自己处理请求、用 `session.commentary.append` 让它说结果）可以把整个 omem 主助手接进来，但主助手一次要几十秒，现在不用；以后要在语音里交办事情时再考虑。

### 决策

设置 → 后端与模型 → 决策 可配置多个模型（最多 9 个），用上移、下移调整顺序。第一个存为 `ai.decision.provider` / `model`，其余存为 `others`；`pick` 为 `fixed`（默认，按顺序先问第一个可用的）或 `random`（每次随机选一个可用的先问）。不可用的跳过，拒答或调用出错时自动问下一个；刚调用出错的模型在 5 分钟内排在其他模型之后。

决策模型当天额度用完时立刻提醒本人一次；其他错误（提供方出错、超时、返回不对）一小时内第三次才提醒。同一个模型一天一张卡，之后再出事只改这张卡、写第几次，最多一小时改一次；分钟限流自己会过，不提醒；欠费和 key 被拒由 API key 那条通知说。卡上写恢复时间、这期间换下一个决策模型还是改用通用模型，链到 设置 → 后端与模型 → 决策（`decision.ts` 的 `tellFailure`）。判断记录写明实际回答的提供方和模型，换过时另写“没答上，换了一个”。每行分别显示可用状态和缺少的配置。

只做有边界的判断：从几个选项里选一个、是或否，返回概率。方舟也支持同一批里的原生档位评分：返回各档概率和从零开始的档位期望，期望分不等于严重档的概率。

方舟复用 API key 页中类型为“火山方舟”的条目。在“决策 → 试一下”选本次提供方、填模型或接入点，可以试通后再保存，不改变默认顺序。支持模型名的 key 留空时选官方模型；已知只接受接入点 ID 的 key，只有缓存识别出唯一匹配的接入点才自动选，否则手填。显示“可用”只说明本机配置齐备，实际权限和模型能力以试调用为准。

方舟适配读取文本和结构化 JSON，使用同源 HTTPS 地址，把常规接口的 `/api/v3` 末尾替换为 `/api/v1/systemone`，添加 beta 请求头且不跟重定向。多模态输入暂不接。手动试用不更新后台决策的冷却或告警，请用虚构或脱敏材料；提供方可能按输入计费。参见[方舟公开 System One 文档](https://docs.volcengine.com/docs/ark/system-one-api?lang=zh)。

| 接口 | 地址 | 默认模型 |
| --- | --- | --- |
| OpenAI Decisions API | `POST https://api.openai.com/v1/decisions` | `gpt-6-luna` |
| 火山方舟（公开 System One beta） | `POST https://ark.cn-beijing.volces.com/api/v1/systemone` | `doubao-seed-2-1-lite-260915` 或已识别的接入点 |
| Jev（TypeSafe） | `POST https://api.typesafe.ai/v1/systemone` | `jev-latest` |
| Jev（OpenRouter） | `POST https://openrouter.ai/api/v1/systemone`（接受 `jev-latest` 这样的短名） | `jev-latest` |
| Clef（Cloudflare Workers AI） | `POST …/accounts/<账号 ID>/ai/run/@cf/cloudflare/<模型>` | `clef-flash` |
| StartLux-Decision（本机） | 本地服务的 `/v1/systemone` | `omem setup guard` 安装，omem 自己启停（`guard.modelDir`） |

Cloudflare 的 Clef 三个模型都和 Jev 用同一种格式（2026-11 查）：

| 模型 | 能读 | 上下文 | 说明 |
| --- | --- | --- | --- |
| `clef-flash` | 文字、JSON、图片 | 24K | 9B，最便宜（每百万输入 token $0.038） |
| `clef` | 文字、JSON、图片 | 64K | 27B，更准 |
| `clef-omni` | 文字、JSON、图片、音频、视频 | 64K | 30B-A3B，每百万输入 token $0.15 |

模型可以写短名（`clef-omni`），也可以写 `@cf/cloudflare/clef-omni`；请求体里的 `model` 一律发短名（Workers AI 要求它和地址里的模型一致）。返回可能包在 Cloudflare 的 `{result, success, errors}` 里，omem 两种都认。

两种格式（`src/kernel/asks/decision.ts`）：

- **OpenAI**：`{model, input, questions: [{type, name, instructions, choices: [{value, description}]}]}`，`input` 是文字或 `input_json`；是 / 否用 `predicate`，回 `probability`；选择回 `choice`、`probabilities: [{value, probability}]`、`confidence`。答案是数组，按 `name` 对上。
- **System One**（Jev、Clef、StartLux）：`{model, state, questions: {<编号>: {type, instructions, criteria: {选项: 说明}}}}`；是 / 否用 `noul`（`criteria: {true, false}`），回 `noul`；选择回 `choice`、`probabilities: {选项: 概率}`。StartLux 的是 / 否改问成两个选项的 `choice`，评测里这样更准（../context/judge-models.md），它的 `state` 要是对象。
- **图片、音频、视频**：`decide` 的 `media`（`images` / `audio` / `videos`，每项是 data URL，例如 `data:image/png;base64,…`）原样放进 System One 请求体的同名字段。哪个模型读什么由 `decisionMedia`（`ai-keys.ts`）决定，现在只有 Clef：`clef-flash`、`clef` 读图片，`clef-omni` 还读音频（wav / mp3，最多 4 段、每段 5 分钟）和视频（mp4 / webm，最多 2 段、每段 1 分钟）；图片最多 4 张。配的模型不读的媒体，`decide` 直接报错，不悄悄丢掉只按文字判断。设置页决策的状态行写明除文字外还读什么。现在的调用方（规则判断、访客把关）只传文字。
- 拒绝回答（`type: "refusal"`）、HTTP 出错、返回的不是 JSON，都算出错。

omem 统一成“材料 + 问题 + 选项 → 选中的一项和每项概率”（`decide`），是 / 否另有 `judgeYesNo`：规则要求用决策模型且配好了就用它，没配好就用通用模型；出错时 `fallback` 是 `general` 就改用通用模型（理由前写明“决策模型出错，改用通用模型”），是 `none` 就按“否”处理。决策模型不写理由，记录里写成“决策模型（提供方 · 模型）：是 0.91”。各家的概率口径不同，门槛要按场景校准；下面四个场景对冒险答案另设最低概率，其他调用仍用模型原来的选择。

同一份材料上的几道题如果不依赖彼此的答案，可以用 `decideMany(app, material, { 题名: question }, opts)` 合成一次请求，按题名取回结果；最多 8 题，超出直接报错，空批不请求。每个模型都收到完整的一批；漏答任何一题都算调用出错，丢掉这次的全部答案，将该模型排到后面 5 分钟，再用下一个模型重问整批。显式拒答也会换模型，但不触发冷却。`decideSceneMany` 的每一题传 `{ question, scene?, ref?, sources? }`：有场景的单独套门槛、写一条 `decisions`，即使材料相同也各存一份按原规则截短的材料；无场景的只返回原答案，不留记录。设置的“试一下”和命令行回放仍逐题调用。

用在哪里：

- **巡检预筛**：默认每 15 分钟巡检时，先看关注、等待中的事项、新材料标题和短片段（聊天取末尾，其他取开头）、事项来源、已发通知和本人此刻的状态。判断无关就不启动助手，运行安静结束并记录预筛结论；跳过的材料默认每 12 小时由助手补看一次，补看不再预筛。设置 → 定时任务，点开“巡检”那一行可关闭或设置 1–72 小时的补看间隔（`heartbeat.gate` / `heartbeat.sweepHours`）。没有决策模型、调用失败或新材料超过 30 份时直接交给助手，到期提醒仍由宿主直接发送。
- **旁听预筛**（会议规则的 `listenPrefilter`，默认开）：会议旁听到了该看的时候，先把本人、规则、要留意的、在会的人和这一段说的（取末尾约 8000 字）交给决策模型，问有没有点本人的名、分给本人的事、改变本人工作的决定（打开“主动查”时还问有没有值得查的具体问题）。判为不用看就不起运行、不推进已读位置，这一段和下一段一起再判断；没有决策模型或调用失败时照常交给 Agent。
- **持续跟进归属**（`situation`）：持续跟进的规则又来一条信号、已有几回在进行时，选它属于哪一回、新的一次还是不相关。每个候选带开始时的信号和与新信号共有的链接、长编号（[持续跟进](../loops/situations.md)）。选“新的一次”的概率不到门槛（默认 0.5）时并进概率最高的那一回；没给概率时照模型的选择。
- **流程卡点复核**（`flow-blocker`）：合批给出卡点等待说明和新事实摘要。模型认为新情况可能解除或改变卡点且把握达到门槛（默认 0.7）时，才安排助手核对这一步的进展。模型不可用时保留原巡检和交付触发。
- **输出检查**（`output-check`）：文字写出去之前，模板和“给谁看”里写清了两种样子的问题一次问完，每题在“做到”“没做到”（有的多一个“不适用”）里选。选了“没做到”且把握达到门槛（默认 0.7）才算没过（[输出检查](output-check.md)）。最多等 8 秒，没有决策模型或出错时只用程序筛的结果。
- **规则**：`judge` 为 `ai` / `code+ai` 的判断和“模型判断”这一步（`check` 动作），按规则的 `judgeWith`：`decision`（默认，决策模型优先）或 `general`（通用模型读完规则和讨论再判断，会写理由）。材料是规则原话、已满足的条件、事件和所在的讨论。规则页“用哪个模型判断”可选，并显示现在有没有可用的决策模型。
- **运行前选 AI**（`agents.routing.choose`，../architecture.md 的“运行前自动选 AI”）：选项是“按原来的设置”和任务选型的各候选，每项写着适用说明、占用和账号额度，取概率最高的一项，并按各项的概率排出整个顺序（通用模型直接给 `order`），作为这次运行换后端的顺序（`ChooseResult.order`，排在 `failoverProfiles` 的静态顺序前面）；对话、规则交给的 Agent、交办和后台任务分别设不选 / 有决策模型时选 / 总是选。快用完（`quotaAvoid`）、刚出故障（`downReason`）、被排除（上限 0、额度用完、到了每天上限）的候选不进选项，写进记录的 `left`，免得选中后又被 `acquire` 排到后面。每次运行都记一条 `status` 事件，带 `choice`（`choose-ai.ts` 的 `ChoiceRecord`：`outcome` 为 chosen / kept / skipped / failed、`current`、`picked`、`by`、`reason`、`options`、`left`），没选的也写原因（关着、没有候选、没有决策模型、点名了 AI、接着之前的会话、编码和评审）；换后端的 `status` 事件带 `failover`（`from`、`to`、`why`、`orderBy`、`orderReason`、`pinned`、`chosen`）。
- **成员选型**：成员可用 `/agent`、`/model` 指定自己的会话或个人默认，也可在 **账号 → 个人 AI 设置** 写一段偏好。运行前选型把成员偏好、本人的总体偏好和候选适用说明一起交给决策模型。候选按这次实际能用的账号评估额度。本人额度紧张但有成员账号时，仍可选同一后端。指定后的登录与等待顺序见 [成员 AI 账号](agent-accounts.md#3-运行时怎么选账号)。
- **换后端的顺序**：会在多个后端 / 模型之间取下一个的地方——`failoverProfiles` 的链（本次的 AI、原来的 AI、角色在其他后端配的模型、兜底列表、候选）、`acquire` 把快用完 / 刚出故障的排到后面后取谁、点名的 AI 不可用时的回退、崩溃 / 看门狗 / 上游出错后的接手——都按同一条链走。经过运行前选 AI 的运行，链的前面是选型给出的排序；没经过的（点名了 AI、这类运行不选、没有决策模型）在第一次要换时（第一个 AI 将被排到后面，或它失败了）调一次 `fallbackOrder`：决策模型按总体偏好和候选说明给剩下的排序，按“场景 + 由谁做 + 剩下的选项”缓存 10 分钟，同类运行不再问；没有决策模型、没有选型说明或它出错时保留静态顺序。已排除（上限 0、额度用完、到了每天上限）的仍然跳过，冷却中的仍由 `acquire` 排到后面。记录里的 `orderBy` 是“决策模型按选型说明排的顺序 / 通用模型按选型说明排的顺序 / 设置里的静态顺序（没有决策模型时）”。
- **访客提问的把关**（`ai.decision.gatekeeper`，默认开）：三个选项回答 / 拒绝 / 不理，说明取自 `gatekeeper` 角色。拒绝时回固定的一句（群里“这个需要机器人的主人同意，已经去问了。”，私聊或机器人“这个我不能帮忙。”）。出错时按 `fallback` 交给 `gatekeeper` 角色，或者不理。
- 设置 → 后端与模型 → 决策 有“试一下”：填材料、问题和选项（不填就是是 / 否），看选中的一项、每项概率、用时。

需要读很多材料、调用工具才能判断的事，不交给决策模型。

#### 按场景记录、门槛与回放（2026-11-15）

`decideScene` 包装 `decide`，不改模型顺序、换用、冷却、媒体或出错后的处理。模型选中下面的冒险选项，却没有达到门槛时，调用方采用谨慎选项，并在运行理由里说明原答案、概率、门槛和改判。默认值和设置页、报告都来自 `src/kernel/asks/decision-scenes.ts` 的 `DECISION_SCENES`（`decision-log.ts` 同时导出）。

| 场景 | 问题 | 冒险选项 | 谨慎选项 | 默认门槛 |
| --- | --- | --- | --- | --- |
| `heartbeat` · 要不要起一次巡检 | 新材料要不要看 | `no` · 不用看 | `yes` · 要看 | 0.6 |
| `watch` · 关注的群有新消息要不要看 | 这一批群聊要不要看 | `no` · 不用看 | `yes` · 要看 | 0.6 |
| `meeting` · 会上这一段要不要听 | 会上这一段要不要交给旁听的 Agent | `no` · 不用看 | `yes` · 要看 | 0.6 |
| `triage` · 有人找你 | 这条消息怎么处理 | `ignore` · 不用管 | `notify` · 简短提醒 | 0.6 |
| `step-ask` · 下一步要不要来问你 | 事项的这一步值不值得发卡问本人（../loops/flows.md） | `ask` · 发卡问你 | `record` · 只记着 | 0.8 |
| `meeting-outcomes` · 会议结果要不要记到事项上 | 会上的结果是不是这件事的 | `record` · 记上 | `skip` · 留在纪要里 | 0.7 |
| `progress` · 直接答复 | 查清后能不能不经本人拍板就答复 | `yes` · 能直接答复 | `no` · 要本人定 | 0.7 |
| `firstlook` · 帮你回复的结论 | 快模型说答完了，是不是真的够了（../loops/first-look.md） | `yes` · 够了 | `no` · 接着查 | 0.7 |

设置 → 后端与模型 → 决策可分别改 `ai.decision.thresholds` 的各项，只接受 0.5–0.99；旧配置加载时补默认值。分诊的“交给谁”仍直接调用 `decide`，不套场景门槛。

**门槛按人**（2026-12-25）：判的是“要不要打扰这个人、要不要替他做”的场景，成员能给自己另定。

- **名单**写在场景定义的 `personal` 字段：`triage`、`progress`、`item`、`follow`、`step-ask`、`watch`。值是它在账号页跟着哪份判断方案，`watch` 没有方案，单独列。共享整理类不按人。`notify-known`、`meeting-outcomes`、`meeting`、`firstlook`、`situation` 只替本人判，成员轮不到，也不在名单里。
- **取值**都经 `sceneThreshold(app, 场景, 替谁判)`：本人和共享场景取实例设置；成员取 `users.settings.thresholds` 里自己设的，没设的、账号停用的取实例设置。层级写在 `setting-levels.ts`。
- **传人**：直接问的（`decideScene`、`decideSceneMany`、`alsoAsk`）带 `userId`；走判断方案的由 `effectiveDecisionPlan` 换成那个人的门槛，试改的回放也按它算。记录里的 `threshold` 就是当时用的那个数，分级模型合议也一样。
- **成员的接口**：`GET / PUT /api/ai/decision/thresholds/mine`（`src/kernel/asks/plans/thresholds.ts`）。只列现在真的在替他判的，由各模块经扩展点 `judgedFor` 说；没在判的不收新的值，`null` 是改回默认。每次改动写审计 `decision-thresholds.self`。
- **建议**：和报告用同一个算法，只数替他做的运行里的判断。现在只有 `triage` 标注结果，其余写明算不出。

每次成功判断在 `decisions` 保存时间、场景、实际回答的模型、问题 JSON、材料 JSON、各选项概率、原选择、实际采用的答案、当时门槛和关联运行。巡检另存来源 ID；材料按部分截短，序列化后不超过约 12000 字符。没有可用模型或模型抛错时不写这一条记录。材料是私人数据：和 `quality_audits` 一样，`decisions`、补看关联表 `decision_sweeps` 列在 `test/kernel/peers/pull-complete.test.ts` 的设备本地清单，不参与设备拉取合并。每轮标注最多检查 200 条，未成熟的记录延后 15 分钟再查；每轮另分批清理最多 200 条超过 90 天的记录和补看关联，没有新增全库清理。

结果标注紧接巡检中的 `labelOutcomes`：

- 巡检采用“要看”：用 `ref` 主键取巡检运行，结束后查这个运行发出的非静默通知及事项事件；有提醒或事项变化为 `needed`，正常结束且安静为 `unneeded`，失败或三天没有完成结果为 `unclear`。
- 巡检采用“不用看”：`swept` 只为实际交给助手的来源保存补看运行。之后按来源和时间查关联；补看运行的通知 `sourceRefs`、事项事件 `source_refs` 或被修改事项的来源引到其中任一来源，为 `needed`；所有来源都正常补看且没被引用，为 `unneeded`。来源删除、三天未完成补看为 `unclear`。分批补看不会因第一批安静就提前判成不需要。
- 分诊按替谁做的来标：通知找发给他的，回复看他自己发的。
- 分诊采用“简短提醒 / 先查”：按 mention 运行及其输出的 `handleRun` 找通知，沿用通知的结果。成员的通知没有统一标过结果，现算：提醒后一天内在那个会话里说了话算 `acted`，满两天没说话的按看没看过算 `read / unread`。`acted` 为 `needed`，`negative / unread` 为 `unneeded`，`known / read / bundled` 为 `unclear`。通知结果还没标注就等，等满 7 天仍没有结果的记为 `unclear`；被新状态替换掉的通知不算（结果记在替换它的那条上）；72 小时没有通知为 `unclear`。
- 分诊采用“不用管”：48 小时后，从 mention 运行输入里的会话和消息 ID 取原消息时间；按 `lark_messages(chat_id, create_ms)` 查消息后 24 小时内这个人发的文字，排除自动回复署名。有回复为 `needed`，没有为 `unneeded`；原消息不可用为 `unclear`。
- 盯群和直接答复只记录，不标注（盯群跳过之后没有补看，直接答复的好坏要看本人对回复的处置），报告里写明。

通知用新增的运行表达式索引，事项事件新增可选 `run_id` 和索引，由 `upsert_item` 写入；不扫描 `runs`、`sources`、`notifications` 或 `lark_messages` 找关联。旧事项事件没有运行关联，不回填历史。

`GET /api/ai/decision/report?days=30` 仅本人可读，设置页显示最近 30 天；`omem decision report --days 30` 和只读设备命令 `decisions` 返回同样统计，不返回材料。每场景列记录数、采用冒险选项数、门槛改判数、三类结果、漏看（冒险后标为需要）与多看（谨慎后标为不需要）。假设门槛为 0.5 / 0.6 / 0.7 / 0.8 / 0.9 时，用原选择和保存的概率重算冒险数、已知漏看数；`unclear` 不进漏看率分母。至少 20 条原来选择冒险的记录有明确结果时，才建议已知漏看率不超过 5% 的最低候选门槛；没有可用候选就维持现状，样本不足显示“有结果的记录还不到 20 条，先按现在的门槛”。报告不会修改设置。结果是事后代理信号，有选择偏差，不能把已知漏看率当成总体准确率。

```sh
omem decision report --days 30
omem decision replay --scene triage --model decision-key:jev-latest --days 30 --limit 200
```

回放顺序读取该场景最近的记录（最多 200 条），把存下来的问题和截短材料交给指定模型，使用 `decide(..., { only })`，不尝试别的模型。连续三次失败停止；失败样本两边都不计入比较。原模型与候选模型都按场景**现在的门槛**计算漏看 / 多看，并输出原选择一致数和采用答案一致数；原模型混用过时列出实际模型名称。回放不写数据库，不更新标签或门槛，但会将材料发给指定提供方，正常产生模型调用费用。天数只接受 1–90，条数只接受 1–200。

### 图片生成

OpenAI Images API（`POST /v1/images/generations`，返回 `data[0].b64_json`）。默认 `gpt-image-2.6-flare`（快，2026-11-04 发布），要精细用 `gpt-image-2.6-sunburst`；可设默认尺寸和质量。

成员使用图片模型需要 `media.images.generate`。每次生成一张，计费账号持有人批准后才向模型发送描述。提供商、地址、模型或默认生成参数变化后要重新申请。文件按申请人登记，沿用附件和运行的读取权限。

可用后才有工具 `generate_image`（分组 `media`，主助手的 `tools` 里有 `group:media`；Agent 档案要用就加这个分组），以及内置技能 `image-generation`（`requires: [ai:image]`）：没配好时运行里没有这个工具（`runner.ts`），技能也不列给 Agent（`skillUsable`）。图片按内容哈希存进 `files/`，和其他附件一样由 `/api/files/<名字>.png` 提供；工具返回本机路径（给 `lark_send_file`）和网页地址（写进 Wiki 或回答的 Markdown）。每次生成记一条运行事件 `image`。

### 技能的 `requires`

技能的 frontmatter 可以写 `requires: [ai:image]`（或 `ai:voice`、`ai:decision`）：对应的模型没配好时，这个技能不出现在给 Agent 的技能列表和 `list_skills` 里。内置的 `image-generation`、英语插件的 `english-speaking` 都这样标。

## 实现顺序

1. 设置页分类、API key 与提供方、用 key 生成后端、三类模型的设置和可用状态（已完成）。
2. 图片：画图工具（新分组）和配套技能，只在图片模型可用时给出（已完成）。
3. 决策：统一的判断接口（几家 API + StartLux + 通用模型兜底），接入 `gatekeeper` 和规则判断（已完成）。
4. 语音：问答页语音输入、实时对话、口语练习（已完成；口语练习 2026-11-11 并入英语练习插件，宿主改为给插件页面提供语音会话）。

## 资料（2026-11-07 查）

- GPT-Live：[OpenAI 公告](https://openai.com/index/introducing-gpt-live-1-in-the-api/)、[语音 WebSocket 指南](https://developers.openai.com/api/docs/guides/voice-websockets?api=live)
- Decisions API：[官方指南](https://developers.openai.com/api/docs/guides/decisions)（请求与返回格式以它为准，每次最多 400 个问题，打分 2–10 档）
- Clef：[Cloudflare 博客：Clef-omni 与更快更便宜的 Clef](https://blog.cloudflare.com/clef-faster-cheaper-multimodal/)、[Workers AI 更新记录](https://developers.cloudflare.com/changelog/post/2026-10-09-clef-omni-workers-ai/)、[Workers AI 的 clef-omni 页面](https://developers.cloudflare.com/workers-ai/models/clef-omni/)（输入输出格式和媒体上限）、[Hugging Face 上的 clef-flash](https://huggingface.co/Cloudflare/clef-flash)
- Jev：[OpenRouter 的 Jev 文档](https://openrouter.ai/docs/guides/community/jev)、[TypeSafe SDK 经 OpenRouter](https://openrouter.ai/docs/guides/community/typesafe-sdk.md)、[MixRoute 的 Jev 接口](https://mixroute.ai/docs/api-reference/endpoint/jev)（选择最多 255 项）
- GPT-Live 与 Realtime：[语音 WebRTC 指南](https://developers.openai.com/api/docs/guides/voice-webrtc?api=live)、[GPT-Live 委托](https://developers.openai.com/api/docs/guides/live-delegation)、[Realtime 服务端事件](https://developers.openai.com/api/reference/resources/realtime/server-events)、[语音转文字](https://developers.openai.com/api/docs/guides/speech-to-text)
- 图片：[图片生成指南](https://developers.openai.com/api/docs/guides/image-generation)、[模型列表](https://developers.openai.com/api/docs/models)
- Codex 的 key 变量：[codex-acp](https://github.com/zed-industries/codex-acp)、[Codex 认证](https://developers.openai.com/codex/auth)
