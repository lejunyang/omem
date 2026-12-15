---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-12-16
---

## 2026-12-16　模型为什么有时显示成一串数字或 `ep-…`？

以前服务端、网页各有几份换算，后端探测给的名字只在内存里，重启或没探测过的进程就显示原始 ID。现在只有一处：

- **服务端**：`src/kernel/agent/ai/model-names.ts` 的 `modelLabel(model, backend?)`、`backendLabel`、`modelOption`、`aiLine`；`modelDisplayName` 转调它。探测名写进 kv `model-names`，接入点名仍取模型缓存；旧版只在 `probe:*` 里的名字由服务启动和命令行开库时搬过来。
- **接口**：`GET /api/ai/model-names` 返回 `names` 和 `backends`；运行接口经 `shownRun`（`src/kernel/agent/runs/read.ts`）给 `ai` 加 `modelLabel`、`backendLabel`，代码里读到的运行记录只有 ID。`/api/runs/ais`、编码评审行、任务板尝试、协作进度也带名字。本机没名字时用运行记下的 `ai.modelName`，详情和筛选一样。
- **后端类型**：后端名带运行方式，`aiLine` 写后端名，运行详情、`/model` 下拉、长任务的跟进 AI 都写“Codex (CLI) · 模型名”；同一模型经两种后端在筛选里分开。
- **网页**：`web/src/modules/agent/lib/model-names.ts` 是唯一入口，`ai-policy.ts`、`probes.ts` 里的两份删掉；飞书 `/model` 卡片、命令行、通知和状态行一起改。
- **守卫**：`test/structure/model-label-guard.test.ts` 扫网页、飞书、命令行、长任务和这些通知里直接插值的模型字段；有意显示 ID 的行写 `model-id-ok: 原因`。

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

## 2026-12-13　附了下一步按钮的回答末尾为什么多一句英文？

- **现象**：助手先把回答写完，再调 `suggest_next` 附按钮，之后又补一句“The answer above is my full reply. Below it are two buttons…”，飞书里的回答末尾就多了这句。另一轮调用后把整段回答又写了一遍，本人收到两份。12-01、12-02 两次只改了工具说明和返回（先附按钮再写正文；正文写完就结束），这种情况没止住。
- **数据**：12-02 以来带按钮的回答中，调用前的文字只是一句开场（“正在附上下一步按钮，然后给结论”）的最长 156 字；调用前已写完正文的有 8 轮，正文 664–2088 字，调用后不是收尾句（“总结已发在上面……”“原因就是这些，点下面的按钮……”）就是整段重写。
- **改动**：`cutSegment` 遇到附按钮、而当前这段已有 300 字以上（`ANSWER_BEFORE_BUTTONS`）时另开一段，`replyFromSegments` 把这一段排除在回答外：调用之后没有别的工具调用时，回答就是调用前写好的正文。开场白不到这个长度，照旧和后面的正文并成一段；附按钮后又真做了一步，回答照旧取最后一步之后的文字。调用后的文字仍在运行记录里。ACP 和命令行后备都走这里。
- **核对**：用常驻服务器上 23 轮“调用前后都有文字”的真实记录重放：按规矩先附按钮的 15 轮回答一字不变，8 轮去掉了收尾句或重复的那一份。
- **位置**：`src/kernel/agent/types.ts`；测试 `test/context/work/agent-work.test.ts` 的 replies。

## 2026-12-13　命令缺的是另一种登录，为什么提示成“没有权限”？

研发平台命令行的部分功能（网页终端等）除了平台登录，还要一个单独的 SSO 浏览器会话。成员缺这个会话时，插件只能在“没登录”和“没权限”里选：报没登录会让宿主把仍然有效的平台登录标成过期、发一个解决不了问题的登录链接；所以插件报了没权限，成员和本人看到的是“没有这个资源的权限”，接着弹借号卡片。

- **规则可以指向另一个凭据**：`outcomes` 里 `unauthenticated` / `expired` 下的规则、`outcome` 的返回值可带 `credential`（同一插件另一个凭据的 id）。宿主把那个凭据标成过期、替这个人发起它的登录，飞书私聊收到的是它的授权链接，授权完对话接着做；提供命令的凭据不动（`credential-outcome.ts` 的 `troubleLogin`）。
- **成员兜底**：成员自己的登录报缺另一种登录时，提醒和说明写那个凭据（“没登录 SSO 会话，已提醒他授权”），本人的登录照常兜底这条只读命令。
- **兼容**：插件 API 带 `supportsOutcomeCredential`，老宿主拒绝这个字段，插件看标记再写。

## 2026-12-13　Windows 上 Codex 为什么一启动就退出？

`vendor/codex-prefetch.cjs` 用 `process.execve` 换成真正的 Codex 进程。Windows 的 Node 也有这个函数，但调用就抛 `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`，于是 Windows 上每次用 Codex 的运行都在启动时失败。现在 Windows 上直接走子进程那条路，退出码照传（`test/kernel/agent/acp/cli-args.test.ts`）。

## 2026-12-13　派到“仅备份”设备上的研究试验为什么一直排队？

“仅备份”的设备只开对话类运行，后台类一律留在队列。别的设备派来的试验（`peer-trial`）属于后台类，所以把这样一台机器登记成研究的执行环境后，试验在本机显示进行中，在那台上永远不开始。

- **派来的试验照常跑**：`src/kernel/base/node-mode.ts` 的 `BACKUP_RUNS` 列出仅备份时仍然开始的后台运行，现在只有 `peer-trial`；`runs.ts` 的 `nextRunnable` 按它放行。
- **别的不变**：这台自己的定时和后台运行、别的设备任务板派来的任务（`peer-work`）仍留在队列。
- **排队原因写明**：被留住的运行，排队原因是“这台只做备份：后台运行不开始，用途改回完整后接着跑”。

## 2026-12-13　CI 红了，日志摘录里为什么没有失败的测试？

测试运行器在某条测试失败时就报了（TAP 的 `not ok`、Rust 的 `panicked at`、Go 的 `--- FAIL`），整套跑完后步骤才以 `##[error]` 结束，两处可以隔几百行。摘录原来只围着 `##[error]` 和末尾取，失败的测试名和断言落在省略的部分里，`github_run` 的 `max` 调多大都拿不到。

- **摘录带上失败的测试**：`github_run` 的日志（`plugins/github/actions.ts` 的 `cutLog`）给每条这样的行留前 3 行、后 25 行；推送后宿主看 CI 的摘录（`plugins/github/ci.ts` 的 `logExcerpt`）在错误段之前多留第一条失败的测试，几段平分字数上限。
- **认哪些行**：`ci.ts` 的 `TEST_FAILURE`，两处共用。

## 2026-12-13　研究的方向很长时，跟进为什么选不上？

卡片的选项只留前 40 个字。方向的目标比这长、第 40 个字又正好是空格时，存下来的选项以空格结尾，跟进写回的文字去掉首尾空格后对不上，宿主一直回“请按研究关卡的原选项回答”，这一轮停在“定方向”。

- **截断后不留结尾空格**：新建的提问选项截到 40 字后去掉尾部空格（`src/kernel/asks/ui-blocks.ts` 的 `OPTION_LABEL_MAX`，`asks.ts` 的 `createAsk` 用它）。
- **跟进写回时两边都去空格再比**：已经存下来、带结尾空格的选项也能选上。
- **写回整句也算**：选项被截过时，跟进把提问正文里的整句目标写回来，只要它以唯一一个被截选项开头，就算选了那一项（`src/loops/supervise/supervisor-code.ts` 的 `answerWorkerQuestion`）。

## 2026-12-13　提议、渠道和 context 的重构做到哪了？

重构第 4、5、6 期各合进了第一批，全开状态下对用户可见的只有 Telegram 一处。逐件的落点和偏离设计的地方见[第 4、5、6 期的进展](../../../docs/v2/restructure/progress-4-6.md)。

- **Telegram 的提问变成按钮卡**：会话里的提问发成带按钮的消息，回答或失效后那条消息跟着改，回编号仍然能答。评审计划、确认推送这类宿主提问，以及问别人的、带表单的，照旧发文本。通知有新状态时改原来那条消息，不另发一条。
- **六种提议读成同一种记录**：技能分享、档案改动、Mock 改动、设计规范、事项更新、沉淀提名各有一个适配，原表和原接口不动。谁能采纳仍由各自原来的检查决定，统一的决定流程还在做。
- **渠道有了契约和注册表**：插件渠道、OneBot、Telegram 作为渠道实例登记，由注册表接上会话投递、通知、提问、展示块和认人。飞书还走原来的路径。
- **18 个 context 种类有了声明**：每个种类写明存在哪、谁读谁写、往提示词的哪个位置注入。提示词仍由原入口拼，二十个分支的字节对照没有变过。
- **新的结构守卫**：渠道之外直接查渠道的表、读渠道的配置、本人身份的写命令字面量三项，以及 context 读写和声明的差异，都带只减不增的基线。

## 2026-12-13　模型和工具按谁的权限办事？

插件检查未通过时，系统主人只有在能查看事项、操作流程时才收到放行卡。撤销权限后不能再放行。

搭档拿不准是否换方向时，卡片和通知只给这轮的发起人。点选前还会查他现在能不能操作这次运行。

起草和试用规则时，模型跟着操作的人。试用只看他能读的消息，退群后立即重试也看不到旧消息。规则里引用的空间都要检查权限，启用卡在点击时再查一次。

成员手动导入文件或网址时，解析插件用成员自己的设置。飞书附件由空间自动收录时用空间主人的设置。归档和分级只把本次运行能看的群画像交给模型。

Wiki 每晚按各个空间的主人补写重点文档。关闭查看成员个人空间后，成员的任务仍能照常排队。停用账号不占名额。手动补写和页面上的文档统计跟着当前读者的权限变化。

设备配对只认有效账号。请求缺少登录身份时，不能借用本人的权限。旧子运行没存用户时，沿父运行查谁能接手、能给哪条工作线交进展。事项关注的会话归事项主人，找不到事项时不创建。

复习、打分和修改学习目标都按账号分开。自动出卡只用目标主人当前能读的材料。目标换了空间，已排队的任务就停下。

两人整理同一段聊天，各看自己的已读进度。收尾事项时，另一人的整理任务不会让自己的回复被跳过。事项卡片按收件人能读的行补上发言者和链接。旧提醒里跟在引用后的原话也会去掉，点选后重画卡片时再查一次权限。

档案复盘读过成员的个人空间，关闭查看权限后，这轮提议会从档案、待办和技能试用里消失。已打开的详情不能继续处理。重新授权后，临期提醒仍能发出。

模型超时、审批结果和后台读取完成通知都要指明收件人。诊断汇总和服务状态页按当前权限筛选运行。关闭查看成员个人空间后，故障列表也不再展示里面的任务。见[谁的通知和审批记录](../../../docs/v2/restructure/identity.md#谁的通知和审批记录)。

编码交办的评审和提前交付卡都问原发起人。撤权后不能再答卡，只能改样式时不能借交付卡推送分支。见[谁能回答评审卡](../../../docs/v2/restructure/identity.md#谁能回答评审卡)。

聊天命令按发送人的权限查空间、运行和会话。旧关联撤权后，下一轮聊天不再带上它的摘要。见[聊天命令能读哪些记录](../../../docs/v2/restructure/identity.md#聊天命令能读哪些记录)。

每次工具调用都要带上使用人。成员用共享模型时，命令和出网检查仍认运行发起人。只有本轮已获同意的代办能切换受益人。见[登录和运行权限](../../../docs/v2/restructure/identity.md#登录后谁能接着做)。

## 2026-12-13　成员的飞书机器人缺权限，谁来扫码？

成员去 **账号 → 我的助手** 里给自己的助手扫码，结果发给他。主机器人仍由实例主人在渠道页更新。扫码期间如果换了应用、换人或停用，旧链接不能覆盖现有密钥。见[助手的归属](../../../docs/v2/kernel/mesh.md)。

## 2026-12-13　项目换了管理者，原来的技能提议谁能点？

要在原名单上，现在也要有管理权。原管理者失去权限后不能点，新管理者也不能替他答。提议人可以重新提交。提议卡和进化操作都按这条规则检查。见[个人技能的权限](../../../docs/v2/context/personal-skills.md)。

## 2026-12-13　档案复盘会用到谁的记忆和回答？

档案由全库共用，关联的记忆、运行和建议各有自己的读取范围。隐藏成员的个人空间后，相关样本不计入档案统计，也不进复盘材料。成员补充的话不算本人的纠正。见[档案复盘权限](../../../docs/v2/restructure/identity.md#私有档案能交给谁的模型)。

## 2026-12-13　把技能提给项目，会连自己的记忆一起给吗？

不会。提议和采纳时都检查引用。个人空间里的材料和记忆要先删掉引用，哪怕提议人能读两个空间。个人空间按登记的主人找决定人，主人停用时也不会改由管理员接手。见[内容归属表](../../../docs/v2/restructure/identity.md#7-内容属于谁)。

## 2026-12-13　omem 的主人能看到我的个人空间吗？

打开「我的账号」就能看到当前状态。默认能看到。主人在「设置 → 成员 → 个人空间」关掉后，自己的账号和助手都只能看自己的个人空间和共享空间。这个开关不影响成员本人。

跨空间运行可能引用其中任何一份材料。只要一处不可见，整条运行就会隐藏，原来能读全库的旧记录也一样。见[个人空间的权限和验收](../../../docs/v2/restructure/identity.md#6-谁能看成员的个人空间)。

## 2026-12-13　别人补充群里的会话，听谁的设置？

看这一轮的发起人。发起人没在“我的账号”里选过，就用工作所在空间的设置。空间也没选过，才看“代你回复”里的默认值。补充者自己的选择只对他发起的会话有效。

空间管理者可以改这个空间的默认值，不能替别人改个人选择。查询 `GET /api/me/sessions/settings?space=…` 时会检查空间读权限，结果里的 `level` 表示用的是哪一层。

## 2026-12-13　成员选 AI 时，用的是谁的模型列表？

云端后端按账号保存检测结果。会话命令、选型工具和交办都查当前账号的模型。成员自己授权后，即使本人没登录，他也能用云端后端。撤销授权后，短任务和搭档也不能借本人的登录继续使用。

内核不再把用户参数缺省为本人。已有运行改选 AI 时，宿主先检查操作者的权限，再按目标运行的用户检查模型。见[身份验收](../../../docs/v2/restructure/identity.md)。

## 2026-12-13　登录后还能继续刚才的对话吗？

等待登录时失去空间权限，或会话已归档、运行已取消，授权完成后就不再自动继续。会话切换工具权限时，旧进程的令牌也按新一轮更新，不能换账号继续用。见 `test/kernel/identity/connections/login-resume.test.ts` 和 `test/kernel/agent/sessions/live-session-tools.test.ts`。

## 2026-12-13　新会话和补读的附件存到哪里？

没有指定空间时，飞书会话按发起人的采集范围选空间，其他渠道用他的个人空间。已归档的群附件仍留在群所在的空间。成员用自己的登录补读未归档的附件，按他的采集范围保存。

## 2026-12-13　谁能撤销分享？

消息发出的引用快照归运行受益人。规则只借成员登录时，仍由本人撤销。评审链接归发起分享的人。引用只取原运行范围与当前权限的交集，补授权不会扩大旧运行的范围。见 `test/kernel/identity/shares.test.ts`。

## 2026-12-13：谁的通知反馈会影响下一次提醒？

后台任务查本次服务对象的通知和反馈。列通知、标已读、查连续批准次数也要传具体账号。附件、会话和提议的调用者漏传账号时，类型检查会报错。

## 2026-12-13：怎么防止新任务又默认归本人？

`createRun` 在写库前拒绝空用户。旧版子运行仍按当初的父运行找回账号，名额和检索记录算给发起人。

结构测试检查每处 `createRun` 的用户参数，写死本人、在空值时退回本人或漏传都会报出调用位置。`src/kernel/identity/` 以外的 `OWNER` 引用也有独立的上限。

## 2026-12-13：另一台 omem 请教 Agent，接收方记在谁名下？

接收方把运行记在对端服务账号下，本机提供模型。每次请教只读当时共享的空间，撤掉 Agent 或空间授权后，旧请求取不到答案。配对设备直接调工具时，记录认证调用者。

## 2026-12-13：谁能确认一句话起草的 AI 规则？

有权查看和编辑 AI 设置的成员可以从设置页或对话发起。预览只发给发起人，改稿沿用他的账号。收回编辑权限后，旧卡不能再改设置。只有查看权限的成员可以看规则，不能起草。

## 2026-12-13：同一空间里两个人的指标会交给谁？

Agent 按账号和空间分开采集。成员改查法后用自己的账号取数，单改门槛不换人。收回写权限后，已经排队的也不能再取。插件仍按绑定的连接取数。

## 2026-12-13：哪些任务还要核对本机账号？

设备接活要有仍有效的配对。Git 认领会带上本机账号的在办事项，任务范围缩小后不再沿用原来的候选。持续跟进只从本人办完的事项学习，发提议前核对收尾运行。见[运行归属](../../../docs/v2/restructure/identity.md)。

## 2026-12-13：谁来归档材料、核查线索和写 Wiki？

成员个人空间里的材料归档、补写问法、线索核查和提名写作都归成员。写页只读这批提名能用的依据。跨空间迁移旧页面和回扫回答仍由本机账号统一办理。

## 2026-12-13：点了卡片，后续任务算谁的？

点击人只负责给出选择。会话和后台任务沿用原账号。成员接手的任务不带本人的规则原话或上一轮临时借用的工具。借用登录时发的卡不能接着办，排队后撤权也会停。见 [第三期运行归属](../../../docs/v2/restructure/identity.md)。

## 2026-12-12：远程页可以打开 Android 设备

**怎么用**？本人在远程页新建会话时多一种“设备”：列出连在 omem 所在机器 adb 上的手机，或按 `host:port` 连一台开了无线调试的，打开后看实时画面、点按、滑动、按导航键、输入文字。画面和操作由 ai-auto-android 的 `aactl assist` 提供（启动约定和 `aad assist` 相同，宿主照旧转发到 `/remote/<id>/`），程序在 设置 → 设备 → Android 设备 或 `omem setup device` 经 osdk 安装，安装包自带 adb。设备会话只有本人能开，可以像浏览器会话一样交给成员只看或操作，没有录制、网址导航和剪贴板同步。机器只装了 `aactl` 时，页面跳过浏览器资料和桌面编码检测。本人能打开手机、调画质，获授权的成员只看到交给自己的设备会话。

**设备池怎么接**？插件声明 `permissions.deviceProvider` 并用 `api.deviceProvider` 注册 `list` / `acquire` / `release` / 可选的 `renew`（`packages/plugin-sdk/server.ts`，进程内和隔离运行都支持）。打开时宿主以开会话的人占用一台（默认 15 分钟）、连上 ADB 再起画面；有人看时提前续期。到期还没续上就断开画面。关会话、设备掉线、占用后启动失败或正常停用插件时，归还本次占用的设备。占用和归还记 `audit_events`。来源说这台设备本来就由这个人占着（`held`）时，关会话不归还；打开前已经连着的 ADB 端点关会话时不断开。

**代码在哪**？`src/adapters/remote/devices/`（`aactl.ts` 调命令，`leases.ts` 管占用）、`src/adapters/remote/sessions.ts` 的 `openDevice` / `openProviderDevice`、`src/core/tools.ts` 的 `deviceControl`；前端 `web/src/modules/remote/components/RemoteDevices.vue`（设备选择）、`RemoteViewerSettings.vue`（画面设置，从 `web/src/modules/remote/views/Remote.vue` 拆出）、`web/src/modules/remote/lib/devices.ts`。接口和清理规则见 `docs/v2/adapters/remote.md` 的“设备接口与设备来源”，回归在 `test/adapters/remote/devices/remote-device.test.ts`、`test/adapters/remote/devices/web-remote-devices.test.ts`。Agent 现在没有操作设备的工具。

## 2026-12-12：Windows 上成员的 API key 后端配置存在哪里？

Codex 和 Claude Code 按成员写到 `agents/keyed-users/<成员>/`。`keyedHome` 现在按系统路径分隔符识别这个目录，避免在 Windows 上误用本人的 `agents/keyed/`。

## 2026-12-12：重构方案和结构守卫

**第二期搬了哪些文件**？29 批已经归组。运行时在 `src/kernel/agent/`，材料、检索、Wiki、记忆和事项在 `src/context/`，业务环节在 `src/loops/`，渠道在 `src/adapters/channels/`。测试按同样的层和模块找。目录和文件都已达标，25 个文件、800 行的上限不变。

**网页从哪里看**？各模块的页面、组件和前端库在 `web/src/modules/`，公共控件在 `web/src/ui/`。页面地址和模块开关不变。代码索引设置里的基线分支标签在窄屏上也能完整显示。

**工具和角色从哪里加载**？`src/app/agent-tools.ts` 依次登记常驻工具，`src/app/module-code.ts` 加载随开关启停的模块。调用和权限检查仍经 `src/agents/tools.ts`。角色目录由 `src/kernel/agent/role-catalog.ts` 登记，共用说明在内核的 `roles/` 下。

**发布包带了哪些文件**？构建后用 `npm pack --dry-run --json | node scripts/restructure/check-package.ts` 核对。设计插件的清单、3 份档案和 5 个技能都在模块的 `plugin/` 下。构建版从 `dist/plugins/` 载入独立插件的代码，英语插件带上默认关闭的每日学习规则。升级脚本从 `dist/src/kernel/db/sql-driver/` 加载 PostgreSQL 驱动。

**在途分支怎么合**？先按 `docs/v2/restructure/move.md` 预览并重跑搬迁脚本，再用 `node scripts/restructure/move-module.ts --all --check` 检查有无遗漏。SQL 覆盖率脚本会递归查找各模块的测试。

**迁移后怎么复验**？按 `docs/v2/acceptance.md` 的“模块搬迁”检查工具表、路由和打包内容。Figma 测试入口会检查有没有选中测试，全文检索评测会检查排序参数是否接入，安装包从根目录读取 StartLux 工程。

- **关闭内置模块后发生什么**：重启后，网页按模块隐藏入口和设置，随带插件和改过的档案暂停使用。工作进程取消排队的原型和修复任务，旧卡失效。重新打开保留数据和档案。Mock 的接口、拉取条目和预览钩子归自己的清单管理。验收从 `test/kernel/module-off.test.ts` 和 `module-roles.test.ts` 开始。

- **M4 关闭设计模块后仍可交付任务**：交付检查和原型转正监听先读模块开关，关闭时不读取模块配置、不查界面规范、不做自动对照。单项交付继续标成完成，原型阶段正常记录且不再产生模块关闭的挂钩警告。读实现从 `src/loops/uidesign/finish-lint.ts`、`compare-migrated.ts` 开始；假 ACP 交付及阶段回归见 `test/kernel/module-config.test.ts`。

- **M4 保存其他设置时保留模块配置**：公共 `configSchema` 改为保留顶层扩展键，`Config` 继续按核心严格结构推导。成员助手等保存入口再次解析配置时，设计模块的关闭选项及其他模块值不再被删除。读实现从 `src/core/config.ts` 开始；回归见 `test/kernel/module-config.test.ts` 的公共解析和成员设置 HTTP 用例。

- **M4 模块配置和命令行**：实例配置的模块顶层键在解析和三方保存时保留，核心类型保持严格结构。模块用自己的 schema 读取缺省值，设置分区按清单和启用集合重算；关闭时不返回模块配置、拒绝修改，文件原值保留。设计模块的配置和 `uidesign lint` 移到 `src/loops/uidesign/module/data.ts`，CLI 执行时由宿主统一检查开关。读实现从 `src/kernel/modules/config.ts`、`src/auth/settings-sections.ts` 和 `module/data.ts` 开始；验收见 `test/kernel/module-config.test.ts`。`setSceneCapture` 待 M1 合并后在 `module/start.ts` 补一行。

- **T5 三条路径的编码限制**：“有人找你”的处理、`run_agent` 借工具和规则交办在调用时读取最新的编码启动与角色工具标记。设计模块开启、关闭、重开后，`uidesign_fix` 和 `uidesign_proto_promote` 均不能从这些路径启动编码轮。入口在 `src/mentions/mentions.ts`、`src/agents/tools.ts`，运行桩回归在 `test/kernel/module-code-boundaries.test.ts`；模块宿主初始化顺序保持。
- **M1 关闭模块时仍可管理权限**：角色和成员覆盖按全部模块声明校验名称、全局与空间作用域。关闭模块后仍可保存原权限，权限目录和实际授权继续按启用集合生效。从 `src/auth/capabilities.ts` 的 `declaredCapability`、`src/auth/permissions.ts`、`src/auth/http.ts` 读起；回归在 `test/kernel/module-routes.test.ts`。
- **M1 设计模块迁移**：设计模块的十组路由、41 条规则和三项权限搬到 `src/loops/uidesign/module/http.ts`、`module/access.ts`；修复与转正监听、预览批注和 Mock 钩子搬到 `module/start.ts`。这些部件在调用时动态加载实现，核心三个文件不再引用设计模块。主程序在 worker 前等待模块启动；独立服务器使用同一个启动部件，预览行为保持。清单的 `start` 返回类型支持异步停止函数。
- **M1 宿主接通模块声明**：权限项、接口规则按启用集合重算，权限关闭后对所有人失效而原授权保留；接口在核心路由之后登记，公开规则跳过登录。`GET /api/modules` 向登录用户返回启用模块。`finish_task` 和运行工具权限遍历模块声明的两个扩展点，设计模块登记原处理者。从 `src/auth/capabilities.ts`、`src/auth/routes.ts`、`src/kernel/tools/module-hooks.ts` 读起；关闭和恢复的入口测试在 `test/kernel/module-routes.test.ts`。

方案在 `docs/v2/restructure.md`：代码分成内核、context 种类、环节、适配四层，“本人”改成按人和空间的主体，提议与晋升并成一条通路，分七期做。第 0 期先加守卫，不改任何运行行为。

- **模块自己的迁移链和拉取清单（M2）**：从 `src/kernel/modules/migrations.ts` 读起，SQLite 在核心链后逐版事务升级，版本单独记录，关闭仍升级。PostgreSQL 的初始化、检查和升级在 `src/core/sql-driver/schema.ts`，生成器支持模块版本。`src/core/pull-data.ts` 合入全部模块的表；设计的七项拉取规则与两张本机表归到 `src/loops/uidesign/module/data.ts`，结构版本表不拉取。

- **依赖方向**（`scripts/structure-layers.ts`、`test/structure/layers.test.ts`）：`RULES` 给 `src` 下每个文件定层和模块；下层引入上层、环节之间或适配之间直接引入，按模块对计数，只减不增。新文件直接放进 `src/<kernel|context|loops|adapters>/<模块>/`，没有归属的文件报错。
- **体量和写死的东西**（`scripts/structure-inventory.ts`、`test/structure/inventory.test.ts`）：目录直接文件数上限 25、源文件上限 800 行、`OWNER` 标识符总数、渠道之外引入渠道实现的文件清单，都带基线。
- **要涨时**：两个脚本各有 `--update-baseline`，提交说明里写原因；`--report` 打印现状。基线数字记在方案第 14 节。
- **为谁做、用谁的登录和 AI 账号？** 第 280 版用 `runs.beneficiary_id`、`identity_id`、`payer_id` 分开记，原用户仍在 `user_id`。换人须有本轮授权，重启不会恢复旧授权。付费人跟随主模型账号，远端代跑留空。升级与重排见 `test/kernel/run-subjects.test.ts`。
- **等消息的规则算谁的？** 本机账号负责等消息、延时和等群里回应。规则换空间后旧等待停止。成员自己的关注调用预查时，命令也按这位成员的权限检查。
- **规则转交的工作算谁的？** 替成员做时，档案、编码和评审归成员。只借登录时归本人。转交档案时不把本人的原任务、完全访问权限和临时指定的 AI 交给成员。验收见 `test/kernel/delegated-identities.test.ts`。
- **谁能决定是否继续评审或应用？** 交办用户仍须能访问相关空间。普通交办查编码权限，只改样式的交办查原仓库的样式授权。原任务和新任务分属两个人时，编码报告留在交办用户的会话。见 `test/kernel/decisions.test.ts` 和 `test/kernel/code-identities.test.ts`。
- **谁能批准这次交办？** 规则替成员交办，成员在本次授权期间能批准。换过身份再换回来，旧卡也已失效。多人提问保存发卡时的名单，网页答卡和延迟执行时再查权限。多位管理者共用一条提问，其他收件人从第 281 版起按用户建索引（`src/kernel/asks/recipients.ts`）。
- **成员发起的运行归谁？** 单页写作、手动巡检、整理记忆和同步目录按请求人归属。切分支和换目录会先检查能否编辑材料，同步后的巡检另查 Wiki 写入权（`test/kernel/space-sync-identities.test.ts`）。`/as` 单次交办看谁发了消息，摘要看会话归谁。记忆和 Wiki 目录的下一批沿用当前运行的用户，按当时的授权重算范围。验收见 `test/kernel/run-identities.test.ts`。
- **同一群有几份副本，附件写到哪里？** 写回采集时的那一份。本人采集不会把成员的个人副本搬进团队。私聊指令还要核对原登录，访客只读仍然开放的空间，知识库建议由本人的全库任务提交。
- **谁接着处理群里的问题？** “有人找你”按收件人回查。成员自己关注的群由成员的会话接着看，撤权后不能再跟进。整理经验只用本人的关注，提交前重查当前空间。
- **成员写的页面由谁抽检？** 全库抽检和改写用本机账号，记录保留原作者。核对中途有人改页或换了定级，旧结论不会覆盖新版本。见 `test/kernel/identity/quality-audit.test.ts`。
- **同一个项目里，谁的交办会进我的周报？** 近况和周报按受益人挑编码交办，流程看事项归属。巡检和夜间整理也只带自己的提醒和发言。见 `test/kernel/identity/personal-schedules.test.ts`。
- **整理旧材料时谁能接着做？** 只有发起人能查看、调速、暂停或继续任务。每批重新核对空间和材料权限，补读和失败提醒仍归发起人。见 `test/kernel/digest-identities.test.ts`。
- **成员的标注和记忆谁来维护？** 定时任务按空间主人排队，手动整理目录用发起人的权限。标注送审后收回材料权限，原结论不能再写入。见 `test/kernel/maintenance-identities.test.ts`。
- **另一台设备拉到多人提问后还能答吗？** 只带回提问历史和收件人索引。待处理的副本仍会取消，原设备答完后再拉能看到结果，撤权后不再列出。见 `test/kernel/peers/pull-complete.test.ts`。
- **本机命令和另一台设备派来的试验归谁？** 本机直接操作数据目录的命令明确记录本人。试验只接受本人的认证，启动、取结果、取消都要核对归属。令牌客户端仍按登录者处理。
- **管理员离线，谁能采纳成员的技能？** 空间管理者从通知或待办打开提议，按成员确认的团队版决定。全库交给有 Agent 管理权的人。采纳时复查权限、引用和个人副本的版本。空间管理权不能用来代答成员自己的交办审批。见 `test/kernel/skill-share-review.test.ts` 和 `test/kernel/identity/team-handoff.test.ts`。
- **本机安装的技能由谁整理？** 手动发起、定时整理和续轮都核对本机账号。团队技能的管理员不能代管本机目录。见 `test/context/skills/organizer-user.test.ts`。
- **谁能点选复盘题？** 有 Agent 管理权的人可以启动常规批次，点选问题和处理建议只给本人。收题、重答和采纳都检查归属，混合会话遇到成员的轮次就停。见 `test/kernel/study-identities.test.ts`。
- **成员的 Wiki 谁来维护？** 个人空间的巡检、目录整理和夜间查证用成员的账号。写作和核对都受排队时的范围和当前授权限制，巡检也会过滤受限材料。核对结束前撤权就不发布。见 `test/kernel/wiki-identities.test.ts`。
- **谁能把角色和档案交给模型？** 合并内置角色和复盘档案都会读到私有内容。只有本人能发起，执行前还要核对运行归属。命令行和网页共用合并任务，通知带运行 ID。验收见 `test/context/profiles/private-jobs.test.ts`。
- **共享会话里的唤醒归谁？** 只借登录时归本人，为成员做时归设定当时的成员。名额和去重分人算，只有同一用户在同一空间的普通轮次能接收补充消息。换档案不借之前的会话或渠道权限，回传前再查发言权限。验收见 `test/kernel/wake-identities.test.ts`。
- **谁可以接着原来的工作重试？** 网页重试和编码卡片都以原运行为准。本人代成员点重试，下一轮仍归成员。编码续轮核对原交办和长任务的用户，停用后不能重试。验收见 `test/kernel/retry-identities.test.ts`。
- **拆批后还归原来的人吗？** 新材料按空间登记的主人自动整理。超过 40 份后，下一批和对比任务仍归原整理人。空间转交后，旧的自动任务不能继续。事项收尾的进展和到期检查按事项主人排队。验收见 `test/context/sources/import/ingest-queue.test.ts` 和 `test/context/items/item-expiry.test.ts`。
- **“本人”的盘点** 见 `docs/v2/restructure/owner.md`，包括显式 `OWNER` 的分类和只给本人的 262 条接口规则。搬迁后用 `node scripts/restructure/identity-inventory.ts` 按语句匹配原复核记录，同时查找 SQL、权限函数、个人空间和运行参数里的隐式身份。结果和待复核项见 `docs/v2/restructure/identity.md`。 用 `node scripts/restructure/run-identity-guard.ts` 检查有没有漏传用户的新调用，修复后用 `--update-baseline` 收紧清单。
- **工具可以写在模块里了**：登记表在 `src/kernel/tools/registry.ts`（`def`、`tools`、`Tool`），空间范围函数在 `src/kernel/tools/scope.ts`；设计模块的 `uidesign_*`、`figma_canvas_*` 共 20 个工具搬到 `src/uidesign/tools/`，行为不变。新工具写在所属模块的 `tools/` 下；旧工具用 `scripts/restructure/move-tools.ts` 搬。`OWNER` 的守卫改成只数使用处，拆文件不影响它。
- **内置模块能关**：设置 `modules.disabled`（如 `["uidesign"]`）关掉一个内置模块，重启后它的工具不在登记表里（打开数据目录时按启用集合同步，命令行入口也一样），依赖它的模块一起关。模块清单的类型在 `src/kernel/modules/manifest.ts`，全部模块列在 `src/app/module-list.ts`，宿主在 `src/kernel/modules/host.ts`（排序、成环检查、`syncModules`、`extensions`）；工具文件用 `moduleDef("<模块>")`（`src/kernel/tools/registry.ts`）。模块的工具分组和标记写在清单的 `toolGroups`、`toolMarks` 里（`src/uidesign/module.ts`），`src/agents/tool-help.ts` 里不再有设计模块的条目。现在接了设计（`uidesign`）和 Mock（`mocks`，`src/mocks/module.ts`、`src/mocks/tools/`）两个模块，撤的是工具、分组和标记；命令行 `omem modules`、`omem modules disable <id>` / `enable <id>`（`src/app/cli-modules.ts`）；`GET /api/me` 带 `modulesOff`，网页据此隐藏关着的模块的导航项和页面（`web/src/lib/caps.ts` 的 `moduleOn`），没有设置界面。
- **核心路径改成登记点**：`jobs.ts`、`code.ts`、`code-branch.ts`、`review.ts`、`lark-bot.ts`、`plugins/blocks.ts`、`plugins/sandbox.ts`、`core/spaces.ts` 不再引入设计模块，改为遍历 `extensions(point)`：`agentTurns`、`codeTurnGuards`、`reviewFacts`、`workspaceHolders`、`replyClaims`、`pluginProbe`，空间设置走清单的 `spaceSettings.normalize`（模块关着时改它的键返回 400）。设计模块的处理者在 `src/uidesign/module/hooks.ts`；登记点的类型用 `declare module` 写在走它的路径旁边（`src/loops/coding/extension-points.ts` 等）。`Probe`、`ProbeNode`、`Tokens` 移到 `packages/plugin-sdk/probe.ts`。模块开着时行为不变；从 `hooks.ts` 和 `test/kernel/extension-points.test.ts` 读起。
- **度量**（`docs/v2/restructure/measure.md`）：按词比对的重复度 `src` 0.87%、网页 1.74%、测试 2.99%；Knip 报的没人用的文件核对后是 0，导出候选 1,425 条多数只是 `export` 可以收窄；五个专项的注册、提议、卡片各写了几遍的对照表。只有报告。
- **模块和核心之间谁引入谁**：各张表和核心路径只引入 `src/kernel/modules/sync.ts`、`extension-points.ts`；宿主 `host.ts` 只由组装处加载；模块表 `src/app/module-list.ts` 加载完通知宿主；模块的实现列在 `src/app/module-code.ts`（`core/app.ts` 和 `agents/tools.ts` 引入）。清单只引入类型，同步要用的实现由 `src/uidesign/module/bind.ts` 绑定。加新模块时两个文件都要加一行。
- 从哪读起：方案第 3、9 节，再看两个脚本开头的注释。
