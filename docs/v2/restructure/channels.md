# 渠道：接缝清单、契约草案和拆分计划（重构第 5 期的设计准备）

这份文档给第 5 期（[restructure.md](../restructure.md) 第 8 节、第 11 节）拆交办用。第一部分盘清飞书现在怎么渗进渠道之外的代码；第二部分给渠道契约和“飞书拆三份”的草案；第三部分拆成交办；第四部分列没确认的地方和对方案的修改建议。

- **依据**：2026-12-13 的 `docs/restructure-channels` 分支（基于 `6cf32fab8`）。行号是大致位置，函数名和常量名照实写。
- **清单口径**：“渠道之外的直接引入”按 `scripts/structure-inventory.ts` 的 `importsChannel`（相对路径落在 `src/adapters/channels/` 下，静态和动态 `import` 都算），基线在 `scripts/structure-baseline.json` 的 `channelImports`，共 64 个文件。
- **验收场景 A**：只开网页和 Telegram、不开飞书也能用；飞书模块关着时不注册任何东西、启动不读飞书配置。场景 C：全开时行为和今天一样。

**结论先说**

- 宿主对渠道的要求大半已经有了接口，只是散在五处：`registerThreadSender`（发回会话）、`addNotificationSink`（通知）、`addAskSink` / `addViewSink`（提问卡和展示块）、`registerChannelOwner` + `resolveIdentity`（认人）、`answerFromChannel`（收消息进会话）。插件渠道、Telegram、OneBot 各自把这几处重新接一遍。契约要做的是把这五处收成一个“渠道实例”，并补上能力声明。
- 飞书渗进业务层的主体是**飞书自己的卡片交互**：`card_interactions` 表加 18 种 `purpose`，业务代码自己拼飞书卡片、自己记交互，回调再由 `lark-actions.ts` 反向引入十来个环节去处理。这一块占了“发卡片”“收回答”两类的全部，替换办法是改成内核的提问（`asks`）加飞书的渲染扩展，不能机械替换。
- 渠道清单只数到 64 个文件，另有 82 个渠道外文件直接写 SQL 读 `lark_*` 表、43 个文件读 `app.config.lark`、21 处调 `larkOpenIdOf`。这些不算“引入”，但同样是场景 A 要清的。

## 第一部分：现状

### 1. 渠道之外的 64 个直接引入

#### 1.1 类别 × 引入方模块

按每个文件实际引入的函数名归类。一个文件可以落在几类里，所以列加起来大于文件数。“组装”是 `src/app/` 四个文件和 `src/main.ts`；“内核其它”是 `kernel/asks`（2）、`kernel/channels`（1）、`kernel/identity`（3）、`kernel/modules`（1）、`kernel/peers`（1）；“其它环节”是 `loops/mentions`（2）、`loops/supervise`（2）、`loops/coding`（1）、`loops/flows`（1）；“适配”是 `adapters/backends/doubao`（2）、`adapters/remote`（1）。

| 类别 | 规则（11） | 运行时（10） | 采集（7） | 组装（5） | 对话（4） | 跟进（4） | context（6） | 内核其它（8） | 其它环节（6） | 适配（3） | 合计 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 发文本 | 4 | 2 | 2 | 1 | 1 | 1 |  |  | 3 |  | 14 |
| 发或改卡片 | 3 | 4 | 3 | 1 | 1 |  | 1 |  | 4 |  | 17 |
| 收卡片回答 | 2 | 1 | 1 | 1 |  |  |  |  | 2 |  | 7 |
| 文件或图片 |  | 1 |  | 3 |  |  | 1 | 1 |  |  | 6 |
| 表情 |  |  |  | 1 |  |  | 3 | 3 |  |  | 7 |
| 话题 |  |  |  |  | 1 |  |  |  |  |  | 1 |
| 认人 | 5 | 1 | 1 | 1 |  | 2 |  | 1 | 1 | 1 | 13 |
| 群成员或群信息 | 3 |  | 3 | 1 | 1 | 1 |  |  | 1 | 1 | 11 |
| 拉人建群 | 3 |  |  | 1 |  | 1 |  |  |  |  | 5 |
| 读消息历史和已读 | 2 | 1 |  | 3 |  |  | 1 | 4 |  | 1 | 12 |
| 平台：文档、知识库、妙记、会议 | 3 | 1 | 2 | 3 |  |  | 1 | 2 |  |  | 12 |
| 身份：登录、连接、lark-cli | 1 | 5 |  | 4 |  |  |  | 2 |  | 2 | 14 |
| 机器人身份和多机器人 | 1 | 2 |  | 3 | 2 | 1 | 1 | 2 | 1 |  | 13 |
| 配置和安装向导 | 1 |  |  | 2 | 1 |  |  | 1 |  | 1 | 6 |
| 进度消息和思考气泡 |  | 1 |  | 1 |  |  |  |  | 1 |  | 3 |
| 访客 |  | 2 | 1 |  | 1 | 2 |  |  |  |  | 6 |
| 关注和群聊采集 | 1 | 2 | 2 | 3 | 1 |  |  | 1 |  |  | 10 |
| 其它（工具登记、私聊指令、会话发送范围） |  | 2 |  | 2 |  |  |  | 1 |  |  | 5 |

- **最重的三个文件**：`src/app/tools/lark.ts`（760 行，占 12 类，是全部 `lark_*` 工具的登记处）、`src/kernel/agent/jobs.ts`（9 类，登记了 `guest`、`lark-command`、`lark-resource-parse`、`curate` 四种运行，还管回复进度和思考气泡）、`src/kernel/peers/peer-exec.ts`（7 类，多设备固定命令清单里的 `lark-*` 命令）。
- **按被引入的文件数**：`messages/lark-send.ts` 27 个，`lark-cli.ts` 13 个，`messages/lark-watch.ts` 12 个，`lark-personal.ts` 10 个，`messages/lark-messages.ts`、`bot/lark-guest.ts` 各 9 个，`cards/lark-feedback.ts`、`bot-context.ts` 各 7 个。

#### 1.2 每类的典型调用点

| 类别 | 典型调用点（文件:大致行，引入的函数） |
| --- | --- |
| 发文本 | `loops/rules/failure.ts:4` `sendLark`（规则失败告诉受益人）；`loops/flows/reconcile.ts:325` `deliverLark`（把对账草稿发到群里）；`kernel/agent/jobs.ts:521` `sendLark`（规则运行的答案回到触发消息下）；`loops/mentions/mention-reply.ts:321` 直接 `larkCli(["im","+messages-send","--as","user",…])`（以本人身份带署名回复） |
| 发或改卡片 | `loops/mentions/mention-card.ts:8` `buildCard`；`loops/supervise/long-task-card.ts:9` `buildCard`；`loops/rules/script.ts:151` `buildCard` + `sendLark`；`kernel/agent/commands/command-gate.ts:17` `buildCard`、`updateLarkCard`（命令审批卡）；`context/items/item-notification.ts:6` `buildCard`、`uploadLark`（通知卡全在这里拼） |
| 收卡片回答 | `loops/rules/script.ts:151`、`loops/mentions/mention-reply.ts:96`、`loops/supervise/supervisor-report.ts:236`、`kernel/agent/commands/command-gate.ts:413` 都调 `recordInteraction`；`loops/intake/watch-trial.ts:8` 用 `Interaction` 类型 |
| 文件或图片 | `context/items/item-notification.ts:83` `uploadLark`（截图上卡）；`kernel/agent/jobs.ts:78` 登记 `lark-resource-parse`；`app/tools/lark.ts:572,617` `messageFile`、`resourceDownload` |
| 表情 | `context/profiles/profile-jobs.ts:15` `runReactions`；`context/memory/gaps.ts:6` `negativeReactions`；`kernel/asks/notify-gate.ts:7`、`notify-read.ts:5` `ownerReactionsSeen` |
| 话题 | `loops/chat/front-separate.ts:7` `openLarkTopic`（另开话题处理一项任务） |
| 认人 | `loops/rules/fast.ts:35`、`rules/context.ts:27`、`rules/engine.ts:365` `ownerOpenId`；`loops/rules/script.ts:90` `larkOwnerOpenId`；`loops/situations/escalations.ts:10` `resolveMention`；另有 21 处经 `core/users.ts` 的 `larkOpenIdOf`，不在清单里 |
| 群成员或群信息 | `loops/rules/engine.ts:304` `larkCli(["im","+chat-members-list",…])`（群里有哪些机器人）；`loops/intake/listen-member.ts:59`、`loops/flows/reconcile.ts:169` 直接用 `larkClientFor("main")` 调 `is_in_chat`；`loops/rules/listen/to-listen.ts:71` `groupName`、`seedContext` |
| 拉人建群 | `loops/rules/actions.ts:234` `inviteOwnBot`（规则动作“拉机器人进群”）；`loops/rules/forward.ts:55` `larkCli(["im","+chat-create","--as","user",…])`（以本人身份建三人群）；`loops/situations/escalations.ts:9` `botAddFailure` |
| 读消息历史和已读 | `loops/rules/context.ts:25` 用 `larkCli` 列话题消息；`loops/rules/fast.ts:8` `fetchMessages`、`messageText`；`kernel/channels/citations.ts:200` 用 `larkCli` 补消息位置；`kernel/asks/notify-gate.ts:5` `readMessageIds`（本人读没读） |
| 平台 | `context/sources/import.ts:343` `importLarkDocument`；`kernel/identity/http.ts:18` `docCaptureOf`；`loops/rules/engine.ts:11` `linkIsDoc`；`loops/rules/actions.ts:268` `meetingAction`；`kernel/agent/jobs.ts:36` `readsSince` |
| 身份 | `kernel/agent/commands/command-executor.ts:32`、`command-mounts.ts:6` `larkCliInstallation`（沙箱里挂 lark-cli）；`kernel/agent/commands/command-trouble.ts:151` `ownerLoginGone`；`kernel/identity/login/login.ts:12` 为副作用引入 `auth/lark.ts`（登记飞书登录方式）；`kernel/agent/accounts/member-run-ai.ts:12` `sendAiLoginCard` |
| 机器人身份 | `kernel/agent/run/runs.ts:4` `withBot`；`loops/supervise/supervisor-report.ts:235` `botOfChannel`、`withBot`；`kernel/modules/plugins/services/notifier.ts:9` `larkBotInfo`；`loops/chat/assistants.ts:139` `startLarkBot`（成员助手各开一个机器人） |
| 配置和安装向导 | `app/setup/channels.ts:7-8` `larkCliInteractive`、`registerLarkBot`；`loops/rules/permissions.ts:39,94` `larkCliState`、`larkScopeLink`；`kernel/identity/visibility.ts:6` `readLarkSecrets`（判断租户是飞书还是 Lark） |
| 进度和思考气泡 | `kernel/agent/jobs.ts:118-121` `startReplyProgress`、`finishCot`、`showThinking`；`loops/coding/code.ts:116` `startCodeProgress` |
| 访客 | `kernel/agent/session/turn-others.ts:9`、`loops/chat/front-desk.ts:9` `guestSpaces`；`loops/situations/chat.ts:24` `takeSituationGuestAsk`；`kernel/agent/jobs.ts:641` 登记 `guest` 运行 |
| 关注和群聊采集 | `loops/intake/listen-first-look.ts:121` `prefilterBatch`；`loops/intake/listen-triage.ts:168` `watchBatchLimit`；`loops/chat/commands.ts:299` `watchChat`、`unwatchChat`；`loops/rules/actions.ts:247` `captureChatNow` |
| 其它 | `kernel/agent/session/sessions.ts:49` `larkScope`、`groupReplyNote`；`kernel/agent/jobs.ts:58` 为副作用引入 `lark-mentions.ts`（登记“有人找你”的飞书渠道）；`src/main.ts:344` `pollOwnerCommands` |

#### 1.3 清单之外的耦合

这些不经 `import` 进飞书适配，`channelImports` 数不到，但场景 A 同样要处理。

| 形式 | 规模 | 例子 |
| --- | --- | --- |
| 直接写 SQL 读写 `lark_*` 表 | 82 个渠道外文件（采集 9、材料 8、规则 6、跟进 6、流程 6、对话 6、运行时 5……） | `lark_messages` 出现 118 次、`lark_people` 35 次、`lark_cursors` 30 次；`kernel/agent/jobs.ts` 约 512 行查 `lark_sent` 判断这次运行发没发过消息 |
| 读 `app.config.lark` | 43 个文件 85 处（适配之外） | `loops/chat/assistants.ts` 13 处、`app/setup/channels.ts` 10 处、`kernel/identity/capture-space.ts` 读 `lark.capture.space` |
| `larkOpenIdOf`（`core/users.ts` 约 241 行） | 21 处 | 业务代码拿它找某个成员的飞书私聊 |
| 内核类型里的飞书字段 | 38 个内核文件出现 `lark*` 标识符 | `Notification.larkMessageId`、`larkConversationId`、`larkBot`（`kernel/asks/notify.ts` 约 112–121 行）；`Inbound.larkSenderId`（`kernel/agent/session/inbox.ts` 约 40 行）；`replyAddress` 写 `larkReplyTo`、`larkInThread`（约 366 行）；`answerAsk` 查 `context.larkApprover`（`kernel/asks/asks.ts` 约 511 行）；`larkAppLink`（约 310 行） |
| 按渠道名写死 | 31 处 `channel === "lark"` 或 `startsWith("lark:")` | `core/users.ts` 的 `configuredOwner`（约 192–202 行）对 `lark`、`telegram`、`onebot` 各写一行；`kernel/asks/asks.ts` 约 740 行按飞书决定建议卡的等待时间 |
| 内核里的飞书常量 | `kernel/identity/features.ts` 约 12–90 行 | `LARK_*` 权限名、`larkDomainFeature`；`connections/connect-wait.ts` 默认 provider 是 `"lark"`（约 25、53 行） |

**反方向也有**：飞书适配引入环节 70 处、引入 context 34 处（`scripts/structure-layers-baseline.json`：`adapters:channels/lark>loops:rules` 22、`>loops:intake` 15、`>loops:mentions` 8、`>loops:chat` 7、`>loops:situations` 6、`>loops:coding`、`improve`、`supervise` 各 4；`>context:sources` 23）。集中在 `bot/lark-actions.ts`（卡片回调分派到十个环节）、`bot/lark-bot.ts`（引入 `loops/rules/store.ts` 的 `claimedByRule`、`markAddressed`，`loops/chat/commands.ts` 的 `parseCommand`）、`lark-personal.ts`、`docs/lark-doc-events.ts`、`meetings/join.ts`（直接调 `loops/rules/engine.ts` 的 `dispatchRuleEvent(s)`）。

### 2. 宿主现在对渠道的全部要求

从调用方反推。“通用”指任何聊天渠道都该有，“飞书特有”指只有飞书有、或只有飞书的身份规则允许。

#### 2.1 内核已经抽出来的部分

| 要求 | 现在的接口（文件:大致行） | 谁实现 | 通用 / 飞书特有 |
| --- | --- | --- | --- |
| 收一条消息进会话、拿到回答 | `kernel/channels/common.ts:16` `answerFromChannel`（命令、合并、等回答、引用改写、失败话术 `failureReply`） | 飞书、Telegram、OneBot、插件渠道 | 通用 |
| 往一个会话补发（交办做完、提醒） | `kernel/agent/session/inbox.ts:378` `registerThreadSender`，`deliverToThread` 约 388 行，重启后补发 `flushRecoveredReplies` 约 422 行 | 同上 | 通用 |
| 通知推送 | `kernel/asks/notify.ts:166` `addNotificationSink`，`setPushChannel` 约 157 行；`replaces` 表示改已发的卡 | 飞书（`bot/notifications.ts` 的 `larkNotificationOutlet`）、Telegram、OneBot、插件渠道、进程插件出口 | 通用；改卡是可选能力 |
| 提问卡 | `kernel/asks/asks.ts:167` `addAskSink`（`show` / `revised` / `closed`）；没人画时退成带编号的文本或网页通知（约 286–297 行，`askText` 约 329 行） | 只有飞书（`cards/lark-asks.ts:418`） | 通用；表单、改卡是可选能力 |
| 展示块（`show`） | `kernel/asks/asks.ts:355` `addViewSink` | 只有飞书（`lark-asks.ts:412`） | 通用，退成 `viewText` |
| 认人 | `core/users.ts:205` `resolveIdentity`（先看配置里的主人，再查 `identities`），`registerChannelOwner` 约 187 行 | 全部 | 通用；主人的配置项按渠道名写死 |
| 回复认领 | `kernel/channels/reply-claims.ts` 扩展点 `replyClaims` | 飞书调，设计模块登记 | 通用（“回复某条消息”） |
| 通知闸门 | `kernel/asks/notify.ts:49` `registerNotificationGate` / `channelAllows` | **没有人登记，也没有人调**（死代码） | — |

#### 2.2 各处调用方要的

| 调用方 | 用到的能力 | 现在怎么做 | 通用 / 飞书特有 |
| --- | --- | --- | --- |
| `kernel/asks/`（提问、审批、通知） | 画提问卡并收回答；改已发的卡；按收件人找私聊；本人读没读、点没点表情（`notify-gate.ts`、`notify-read.ts`）；表单链接在飞书侧栏打开（`larkAppLink`）；只有用飞书身份的成员能批（`larkApprover`） | 提问和通知走 sink；已读和表情直接引入 `lark-read.ts`、`lark-feedback.ts` 并调 `larkCli` | 卡片、改卡、私聊、已读、表情是通用能力（有的渠道没有）；侧栏 AppLink、`larkApprover` 飞书特有 |
| `kernel/agent/session/` | 会话按渠道发回；这一轮能往哪些群发（`larkScope`）；群聊提示词（`groupReplyNote`）；这轮看的是哪些消息（`lookedAbout`）；访客可读空间（`turn-others.ts` 的 `guestSpaces`） | 直接引入 `adapters/channels/lark/session.ts` | 发送范围、群聊提示是通用要求，内容飞书特有；访客飞书特有 |
| `kernel/agent/jobs.ts` | 回复进度卡、思考气泡（`startReplyProgress`、`showThinking`、`finishCot`、`endCot`）；规则运行回到触发消息（`sendLark`）；四种飞书运行 | 直接引入 | 进度消息通用（能改消息的渠道）；气泡样式飞书特有 |
| `loops/mentions/`（有人找你、代回） | 消息、已读、是否被别处接走、上下文、怎么回复对方 | **已有自己的渠道接口** `MentionChannel`（`loops/mentions/channel.ts:63`），飞书在 `messages/lark-mentions.ts:181` 登记；但回复的实现 `mention-reply.ts`（409 行）放在环节里，直接拼飞书卡、调 `larkCli --as user` | 接口是通用的；“以本人身份带署名回复”“建三人群”飞书特有 |
| `loops/rules/` | 消息、建群、会议、文档变更触发；动作“拉机器人进群”“转发到”“采集”“会议机器人”；读话题上下文；认本人；脚本卡和探针卡 | 直接引入 11 个文件；触发由飞书适配反向调 `dispatchRuleEvent(s)` | 消息触发、转发、上下文是通用要求；建群、拉机器人、会议、文档事件飞书特有 |
| `loops/situations/` | 升级时发消息并 @ 人；群里真人提问交给跟进；访客额度；读群信息 | 直接引入 4 个文件 | 发消息、@ 人通用；访客飞书特有 |
| `loops/intake/`（关注） | 群名、群上下文、预筛批次、成员是否在群；会议的入会卡和代答卡；试运行的简报和草稿卡 | 直接引入 7 个文件 | 群信息、批次通用；会议飞书特有 |
| `context/items/` | 事项通知卡、每天的卡、流程进度卡 | `item-notification.ts` 自己拼飞书卡，由飞书适配调用 | 内容通用，卡片版式飞书特有 |
| `loops/coding/` | 编码进度卡；评审卡、确认推送卡 | 进度卡直接引入 `lark-code-progress.ts`；评审和确认推送已经走 `asks`（`handler`） | 进度卡飞书特有；评审卡通用 |
| `loops/supervise/` | 长任务卡（暂停、继续、结束） | 自己拼卡、记交互 | 内容通用，版式飞书特有 |
| `kernel/agent/commands/` | 命令审批卡（发给审批人）；沙箱里挂 lark-cli；lark-cli 登录失效时提示重登 | 已有 ask，另拼一张飞书卡并记 `command-gate` 交互；`lark-asks.ts:239,422` 对这个 handler 特判跳过 | 审批通用；“本次运行一律批准”的卡面飞书特有 |

#### 2.3 飞书自己的卡片交互：18 种 `purpose`

`messages/lark-send.ts:718` 的 `Interaction` 记在 `card_interactions` 表。`ask` 这一种是内核提问的卡；其余 17 种是业务直接发的卡，回调由 `bot/lark-actions.ts` 按 `purpose` 分派（约 164–531 行）。

| purpose | 发卡的地方 | 回调落到 |
| --- | --- | --- |
| `ask` | `cards/lark-asks.ts` | 内核 `answerAsk` |
| `supervisor` | `loops/supervise/supervisor-report.ts` | `loops/supervise/long-tasks.ts`、`supervisor-report.ts`、`loops/chat/commands.ts` |
| `command-gate` | `kernel/agent/commands/command-gate.ts` | 同文件 `decideCommandCard` |
| `rule-script` | `loops/rules/script.ts` | 同文件 `decideScript` |
| `probe-proposal` | `loops/rules/probes/probes.ts` | 同文件 `decideProposal` |
| `first-look` | `loops/rules/listen/first-look.ts` | 同文件 `decideCard` |
| `mention-reply`、`mention-reply-rest` | `loops/mentions/mention-reply.ts` | 同文件 `decideMentionReply`、`keepDrafting` |
| `watch-brief`、`watch-draft`、`watch-promote` | `loops/intake/watch-trial.ts` | 同文件 `decideBrief` 等 |
| `listen-meeting` | `loops/intake/listen-meetings.ts` | 同文件 `decideListenMeeting` |
| `meeting-answer` | `loops/intake/meeting-answers.ts` | 同文件 `decideMeetingAnswer` |
| `meeting-join` | `lark-meetings.ts` | 同文件 `decideMeetingJoin` |
| `guest-approval` | `bot/lark-guest.ts` | 同文件 `decideGuest` |
| `draft` | 对话里的草稿卡 | `loops/situations/chat.ts`、`marks.ts`、`loops/intake/listen.ts` |
| `agent` | 通知卡上的按钮 | `context/items/*`、`loops/improve/replay.ts`、`loops/supervise/long-task-card.ts`、`context/items/notice-actions.ts` |
| `model` | `bot/lark-model-card.ts` | 同文件 `applyModelCard` |

`allowed` 记的是飞书 open_id（谁能点），和内核提问的 `answerPolicy`（用户 id，`kernel/asks/recipients.ts`）是两套。

### 3. 飞书适配内部

`src/adapters/channels/lark/` 共 81 个 `.ts`、21,043 行，另有 `roles/kb-scout.md`（任务书说的 82 个文件含这份角色说明）。

| 目录 | 文件 | 归哪一份 | 说明 |
| --- | ---: | --- | --- |
| `bot/` | 14 | 渠道 | 机器人收发、卡片回调、多机器人（`lark-bots.ts`）、访客（`lark-guest.ts`）、私聊指令（`lark-commands.ts`）、消息快捷操作（`lark-message-action.ts`） |
| `cards/` | 9 | 渠道 | 提问卡、通知卡、进度卡、思考气泡、表情反馈、`lark-ui.ts`（展示块画成卡片） |
| `messages/` | 7 | 渠道 + 平台 | `lark-send.ts`（发送、卡片构建、交互记录）是渠道；`lark-messages.ts`（存消息、写群聊材料）、`lark-chat-roll.ts`、`lark-history.ts` 是平台；`lark-watch.ts` 是关注（采集） |
| `docs/` | 13 | 平台 | 文档、知识库爬取、文档事件订阅、附件解析；`lark-doc-write.ts`、`lark-doc-approval.ts` 是以连接身份写文档（身份 + 平台） |
| `knowledge/` | 3 | 平台 | 知识库归属、读取、失败记录 |
| `doc-events/` | 2 | 平台 | 多维表格和表格的变更比对 |
| `meetings/` + `lark-meetings.ts` | 3 + 1 | 平台 + 渠道 | 读入会和会中事件、转写是平台；机器人入会、会中发言是渠道扩展 |
| `personal/` + `lark-personal.ts` | 2 + 1 | 平台 + 身份 | 以本人身份（lark-cli）采集会话；`ownerOpenId` 是认人 |
| `lark-member-capture.ts` | 1 | 平台 + 身份 | 成员用自己的连接采集 |
| `identity/` | 7 | 身份 + 渠道 | `lark-auth.ts`（lark-cli 登录）、`lark-ai-login.ts`、`lark-credential-confirm.ts` 是身份；`lark-people.ts`（@ 人、认人）、`lark-identity.ts`、`lark-sender.ts` 是渠道的认人；`lark-invite.ts`（拉人建群）是渠道扩展 |
| `auth/` | 3 | 身份 | `lark.ts` 登录方式、`lark-user.ts`（`asLarkUser`、`asRuleLarkUser`）、`lark-readers-sync.ts`（谁能看哪些材料，属平台） |
| `tools/` | 6 | 三份都有 | `delivery.ts`（发消息、表情）、`invites.ts`、`history.ts` 是渠道；`documents.ts` 是身份 + 平台；`knowledge.ts`、`administration.ts` 是平台 |
| `http/` | 1 | 平台 | `capture.ts` 采集设置的接口 |
| 根目录其余 | 8 | 混合 | `lark-cli.ts`、`lark-cli-path.ts`、`lark-cli-tools.ts`（`lark_read` / `lark_write`）是身份；`lark-setup.ts` 是配置；`bot-context.ts` 是渠道；`session.ts` 是渠道给会话的接口；`lark-read.ts`（已读）、`board-lark-read.ts` 是渠道 |

**跨两份的文件**：`messages/lark-messages.ts`（存消息给渠道用，又写群聊材料）、`lark-personal.ts`（采集 + 认人）、`lark-meetings.ts`、`identity/lark-invite.ts`（机器人身份拉人，拉不进再用本人身份）、`tools/documents.ts`。

**工具和分组的登记**

- 全部 `lark_*` 工具用内核的 `def`（`kernel/tools/registry.ts`）登记，不随模块开关。登记函数一半在 `adapters/channels/lark/tools/`，一半在 `src/app/tools/lark.ts`；`src/app/agent-tools.ts:37-41,149-160` 按顺序调。
- 分组写在 `src/agents/tool-help.ts:92-95`：`lark-msg`（10 个，含 `reply_to_asker`）、`lark-docs`（6 个）、`lark-owner`（`lark_read`、`lark_write`、`lark_invite`）、`lark-capture`（8 个）；`lark_wiki_crawl` 在 `collect` 组；`lark_send` 在 `CORE_TOOLS`（第 20 行）。
- 说明页是 `skills/omem/references/lark.md`（四组共用）。

### 4. 已有的接口到了哪一步

| 接口 | 位置 | 能做什么 | 飞书走没走 |
| --- | --- | --- | --- |
| 插件渠道 | `kernel/modules/plugins/catalog/channels.ts` 的 `registerPluginChannel`；类型 `PluginChannel`（`kernel/modules/plugins/types.ts:22`） | 发文本到 `{chatId, topicId}`、按 `maxLength` 切分、收文本、绑主人；宿主替它接会话补发、通知、认人 | 没走。Telegram、OneBot 也没走，各自把同样的四处接一遍 |
| 进程插件的通知出口 | `Notifier`（`packages/plugin-sdk/server.ts:141`），宿主在 `kernel/modules/plugins/services/notifier.ts` 的 `startNotifierOutlets` | 通知、改通知、提问（选项、表单字段、审批、过期时间）、撤回；回答经 `answerAsk(OutletAnswer)`；有可靠投递队列 `outlet_deliveries` 和重试 | 没走。它是“提问卡契约”的现成雏形，但只管单向投递，不管会话 |
| 平台包 | `kernel/modules/plugins/catalog/platforms.ts` 的 `registerPlatform` | 读取器（平台上的一样东西 → 一份材料）、盯更新、功能和权限、可共享 | 没走。飞书文档、知识库、妙记各自在 `docs/`、`knowledge/`、`meetings/` 读，`context/sources/import.ts:343` 直接引入 `importLarkDocument` |
| 连接 | `kernel/identity/connections/`：`registerLoginProvider`（`providers.ts:106`）、`connections.ts`、`connect-wait.ts`、`connection-sharing.ts` | 登录、增量授权、续期、共享（`shareable`） | 部分走。成员的飞书登录和连接走它（`auth/lark.ts` 登记，`login.ts:12` 以副作用引入）；本人的飞书走 lark-cli，不在连接里（`connect-wait.ts` 约 100 行：“The owner's Feishu goes through lark-cli”）；飞书连接不能共享（`connection-sharing.ts` 约 16 行） |
| 环节自带的渠道接口 | `loops/mentions/channel.ts` 的 `MentionChannel` | “有人找你”要渠道提供的全部：消息、已读、上下文、回复方式 | 飞书实现了，但回复的实现留在环节里 |

### 5. `AGENTS.md`“渠道”一节的规则对到代码

内核已经有“以某人的身份做事要他本人同意”的表达：`kernel/identity/decisions.ts:11` 的 `{ action: "identity.use"; ownerId }`，`decisionMakers` 对带 `ownerId` 的决定不落到管理员（约 22–35 行）。下表是飞书那一长串例外现在落在哪里。

| 规则 | 代码位置 | 现在在哪一层 |
| --- | --- | --- |
| 规则“拉机器人进群”“转发到”以本人身份拉 omem 机器人 | `identity/lark-invite.ts:542` `inviteOwnBot`；调用方 `loops/rules/actions.ts:234`、`loops/rules/forward.ts:48` | 实现在适配，触发在环节 |
| “转发到”目标是私聊时以本人身份建三人群，只建一次 | `loops/rules/forward.ts:50-62` 直接 `larkCli(["im","+chat-create","--as","user",…])`，记在 `kv` 的 `groupKey` | **在环节里** |
| 消息快捷操作“当前群聊”用提交人身份拉机器人 | `bot/lark-message-action.ts:420-427`（`asLarkUser` + `inviteOwnBot`，审计 `lark.invite-own-bot`） | 适配 |
| `lark_invite`：有人的调用由本人在卡片上批，成员提出的同样发给本人；只拉机器人时默认直接执行 | `tools/invites.ts`、`app/tools/lark.ts:521`、`identity/lark-invite.ts:287` `runInvites`（审计 `lark.invite`） | 适配 + 组装 |
| 借凭据时 `credentials.confirm.inviteAsOwner` 以本人身份邀请持有人 | `identity/lark-credential-confirm.ts:61,86` | 适配 |
| 有人找你：群里拉机器人回、私聊建群或带署名回；草稿 / 自动档 | `loops/mentions/mention-reply.ts:316-327`（`larkCli --as user`，审计 `lark.mention-reply`）、`reply-ladder.ts`；飞书侧接口 `messages/lark-mentions.ts` | **以本人身份发消息的代码在环节里** |
| `/ai`、`/ai拉群` 私聊指令 | `bot/lark-commands.ts:161-179`（审计 `lark.command-reply`） | 适配 |
| 经豆包发送（`signedVia: doubao`） | `adapters/backends/doubao/doubao-send.ts`（审计 `lark.doubao-send.test`），读私聊核对时引入 `lark-personal.ts` | 另一个适配，跨适配引入 |
| `lark_doc_*`：本人的文档；同事请改他的文档用机器人身份，经授权链接加协作者 | `tools/documents.ts:65` `ownerDocGate`、`docs/lark-doc-write.ts`；`kernel/identity/connections/grants.ts`（`guestUserId = lark:<open_id>`） | 适配 + **内核**（grants.ts 是飞书专用） |
| `lark_write` 只放行 lark-cli 标为 write 的，high-risk-write 一律不执行；`lark_read` 只读 | `lark-cli-tools.ts:39` `riskOf`、`:162` `checkWrite`、`:183` `larkWrite` | 适配 |
| 会议：以本人身份只读事件，入会和发言用机器人 | `lark-meetings.ts`、`meetings/join.ts` | 适配 |
| `act_as(user)` 换成已同意的成员，用他的飞书连接；写其他文件发卡给成员 | `loops/rules/tools/manage.ts`（`act_as`）、`loops/rules/acting.ts`、`auth/lark-user.ts:43` `asRuleLarkUser`、`app/tools/lark.ts:747`（审计 `lark.run-as.write`） | 环节 + 适配 + 组装 |
| 持续跟进“为成员做” | `loops/situations/settings.ts:151` `situationMember` | 环节 |
| 只有用飞书身份的成员能批 | `kernel/asks/asks.ts:511` `context.larkApprover` | **内核** |
| 访客模式、本人在群时交给主助手 | `bot/lark-guest.ts`；`gatekeeper`、`guest` 角色在 `loops/chat/roles/`；运行准备读 `guestTurn`（`kernel/agent/run/runner.ts:123`） | 适配 + 环节 + 内核 |
| 有人 @ 机器人时规则让开 | `loops/rules/store.ts:319` `markAddressed`，由 `bot/lark-bot.ts` 调 | 环节，适配反向调 |
| `claimChat` 的持续跟进绑定群 | `loops/situations/chat.ts:16`（查 `knobs.claimChat`） | 环节 |

要从环节搬回飞书适配的有三处：`forward.ts` 的建群、`mention-reply.ts` 的带署名回复、它们的审计。内核里的 `larkApprover`、`grants.ts` 要换成通用的“身份主人”表达。

### 6. Telegram 的能力对照

按公开的 Bot API 文档（`core.telegram.org/bots/api`，页面版本 10.5，2026-11-22）。现在的实现 `adapters/channels/telegram/telegram.ts`（91 行）只用了 `getMe`、`getUpdates`（只收 `message`）、`sendMessage`（纯文本，按 3,900 字切）、`sendChatAction`。

| 能力 | Bot API | 对上契约的哪一项 | 现状 |
| --- | --- | --- | --- |
| 发文本 | `sendMessage`，正文 1–4,096 字；`parse_mode` 支持 HTML、MarkdownV2 | `send`（必需） | 已有，未用格式 |
| 内联按钮和回答 | `InlineKeyboardMarkup`；按下后来 `callback_query` 更新，必须调 `answerCallbackQuery`；`callback_data` 1–64 字节 | `ask.show` 加选项按钮、回答经 `answerAsk` | 没做。提问 id 约 20 字节，`a:<id>:<序号>` 放得下 |
| 表单 | 没有原生表单 | 退成网页链接（`askText` 已带 `uiLink`） | — |
| 改消息 | `editMessageText`、`editMessageReplyMarkup`；文档对机器人改自己的消息没写时限（只对商业账号代发的写了 48 小时） | `edit`、提问卡的 `revised` / `closed`、通知的 `replaces` | 没做 |
| 话题 | `message_thread_id` 只用于论坛超级群和开了话题模式的机器人私聊；`createForumTopic` 要管理员的 `can_manage_topics` | 会话地址的 `topicId`；`openTopic` 可选 | 收发已带 `message_thread_id`；`is_topic_message` 字段这次没核对文档 |
| 文件、图片 | 上传照片 10 MB、其他 50 MB；`getFile` 下载上限 20 MB | `upload` | 没做 |
| 表情回应 | `setMessageReaction`，机器人每条最多一个；收 `message_reaction` 要机器人是管理员，且在 `allowed_updates` 里显式写上 | `react`；反馈读取 `feedback` | 没做 |
| 群成员 | 没有列全体成员的方法；`getChatMember` 对别人只在机器人是管理员时保证可用；另有 `getChatAdministrators`、`getChatMemberCount` | `members` 不提供；“某人在不在群”可选 | — |
| 读历史 | 没有通用的读历史方法 | `history` 不提供 | — |
| 建群、拉人 | 文档没写机器人能建群或拉人；`createChatInviteLink` 要管理员 | 不提供 | — |
| 给没聊过的人发私信 | 文档没写；10.5 新增 `t.me/botinvite/<机器人>` 邀请链接，被邀请的人可以收到 | `direct` 只对说过话的人可用 | 没确认能不能主动发 |
| @ 没有用户名的人 | `tg://user?id=<id>` 只在内联链接或按钮里有效，只保证对私聊过机器人的人有效 | `send` 时由渠道处理 @ | 没做 |
| 进度 | `sendChatAction`（正在输入）加改消息 | `progress` | 只发了“正在输入” |
| 已读 | 没有 | `receipts` 不提供 | — |

### 7. 配置和启动

**配置**：`lark.*` 在核心配置 `src/kernel/config/channels.ts` 第 21–276 行，约 255 行、14 个顶层键：`enabled`（缺省 `false`，只管机器人）、`appId`、`appSecretEnv`、`webApp`、`ownerOpenId`、`defaultSpace`、`bots`、`botRelay`、`watchPrefilter`、`capture`、`guests`、`commands`、`invite`、`knowledge`。飞书相关的还有 `mentions.reply.lark`、`credentials.confirm.inviteAsOwner`、`feedback` 的表情。设置分区在 `kernel/identity/settings-sections.ts:33-34,60-62`；接口规则在 `kernel/identity/routes.ts` 有 10 行提到 `/api/lark`（约 284、336–337 行等），`routes/knowledge.ts` 有 4 条。

**启动时无条件做的**（`src/main.ts`）

| 位置 | 做什么 | `lark.enabled=false` 时 |
| --- | --- | --- |
| 约 85–139 行 | 登记 6 种飞书定时：`lark-curate`、`lark-readers`、`lark-poll`、`lark-docs-watch`、`lark-kb-discover`、`lark-kb-read` | 照样登记；`kernel/runs/scheduler.ts:51-61` 的 `DEFAULTS` 里 `lark-docs-watch`、`lark-readers`、`lark-kb-discover`、`lark-kb-read` 缺省开着，到点各自判断没配置就返回 |
| 约 149 行 | `migrateMissingDocReaders` | 照跑 |
| 约 341–399 行 | 每分钟 `pollOwnerCommands`（先查 `lark.commands.enabled`）、`pollRuleDocs`、每 15 秒 `tickMeetings`；启动时 `cleanUpLarkIds`、`resumeRefresh`、`startChatRollMigration`、`resumeCrawls`、`backfillFailures`；每分钟按 `lark.knowledge.readMode` 判断 `tickKnowledgePace` | 照跑，各自没事可做 |
| 约 473 行 | `watchOwnerLogin`（lark-cli 登录失效时发重登链接） | 照登记 |
| 约 475–484 行 | `startLarkBot`、`startLarkBots` | 不跑 |

**不经启动、一引入就生效的**

- `kernel/agent/jobs.ts:36,58` 静态引入 `lark-knowledge.ts`（登记 `kb-scout` 处理）和 `lark-mentions.ts`（登记 `MentionChannel`）。
- `kernel/identity/login/login.ts:12` 以副作用引入 `auth/lark.ts`，飞书登录方式总在；`connections/providers.ts` 约 129 行可连接的平台总把 `"lark"` 排第一。
- `src/app/agent-tools.ts` 登记全部 `lark_*` 工具；`src/app/http/server.ts:56,235-293` 挂飞书的四组路由；`src/cli-main.ts:14,53` 挂 `omem lark`；`kernel/agent/role-catalog.ts:54` 登记 `kb-scout` 角色。
- `core/users.ts` 的 `configuredOwner`、`kernel/identity/capture-space.ts`、`kernel/asks/asks.ts` 的 `larkAppLink` 在调用时读 `app.config.lark`。

**飞书不配时能不能用**：能启动。测试库就是这样跑的，`lark.enabled` 缺省关，各定时和轮询遇到没有 `appId` 或 lark-cli 没登录就返回。提问没有飞书 sink 时退成会话里的文本或网页通知。`lark_*` 工具照样出现在工具表里，调用时报错（逐个工具的报错这次没跑）。

**离场景 A 还差的**

| 要求 | 差什么 |
| --- | --- |
| 飞书模块关着时不注册任何东西 | 飞书还不是模块：工具、分组、路由、命令行、角色、定时、运行种类、`MentionChannel`、登录方式都由核心直接登记 |
| 启动不读飞书配置 | `lark.*` 在核心配置结构里，`loadConfig` 总会解析出缺省值；43 个渠道外文件在调用时读它 |
| 导航只剩开着的 | 网页里 `sources`、`intake`、`rules`、`members`、`insights`、`profiles` 的前端库都提到飞书，哪些页面和设置卡要按 `modulesOff` 收起，这次没逐个看 |
| Telegram 能用提问卡 | 提问只有飞书 sink，Telegram 只能拿到带编号的文本 |
| 通知发到 Telegram 的成员 | 已经可以：`identitiesOf(…).find(i => i.channel === "telegram")`（`telegram.ts:32`），本人走 `telegram.ownerChatId` |
