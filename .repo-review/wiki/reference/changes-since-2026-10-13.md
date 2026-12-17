---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-12-18
---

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

## 2026-12-14　/stop 之后为什么有两条回复，审批卡上的长 id 为什么变了，选模型卡为什么第二天早上才到？

- **/stop 两条回复**：停下的那一轮自己会在原问题下回“（已停止）”（卡片尾部带运行 id），`/stop` 又回一条“已停止 1 个任务。”。现在停下的都是飞书等渠道消息发起、正等着回复的对话轮时，`/stop` 不再回话（渠道只给这条命令点个表情），停下的那一轮回“已停止”，不带括号；还有别的任务（后台、帮查）一起停时仍回“已停止 N 个任务。”。
- **审批卡上的长 id**：卡片为遮住密钥把 JSON 参数解析后重新输出，超过 2^53 的整数（视频 id 之类）被舍入，卡上显示 `…092000`，实际执行的命令不受影响。现在 JSON 参数里没有要遮的字段时原样显示；有要遮的字段时，长整数按原文输出。
- **审批卡的命令**：插件认出操作的那类卡（12-11 起）把命令当普通文字显示；现在都放在代码块里，这类卡不截断。
- **选模型卡**：`/模型名` 对上几个模型时发的选择卡按普通提问处理，夜间免打扰时段延到早上才发，当时只看到一句“请选择要用的模型。”，话题删了以后卡片第二天早上出现在群里。现在这张卡标了 `answersCommand`，算作当场要答的提问，免打扰时段也立即发。
- **位置**：`src/loops/chat/commands/sessions.ts` 的 `stop`、`answersInChannel`，`src/kernel/agent/session/inbox.ts`（`CommandTask.quiet`），`src/kernel/channels/common.ts`；`src/kernel/agent/commands/command-args.ts` 的 `shownJson`；`src/adapters/channels/lark/cards/renderers/command-cards.ts`；`src/kernel/agent/backends/ai-command.ts`、`src/kernel/asks/ask-urgency.ts`。测试在 `test/threads.test.ts`、`test/kernel/agent/commands/command-args.test.ts`、`test/adapters/channels/lark/cards/lark-asks-delivery.test.ts`。

## 2026-12-14　编码评审为什么不再分“轻 / 标准 / 完整”档？

- **现象**：档位按改动行数套评审项，套出来的常和改了什么对不上：搬一万多行 mock 落在“完整”档五项全跑，几行鉴权改动落在“轻”档只有功能评审；按轮推进的交办和分支评审还要先估档、再判档，“完整”档默认停下等本人确认计划。
- **改动**：去掉 `review.tiers` 和它的条件、`maxRounds`、`lead`、`confirmPlan`、`rotateModels`，去掉编码前后判档、计划确认卡、`review_tier` / `--tier` 参数和 `GET /api/review-tiers`。两种交办都由评审负责人用 `plan_review` 定评审项，宿主只给改动事实、各评审项的采纳记录、本人点名的评审项和满足加入条件的评审项；角色说明写默认只做功能评审、小改动只做功能评审、别的要有指向文件或问题类型的理由、合并进来的别人的提交不算。本人点名的一定在内；负责人失败时只做功能评审和点名的。轮数用 `agents.autoAdvance.codeRounds`（设置 → 推进），换模型列表不为空就从第 2 轮起轮换（可关）；宿主不再强制加精简，“在修过的地方又修”作为事实交给负责人。外部 Agent 自己评审、本人指定这一轮只做哪些、续轮沿用上一轮、只改样式的交办仍不问负责人。
- **旧数据**：配置里的 `review.tiers` 加载时丢掉、下次保存从文件里去掉；旧运行里的 `reviewTier`、`roundReview.tier`、计划里的 `tier` 等不再读；还没答的旧计划确认卡照常能答。
- **位置**：`src/loops/coding/code-loop.ts` 的 `leadReviewPlan`、`src/loops/coding/code.ts`、`src/loops/coding/review/review.ts` 的 `fixedReviewPlan`、`src/loops/coding/loop/checks.ts` 的 `patchedAgain`、`src/loops/coding/roles/review-lead.md`、`src/core/config.ts` 的 `moveOldSettings`、`web/src/modules/coding/components/ReviewSettings.vue`；测试 `test/loops/coding/review/review-plan.test.ts`、`test/kernel/config/config-merge.test.ts`。
## 2026-12-14　复用的分支同步了发布分支，评审为什么把别人的改动也算进来？

- **现象**：在一条已经提过合并请求的分支上接着改，开工前按要求同步了发布分支。自己的改动只有 11 个文件、一百多行（生产代码 10 行），评审看到的却是 26 个文件、648 行，评审负责人因此多排了架构、规范、界面几项，评审也评了合并进来的别人的代码。
- **原因**：复用分支的比较起点（`diffBase`）只在拉这条分支自己的 origin 时往前挪；合并别的分支（`onto`）时不动，合并进来的提交就都算成了这次的改动。
- **改动**：同步合并或变基到别的分支时，交办在比较起点之后还没有自己的提交，起点就推进到合并后的提交。已经有提交以后再同步，起点不动（合并进来的提交会一起显示，这时分不开）。
- **位置**：`src/loops/coding/branch/code-sync.ts` 的 `syncSteps`、`noWorkYet`；测试 `test/loops/coding/git/code-diff-base.test.ts` 第二条。
## 2026-12-14　成员的内部命令行为什么在沙箱里“找不到”，还被记成没有权限、发了两张卡？

- **现象**：成员的后台运行里，`acme-cli` 用他自己的登录一跑就报 `bwrap: execvp ~/.local/bin/acme-cli: No such file or directory`。omem 用本人的登录原样重跑成功，于是把这行输出记成“没有权限”的例子，之后同样的报错都告诉 Agent“让成员去申请权限”；本人还在两秒内收到两张“omem 沙箱里的命令出错”，其中一张的报错后面多了“是没有权限，以后直接认出”。
- **原因**：`~/.local/bin/acme-cli` 是链接，指向 `/home/<名>/…`，而 `/home/<名>` 本身又是到真实 HOME 的链接。执行器按 PATH 上的路径运行程序，只在本人的执行器里补了 HOME 这条链接，成员的执行器里链接解析不到。本人重跑成功是两边沙箱不同，不能说明成员的登录有问题；omem 自己那条“记下了一个例子：…输出“bwrap: …”…”的状态又被当成一条新报错，引号后面的字带进了去重签名。
- **改动**：PATH 上的程序是链接、目标经过某个链接目录时，执行器里补上同样的链接（只建链接，不多挂内容）。输出里有沙箱报错（`bwrap:`、只读文件系统）时，本人重跑成功不学例子、不记“没有访问权”、不让成员重新登录，Agent 的报告也不留；学过的例子不拿来认沙箱报错。运行问题从状态里摘报错时截到右引号。
- **核对**：在真实机器上用同样的挂载跑 `acme-cli --help`：没有 HOME 链接时复现同样的 `execvp` 报错，补上后正常输出。
- **位置**：`src/kernel/agent/commands/command-executor.ts` 的 `executorMounts`、`programLinks`，`src/kernel/agent/credentials/credential-execution.ts` 的 `unknownOwnerRun`，`src/loops/improve/command-learning.ts`，`src/kernel/agent/run/run-trouble.ts` 的 `sandboxFailure`、`sandboxTrouble`；测试 `test/kernel/agent/commands/channel/command-mounts.test.ts`、`test/loops/improve/command-learning.test.ts`、`test/kernel/runs/run-trouble.test.ts` 末尾各一条。
## 2026-12-14　origin 的历史被改写后，配对设备为什么更新不了？

- **现象**：清理仓库历史并强推后，各台设备的 `omem peer call <它> update` 和远程 `git pull` 都卡在 `git pull --ff-only`：本地 HEAD 不再是 origin 的祖先，每次都失败，只能登上那台手动 reset。
- **改动**：两条命令先拉一次 origin。HEAD 和 origin 分叉、且本地至少有一个提交在 origin 上有同作者、同时间、同标题的副本时，判定为历史被改写，发卡片请本人确认：卡上写有多少个提交有副本，列出只在本地的提交和未提交的改动。点“重置”时宿主重新核对（HEAD 没变、检出干净），把原 HEAD 存到 `refs/omem/before-reset/<时间>` 再 `reset --hard`，是 `update` 发起的就接着更新、重启；点“先不动”什么都不做。只有本地提交的普通分叉照旧报 ff 失败。手动跑 `scripts/upgrade.ts` 时遇到同样的分叉，打印原因和重置命令后退出，不再去试 https。
- **提交前的脱敏检查**：新增 `scripts/redact-check.ts` 和 `.githooks/`（`git config core.hooksPath .githooks` 后生效），提交前查新增的行和提交说明，推送前查要推的提交新增的行和说明（一次带着三百个以上远程没有的提交时直接拒绝：多半是把改写前的旧历史合了回来）：本机家目录、主机名，以及仓库外私有词表（`~/.config/omem/redact-terms.txt`，一行一个正则）里的词。
- **位置**：`src/kernel/peers/deploy-reset.ts`、`peer-exec.ts` 的 `git` 和 `update`、`scripts/upgrade.ts`、`scripts/redact-check.ts`、`.githooks/`；测试 `test/kernel/peers/deploy-reset.test.ts`、`test/structure/redact-check.test.ts`。

## 2026-12-14　成员登录时勾了豆包，为什么整次授权都失败？

- **现象**：成员在浏览器登录页勾「豆包云端 AI」后点登录，直接回到登录页，提示“当前飞书应用未开通 doubao:model:read、…”。飞书应用只开通了豆包的 8 项用户权限。
- **原因**：登录前会读应用开通了哪些权限，功能的权限只要有一项没开就整次拒绝（飞书授权页遇到未开通的权限也会整次拒绝）。豆包功能把模型、项目、会话列表这些附加权限也算成必需，而跑豆包本身用不到它们；同样的原因，只授权了 8 项的人账号页也不算授权了豆包。
- **改动**：功能的附加权限应用没开通时不申请，缺了功能必需的权限（`requiredScopes`，豆包是 `DOUBAO_REQUIRED` 三项）才拒绝，提示写明哪项功能缺哪些权限、请主人开通、登录时也可以先不勾它。登录页和账号页提前标出应用开不了的功能（接口给功能带 `lacking`，登录页要加 `?lacking=1` 才读应用权限，免得每次打开页面都去问飞书），不能勾，写明缺哪些权限。本人的 `omem doubao auth` 设备码授权也只申请应用开通了的豆包权限，应用没有会话列表权限时不再提示重新授权。飞书网页应用免登失败改走授权页时，把飞书给的原因带给服务端写进日志（以前用户只看到飞书一闪而过的“授权失败”，日志里什么都没有）。顺手修了演示数据脚本：持续跟进的关注没写用户，`--serve` 起不来。
- **位置**：`src/kernel/identity/http.ts` 的 `/api/auth/:provider/start` 和 `appLacks`、`src/kernel/identity/features.ts`、`src/adapters/backends/doubao/doubao.ts` 的 `authorizeDoubao`、`web/src/modules/members/views/Login.vue`、`Account.vue`、`web/src/lark/LarkApp.vue`、`scripts/doc-screens.ts`；测试 `test/kernel/identity/connections/connections.test.ts`、`test/adapters/backends/doubao/doubao.test.ts`。
## 2026-12-14　HOME 下有挂载点时，沙箱里的 HOME 为什么整块只读？

- **现象**：远程桌面的驱动器目录（`~/thinclient_drives`）一直挂着，前一天 209 轮运行的 HOME 都是只读：`osdk --yes trust` 写 `~/.config/osdk/trusted-configs.lock` 报 EROFS，npm 写缓存报 EROFS，写 `~/.cache`、`~/.config`、`~/.local` 的工具都失败。浏览器测试临时挂的文档门户（`…/doc`）也会这样。
- **原因**：沙箱的用户命名空间里 HOME 下的挂载被锁定，内核不肯拿下面有锁定挂载的目录当 overlay 的下层（EINVAL），以前遇到就把 HOME 整块只读挂。
- **改动**：身份层分开挂。HOME 和每个含挂载点的目录各挂一层，下层是本轮现做的桩（已有条目的名字和类型，1 MiB 以内的普通文件带内容）；其中没有挂载点的子目录各挂一层，下层是真实目录；挂载点本身、大文件和套接字只读绑定，出网隔离时不放套接字。隐藏的和计划自己挂的路径只留桩。各层的改动合回同一版身份层，格式不变，挂载点出现或消失时整块挂和分开挂可以交替。这些目录里已有的子目录不能删除或改名，超过 1 MiB 的已有文件只读，运行开头的说明写明。
- **核对**：在真实 HOME 上起沙箱，写 `~/.config/osdk/`、`~/.cache/`、`~/.npm/`、`~/.local/` 和 HOME 根目录都成功，驱动器目录写报只读，真实 HOME 不变，同一身份下一轮读得回。
- **位置**：`scripts/sandbox-home.py` 的 `split_home`、`merge_parts`，`src/kernel/agent/sandbox/sandbox-home.ts`，`src/kernel/agent/sandbox/mount-plan.ts` 的 `bwrapArgs`；测试 `test/kernel/agent/sandbox/sandbox-home.test.ts` 末尾两条。
## 2026-12-14　并发检索为什么总在排队、全文结果还常被丢掉？

- **现象**：12-13 一天 3644 次检索，中位 3.4 秒、慢的一成超过 8.4 秒，Agent 等检索累计约 4.3 小时；全文阶段有 295 次在 5 秒预算内没完成（约一成检索丢了全文结果），重排超时 103 次。
- **原因**：每条读通道（SQL、重排、向量、编码）只有一个子进程，任务严格排队。二十来轮 Agent 同时检索时，排队吃掉了大半预算；SQL 通道超时还会杀掉进程，下一个任务要等它重启。
- **改动**：SQL 通道按机器核心数开 2–4 个进程，本地重排最多开 2 个，向量和批量编码各保留 1 个。任务先给空闲进程，全忙时按需增开或排到最短的队列；排队照旧计入超时，杀掉超时的进程只影响它自己队列里的任务。重排自动线程数按进程数分摊核心，每进程最多 16 线程。诊断按通道列出 PID 和 RSS 合计。浏览器上下文先按地址查材料、再用剩下的预算查相关页面，复用已经起来的进程。
- **核对**：6000 个片段、20 路并发的本地对照，只走 SQL 的检索 p50 / p90 从 789 / 822 毫秒降到 360 / 443 毫秒；真实重排模型在这种并发下超时从 72/80 降到 65/80，仍接近预算。T2Retrieval 全文 nDCG@10 前后都是 69.01。常驻服务器上的超时率和内存待复测。
- **位置**：`src/context/search/read-process.ts` 的 `ReadPool`、`local-models.ts` 的 `onnxThreads`、`browser/browser-context.ts`；测试 `test/context/search/read-pool.test.ts`、`search-process.test.ts`。
## 2026-12-14　每分钟的会话清理为什么让主线程卡半秒？交办里跑测试为什么一天两千多条 git 走到常驻服务？

- **现象**：常驻服务器的错误日志每分钟一条“事件循环卡了 500–700 毫秒”，点名的是会话清理的 `json_extract(input,'$.restarted.sessionId')`，一天累计约 15 分钟。交办在沙箱里跑 omem 自己的测试时，测试从临时目录 `git fetch` / `git clone` 的命令全部经执行器在常驻服务上跑，12-13 一天 2443 条，每条都写运行事件和审计。
- **原因**：`releaseRetainedSessions` 每分钟对整张 `runs` 表做 JSON 条件扫描（约 130 毫秒，结果几乎总是空的）；判断交办是否一周没有新运行时每个交办各扫一遍本周运行（约 30 毫秒一次，常有十来个）；找被替换的对话会话时对每条保留会话把 `conversations` 整表扫一遍（约 100 毫秒）。`remoteGit` 把所有 `fetch`、`clone`、`push` 都算远端，不看仓库是不是本机路径。
- **改动**：重启标记只由 `markRestarted` 写，整表只在它之后和每小时找一次，其间只按 id 看上次还在跑的运行；本周运行每轮只扫一次，建成集合查；仍挂在对话上的会话先一次读出来再比对。常驻服务器数据上这一步从约 550 毫秒降到约 70 毫秒。`remoteGit` 在仓库参数是本机路径或 `file://`、命令里没有网络地址（含选项值里的）时算本地，远端名和网络地址照旧经执行器；这个函数会被沙箱的命令包装按源码嵌进去，所以用到的东西都写在函数里面。结构测试的夹具从仓库根目录改到系统临时目录，只读检出里不再报 `EROFS`。
- **位置**：`src/kernel/agent/session/session-cleanup.ts`、`src/kernel/agent/run/runs.ts` 的 `restartMarks`、`src/kernel/agent/git/git-command.ts`；测试 `test/kernel/agent/sessions/session-cleanup.test.ts`、`test/kernel/agent/commands/command-executor.test.ts`、`test/structure/*.test.ts`、`test/kernel/db/dialect/sql-inventory.test.ts`。

## 2026-12-14　重启后任务还在跑，思考气泡为什么显示任务失败？

- **现象**：一轮回答正在出思考气泡时 omem 重启。Agent 宿主把这一轮接了回来（“接回重启前仍在运行的……这一轮没有中断”），任务继续改文档，飞书里的气泡却已经显示任务失败，之后的过程也不再进气泡。
- **原因**：启动时 `closeStaleBubbles` 把 `lark_cot_open` 里记着的气泡一律以 `reason: error` 结束，不看运行是否还在。普通对话轮恢复后没有人再开气泡。
- **改动**：记录里多存下一个思考段编号、还在转的工具行和没关的思考段（每次推送成功后有变化才写）。启动时运行还在排队或进行的，接管原气泡：先关掉旧的思考段，加一行“omem 重启了，接着处理”，之后的事件经共用的监听写进去，运行结束时照常收尾；旧工具行等到结果就结束。运行自己的进度（回答进度、后台回合气泡）之后再 `startCot` 时认领这个气泡，不另开一个，事件只走认领方。重启期间已做完的按做完结束、无话可说的撤回，失败或取消的标失败；查不到运行的才和以前一样标成中断。
- **位置**：`src/adapters/channels/lark/cards/lark-cot.ts`；测试 `test/adapters/channels/lark/cards/lark-cot.test.ts` 末尾三条。
