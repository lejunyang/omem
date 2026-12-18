---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-12-18
---

## 2026-12-18　场景 B 浏览器端到端测试（重构 P16）

- `test/e2e/proposals-team.test.ts`：三个人各自登录、实例管理员离线，在真实服务和浏览器里走提议、采纳、冲突与失权、成员自己的审批和后台任务、四种晋升、全库八步。
- 演示数据由 `node scripts/doc-screens.ts --serve --scenario=b` 建；模型是 `test/e2e/proposals-team/agent.ts` 的固定答复，不是真实模型。
- 没有浏览器或没有构建产物时整组跳过并写“未执行”回执；回执和截图在 `$OMEM_ARTIFACTS/P16/`。

## 2026-12-18　关掉的种类在调用方原生生效，设置新增 `context.disabled`（重构 R2）

- 从 `src/kernel/modules/context-state.ts`（快照：`contextActive`、`consumerActive`）和 `src/kernel/agent/jobs/periodic.ts`、`src/main.ts` 读起。
- `context.disabled` 可以在模块开着时单独关一个种类，和 `modules.disabled` 一起在打开数据目录时读进快照，改了要重启；启动日志列出关着的、不认识的和关不了的种类。
- 关着的种类：巡检的杂事不调，启动不播种、不建索引、不做一次性迁移，向量不算；读写入口在边界返回 409。没标成做过，重新打开后的那次启动会补上。
- 全开时不加条件；不认识的消费者 id 算在跑。

## 2026-12-18　关掉的种类不进检索候选、共用工具也不读写（重构 B0）

- 从 `src/kernel/modules/context-classes.ts`（子类端口）和 `src/context/search/context-off.ts`（检索）读起。
- 检索：关着的种类和子类在取候选前就排掉，原来可能占满前 K 再被丢掉，或者根本没丢。
- 共用工具：读、写、挪关着的子类返回 409，说清是哪个模块关着；后台归位和提供方自己的写入不拦。
- 全开时不加任何条件，nDCG@10 前后都是 69.01，逐条一致。
- 关着仍能读写的地方（Wiki 工具读工作近况页、事项接口读线、材料的 HTTP 接口等）列给 R2。

## 2026-12-18　飞书适配内部改经模块配置入口（重构 L1c-1、L1c-2、L1c-3）

- 认证、机器人、渠道实例、文档、知识库、身份、邀请、会议和个人采集这 31 个文件，以及消息、关注、规则入口、审批、HTTP、模块启动和工具（L1c-3，18 个文件）不再直接读 `app.config.lark`，改用 `src/adapters/channels/lark/module/config.ts` 的 `larkConfig(app)`。行为不变。
- 模块关着时也要答的两处（更新机器人密钥前的绑定判断、渠道实例的描述）读原始段并手工校验。

## 2026-12-18　历史消息里谁是本人、哪条是代发，经渠道的只读语义（重构 L1b-3）

- 夜间整理认本人、整理消息时排除本人、事项卡点里认本人的发言，以及决策记录、通知结果、本人通知知识判断代发消息，都改问飞书登记的 `storedChannelSemantics`，不再读 `app.config.lark`。
- 飞书开着时判断和改前一样；飞书模块关着时历史数据照样能读出这两件事。
- 设置被绕过 schema 写坏时，原来会抛错，现在按没配置处理。

## 2026-12-18　采集落点按渠道查会话绑定（重构第 5 期）

- `captureSpace` 一组函数都显式带渠道。会话绑定（`/space`、关注、订阅、旧的群映射）、批量查询和已有副本的 URI 由飞书的 `captureRouting` 给出，核心只查空间在不在、`capture.route` 权限和个人空间回退。
- 飞书开着时每个调用方算出的落点和改前一样（`test/kernel/identity/capture/capture-channel-compare.test.ts`）。
- 飞书关着时不认会话绑定和已有副本，落到个人空间；按会话固定归属的材料在这时也不算“已固定”。

## 2026-12-18　工作线做成可关模块（重构 N10b）

- 新模块 `lines`，依赖事项，从 `src/context/items/lines/module.ts` 读起。
- 关着时：线的三个工具、工作页和线的页的接口、线的三种卡、巡检里线的两项、今日卡片里线的部分都停；父事项和线的数据不动。
- 修了一处顺带的问题：关掉工作近况模块 `work` 时，原来整段拦 `/api/work/`，连工作页和成员的例行推进也 404；现在只拦它自己登记的（它没有接口）。
- 线关着时仍会写线的地方（关注里的线的观察、事项状态钩子、`upsert_item` 建线、设上层时加入线等）留给 R2。

## 2026-12-18　沙箱挡住哪些密钥改由模块声明（重构 L1b-5）

- 本人沙箱里看不到的环境变量，由各模块配置的 `secretEnvKeys`、`secretEnvLiterals` 汇总，核心不再写死飞书、Telegram、OneBot 的字段。
- 全开时和改前逐项相同；模块关着时它的密钥照样挡住；模块清单还没加载时报错，不放行。
- 顺带修好：向量用 API 时，`embeddings.apiKeyEnv` 现在也挡住了（以前比的是解析前的写法 `openai`，从没生效）。
- 豆包不再读飞书配置，经 `doubaoAppSources` 拿飞书应用；飞书模块关着时豆包没有可授权的应用，本人已有的豆包令牌到期前照用。
- 代发署名的缺省 `DEFAULT_SIGNATURE` 只留一个定义（`src/kernel/config/channels.ts`）。

## 2026-12-18　本人的飞书身份在第一次收到消息时补上（重构 L1b-10）

- 核心认本人不再读 `lark.ownerOpenId`，改问飞书登记的 `configuredChannelIdentity`；飞书模块关着也照样认。
- 主机器人第一次收到本人的消息时，补一条本人的飞书别名（审计 `lark.identity.configured`），账号页能看到；之后删掉配置也还认得。
- 收紧的两处：
  - 本人账号停用或待激活时，配置里的 id 谁也不认（原来认成本人）；
  - Telegram、OneBot 和渠道实例按配置认本人时也一样。
- `larkOpenIdOf` 搬进 `src/adapters/channels/lark/identity/open-id.ts`；命令审批、run-as、成员的每日卡片和协助设置改问 `channelDirectId`。

## 2026-12-18　采集默认落点和引用位置经飞书处理者（重构 L1b-4）

- 内核不再读 `lark.capture`：
  - 采集的默认落点经 `captureRouting.defaultSpace`；
  - 引用位置要不要补读，由飞书的 `citationReaders` 处理者判断。
- 飞书开着时一样。飞书关着时默认落点回个人空间，按会话的绑定仍然优先。

## 2026-12-18　凭据确认、AI 登录卡、引用位置和文档权限经渠道扩展点（重构 B4c、B13b）

- 内核不再直接调飞书：
  - 凭据确认的“进入群聊”和群内提醒经 `credentialConfirm`；
  - 成员 AI 登录卡经 `aiLoginCards`；
  - 命令规则 `lark:<名字>` 审批人经 `commandApprovals.approverByName`；
  - 引用位置补读经 `citationReaders`；
  - 文档按人权限经 `docAccess`。
- 飞书开着时一样。
- 飞书关着时只收紧：
  - 凭据提问没有“进入群聊”；
  - AI 登录不发卡，按飞书够不到成员处理；
  - 不补读引用位置；
  - 不问飞书文档权限，成员读不到；
  - 审批人仍按本地人员记录认，不落到本人。

## 2026-12-18　记忆、Wiki、口径、材料提到全库（重构 P13c）

- 四种提议都多了“团队空间 → 全库”：`to: {level:"library"}`，宿主解析成 `members.librarySpace` 指的共享空间，没指定时 409。
  - 不开“个人 → 全库”：个人的先提到团队空间。
  - 采纳人是有 `settings.manage` 的人（`libraryDecision()`）；全库空间自己的管理者不算。
  - 全库换了空间，旧的待决定提议采纳时 409。
- 各种的限制：
  - 记忆：源是团队空间里共享的或提议人自己的记忆。
  - 口径：受限或按飞书权限读的不能提。
  - 材料：`source` 写团队空间的条目，只有那个空间的管理者能提，原主人要给过 `reshare: "library"`（`checkReshare`）；全库条目仍归原主人。
- 主助手带 `group:proposals`；限定空间的任务只能把它可写的空间里的内容提到全库（`submitProposal` 的 `inScope`）。
- `GET /api/proposals/library` 告诉网页配没配全库；换全库空间时设置接口回答旧空间还剩几个读者，设置页提示，不收回。
- 从 `src/kernel/proposals/library-target.ts` 和四种的 `proposals/` provider 读起，测试在 `test/kernel/proposals/library/`。

## 2026-12-18　档案改动提议发给“决定档案改动提议”的人（重构 P5b）

- 新能力 `profiles.proposals.decide`，判断在 `src/context/profiles/proposals/deciders.ts`。
  - 能写进自定义角色；`agents.manage` 隐含它；只有本人能单独分给某个人。
  - 访客、观察者、停用账号不算。
- 复盘提的提示词和设置改动、两天内到期的提醒，发给每个持有人。
  - 本人的通知照旧。
  - 别人的通知只列提议标题，链接打开统一详情。
- 持有人在详情里看这一条的前后差异、提议人和理由，能采纳或不采纳。
  - 列表里只有标题、状态和差异摘要。
  - 档案的其他正文和学习历史仍只有本人看。
- 技能整篇的改动仍由 `agents.manage` 决定。

## 2026-12-18　技能模块关着时，角色还能读自己点名的技能

- 关掉技能模块后，角色或档案在自己的 `skills` 里写了的技能，全文直接写进它的环境说明，别的技能读不到。
  - 只看 `skills` 字段，正文里提到的不算；内置角色按本人调整后的算。
  - 草稿、停用分组里的、缺所需模型的不带。全开时没有这一节。
- 关着时核心里这些也停了，再开时补上：
  - 不播种内置技能；
  - 技能的档案提议不能采纳（409，提议留着），复盘也不能直接改技能；
  - `/skills`、`/approve skill` 回“技能模块已关闭”；
  - 不往账号目录写技能入口，改分组不刷新 Agent 的技能目录；
  - 网页旁的上下文不列技能，本人运行的沙箱不挂技能目录；
  - 启动时两件一次性处理跳过。
- 从 `src/kernel/agent/run/context-inputs.ts` 的 `roleSkillTexts` 和 `src/kernel/agent/prompt/injection.ts` 的 `agents.skills` 读起；测试在 `test/context/skills/module-skills-off.test.ts`。

## 2026-12-18　事项做成可关模块（重构 N10a）

- 新模块 `items`，从 `src/context/items/module.ts` 读起。
- 关着时：
  - 提醒、早上的卡片、到期、汇总、外部同步都停，数据不动；
  - 8 个事项专用工具和 15 条事项接口没有；
  - `omem items`、`omem todo` 报模块已关闭。
- 留在核心：`list_items`、`read_item`、`upsert_item`、需求、外部回写、事项更新提议。
- 模块关着时，服务只拦模块自己登记的接口。清单设了 `routes.sharedPrefix` 的模块（目前只有事项）不再整段拦 `/api/<id>/`，核心接口照常。
- 运行中关掉任何模块，它登记在前缀外的接口也一起关。

## 2026-12-18　续轮时换 AI 不再被漏掉

- 按修改项推进的交办，`continue_code_run` 带 `execution` 或 `review_execution` 时，新 AI 都会记进交办，之后各轮都用它。
  - 以前只有不带 `sync`、`when: now`、`fix` 的那条路记了，另外这几条路都把它丢了：
    - 带 `sync`；
    - 带 `when: now`；
    - 带 `fix` 改评审问题；
    - 只带 AI、不带别的。
  - 结果是开出的轮次还用原来不可用的模型，一轮接一轮失败。
- 不按修改项推进的交办在这几条路上换不了 AI，回复会明说没换、怎么换。

## 2026-12-17　规则回复按指定的飞书机器人查找 @ 对象

- 规则回复触发消息时，显式指定了非 `main` 机器人，正文 `@名字` 需要查人时使用该机器人的应用身份。未指定或选 `main` 时继续沿用调用方机器人的身份。从 `src/kernel/agent/jobs.ts` 的规则回复分支读起。

## 2026-12-17　事项材料认分享条目（P14b-3）

- 给事项加材料可传分享条目 id，保留条目和原件关联；读权限按条目的目标空间和原件限制判断。
- 事项移入共享线时，材料和引用都认目标空间的副本或合法条目。撤销提示“分享条目已撤销”，原件删除提示“原材料已删除”。
- 从 `src/context/items/work/materials.ts`、`src/context/items/members/shared-lines.ts` 读起。

## 2026-12-17　TraeX 模型临时受限时换模型

- 识别 TraeX 的模型限制 983，只避开当前账号的这个模型，按服务提示到次日北京时间 08:00 恢复候选。不算额度，不轮换账号。
- 尚未执行工具时按现有设置换可用模型；已开始工作就不重放。私下通知恢复时间和切换结果，同次限制只报一次。

## 2026-12-17　凭据插件按下载源提供认证

- `provides.downloads` 允许同一份登录支持多个客户端。每个下载源有自己的临时票据、路径规则和客户端变量。Go 的模块与校验库规则移到插件。
- 插件可以改写索引里的包链接。宿主限制索引大小，检查每条本地下载路径，撤销运行会中断传输。

## 2026-12-17　成员在沙箱里下载 Go 模块

- 凭据插件可登记固定的 Go 模块代理。宿主按当前成员认证，只转发模块和校验库的读取请求。
- Go 缓存放到沙箱和 Git 执行器共用的私有临时目录。回收只读模块时，跳过已经删掉的子目录。

## 2026-12-17　运行结果里回看卡片和下一步

- 结果按运行编号读取保存的展示卡和下一步选项，列出点选后会发出的完整指令。中途进展可以展开看。
- 收件人能回看提问、表单和审批，已回答的标出选择和补充说明，待处理的从原卡片作答。

## 2026-12-17　飞书私聊指令漏收

- 飞书按发送者搜索时，`/ai` 和 `/ai拉群` 可能要过几分钟才搜得到。现在每分钟查完近期单聊的所有分页，在本地核对发送者。最多回看 15 分钟，同一条指令只处理一次。

## 2026-12-17　运行缺的 token 能补回来吗？

- 经 API key 中转的轮次缺报时，按本轮上游响应的输入、输出补。豆包返回分项时，整轮和最终回复只取一份。只有上下文占用时仍算缺报。
- 本机归档有会话累计用量时，`scripts/backfill-run-tokens.ts` 用轮次前后的差值核对。默认只读，`--apply` 只补缺报运行并更新当天的 token 快照。
- 数据页的大数按万、亿显示，悬停或点开明细看原值。可以单看缺报的运行。缓存读的平均数和排行只算报了缓存读的运行。

## 2026-12-17　同事请我确认时，怎么查看来龙去脉？

- 飞书卡片的来源和入口由系统生成。`cards/ask-source.ts` 列出发起人和来源群，按群成员身份显示“打开群聊”或“拉我进群”。有网页地址和原会话读权限时还可看完整对话。回答后保留来源和链接。
- `identity/lark-ask-join.ts` 只允许收件人在问题待答时请机器人邀请自己。入群结果写审计和运行事件，不代答，不借用个人登录。
- 正文由助手写。`ask_user(to=…)` 和 `_common.md` 要求写明来源、现象、已查实的情况和需要对方决定的原因。`checkBrief` 在发送前检查“现在”和“问题”两段，缺了就退回补写。

## 2026-12-17　TraeX 什么时候换模型？

- 负载超过 200% 直接跳过。150% 到 200% 之间，只有这个账号用完该模型当天的额度才优先试别的。没有额度窗口或没有新鲜读数时，不按额度用完处理。
- TraeX 只按服务端事件统计排队。按账号和模型记下当天的等待时间和前进速度，结合这一次的进度预估还要等多久。代码见 `accounts/quota.ts`、`backends/capacity.ts` 和 `acp/watch.ts`，回归测试见 `test/kernel/agent/backends/queue-progress.test.ts`。

## 2026-12-17　豆包发完进度，助手还会等结果吗？

- 豆包 OpenAPI 可以为一个问题发多条消息。以前第一条消息结束就会收回工具授权，现在按原问题等整轮结束，取同一问题的最后一条答复。中途重启也按原问题接回。
- 授权明确缺少读取消息权限时，提示模型自行完成，一次回复。代码见 `src/adapters/backends/doubao/doubao-stream.ts` 和 `doubao.ts`，测试见 `test/adapters/backends/doubao/doubao-turn.test.ts`。

## 2026-12-17　成员换了 AI，为什么还在用原来的后端？

- 原来切换工具只改会话的公共设置，成员自己的选择仍然优先。现在重排的这一轮先用切换请求里的 AI，只更新这位成员的会话选择。明确要求以后默认用时，保存个人默认，当前会话也跟随它。
- 指定的 AI 不能用时，对话和普通任务按成员顺序重试。点名的后端把成员登录排在本人登录前面时，先用成员自己的登录。运行记录会写明跳过的模型和原因。
- 代码见 `src/kernel/tools/models.ts`、`src/kernel/agent/session/sessions.ts`、`run/runner.ts` 和 `accounts/member-run-ai.ts`。回归测试在 `test/kernel/agent/accounts/member-ai.test.ts`。

## 2026-12-16　模型为什么有时显示成一串数字或 `ep-…`？

以前服务端、网页各有几份换算，后端探测给的名字只在内存里，重启或没探测过的进程就显示原始 ID。现在只有一处：

- **服务端**：`src/kernel/agent/ai/model-names.ts` 的 `modelLabel(model, backend?)`、`backendLabel`、`modelOption`、`aiLine`；`modelDisplayName` 转调它。探测名写进 kv `model-names`，接入点名仍取模型缓存；旧版只在 `probe:*` 里的名字由服务启动和命令行开库时搬过来，命令行各入口（含 `omem memories`）都经 `src/app/cli/open.ts` 开库。
- **接口**：`GET /api/ai/model-names` 返回 `names` 和 `backends`；运行接口经 `shownRun`（`src/kernel/agent/runs/read.ts`）给 `ai` 加 `modelLabel`、`backendLabel`，代码里读到的运行记录只有 ID。`/api/runs/ais`、编码评审行、任务板尝试、协作进度也带名字。本机没名字时用运行记下的 `ai.modelName`，详情和筛选一样。抽检记录的写作 AI 和核对 AI 都只存“后端 ID · 模型 ID”（`aiText`，核对 AI 原来存的是模型名），`GET /api/quality` 另给 `writerAiLabel`、`checkerAiLabel`（`aiTextLabel`），抽检页显示它们，“同一个模型”也按名字比。
- **后端类型**：后端名带运行方式，`aiLine` 写后端名，运行详情、评审设置和评审结果、任务板、记忆统计、“使用 AI：…”状态行、`/ai` 和 `/model`（飞书下拉和其他渠道的文字）、长任务的跟进 AI 都写“Codex (CLI) · 模型名”；同一模型经两种后端在筛选里分开。
- **单独的后端和拼起来的 ID**：选后端的地方单独显示后端时也写名字：AI 选择框的“跟随默认（…）”和已不在列表里的后端，`/agent` 的当前后端、可选列表（“codex-cli（Codex (CLI)）”，ID 留着是要输入的）和改完的回复。原来直接拼 `ai.profile` 的几处也改走 `aiLine` / `backendLabel`：AI 规则预览卡里“不用 …”展开的列表、前台看到的对话快照、`switch_run_ai` 和 `continue_code_run` 换 AI 的结果文字、`/status` 的 Agent 会话、飞书回答卡底部的“id · 后端 · 模型 · 强度”。
- **网页**：`web/src/modules/agent/lib/model-names.ts` 是唯一入口，`ai-policy.ts`、`probes.ts` 里的两份删掉；飞书 `/model` 卡片、命令行、通知和状态行一起改。
- **守卫**：`test/structure/model-label-guard.test.ts` 扫网页、飞书、命令行、长任务和这些通知里直接插值的模型字段，以及同一行和模型（ID 或 `modelLabel`）一起显示的原始后端 ID（`profile`、`profile_id`、`agent`、`backend`、`defaultBackend` 这类、`profile.id`）；AI 选择框、编码评审页、`/agent` `/model` 和选 AI 的命令里，后端旁边没有模型也扫；记录里存成一行文字的 AI（`writerAi`、`checker_ai` 这类）直接显示也算，抽检、Wiki 核对、AI 规则预览、前台快照和换 AI 的两个工具在扫描范围里；有意显示 ID 的行写 `model-id-ok: 原因`。

## 2026-12-16　没有 origin 的仓库，确认卡为什么还说“推到 origin”？

- **现象**：交办改的仓库没有配置 origin（比如本机的私有插件仓库），“交办完成”卡片仍写“确认后推到 origin，归还工作区”。实际确认时不推送，走的是 `landLocally`：快进合进切出工作分支的本地分支。
- **现在**：卡片按仓库说清楚确认会做什么（`confirmDestination`）。只有一个仓库且没有 origin 时写“确认后不推送：<仓库> 没有 origin，合进本地的 main”，本人自己选的已有分支写“留在本地分支 <分支>”；几个仓库里只有一部分没有 origin 时，写“推到 origin”，括号里列出那几个的去处。按钮仍叫“确认并推送”，流程、对账都按这个名字认卡。跟进汇报里“等你确认推送的交付”补了一句“没有 origin 的仓库合进本地分支”。
- **位置**：`src/loops/coding/branch/code-branch.ts`（`confirmDestination`）、`src/loops/coding/review/decisions.ts`、`src/loops/supervise/supervisor-report.ts`；测试 `test/loops/coding/git/code-land-carry-on.test.ts`。

## 2026-12-16　豆包 OpenAPI 为什么总用默认模型？

- **原因**：豆包 OpenAPI 档案（`doubao`）自己没配模型，角色设置里也只给豆包 CLI 配了（助理是 GPT 6.1 Sol · high）。`runDoubao` 只在档案有模型时才查模型列表、才传 `model_config`，于是一直“已连接 豆包 · 默认模型”，思考强度也跟着没传。命令行探测出的模型 ID 只给 Agent 页当选项用，没人替它选。
- **现在**：豆包档案自己（含角色设置）没配模型时，`resolveRoleProfile` 用同一角色给豆包 CLI 配的模型和强度（`SHARED_MODELS`：两边是同一个账号、同一份模型表）。CLI 存的是名字，`runDoubao` 先按 ID、再按名字对到列表里的 ID。豆包回 `3440001` 不接受这个模型或强度、又不是严格指定时，换一个请求 ID 不带模型重建，状态写明“这一轮用默认模型”，不让这一轮失败。
- **位置**：`src/kernel/agent/backends/models.ts`、`src/adapters/backends/doubao/doubao.ts`；测试 `test/kernel/agent/backends/models.test.ts`、`test/adapters/backends/doubao/doubao.test.ts`。

## 2026-12-16　豆包 OpenAPI 的答复为什么同一段出现两遍？

- **现象**：约三十次回复里有一次（2026-12 的 286 次豆包 OpenAPI 运行里 9 次），答复正文是同一段文字首尾相连写了两遍，中间没有分隔。重复的总是最后一两块正文，前面的过程话不重复。
- **原因**：流在末尾把一整块正文又发了一遍（整段的 `text.delta`，或最终 `text` 帧里本身就是两份），`runDoubao` 照单拼上；流结束后也没有回头读存下的回复。会话跑完就删了，拿不到原始帧，分不清是哪一种，两种都按下面处理。
- **现在**：流里收到 `message.completed` 后读一次 `GET /messages/:id`，以存下的为准；一块正文恰好是同一段文字连写两遍（每份至少 16 字）时只留一份，整段重发的那一帧也不再推到流上，运行里记“豆包把一段正文整段重复发了一遍，只留一份”，以后能数出它还发不发生。
- **位置**：`src/adapters/backends/doubao/doubao.ts`（`unrepeated`、流结束后的读取）；测试 `test/adapters/backends/doubao/doubao.test.ts`“keeps one copy of a text block sent twice”。

## 2026-12-16　研究试验为什么把本人的桌面和 omem 停了，现在怎么防？

- **经过**：凌晨一个 aad 研究试验写了清理脚本，从试验日志里收集 HOME，对同一用户下 HOME 对得上的进程发 SIGTERM。早先失败的一次日志里混进了真实 HOME，于是本人的 systemd、Plasma 和 omem 都被停掉；omem 重启后接回这个运行，脚本又跑了一遍。试验当时不在本人沙箱里：`agents.ownSandbox.includeKinds` 没有 `study-trial`。
- **放进沙箱**：本机已把 `study-trial` 加进 `includeKinds`。沙箱有自己的 PID 命名空间，同样的脚本只看得到、只停得了沙箱里的进程。试验技能（`skills/library/study-trial`）加了一条：收尾按启动时记下的 PID 或进程组停，不扫全用户的进程。
- **放进沙箱后试验照常能跑**，补了两处：
  - `$XDG_RUNTIME_DIR` 换成本轮私有、0700 的空目录（`mount-plan.ts`）。原来是只读挂着的真实目录，私有桌面建不了 at-spi，aad 看不到任何应用；外面的密钥环、gpg-agent 套接字也一直连得上。
  - 本轮自己起的显示上，aad 由垫片就地运行（`wrapper.ts`、`command-mounts.ts`）。原来沙箱里的 aad 一律交给桌面执行器，执行器操作的是本人的桌面，不是试验自己的 Xvfb。
- **还没挡住**：不隔离网络时，X11 的抽象套接字仍能连上本人的显示（`SI:localuser` 放行同一用户）。要挡得开出网隔离，见 `docs/v2/kernel/sandbox-everyday.md`“边界”。

## 2026-12-16　成员沙箱里 python3 为什么卡死，“沙箱兼容矩阵”为什么升级一次弹一次？

- **卡死**：工具管理器的垫片（一个程序答应很多名字）里有受保护的命令时，沙箱把这个程序的路径换成分派入口，原程序挪到 `/tmp/.omem-programs/native/`。原程序在 PATH 上找“下一个不是自己的 python3”时按路径比较，挪了位置就认不出自己，又去运行指向分派入口的同名链接，来回启动到超时。现在 PATH 上有这类链接的目录在沙箱里重建，不受保护的名字直接链到挪走的那份（`command-mounts.ts` 的 `relinkMultiName`）。目录按受保护命令清单和 PATH 每次启动时算，不逐个登记；受保护的名字仍进闸门。
- **兼容矩阵加一项** `multi-name`：PATH 上有经分派入口运行的名字时，挑一个不受保护的跑 `--version`，卡到 10 秒算失败。`runtime` 一项超时也写明“10 秒没有结束”，不再写“没有输出”。
- **通知去重**：失败项和上一次结果相同就不再通知。以前按“指纹 + 失败项”去重，每次升级都把同样的失败再报一遍；现在原因变了、修好后又坏了才再报。

## 2026-12-16　成员为什么半夜收到“请登录 Claude Code”和“用你自己的 Codex 账号”？

- **原因一：后台运行也在提醒**。“没人等着就不提醒登录”原先只看 `QUIET_MEMBER_KINDS` 里手写的三种（整理、事项收尾、到期检查），定时的材料标注复核、一轮对话后派生的沉淀和写作都不在里面。现在授权卡、账号页通知、`wait` 的等待和“用你自己的账号”都只在有人等着的运行里发生，判断用 `runs.ts` 的 `someoneWaits`，和队列分槽同一个口径。`QUIET_MEMBER_KINDS` 只管这几种先用谁的账号。
- **原因二：带 `ownAI` 的一步绕开了成员 AI 顺序**。Wiki 核对、标注复核这类“用角色自己 AI”的步骤跳过了成员顺序，落到角色默认（默认 Claude），连这一类运行的 AI 规则排除了它也照样去试，于是先提醒登录 Claude，再借本人的 Codex 又提醒一次。现在这类步骤对成员也按成员顺序（编码、评审除外）；角色默认被 AI 规则排除时，从第一个允许的备用后端开始，不为它提醒。运行里“按成员 AI 顺序选择”前面写的是顺序第一项，不再是角色默认。
- **逐后端开关**：`agents.accountReminders`（设置 → 成员 → 成员的 AI 账号每行的“提醒登录”，`PUT /api/agent-accounts/:backend/reminder`）。关掉后不再提醒成员登录这个后端，也不为它等登录；借用和换后端仍按 `agents.accounts`。
- **位置**：`src/kernel/agent/run/runs.ts`（`someoneWaits`）、`accounts/member-run-ai.ts`、`accounts/member.ts`、`accounts/state.ts`（`loginReminderOn`）、`run/runner.ts`、`web/src/modules/agent/components/AgentAccountsAdmin.vue`；测试 `test/kernel/agent/accounts/member-ai.test.ts`、`agent-accounts.test.ts`。

## 2026-12-16　数据页的 token 用量为什么一直是空的？

以前各后端只报上下文占了多少（`usage` 事件的 `used` / `size`），没有一次运行写过输入输出。现在拿得到数的后端每轮结束时报一次，运行事件里按运行累计。

- **ACP**：`session/prompt` 回应里的 `usage`。ACP 草案把它写成整个会话的累计，各家实际不一样，所以后端目录里每家写明 `promptUsage`：
  - `turn`：每次回应是这一轮自己的数。本机在同一会话连问三句，claude-agent-acp、codex-acp、TraeX、Antigravity 都是这样；gemini-cli 没法登录，看的源码。
  - `session`：会话开始以来的累计，记的是和上一次回应的差。续上的会话（恢复的、从宿主接回的）第一轮没有可减的，不写；计数倒退的那轮也不写。
  - 没写的后端（Copilot、Qwen、Cursor、OpenCode 等，本机没装或没登录）不写 token 数，数据页算“没报”。
  - 各家 `inputTokens` 含不含缓存不一样（TraeX 已含），按 `totalTokens` 判断后统一成“输入含缓存读写、`cached` 是其中读缓存的部分”。
- **命令行**：`codex exec --json` 的 `turn.completed.usage`、`claude -p` 的 `result.usage`。
- **没报的不写**：豆包命令行、豆包 OpenAPI 没给 token 数；宿主自己直连模型（决策模型、看图、检索）不挂在运行上。数据页把它们列为“没报”。
- **累计**：后端发 `tokens` 事件（这一轮的数），记录时加上这次运行上一条累计，写成一条只带 `input` / `output` / `cached` 的 `usage`。复用会话的下一次运行只算自己那一轮。读上下文占用的地方（工作板、对端派单状态、遥测）只取带 `used` 的那条。
- **位置**：`src/kernel/agent/runs/run-tokens.ts`、`acp/updates.ts` 的 `promptTokens` 和 `promptUsageReader`、`backends/catalog.ts` 的 `promptUsage`、`backends/cli.ts` 的 `cliTokens`；测试 `test/kernel/agent/runs/run-tokens.test.ts`、`test/kernel/agent/acp/acp-tokens.test.ts`。

## 2026-12-16　记忆模块的定时复核和夜间整理还会等够一批吗？

- **定时排队恢复同步**：记忆模块加载时绑定复核、目录整理和做梦的排队实现，清单回调直接调用；运行处理器仍按需加载。排队保留调度器的来源上下文，不再在动态导入后丢掉定时来源。
- **等待条件不变**：少量新记忆仍等满一批或到最长等待时间；夜间变化不足继续等，保留上次整理时间与存量游标。手动“立即运行”照常不等。
- **回归**：`test/context/memory/module-memory-schedules.test.ts` 经真实调度器和模块定时回调覆盖三种运行来源、复核攒批与超时、做梦等待与手动运行；做梦执行到原处理器，模型调用用桩。

## 2026-12-16　数据页怎么分块、按什么筛、token 用了多少？

- **分块和目录**：“omem 自己”分成用量、花费、提醒、回答、编码与流程、知识、服务几组，左边一列目录（窄屏是顶上一行胶囊）标出正在看的块，点一下跳过去。地址带 `section=`、筛选和块自己的筛选（`tokens.by=backend`），刷新或分享回到同一块。
- **看到才算**：页面先读 `GET /api/insights/overview`（顺序、分组、块筛选、关键的数、筛选选项），每块到了视口附近才取 `GET /api/insights?sections=a,b`；服务端每块单独算、单独缓存，明细和拆开只算那个数所在的块。一块出错只影响它自己。
- **新筛选**：后端（`runs.ai.profile`，按档案名字显示）、谁发起的（本人或成员 / 访客和有人找你 / 后台 / 没记下）。模型选项带它跑过的后端，名字只经 `modelDisplayName`，认不出的纯数字和 `ep-` id 不露出。
- **用了多少 token**：每次运行最后一次报的输入、输出、缓存读，按天和八种维度拆，列出各后端报没报、最耗 token 的十次运行。每天的快照多存四个 token 指标。
- **位置**：`src/loops/insights/`（`insights.ts`、`counting.ts`、`tokens.ts`、`meta.ts`）、`src/context/metrics/omem-usage.ts`、`web/src/modules/insights/`；说明见 `site/features/insights.md`。

## 2026-12-16　关掉档案复盘后，助手的说明和技能还在吗？

- **继续使用**：`profiles` 模块只控制档案复盘和用量统计。当前助手的自定义说明、挂载技能和最近复盘时间保留；无冲突的角色三方合并照常，有冲突时提示重新打开模块。
- **夜间保留两件事**：提议过期和个人技能分享提醒继续，只停止档案复盘。关闭重启后复盘接口返回 404，已经排队的复盘和角色合并取消；再开恢复入口，不重新排已取消的任务。
- **验收**：`test/context/profiles/module-profiles-off.test.ts` 在同一数据目录串联全开、关闭重启、再开，使用生产模块清单、HTTP 和独立 worker 入口；反馈为测试处理器。点名回归 5 文件 31 用例和类型检查通过。
- **契约基线**：接口迁移新增 2 条动态绑定调用的静态歧义，计数同步为 1232；知识读写缺口不变。

## 2026-12-16　提给团队的记忆、Wiki、技能在网页上哪里看、哪里定？

- **进化页多了“提议”页签**：成员也能打开。“待决定 / 我提出的 / 已处理”读统一提议接口，点开在右侧抽屉里看逐段对照、公开摘录、来源和期限；采纳、不采纳、撤回、撤销采纳、提交草稿只在服务端给了这个动作时出现。原来的时间线改叫“变化记录”，和评测集一样只有本人看得到。
- **旧链接不跳新版本**：地址 `#/evolution?proposal=<种类:id>&ask=&version=` 带着当时的提问和版本，失效时只说明失效、给回列表的按钮。通知里旧的 `#/ui/<askId>`（技能分享卡、提议决定卡）转到同一条提议。
- **工作页不重复**：“需要你处理”里一条提议和通知它的提问卡只列一次、计一次，顶上的“共 N 条”用同一个数。
- **引用抽屉认分享条目**：指向材料分享条目的引用经条目读原件，写明撤销和原件删除，能打开分享它的提议。
- **位置**：`web/src/modules/improve/lib/proposals.ts`、`components/ProposalList.vue`、`ProposalDetail.vue`、`views/Evolution.vue`、`web/src/modules/asks/views/UiItem.vue`、`web/src/modules/work/`、`web/src/ui/citations/CitationDrawer.vue`；测试 `test/kernel/proposals/web-proposals.test.ts`。

## 2026-12-16　同一张上线单的几张卡为什么开出了两回跟进？

刚开的那一回只有卡片标题、现状为空，判断模型看不出 0.57 秒后来的另一张卡是同一张上线单。现在判断归属时，每一回还带着开始时的那条信号、在盯的标识，以及和新信号共有的链接、长编号。宿主不按共有标识直接并，项目共用的编号也会共有，由模型分辨。判断记进决策记录（场景 `situation`，门槛默认 0.5）；“新的一次”把握不够时并进最像的那一回。

## 2026-12-16　命令审批卡片上的“发起”链接打开哪里？

- **飞书消息优先**：链接打开这次运行回答的那条飞书消息；唤醒和后台交办顺着上级运行找。没有记下位置、在话题里的消息打开那个话题（引用飞书消息的链接同样如此）。不是从飞书来的打开 omem 里的对话，没有对话才打开运行记录。
- **认不出的失败留底**：成员的只读命令失败、插件认不出原因而改用本人登录重跑时，运行事件里留下成员那次输出的末尾 600 字（审计不留），方便对照改插件。
- **不先取令牌**：命令行登录说明加了一句，要令牌的命令直接运行，不要先执行打印令牌的子命令再传进去。
- **位置**：`src/kernel/agent/command-gate/requests.ts` 的 `sourceLink`、`src/kernel/channels/citations.ts`、`src/kernel/agent/credentials/credential-execution.ts`；测试 `test/kernel/agent/commands/command-card-source.test.ts`、`test/kernel/agent/credentials/credential-fallback.test.ts`。

## 2026-12-16　有人找你、长任务的卡、共同的线为什么老打扰我？

- **简短提醒先等你自己回**：私聊或点名找你、分诊判为简短提醒的，以前马上把原话转一遍，飞书本来就提醒过了。现在不紧急的先等 `notify.firstNudgeDelayMinutes`（默认 30 分钟），你回了或点了表情就不发，还没回才发一条“过了 30 分钟你还没回”。
- **长任务的卡一天一条**：“跟进停住了”这类原因，同一天消失又出现只改原来那张卡。看 AI 能不能用之前先重查出口；额度用完时写额度和恢复时间，不再写“出口结果过期了”。Claude 回答正文里的“You've hit your weekly limit · resets 9pm”按额度用完处理，到点再试，不再每分钟重开一次会话。
- **决策模型用不了会告诉你**：当天额度用完立刻说一次，别的错一小时内三次才说；同一个模型一天一张卡，后面再出错只改卡上的次数。
- **一批整理不再把事项挂到没引用的群**：整理同时读了几个群时，事项只关联它引用了的群；以前会全挂上，共同的线再按“同一个群”把不相干的事项并过去。

## 2026-12-16　持续跟进的上限、成员的记忆写到哪、助手提示词里的别的 omem

- **上限能让助手改了**：`save_situation` 加 `max_active`、`max_per_day`、`window_minutes`、`quiet_days`，`null` 恢复默认。工具结果和确认卡片列出“原值 → 新值”；经卡片恢复默认时，确认里记下要清掉的项（`cleared`），不再在 JSON 里丢掉。规则页“做什么”下多了“上限”三格。
- **只读的成员的偏好写进他的个人空间**：成员在当前空间只是读者时，环境写明这一点和他的个人空间；相关空间那句不再说“只写进当前空间”。`remember` 等在这里被拒时，报错也指向个人空间，团队的经验写不进就在回答里说明。
- **别的 omem 只写一句**：本人助手的常驻说明只列最近一次连得上的节点和它共享的空间，连不上的不写；各节点能请教的 Agent、助手和可借的 AI 改由 `list_agents` 列出，连不上的标出来。
- **看提示词更好找**：只有一个 Agent 的运行，收起的“上下文”标题行右边就有“看提示词”。

## 2026-12-15　查询限流会找同事借登录吗？

- HTTP 429 不再当成权限不足。旧例子不再匹配这类失败。
- 查过无权的资源，5 分钟后再读会复查发起人和已开放的兜底账号。本人从前台给成员补充消息后，下次查询就复查。
- 同一人或同一会话向同一持有人借同一种凭据查同一资源，已有待答卡，或在过去 24 小时内拒绝、超时或取消，不再重复发卡。

## 2026-12-15　群里开话题回复时，前台会把两条新问题合在一起吗？

普通群选择按话题或话题独立时，`lark-bot.ts` 在首问入队前就按根消息分会话。飞书发送回执或追问带回话题 ID 时，`bindTopicRoot` 更新原会话，运行和前台继续使用同一会话 ID。群共用和普通平铺回复保持原行为。

## 2026-12-15　Codex 提前恢复额度后还要等吗？

后台或手动读取确认账号各窗口都有余量时，omem 会清除读取前的账号额度限制。模型限制、排队避让和读取期间新报的限额不动。

## 2026-12-15　豆包续期失败或本地等待超时怎么办？

- **豆包 OpenAPI** 的独立登录续期被拒后，再查同一应用下本人已启用的飞书连接。
- **豆包 CLI** 等待超时且无法确认远端完成时，按原故障切换策略跳过同源模型，并提醒接手者核对写入。

## 2026-12-15　别人分享到团队空间的材料能搜到、能用 read_source 读了吗？

- **能搜到**：网页搜索、Agent 的 `search` 和聊天里的 `/search` 会搜你经条目能读的原件。命中写成条目：条目 id、目标空间、原件的行号，不带原件所在的个人空间、路径和标注；飞书权限还没核对的只给标题和提示。原件你本来就能读的，也显示成条目。
- **入口不能指定条目**：三个入口只传登录用户和范围，由检索自己按这个人现在的权限算；请求参数、工具参数里写条目或名单都不算，范围只能缩小。命令行检索和别的服务器（联邦）检索不带条目，联邦读条目 id 是 404。
- **`read_source` 认条目 id**：经条目读原件，行号是原件的，不看原件所在空间；条目收回时说“分享条目已撤销”，原件删除时说“原材料已删除”。不读目标空间的人只会被告知条目不存在。读原件自己的 id 照旧。
- **聊天 `/search` 也过材料自己的可见性**：受限材料只给名单里的人和空间管理者，飞书权限没核对的只给标题，和网页、`search` 一样。
- **位置**：`src/app/http/search.ts`、`src/app/tools/search.ts`、`src/loops/chat/commands/knowledge.ts`、`src/context/sources/tools/resolve.ts`；测试 `test/context/search/entries/entries-entrypoints.test.ts`、`test/context/search/shared-entry-federation.test.ts`。

## 2026-12-15　重构第 4–6 期这一批合进来后，用起来有哪些不同？

- **全库空间**：能管理设置的人可以把 `members.librarySpace` 指向一个共享空间（经 `PUT /api/settings`，网页设置页还没有这一项）。指定后所有活跃成员成为它的读者，之后新建、批准、恢复的成员也补上。记忆、Wiki、口径、材料四种还不能提到全库（等 P13c），现在只能从自己的个人空间提到团队空间。个人空间、交办工作区、下面挂着仓库的空间不能当全库，全库空间下也不能再挂仓库。全库从一个空间换到另一个后，成员在旧空间的读者身份不自动收回。
- **候选技能**：提议人提交后，决定人在提议详情里能看到提议人确认的那一版描述、正文和附件；个人技能之后再改过，只提示“需提议人重新确认”。旧的技能分享卡能映射到统一提议（`GET /api/skills/share-asks/:askId/proposal`）。
- **学习、洞察可以单独关**：两者都成了模块，关掉后接口、定时（“学到了什么”）、远程命令 `insights` 都不在；数据保留，再开恢复。
- **研究、方案、评测和夜间复盘可以单独关**：方案（`designs`）关掉时，新交办即使设了总要方案也直接编码，等着确认方案的旧卡失效，等着的交办点“不等方案，直接改”继续。研究（`studies`）关掉时，流程里的试验、修复、定方向几段停在“研究功能不可用”，等本人处理，本人点“做完”“跳过”照常。评测与复盘（`improve`）关掉时，`/api/evals/*`、`/api/replays` 不在，`omem eval`、`omem replay` 报模块已关闭，夜间收题和重放停下，不再录工具录像；已有的复盘结论照旧被读。
- **导入飞书文档**：没开飞书模块时，导入飞书链接报“这个地址需要启用 lark 模块”，不再当普通网页抓。成员导入时用他自己的飞书连接。
- **飞书模块关着时**：工具调用仍按飞书原来的规则决定用谁的身份；对账草稿不再自动发出（报“没有可用的渠道发送”）；整理引用的飞书群照样检查是不是这个人的。
- **委托审批**：只有被借用飞书身份的那个成员能批准，判断统一在名单检查里；旧提问照读。成员已停用时旧提问直接拒答。
- **规则发回复**：回在某条消息下、转发、前台另开话题都经渠道发，请求和原来一样；正文超过 18000 字改为分条发。
- **位置**：`src/kernel/proposals/library-target.ts`、`src/context/skills/share/review.ts`、`src/loops/{learn,insights}/module.ts`、`src/loops/flows/ports/`、`src/kernel/tools/channel-points.ts`、`src/kernel/asks/recipients.ts`、`src/kernel/channels/contract.ts`；进展记在 `docs/v2/restructure/progress-4-6.md`。

## 2026-12-15　Wiki 页面、记忆和事项能引用别人分享到团队空间的材料了吗？

- **能，写条目 id**：`src:<条目id>#L起-L止`，行号是原件的。页面引用表同时记原件 id（正文、hash、行号和引用锚跟原件）和条目 id（谁能读、是否还有效）；直接引用原件的照旧。
- **按条目判断谁能读**：写的人要能经条目读到；共享空间的页面，空间里每个读者也要能经条目读到，原件受限的不能引用。标题、行和摘录只给经条目读得到的人；同一原件的两个条目分开判断。原件所在的个人空间不因此对谁开放。
- **收回和删除分开说**：条目被收回时提示“分享条目已撤销”，原件被删时提示“原材料已删除”，写入时退回、`read_page` 和页面详情里也分开标出。
- **事项挂到共同的线**：引用的原件在线所在空间有条目、空间的人都读得到时，引用改成条目 id 一起移过去；挂着的材料仍只认副本。
- **位置**：`src/context/sources/shared/cites.ts`，`src/context/wiki/checks.ts`、`pages/storage.ts`、`store.ts`、`entry-lines.ts`，`src/context/sources/links/reach.ts`、`cite-anchors.ts`，`src/context/memory/quality.ts`，`src/context/items/work/evidence.ts`、`members/shared-lines.ts`。

## 2026-12-15　AGENTS.md 为什么变短了，原来的细节去哪了？

- **现在的 `AGENTS.md`**：只留重构后的结构基准（五层、模块、主体、提议、渠道、context 种类）和必须遵守的约束，约一百行。功能介绍和做法细节不再放里面，归档的变更记录也不再逐个列出文件名（同目录 `changes-*.md`，按关键词搜）。
- **渠道里以谁的身份读写**：飞书两种身份、以本人身份写的每一条路径、以成员身份读写的规则、访客、本人明确要的例外（Chrome 扩展、Figma、浏览器资料借用），原样搬到 `docs/v2/adapters/channel-identity.md`。`AGENTS.md` 只留红线：不新增这类路径，改现有的先问本人。
- **文档怎么写**：各文档的分工、排版、同步更新、配套包和截图的细则在 `docs/v2/writing-guide.md`；脱敏红线仍在 `AGENTS.md`。
- **开发细则**：角色和工具分组、会话、界面检查、运行与依赖、验证与交付的做法细节在 `docs/v2/dev-conventions.md`。
- **顺带改的一句**：“有人找你”的草稿原来写“由本人在卡片上点发送”，实际在 omem 网页上答同一条提问也会发出（仍是本人亲自），文档里补上了。

## 2026-12-15　/mode 为什么变成设置回复方式，话题和群的上下文在哪里设？

- **原来**：`/mode chat|topic` 管的是话题和群是否共用一个会话，`/mode topic` 和默认完全一样；发了它以为回复会进话题，实际仍在群里引用回复，也没有任何设置能让回复自动开话题。
- **现在的 `/context [群共用|按话题|话题独立]`**：接过原来 `/mode` 的作用，另加“话题独立”：每个话题一个会话，提示里只放话题自己的消息，不带群主界面的。不带参数时列出当前会话、每轮带上哪些消息、`/link`、摘要、空闲换会话和回复方式。`/topic` 开的话题照旧总是独立。
- **现在的 `/mode [平铺|话题]`**：设回复方式。话题档下，在群或机器人私聊主界面发的消息，回答和过程卡片以原消息为根开话题回在话题里；第一轮仍由群里的会话回答，之后在话题里追问按 `/context` 的规则接。命令回执仍直接回。话题群里每条消息本来就是话题，`/mode` 拒绝设置。
- **旧数据**：存着 `mode: "chat"` 的群照旧共用一个会话（`chatContextOf`），用 `/context` 改时清掉旧值。`mode: "topic"` 本来就等于默认。
- **在网页看**：设置 → 采集 → 飞书会话的列表里，每个会话标出非默认的回复方式、上下文规则、空闲时长和回答档案。
- **位置**：`src/loops/chat/commands/chat-context.ts`，`src/kernel/agent/session/threads.ts`（`ChatSettings.context` / `reply`、`chatContextOf`），`src/adapters/channels/lark/bot/lark-bot.ts`（`replyInThread`），`lark-bots.ts`（`topicKeepsToItself`），`src/adapters/channels/lark/personal/chats.ts`（`capturedChats` 的 `answering`），`web/src/modules/intake/components/LarkCapturedChats.vue`。
