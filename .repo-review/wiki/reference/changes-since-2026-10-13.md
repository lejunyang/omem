---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-12-08
---

## 2026-12-08：按有没有人在等分对话槽和后台槽

起因：常驻服务器上本人发的消息常排在唤醒、持续跟进这些后台轮次后面，它们都是 `ask`，原来按类型全算对话槽。

- **怎么算有人在等**：`runs.ts` 的 `isAnswer` / `answerSql`：`front`、`tab-plan` 总算；`ask`、`agent`、`first-look` 看 `input.answer`。`inbox.ts` 的 `queueTurn` 在人发的消息起一轮或并进排着的一轮时写上（`Inbound.answer`，不填时没有 `speaker` 就算）；前台交给下一轮、另起话题时也写；`ask_agent` 的子运行随父运行。唤醒、持续跟进的例行信号、有人找你、规则与会议、任务板分块都不算。
- **排队**：`classOf` 按行判断；只有在等的回答占对话槽和每人的名额（`runningFor`、`nextRunnable`、`queueReason`）；其余 ask / agent / first-look 进后台槽，在后台里排在整理这类之前（`rankSql`）。卡住看门狗、中断补发、安静判断仍按类型。`health.ts` 的排队等待按同一规则分对话和后台。默认 `concurrency: 2` 没改，新装的实例上这些轮次和整理共用两个位置。
- **API key 队列**：`MinuteQueue.acquire` 带 `priority`，插到第一个低优先级等待者前面，同级先来先到。中转客户端登记时带 `RelayOptions`（`maxWaitMs`、`priority` 都是取值函数，`answerRelay`），按当前用那个进程的运行算，所以同一个 ACP 进程里后台的一轮不插队、也不受 90 秒上限；`sessions.ts` 的 `Live.turn` 记当前运行。决策、检索调用经 `setDefaultAiPriority` 按 `searchRun` 里的当前运行取优先级。原来按场景含 chat 带 90 秒上限，改成按是否在等；`guest`、`lark-command` 仍在后台槽，但照旧带上限和优先级。
- **前台**：`frontWork` 把没人在等的进行中一轮当成已经够久，新消息马上交给前台；点名 AI 的消息（`turnAi`）在这种时候也走前台，前台交出去的那一轮带着 `turnAi` 和 `commandNotes`（`carried`）；正在跑的是在等的回答时照旧另排一轮。
- **持续跟进**：`deliverSituation` 只给开始、本人发言、提问、本人在别处的动作、收尾和 `attended` 的消息标 `addressed`，例行信号照关注的每天上限和预筛走；提问那一轮 `answer: true`。
- **网页与设置**：两项改叫“每人的对话（有人在等的回答）同时最多”“后台任务（含唤醒、持续跟进、有人找你、规则与会议）同时最多”。测试 `test/run-queue-answers.test.ts`，另扩了 `ai-rate-limit`、`ai-relay`、`front-desk`、`situation-signals`。

## 2026-12-08：对话的请求在 API key 的分钟队列里最多等 90 秒

转发客户端登记时可带 `maxWaitMs`（`ai-relay-addr.ts` 的 `CONVERSATION_RELAY_WAIT_MS`），会话里的回合和场景含 chat 的运行都带上。请求在 key 的分钟队列里预计要等更久时，`ai-relay.ts` 立即返回 429（`omem_relay_wait`）并按限流记一次，这一轮换下一个 AI；后台运行照旧排队。起因：一次对话换到每分钟 100K tokens 的接入点后，每步排队 4–9 分钟，空等了两个半小时。

## 2026-12-08：`lark_write` 能写文档里的画板

`whiteboard` 加进可写的域。`target` 填画板所在文档的链接，按文档判断归属和批准；`boardTarget` 用 `docs +fetch` 读出这篇文档里的画板 token，命令里的 `--whiteboard-token` 必须是其中之一。`whiteboard` 命令归「文档与知识库」/「让助手写文档」功能。不能写的域的报错不再说“不能以本人身份写”（成员用的是他自己的身份），改为列出能写的种类。

## 2026-12-07：成员的短期命令凭据仅在执行时供给

受信任的凭据插件可用 `memberCommandEnv` 给已登记的命令供给持有人当前的登录变量。宿主仅在放行后调用，值只交给命令子进程；回调失败就不执行。

## 2026-12-07：登录续跑后原命令仍报未认证时停止

凭据就绪只给同一请求一次自动续跑。回执并进原回合也算一次，取消的运行不再唤醒。已结束的历史运行可用 `omem run <id> --cancel-login-wait` 单独撤销等待。

## 2026-12-07：团队协作第 3b 期，共同的线、跟进人、按人分发

- **表**：`item_people(item_id, user_id, role, focus, added_by, added_at, muted, part, part_at, part_run, updated_at)`，一人一行；`line_joins`（谁的哪件、`hung` / `moved` / `linked`、原来的空间和上层、依据、`undone_at`）。两张都随 `pull` 同步（`pull-data.ts`）。取舍新增一种 `line-join`（目标“线:事项”）。
- **判定**（`items/people.ts`）：共享空间（不是个人空间、不是工作树）里的顶层 `kind=line`，`item_people` 有人时是共同的线（`sharedLine` / `isShared`）；加第一个人时主人自动在上面，`kv` 记 `line_people_told:<线>` 的起点。`mayFollow`：在用的人（本人总可以）并且有线的空间的 `work.view`。`managesLine`：线的主人和本人。`setLineOwner` 同时改 `listen_contexts.user_id`。
- **挂上去**（`items/shared-lines.ts` 的 `joinLine`）：`parent.ts` 的 `setParent` 在目标是共同的线、事项是别人的或在别的空间时改走它；`tree.ts` 的 `checkParent`、`access.ts` 的 `writableParents`、`read-for.ts` 的 `mayHangFor` / `theirItems` 都放开到共同的线。个人空间的事项：引用和材料在线的空间都有副本（`copyIn`，聊天按 `message_id` 换行号）且他能在那里记事项时 `moved`（`moveInto` 改空间、引用和材料），否则 `linked`（只在两边时间线记一笔）。`undoJoin` 放回、记取舍、他没别的东西在线上时把他移出。
- **心跳**（`jobs.ts` 每 15 分钟，`sharedLinesDue`）：`autoJoin` 取线和线下事项的材料 `origin_key`、需求点、流程对象和关注读的群，在可能相关的人的个人空间里找开着的顶层事项；文档 / 需求点 / 对象优先，只按群时要唯一。`tellLineChanges` 按游标取新变化，按人筛（不含自己事项的、`visibleTree` 看不到的；主人不按 `focusMatches` 筛；`muted` 不发），每人每线一条 `entity: "item"`、`later` 的通知；`notify.ts` 现在没有 `entityId` 也保留 `entity`，好让 `item-push.ts` 按推送设置管。
- **看线**（`listen-assist.ts` 的 `lineStateTask`）：共同的线只取线空间里的后代、变化（`lineTimeline` 的 `spaces`）和材料（`materialsBrief` 的 `spaces`），不带 `lineEndCases`，加“跟进人”一节（`peopleTask`）。`lines.ts` 的 `submitLineState`：共同的线的依据只能在线的空间；`for_people`（`line-schemas.ts`，最多 12 个）经 `setPart` 变了才存，`proposeFocus` 只填没设过的；运行输出 `lineState.parts`。
- **整理**：`jobs.ts` 加 `sharedLinesTask`（每份材料上已有的共同的线、跟进人、线下事项；共享空间里有几位用户又没有线时可以建一条）。`upsert_item` 在整理里新建共享空间的 `kind: line` 时（`startsShared`）要 `why`、同空间同名开着的线拒绝、不过事项闸门，建成暂定的线并把主人加为第一个人。
- **可见性**（`member-work.ts`）：`seesItem` / `seesLine` 加 `shared` 参数，共同的线下别人的事项按本人事项的规则（要 `items.view`、不含私有状态）；`memberOverview` 列出他跟进的共同的线；`memberDetail` / `workDetail` 在顶层线上加 `linePeopleView`（“和你有关的”只给本人自己和本人看，`linked` 的标题只给它的主人和本人）；线卡片加 `sharedView`（`shared`、`people`、`you`）。`childrenOf` 的每项多了 `userId`。
- **每天的卡**（`today.ts` 的 `sharedPart`）：他跟进、别人是主人的线，`part_at` 晚于上张卡时列“共同的线里和你有关的”。
- **工具与接口**：`line_people`（新分组 `lines`，主助手 `group:lines`，`skills/omem/references/items.md` 加“共同的线”一段）；`POST/PATCH/DELETE /api/work/:id/people`、`PUT /api/work/:id/owner`（本人）、`POST /api/line-joins/:id/undo`（`routes.ts` 已登记）。`roles/ingest.md` 加一条。
- **网页**：`web/src/components/LinePeople.vue`（跟进的人、改角色和关注点、关通知、退出、设为主人、挂上来的事项和“不是同一件事”），`WorkDetail.vue` 的“人和群”和工作项，`WorkLine.vue` 的“共同的线 · N 人”和“你的部分”。
- **成员新建关注时的提示**（合并后补上）：`GET /api/listen/shared-lines?chats=…`（`items/shared-lines.ts` 的 `sharedLinesForChats`：读着这些群、他能跟进的共同的线，以及是否已在跟）；`ListenNewDialog.vue` 选好群后提示“加入这条线”（`POST /api/work/:id/people`），只提示不拦。设计和差异在 `docs/v2/team-work.md` 文末“第 3b 期实现记录”。

## 2026-12-07：团队协作第 2 期，成员能盯自己的群；同一个群只分诊一次

- **一项能力，一处设置**：能力目录加了 `listen.own`（“观察自己的群”），它不进任何预设，读写的就是 `members.assist` 的 `listen`（第 1 期那张“成员的助手”卡）：能力表上改它等于改那张卡，两处永远一致，`member_capability_overrides` 里的同名覆盖忽略；和 `settings.members.edit` 一样只有本人能给（`src/auth/capabilities.ts` 的 `LISTEN_OWN`、`src/auth/member-management.ts`）。
- **成员自己的关注页**：侧边栏多出“关注”（`web/src/views/Listens.vue`，按能力显示），他能建、改、停、删自己的“地方”关注。能选的群是他自己采集到 omem 的群，加机器人也在、他也在的群（`GET /api/listen/chats`，按飞书最近一次列出的群成员；私聊不行）。不开持续跟进、Agent 档案、直接回群、进会，空间只能选他读得到的（`src/channels/listen-member.ts`、`listen-http.ts` 的 `memberInput`）。
- **关注接口改成按人**：`GET /api/listen`、`GET|POST|PUT|DELETE /api/listen/:id`、`PUT /api/cases/:id` 的路由权限从 `owner` 换成 `self`，处理函数判断谁的：本人看自己的（事情型仍含成员线的），成员只看得到自己的（别人的 404）。本人另有只读的 `GET /api/members/:id/listen`（设置 → 成员 的详情里列出他的关注、状态、群和最近一次没跑的原因，`web/src/components/MembersSettings.vue`）；`POST /api/listen/:id/start`、`/coach`、`/learn` 仍只给本人，且拒绝成员的关注。
- **以他的身份跑**：消息按 `receive(userId)` 进他的会话，运行带第 1 期的 `routine` 和 `accountUses`，用他能读的空间和本人给他的账号来源顺序，算进他每天的上限；不能跑的原因（没有能用的账号、到上限、已经不在那个群里）记在 kv 的 `listen_skip:<userId>`，他的关注页和 设置 → 成员 都显示。提醒只给他、受他的推送开关管（`assistantItemNotice` 把带 `routine` 的运行也算成助手自己发起的）。
- **回群里只出草稿**：`larkScopeOf` 对成员的关注一律 `draft`，宿主只给这一轮放 `lark_send` 和 `track_problem`（`LarkAccess.ownWatch` + `callTool` 的 `OWN_WATCH_TOOLS` 例外），`lark_send` 变成私聊给他的草稿卡，他点发送后由机器人发出；不新增以成员身份发消息的路径。提示词里“本人”换成他的名字，节奏那一条改成由他在页面上调（`set_chat_watch` 仍是本人的工具）。
- **同一个群只分诊一次**：一个群上的关注属于几个人时，这批消息仍存进每个人的会话，但只排一轮联合分诊（运行类型 `listen-triage`、角色 `roles/listen-triage.md`、交结果的工具 `listen_triage`、通道 `listen-triage:<群>`，`src/channels/listen-triage.ts`）：只给它每个关注的目的、说明和这批消息，判断哪几个关注接、各接哪几条，然后只在该接的会话里开一轮。没选上的留一条“分诊跳过”，选上的打 `triaged`、处理那一轮不再预筛。谁来跑：团队空间的关注优先，其次本人，再按成员顺序。@ 了某个关注的人、“每批都看”、分诊失败或没交结果都由宿主兜底照常处理；一个人的关注独占这个群时不走分诊。
- **成员采集进来的消息也进关注**：`lark-member-capture.ts` 读到群里的新消息时按本人采集的做法交给读这个群的关注，`handled_messages` 仍是一条消息只处理一次。
- 测试 `test/listen-member.test.ts`；界面和文档：`web/src/views/Listens.vue`（新）、`ListenDetail.vue` 的只读视图、`site/features/lark-groups.md` 第 2 节末尾两小节。方案和与方案的出入见 `docs/v2/team-work.md` 的“第 2 期实现记录”。

## 2026-12-07：团队协作第 3a 期，一份材料为几个人整理

- **群**：整理读一个群时，只要群里还有别的 omem 用户（飞书成员名单或各人的副本，只有一人采集也算），`jobs.ts` 的 `readOnce` 就把他们放进 `groupUsers`（`groupReadFor`），任务由 `items/read-for.ts` 的 `readForTask` 列出他们和他们跟这份材料有关的开着的事项和所在的线（`theirItems`，按 `item_materials` 和 `source_refs` 对所有副本）。
- **`for_user`**：`forGroupMember` 返回人和引用的材料；`upsert_item` 带 `id` 时更新他已有的那件（不走 `propose_item_update`），`parent` 只能是他自己开着的线（`mayHangFor`，3b 的共同的线从这里接）；新事项进材料所在的共享空间（他能在那里写事项时）或他的个人空间（`forUserPlace`）；工具上下文换成他再走后面的检查。时间线写“（由整理《…》时记下）”（`readForVia`）；`recordReadFor` 在运行事件里记替谁建了 / 更新了哪件、引用了哪几行，并攒进 `output.readFor`；整理结束时 `tellReadFor` 每人发一条通知（`readForTold` 防重复），推不推飞书由 `core/item-push.ts` 定。
- **文档**：新表 `source_reads(origin_key, version, source_id, run_id, at)`（本机表，`test/pull-complete.test.ts` 已列）。`sources/doc-copies.ts`：`readOnceKey`（不含聊天、会话、活动、工作、代码和 `#<reader>` 副本）、`planDocRead`（同一版本第一份在手且在整理的副本读，`scheduleIngest` 跳过其余副本并前移游标，`readOnce` 认领时写 `run_id`）、`docPeople`（副本主人、`source_viewers`、`source_access` allowed）。`chat-copies.ts` 的副本排序抽成 `copiesOf(originKey, kind?)`，版本是 `meta.revision`（`revisionOf`）或正文哈希。替别人写时，文档引用由 `refsFor` 换成他自己同一版本的那份。
- **事项跟进按群合并**（`flows/follow.ts`）：`groupFollowers` 找跟着这个群的所有事项（`followingIds` 与 `itemsFollowing` 共用），`groupPlan` 按副本顺序挑带头的那件（本人或开了例行推进的成员，限 `knownGroup`）。其余事项在 `collect` 里不读带头者开始读（`leadFrom`）之后的行；带头那件的 `matesFor` 把它们放进 `input.mates`，整理已读过、只给它们看的行作为 `mates` 部分进批次，不在巡检时提前提交。`note_item_change` 对列出的同群事项放行（`mateOf`、`mateRefs`：只能引用这批里那个群的行、它的主人读得到），工具层对它们不再要求运行者能写。`finishFollow` 先收带头那件，再逐件 `finishMate`：按各自的锚点问卡片、`advanceMate` 按消息时间前移游标、`flow_signals` 记“和同群的事项一起看”；并进流程只对本人和开了例行推进的成员做。`tellHolders`：变化落在别人持有的阶段上时通知持有人。
- **角色**：`roles/ingest.md` 加“这次整理也替下面这些人读”的做法，`roles/item-follow.md` 加同群事项一节；`skills/omem/references/items.md`、`flows.md` 同步。设计和与方案的出入在 `docs/v2/team-work.md` 第 3a 期实现记录。

## 2026-12-07：只做备份的设备

- **设置**：`node.mode`（`full` / `backup`，不设即完整），设置 → 设备 → 这台的用途（`web/src/components/NodeModeSettings.vue`）。判定在 `src/core/node-mode.ts`（`backupOnly`、`scheduleHeld`、`BACKUP_SCHEDULES` 只有 `peer-backup`）。
- **马上生效的**：`scheduler.ts` 的 `fire` 和 `catchUpSchedules` 跳过被挡住的定时任务，`nextRuns` 给它们空；`runs.ts` 的 `nextRunnable` 在仅备份时只开 interactive 一类，后台和批量的留在队列。
- **重启生效的**：`main.ts` 的 `boot` 开完调度器、额度检查、名片和反向连接后直接返回，渠道、插件事件投递、调研轮询和各种定时检查都不开；`PUT /api/settings` 的 `restart` 多一项。测试 `test/node-mode.test.ts`。

## 2026-12-07：机器人代成员做和本人一样的拉人操作

- **新功能项**：飞书连接多了“拉人进群”（`chat-invite`，`im:chat.members:write_only`），`larkCommandFeatures` 把 `im chat.members create` 归到它。
- **`lark_invite`**：成员要拉进的群都是他自己在的（`memberInGroups`，用他的登录查 `is_in_chat`）时走 `memberInviteAsMember`：在 `asLarkUser(成员)` 里认人，卡片给他自己（`held` 默认审批人），批准后 `runInvites(..., { as })` 先机器人、再他的身份；审计 actor 是他，回执写“已用某某的身份”。有他不在的群照旧发本人的卡；混在一起时要求分两次。规则里以成员身份执行时 `lark_invite` 仍要先换回本人（`LARK_TOOL_IDENTITIES` 没改）。
- **快捷操作**：成员也能勾“把发送人也拉进群”；“当前群聊”在机器人不在时用提交的人自己的身份拉机器人（`asLarkUser` + `inviteOwnBot`），成员要授权了“拉人进群”（`mayInvite`），没授权时 `chatSource` 带 `authorize` 链接；工具里成员的授权缺这一项时 `runInvites` 经 `asOwner(..., { feature: "chat-invite" })` 给他发补授权的卡。
- `lark_send` 跳过不在群里的 @ 对象时，提示用 `lark_invite` 拉进来的那句也给成员的运行。测试 `test/lark-invite.test.ts`、`test/lark-message-action.test.ts`。

## 2026-12-07：消息快捷操作可以回在原来的群里；运行页筛选显示接入点的模型名

- **当前群聊**：`MessageActionInput.deliver` 多了 `here`。页面拿到消息后调 `POST /api/lark/message-action/source`（`chatSource`：机器人 `is_in_chat` + `chat.get`，机器人不在时用发起人自己的飞书登录只读 `im chats get` 和 `is_in_chat`，成员用他自己的连接 `asLarkUser`；采集过的会话信息只给本人），是群、且机器人在或提交的是本人时给这一项。`answerInPlace`：机器人不在时 `inviteOwnBot`（审计 `lark.invite-own-bot`），以选中的最后一条消息为 `externalMessageId`，不发“收到”卡片，空间取 `captureSpace`。成员要已在群里（`memberIn` 用机器人读成员名单），引用的消息要在这个群里（`im.message.get`）。
- **页面样式**：输入框和文本框加上公共的 `input` / `textarea` 类，快捷词改成普通小按钮；“把发送人也拉进群”去掉了机器人自己（`source` 返回 `botOpenId`，服务端建群时同样跳过）。
- **运行页**：“后端或模型”筛选的模型行用 `modelLabel`，方舟接入点 `ep-…` 显示背后的模型名，接入点 id 留在提示里（`web/src/views/Runs.vue`）。

## 2026-12-07：Agent 跑命令没有输出时，看它的进程在不在干活

- 编码 Agent 前台跑完整构建、装工具链这类命令时常常十几分钟不输出，之前一到 `idleTimeoutMs`（默认 600 秒）就以“卡在工具调用…”停掉，osdk 的交办连着丢了几轮。
- `src/agents/acp.ts`：正在进行的工具调用是 `execute` 时，超过 `idleTimeoutMs` 后去看这条命令起的子进程（`src/agents/command-activity.ts`：从 Agent 进程 `child.pid` 往下找、只算工具调用开始之后起的进程，排除 Agent 自己、沙箱包装和更早起的 MCP 服务；看 `/proc` 的 CPU 时间和 `rchar` / `wchar`，出现新进程也算），每分钟一次：在干活就接着等，最多 `commandIdleTimeoutMs`（后端档案的新字段，默认 2 小时）；没有动静（命令卡住，或 Agent 在等自己的审批）就停，比原来只多等一分钟。读不到进程信息的平台（非 Linux）固定等到 30 分钟。中间有任何活动就回到普通的空闲预算。其他工具调用不变。测试 `test/stall.test.ts`（假 Agent 加了 `FAKE_STALL=slow-command`，探测可注入）、`test/command-activity.test.ts`（假的 `/proc`）。

## 2026-12-07：PostgreSQL 全文三排序、自动选择和切换

- **共用读路径**：三种后端共用 owners、可见性过滤和投影；pg_textsearch 从片段实验转为四类材料的独立实现，DDL 不并入基线。扩展默认用单字段 BM25，显式字段权重按字段分数加权。入口从 `src/search/postgres-pg-textsearch-index.ts`、`postgres-text-read.ts` 读起。
- **慢题与并发**：原六个慢题是缺主表统计导致主键逐条取文打分；重建后刷新统计，恢复 Top-K。SQL BM25 的 N/长度和 df 一起分16片；四写者31.0→52.1篇/秒，锁等待采样下降约91%。完整结果见 `docs/v2/text-index-postgres-report.md` 末节。
- **排序选择**：`database.postgres.textRanking` 默认auto：PG17+可用扩展优先，否则按实际向量提供者选择ts_rank或SQL BM25。强制失效回退并记事故；setup --check与服务状态只读显示选择。选择入口 `postgres-text-ranking.ts`，配置在 `src/core/sql-driver/config.ts`。
- **重建恢复**：`text_index_state` 保存当前、目标和游标；后台批次同事务双写，旧索引继续查询，真实PG重启后恢复，完成后切换并删旧表。入口 `postgres-text.ts`、`postgres-text-switch.ts`。SQLite服务入口和PG基线保持现状。

## 2026-12-06：已开始的流程可以换某一段的 AI

- 事项开始流程时存下一份流程定义，之后改流程文件不会改到它；某一段钉的模型用不了（如常驻服务器上 codex 的 `gpt-6.2-sol`）时没有办法换。`POST /api/items/:id/flow/stages/:stage/budget` 加了 `ai`（`src/flows/engine.ts` 的 `updateStageBudget`）：档位、AI 组或指名后端，指名的当场用 `validateExecution` 核对；`null` 回到默认。时间线记“本人把这一段的 AI 改成了…”。只有接口，网页没加入口。测试 `test/flow-rounds.test.ts`。

## 2026-12-06：Codex 说“这个账号不支持该模型”算这一轮失败

- Codex 用 ChatGPT 账号登录时，不让用的模型（如 `gpt-6.2-sol`）不报错，而是把“The '…' model is not supported when using Codex with a ChatGPT account.”当成回答发回来。之前这一轮按正常结束，编码轮判“还有项没做”接着开下一轮，空转好几轮；流程的小结阶段把这句话当成小结。
- `src/agents/acp.ts` 的 `codexErrorReply` 认出这句话，抛 `unavailable`（带模型名）：有备选的运行换后端或模型，钉死了 AI 的运行直接失败并显示原因。测试在 `test/ai-relay.test.ts`。

## 2026-12-06：PostgreSQL BM25 两条路线的测量

- **入口**：从 `scripts/eval-text-index-bm25.ts` 读起；扩展实例在 `scripts/text-index-pg-bm25.ts`，纯SQL后端在 `src/search/postgres-bm25-text-index.ts`，DDL独立于基线。500行词频分批和双精度打分支持长页面；统计可维护或现算。
- **质量**：同一T2子集17,086篇/400问，SQL全文69.01%、融合86.48%，pg_textsearch69.02%/86.47%；原PG为55.16%/83.94%。扩展PG17.12独立复验6/400问4.81–6.31秒；结果保留长尾。
- **成本与建议**：维护统计平均25.05ms、现算413.78ms；容量SQL731.23MiB、扩展204.49MiB、GIN181.86MiB。建议扩展可选并先查慢题；无扩展且开向量保留ts_rank，纯全文质量优先用SQL维护。全部数字、写入、复现和SQLite删除统计差异见 `docs/v2/text-index-postgres-report.md` 文末。
- **验证**：36文件450通过，三批54.62分钟；源码、安装、模型与临时库仅用于实验并已清理，服务继续SQLite。

## 2026-12-06：团队协作第 1 期，成员的助手由本人统一开启

- **一处设置**：`members.assist`（`src/core/member-assist.ts`，设置 → 成员 最上面的“成员的助手”卡）是成员默认值加按人覆盖：例行推进、账号来源、每天最多几次、观察（只存着，第 2 期才用）、每天的事项卡和时间、流程回顾、推到飞书。旧的 `users.settings.lineRoutine` 和 `notify.itemPush.members` / `people` 迁进来，值保留；`notify.itemPush` 只剩本人自己那一个开关。接口 `GET` / `PUT /api/members/assist`、`GET /api/members/:id/assist`，都是本人的。
- **成员自己只能关两项**：`users.settings.assist` 的 `push` / `today`（`GET` / `PUT /api/me/assist`，账号页“助手替我做的事”）。本人单独给他关掉的，他再打开返回 409。
- **例行推进的账号来源**：`uses` 按顺序取第一个能用的——`own`（他自己的登录，或他自己授权过的豆包；只有这一种要沙箱）、`shared`（不按人登录的后端）、`owner`（借本人的，和成员对话借用的规则相同），默认 `own → shared`。运行输入的 `ownAccountOnly` 换成 `accountUses`，旧运行的 `true` 当作 `["own"]`；运行器只在这几种来源里选（`src/agents/member-run-ai.ts` 的 `routinePlan` / `routineMemberAccount`、`src/agents/accounts.ts` 的 `memberAccountUseOf`），一种都用不了就带着每种的原因失败。
- **每人每天的上限**：`perDay`（默认 12）只数心跳自己排的那些（运行输入里带 `routine`，部分索引 `runs_routine`）：看线、下一步自动做、事项跟进、流程接手和核对、收尾。成员点“更新”“就这么做”用同样的顺序，不占上限。看线的每天上限（`listen-assist.ts` 的 `PER_DAY = 8`）从全员共用改成按人算。
- **成员每天的事项卡**：`memberTodayDue`（`src/items/today.ts`）按各人的 `todayAt`（留空跟本人的 `notify.today.at`）发，绑了飞书由机器人私聊，没绑只留在工作页；各人的发送日记在 `today_card_day:<id>`、下一步卡记在 `line_next_card_at:<id>`。
- **成员事项上的流程回顾**：`saveReview` 之后按 `flowReview` 给他一条通知（受他的推送开关管）。
- **顺带修的三处**：线的关注记在事项主人名下（`listen.ts` 写 `user_id`，迁移把存量的成员线关注改过来；本人的关注页照样列出事情型关注）；看线上限按人；`lines.ts` 里两条“下一步做完了”的通知都受推送开关管。
- 测试 `test/member-assist.test.ts`、`test/member-lines.test.ts`、`test/item-push.test.ts`、`test/web-settings2.test.ts`；方案和与方案的出入见 `docs/v2/team-work.md` 文末。

## 2026-12-07：流程阶段交给指定的人（by: person、gate: person）

- **定义和开始**：从 `src/flows/people.ts` 读起。`by: { person }` / `gate: { person }` 的值是用户 id、唯一的名字、`owner` 或 `item-owner`；`parseFlowForSave` 保存时认人（不存在、停用、观察者拒绝），`startFlow`（一次性清单也走它）开始时再查这人读不读得到事项（`checkPeopleForItem`）。阶段的 `by` 存成 `person:<id>`。
- **谁在等**：`item_stages` 新列 `assignee`（索引 `person_stages`，迁移追加在 `db.ts` 末尾），`changeStage` 换状态时清掉，`held()` 判断“交给某人且不是等本人”。卡片发给他（`question(..., to)`，`personAnswer` 处理做完了 / 做不了 / 开始 / 先别做），事项主人收不急的通知；`pendingView` 给他“等我的”；`personStagesFor(app, userId)` 给每日卡片用，还没接进 `today.ts`。
- **权限**：`src/auth/routes.ts` 的 `STAGE_HOLDER` 让承担人只能对自己那一段 confirm / hold / done / record（`holdsStage`），跳过、重开、停流程仍要 `flows.operate`；事项主人和本人代点时记录写“本人代小林同意开始”这类。
- **助手和网页**：`stage_report`、`flow_start`、`save_flow` 认人，`ask_member_progress` 不写 `member` 时问当前承担人。网页看 `heldBy` / `heldByMe`（`web/src/lib/flow.ts`）：别人读到“等 小王 / 小林确认”和“替小王点…”，他自己读到“等你”和只属于他的按钮；看板行的 `waiting` 多了 `you` / `person` 和 `waitingOn`。测试 `test/flow-person.test.ts`、`test/flow-web.test.ts`。

## 2026-12-06：PostgreSQL 全文排序的测量

- **测量入口**：从 `scripts/text-index-pg-token-audit.ts` 与 `scripts/eval-text-index-postgres.ts` 读起。三库核对200文档/100问；`--rank-sweep` 测11个表达式，`--token-audit` 加两个直接词位变体，`--vector` 走原融合，开关默认关闭。
- **排序结果**：T2同一17,086篇/400问，最佳仍ts_rank(0)55.16%，归一化与ts_rank_cd均未提高；所有PG变体的完整匹配集合逐问一致。C保留全部抽样词；C.UTF-8少量编号词丢失或改写，查询全保留；直接词位在C库指标相同。
- **融合与建议**：BGE-small-zh-v1.5 q8向量从零建成，1,387.9秒；PG融合83.94%，SQLite86.48%，差2.54个百分点。按2–3个百分点标准，建议开启向量时保留ts_rank(0)。全部数字、前20种词变化与候选对照见 `docs/v2/text-index-postgres-report.md` 文末。服务继续使用SQLite，取舍由用户决定。

## 2026-12-06：PostgreSQL 的 80 个 AFTER 触发器

从 `scripts/sql-pg-triggers.ts` 与 `scripts/sql-pg-triggers.sql` 读起：80 个 AFTER 行级触发器，同步列共用模板，其他函数集中维护 SQL 源。安装顺序为兼容函数、基线、触发器。`test/sql-pg-triggers.test.ts` 用 13 组 247 条夹具验主表/派生表、返回、回滚和递归。

易变列按契约比较，主表按结构主键配对，派生 identity 按自然键或事件次序对应；NULL 检索引用的主键差异单列。`scripts/sql-pg-trigger-audit.ts` 只在临时差分库记录实际执行及目标表。规则见 `docs/v2/sql-triggers-fts-plan.md`。

28 文件 330 项通过；六批 258 段的范围内按序调用 33,768 → 33,919，不同 804 → 137，PG 错误 0。十张维护表 908 次进入段后比较。前后范围与逐 SQL 判定见 `docs/v2/sql-pg-diff-report.md`。

## 2026-12-06：独立 PostgreSQL 全文后端与 D 期公开集对照

- **索引与过滤**：从 `src/search/postgres-text-index.ts` 读起。四张业务主键表用 simple tsvector、GIN 和 ts_rank，全部结构化过滤在 LIMIT 前完成；独立 DDL 是 `schema/postgres/text-index.sql`，暂不并入基线。
- **事务和重建**：`src/core/db.ts` 的执行适配入口接同步门面；`src/search/text-reindex.ts` 可显式在 PG 连接提交 full 批次，页面 asks 和索引一起回滚。服务和只读检索进程仍用 SQLite，C 期 gzip 基准保持原样。
- **对照与建议**：77 组夹具的过滤集合一致，另验每项过滤、增删改、owners 与回滚。T2 子集 nDCG@10：SQLite 69.01、PG 55.16；预算 60/120/240 补回 0 个百分点。全部指标、逐问重合和 BM25/MySQL 建议见 `docs/v2/text-index-postgres-report.md`。

## 2026-12-06：飞书消息快捷操作，在消息上直接交给助手

- **入口**：消息上“更多 → omem”打开 `/lark/`，`web/src/lark/LarkHome.vue` 看到 `bdp_launch_query` / `from=message_action` / `required_launch_ability=message_action` 就显示 `MessageAction.vue`，不跳首页。免登退到授权页时回跳地址保留这三个参数（`LarkApp.vue`，`src/auth/http.ts` 的 `back` 认 `/lark/?…`）。
- **取消息**：页面先 `POST /api/lark/jsapi-sign`（`src/channels/lark-message-action.ts` 的 `jsapiSignature`，主应用取 jsapi_ticket 并缓存，只签 `webUrl` 同源的地址），再 `h5sdk.config` + `tt.getBlockActionSourceDetail`。
- **交出去**：`POST /api/lark/message-action` → `handleMessageAction`：图片、文件、视频按地址下载成附件（只认飞书域名的 `/open-apis/im/v1/`，失败再用 `messageResourceFile`）；机器人先在私聊或新建的跟踪群发“收到”卡片，再 `receive()`，消息原文和来源会话进 `context`，指令只认输入框那句。
- **回答怎么回去**：`Inbound.postAnswer` → 运行输入 `postAnswer`，`jobs.ts` 的 `answerTurn` 像卡片操作那样用 `deliverToThread` 发回并标 `channelDelivered`；排队合并时带上。`sendLark` 返回值多了 `chatId`。
- 设置 → 渠道 → 飞书机器人的网页应用说明里给出要填的 AppLink。测试 `test/lark-message-action.test.ts`；没在飞书真机上试。

## 2026-12-06：飞书网页应用不带路径打开时直接进首页

`web/src/lark/LarkHome.vue` 不再显示“从卡片进来”的说明页：`/lark/` 登录完（`LarkApp` 的免登不变）就 `location.replace` 到主站同一路径，没有路径时是首页 `/#/`。同源的会话 cookie 直接可用，不再登录一次。消息快捷操作的设计在 `docs/v2/lark-message-action.md`，同一天实现（见上一条）。

## 2026-12-06：四类全文检索统一到 TextIndex，SQLite 行为保持不变

- **索引入口**：从 `src/search/text-index.ts` 读起。14处写语句、七查询点和三张行号映射收在 `src/search/sqlite-text-index.ts`，保存、删除、重定向和pull仍沿原调用时机。
- **游标批次**：`src/search/text-reindex.ts` 统一准备和提交；启动升级保留已有映射范围、缺文件推进、阶段切换和持久恢复。显式全重建分批让出执行时间。
- **对照结果**：`test/text-index.test.ts` 的308组候选/顺序/分数和索引词位/映射逐行相同；T2子集17,086篇、400问 nDCG@10 69.01 → 69.01。逐项迁移、命令和耗时见 `docs/v2/text-index-sqlite-report.md`。原事务缺口与后置权限过滤另做。

## 2026-12-06：豆包云端的确认不再因插件改字作废；L3 开关放进设置页

## 2026-12-06：PostgreSQL 密码文件读取前校验类型和权限

`src/core/sql-driver/config.ts` 的密码文件读取入口用 `lstatSync` 拒绝目录、符号链接（含悬空链接）等非普通文件。POSIX 下要求组和其他用户权限位全为 0，权限过宽时提示 `chmod 600 secrets/postgres.json`；错误不包含密码和连接串。Windows 跳过 mode 位判断，文件类型仍校验。密码环境变量优先，保存仍设置 `0600`。

从 `src/core/sql-driver/config.ts` 和 `test/sql-driver-dependencies.test.ts` 读起。回归覆盖 `0644` 拒绝、`0600` 读取、目录和符号链接拒绝，以及环境变量优先；契约同步到 `docs/v2/postgres-driver.md`、`external-services.md`、状态表和验收。PostgreSQL 仍在开发，服务继续使用 SQLite。

## 2026-12-06：PostgreSQL 驱动的可选依赖与配置

`drivers/postgres/` 保存独立清单、公开源锁和正式基线的检测清单，不是 pnpm workspace。选择 PostgreSQL 后，依赖才安装到数据目录；缺包、版本漂移和清单/锁变化都可离线检测。安装走 osdk 的独立目录 exec，失败退回 npm，两条都不执行包脚本。读 `src/core/sql-driver/dependencies.ts` 和 `config.ts`。

数据库选择在 `config.json` 的 `database`，默认 SQLite。密码走环境变量或私有密钥文件，配置里不保存带密码的 URL。PostgreSQL 还在开发，服务不会用它。细节见 `docs/v2/external-services.md` 的“同步驱动怎么选”。

同步传输与门面从 `src/core/sql-driver/index.ts`、`postgres.ts` 和 `bridge.ts` 读起：常驻线程单连接，256 行游标、零行列描述、事务状态、SQLSTATE/值归一与超时退役。直接 JSON/json_each 输出通过已有类型元数据恢复。内部插入行号隐藏，写契约通过 `MetadataProvider` 对齐。新测试验证大结果、约束、保存点与断线，25 条代表语句做同数据差分。接口与剩余边界见 `docs/v2/postgres-driver.md`。

网络 EPIPE/ETIMEDOUT 与 SQLSTATE 分开归类。服务端明确拒绝提交时保留错误类别与健康连接；提交期间断线或同步期限到达时记为结果未知。INSERT SELECT 输入的 JSON 元数据不改变 RETURNING 的目标列类型。

`omem setup database` 新增数据库选择、依赖安装确认和连接/基线检查，支持 `--backend`、`--install-driver`、`--check`；`scripts/upgrade.ts` 只对 PostgreSQL 选择检测重装。启动只查本地依赖，缺失记录事故并在服务状态提醒，服务仍用 SQLite。读 `src/core/sql-driver/setup.ts`、`src/setup.ts` 和 `src/core/health.ts`。

`scripts/bench-sql-driver.ts` 的小查询命中/未命中 p50 为 0.0678/0.2826 ms，10,000 行 all/iterate 为 11.77/16.39 ms；原型与门面对照见 `docs/v2/sql-driver-comparison.md`。测试使用新实例与临时驱动，原型安装版本未进入根应用依赖。

## 2026-12-06：豆包云端的确认不再因插件改字作废

- 探测确认绑的指纹原来包含所有启用插件的完整清单，任何插件改一句说明或升版本，已确认的 L1 就悄悄降回 L0，界面却仍把旧记录标成“生效中”、原因写“需要本人确认当前地址的成功探测”。`src/agents/cloud-probe.ts` 的 `fingerprint` 改成只看后端启动配置、豆包令牌来源、云端身份来源和启用插件的 id 与信任状态（`http-probe-v5`，升级后要重新探测并确认一次）。
- 设置 → 云端后端调工具加了“允许云端编码和评审（L3）”开关（`agents.cloudTools.git`），原来只能改配置文件；这张卡保存别的项时也会把它和 `gitMaxInputMB` 一起带上（之前整块替换，会把 L3 开关冲回关）。
- 云端沙箱里调轻量命令行（`whoami`、`tool`、`git-credential`）一律用 `cloudCliCommand()`（`src/core/version.ts`）：带 `--registry=https://registry.npmjs.org`，沙箱默认的 npm 源可能是没有 `@omem-ai/*` 的组织镜像；身份探测的一次性 ID 有效期从 90 秒放宽到整个探测会话（5 分钟）加 1 分钟。公开 npm 上的 `@omem-ai/cli` 0.0.2 还没有 `whoami` 和 `git-credential`，L2、L3 探测拿不到身份；应用和 CLI 一起升到 0.0.3 发布。
- `cloudAccess` 分开说原因：还没确认过、确认的探测没通过、回调地址换过、启动配置 / 豆包授权 / 启用的插件变了。`CloudLevelPanel` 在确认过的记录已不生效时把标题改成“确认过 · 现在不生效”。测试 `test/cloud-probe.test.ts`。
## 2026-12-06：全文索引迁移补齐写入入口、映射和游标批次

- **写入盘点**：先读 `docs/v2/sql-triggers-fts-plan.md` 的全文检索一节，四表14处原始FTS写语句与独立入口分开列出；包括启动批次、原件重定向删除、页面清理、记忆编辑、需求批量和pull重建。标明当前事务，页面删除与记忆编辑的同事务收口列入分期C。
- **行号映射**：三张 `*_rowids` 的5处分配/删除语句单列；记忆取代、撤回保留旧映射与索引。推荐SQLite与PG的TextIndex内部统一负责映射，调用方只传业务id。
- **增量重建**：`reindex` 草案明确批次上限、扫描游标、缺文件推进、页面转记忆、失败回滚和持久恢复；启动调度继续使用已有checkpoint。实现状态及验收同步，运行代码沿用现状。

## 2026-12-06：数据库通用化第五轮，写差异判定、三条契约和迁移设计

- **逐SQL判定**：第三轮38条动态编译缺口已收敛；第四轮递归、COALESCE与数值AND错误逐条复验。两条asks更新少行来自前序事务回滚，更新语句保留。精度计算和UTF-8管道解码另有实回归。先读 `docs/v2/sql-pg-diff-report.md`，编译状态见 `docs/v2/sql-pg-report.md`。
- **源SQL小改**：`src/agents/progress.ts` 用CTE分层筛选候选别名；`src/sources/duplicates.ts` 的数字CASE标记显式非零。两条都有当前源码的SQLite改前/改后同数据对照。
- **写契约**：`docs/v2/external-services.md` 写明连接历史行号、序列下界及真实COMMIT/ROLLBACK回答。`scripts/sql-write-contracts.ts` 审计13处读取、12处应用消费，均来自普通INSERT；不消费的差异按SQL证据单列。
- **范围传播**：`scripts/sql-pg-diff.ts` 按主表、触发器目标、FK级联及依赖视图传播，未受影响调用继续比较；`sql-pg-diff-batches.ts` 增加引用合并、进度和监督模块，最多两个worker。
- **迁移设计**：`docs/v2/sql-triggers-fts-plan.md` 列80触发器13组、写入点、三种做法及递归/RETURNING时机；四索引七查询点，TextIndex先SQLite再PG。统一4:1列权重的40文档12查询夹具，非空前十重合94/106（88.7%），两个跨主题查询6/10；融合用名次。
- **接入前置**：生成id对应、JSON标量返回描述、触发器/检索、初始化/版本/升级仍需完成；驱动第一期已在本分支实现，写契约还需对齐。PG继续按一名工程师约6–9周估计，SQLite检索与触发器运行路径沿用现状。

## 2026-12-06：跟进角色不再落到后端的计划模式

- `roles/supervisor.md` 的 `modes` 原是 `[read-only, plan]`，后端（traex）没有只读模式时 `pickMode` 选了 `plan`：跟进在计划模式里先交 `supervise_report`，之后的 `continue_code_run`、`settle_code_task` 都被“已交本轮报告”拒掉，交办停着。改成和其他只读角色一样的 `[read-only, default]`。
- 同一次排查：长任务的工作轮次或时长用完时，`continue_code_run` 回的是“现在没有待做的修改项”（预算在 `queueRound` 里被拒、原因被吞掉）。`workNote` 在还有待做项时先问 `workBudgetStop`，回“长任务已用完 N 个工作轮次，需要本人加预算”。

## 2026-12-06：浏览器资料能删、能改名、能设临时；残留锁自动清，运行结束关浏览器

- **为什么**：常驻服务器上助手开的资料越来越多、很多是一次性的；远程页打开资料几乎总报 aad 的“owner cannot be verified”。实测两种来源：被直接杀掉的 Chromium 留下 `SingletonLock` 和 `/tmp` 里没人听的套接字文件（aad 见套接字文件在就不敢清），沙箱运行随沙箱被杀，锁里是沙箱自己的 PID，在宿主上正好是内核线程。另外不在沙箱的运行用 `browser.mjs` 起的 Chromium 运行结束后一直开着。
- **资料管理**（`src/remote/profiles.ts`，网页 `web/src/components/RemoteProfiles.vue`，远程页“管理资料”）：`GET /api/remote/profiles`、`DELETE …/:name`、`PATCH …/:name {name?, keepDays?}`。改名留别名（根目录 `.omem-aliases.json`，`profileDir` 和 `browser.mjs` 都按它找），返回还写着旧名的技能、档案和记忆；临时资料记在 `<资料>/.omem-profile.json` 的 `expiresAt`，每小时 `sweepExpired` 删过期又没人用的。新建时 `keepDays`（网页“保留多久”）或 `browser.mjs open <名> --temp <天>`。
- **残留锁**：`clearStaleLock` 按 Chromium 自己的规则判断（本机、没有进程用这个目录、锁里 PID 现在不是浏览器、套接字连不上），打开、删除、改名前先清。aad 的同样修改在 aad 仓库另开 PR，发版后 `--kill-browser` 也能处理这两种锁。
- **释放和接管**：登记过的助手浏览器在运行令牌撤销时 `Browser.close`（对话里令牌跟着 Agent 会话走，最后一次回复后 `sessions.liveMinutes` 才撤销；有人在看就等最后一个查看连接断开 5 分钟后）；沙箱执行器结束前经 worker 的 `/close-browsers` 正常关浏览器，之后再清一遍锁。远程页打开一份资料时，已开着的会话直接返回，有浏览器在跑的接过来开新标签页（`adoptBrowser`），不再报占用。
- 技能 `desktop-control` 写了临时资料、改名和运行结束会关浏览器。测试 `test/remote-profiles.test.ts`（残留锁三条只在 Linux 跑）。

## 2026-12-06：“原件”改叫“材料”，插件页挪到“系统”下并整理卡片

- **用词**：面向用户和模型的文字里“原件”一律改成“材料”，“读者”改成“用户”（网页、文档站、README、角色说明、技能、工具说明、宿主拼的提示词和测试；`docs/archive` 和本目录的历史变更记录不动）。代码标识符、表名、`src:` 引用格式不变。“没找到”的判定 `NOT_FOUND`（`src/memory/gaps.ts`）两种说法都认。原来同句里“原件”和事项“材料”并列的几处改写过。
- **插件页**：设置里“插件”从“AI”组挪到“系统”组；“怎么写插件”链到文档站的新页 `site/features/plugin-dev.md`（目录、清单、服务端代码、页面、开发与发布）。卡片：没有详情内容的插件不再显示“详情”开关（`hasDetail`）；卡片正文整体对齐到名字和说明那一列（手机宽度不缩进）；上报一行去掉重复的图标，“插件申请：…”单独一行、字号一致；上报设置框里第一项上面不再有横线，各项左右留白统一。
- **内置插件**：去掉 Notion、Slack、Linear、Atlassian（Jira / Confluence）四个平台包，以后要用再加；这几个平台仍能经“连接平台”插件连接并用 `connect_request` 读。“运行数据导出”改名“运行数据上报”。

## 2026-12-06：引用锚第 5 期，回答和事项时间线

助手的回答和事项时间线的每一条也是记录类材料，现在同样建锚、存引用时的原文。holder 是 `msg:<消息 id>` 和 `item-event:<sync_key>`（时间线条目的整数 id 只在本机有效，所以用 `sync_key`），在 `src/sources/cite-anchors.ts` 的 `HOLDERS` 里，写入点用 `anchorAnswer`、`anchorItemEvent`。

- **写入点**：`addMessage`（只给助手的回答）、`addItemEvent`，以及直接插消息或时间线的几处（编码交办的结果和问题、方案写好的通知、评审意见“不改”的决定、别的空间记下的进展、复核过的更新提案和关联修复）。没引用原件的不读不写。
- **Agent 读回**：`read_conversation`、`read_source msg:`、`read_item` 输出前翻译行号、标“原件已改 / 原件已删”；时间线有标记的条目带 `asCited`，返回里多一句 `citeNote`。`read_source` 的 `as_cited` 接受这两种 holder。
- **网页**：对话页和远程页的回答、事项详情时间线（正文和每条自己的引用链接）打开抽屉时带 holder，抽屉显示状态行和“引用时 / 现在”。事项接口的时间线多了 `syncKey`。
- **补建**：`cite-backfill.ts` 的种类末尾加了 `msg`、`item-event`，状态多了 `covered` / `extended`；第 4 期已经跑完的服务器启动时只补走这两类，别的种类的报告留着。回答的失效引用按写它的运行的工具结果补，时间线按条目的 `run_id` 或事项最近的运行。
- 设计见 `docs/v2/cite-anchors.md` 第 15 节，测试 `test/cite-answers.test.ts`。

## 2026-12-06：检索结果和提示词里的记忆按锚翻译；“引用已变”点开看是哪几处

- **记忆的引用**：`search` 结果里的记忆、任务和对话开头带上的偏好与经验（`runner.ts` 的 `lessonSet`）、被动回忆的记忆块（`memory/passive.ts` 的 `passiveBlock`，传 `app` 时）输出前过 `citeText`：挪了位置的引用换成现在的行号，改了或删了的注明“原件已改 / 原件已删”。`search` 在有标出的引用且留着引用时的内容时，末尾说一次怎么用 `as_cited` 读（`citedFooter`；按材料返回是否标出的是 `citeTranslate`）。回放照旧不翻译。
- **哪几处变了**：`GET /api/cite-anchors?holder=`（`holderCiteList`，权限同 summary）列出一份材料里 moved / changed / gone 的引用和原件标题、原行号、现在的行号、是否留着内容。网页 `CiteMark` 带 `holder` 时点开是浮层（`lib/cite-state.ts` 的 `citeRow`、`citeRowOrder`），每行打开带 holder 的引用抽屉；`openLabel` 在浮层头部留原来的去处（记忆卡片“看这条记忆”、评审意见“展开这条意见”）；方案详情的标记改为可点。见 `docs/v2/cite-anchors.md` 第 14 节。

## 2026-12-06：豆包 OpenAPI 读不了模型列表时用本机豆包命令行的

飞书应用申请不到 `doubao:model:read` 时，`GET /v1/models` 回 99991679，Agent 页的豆包 OpenAPI 没有模型可选。实测命令行 `doubao model list --json` 的长数字 ID 和 `5101`、`seed-lite-7b` 能直接当 `model_config.model` 用，强度表也一致；`9`（Auto）、`5`、`4` 和展示名不行（`3440001`）。

- **做法**：`doubaoModels` 多一个 `cli` 参数（`doubaoCliModelSource(app)`，找本机自己登录、有 `model list` 的 `doubao-cli` 档案）。缺权限或接口拒绝时取命令行的列表，每个 ID 建一个不带 `initial_events` 的空会话试，接受的留下、马上删会话，结果缓存 6 小时；说明写“列表取自本机的豆包命令行”。运行和探测（`probe.ts`）都走这里。
- `modelList` 现在也返回带 `id` 和 `defaultEffort` 的 `entries`。
- **import 环**：`DOUBAO_SCOPES` / `DOUBAO_REQUIRED` 挪到 `src/agents/doubao-scopes.ts`。原来 `doubao.ts` → … → `lark-setup` → `features` → `doubao.ts` 成环，先加载 `doubao.ts` 的入口会崩。`permissionError` 认 99991679。
- 实测记录和被拒的 ID 见 `docs/v2/doubao-cloud-backend.md` 4.1，测试在 `test/doubao.test.ts`。

## 2026-12-06：机器人检查加“豆包云端 AI”，云端探测给 5 分钟并说清卡在哪，出网代理的运行列表不再溢出

- **机器人检查**：设置 → 飞书 → 机器人权限与事件，每个机器人多一行“豆包云端 AI”：缺的必需和可选用户权限、一次申请的链接、本人是否经这个应用授权过（`omem doubao auth`，主机器人也认账号页的连接）。数据在 `src/channels/lark-bot-check.ts` 的 `doubaoScopes`，按已开通的权限算，不多调接口。
- **云端探测**：探测会话原来只给 90 秒，豆包要先起沙箱、再 npx 拉命令行，常常没跑完就报“探测会话失败：CANCELLED”。现在给 5 分钟（`cloud-probe.ts` 的 `PROBE_TURN_MS`，Git 往返同样），没跑完时写“云端会话 5 分钟内没跑完（宿主这边：…）”，括号里是宿主当时收到了什么，比如“没有收到探测请求”就是云端连不上回调地址。
- **出网代理**：设置 → 安全 → 出网代理的“最近的运行连了哪些主机”，运行标题是没有空格的长网址时撑破了卡片：列表项是 grid 的子项，缺 `min-width: 0`。

## 2026-12-06：WITH INSERT 的返回 rowid 纳入写差分

写差分从深度 0 的操作类型识别 INSERT，WITH/递归 CTE、块注释和行注释开头的 run 插入都比较 lastInsertRowid。PG 提前消耗序列后，影响行相同而返回 rowid 不同的调用归为 different。先读 `scripts/sql-pg-diff.ts` 的 `mainTable` 与 `diffWriteSegments`；真实双库回归在 `test/sql-pg-diff-write.test.ts`，实测口径见 `docs/v2/sql-pg-diff-report.md`。

## 2026-12-06：扩大 PostgreSQL 读写差分与同步驱动选型

- **实测范围**：五批 17 文件、216 段，每批最多两个 worker，523.1 秒。读 19,519 次：18,895 一致、597 类型差异、3 次目录范围差异、24 次动态类型/递归错误；三类列形状与原 JSON 三处差异均为 0。先读 `docs/v2/sql-pg-diff-report.md` 的对照、规则覆盖与写操作节。
- **写回放**：SQLite 用段前快照副本，与 PG 按同一参数顺序执行，保留事务、失败调用、约束类别与 RETURNING。4,957 次写候选中 3,771 一致、177 不同、7 次 PG 错误、1,002 次范围外；碰过的主表与级联表单列，序列实际分配下一值。同步默认列和触发器/FTS 边界显式保留。代码从 `scripts/sql-pg-diff-batches.ts`、`sql-pg-diff.ts`、`sql-pg-diff-capture.ts` 读起。
- **修复与选型**：JSON 负数比较、限定关键字列短名与 UTC 日期补了断言及双库用例，回放 JSON 包装保留驼峰，子进程不继承私有录制路径。推荐 pg + synckit，pg-cursor 分批读；本地带参查询 p50 0.0559 ms，驱动估 6–10 工程日，正式初始化另 4–7 日。详情、返回约定和剩余工作在 `docs/v2/external-services.md`、`sql-driver-comparison.md`。服务执行路径和仓库依赖保持现状。

## 2026-12-06：PostgreSQL 输出列与 JSON 边界

星号按最终 SQLite 表和视图的原列清单展开，避免补出的行号混入结果。表达式默认名称、CTE/子查询/RETURNING 别名和派生引用保留大小写；未知星号来源明确拒绝。JSON 数值文本比较、聚合空集和标量类型使用兼容规则，DISTINCT 保持首次出现顺序。先读 `src/core/sql-dialect/shape.ts`、`schema/postgres/columns.json` 和 `docs/v2/external-services.md` 的第四轮及返回约定；回归在 `test/sql-shape.test.ts`，全静态清单 PG 错误为 0。第四轮扩大读写差分和驱动调查已交付，结果与边界见上节。

## 2026-12-06：豆包云端级别、模型负载和云端运行的网页

- **云端级别**：`components/CloudLevelPanel.vue` 显示一个后端对一个人的生效级别（L0–L3）和最近一次探测（时间、身份来源、有效期、环境、Git 往返、原因），带“探测”“确认”；L2 及以上确认前用 `confirmDialog` 显示服务端 `confirmation` 原文（`lib/cloud-tools.ts` 的 `confirmCloudProbe`）。用在 设置 → 安全 → 云端后端调工具（`CloudToolsSettings`）、后端与模型的豆包一块（`DoubaoCloudPart`）和成员账号页（`MyCloudLevels`，走 `/api/me/cloud-tools`）。`cloudBackendStatus` 多返回一个 `name`，给看不了设置的成员显示后端名。
- **任务类别与命令行**：豆包一块编辑档案的 `allowClasses`（“按级别默认”或自己选，默认时显示 `/api/ai/policy` 算好的类别）和 `cloudCommands` 开关，和这一块别的改动一样整份保存 `agents.profiles`；保存档案后重读 AI 规则。
- **负载与软额度**：`components/QuotaLoad.vue`（`lib/quota-load.ts`）在后端额度下和成员自己的账号额度下显示“额度用完·仍可用”、各模型负载与读取时间，过期读数不显示数值；后端标题行加默认模型的负载徽标。
- **云端运行**：`components/RunCloudInfo.vue`（`lib/run-cloud.ts`）在运行页和编码交办页显示 `output.cloudExecution` 的提示、`output.gitExchange` 的交换仓库状态和导回结果（保留时写原因和 `omem-cloud/<运行>`），以及 `cloudArtifacts` 的链接（只链 http/https）。
- **演示数据**：`scripts/doc-screens.ts` 加了一轮在云端跑的运行和内置豆包档案的探测记录（本人 L2 生效、L3 等确认，小林 L2 等确认），`settings-cloud-tools` 的模拟数据换成带级别的新形状。回归在 `test/web-cloud-levels.test.ts`。

## 2026-12-06：差分报告的完整错误保持表格单行并脱敏

差分报告的原因表和例子统一将错误中的换行转为 `<br>`，绝对路径替换为测试路径占位符，并转义表格分隔符。完整错误内容仍保留，导入失败的范围分类不变。先读 `scripts/sql-pg-diff.ts` 的报告渲染；`test/sql-pg-diff.test.ts` 用导入失败桩验证多行错误、临时批处理路径和分隔符，不依赖 PostgreSQL。

## 2026-12-06：只读差分区分非基线夹具与执行错误

测试自建表未导入 PostgreSQL 时，回放的 missing-table（42P01）改为范围外，保留具体表名；其他执行错误继续计为 PG 报错。快照缺基线表等导入失败保留完整原始错误。先读 `scripts/sql-pg-diff.ts` 的 `diffSnapshots` 和 `test/sql-pg-diff.test.ts` 的两条夹具回归；测试用 SQLite 临时库及 PostgreSQL 返回桩，覆盖自建表、同名 CTE、缺列错误和缺基线表的快照。

## 2026-12-06：第三轮实测对照与后续接入判断

动态覆盖合并复验达到 466/577（80.8%），剩余点均有原因。当前 itemRuns 直接读测试替换合并前的旧 SQL 记录；扩大录制后新暴露 38 条编译缺口，静态错误为 0。只读差分回放 1,378 次，量出返回列形状 557 次和 JSON 实际值 3 次差异。先读 `docs/v2/sql-pg-report.md`、`sql-pg-diff-report.md`、`sql-pg-uncovered.md` 和 `external-services.md`；写差分按用例分段，同步驱动先量工作线程等待，MySQL 独立检查。验证命令及结果见差分报告的验收记录。

## 2026-12-06：同数据只读差分回归首版

测试可另外记录参数和结果摘要，默认关闭；同一份测试终态 SQLite 快照导入临时 PostgreSQL，批量回放翻译后的 SELECT/CTE。结果按一致、类型表示不同、不同、PG 错误和范围外分别统计。rowid 混入 SELECT *、输出列名和 JSON 动态类型成为接入前必须处理的边界。先读 `scripts/sql-pg-diff.ts`、`src/core/sql-values.ts`、`docs/v2/sql-pg-diff-report.md`；纯逻辑与实际 PG 导入在 `test/sql-pg-diff.test.ts`，JSON 边界在 `test/sql-pg-diff-cases.test.ts`。写差分仍按用例分段设计，尚未回放。

## 2026-12-06：PostgreSQL 编译收尾与应用 SQL 函数

裸数值条件在翻译层比较非零，typeof 按 PG 列类型返回 SQLite 类型名。查询形状函数提供真实 SQL 实现，Unicode 类展开保留应用契约；URL 两个函数依赖 WHATWG URL，列为应用/驱动能力。miss 分组补空间与用户，itemRuns 聚合 via 明确 item 优先。先读 `src/core/sql-dialect/index.ts`、`compat.sql` 和 `docs/v2/external-services.md` 第三轮编译收尾；SQLite 等价与真实 PG 函数测试在 `test/sql-source-equivalence.test.ts`、`test/sql-pg-check.test.ts`。

## 2026-12-06：豆包 L3 按角色和工作区授予 Git 权限

- **只读阶段**：设计、编码前检查和评审只拿 clone/fetch 票，推送被拒绝。coder 或允许写入的编码角色才拿写票，连接提示按本轮角色的工具交结果。
- **工作区条件**：本轮恰好绑定一个仓库工作区才开交换仓库。无工作区的拆需求、方案评估只用云端工具；需要本机目录却未绑定工作区时留在本机。派活、开仓库和重启清理共用工作区解析。
- **读代码**：从 `src/agents/runner.ts` 的 `cloudWorkspace` 和 `cloudGit` 读起，再看 `run-git.ts` 的 `runGitWorktrees`、`cloud-tools.ts` 的连接提示；回归在 `test/doubao-cloud-p3.test.ts`。

## 2026-12-06：豆包 L3 接编码和评审，导回与重启接续

- **运行**：单仓库编码用写票，评审用只读票。连接提示提供版本固定的凭据助手与独立身份头。L3 默认类别增加编码和评审，显式类别优先；Git 关闭和多仓库交办留在本机。
- **交付**：调用 `finish_task` 前先 push，工具桥导回后再归属提交和验证。轮次结束也导回；工作区脏、分叉或切分支时将提交保存在 `omem-cloud/<运行>`，报告原因。沙箱测试标为参考，宿主继续跑检查、交评审，origin 推送仍由本人确认。
- **接续**：保存原票哈希与作用域，重启时保留交换仓库。按原会话与回复 ID 接续，总时限不重置；并行评审共用仓库直到各轮都结束。未保存工具票的旧轮次直接续读，之后开启云端工具也不为旧回复补发票。
- **读代码**：从 `src/agents/runner.ts` 的资格过滤和 `cloudGit` 读起，再看 `cloud-tools.ts` 的 `cloudTurn`、`run-git.ts` 的导回和关闭、`dispatch.ts` 的原回复接续。`test/doubao-cloud-p3.test.ts` 覆盖角色选型、假 OpenAPI、Git 和工具交结果。

## 2026-12-06：豆包 OpenAPI L3 环境与 Git 往返探测

- **升级判定**：L2 后核对 npx、公开 npm CLI 的输出，再用短时写票和插件身份访问独立临时交换仓库。宿主核对新增提交、一次性文件内容和作者，成功记 L3，确认后生效。
- **清理与边界**：探测不使用真实仓库，成功和失败都撤票、删除临时仓库。L3 沿用 L2 的角色工具和独立身份校验，确认说明写明代码进入云端、推回后宿主检查评审、origin 仍由本人确认。
- **读代码**：从 `src/agents/cloud-probe.ts` 的 `probeCloud` 开始，再看 `cloud-tools.ts` 的探测票与 `run-git.ts` 的临时仓库；用例在 `test/doubao-cloud-p3.test.ts`。

## 2026-12-06：评审换“不同家”模型时不带它不支持的思考强度

评审为了和编码错开模型族，会从轮换或候选里挑另一个模型（`review-chain.ts` 的 `crossFamilyExecution`）。原来照搬那一项写的思考强度，换到的模型检测结果里没有这一档时，运行在开始前就被拒（“思考强度 high 不适用于该模型”），评审项自动重试一次仍失败。现在按这个模型检测到的档位核对：没有这一档、或检测到它一档都没有时用模型默认。没检测过的照旧。回归在 `test/review-cross-family.test.ts`。

## 2026-12-06：Pair 四种的网页（设置、回答小字、运行页、数据页）

- **一张设置卡**：设置 → 自检与复盘 的 Pair 卡（`set-pairing`）先选关 / 省 / 稳 / 自定义，再列帮查、交卷检查、盯着、双答各一行开关，细项折在每行下面。固定档时帮查和检查的开关只显示由档决定，盯着和双答不在任何档里，只在自定义可开。前三种链到 Agent 页的 `pair-scout` / `pair-checker` / `pair-watcher`，双答的第二答 AI 在细项里选（自动、AI 组、指定一个）。
- **保存**：每次带整个 `pairing` 和明确的 `preset`（`web/src/lib/pairing.ts` 的 `pairingChange`）；`test/web-pairing.test.ts` 把请求过一遍 `settingsPatch` 和配置校验，核对档位与开关。
- **回答小字**：用消息 `meta.pairing.line`（服务端 `pairingLine` 拼的），旧消息网页照同样规则拼，测试逐例比对。只有一种出声时链到那个 Pair 运行，几种同时出声链到主轮；任一 Pair 子运行结束时问答页重读消息。补答消息标“Pair 之后补的”或“Pair 复核后的更正”。
- **运行页**：`PairCheckSummary`（五项、缺口、依据、要紧程度、补答结果）、`PairWatchSummary`（第几次、信号、结论、建议、送达、本人选择）、`PairDoubleSummary`（结果、五个数、第二答 AI、等待，主轮 / 第二答 / 合成互链）；“后续任务”里每种 Pair 子运行写中文名，合成写“Pair 双答合成”。
- **数据页**：`PairingInsights` 改成“Pair”一块，帮查、交卷检查、盯着、双答各一部分，用量缺报单列。
- **名称**：网页从 `/api/pairing/display` 取名称，取不到用同一套默认值（测试核对与 `PAIR_LABELS` 一致）。演示数据（`scripts/doc-screens.ts`）加了检查、盯着、双答的对话和月度统计，新截图 `runs-pair-check`、`runs-pair-watch`、`runs-pair-double`。

较早记录续见 [[reference/changes-2026-12-05-second-half]]。

## 2026-12-06：交付窗口的八个运行固定按首次推送代表截断

- **改了什么**：补十个运行、每运行两条推送且首次/末次 id 顺序相反的回归，固定按窗口内首次推送代表 id 倒序列出八个运行。文档说明旧 DISTINCT 代表行依赖执行计划，超过八个运行时成员可能不同；确定语义只影响对账报告的截断展示。
- **从哪读起**：`test/sql-source-equivalence.test.ts` 的 delivery 边界用例、`docs/v2/external-services.md` 的源语句表；查询在 `src/flows/delivery.ts`。

## 2026-12-06：SQL 录制复用清单分类

- **改了什么**：recordedEntry 共用 sql-inventory 的 kindOf，识别 WITH 外层 DML 和 pragma。18 条录制 WITH 进入候选，排除范围外后的录制候选分母 304 → 322；输出 SQL 与检查类别相同。合并后的清单为 5,580，基线重生成至结构版本 258，690 个对象安装成功。
- **从哪读起**：`scripts/sql-inventory.ts`、`scripts/sql-record-check.ts`、`test/sql-record-check.test.ts`；分母对照在 `docs/v2/external-services.md`，全量结果在 `sql-pg-report.md`。

## 2026-12-06：数据库通用化第二轮实测与接入设计

- **结果**：正式基线 686 个对象安装零错误。5,536 执行点中静态编译通过 4,485，剩 1 条应用函数缺失；历史迁移 267、脚本实执行 2。三批测试 227 用例通过，动态覆盖 202/573，新完整 SQL 范围内通过 300/320，剩整数条件、附件类型与动态分组 20 条。
- **从哪读起**：`docs/v2/sql-pg-report.md` 与 `sql-pg-uncovered.md`；表结构选择、差分执行通道/种子/比较方式和 MySQL 后续在 external-services.md。服务继续只用 SQLite。

## 2026-12-06：SQL 录制与动态语句检查

- **改了什么**：数据库入口增加默认关闭的 OMEM_SQL_RECORD，只写去重 SQL 文本和仓库内调用位置；检查器接受 --record，增量检查完整 SQL，区分位置确认/骨架估计，输出全部未覆盖点。
- **从哪读起**：`src/core/sql-record.ts`、`scripts/sql-record-check.ts`、`scripts/sql-pg-check.ts`；用法与误差在 external-services.md，回归在 `test/db-entry.test.ts`、`test/sql-record-check.test.ts`。

## 2026-12-06：PostgreSQL 静态 SQL 类型与脚本检查

- **改了什么**：JSON 数值、绑定值编码、动态路径、布尔聚合、NULL 传播和目录查询补规则；历史迁移由基线替代，运行脚本在隔离 schema 实执行。14 处源语句补 SQLite 改前/改后对照。
- **从哪读起**：`src/core/sql-dialect/index.ts`、`compat.sql`、`scripts/sql-pg-check.ts`；源语句逐项清单和参数约定在 external-services.md 第 2 步第二轮，回归在 `test/sql-source-equivalence.test.ts`。

## 2026-12-06：PostgreSQL 普通表正式基线

- **改了什么**：从完整迁移库元数据生成 schema/postgres 的建表、兼容函数和延后对象清单。JSON/时间保持 text，整数与整数布尔保持 bigint，隐含 rowid 带唯一索引；随机默认值使用 122 位熵的 UUID。80 个触发器和 4 张 FTS 定义注明职责和模块。
- **从哪读起**：`scripts/sql-pg-schema.ts`、`schema/postgres/`；取舍和启动版本核对设计在 `docs/v2/external-services.md` 第 3 步。测试逐字节重生成，有 PG 时从空库安装。

## 2026-12-06：Pair 云端第二答按目录校验严格模型与强度

- **请求前校验**：豆包 OpenAPI 构造请求前检查 `strictSelection`。严格模型不存在或目录不支持指定强度时直接报错，普通调用仍省略不支持的强度。
- **回退第一答**：云端第二答无法满足强度时记 `second-failed`，不创建合成运行，只发第一答并带回退小字。具体错误进入第二答运行和双答记录的 `detail`。
- **从哪里读**：请求校验在 `src/agents/doubao.ts`；回退沿用 `pair-double.ts`。`test/doubao.test.ts` 覆盖创建和续接边界、正常严格调用与非严格兼容，`test/pair-double.test.ts` 用 OpenAPI 假客户端核对完整双答回退。

## 2026-12-06：Pair 第二答锁定模型，合成按实际厂商核对

- **指定模型不可用时退回第一答**：第二答在 `runRole` 请求生成边界传入模型和思考强度约束。后端只提供同一家模型时按第二答失败处理，回答下说明回退原因。
- **实际模型进入记录**：后台运行与普通回答将后端确认的模型回填到运行 AI；第二答成功后同步 `pair_doubles.second_ai` 和摘要。合成前按两边实际模型核对厂商，同一家或厂商未知时只发第一答。会话状态保存确认的模型，输入名称和后端 id 不同也能续用原会话。
- **从哪里读**：请求与回填在 `src/agents/runner.ts`、`sessions.ts`；第二答约束、记录和合成核对在 `pair-double.ts`。回归见 `test/pair-double.test.ts`、`test/backend-fallback.test.ts`，覆盖 config options、旧式模型目录、强度不可用及实际模型 id。

## 2026-12-06：Pair 点名双答后核对分歧，合成一条回答

- **点名与选型**：新增默认关闭的 `pairing.double`，直接问或留下一问；固定预设不含双答。第二答严格来自另一家，自动按同档选，沿用账号、规则、名额和额度判断。
- **时序与权限**：第二答沿用主答角色和技能，在独立会话里只读同一范围、同一提问与历史。主答结束后继续其会话合成；不再起交卷检查，帮查和盯着只跟第一答。失败或超时保留第一答并说明，新轮及 stop 共用取消入口。
- **记录与接口**：本机 `pair_doubles` 留九十天；`pair_merge` 仅给合成轮交摘要，主轮及消息增加 `pairing.double`，显示小字沿用 `pair-labels.ts`。本人统计接口增加 doubles，分别列第二答和合成的用量及缺报，查询在子进程按索引聚合。
- **从哪里读**：起停与发答在 `src/agents/pair-scout.ts`、`pair-double.ts`；点名在 `pair-double-request.ts` 和 `commands.ts`；选型在 `pair-double-ai.ts`；记录在 `pair-doubles.ts`；统计在 `src/insights/pairing.ts`。实际配置、时序、运行和网页字段见 `docs/v2/pairing.md`，验证见 `test/pair-double*.test.ts`。网页和真实模型待验，评测仍为 off/scout。

## 2026-12-06：重探沿用授权 id，保留期间的运行状态

重探结果未变化时沿用已确认记录的 id 和失败计数，运行中的票继续有效。拿到结果后重新读取已确认记录；探测期间身份续期、失败计数或降级等状态已变化时，只保留这次探测记录，不覆盖当前授权。回归覆盖运行跨重探继续调工具，以及重探等待中一次失败和三次失败降级。

## 2026-12-06：重探失败保留授权，变化结果待确认

探测会话失败或缺少所需回调时，保留已确认记录，只保存这次探测并通知下一小时重试。得到的变化结果（包括降级）先待确认；通知说明当前仍生效的级别，确认后再切换。运行中的连续失败与身份到期降级规则沿用原约定。

## 2026-12-06：L1 保留运行票 HTTP 协议

L1 只凭本轮运行票调用配置与角色共有的工具，确认说明沿用“配置内的云端工具”。L2 继续要求独立身份和运行票同人。HTTP 回归里的假模型只用宿主给出的连接，覆盖带头、一次性 URL 和安全凭据通道；不再替模型补身份。

## 2026-12-06：L2 运行票、角色工具和云端只读命令

- **连接和工具**：云端工具和 Git 身份接入点同时校验运行票与独立身份。L2 在提示里给出轻量 CLI 的本轮连接，授予角色工具，间接工具经 omem_call；票在回复与运行事件中打码。身份失败中止工具连接，本轮回到已有材料；同一运行票的失败重试只计一次，其他并发运行的失败不影响去重。
- **派活和记录**：默认类别随用户级别变化，cloudCommands 只把已探测命令计入只读候选。需要命令审批的写操作、编码和评审排除豆包，运行的 output.cloudExecution 供界面显示云端执行说明。
- **接口与验证**：Agent 页的身份确认、环境和运行页标记字段写在 `docs/v2/external-access.md`，设计稿第 8 节已标记第 2 期完成。CLI 回归隔离外部运行连接，缺创建者授权按现有清理队列验证。从 `src/agents/cloud-tools.ts`、`capabilities.ts`、`backend-eligibility.ts` 和 `dispatch.ts` 读起。

## 2026-12-06：豆包按人分级探测

环境和工具连通性以宿主收到的回调为准；环境中的命令名按本次插件声明校验。每个插件身份用一次性 whoami ID，与豆包令牌实际主人核对。探测结果和已确认结果分别按后端、用户保存；记录来源、凭据到期、环境与失败原因。本人或成员自己确认后生效，三轮绑定失败或过期降一级，每周重探只在变化时通知。成员接口为 `/api/me/cloud-tools` 及其 probe、probe/confirm；本人管理接口可带 userId。从 `src/agents/cloud-probe.ts` 读起。

## 2026-12-06：云端身份声明与 whoami

插件用 `cloudIdentity` 声明沙箱凭据命令、authenticator 和待探测命令名。完整和轻量 CLI 共用 `omem whoami`，宿主返回并审计用户、来源与到期时间，一次性 ID 仅用于对应探测。运行票由 CLI 的 `x-omem-run-ticket` 单独携带。从 `src/auth/cloud-identity.ts`、`src/remote-commands.ts` 与 `src/plugins/registry.ts` 读起。

## 2026-12-06：引用锚第 4 期，补建已有材料的锚

第 1 期以前写下的材料没有锚，失效的评审意见和方案引用点开就是“原件不存在”。新的后台任务 `src/sources/cite-backfill.ts` 按评审意见、方案各版、记忆、画像、整理结果、页面的顺序逐条补：已有锚的跳过，每条和进度（`kv` 的 `cite_anchors_backfill`）同一个事务，按约 150 ms 一片让出主线程，重启接着走。服务启动一分钟后，从没跑完就自动开始或继续；本人用 `GET` / `POST /api/cite-anchors/backfill` 看报告、再跑。

- **代码引用按当时的提交**：仓库自己的文件，取材料写下时主干第一父历史上最后一个提交，读那时的被引行建锚，再在现在的文件里定位；行号移位和段落改动第一次有了实际统计（报告里的 `drift`）。读不到就按现在的文本建。非代码原件按现在的段落建，`same`。
- **补回失效引用**：评审意见和方案引用的副本已不在时，从墓碑、运行记录里 `read_source` 的标题行和检索结果、或评审意见的 `file_path` 找到路径和仓库，从运行记录印的分支索引提交、`reviewed_head`、交办的 `reviewHeads` 读回原文，建 `gone` 锚。补不回的连原因列在报告里（前 200 处）。
- **新列** `cite_anchors.origin`：`backfill` / `git-backfill` / `git-repair`，保存时建的为空。`addAnchor` 多了按旧提交建锚的选项，`backfillHolder`、`addRepairedAnchor` 是补建用的入口。
- 补建出的 `changed` 现状类锚会让页面过期、记忆排进复核、画像记 `stale_at`，第一次跑完后这几类会多一批。设计和报告字段见 `docs/v2/cite-anchors.md` 第 13 节，测试 `test/cite-backfill.test.ts`。
