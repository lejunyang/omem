# 第 4、5、6 期的进展（2026-12-18）

三期的设计在同目录的 `proposals.md`（提议与晋升）、`channels.md`（渠道）、`context.md`（context 契约）。这一页只记：哪些交办已经在 main 上、各自落在哪、合并时偏离设计的地方、接下来卡在什么上。接手的人先看[交接](handover-4-6.md)：现在停在哪、2c 的派单计划、合并时新踩到的坑。总方案和各期的进度表在 `../restructure.md` 第 14 节。

三期大部分是“契约、登记、适配、守卫”这一层的搬迁。全开状态下对用户可见的变化：Telegram 的提问（第 2 节）；全库落点的设置和候选技能给决定人看正文（第 1 节）；学习、洞察可以在模块设置里关掉（第 3 节）。

## 1. 第 4 期：提议与晋升

| 交办 | 内容 | 落点 |
| --- | --- | --- |
| P1 | 统一的提议记录、种类登记表、新存储（只给新的晋升记录用，旧表由各自的适配读） | `src/kernel/proposals/{types,registry,repository}.ts`，迁移第 282 版 `proposals` 表 |
| P2 | 技能分享的实现从内核搬回技能 | `src/context/skills/share/{schema,review,apply}.ts` |
| P5 | 档案改动提议和复盘学习的实现搬回各自的层，内核里的 `proposals.ts` 删掉 | `src/context/profiles/proposals/{store,apply,provider}.ts`、`src/loops/improve/proposals/{expiry,learning}.ts` |
| P4 | 技能分享接到统一契约；空间里的技能可以提到全库 | `src/context/skills/proposals/{provider,promotion}.ts` |
| P6 | Mock 改动、设计规范两种提议接到统一契约，由各自的模块登记，模块关着时不列 | `src/loops/mocks/proposal-provider.ts`、`src/loops/uidesign/module/proposal-provider.ts` |
| P7 | 事项更新提议、知识更新建议接到统一契约 | `src/context/items/changes/proposal-provider.ts`、`src/context/wiki/distill/proposal-provider.ts` |
| P3a–P12、P13a | 通用决定、接口和组装、AI 规则与历史来源、记忆 / Wiki / 口径 / 材料的晋升、材料分享条目（`source_entries`）、技能的全库落点（12-14 前合入，逐件见变更记录） | `src/kernel/proposals/`、`src/app/proposal-code.ts`、`src/context/sources/shared/` |
| P4b | 技能分享旧卡映射到统一提议（`GET /api/skills/share-asks/:askId/proposal`，只回引用和版本）；候选技能提交后，决定人在详情里看到提议人确认的那一版描述、正文和附件 | `src/context/skills/share/review.ts`、`src/context/skills/proposals/hints.ts` |
| P13b | 全库空间：设置 `members.librarySpace` 指向一个共享空间，活跃成员自动成为它的读者；“没指定时 409”“采纳人是能管理设置的人”两条判断已写好，四种提议已由下方 P13c 接到全库 | `src/kernel/proposals/library-target.ts`、`src/core/{users,spaces}.ts`、`src/app/http/settings.ts` |
| P14b-1 | `page_cites.entry_id` 列（迁移第 284 版）；材料分享条目参加拉取，原件和条目两套 id 分别映射 | `src/kernel/db/migrations/0284.ts`、`src/kernel/peers/pull-data.ts` |
| P14a-1 | 检索内部接条目：内部选项 `entries`（默认关，没有入口打开），打开时条目映射在检索里按调用人现算，全文、向量、读进程放行原件的片段，命中投射成条目；联邦检索不走 | `src/context/search/{entry-hits,text-scope}.ts`、`src/context/sources/shared/search.ts` |
| P14a-2 | 网页、Agent、聊天三个检索入口打开条目（入口写死，请求不能指定），`read_source` 认条目 id、只经条目读；聊天 `/search` 补上材料自己的可见性过滤；CLI、联邦、召回、回放等其余调用方不接条目 | `src/app/{http,tools}/search.ts`、`src/loops/chat/commands/knowledge.ts`、`src/context/sources/tools/resolve.ts` |
| P14b-2 | 页面、记忆、事项和共享线的引用认条目 id：写的人要能经条目读到，条目被收回和原件被删分开提示 | `src/context/sources/shared/cites.ts`、`src/context/wiki/checks.ts` |
| P5b | 档案改动提议（提示词、设置）和到期提醒发给新能力“决定档案改动提议”的持有者：能写进自定义角色，`agents.manage` 不隐含它（2026-12-23 拆分）；持有人只看这一条的差异，档案其他正文不放宽；技能整篇的改动仍归 `agents.manage` | `src/context/profiles/proposals/deciders.ts`、`list.ts`、`provider.ts`、`apply.ts`、`src/loops/improve/proposals/expiry.ts` |
| P14b-3 | 事项材料也认条目 id，保留原件关联；挂共享线与引用同权，撤销和原件删除分开提示 | `src/context/items/work/materials.ts`、`src/context/items/members/shared-lines.ts` |
| P13c | 记忆、Wiki、口径、材料从团队空间提到全库：只开“团队空间 → 全库”，落在 `members.librarySpace` 指的共享空间，采纳人是能管理设置的人；材料要原主人给过 `reshare: "library"`；主助手的工具加 `group:proposals`；设置页换全库空间时提示旧空间还剩几个读者 | `src/kernel/proposals/library-target.ts`、四种的 `promotion.ts` / `provider.ts`、`src/kernel/proposals/tools.ts` |

- **原六种适配已完成组装**：技能分享、档案改动、Mock 改动、设计规范、事项更新、知识更新建议。AI 规则、历史及新的晋升种类也已有登记，分别见 `src/app/proposal-code.ts` 和模块清单。
- **和设计不同的地方**：
  - 统一决定服务已合入；适配旧提议时仍可由原有能力检查约束谁能采纳。不扩大旧审批权限。
  - 原通知地址仍保留。源码已有统一详情，P15 提供旧地址桥接；跳转仍有待办首屏扫描问题。
  - P7 验收里“扩大读者必须经材料主人确认”依赖通用流程，这一期没测。
- **P13b 留给本人看的一点**：全库从空间 A 换成 B 后，成员在 A 的读者身份不自动收回（它们是普通的空间成员，空间管理者可以去掉）。
- **没接好的**：普通条目读取和引用抽屉支持条目 ID；P16 核对检索 API 命中与撤销，不涵盖所有前端点击路径。`read_source` 带 `as_cited` 读条目引用时仍按原件空间判断，留给引用锚点收尾。
- **P15 网页（已合）**：进化页的“提议”页签（待决定、我提出的、已处理，按种类筛）、统一详情抽屉、旧地址桥接和工作页去重。团队提到全库与档案提议的成员决定权限已有 P13c、P5b。遗留是通用列表没带可做的操作、没有通用的提问号直查（旧卡补查有首屏上限）、记忆缺晋升反链。
- **P16 场景 B 端到端（已合，2026-12-18，本机 Opus）**：`test/e2e/proposals-team.test.ts` 起 `scripts/doc-screens.ts --serve --scenario=b`，三个人各自登录、实例管理员离线，在真实服务和浏览器里走完设计 3.4 的八步，都通过。模型是测试 Agent 的固定答复，队列、分派、工具和审批是真的；所以不算真实模型验收，也没走真实飞书。普通本机没浏览器或构建则跳过。现已加独立 `team-browser` CI job：安装 Chromium、全新构建，严格模式不能跳过。隔离构建实测走完 8 步、92 项检查；远程 CI 尚未触发。
- **P16 看到的**：通知链接仍指 `#/ui/<askId>`，网页桥接到统一详情；采纳后旧卡显示“已经失效”而不是“已回答”（设计允许）；`metric.promote` 是常驻种类，不跟模块开关，所以模块关闭那步用 Wiki 测。成员用自己账号付费没在 Linux 沙箱里测。

## 2. 第 5 期：渠道

| 交办 | 内容 | 落点 |
| --- | --- | --- |
| C1 | 渠道实例的契约和注册表：一个实例登记一次，注册表替它接上会话投递、通知、提问、展示块和认人 | `src/kernel/channels/{contract,registry}.ts` |
| D1 | 三项新的结构守卫（渠道外直接查渠道的表、读渠道的配置、本人身份的写命令字面量）和按文件的引入符号清单 | `scripts/structure-inventory.ts`（`--channel-symbols`） |
| C2 | 插件渠道和 OneBot 改成渠道实例，收发、通知、认人、未绑主人的提示不变 | `src/kernel/modules/plugins/catalog/channels.ts`、`src/adapters/channels/onebot/onebot.ts` |
| C3 | Telegram 改成渠道实例，补上提问卡、改卡、话题 | `src/adapters/channels/telegram/{api,bot,asks,refs,telegram}.ts` |
| E0 | 模块接管核心的旧角色名、运行种类名、定时名（清单的 `adopts`）；和第 6 期共用，代替设计里的 N1（`legacyNames`） | `src/kernel/agent/role-catalog.ts`、`src/kernel/runs/{handlers,scheduler}.ts` |
| 第二、三波（12-14 前） | 飞书模块清单和工具、渠道事件、飞书实例、卡片回调拆分；B1–B11、B4a、B4b、S1 各环节改经实例和扩展点（逐件见变更记录） | `src/adapters/channels/lark/{module.ts,channel,hooks,cards,bot}/` |
| B1b、B2b | 规则引擎的文档匹配、群机器人、采集账号、最近会议经 `ruleContext`；先看一眼的卡片经 `firstLookCards`，`decideCard` 返回结构化结果 | `src/loops/rules/{engine.ts,channel-points.ts,listen/first-look-channel.ts}` |
| B5b、B6b、B9b | 运行收尾的批量截图、气泡、访客策略、延后的提问经渠道；关注的每天批数上限搬回关注环节、预筛经关注的渠道扩展点；持续跟进的认人和拉人经 `situationChats` | `src/kernel/agent/jobs.ts`、`src/loops/intake/listen-triage.ts`、`src/loops/situations/` |
| B13a | 提问通知的已读和表情经 `ownerReads` | `src/kernel/asks/channel-points.ts`、`src/adapters/channels/lark/cards/owner-reads.ts` |
| B14、B15 | 经豆包发飞书私聊搬进飞书模块、演示群名经扩展点；平台客户端里登录（`POST /api/auth/:provider/app`）、同事授权链接（`GET /api/auth/:provider/grant/:ticket`）按登录方式登记，文档采集设置接口搬进飞书模块 | `src/kernel/identity/{http.ts,connections/holders.ts}`、`src/adapters/channels/lark/{auth,identity}/` |
| L2 | 委托审批统一按“身份主人”判断：`larkApprover` 改名 `identityOwner`（旧提问照读），只有那个成员能答，判断收在 `requireAnswerer` | `src/kernel/asks/recipients.ts`、`src/kernel/tools/approval.ts` |
| S2 | 契约加 `underMessage`（回在某条消息下）、`dedupeKey`、`asCaller`；规则答案、转发、前台另开话题改经 `deliverTo`，发给飞书的请求逐字段不变 | `src/kernel/channels/{contract,registry}.ts`、`src/loops/rules/forward.ts`、`src/loops/chat/front-separate.ts` |
| B12 | 事项通知卡的绘制搬进飞书适配；画像、复盘读运行反馈，材料导入飞书文档，工作近况读聊天正文，都经渠道扩展点（`runFeedback`、`sourceImporters`、`chatTexts`）；没开飞书模块时导入飞书链接报“需要启用 lark 模块” | `src/adapters/channels/lark/{cards/notification-cards.ts,hooks/context.ts}`、`src/kernel/channels/points.ts` |
| L1b-2 | 访客的完全访问经 `GuestPolicy.fullAccess`（飞书模块关着时固定不给），关注预筛的缺省经 `WatchChannel.defaultPrefilter` 每次读取；声明 `CaptureRouting`（L1b-4 用） | `src/kernel/channels/points.ts`、`src/loops/intake/listen-triage.ts`、`src/loops/chat/front-desk.ts` |
| L1b-6 | 规则、持续跟进结束条件、“有人找你”的跟进和持续跟进邀请认“自己的机器人”经渠道处理者（`isOwnApp`，规则处理者另有 `hasOwnApp`：没配主应用时条件保持未知） | `src/loops/rules/channel-points.ts`、`src/loops/rules/engine.ts`、`src/loops/situations/` |
| L1b-7 | 助手目录和增改删经 `assistantChannel` 的 `main` / `bindings` / `saveBindings`；飞书模块关着时列表为空、增改删回 503，会议规则不校验机器人 id | `src/loops/chat/assistants.ts`、`src/loops/chat/channel-points.ts`、飞书 `hooks/chat.ts` |
| L1b-8 | `uiLink` 只给网页链接，飞书卡片和回复经 `larkUiLink` 换成 AppLink（其它出口不再拿到飞书链接）；通知出口的飞书可达性和已读补查问飞书实例 | `src/adapters/channels/lark/ui-link.ts`、`src/kernel/asks/asks.ts`、`src/kernel/modules/plugins/services/notifier.ts` |
| L1a、L1b-1 | 飞书配置逐处清点和拆分计划（`docs/v2/restructure/channels-config.md`）；渠道实例加 `isOwnApp`、`botLink`、`workLink`，待处理页草稿入口用主实例的机器人深链 | `src/kernel/channels/contract.ts`、`src/adapters/channels/lark/channel/instance.ts`、`src/context/items/pending.ts` |
| B4c | 凭据确认、成员 AI 登录卡、命令规则 `lark:<名字>` 审批人认人经扩展点（`credentialConfirm`、`aiLoginCards`、`commandApprovals.approverByName`）。飞书关着时：凭据提问不给“进入群聊”、不往群里提醒（也就走不到以本人身份邀请）；AI 登录不发卡，按飞书够不到成员处理；审批人仍按本地人员记录认 | `src/kernel/agent/{credentials,accounts,commands}/channel-points.ts`、`src/adapters/channels/lark/hooks/command-cards.ts` |
| B13b | 引用位置补读经 `citationReaders`（在调用方的 lark-cli 上下文里读），文档按人权限经 `docAccess`（用本人自己的连接问飞书）。飞书关着时不补读位置，也不问飞书：成员按“还没问过”处理，读不到 | `src/kernel/channels/citation-readers.ts`、`src/kernel/identity/visibility/doc-access.ts`、`src/adapters/channels/lark/docs/doc-access.ts` |
| S2b | 规则设了非 main 的 `lark.bot` 时，回到触发消息的答案按那个机器人查 @ 名字、找原消息；正文提及缓存按机器人分开 | `src/kernel/agent/jobs.ts`、`src/adapters/channels/lark/identity/lark-people.ts` |
| L1b-4 | 采集的默认落点经 `captureRouting.defaultSpace`，引用位置要不要补读由飞书 `citationReaders` 处理者判断；飞书关着时默认落点回个人空间，按会话绑定仍优先 | `src/kernel/identity/capture-space.ts`、`src/kernel/channels/citations.ts`、飞书 `hooks/kernel.ts` |
| L1b-10 | 配置主体懒补录：`resolveIdentity` 先问 `configuredChannelIdentity`（飞书在 `hooks/identity.ts`，模块关着也答），命中主机器人的 `ownerOpenId` 时第一次补一条本人的飞书别名并审计；`configuredOwner` 去掉飞书分支；`larkOpenIdOf` 搬进飞书适配，渠道外四处改问 `channelDirectId`。本人账号不可用时配置的 id 不认任何人（原来认成本人）。额外机器人的 `ownerOpenId` 不认（和现在一样，设计写了要认） | `src/core/users.ts`、`src/kernel/identity/channel-ids/`、飞书 `hooks/identity.ts`、`identity/open-id.ts` |
| L1b-5 | 沙箱挡住的密钥由模块配置的 `secretEnvKeys` / `secretEnvLiterals` 汇总（关着的模块也算；模块清单没加载时报错不放行），核心只留 API 向量的密钥；`DEFAULT_SIGNATURE` 只在 `src/kernel/config/channels.ts` 定义一次；豆包经 `doubaoAppSources` 拿飞书应用，不再接收 `Config.lark`；飞书段在设置里暂按字段保存（L1d 去掉这道过渡） | `src/kernel/modules/config.ts`、`src/kernel/agent/run/own-run.ts`、`src/adapters/backends/doubao/app-points.ts`、飞书 `hooks/doubao.ts`、`module/config.ts` |
| 采集路由结构 | `captureSpace`、`hostCaptureSpace`、`ownerCaptureSpaces`、`chatBinding`（和 `existingChatSpace`、`messageSourceSpaces`）显式带渠道；会话绑定、批量绑定、副本 URI 归飞书 `captureRouting` 处理者（`matches` 认 `lark-watch`、`lark:<机器人>`），`capture-space.ts` 不再出现飞书的表名和 URI。飞书关着时会话绑定和已有副本都不认，落个人空间 | `src/kernel/identity/capture-space.ts`、`src/kernel/channels/points.ts`、飞书 `hooks/kernel.ts` |
| L1b-3 | 历史消息语义经 `StoredChannelSemantics`（`src/kernel/channels/stored-semantics.ts`，飞书处理者 `hooks/stored-semantics.ts`，模块关着也答）：`ownerSubject`、`batchPeople`、`chatFacts` 认主体，决策记录、通知结果、本人通知知识认代发消息，都不再读 `app.config.lark`。飞书开着时 24 例对照和改前一致；渠道外读飞书配置的文件 8→2 | `src/context/sources/people-work.ts`、`profiles.ts`、`src/loops/flows/blocker-facts.ts`、`src/kernel/asks/` 三个文件 |
| L1c-1、L1c-2、L1c-3 | 飞书适配内部（认证、机器人、渠道实例；文档、知识库、身份、邀请、会议、个人采集，共 31 个文件）改经 `larkConfig(app)` 读配置；L1c-3 再改消息、关注、规则入口、审批、HTTP、模块启动和工具 18 个文件。`larkConfig` 在 schema 还在核心时直接返回已解析的段（不重新校验、不按模块开关拦）。`scanTarget`、`larkChannelInstance` 改读 `rawModuleSection` 并手工校验（前者段不合法时拒绝更新机器人密钥）。飞书适配里不再直接读 `app.config.lark` | `src/adapters/channels/lark/{auth,bot,channel,docs,identity,knowledge,personal}/` |
| A1 | 工具调用用谁的渠道身份、规则的 `lark:` 审批人、以那个人身份执行、进展核对草稿、整理引用的群是否本人的，都经 `kernel/tools/channel-points.ts` | `src/kernel/tools/channel-points.ts`、`src/adapters/channels/lark/hooks/tools.ts` |

- **对用户可见的变化（Telegram）**：
  - 会话在 Telegram 上的提问从“带编号的文本”变成按钮卡，回答或失效后卡片跟着改；回编号作答的旧办法仍然有效。
  - 带 `handler` 的宿主提问（评审计划、确认推送这一类）、问别人的、带表单的不画按钮卡，照旧退成文本。
  - 通知的新状态改原来那条消息，不再另发一条；超过一条消息长度的通知按分片改、补发、删掉多余的。
- **和设计不同的地方**：
  - 同一进程里两个 App 登记同名的渠道 id 时不隔离（底层两张按渠道 id 全局登记的表没动），注册表的注释里写明了；生产上一个进程只有一个 App。
  - 契约比草案多四个可选项：`emptyAnswer`、`onTurnError`、`onSendError`、`allowEmptyText`，是把插件渠道和 OneBot 搬过来时为保住旧行为补的，不声明的实例行为不变。
  - 工具身份（A1）在飞书模块关着时仍按飞书原规则判断，不退化成“不用渠道身份”：退化会让成员运行落到本人的登录，几处“需要本人身份”的拒绝也会消失。整理引用的群是否本人的，关着时同样照查。
  - S2 的三种边界情况和原来不同：主机器人实例没登记而另一个机器人在线时转发报“未连接”；正文超过 18000 字分条发；发送中途实例被撤下时前台另开话题报“未连接”。
- **现在的基线**（之后每一批以它为准，只减不增）：渠道之外直接引入飞书实现的文件 10 个（12-13 时 64 个），直接查飞书表的 75 个（83 个），读飞书配置的 15 个（43 个）；本人身份的写命令字面量都在飞书目录里。
- **没验的**：Telegram 没连过真实的机器人；它把消息引用记在通知和提问的 `context` 里，用的 `json_set` 没在 PostgreSQL 上跑过。真实飞书上没人工走过：命令审批卡、有人找你的提醒和草稿、会议卡、规则在话题里的回复和转发重试只发一条。
- **L1d 与 Z1 已合入**：飞书适配经模块读取配置，关停时不解析原始配置、保留密钥屏蔽；三处设置页降级并保留其他渠道。关飞书、开 Telegram 的真假配置双测已进入严格浏览器流水线，两种配置均通过本地新构建和 Chromium 验收；未触发远程流水线，未连真实账号。
- **飞书回复权限**：原会话失效时不把成员、代办或权限不明的结果发给实例管理员；仅保留可证明原来就授权给同一位本人的私聊退路。R3b 把旧恢复队列的通用权限复核放在启动及实际发送前；收件位置不能证明时只留历史，不重跑模型。
- **留给本人看的**：
  - 飞书关着时，不到一天的“可以看”缓存和全员公开链接仍让成员读得到文档（B13b 没动这几处）。
  - 飞书关着时，成员不等 AI 登录、又挂在会话里的运行只会失败，不另发账号页通知（B4c）。

## 3. 第 6 期：context 契约

| 交办 | 内容 | 落点 |
| --- | --- | --- |
| C0 及增量 | 种类和消费者的声明类型、登记表；注入按槽声明、按（ID，槽）绑定、全部加载完统一校验 | `src/kernel/modules/{context-types,context-registry}.ts` |
| G0 | 二十个分支的 system 和每轮 message 按字节对照的基准 | `test/kernel/agent/context-prompt-equivalence.test.ts` 和同目录的回执 |
| F0、S0、H0 | 18 个种类的声明 | 各目录的 `context.ts`（流程的在 `src/loops/flows/context/declarations.ts`） |
| L0 | 15 个环节和 9 个 context 目录的消费者读写矩阵 | 各目录的 `consumers.ts`（流程和设计模块的在子目录里） |
| D0 | 角色说明小节的条件注释和注入的条件用同一套解析和判定 | `src/kernel/modules/context-conditions.ts` |
| Jm | 已有声明迁到按槽声明的新形状，定下首批 20 个（ID，槽）的输入名，旧形状删掉 | 九个声明文件；输入名表在 `context.md` 2.2 |
| V0 | context 读写的静态扫描和只减不增的守卫 | `scripts/restructure/context-contracts.ts`、`scripts/context-contracts-baseline.json`、`test/structure/context-contracts.test.ts` |
| E0 | 见第 2 节 | |
| M0、K0、W0、J0、P0 | 记忆、技能与档案目录、工作近况与人物的逐槽绑定；装载和统一校验；运行和会话入口切到声明（12-14 前合入） | 各目录的 `context.ts`、`src/app/context-{list,code}.ts` |
| V1 | 读写守卫收精度：子类按 `storage.subsetOf` 的 where 判定、提供方自有存储不归消费者、封装不传递、桶文件转出和字面量动态 import 能解析；消费者可写 `files` 定位 | `scripts/restructure/context-contracts.ts`、`src/kernel/modules/context-types.ts` |
| X0a、X0c | 流程不再直接引入方案和研究：流程对象、阶段驱动（`flowStageDrivers`）和研究记录（`flowLedgers`）经扩展点登记；研究关掉时试验、修复、定方向几段 blocked（“研究功能不可用”） | `src/loops/flows/ports/{object-ports,ledger-ports}.ts`、`src/loops/{studies,designs}/hooks/flows.ts` |
| N1、N2 | 学习、洞察做成可关模块：接口规则、定时（`adopts` 旧设置）、远程命令、拉取都由模块清单声明 | `src/loops/{learn,insights}/module.ts` 和 `module/` |
| X0b | 编码经扩展点 `codeDesigns` 用方案，方案关着时走“没有方案”的路径 | `src/loops/coding/ports/`、`src/loops/designs/hooks/coding.ts` |
| R1 | 五个模块的集成回归：单开单关、十组两两、五个一起关走真实重启、再开恢复，登记和提示词字节都和全开时一致；没发现要改的登记 | `test/kernel/modules/context-module-integration.test.ts` |
| N3、N4、N5 | 研究（`studies`）、方案（`designs`）、评测与夜间复盘（`improve`）做成可关模块：运行种类、角色、定时、接口规则、远程命令由模块声明，名字不变；评测关着时不再录工具录像；方案关着时新交办直接编码 | `src/loops/{studies,designs,improve}/module.ts` 和 `module/` |
| A0 | 种类开关的有效快照：哪些 context 种类开着由模块开关算出一份快照，关着的种类的注入跳过 | `src/kernel/modules/context-state.ts` |
| N7、N9、N12 | 记忆（`memory`）、指标（`metrics`）、档案统计与复盘（`profiles`）做成可关模块：工具组、角色、运行种类、接口规则由模块声明，接口规则和原来逐条一致；档案的到期和晋升定时仍在核心 | `src/context/{memory,metrics,profiles}/module.ts` |
| N6 | Wiki（`wiki`）做成可关模块：写作、核对、巡检、整理、沉淀的角色、运行种类、定时、接口、拉取、多设备命令、两种提议进清单。页面存储和 `pages` 种类留核心（工作近况、人物卡、案例、分享、同步都读它），`wiki-checker`、`distiller`、`asks-writer` 三个共用角色留核心；关着时补写问法只补记忆 | `src/context/wiki/module.ts` 和 `module/` |
| N8a | 技能（`skills`）做成可关模块的第一段：技能目录、个人技能、分组整理、收取 Agent 自带的技能、晋升提示进清单；个人技能经扩展点 `personalSkillLines` 注入。接管设置、还原、分享收回和旧分享卡留核心 | `src/context/skills/module.ts` 和 `module/` |
| N8b | 技能第二段：关着时核心里的直接调用停下（播种、技能提议的采纳、复盘改技能、`/skills` 和 `/approve skill`、账号目录的入口和分组刷新、网页旁的技能、本人沙箱的技能目录、启动时的两件一次性处理），在被调函数入口判断，再开时补做；`prepare.ts` 关着时不再授出两个读技能工具。角色或档案自己 `skills` 里点名的技能，关着时经 `agents` 种类的新注入 `agents.skills` 把全文写进环境说明（本人 12-18 定的只读通路） | `src/kernel/agent/run/context-inputs.ts`、`src/kernel/agent/prompt/{context,injection}.ts` |
| N11 | 工作近况（`work`，依赖 `wiki`）做成可关模块：角色、运行种类、每晚定时进清单；派活看板、工作会话和设备进展留核心；关着时对话不带近况，已有近况页照常可读（按子类过滤交 B0） | `src/context/work/module.ts` 和 `module/` |
| N10a | 事项（`items`）做成可关模块的第一段：清单接管两种运行、两个定时、两种提问和 5 个消费者，8 个事项专用工具、15 条事项页和同步的接口随模块开关；`list_items`、`read_item`、`upsert_item`、需求、外部回写、事项更新提议留核心。关着时只关模块自己的接口，`/api/items/:id/` 下流程、课题、进度、`parent`、`writeback`、`objects`、拆需求这些核心接口照常（清单新加 `routes.sharedPrefix`） | `src/context/items/module.ts`、`module/`、`src/kernel/modules/host.ts` |
| N10b | 工作线做成可关模块 `lines`（`requires: ["items"]`）：三个线的工具、15 条线的接口（路径和权限照旧）、三种卡（`line-next`、`line-propose`、`line-end`）、`lineState` 运行、`items.lines` 消费者和 `lines` 种类归它；巡检里共同的线、线的收尾、今日卡片里线的三块随开关。`/api/work/` 三家共用：`work` 模块清单也设 `routes.sharedPrefix`，关工作近况不再拦工作页和例行推进 | `src/context/items/lines/`、`src/context/items/work/work-http.ts`、`src/context/work/module.ts` |
| B0 | 材料和检索的共享边界：子类端口登记在 `src/kernel/modules/context-classes.ts`（口径、关注的经验、聊天、工作近况、人物卡、案例、线，由各提供方的 `classes.ts` 给规则）；检索在候选前排掉关着的种类和子类（全文、符号、向量、插件召回和重排、更正原文、浏览器侧栏）；`read_source`、`write_file`、`move_file`、`upsert_item` 碰到关着的子类返回 409。全开时 nDCG@10 69.01 → 69.01，400 问逐条一致 | `src/context/search/context-off.ts`、`src/context/sources/tools/`、`src/app/tools/{search,items}.ts` |

- **18 个种类**：材料、聊天、页面、口径、人物、记忆、指标、检索；事项、工作线、工作近况、待决、流程、需求；技能、Agent 档案、案例、仓库经验。材料、检索、待决不可关。
- **和设计不同的地方**：
  - 两个目录到了 25 个文件的上限，声明文件放进了子目录（流程、设计模块），装载那一件要按这两个例外路径找。
  - 读写守卫的基线只按“消费者、方向、种类、文件、读写对象”计数，判断不了的只记条数；明细用 `node scripts/restructure/context-contracts.ts --report` 看。
- **全开状态下提示词不变**：字节对照没有变过。
- **读写守卫的精度（V1 之后）**：299 个工具里 144 个算知识工具，8 个没映射到种类；实现比声明多读写的 305 处，判断不了的 1,230 条（多数是消费者归属）。`kv` 不再算在技能头上。
- **和设计不同的地方（第二波）**：N1、N2 自己撤掉了核心里的旧登记（设计里统一交 R1）；X0c 之后流程里还剩研究专用的字样（运行种类 `study-trial`、提问处理 `study-next-round`），留给 N3。
- **2a 之后还开着的口子**（R1 盘点，2b / R2 处理）：
  - 洞察的“研究”分区、晨报的评测集计数、重放统计，关着时仍直接读研究和评测的表；工作近况、设置保存、做梦和记忆复核也仍在运行时调用关着的模块（表还在，所以不报错）。
  - 方案关着时 `delegate_code` 的 `design_id`、`review_branch` 仍直接读写方案表，`plan_tasks` / `finish_task` 直接调方案的判断，事项工作链仍列方案。
  - 评测关着时设置页“自检与复盘”和评测集页会报错（网页，等 U0）。
- **N8a 关掉技能后的降级**：`researcher`、`distiller`、三个 Wiki 角色和界面设计的三个档案在说明里点名要读某个做法技能。N8b 按本人 12-18 的决定留了只读通路：“点名”只看角色或档案自己的 `skills` 字段（内置角色按本人调整后的），关着时把其中在用的技能全文写进环境说明；正文里提到、没写进 `skills` 的不算（`wiki-planner` 提到 wiki-writing）。
- **N8b 关着仍保留的直接调用**：撤回助手改动时写回技能文件（本人收回自己的改动）、`PUT /api/profiles/:name/skills`（改的是档案的声明，只读通路靠它）、`/api/library-files/skill/:name`（源码编辑器，关着时本人仍要能改角色点名的技能）、分享审批。没动、留给 R2 的：插件随带技能的播种、流程阶段和浏览器回放按名字读技能、档案统计、做梦和沉淀里的技能读取。
- **R2**（2026-12-18，本机 Opus）：`context.disabled` 进设置和启动快照；巡检、启动维护、模块启动钩子和索引在调用方按快照判断；N10b、B0 交接里“关着还在读写”的两份清单逐条收掉。`context-off-native` 测八个 2b 模块单关、两两关、全关再开，以及只关种类。
- **R2 留下的**：只由 `context.disabled` 关掉的模块自有种类（页面、记忆、技能、指标、事项、工作近况、案例），模块自己的工具和接口还按模块开关判断，要先把声明里的“自有工具”收窄；已排队的运行不在执行时取消；记忆关着时被动召回的预取没拦；聊天关着时飞书的读工具（`lark_chat_history`、`lark_read`、`lark_message_file`、`set_lark_backfill`）和 `read_situation_review`、`update_situation`、`trial_report` 不拦；事项关着时已在跑的流程的阶段工具不拦；改 `context` 或 `modules` 的设置不提示要重启。
- **还没做**：N10c 需求（本人 12-18 定的需求留核心，不做）；2c 其余环节；网页 U0、预设 Q0 和三套启动验收。

**2c · N13 流程模块已合入**：流程阶段的工具、路由、角色、卡处理和运行登记归模块。关闭后不启动或推进旧阶段；普通事项跟进和完成记录仍可用。R3a 已从真实心跳入口验证：普通事项跟进和 Git 提交归属不随流程一起停。本机假模型测试核对关闭、权限、代码信号和提示词兼容。

**2c · N15 规则模块已合入**：关掉后不执行普通规则、脚本和已有规则运行；纯临时消息唤醒、通用审批与成员查看/收回代跑同意仍可用。共享清单与周期旧登记由 R3 清理。

**2c · N17 有人找你已合入**：关闭后不再唤醒分诊，不再推送旧草稿或接收旧卡动作；原始聊天照采集，重开按截止时间过滤关闭期间的旧候选，R3a 已把水位校准提前到 HTTP 和模块启动前。这里指整个模块停用；日常 `mentions.enabled: false` 只关闭新入口，不建立这个水位。网页隐藏和共享登记留 U0 / R3。

**2c · N16 持续跟进已合入**：关闭后不认领新消息、不启动或续跑、不发升级；历史读取和已授权的手动结束保留。重开按启动水位只看新信号，历史升级不补发；过期窗口留历史和手动结束。R3b 的合成落盘重启已验证这两点。

**2c · N14a / N18a 已合入**：编码关闭时拦截普通进入和通用重试，旧运行仍可取消；N14b 把 45 条操作接口归入编码模块并保留历史权限；全开时逐项核对 949 条访问规则，未改变。关注关闭后停止关注自动调查与晚到妙记补记，原始材料及规则自己发起的会议照常。会后补妙记的任务用 `intakeWatch` 标明是否由关注发起。仓库经验 N14c 已迁入 task 注入：全开正文不变，关闭时不读取经验、评审或为此查工作树。

N18b 把关注案例和经验作为任务级输入。“有人找你”经 `mentionCases` 扩展点读取，关闭关注或案例后跳过这些材料。全开时五处提示与改前逐字节一致。
L2 把规则的 2 个消费者和关注的 6 个消费者迁入各自的模块清单，全开时 125 个消费者的登记顺序和读写声明保持原样。
L3 把“有人找你”读写回复样本和处理未结问题的调用也接到 `mentionCases`。“有人找你”直接引入关注的文件对从 6 对减到 0 对。只关关注时，默认关注仍按需创建，样本照记，原问题仍能接续和结案。

**2c · N19 督办已合入**：简报、周报和自动长任务跟进归自己的模块；关闭后保留普通巡检、普通唤醒、历史和发起人终止任务的权限。R3 负责清理共同入口的重复登记。

**2c · 组合验收**：本地对 7 个模块核对了 21 对停用组合、全关及重新开启，并以同一个演示库做三个独立进程启动。已验证旧队列不复活，普通问题可经实际 HTTP 交给假 Agent，事项、记忆、Wiki、材料的成员权限不变。仍须在 R3 最终合并点重跑分层与启动；没有真实信道或外部模型用量结论。

**Q0 / Q1 后端已合入**：支持逐个知识种类开关，分别返回运行状态、配置意图和重启后生效状态；支持三套预设先预览、核对同一版本再保存，定时只在启动时消费一次，不追补预设启用前的窗口。场景包可以推荐内置预设并提示依赖，安装不应用预设。U0 网页单独交本机 Codex 6.3 Astra。Z0 三套均已用全新演示库实际冷启动；各核对一次定时和生效种类，假 ACP 每套成功实际调用 read_source、read_page、recall 并交回三条引用。真实模型与线上渠道未验收。命令和回执格式见 [Z0 后端验收](z0-backend-acceptance.md)。未部署。

**U0 的种类开关、预设和模块开关已合入**（模块开关 12-19 补上，和种类开关同一个入口）：设置页把知识种类的当前生效和下次生效分开显示，预设先预览再确认。普通成员只读 `/api/modules/context`。导航和直达按当前生效的种类判断。验过的是桌面和移动宽度的 Chromium 用例和两个隔离服务的浏览器场景。

**12-19 复核**：这一节 2c、R3、Q0、Q1、U0 的几段是合入时写的。合入后流水线是红的，对照设计复核时改回了八处超出设计的行为变化，逐条记在[交接](handover-4-6.md)第 1 节；还开着的口子在它的第 4 节。

## 4. 合并时固定跑的检查

每件合进 main 前在合并用的检出里跑：类型检查；`test/structure/`、`test/esm.test.ts` 和这一件点名的测试；动了运行种类或角色归属的（第 6 期的模块化）再加 `test/context/declarations/` 和 `test/kernel/extension-points.test.ts`（它们按核心和模块的运行种类核对）；带 SQL 的再加 `test/kernel/db/dialect/sql-inventory.test.ts` 和 `test/kernel/db/postgres/sql-pg-check.test.ts`；五份生成物重新生成（分层、结构清单、context 守卫、SQL 清点的 `--update-baseline`，加 `scripts/sql-pg-schema.ts`）。基线确实要涨的写进提交说明。全量测试、构建和 PostgreSQL 上的用例没有在本机跑（PostgreSQL 的由交办在它的环境里跑）。

主体那一期（第 3 期）在 2026-12-13 合进 main。合并时冲突三处：事项进展提案的工具沿用共享的处理函数；三个基线重新生成。它要求通知指定收件人，Telegram、OneBot 和渠道注册表三个测试里的通知调用补了收件人。合并前主线流水线上失败的五条用例（借用登录、单次交办的归属、规则转发、表格行事件）在合并后的检出里通过。
