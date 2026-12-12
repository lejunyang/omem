# 渠道：接缝清单、契约草案和拆分计划（重构第 5 期的设计准备）

这份文档给第 5 期（[restructure.md](../restructure.md) 第 8 节、第 11 节）拆交办用。第一部分盘清飞书现在怎么渗进渠道之外的代码；第二部分给渠道契约和“飞书拆三份”的草案；第三部分拆成交办；第四部分列没确认的地方和对方案的修改建议。

- **依据**：2026-12-13 的 `docs/restructure-channels` 分支（基于 `6cf32fab8`）。行号是大致位置，函数名和常量名照实写。
- **清单口径**：“渠道之外的直接引入”按 `scripts/structure-inventory.ts` 的 `importsChannel`（相对路径落在 `src/adapters/channels/` 下，静态和动态 `import` 都算），基线在 `scripts/structure-baseline.json` 的 `channelImports`，共 64 个文件。
- **验收场景 A**：只开网页和 Telegram、不开飞书也能用；飞书模块关着时不注册任何东西、启动不读飞书配置。场景 C：全开时行为和今天一样。

**结论先说**

- 宿主对渠道的要求大半已经有了接口，只是散在五处：`registerThreadSender`（发回会话）、`addNotificationSink`（通知）、`addAskSink` / `addViewSink`（提问卡和展示块）、`registerChannelOwner` + `resolveIdentity`（认人）、`answerFromChannel`（收消息进会话）。插件渠道、Telegram、OneBot 各自把这几处重新接一遍。契约要做的是把这五处收成一个“渠道实例”，并补上能力声明。
- 飞书渗进业务层的主体是**飞书自己的卡片交互**：`card_interactions` 表加 18 种 `purpose`，业务代码自己拼飞书卡片、自己记交互，回调再由 `lark-actions.ts` 反向引入十来个环节去处理。“发或改卡片”“收卡片回答”两类的大半是它。替换办法是改成内核的提问（`asks`）加飞书的渲染扩展，不能机械替换。
- 渠道清单只数到 64 个文件。另有 43 个渠道外文件读 `app.config.lark`、21 处调 `larkOpenIdOf`，场景 A 同样要清；82 个渠道外文件直接写 SQL 读 `lark_*` 表，飞书关着时这些表是空的，第 5 期不处理（第四部分）。

## 第一部分：现状

### 1. 渠道之外的 64 个直接引入

#### 1.1 逐文件：引入了什么、做哪类事、归哪一批

一个文件一行，按引入方模块分组。

- **符号**：按被引入的文件分组，路径相对 `src/adapters/channels/lark/`（`../telegram/`、`../onebot/` 相对 `src/adapters/channels/`）。“（动态）”是 `import()`，“（含动态）”是静态和动态都有。动态引入的符号按三种写法解析：解构（`const { a } = await import(…)`）、同一个块里对模块对象取属性（`const m = await import(…); m.a`）、`.then((m) => m.a)`。三处是把 `() => import(…)` 当参数传出去的，按接收方实际取的符号手工补：`kernel/agent/jobs.ts` 的 `lark-guest.ts`（`ingest` 里取 `ownerInChatKnown`）和 `lark-asks.ts`（`heartbeat` 里取 `releaseDeferredAsks`），`loops/intake/meeting-answers.ts` 的 `meetings()`。
- **类别**：由符号机械归类，规则写在表后。一个文件可以有几类。
- **批次**：第三部分的交办。`jobs.ts` 先由 M2 搬走运行登记和两处静态引入，剩下的归 B5。

| # | 文件 | 直接引入的飞书符号（按被引入的文件） | 类别 | 批次 |
| ---: | --- | --- | --- | --- |
| 1 | `loops/rules/actions.ts` | `messages/lark-watch.ts`（动态）：inviteOwnBot、watchChat；`lark-personal.ts`（动态）：captureChatNow；`lark-meetings.ts`（动态）：meetingAction | 建群、平台、关注 | B1 |
| 2 | `loops/rules/context.ts` | `lark-cli.ts`（动态）：larkCli；`messages/lark-messages.ts`（动态）：flattenReplies、isApp、messageText、parentOf、timeMs；`lark-personal.ts`（动态）：ownerOpenId | 认人、历史 | B3 |
| 3 | `loops/rules/engine.ts` | `docs/lark-doc-events.ts`：linkIsDoc；`lark-cli.ts`（动态）：larkCli；`identity/lark-invite.ts`（动态）：rememberBots；`lark-personal.ts`（动态）：ownerOpenId；`lark-meetings.ts`（动态）：recentMeetingEvents | 认人、群信息、平台、机器人 | B1 |
| 4 | `loops/rules/failure.ts` | `messages/lark-send.ts`：sendLark | 文本 | B3 |
| 5 | `loops/rules/fast.ts` | `messages/lark-messages.ts`：mentionIds、messageText、timeMs、type LarkMessage；`lark-personal.ts`（动态）：fetchMessages、ownerOpenId、capturedRuleMessage | 认人、历史 | B3 |
| 6 | `loops/rules/forward.ts` | `messages/lark-watch.ts`（动态）：inviteOwnBot；`lark-cli.ts`（动态）：larkCli；`messages/lark-send.ts`（动态）：sendLark | 文本、建群 | B1 |
| 7 | `loops/rules/listen/first-look.ts` | `messages/lark-send.ts`（动态）：larkOwnerOpenId、cardText、sendLark、buildCard、recordInteraction、sendEphemeral、getInteraction、closeInteraction、updateLarkCard；`bot/lark-guest.ts`（动态）：ownerInChatKnown | 文本、卡片、卡片回答、认人、群信息 | B2 |
| 8 | `loops/rules/listen/to-listen.ts` | `messages/lark-watch.ts`（动态）：groupName、seedContext | 群信息、关注 | B3 |
| 9 | `loops/rules/permissions.ts` | `lark-cli.ts`（动态）：larkCli；`lark-setup.ts`（动态）：larkCliState、larkScopeLink、larkEventLink、larkAppSecret、larkAppScopes；`identity/lark-auth.ts`（动态）：userScopes、requestUserScopes；`lark-meetings.ts`（动态）：meetingWatchStatus；`bot/lark-bot-check.ts`（动态）：checkLarkBots；`messages/lark-send.ts`（动态）：larkBotInfo；`docs/lark-doc-events.ts`（动态）：subscribeRuleDocs | 平台、身份、机器人、配置 | B1 |
| 10 | `loops/rules/probes/probes.ts` | `messages/lark-send.ts`（动态）：buildCard | 卡片 | B2 |
| 11 | `loops/rules/script.ts` | `messages/lark-send.ts`（含动态）：decidedBlocks、larkOwnerOpenId、buildCard、recordInteraction、sendLark；`identity/lark-people.ts`（动态）：resolveMention | 文本、卡片、卡片回答、认人 | B2 |
| 12 | `kernel/agent/accounts/member-run-ai.ts` | `identity/lark-ai-login.ts`：loginDestination、sendAiLoginCard、sendAiLoginStatus | 卡片、认人 | B4 |
| 13 | `kernel/agent/commands/command-executor.ts` | `lark-cli-path.ts`：larkCliInstallation | 身份 | B4 |
| 14 | `kernel/agent/commands/command-gate.ts` | `messages/lark-send.ts`（含动态）：buildCard、cardText、closeInteraction、larkOwnerOpenId、recordInteraction、sendLark、updateLarkCard、larkPrivateChat；`identity/lark-people.ts`（动态）：resolveMention、applyCardMentions | 文本、卡片、卡片回答、认人 | B4 |
| 15 | `kernel/agent/commands/command-mounts.ts` | `lark-cli-path.ts`：larkCliInstallation | 身份 | B4 |
| 16 | `kernel/agent/commands/command-trouble.ts` | `lark-cli.ts`（动态）：ownerLoginGone | 身份 | B4 |
| 17 | `kernel/agent/credentials/credential-confirm.ts` | `messages/lark-send.ts`：cardText；`identity/lark-credential-confirm.ts`（动态）：credentialChatOf、remindHolderInGroup | 卡片、身份 | B4 |
| 18 | `kernel/agent/jobs.ts` | `docs/lark-knowledge.ts`：readsSince；`messages/lark-mentions.ts`：副作用引入；`docs/lark-resource-parse.ts`（动态）：parseLarkResource；`cards/lark-progress.ts`（动态）：startReplyProgress；`bot-context.ts`（动态）：botOfChannel、withBot；`cards/lark-cot.ts`（动态）：finishCot、endCot；`cards/lark-agent-cot.ts`（动态）：showThinking；`messages/lark-watch.ts`（动态）：prefilterBatch；`messages/lark-send.ts`（动态）：sendLark；`bot/lark-guest.ts`（动态）：ownerInChatKnown、guestRun；`cards/lark-asks.ts`（动态）：releaseDeferredAsks；`lark-personal.ts`（动态）：previewUnsubscribed；`bot/lark-commands.ts`（动态）：commandRun | 文本、卡片、文件、群信息、平台、机器人、进度、访客、关注、其它 | M2 + B5 |
| 19 | `kernel/agent/run/runs.ts` | `bot-context.ts`：withBot | 机器人 | B5 |
| 20 | `kernel/agent/session/sessions.ts` | `session.ts`：larkScope、lookedAbout、groupReplyNote、loadLarkWatch | 关注、其它 | B5 |
| 21 | `kernel/agent/session/turn-others.ts` | `bot/lark-guest.ts`：guestSpaces | 访客 | B5 |
| 22 | `loops/intake/listen-first-look.ts` | `messages/lark-watch.ts`（动态）：prefilterBatch、watchBatchLimit | 关注 | B6 |
| 23 | `loops/intake/listen-http.ts` | `messages/lark-watch.ts`（动态）：groupName、seedContext | 群信息、关注 | B6 |
| 24 | `loops/intake/listen-meetings.ts` | `lark-meetings.ts`（含动态）：type MeetingPlan、meetingRow、findMeetingRow、startListenPlan；`messages/lark-send.ts`（含动态）：type CardBlock、type CardSpec、buildCard、decidedBlocks | 卡片、平台 | B7 |
| 25 | `loops/intake/listen-member.ts` | `messages/lark-send.ts`（动态）：larkClientFor；`messages/lark-watch.ts`（动态）：groupName | 群信息、机器人 | B6 |
| 26 | `loops/intake/listen-triage.ts` | `messages/lark-watch.ts`（动态）：watchBatchLimit | 关注 | B6 |
| 27 | `loops/intake/meeting-answers.ts` | `messages/lark-send.ts`（含动态）：decidedBlocks、type CardBlock、larkOwnerOpenId、sendLark、buildCard、recordInteraction；`lark-meetings.ts`（动态）：meetingLine、meetingLinesText、meetingRow、sendMeetingMessage、sendMeetingReaction、setMeetingAnswers；`bot/lark-guest.ts`（动态）：askAsGuest、waitGuest | 文本、卡片、卡片回答、认人、平台、访客 | B7 |
| 28 | `loops/intake/watch-trial.ts` | `messages/lark-send.ts`（含动态）：type Content、type Delivery、type Interaction、type Target、larkOwnerOpenId、sendEphemeral、sendLark、recordInteraction、buildCard、decidedBlocks、deliverLark；`bot/lark-guest.ts`（动态）：ownerInChat | 文本、卡片、卡片回答、认人、群信息 | B7 |
| 29 | `app/cli/lark.ts` | `docs/lark-docs.ts`（动态）：refreshLarkDocs、ignoreMissingDocs、retryMissingDocs、missingDocs、checkLarkDocs；`lark-personal.ts`（动态）：capturedChats、requestBackfill；`messages/lark-messages.ts`（动态）：fillResources；`lark-setup.ts`（动态）：checkLarkApp、larkAppSecret、larkScopeLink、LARK_BOT_ADDONS、registerLarkBot、saveLarkSecret；`lark-cli.ts`（动态）：larkCliText；`identity/lark-auth.ts`（动态）：cliUser、missingUserScopes、requestUserScopes；`docs/lark-wiki.ts`（动态）：stopCrawl、continueCrawl、startCrawl、listCrawls、crawlLoop、crawlSummary；`docs/lark-knowledge.ts`（动态）：listKnowledgeBases、PRIORITY_LABELS、discoverKnowledgeBases、readKnowledgeDaily、digestPending、retryFailures、listFailures、FAILURE_LABELS、kbAction、STATUS_LABELS | 文件、平台、身份、配置、关注 | M3 |
| 30 | `app/http/lark.ts` | `http/capture.ts`：registerLarkCaptureRoutes；`messages/lark-messages.ts`（动态）：sourceMessages、messageResourceFile；`docs/lark-docs.ts`（动态）：refreshProgress、refreshInBackground；`messages/lark-watch.ts`（动态）：listWatches、unwatchChat；`messages/lark-send.ts`（动态）：larkBotInfo；`cards/lark-feedback.ts`（动态）：feedbackStats；`docs/lark-wiki.ts`（动态）：listCrawls、stopCrawl、continueCrawl、FAILURE_KINDS；`docs/lark-knowledge.ts`（动态）：knowledgeOverview、listKnowledgeBases、knowledgeOrigin、startDiscovery、startReading、directionChanged、digestPending、listFailures、retryFailures、kbAction | 文件、表情、历史、平台、机器人、关注 | M3 |
| 31 | `app/setup/channels.ts` | `lark-cli.ts`：larkCliInteractive、larkCliText、larkCliWithInput、OWNER_LOGIN_DOMAINS；`lark-setup.ts`：checkLarkApp、knownLarkApps、larkAppSecret、larkCliState、registerLarkBot、saveLarkSecret、type LarkAppCredentials、type LarkCliState | 配置 | L1 |
| 32 | `app/tools/lark.ts` | `tools/delivery.ts`：type LarkTargetArgs、larkGuard、larkDelivery、deliveryNote、larkTarget、cardBlock、再导出 registerLarkReactTool、registerRequestCommandApprovalTool；`tools/invites.ts`：INVITE_MAX_CHATS、INVITE_MAX_MEMBERS、memberInvite、inviteHere、normalizedInvites、再导出 registerLarkChatCreateTool；`tools/documents.ts`：ownerOnly、featureGate、larkCommand、commandFeature、ownerDocGate、再导出 registerLarkDocumentTools；`board-lark-read.ts`：requireBoardLarkMessages、boardLarkCommand；`bot-context.ts`：withBot；`auth/lark-user.ts`：asRuleLarkUser、asLarkUser；`lark-cli-tools.ts`（含动态）：commandPath、larkRead、checkWrite、writeTarget、checkTouches、larkWrite；`lark-cli.ts`：larkActor；`tools/knowledge.ts`：再导出 registerLarkKnowledgeTools；`tools/history.ts`：再导出 registerLarkChatHistoryTool；`tools/administration.ts`：再导出 registerLarkAdministrationTools；`bot/lark-guest.ts`（动态）：ownerInChatKnown；`messages/lark-send.ts`（动态）：getInteraction、updateLarkCard、larkPrivateChat、buildCard、sendLark、recordInteraction、deliverLark、uploadLark；`identity/lark-people.ts`（动态）：applyMentions、applyCardMentions、resolveMention、ChatMemberAbsentError；`messages/lark-watch.ts`（动态）：groupName、seedContext；`identity/lark-invite.ts`（动态）：resolveInvites、inviteQuestion、runInvites、describeOutcomes；`messages/lark-message-files.ts`（动态）：messageFile、resourceDownload；`cards/lark-code-progress.ts`（动态）：retryCodeProgress | 文本、卡片、卡片回答、文件、认人、群信息、建群、历史、平台、身份、机器人、进度、关注、其它 | M1 |
| 33 | `main.ts` | `auth/lark-readers-sync.ts`（动态）：syncLarkReaders；`lark-personal.ts`（动态）：pollLark；`lark-member-capture.ts`（动态）：pollMembers；`messages/lark-send.ts`（动态）：larkBotInfo；`docs/lark-doc-events.ts`（动态）：subscribeCapturedDocs、pollRuleDocs；`docs/lark-docs.ts`（动态）：checkInBackground、migrateMissingDocReaders、resumeRefresh；`docs/lark-knowledge.ts`（动态）：discoverKnowledgeBases、knowledgeNightly、backfillFailures、tickKnowledgePace；`bot/lark-commands.ts`（动态）：pollOwnerCommands；`lark-meetings.ts`（动态）：tickMeetings；`messages/lark-messages.ts`（动态）：cleanUpLarkIds；`messages/lark-chat-roll.ts`（动态）：startChatRollMigration；`docs/lark-wiki.ts`（动态）：resumeCrawls；`../telegram/telegram.ts`（动态）：startTelegram；`../onebot/onebot.ts`（动态）：startOneBot；`identity/lark-auth.ts`（动态）：watchOwnerLogin、cliUser；`bot/lark-bot.ts`（动态）：startLarkBot；`bot/lark-bots.ts`（动态）：startLarkBots | 平台、身份、机器人、关注、其它 | M2 |
| 34 | `loops/chat/assistants.ts` | `messages/lark-send.ts`（动态）：larkBotInfo；`lark-setup.ts`（动态）：checkLarkApp、saveLarkSecret、registerLarkBot；`bot/lark-bot.ts`（动态）：startLarkBot | 机器人、配置 | B8 |
| 35 | `loops/chat/commands.ts` | `messages/lark-watch.ts`（动态）：watchChat、unwatchChat；`bot/lark-model-card.ts`（动态）：modelCard | 卡片、关注 | B8 |
| 36 | `loops/chat/front-desk.ts` | `bot/lark-guest.ts`：guestSpaces、emptyGuestSpace | 访客 | B8 |
| 37 | `loops/chat/front-separate.ts` | `bot-context.ts`：botOfChannel、withBot；`bot/lark-bots.ts`：chatContext；`messages/lark-send.ts`：openLarkTopic、sendLark | 文本、话题、群信息、机器人 | B8 |
| 38 | `loops/situations/chat.ts` | `bot/lark-guest.ts`（动态）：takeSituationGuestAsk | 访客 | B9 |
| 39 | `loops/situations/escalations.ts` | `bot-context.ts`：withBot；`messages/lark-send.ts`：botAddFailure、larkClientFor、sendLark；`identity/lark-people.ts`：resolveMention | 文本、认人、建群、机器人 | B9 |
| 40 | `loops/situations/instances.ts` | `bot/lark-guest.ts`（动态）：answersHumanGroupAsk；`bot/lark-bots.ts`（动态）：larkUser | 认人、访客 | B9 |
| 41 | `loops/situations/tools.ts` | `identity/lark-invite.ts`（动态）：readChat | 群信息 | B9 |
| 42 | `context/items/item-notification.ts` | `messages/lark-send.ts`：buildCard、cardText、uploadLark、type CardBlock、type CardButton；`bot-context.ts`：currentBot | 卡片、文件、机器人 | B12 |
| 43 | `context/memory/gaps.ts` | `cards/lark-feedback.ts`：negativeReactions、positiveReactionCount | 表情 | B12 |
| 44 | `context/profiles/profile-jobs.ts` | `cards/lark-feedback.ts`：runReactions、runReactionsText | 表情 | B12 |
| 45 | `context/profiles/profiles.ts` | `cards/lark-feedback.ts`：feedbackStats | 表情 | B12 |
| 46 | `context/sources/import.ts` | `docs/lark-docs.ts`（动态）：importLarkDocument | 平台 | B12 |
| 47 | `context/work/work-state-job.ts` | `messages/lark-messages.ts`：messageText | 历史 | B12 |
| 48 | `kernel/asks/notify-gate.ts` | `lark-read.ts`：readMessageIds；`lark-cli.ts`：larkCli；`cards/lark-feedback.ts`：ownerReactionsSeen；`lark-personal.ts`（动态）：ownerOpenId | 表情、认人、历史 | B13 |
| 49 | `kernel/asks/notify-read.ts` | `lark-read.ts`：readMessageIds；`cards/lark-feedback.ts`：ownerReactionsSeen | 表情、历史 | B13 |
| 50 | `kernel/channels/citations.ts` | `lark-cli.ts`（含动态）：larkActing、larkCli；`messages/lark-messages.ts`（动态）：positionOf | 历史、身份 | B13 |
| 51 | `kernel/identity/http.ts` | `docs/lark-doc-filter.ts`：docCaptureOf、setDocCapture | 平台 | B15 |
| 52 | `kernel/identity/login/login.ts` | `auth/lark.ts`：副作用引入 | 身份 | M3 |
| 53 | `kernel/identity/visibility.ts` | `lark-setup.ts`：readLarkSecrets | 配置 | B13 |
| 54 | `kernel/modules/plugins/services/notifier.ts` | `messages/lark-send.ts`：larkBotInfo | 机器人 | B13 |
| 55 | `kernel/peers/peer-exec.ts` | `docs/lark-docs.ts`（动态）：mediaDownloadState、normalizeDocUrl、refreshInBackground、importLarkDocument、larkDocsStatus、ignoreMissingDocs、retryMissingDocs、missingDocs、checkInBackground；`docs/lark-knowledge.ts`（动态）：readingNow、listKnowledgeBases、knowledgeOverview、startDiscovery、getKb、startReading、digestPending、retryFailures、listFailures、kbActionSchema、kbAction；`cards/lark-feedback.ts`（动态）：reactionEventsQuiet；`lark-cli.ts`（动态）：larkCli；`lark-personal.ts`（动态）：listLarkChats、capturePolicyFor、capturedChats、pollLark、requestBackfill、startBackfill、backfillOverview；`docs/lark-wiki.ts`（动态）：wikiLocation、wikiNode；`messages/lark-send.ts`（动态）：larkClient；`bot/lark-bot-check.ts`（动态）：checkLarkBots、updateLarkBotByScan、rawAppInfo；`docs/lark-doc-events.ts`（动态）：docRef、docSubscriptions、retryFailedSubscriptions、subscribeDoc；`messages/lark-messages.ts`（动态）：fillResourcesStatus、fillResourcesInBackground | 文件、表情、平台、身份、机器人、关注 | M3 |
| 56 | `loops/coding/code.ts` | `cards/lark-code-progress.ts`（动态）：startCodeProgress | 进度 | B11 |
| 57 | `loops/flows/reconcile.ts` | `messages/lark-send.ts`（动态）：larkClientFor、deliverLark | 文本、机器人 | B11 |
| 58 | `loops/mentions/mention-card.ts` | `messages/lark-send.ts`：buildCard、type CardBlock、type CardButton | 卡片 | B10 |
| 59 | `loops/mentions/mention-reply.ts` | `messages/lark-send.ts`（含动态）：type CardBlock、type CardSpec、buildCard、recordInteraction、sendLark、larkOwnerOpenId、decidedBlocks、updateLarkCard、cardText；`lark-cli.ts`（动态）：larkCli；`cards/lark-markdown.ts`（动态）：larkMarkdown | 文本、卡片、卡片回答、认人 | B10 |
| 60 | `loops/supervise/long-task-card.ts` | `messages/lark-send.ts`：buildCard、type CardButton | 卡片 | B11 |
| 61 | `loops/supervise/supervisor-report.ts` | `bot-context.ts`（动态）：botOfChannel、withBot；`messages/lark-send.ts`（动态）：buildCard、sendLark、updateLarkCard、recordInteraction | 文本、卡片、卡片回答、机器人 | B11 |
| 62 | `adapters/backends/doubao/doubao-send.ts` | `messages/lark-messages.ts`：isApp、type LarkMessage；`lark-personal.ts`（动态）：fetchMessages、messageText、timeMs、ownerOpenId；`identity/lark-auth.ts`（动态）：cliUser | 认人、历史、身份 | B14 |
| 63 | `adapters/backends/doubao/doubao.ts` | `lark-setup.ts`（动态）：larkScopeLink、readLarkSecrets、larkAppSecret；`lark-cli.ts`（动态）：larkCli | 配置 | B14 |
| 64 | `adapters/remote/demos.ts` | `messages/lark-watch.ts`（动态）：groupName | 群信息 | B14 |
**符号归类规则**（1.2 节的计数从这里机械算出）

| 类别 | 归进来的符号 |
| --- | --- |
| 文本 | `sendLark`、`deliverLark`、`larkMarkdown`、`lark-send.ts` 的 `Content` / `Delivery` / `Target` 类型；`mention-reply.ts` 里的 `larkCli`（`+messages-send --as user`） |
| 卡片 | `buildCard`、`cardText`、`updateLarkCard`、`decidedBlocks`、`CardBlock` / `CardButton` / `CardSpec`、`cardBlock`、`applyCardMentions`、`sendEphemeral`、`modelCard`、`sendAiLoginCard`、`sendAiLoginStatus`、`remindHolderInGroup`、`releaseDeferredAsks` |
| 卡片回答 | `recordInteraction`、`getInteraction`、`closeInteraction`、`Interaction` 类型 |
| 文件 | `uploadLark`、`messageFile`、`resourceDownload`、`parseLarkResource`、`messageResourceFile`、`fillResources*`、`mediaDownloadState` |
| 表情 | `lark-feedback.ts` 的全部（`negativeReactions`、`runReactions`、`feedbackStats`、`ownerReactionsSeen`、`reactionEventsQuiet` 等） |
| 话题 | `openLarkTopic` |
| 认人 | `ownerOpenId`、`larkOwnerOpenId`、`resolveMention`、`applyMentions`、`larkPrivateChat`、`larkUser`、`loginDestination` |
| 群信息 | `groupName`、`readChat`、`ownerInChat`、`ownerInChatKnown`、`ChatMemberAbsentError`、`chatContext`；`engine.ts` 里的 `larkCli`（`+chat-members-list`） |
| 建群 | `inviteOwnBot`、`lark-invite.ts` 的 `resolveInvites` / `runInvites` 等、`tools/invites.ts` 的全部、`botAddFailure`；`forward.ts` 里的 `larkCli`（`+chat-create --as user`） |
| 历史 | `fetchMessages`、`messageText`、`timeMs`、`flattenReplies`、`parentOf`、`mentionIds`、`isApp`、`LarkMessage` 类型、`readMessageIds`、`positionOf`、`sourceMessages`、`capturedRuleMessage`、`board-lark-read.ts`、`registerLarkChatHistoryTool`；`notify-gate.ts`、`citations.ts`、`rules/context.ts` 里的 `larkCli`（读消息） |
| 平台 | `docs/`、`knowledge/`、`lark-meetings.ts`、`auth/lark-readers-sync.ts` 导出的全部，`docCaptureOf`、`setDocCapture`、`linkIsDoc`；`peer-exec.ts` 里的 `larkCli`（读文档、表格） |
| 身份 | `larkCliInstallation`、`ownerLoginGone`、`auth/lark.ts` 的副作用引入、`lark-auth.ts` 的全部、`asLarkUser`、`asRuleLarkUser`、`larkActor`、`larkActing`、`credentialChatOf`、`lark-cli-tools.ts` 的全部、`tools/documents.ts` 的全部；`peer-exec.ts` 里的 `larkCli`（`auth status`） |
| 机器人 | `withBot`、`botOfChannel`、`currentBot`、`larkBotInfo`、`larkClient`、`larkClientFor`、`startLarkBot(s)`、`lark-bot-check.ts` 的全部、`rememberBots` |
| 配置 | `lark-setup.ts` 的全部、`larkCliInteractive` / `larkCliText` / `larkCliWithInput`、`OWNER_LOGIN_DOMAINS`；`permissions.ts`、`doubao.ts` 里的 `larkCli`（`auth scopes`） |
| 进度 | `startReplyProgress`、`finishCot`、`endCot`、`showThinking`、`startCodeProgress`、`retryCodeProgress` |
| 访客 | `guestSpaces`、`emptyGuestSpace`、`guestRun`、`takeSituationGuestAsk`、`answersHumanGroupAsk`、`askAsGuest`、`waitGuest` |
| 关注 | `lark-watch.ts` 的 `prefilterBatch` / `watchBatchLimit` / `watchChat` / `unwatchChat` / `listWatches` / `seedContext`、`lark-personal.ts` 的采集函数（`pollLark`、`captureChatNow`、`capturedChats`、`requestBackfill`、`previewUnsubscribed` 等）、`pollMembers`、`cleanUpLarkIds`、`startChatRollMigration`、`loadLarkWatch`、`registerLarkCaptureRoutes` |
| 其它 | `lark-mentions.ts` 的副作用引入（登记“有人找你”的飞书渠道）、`commandRun`、`pollOwnerCommands`（私聊指令）、`larkScope`、`groupReplyNote`、`lookedAbout`（会话发送范围）、`tools/delivery.ts` 的辅助函数和再导出、`startTelegram`、`startOneBot` |

#### 1.2 类别 × 引入方模块

从 1.1 节的表按“类别”一列数文件。一个文件可以落在几类里，所以列加起来大于文件数。“组装”是 `src/app/` 四个文件和 `src/main.ts`；“内核其它”是 `kernel/asks`（2）、`kernel/channels`（1）、`kernel/identity`（3）、`kernel/modules`（1）、`kernel/peers`（1）；“其它环节”是 `loops/mentions`（2）、`loops/supervise`（2）、`loops/coding`（1）、`loops/flows`（1）；“适配”是 `adapters/backends/doubao`（2）、`adapters/remote`（1）。

| 类别 | 规则（11） | 运行时（10） | 采集（7） | 组装（5） | 对话（4） | 跟进（4） | context（6） | 内核其它（8） | 其它环节（6） | 适配（3） | 合计 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 发文本（文本） | 4 | 2 | 2 | 1 | 1 | 1 |  |  | 3 |  | 14 |
| 发或改卡片（卡片） | 3 | 4 | 3 | 1 | 1 |  | 1 |  | 4 |  | 17 |
| 收卡片回答（卡片回答） | 2 | 1 | 2 | 1 |  |  |  |  | 2 |  | 8 |
| 文件或图片（文件） |  | 1 |  | 3 |  |  | 1 | 1 |  |  | 6 |
| 表情（表情） |  |  |  | 1 |  |  | 3 | 3 |  |  | 7 |
| 话题（话题） |  |  |  |  | 1 |  |  |  |  |  | 1 |
| 认人（认人） | 5 | 2 | 2 | 1 |  | 2 |  | 1 | 1 | 1 | 15 |
| 群成员或群信息（群信息） | 3 | 1 | 3 | 1 | 1 | 1 |  |  |  | 1 | 11 |
| 拉人建群（建群） | 2 |  |  | 1 |  | 1 |  |  |  |  | 4 |
| 读消息历史和已读（历史） | 2 |  |  | 2 |  |  | 1 | 3 |  | 1 | 9 |
| 平台：文档、知识库、妙记、会议（平台） | 3 | 1 | 2 | 4 |  |  | 1 | 2 |  |  | 13 |
| 身份：登录、连接、lark-cli（身份） | 1 | 4 |  | 3 |  |  |  | 3 |  | 1 | 12 |
| 机器人身份和多机器人（机器人） | 2 | 2 | 1 | 3 | 2 | 1 | 1 | 2 | 2 |  | 16 |
| 配置和安装向导（配置） | 1 |  |  | 2 | 1 |  |  | 1 |  | 1 | 6 |
| 进度消息和思考气泡（进度） |  | 1 |  | 1 |  |  |  |  | 1 |  | 3 |
| 访客（访客） |  | 2 | 1 |  | 1 | 2 |  |  |  |  | 6 |
| 关注和群聊采集（关注） | 2 | 2 | 3 | 4 | 1 |  |  | 1 |  |  | 13 |
| 其它（其它） |  | 2 |  | 2 |  |  |  |  |  |  | 4 |

- **类别最多的三个文件**：`src/app/tools/lark.ts`（760 行，14 类，全部 `lark_*` 工具的登记处）、`src/kernel/agent/jobs.ts`（10 类，登记了 `guest`、`lark-command`、`lark-resource-parse`、`curate` 四种运行，还管回复进度和思考气泡）、`src/app/http/lark.ts` 和 `src/loops/intake/meeting-answers.ts`（各 6 类）。`src/kernel/peers/peer-exec.ts` 引入 41 个符号、5 类，是多设备固定命令清单里的 `lark-*` 命令。
- **按被引入的文件数**：`messages/lark-send.ts` 27 个，`lark-cli.ts` 13 个，`messages/lark-watch.ts` 12 个，`lark-personal.ts` 10 个，`messages/lark-messages.ts`、`bot/lark-guest.ts` 各 9 个，`cards/lark-feedback.ts`、`bot-context.ts` 各 7 个。

#### 1.3 每类的典型调用点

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

#### 1.4 清单之外的耦合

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

## 第二部分：契约草案

### 2.1 要点

- **渠道实例**是一个机器人或一个账号（飞书主机器人、`lark.bots` 里的一个、一个 Telegram 机器人、一个插件渠道）。它的 `id` 就是今天 `conversations.channel` 的值（`lark`、`lark:<bot>`、`telegram`、`onebot`、`<插件>-<id>`），不改数据。
- **会话地址**是实例里的一个群、私聊或话题。业务代码只拿地址和用户 id，不碰飞书的 open_id、chat_id 前缀、`withBot`。
- **契约收的是宿主已有的五处登记**（第一部分 2.1 节表里的 `registerThreadSender`、`addNotificationSink`、`addAskSink`、`addViewSink`、`registerChannelOwner`）。实例登记一次，宿主替它接这五处；旧的登记函数保留给过渡期，最后一波改成内部函数。
- **提问卡传 `Ask`**：内核的 `Ask`（`kernel/asks/asks.ts:27`）已经是“问题、选项、状态、上下文”，表单和展示在 `AskUi`（`kernel/asks/ui-blocks.ts:171`）。契约直接用它，不另造卡片结构。飞书的卡片构建（`CardSpec`、`buildCard`）留在飞书适配里。
- **业务卡片改成提问**：今天 17 种业务直接发的飞书卡改成带 `handler` 的提问；飞书用“按 handler 的渲染器”画出和今天一样的卡，别的渠道用通用画法。
- **能力按需声明**：发文本、认人、找私聊是必需；其余按能力声明，没有时宿主按 2.3 节退化。

### 2.2 类型草案

放在 `src/kernel/channels/contract.ts`（只有类型）和 `registry.ts`（登记和宿主流程）。内核只依赖自己。

```ts
// src/kernel/channels/contract.ts
import type { Ask, ShownView } from "../asks/asks.ts";
import type { Notification, NotifyUrgency } from "../asks/notify.ts";
import type { Thread } from "../agent/session/threads.ts";

/** 会话地址。channel 是渠道实例 id，和 conversations.channel 同值。 */
export type ChatAddress = {
  channel: string;
  chatId: string;
  kind: "p2p" | "group";
  topicId?: string;
  /** 回在这条消息下面（飞书引用回复、Telegram reply_parameters）。 */
  replyTo?: string;
};

/** 渠道发出的一条消息：以后改它、在它下面开话题都用它。 */
export type SentRef = { channel: string; chatId: string; messageId: string; topicId?: string };

/** purpose 由渠道自己记账用（飞书写进 lark_sent），宿主不解释。 */
export type SendMeta = { runId?: string | null; conversationId?: string | null; purpose?: string };

export type ChannelCaps = {
  /** 提问卡：有按钮。forms：能在卡上填表；edit：回答、失效后能改卡。 */
  asks?: { forms: boolean; edit: boolean };
  /** 能改自己发过的消息：进度消息、通知的 replaces。 */
  edit?: boolean;
  topics?: boolean;
  files?: { image: boolean; file: boolean };
  /** send：能给消息加表情；read：能读到某人对消息的表情。 */
  reactions?: { send: boolean; read: boolean };
  /** 能查某人读没读。 */
  readState?: boolean;
  /** 能列群成员。 */
  members?: boolean;
};

export type ChannelInstance = {
  id: string;
  /** 哪一家：lark / telegram / onebot / 插件 id。identities.channel 仍按 id 记。 */
  provider: string;
  label: string;
  /** 单条文本的上限，宿主按它切分（chunkMessage）。 */
  maxLength: number;
  caps: ChannelCaps;
  /** 配置里写的主人在这个渠道上的外部 id。取代 core/users.ts configuredOwner 按渠道名写死的三行。 */
  owner?(): string | undefined;

  // ---- 必需
  /** 发一段 Markdown（含 src:/mem: 引用已由宿主改好）。@名字 由渠道换成真正的 @。 */
  send(to: ChatAddress, markdown: string, meta: SendMeta): Promise<SentRef | null>;
  /** 某个用户在这个渠道的私聊；渠道不认识他就 null。取代 larkOpenIdOf / larkOwnerOpenId 的业务用法。 */
  direct(userId: string): ChatAddress | null;

  // ---- 按 caps 提供
  edit?(ref: SentRef, markdown: string): Promise<void>;
  // asks、notice、view 三项沿用今天 addAskSink、addNotificationSink、addViewSink 的签名，发到哪里由实例自己定：
  // 飞书的路由（别人问的发到他私聊、带文件的审批发到审批人私聊、宿主的决定即使会话在网页也发到飞书、
  // 通知跟着 larkConversationId 进话题、群里只给本人看的提醒、夜间延后）都在 lark-asks.ts 的 targetFor 和
  // bot/notifications.ts 里，宿主不替它挑地址。
  /** 画一个提问。返回 false 表示这次不画，宿主再问下一个实例，都不画就退到文本或通知。 */
  asks?: { show(ask: Ask): Promise<boolean>; revised?(ask: Ask): Promise<void>; closed?(ask: Ask): Promise<void> };
  /**
   * 推一条通知；n.replaces 指向的旧通知，渠道有 edit 就改那条。
   * 不写：注册表用 direct + send 发“标题\n正文”（见下）。false：这个实例不接通知，注册表不替它登记 sink
   * （飞书的额外机器人，和 F1 到 F2 之间仍由旧出口发通知的飞书主实例）。
   */
  notice?: false | ((n: Notification, originalUrgency: NotifyUrgency) => Promise<void>);
  /** 画展示块（show）；返回 false 就退成 viewText。 */
  view?(view: ShownView): Promise<boolean>;
  /** 进度消息：改同一条。没有就只发开始和结果。 */
  progress?(to: ChatAddress, runId: string): { update(markdown: string): Promise<void>; close(ok: boolean): Promise<void> };
  openTopic?(at: SentRef, title: string): Promise<ChatAddress>;
  upload?(to: ChatAddress, file: { path: string; kind: "image" | "file" }, meta: SendMeta): Promise<SentRef | null>;
  readState?(refs: SentRef[], userId: string): Promise<Record<string, boolean | null>>;
  reactionsBy?(ref: SentRef, userId: string): Promise<string[] | null>;
  chat?(chatId: string): Promise<{ name: string; kind: "p2p" | "group"; members?: ChatMember[] } | null>;
  /** 会话里这一轮能往哪儿发、群聊要带的提示。取代 adapters/channels/lark/session.ts 的 larkScope、groupReplyNote。 */
  thread?: { scope(t: Thread, userId: string): { chats: string[] | null; draft?: boolean }; notes?(t: Thread, group: boolean): string };
  stop?(): void | Promise<void>;
};

export type ChatMember = { userId: string | null; externalId: string; name: string; bot: boolean };

/** 简单渠道收到的一条消息（Telegram、OneBot、插件渠道走宿主的收消息流程；飞书保留自己的）。 */
export type InboundMessage = {
  address: ChatAddress;
  messageId: string;
  senderId: string;
  senderName?: string;
  text: string;
  /** 私聊，或群里 @ 了 / 回复了机器人。 */
  addressed: boolean;
  quote?: { messageId?: string; sender?: string; text?: string };
  /** 首条消息建会话时进哪个空间（Inbound.spaceId）。适配按自己的配置选：Telegram 给本人和群传 telegram.defaultSpace，OneBot 群按 groupSpaces、私聊按 defaultSpace。不传就用内核的缺省。 */
  spaceId?: string;
  /** 被点名之前群里在说什么（Inbound.context，记为这一轮的上下文）。OneBot 传群材料的前 15 行。和 quote（引用的那一条）是两回事。 */
  context?: string;
};
```

宿主对外的读法（`registry.ts`）：

```ts
/** 模块 start() 里调。按 App 分开存（WeakMap<App, Map<id, ChannelInstance>>），返回撤销函数。 */
export function registerChannel(app: App, inst: ChannelInstance): () => void;
export function channelOf(app: App, id: string): ChannelInstance | null;
export function channelList(app: App): ChannelInstance[];
/** 发到地址；按 maxLength 切分，引用按渠道改写（resolveCitations）。实例不在就返回 null。 */
export function sendTo(app: App, to: ChatAddress, markdown: string, meta?: SendMeta): Promise<SentRef | null>;
/** 某人能收消息的地方：先看 prefer 指定的实例，再按登记顺序找第一个 direct 不为空的。 */
export function reach(app: App, userId: string, prefer?: string): ChatAddress | null;
/** 简单渠道收消息：认人 → replyClaims → answerFromChannel → send。从 registerPluginChannel 的 receive 抽出来。地址、正文、messageId、quote、spaceId、context 原样交给 answerFromChannel，注册表不替适配选空间、不拼上下文。 */
export function receiveMessage(app: App, inst: ChannelInstance, m: InboundMessage): Promise<void>;
```

`registerChannel` 里做的事和今天各渠道自己做的一样，五处登记各自返回撤销函数（`addAskSink`、`addViewSink` 今天没有，C1 补上），注册表把它们合成一个返回：`registerThreadSender(inst.id, …)`、`addNotificationSink`、有 `asks` 就 `addAskSink`、有 `view` 就 `addViewSink`、有 `owner` 就 `registerChannelOwner`。

- **通知的收件地址**：有 `notice` 的实例自己定地址。没写 `notice` 的，注册表只发到这个实例里的 `inst.direct(n.userId)`，找不到就不发。`notice: false` 的实例不接通知。不跨实例挑一个，和今天一样：飞书、Telegram、插件渠道都开着时，各自给认得的人发一份。
- **多机器人**：飞书的 `asks`、`notice`、`view` 今天只登记一次（`bot/lark-bot.ts` 约 146–161 行的 `if (!extra)`），按会话所属的机器人发卡。所以只有主机器人的实例 `lark` 提供这三项，`lark:<bot>` 实例不提供，它们会话里的提问照旧由 `lark` 的 `targetFor` 经 `botOfChannel` 发出。`lark:<bot>` 实例写 `notice: false`：额外机器人配了 `ownerOpenId` 时它的 `direct` 找得到本人（`lark-send.ts` 约 53–54 行的 `larkOwnerOpenId`），不写就会被注册表的文本缺省多发一份，今天额外机器人不发通知。
- **实例没写 `notice` 时**：注册表用这个实例的 `direct` 和 `send` 发 `标题\n正文`，`n.urgency === "silent"` 的不发（静默通知只会作为替换旧卡的新状态到 sink，文本渠道没有卡可改），不静默的替换通知照常发成新的一条。这就是今天插件渠道、Telegram、OneBot 各写了一遍的同一段（`catalog/channels.ts` 约 30–35 行、`telegram.ts` 约 27–33 行、`onebot.ts` 约 57–62 行），收进注册表后只剩一份。
- **只收自己 App 的**：`addNotificationSink`、`addAskSink`、`addViewSink` 的处理者今天是进程全局的，注册表包一层，只处理登记时那个 App 的通知、提问和展示。
- **`setPushChannel` 不由注册表调**：今天只有飞书机器人连上后调它（`bot/lark-bot.ts` 约 160 行）。注册表替每个实例都调，会让只开 Telegram 或插件渠道的设备也被当成“能推到本人手机”，`peer-backup.ts` 就不再转给别的设备。飞书实例照旧自己调。

#### 渠道事件

飞书适配今天直接调 `loops/rules/engine.ts` 的 `dispatchRuleEvent(s)`（`lark-personal.ts:213`、`docs/lark-doc-events.ts:471,647`、`meetings/join.ts:169`）。改成发事件：

```ts
// src/kernel/channels/events.ts（只有类型）
/** 今天的 RuleEvent（loops/rules/types.ts:376）原样搬进内核；rules/types.ts 改成从这里再导出。 */
export type ChannelEvent = { key: string; kind: "message" | "chat-new" | "meeting" | "doc"; at: string; chat?: …; sender?: …; message?: …; meeting?: …; doc?: …; change?: … };
// core/app.ts 的 AppEvent 加一项：{ type: "channel-events"; events: ChannelEvent[] }
```

规则在加载时订阅 `channel-events`，转给 `dispatchRuleEvents`。`schedule`、`object`、`omem` 三种事件不是渠道发的，留在规则自己的类型里。

### 2.3 能力和退化

方案第 8 节的表按盘点修正如下。“谁要”指第一部分 2.2 节里的调用方。

| 能力 | 谁要 | 没有时宿主怎么办 | 飞书 | Telegram | 插件渠道 / OneBot |
| --- | --- | --- | --- | --- | --- |
| 发文本、收文本 | 全部 | 必需 | 有 | 有 | 有 |
| 认人（外部 id → 用户） | 全部 | 必需 | 有 | 有 | 有 |
| 找某人的私聊（`direct`） | 通知、提问、规则失败、升级 | 必需；找不到的人只进网页通知 | 有（机器人见过的人） | 只对私聊过机器人的人 | 有（按 `identities`） |
| 提问卡：按钮、回答 | 提问、审批、全部业务卡 | 退成带编号选项的文本，回数字作答（`askText`，已有） | 有 | 有（内联按钮） | 无 |
| 提问卡：表单 | 带 `fields` 的提问 | 文本里给网页链接（`uiLink`，已有） | 有 | 无 | 无 |
| 改卡 / 改消息 | 回答后的卡、通知的 `replaces`、进度 | 回答结果发一条新消息；静默的替换通知不发，不静默的发成新的一条（今天文本 sink 的做法） | 有 | 有 | 无 |
| 进度消息 | 回复进度、编码进度 | 只发开始和结果 | 有（卡片 + 思考气泡） | 可做（正在输入 + 改消息） | 无 |
| 话题 | 另开话题、话题里回复 | 回复发在主会话 | 有 | 论坛超级群 | 插件可传 `topicId` |
| 文件、图片 | 截图上卡、`lark_send_file` | 文件退成链接，图片不发 | 有 | 有 | 无 |
| 表情：发 | “处理中”表情 | 不发 | 有 | 有（每条一个） | 无 |
| 表情：读、已读 | 通知闸门（本人看过就不推）、运行反馈 | 当作“不知道”，照常推（`notify-gate.ts` 已是这个语义） | 有 | 读表情要管理员；已读无 | 无 |
| 群信息、列群成员 | 关注、规则“群里有哪些机器人”、成员是否在群 | 按名单判断的功能在这个渠道不可用；群名用 chatId | 有 | 没有列全体成员 | 无 |
| 会话发送范围、群聊提示 | 会话准备工具和提示词 | 发送范围 = 只能回当前会话；不加提示 | 有 | 用缺省 | 用缺省 |

不进契约的（只有飞书有，留在飞书模块）：建群、拉人进群、以本人身份发消息、会议机器人、文档事件、消息快捷操作、多机器人接力、访客把关、私聊指令。见 2.9 节。

### 2.4 提问卡和业务卡片

**契约传什么**：`Ask` 本身。现在 `AskUi` 已经能表达业务卡要的大部分东西：

| 业务卡要的 | `AskUi` / `Ask` 里对应的 | 缺的 |
| --- | --- | --- |
| 标题、副标题、状态标签 | `ui.head`（`CardHead`，含 `tag.tone`） | — |
| 正文（和给 Agent 的问题分开） | `ui.body` | — |
| 选项按钮 | `options`（`style: "default"` 表示不突出） | — |
| 表单 | `ui.fields`（`UiField`，含 date、choice、multi、toggle……） | 飞书的 `person` 选人字段（`CardField` 的 `person`），没有用户 id 形态的对应 |
| 旁路按钮（暂停长任务等，不回答问题） | `ui.actions` | — |
| 跳转链接 | `ui.links` | — |
| 展示内容（表格、图） | `ui.view` | — |
| 谁能回答 | `answerers`（`recipients.ts` 的 `addressAsk`，按决定权算） | 今天的 `Interaction.allowed` 是飞书 open_id，里面有没有非用户（群里的同事），按 purpose 逐个核对（第四部分） |
| 发到哪里 | 今天只看 `conversationId` 和收件人私聊（`lark-asks.ts` 的 `targetFor`） | **要加**：`context.deliverTo?: ChatAddress`，业务卡常发到指定群或成员私聊 |
| 只让一个人看到（飞书 ephemeral） | 没有 | 留作飞书扩展：渲染器自己决定 |
| 不进网页的提问列表 | `context.notificationOnly`（`listAsks` 已排除，`asks.ts` 约 150 行） | — |

**怎么改**：每种业务卡做三步，一种一个小改动。

1. **环节**：用 `registerAskHandler(<handler>, …)` 登记回答后的处理（就是今天的 `decideXxx`），发卡改成建提问：`question`、`options`、`ui`、`context`（原 `payload`）、`deliverTo`。
2. **飞书适配**：在 `cards/renderers/<handler>.ts` 放这张卡的画法（从环节搬过来的 `buildCard` 代码），登记到飞书内部的渲染表 `askRenderers`。`lark-asks.ts` 的 `askCard` 先查这张表，查不到用通用画法。卡面和今天一样。
3. **删旧路**：删掉环节里对 `lark-send.ts` 的引入。卡片回调里这个 purpose 的旧分支要接住升级前发出、换绑不了的旧卡，删不删按 2.13 节的条件。

Telegram 和其他渠道拿到的是同一个 `Ask`，用通用画法：标题 + 正文 + 按钮，表单退成链接。

**回答经谁**：渠道收到点击后调 `answerAsk(app, id, { choice | text | approved | value, by })`（已有）。权限检查、`deferEffects`、处理者都在内核，飞书不再反向引入环节。

**通知卡同理**：`Notification` 已经是结构化的（`need`、`ask`、`did`、`options`、`digest`、`view`、`images`、`replaces`）。`context/items/item-notification.ts` 的 `notificationCard`、`itemNotificationCard`、`flowProgressCard`、`itemDigestCard` 只被飞书调用，整段搬进飞书适配。它用到的事项辅助（`refName`、`namedCitations`）留在 `context/items`，飞书从那里引入（见第四部分关于 L3 引入 L1 的建议）。

### 2.5 宿主流程

| 时机 | 做什么 |
| --- | --- |
| 模块 `start()` | 渠道模块建实例、`registerChannel(app, inst)`。关着的模块不调 `start`，实例不存在 |
| 收到消息（简单渠道） | 渠道调 `receiveMessage`：`resolveIdentity` → 不是用户且是私聊、实例没绑主人：回一句绑定提示（今天插件渠道和 Telegram 的话术） → `extensions("replyClaims")` → `answerFromChannel`（`spaceId`、`context` 由适配放进 `InboundMessage`，原样传） → `sendTo`。OneBot 群消息先写群材料、再取前文，这两步留在它自己的文件里，做完才调 `receiveMessage` |
| 收到消息（飞书） | 保留 `bot/lark-bot.ts` 自己的流程（规则让开、关注、访客、有人找你、回复认领的先后很细），只把它对环节的直接调用换成事件和扩展点（2.2、2.9 节） |
| 会话补发 | `deliverToThread` 不变，按 `t.channel` 找登记的发送函数 |
| 提问 | `asks.ts` 的 `show`：按登记顺序问每个有 `asks` 的实例，第一个返回 true 的算画了（和今天遍历 sink 一样）。`context.deliverTo` 由实例自己认。都没画时：会话属于某个登记了的实例（`channelOf(app, channel)` 不为空），就在会话里发 `askText`；否则发网页通知。删掉约 288 行的 `channel !== "web" && channel !== "cli" && !channel.startsWith("plugin:")`，换成 `channelOf` |
| 通知 | `notify` 照旧写库，`deliver` 遍历 sink；`registerChannel` 接的 sink 有 `notice` 就交给它，没写就按 `inst.direct(n.userId)` 发文本，`notice: false` 的实例不登记 sink（2.2 节） |
| 展示块 | `deliverViews` 照旧遍历 sink；`registerChannel` 接的 sink 调 `inst.view`，都返回 false 就退成 `viewText` |
| 进度 | `jobs.ts` 的回复轮问会话所在实例有没有 `progress`，有就开，没有就不开 |
| 关闭 | 模块的停止函数调 `inst.stop` 和撤销函数 |

### 2.6 身份规则在契约里的位置

- **内核只认识一条**：以某人的身份做事要他本人同意，表达成 `Decision` 的 `{ action: "identity.use"; ownerId }`（已有）。提问的 `answerers` 由它算出，不在名单里的人答不了。
- **`larkApprover` 换掉**：`answerAsk` 里的 `context.larkApprover`（`asks.ts:511`）是“只有这次用飞书身份的成员能批”。改成建提问时用 `decision: { action: "identity.use", ownerId: <成员> }`，内核按 `answerPolicy` 拦（`recipients.ts` 的 `requireAnswerer`，只在 context 有 `answerPolicy` 时检查）。它今天有五处写和读，不能只删守卫：

  | 位置 | 写 / 读 | 做什么 | 归谁改 |
  | --- | --- | --- | --- |
  | `loops/supervise/supervisor-report.ts` 约 302、477、504 行（`supervisor-questions`、`supervisor-brief`、`supervisor-ai` 三个提问） | 写 | `larkApprover: task.userId`；建提问时没传 `decision`，所以没有 `answerPolicy`，只靠 `asks.ts:511` 拦 | B11：改传 `decision: { action: "identity.use", ownerId: task.userId }`，不再写这个键 |
  | `kernel/tools/approval.ts` 约 8–24 行 `held(…, larkApprover)` | 写 | 委托审批时 `decision` 已是 `identity.use`（有 `answerPolicy`），另把 `larkApprover`、`askedBy`、`toName` 存进 context 给执行时用 | L2：参数改名 `identityOwner`，context 写 `identityOwner` |
  | `adapters/channels/lark/tools/documents.ts` 约 62 行（传 `ctx.larkUserId`）、`tools/invites.ts` 约 139 行（传 `OWNER`） | 传参 | 调 `held` 时指定身份主人 | L2：跟着改参数名 |
  | `kernel/asks/asks.ts` 约 511 行 `answerAsk` | 读 | 回答人必须同时等于 `ask.userId` 和 `larkApprover` | L2：删掉 |
  | `src/agents/tools.ts` 约 404–422 行 `setApprovalExecutor` | 读 | 以 `larkApprover` 为审批人复核；它等于 `ctx.larkUserId` 时置 `larkApproved`；有它时不提议“以后不用批” | L2：改读 `identityOwner` |

  顺序是先让三个长任务提问有 `answerPolicy`（B11），再删守卫（L2）。中间各期守卫一直在，全开时行为不变。L2 合进时还开着的旧提问只有 `larkApprover`：`recipients.ts` 加一个 `identityOwnerOf(context)`（`context.identityOwner ?? context.larkApprover`），没有 `answerPolicy` 而有身份主人的，`requireAnswerer` 按 `identity.use` 补算名单，执行器也经它取审批人。旧键名只留在这一个函数里。`ToolContext` 的 `larkUserId`、`larkApproved` 是另一件事（4.1 节“内核和数据里的飞书字段名”），L2 不改。
- **`grants.ts` 搬走，内核留通用的“外部持有人”**：`grants.ts` 的票据（`kv` 里的 `lark_grant:*`）、`grantLink`、`hasGrant`、`ADD_MEMBER` 权限都是飞书的，搬进飞书模块的 `identity/grants.ts`。但内核有两处要判断“这条连接的主人不是 omem 用户”：`connections.ts` 约 141 行（失效时不给他发通知）、`connection-sharing.ts` 约 31、56、65 行（不能共享、不进成员列表）。直接改引入路径就成了内核引入飞书。所以内核新建 `connections/holders.ts`，只放三个和平台无关的函数：`externalHolderId(provider, externalId)` 得到 `<provider>:<外部 id>`，`isExternalHolder(userId)` 看 id 里有没有冒号，`externalIdOf(holder, provider)` 取回外部 id。omem 的用户 id 只有小写字母、数字和连字符（`core/users.ts` 的 `createUser` 约 110 行），不会和它撞。飞书的 `guestUserId(openId)` 就是 `externalHolderId("lark", openId)`，存的值和今天一样是 `lark:<open_id>`。
- **飞书网页应用登录和同事授权的入口改成通用的**：`login.ts` 的 `larkAppLogin`（约 135–148 行，读 `app.config.lark.webApp`）和 `kernel/identity/http.ts` 的 `POST /api/auth/lark/app`、`GET /api/auth/lark/grant/:ticket`（约 245–251、280–288 行）、`/api/auth/session` 返回的 `larkApp`（约 196 行）都写死了飞书。`LoginProvider`（`connections/providers.ts` 约 46 行）加两个可选项：`appLogin?(app): string | null`（平台客户端里免授权页登录用的应用 id，没打开就是 null），`grant?: { read(app, ticket): { externalId: string } | null; scopes(): string[] }`（非用户为自己的一次请求授权）。内核的路由改成 `POST /api/auth/:provider/app`、`GET /api/auth/:provider/grant/:ticket`，旧地址正好落在新路由上；会话接口返回 `appLogin: { <provider>: <应用 id> }`。`completeLogin` 里 `grant` 的 `replace(/^lark:/, "")` 换成 `externalIdOf`。飞书的这两项由 `auth/lark.ts` 提供。
- **例外清单留在飞书模块**：第一部分第 5 节表里的每一条，搬完以后都在 `src/adapters/channels/lark/` 下，措辞从“本人”改成“连接的主人”。环节里只剩“请渠道做某事”的调用（比如 `MentionChannel.reply.send`），怎么以谁的身份做由飞书决定。
- **守卫**：加一条结构测试，`--as user`、`+chat-create`、`+messages-send` 这类 lark-cli 写命令只能出现在 `src/adapters/channels/lark/` 下。今天 `loops/rules/forward.ts` 和 `loops/mentions/mention-reply.ts` 各一处，搬走后清零。

### 2.7 飞书拆三份：一个模块，三个目录

**建议一个模块 `lark`**，目录按三份分：

```text
src/adapters/channels/lark/
  module.ts          清单（只引入类型和常量）
  module/            清单部件：tools.ts、http.ts、access.ts、data.ts、start.ts、hooks.ts（照设计模块的写法）
  channel/           bot/ cards/ messages/（发送部分） identity/ 里的认人和拉人、session.ts、tools/delivery|invites|history
  platform/          docs/ knowledge/ doc-events/ meetings/ personal/ lark-messages.ts 的存消息、http/、tools/knowledge|administration
  identity/          auth/、lark-cli*.ts、identity/ 里的登录和凭据确认、tools/documents、grants.ts（从内核搬来）
  roles/             kb-scout.md
```

| 选项 | 好处 | 代价 |
| --- | --- | --- |
| **一个模块三个目录（建议）** | 一个开关、一段配置；三份互相调用不用经 `api.ts`；场景 A 只要关一个 | 不能只开平台不开渠道 |
| 三个模块 | 能单独开关 | 三份互相依赖很重（机器人收消息要存消息、认人要连接、采集要发卡），`requires` 会连成一串，实际也只能一起开；配置段拆三份，现有 `lark.*` 键要迁 |

现在没有“只开飞书平台、不开飞书渠道”的使用者，所以先一个模块。目录分开以后要拆也只是改清单。

**跟着模块开关走的东西**

| 项 | 现在 | 放到清单的哪里 |
| --- | --- | --- |
| 工具 26 个 | 内核 `def`：16 个在 `adapters/channels/lark/tools/`，8 个在 `app/tools/lark.ts`，`meeting_suggest` 在 `loops/intake/tools/meetings.ts`，`reply_to_asker` 在 `loops/mentions/tools/replies.ts`；`app/agent-tools.ts` 登记 | 飞书的 24 个改 `moduleDef("lark")`，登记函数随 `src/app/module-code.ts` 加载，`app/tools/lark.ts` 搬进 `channel/tools/`；环节里那两个留在环节（它们经 `MentionChannel` 和会议扩展调飞书），分组归属见第四部分 |
| 工具分组 4 组 | `src/agents/tool-help.ts:92-95` | 清单 `toolGroups`；`lark_wiki_crawl` 留在 `collect` 组的写法见第四部分；`lark_send` 从 `CORE_TOOLS` 移到清单的 `toolMarks`（要加一种“常驻”标记，或者由角色说明直接列） |
| 配置段 `lark.*` | 核心 `kernel/config/channels.ts` | 清单 `config: { schema, section }`，`moduleConfig(app, "lark", schema)` 读；过渡期见 2.8 节 |
| 权限项 | 飞书没有自己的权限项，路由用 `settings.channels.view`、`settings.knowledge.view` 和 `owner` | 不新增；路由规则随 `routes.rules` 走 |
| 接口 | `app/http/lark.ts`、`channel`/`platform` 下的 `http/capture.ts`；规则在 `kernel/identity/routes.ts`、`routes/knowledge.ts` | 清单 `routes.register` 和 `routes.rules`；旧地址照写进 `legacy` |
| 命令行 | `app/cli/lark.ts` | 清单 `cli` |
| 安装向导 | `app/setup/channels.ts` 的飞书部分 | 先留在组装层，按 `moduleEnabled("lark")` 隐藏（清单没有向导字段，第四部分） |
| 角色 | `kb-scout` 在 `role-catalog.ts:54`，还在核心的分组表和 `coreUpkeep` 里 | 清单 `roles`，名字不改，经下面的“旧名称归属”认领；`gatekeeper`、`guest` 角色留在 `loops/chat`（访客是对话环节的角色，飞书只是唯一的入口） |
| 运行种类 | `guest`、`lark-command`、`lark-resource-parse`、`curate` 在 `kernel/agent/jobs.ts` 登记，`kb-scout` 在 `docs/lark-knowledge.ts` 约 261 行登记；五个名字都在核心的 `run-kinds.ts` 里 | 清单 `runKinds`，名字不改，经“旧名称归属”认领 |
| 定时 | 6 种，`main.ts` 登记、`scheduler.ts` 的 `DEFAULTS` | 清单 `schedules` |
| 启动 | `main.ts` 的机器人、轮询、恢复任务 | 清单 `start({ app, background })` |
| 拉取 | `kernel/peers/pull.ts:115` 的设备表里有 `lark_cursors`、`lark_meetings`、`lark_meeting_lines`、`lark_doc_subscriptions` | 清单 `pull.device` |
| 迁移 | 全部 `lark_*` 表在核心迁移链 | 不动（第 12 节第 9 条）；新表走模块自己的链 |
| 多设备命令 | `kernel/peers/peer-exec.ts` 的 `lark-*` 固定命令 | 新扩展点 `peerCommands`（仍是固定清单加参数校验，只是由模块声明） |
| 登录方式 | `login.ts:12` 副作用引入；网页应用登录 `larkAppLogin`、同事授权 `grants.ts` 在内核 | `start()` 里 `registerLoginProvider`；`providers.ts` 的 `connectable` 不再写死 `"lark"`；网页应用登录和同事授权经 `LoginProvider` 的 `appLogin`、`grant` 由飞书提供（2.6 节） |
| 飞书的功能和权限名 | `kernel/identity/features.ts` 的 `LARK_*` | 用已有的 `overrideFeatures("lark", …)`（`features.ts:103`）由模块登记；能不能覆盖全部用法没确认（第四部分） |
| 有人找你的飞书渠道 | `jobs.ts:58` 副作用引入 | `start()` 里 `registerMentionChannel` |

**旧名称归属**：模块的运行种类和角色今天必须以 `<模块 id>-` 开头、不能和核心同名，而且关着的模块也照样检查（`kernel/runs/handlers.ts` 约 23–35 行、`kernel/agent/role-catalog.ts` 约 121–135 行，`App` 构造时的 `syncModules` 就会跑）。上表六个名字（五种运行、一个角色）不带 `lark-` 前缀或和核心同名，直接写进清单，服务启动就抛错；改名又会让 `runs` 表里排着的旧运行、本人自定义过的 `kb-scout` 角色对不上。所以清单加一个通用字段，让模块认领从核心搬来的旧名字：

```ts
// src/kernel/modules/manifest.ts（加一项）
/** 从核心搬进这个模块、名字不改的运行种类和角色。必须已从核心清单删掉；一个名字只能有一个模块认领。 */
legacyNames?: { runKinds?: string[]; roles?: string[] };
```

- **运行**：`handlers.ts` 的检查放行“带前缀，或在 `legacyNames.runKinds` 里”的名字；关着的模块认领的旧名照样进 `disabledKinds`，所以排着的旧运行由现有的 `disabledRunModule` 标成取消，和带前缀的模块运行一样。
- **角色**：`role-catalog.ts` 同样放行认领的名字；清单 `roles` 里这一项照写 `group: "intake"`、`upkeep: true`，模块关着时 `moduleRoleFile` 报 404（现有逻辑）。
- **数据**：`runs.kind`、Agent 档案、本人改过的角色说明都按原名存，不改。

Telegram 和 OneBot 各做一个模块（`telegram`、`onebot`），清单里只有配置段和 `start()`。缺省都开着，是否真启动仍看各自的 `enabled`，和今天一样。

### 2.8 配置段怎么移出核心

`lark.*` 在核心配置结构里，43 个渠道外文件读它。一次移走会让这些文件都编译不过。分两步：

1. **过渡期**：`lark` 键留在核心 `configSchema`，模块清单的 `config.section` 指向同一个分区。关着模块时设置页不显示、接口改它返回 400（第 1 期 M4 已有的语义）。业务层的读法随各批替换搬进飞书模块或换成扩展点。
2. **最后一步**：业务层不再读 `app.config.lark` 以后（用 `grep` 和一条结构测试确认），把 schema 从 `kernel/config/channels.ts` 移到模块，`Config` 类型里没有 `lark`。`config.json` 里的值原样留着，核心解析时保留模块顶层键（M4 已做到）。

场景 A 的“启动不读飞书配置”到第二步才算做到。第一步时关着模块，核心解析会给 `lark` 填缺省值，但没有代码去读。

### 2.9 业务层怎么去掉直连

按第一部分 1.2 节的类别，文件数取自那张表。“办法”四种：**契约**（换成 `sendTo` / `reach` / 实例能力）、**事件**（`channel-events`）、**扩展点**（环节声明，飞书模块登记）、**搬家**（这段代码本来就该在飞书模块或环节里）。

| 类别 | 文件数 | 办法 | 具体 | 能机械替换 |
| --- | ---: | --- | --- | --- |
| 发文本 | 14 | 契约；两处搬家 | `sendLark` / `deliverLark` → `sendTo`；`withBot(botOfChannel(ch), …)` 由地址里的实例 id 代替。`forward.ts` 建群、`mention-reply.ts` 带署名回复搬进飞书 | 高：12 个是一对一替换 |
| 发或改卡片 | 17 | 改成提问 + 飞书渲染器；通知卡搬家 | 2.4 节的三步；`item-notification.ts` 整份搬；`member-run-ai.ts` 的登录卡、`credential-confirm.ts` 的凭据卡改成提问或通知 | 低：每种卡要重写发卡处 |
| 收卡片回答 | 8 | 同上 | `recordInteraction` 删掉，回调走 `answerAsk` | 低 |
| 文件或图片 | 6 | 搬家；契约 | 组装层和 `peer-exec` 随模块走；`lark-resource-parse` 进清单 `runKinds`；截图上卡随通知卡搬 | 高 |
| 表情 | 7 | 契约 + 扩展点 | 通知闸门用 `readState` / `reactionsBy`；运行反馈（`profile-jobs.ts`、`profiles.ts`、`gaps.ts`）用新扩展点 `runFeedback`（`ofRun(app, runId)`、`stats(app, userId, since)`），飞书登记今天 `lark-feedback.ts` 的实现 | 中 |
| 话题 | 1 | 契约 | `openLarkTopic` → `inst.openTopic` | 高 |
| 认人 | 15 | 契约 | `larkOwnerOpenId` / `ownerOpenId` 找本人私聊 → `reach(app, userId)`；`resolveMention` 处理 `@名字` → 由 `send` 负责（飞书已经在 `setMentionResolver` 里统一做）；`ownerOpenId` 用来判断“这条是本人发的”的（`rules/context.ts`、`fast.ts`）随读历史搬家 | 中：找私聊的高，判断发送人的跟着读历史走 |
| 群成员或群信息 | 11 | 契约；扩展点 | `is_in_chat`、`groupName` → `inst.chat(chatId)`；关注用的 `seedContext`、规则的 `chatBots` 是飞书特有，放进环节声明的扩展点（下面） | 中 |
| 拉人建群 | 4 | 扩展点 | 规则动作 `invite-bot`、`forward` 的“回到触发会话（私聊）”、`capture`、`meeting-bot` 由规则声明 `ruleActions` 扩展点，飞书登记执行函数；跟进的 `botAddFailure` 随发送一起由渠道报错 | 中 |
| 读消息历史和已读 | 9 | 搬家；契约 | `rules/context.ts` 的 `fromCli`、`rules/fast.ts`（本人搜索的每分钟检查）搬进飞书，规则声明 `ruleContext` 扩展点取“话题里说过什么”；`work-state-job.ts` 的 `messageText` 换成读材料行；`citations.ts` 补消息位置搬进飞书，内核经扩展点 `citationPositions` 调；已读走 `readState` | 中 |
| 平台 | 13 | 扩展点；搬家 | `context/sources/import.ts` → 新扩展点 `sourceImporters`（`match(url)`、`import(app, url, opts)`）；规则的文档、会议触发走 `channel-events`；`kernel/identity/http.ts` 的 `docCaptureOf` 是个人设置里的飞书文档过滤，接口搬进模块路由；`jobs.ts` 的 `readsSince` 经 `brief` 的参数传入（已经是注入的写法）改由模块登记 | 中 |
| 身份和 lark-cli | 12 | 扩展点；搬家 | 沙箱挂 lark-cli（`command-executor.ts`、`command-mounts.ts`）→ 扩展点 `commandMounts`；`command-trouble.ts` 的 `ownerLoginGone` → 扩展点 `loginTroubles`；登录方式在 `start()` 登记；组装层随模块 | 高 |
| 机器人身份 | 16 | 契约 | `withBot` 由实例自己带；`larkBotInfo` 判断“能不能推”（`notifier.ts` 的 `larkReachable`）→ `reach`；成员助手开机器人（`loops/chat/assistants.ts`）是飞书特有，搬进模块，对话环节经扩展点 `assistantChannels` 列出 | 中 |
| 配置和安装向导 | 6 | 搬家 | `rules/permissions.ts` 的飞书检查 → 扩展点 `permissionChecks`；`visibility.ts` 的 `feishuBase` 随文档权限搬进模块；向导见 2.7 节 | 高 |
| 进度和思考气泡 | 3 | 契约；事件 | 回复进度 → `inst.progress`；编码进度卡今天已由飞书 `registerCodeProgress(app)` 监听运行事件，`code.ts:116` 的直接调用改成发 `app.events` 事件 | 高 |
| 访客 | 6 | 扩展点 | `guestSpaces`、`emptyGuestSpace` 是空间逻辑，搬进 `loops/chat`，读的配置 `lark.guests.spaces` 经扩展点 `guestPolicy` 由飞书给；`guest` 运行进清单；跟进的 `takeSituationGuestAsk`、`answersHumanGroupAsk` 同一个扩展点 | 中 |
| 关注和群聊采集 | 13 | 搬家（两个方向） | `prefilterBatch`、`watchBatchLimit` 是关注环节的逻辑，从 `lark-watch.ts` 搬回 `loops/intake`；`watchChat`、`captureChatNow` 是飞书采集，环节经扩展点 `watchChannels`（照 `MentionChannel` 的写法，由 `loops/intake` 声明）调 | 中 |
| 其它 | 4 | 契约；搬家 | `larkScope`、`groupReplyNote` → `inst.thread`；私聊指令、`lark-mentions` 登记进 `start()`；工具登记随模块 | 高 |

**扩展点放在哪**：照第 1 期的做法，类型用 `declare module` 写在走它的路径旁边（规则的在 `src/loops/rules/extension-points.ts`，关注的在 `src/loops/intake/extension-points.ts`，内核的在 `src/kernel/channels/` 下）。飞书模块登记处理者时要引入这些类型：环节声明的扩展点被适配引入，在分层规则里算“适配引入环节”。这一点要本人定（第四部分），建议把“适配可以引入它实现的扩展点的类型文件”写进分层规则。

**机械替换的比例**（按文件，64 个）：

| 程度 | 文件数 | 占比 | 是哪些 |
| --- | ---: | ---: | --- |
| 一对一替换或整段搬家 | 约 29 | 45% | 组装层 5 个、`peer-exec`、`command-*` 4 个、`login.ts`、`runs.ts`、`notifier.ts`、`citations.ts`、`identity/http.ts`、`visibility.ts`、`code.ts`、`front-separate.ts`、`failure.ts`、`reconcile.ts`、`listen-member.ts`、`listen-http.ts`、`to-listen.ts`、`demos.ts`、`situations/tools.ts`、`work-state-job.ts`、`import.ts` |
| 要新扩展点、调用处小改 | 约 20 | 30% | 规则 5 个（`actions`、`forward`、`engine`、`context`、`fast`、`permissions` 里的一部分）、关注 3 个、访客 4 个、反馈 3 个、`notify-gate`、`notify-read`、`jobs.ts`、`sessions.ts`、`assistants.ts`、`commands.ts`、两个豆包文件 |
| 卡片改提问，要逐个重写 | 约 15 | 25% | `script`、`probes`、`first-look`、`mention-reply`、`mention-card`、`watch-trial`、`meeting-answers`、`listen-meetings`、`long-task-card`、`supervisor-report`、`command-gate`、`credential-confirm`、`member-run-ai`、`item-notification`（搬家但要换入口）、`escalations` |

### 2.10 Telegram 做第二个实现

**算检验了契约**（必须做）：

| 能力 | 做法 | 用哪条测试证明 |
| --- | --- | --- |
| 收发文本、认人、绑主人提示 | 改走 `registerChannel` + `receiveMessage`，行为和今天一样 | 新写 `test/adapters/channels/telegram/telegram.test.ts`，假的 Bot API（拦 `fetch`） |
| 提问卡 | `asks.show`：标题 + 正文 + `inline_keyboard`，`callback_data` 写 `a:<askId>:<序号>`；审批两个按钮；带表单的退成链接 | 同上：点按钮 → `answerAsk` → 卡被改成“已回答” |
| 改卡 | `revised` / `closed` 用 `editMessageText` + 去掉按钮；通知的 `replaces` 改原消息 | 同上 |
| 话题 | 地址的 `topicId` ↔ `message_thread_id` | 同上 |
| 退化 | 没有 `members`、`readState`：通知闸门照推、按名单的功能报不可用 | 同上 |
| 回调必须应答 | 每个 `callback_query` 都 `answerCallbackQuery`，失败也应答 | 同上 |

**可以不做**：文件上传、表情（发和读）、进度消息、读历史、建群、群成员、MarkdownV2 格式（先发纯文本，`plainCitations` 已经能去掉内部引用）。`getUpdates` 的 `allowed_updates` 加上 `callback_query`。

**插件渠道**同一波并进契约（`registerPluginChannel` 改成建一个只有 `send` / `direct` / `owner` 的实例，通知由注册表的文本缺省发，2.2 节），`PluginChannel` 类型和插件 SDK 不变。OneBot 同样改走 `registerChannel`，群消息写材料的逻辑留在它自己的文件里。

### 2.11 飞书特有的能力留作扩展

| 能力 | 留在哪 | 怎么接到宿主 |
| --- | --- | --- |
| 审批卡、命令审批卡的样式（“本次运行一律批准”、橙色头） | `cards/renderers/` 下按 handler 的渲染器 | 宿主只建提问；渲染器查表 |
| 多机器人（`lark.bots`、接力 `botRelay`、成员助手） | `channel/bot/lark-bots.ts` | 每个机器人登记一个实例（`lark:<bot>`），宿主当成不同实例 |
| 消息快捷操作（把一条消息交给 omem） | `bot/lark-message-action.ts` | 收到后调宿主的建会话、建事项等已有入口 |
| 会议（入会、会中回答、转写） | `platform/meetings/`、`lark-meetings.ts` | 会议事件走 `channel-events`；入会卡、代答卡改成提问 + 渲染器 |
| 只给一个人看的卡（ephemeral） | 渲染器自己决定 | — |
| 建群、拉人、以本人身份写 | `identity/lark-invite.ts`、`forward` 建群、带署名回复 | 规则的 `ruleActions`、有人找你的 `MentionChannel.reply` |
| 访客把关 | `channel/bot/lark-guest.ts` | `guest` 运行种类、`guestPolicy` 扩展点 |
| 网页应用侧栏打开（`lark.webApp`） | 飞书渲染器写按钮链接时自己换成 AppLink | 内核的 `uiLink` 只给网页地址；`larkAppLink` 从 `asks.ts` 搬走 |
| 思考气泡 | `cards/lark-cot.ts`、`lark-agent-cot.ts` | 作为 `progress` 的飞书实现 |

### 2.12 复用了什么、新加了什么

| 契约项 | 复用 | 为什么不能直接复用 / 新加的理由 |
| --- | --- | --- |
| 渠道实例 | 插件渠道的 `send(to, text)`、`maxLength`、`owner`、宿主替它接四处（`catalog/channels.ts`） | `PluginChannel` 只有文本，按插件 id 前缀命名；契约要能力声明、提问、改消息。插件 SDK 的类型不动，宿主内部把它转成实例 |
| 提问卡 | `Ask`、`AskUi`、`addAskSink`、`answerAsk`、`askText`、`uiLink` | 只加 `context.deliverTo`。没有复用 `Notifier.ask` 的 `OutAsk`：它是给进程外插件的扁平投递格式（没有 `ui.head`、`actions`），宿主侧用 `Ask` 更全 |
| 通知 | `Notification`、`addNotificationSink` | 不变；`registerChannel` 替实例接。实例没写 `notice` 时由注册表发文本，收的是三个文本渠道今天重复的那段；`notice: false` 的实例不接（`notify.ts` 约 306–312 行遍历所有 sink、不去重，所以同一个人的通知只能有一个飞书出口）；`setPushChannel` 留给飞书自己调 |
| 进程插件出口 `Notifier` | 不动 | 它是“发到外部系统、答案回来”的单向出口，有可靠投递队列；渠道实例要会话和收消息。两者并存：一个用户可以同时有飞书私聊和一个出口 |
| 认人 | `resolveIdentity`、`identities` 表、`registerChannelOwner` | `configuredOwner` 改成只看登记的 `owner()`，删掉按渠道名的三行 |
| 回复认领 | `replyClaims` 扩展点 | 不变，`receiveMessage` 也调它 |
| 有人找你 | `MentionChannel` | 不变；回复实现搬进飞书 |
| 模块清单 | `runKinds`、`schedules`、`routes`、`config`、`roles`、`toolGroups`、`pull`、`start`、`cli`、`extends` | 不加清单字段。多设备命令、沙箱挂载、来源导入、规则动作都做成扩展点，不进清单 |
| 平台包 | 不用 | 飞书文档、知识库的读取量大（`docs/` + `knowledge/` 约 4,700 行），搬到 `registerPlatform` 的读取器不是第 5 期的目标；只加 `sourceImporters` 让材料导入不再直接引入飞书 |
| 连接 | `registerLoginProvider`、`connections.ts`、`overrideFeatures` | 飞书登录改由模块登记；本人的 lark-cli 仍在连接之外 |

### 2.13 升级时还开着的业务卡（旧卡换绑）

第三波把业务卡改成提问以后，升级前发出、还没人点的卡仍在 `card_interactions` 里，`purpose` 是旧名。默认行为不变：**能完整还原的换绑成提问，同一条飞书消息、同一张卡面；还原不了的留在旧回调上，权限和今天一样，不自动失效，也不定到期删除。**

#### 哪些 purpose 要换绑

按 2.3 节的 18 种分。表里的“要核对”是开工前要对着代码确认的，核对不了的那一类不换绑。

| purpose | 批 | 换绑成什么 | 要核对 |
| --- | --- | --- | --- |
| `rule-script` | B2 | handler `rule-script` 的批准提问 | `payload` 只有 `{ runId }`（`lark-actions.ts` 约 268–279 行），处理时还要读运行的状态 |
| `probe-proposal` | B2 | handler `probe-proposal` | 保存 / 不要两个按钮 |
| `first-look` | B2 | handler `first-look` | `first-look.ts` 约 605、713 行会原地改 `payload.buttons`，换绑取换绑那一刻的 payload；`allowed` 为空时“接着查”今天直接拒绝（约 350 行），这种卡不换绑 |
| `command-gate` | B4 | 提问已经存在（`payload.askId`，`command-gate.ts` 约 413、620 行），只改绑卡片记录 | `always`、`effect-read`、`effect-write` 三种批准今天经 `decideCommandCard` 的第五个参数传（`lark-actions.ts` 约 280–291 行），在提问的回答里怎么表达 |
| `listen-meeting`、`meeting-answer`、`watch-brief`、`watch-draft`、`watch-promote` | B7 | 各自同名 handler | `watch-brief` 带表单；失败时卡重新打开让人再点（约 252、339 行） |
| `model` | B8 | handler `model` | 只有本人能改（约 530 行 `userId !== OWNER`）；约 527 行还按按钮值的 `model:` 前缀认卡，和 purpose 无关 |
| `mention-reply`、`mention-reply-rest` | B10 | 各自同名 handler | 更早的卡按钮上带 `drop:<原因>`（约 298–303 行注释），点击映射要认；失败时重新打开（约 313 行） |
| `supervisor` | B11 | handler `supervisor`，七个操作都做成 `ui.actions` | 这张卡点完不关（约 164–188 行没有 `closeInteraction`），提问要一直 pending |
| `ask` | — | 本来就是提问 | — |
| `guest-approval`、`meeting-join`、`draft`、`agent` | — | **不换绑**：这几种第五期仍是飞书自己的卡（访客把关、会议机器人、草稿模式、Agent 发的卡和通知卡），回调留在 `bot/actions/` | — |

新提问的 handler 名就用原来的 purpose 名（`command-gate` 今天已经是这样），这样按 purpose 查卡片的地方可以用同一个名字认出新卡和换绑过的旧卡。

#### 什么算“能完整还原”

三条都满足才换绑，否则这张卡留在旧回调上。

1. **处理需要的数据都在**：转换器从 `payload`、`run_id`、`conversation_id`、`chat_id` 拼出的 `context`，交给这批的 handler 和交给今天旧分支的 `decideXxx` 的是同一份数据；卡上每个按钮、表单都能映射成提问的回答（下面的 `click`）。
2. **谁能答一样**：`allowed` 里每个 open_id 按发卡的机器人（`bot` 列，和 `actOnCard` 的 `larkUser` 一样）都换得出 omem 用户，换绑后提问的回答名单等于换出来的这组人。回答名单在有 `answerPolicy` 时是 `answerers`（`asks.ts` 约 105 行，由 `decision` 算出），没有时按收件人 `userId` 一人算；只有一个人能点的卡可以不带 `decision`。`allowed` 为空（今天群里谁都能点）的，只有这批的新卡对同一种卡也不限人时才换绑。
3. **失败后能再试**：今天处理失败会把卡重新打开的几种（`listen-meeting`、`meeting-answer`、`watch-*`、`mention-reply`、`first-look`），换绑后的提问处理失败时也要还能再答。做不到的这一种不换绑。

#### 类型草案

放在飞书模块，内核不知道有旧卡。

```ts
// src/adapters/channels/lark/cards/legacy-cards.ts（R1 新建）
import type { App } from "../../../../core/app.ts";
import type { createAsk } from "../../../../kernel/asks/asks.ts";
import type { Interaction } from "../messages/lark-send.ts";

export type LegacyRow = Pick<Interaction, "id" | "messageId" | "chatId" | "conversationId" | "runId" | "purpose" | "payload" | "bot"> & {
  /** allowed 里的 open_id 按 bot 换成的用户 id；[] 是今天谁都能点；有一个换不出就是 null。 */
  allowedUsers: string[] | null;
};

export type LegacyCard = {
  purpose: Interaction["purpose"];
  /** 只读库、不发请求。能完整还原返回提问，不能返回 null（留在旧回调上）。 */
  convert(app: App, row: LegacyRow): { create: Parameters<typeof createAsk>[1] } | { existing: string } | null;
  /** 旧卡上按钮的值换成提问卡的点击（opt_N、approve、reject、表单字段、ui.actions 的值）。 */
  click(row: LegacyRow, action: { name?: string; value?: unknown; formValue?: unknown }): { name?: string; value?: unknown; formValue?: unknown };
};

/** 第三波每批在自己的 hooks/<名>.ts 里调；返回撤销函数。 */
export function registerLegacyCard(card: LegacyCard): () => void;
/** 飞书模块 start 里、startLarkBot 之前调；可以重复调。 */
export function migrateLegacyCards(app: App): { moved: number; kept: number; failed: number };
/** 同一张旧卡（context.legacyCard）有几条提问时留一条、作废其余、改绑卡片记录；启动时和点卡时调。 */
export function settleLegacyCard(app: App, cardId: string): void;
```

`create` 的 `context` 里要有 `handler`（`asks.ts` 按 `context.handler` 认处理者，约 384 行）。迁移器再补两项：`notificationOnly: true`（`createAsk` 见到它就不发卡、不进网页列表，约 210 行，和第三波的新卡一样）、`legacyCard: <interaction id>`。

#### 换绑一张卡怎么做

`migrateLegacyCards` 分两段：先去重，再逐行换绑。

**第一段：去掉同一张旧卡的重复提问**（不看 `purpose`，每次启动都做）。找出 `context.legacyCard` 相同、不止一条的提问，每组调一次 `settleLegacyCard(app, cardId)`。它在一个 `tx` 里做三件事：

- 选保留的一条：按 `created_at`、再按 `id` 排第一的。两台设备拿到的是同一组提问，选出来的也是同一条。
- 其余还 pending 的用 `lapseAsk`（`asks.ts` 约 408 行）作废，原因写“同一张旧卡的重复提问”。
- 指向被作废提问的 `card_interactions`（`purpose = 'ask'`、`payload.askId` 是它）改成指向保留的那条。

**第二段：逐行换绑**。处理 `status = 'open'`、`message_id` 不为空、`purpose` 已登记的记录，按 `created_at` 排。每一行在一个 `tx`（`core/db.ts`）里做完：

1. 读这一行，算 `allowedUsers`。
2. 按 `json_extract(context, '$.legacyCard') = <这一行的 id>` 查已有的提问（别的设备换绑过、`asks` 先拉回来时会有；第一段做完后最多一条）。
   - **有**：不调 `convert`，准备复用它。检查它的 handler 已登记、所属模块没关，回答名单和 `allowedUsers` 相同（算法同上面“谁能答一样”）。任何一项不满足就记 `kept`，这张卡留在旧分支上，日志写出原因。复用的那条已经答过或失效也照样绑上，之后点卡得到“已经处理过了”。
   - **没有**：调 `convert`，返回 null 记 `kept`。再检查 handler 已在 `askHandlers` 里（`kernel/asks/handlers.ts` 约 22 行）、所属模块没关（`disabledAskModule` 为空），不满足记 `kept`。`create` 时调 `createAsk`，`existing` 时确认那个提问还 pending；最后比对提问的回答名单和 `allowedUsers`，不等就抛错回滚。
3. `update card_interactions set purpose = 'ask', payload = json_set(payload, '$.askId', ?, '$.legacyPurpose', ?) where id = ? and purpose = ? and status = 'open'`，改到的行数不是 1 就抛错回滚。payload 原有的键（`notificationId`、`itemId` 等，别处在读）都留着。

查和建在同一个 `tx` 里。`tx` 缺省是 `begin immediate`（`core/db.ts` 约 229–236 行），拿到写锁才开始。拉数据（`omem` 的 peers 拉取，`kernel/peers/cli/peers.ts` 约 84 行调 `mergeLibrary`）可以在服务运行时从另一个进程合并，写 `asks` 也要等这把锁，所以查完到建完之间不会冒出同一张卡的提问。

一行抛错只回滚这一行，记 `failed`、打日志，接着处理下一行；下次启动再试。三个数打一行日志，和 `main.ts` 里别的一次性迁移一样。整个过程不发飞书请求：卡面还是原来那张，`id`、`message_id` 不变。

换绑后，这张卡就是一张普通的提问卡：

- **点旧按钮**：`actOnCard` 照旧按 `message_id` 找到同一行，照旧用这一行的 `allowed` 查谁能点（同样的“只有 … 可以处理”）。进了 `ask` 分支后，行上有 `legacyPurpose`、点击又不是提问卡的格式时，先经这种卡的 `click` 换成提问卡的格式，再交给 `handleAskAction` → `answerAsk`。回给飞书的卡由这批的渲染器画，和今天旧分支回的卡一样。
- **网页回答、提问失效或被修订**：走 `lark-asks.ts` 现有的查找（`purpose = 'ask'` 加 `payload.askId`，约 347、436、444 行），改的是同一条消息。

#### 两条路不会都执行

- **一张卡只在一条路上**：`purpose` 是旧名走旧分支，是 `ask` 走提问。建提问和改这一行在同一个事务里，改行带 `purpose = 旧名 and status = 'open'` 条件，要么都成、要么都不成。
- **换绑和点击不交错**：换绑只在飞书模块的 `start` 里做，排在 `startLarkBot` 建长连接之前（M2 的启动顺序）。迁移是同步的；连接建好之前收不到点击。点击路径只做去重（把已是 `ask` 的卡改绑到保留的提问），不换绑旧 purpose 的卡；换绑的重试只在下次启动。
- **提问只答一次**：网页和旧按钮同时答，`answerAsk` 在事务里查 `status = 'pending'`（`asks.ts` `recordAnswer` 约 548–556 行），后到的得到“已经处理过了”，handler 只跑一次。
- **重复启动**：换过的行 `purpose` 已是 `ask`，第二次不会被选中，不会多建提问。
- **别的设备换绑过、本机还没换**：拉数据判断 `card_interactions` 哪边新看 `coalesce(handled_at, created_at)`（`pull-data.ts` 约 50 行），换绑不改这两列，所以可能出现提问已经拉回来、卡片记录还是旧名的情况。第二段第 2 步按 `legacyCard` 先查，复用那条提问，不再建。
- **两台设备都换绑过**：各自有一条提问，`id` 不同。拉数据按 `id` 把对方那条插进来；卡片记录两边的 `coalesce(handled_at, created_at)` 相等，`pull.ts` 约 371–376 行的更新条件是严格大于，不会覆盖，本机的卡仍指向本机那条。这时第二段不会再处理这张卡，靠第一段去重：两台设备按同一规则选同一条保留，作废另一条，卡改绑到保留的那条。
- **拉数据发生在服务运行中**：去重除了启动时做，点卡时也做。`bot/actions/ask.ts` 遇到带 `legacyPurpose` 的行，先调一次 `settleLegacyCard(app, 这一行的 id)`（同步、一个事务），再重新读这一行，用它指向的提问回答。所以拉回来的重复提问最晚在下一次点这张卡时被收掉。注意：两台设备先后当机器人、中间没拉过数据时，两边各自答了自己那条，处理函数会各跑一次；这和今天任何一条提问在两台没同步的设备上各答一次是同一种情况，本设计不额外处理。网页列表里看不到这些提问（`notificationOnly`），只有拿到 `#/ui/<id>` 链接才能答被作废前的那条。
- **不加唯一索引**：给 `asks` 的 `context.legacyCard` 加唯一索引，两台设备都换绑过同一张卡时，拉数据插对方那条会撞索引，整次拉取失败。这种重复交给上面的去重。
- **登记先于换绑**：转换器写在 `hooks/<名>.ts`，随飞书模块代码加载（M1 的 `hooks/index.ts`），早于 `start`。handler 由业务文件顶层的 `registerAskHandler` 登记，转换器从同一个文件引入这一种卡的建提问函数，引入时 handler 就登记好了；第二段第 2 步再兜一次。
- **模块关着**：飞书模块关着时 `start` 不调，旧卡原样留着，机器人也不收点击；打开后的第一次启动再换。

#### 留在旧回调上的卡

- 行不变，点击照旧进 K2 拆出来的 `bot/actions/<名>.ts` 旧分支，`allowed` 不变，执行的仍是同一个处理函数。第三波每批把旧分支改成调本批的处理函数（和新提问的 handler 同一个），回给飞书的卡由本批的渲染器画，所以没有第二份业务逻辑。
- **删旧分支的条件**：这一种卡的转换器对它出现过的每一种 `payload`（按发卡函数的 Git 历史列出，每种一个测试用例）都返回非 null，而且 `allowed` 一定换得出用户。做不到就一直留着，不定版本删除。
- 留着旧分支的 purpose，飞书模块对业务文件的那条引入也留着，分层基线里这条边不减。

#### 按 purpose 查卡片的地方

换绑后旧卡的 `purpose` 变成 `ask`。今天有四处按 purpose 查：

| 位置 | 查什么 | 谁改 |
| --- | --- | --- |
| `context/items/pending.ts` 约 176–179 行 | 等本人点发送的草稿数（`draft`、`mention-reply`、`watch-draft`、`meeting-answer`） | R1：条件改成“`purpose` 是其中之一，或 `purpose = 'ask'` 且对应提问的 `context.handler` 是其中之一”，只读，今天结果不变 |
| `loops/intake/listen-first-look.ts` 约 150 行 | 这个群有没有等确认的 `watch-draft` | R1：同上 |
| `loops/mentions/mention-reply.ts` 约 240 行 | 本人自己回了以后关掉 `mention-reply` 卡 | B10：要同时关掉提问，属于业务逻辑 |
| `kernel/agent/commands/command-gate.ts` 约 625 行 | 找审批卡改卡 | B4 |

## 第三部分：拆分计划

### 3.1 分波和顺序

| 波 | 交办 | 改业务层吗 | 什么时候开工 |
| --- | --- | --- | --- |
| **第一波** | C1 契约和注册表、D1 结构守卫、C2 插件渠道和 OneBot 并进契约、C3 Telegram | 不改 | **C1、D1 现在就能开工，互不依赖**；C2、C3 在 C1 合进后并行 |
| 第二波 | 前段：M1 飞书模块清单和工具、M3 接口命令行登录、K1 提问的投递和渲染表、K2 卡片回调拆文件、X1 / X2 扩展点、E1 渠道事件、F1 飞书实例、N1 旧名称归属；后段：R1 旧卡换绑的登记点、M2 运行种类角色定时启动、F2 飞书实例接上提问展示通知 | 不改逻辑，只搬登记和加接口 | M1、K2、E1、F1、N1 第一波之后；M3、X1、X2 等 M1；K1 等 M1、F1；碰第 3 期文件的（M2、M3、K1、K2）等第 3 期收尾；后段的 R1 等 M1、K1、K2，M2 等 M1、N1、R1，F2 等 F1、K1 |
| 第三波 | B1–B15，按引入方模块分批 | 改，每批只碰自己的文件 | 第二波合完 |
| 第四波 | L1 配置段移出核心、L2 删掉 `larkApprover`、Z1 场景 A 端到端 | 收尾 | 第三波合完；L1、L2 不碰同一个文件，可以并行 |

**每批的共同规矩**

- **清单基线**：交办不改 `scripts/structure-baseline.json`。`compareStructure` 对“已移除渠道引入”只提示不报错（`scripts/structure-inventory.ts` 约 146–148 行），一波合完由合并的人跑一次 `node scripts/structure-inventory.ts --update-baseline`，提交说明写减少了哪些文件。新增渠道引入照样会失败。
- **验收命令**：`node scripts/structure-inventory.ts` 的“渠道引入”一节里，交办点名的文件不再出现；`--channel-symbols` 里第一部分 1.1 节这一批的行全部消失（只减少一部分的，交办说明里写剩下哪些符号、归哪一批）；点名的现有测试不改就过；`pnpm run check` 通过。
- **飞书测试**：用假客户端和 `setLarkCliForTests`（`adapters/channels/lark/lark-cli.ts:15`），不连真实账号。Telegram 用拦截 `fetch` 的假 Bot API。
- **旧卡**：把卡改成提问的批（B2、B4、B7、B8、B10、B11）在自己的 `hooks/<名>.ts` 里用 `registerLegacyCard` 登记本批每种 purpose 的转换器，不改 R1 的 `cards/legacy-cards.ts` 和 M2 的 `module/start.ts`。还原不了的卡留在旧分支上，旧分支改成调本批的处理函数；删旧分支要满足 2.13 节的条件。每批另写一个迁移测试 `test/adapters/channels/lark/legacy-cards/<名>.test.ts`，用例照下面“旧卡迁移测试”一节。
- **飞书侧独占文件**：第三波每批在飞书适配里只改自己名下的三个文件 `hooks/<名>.ts`、`cards/renderers/<名>.ts`、`bot/actions/<名>.ts`。这三组空文件由 M1、K1、K2 先建好并接进入口，第三波不用改入口。名字见 3.3 节的表。

### 3.2 每个交办

#### 第一波

**C1 契约类型和渠道注册表**（约 400 行）
- **目标**：2.2 节的 `contract.ts`、`registry.ts`。`registerChannel` 替实例接 `registerThreadSender`、`addNotificationSink`、`addAskSink`、`addViewSink`、`registerChannelOwner`，返回的撤销函数把五处都撤掉；`asks.ts` 的 `addAskSink`（约 167 行）、`addViewSink`（约 355 行）今天只往全局数组里推、没有撤销，改成照 `addNotificationSink` 返回幂等的撤销函数（从数组里删掉这一个，调两次不出错），调用方不用改；`sendTo` 切分和改写引用；`reach`；`receiveMessage`（从 `catalog/channels.ts` 的 `receive` 抽出来，行为一样）。
- **只动**：新建 `src/kernel/channels/contract.ts`、`src/kernel/channels/registry.ts`、`test/kernel/channels/registry.test.ts`；`src/kernel/asks/asks.ts` 只改 `addAskSink`、`addViewSink` 两个函数的返回值。
- **不动**：`asks.ts` 的其余部分、`notify.ts`、`inbox.ts`、`core/users.ts`、任何渠道实现。
- **验收**：新测试用假实例验证五处都接上；只有 `send`、`direct`、`owner` 的假实例：非静默通知发到本人（`owner()`）和在 `identities` 里绑了这个渠道的成员的私聊，静默的不发，不静默的替换通知发成新的一条，另一个 App 的通知不进来；带 `notice` 的假实例走它自己的 `notice`；`notice: false` 的假实例即使 `direct` 找得到收件人也收不到任何通知；撤销后再建提问、再展示，假实例的 `asks.show`、`view` 都不再被调用，撤销函数调两次不出错；两个 App 互不串、`sendTo` 按 `maxLength` 切分、`reach` 的顺序、`receiveMessage` 对未绑主人的私聊回提示、把 `spaceId` 和 `context` 原样交给 `answerFromChannel`（假实例传一个项目空间和两行前文，新会话的空间和这一轮的上下文对得上）。`test/kernel/channels/channels.test.ts`、`test/threads.test.ts` 不改就过。
- **依赖**：无。`asks.ts` 和第 3 期重叠，但 C1 只改两个登记函数的返回值，不碰第 3 期在改的建提问、回答和缺省用户那几段，可以现在开工；合并冲突时以第 3 期的版本为准再加回这两处返回值。

**D1 渠道相关的结构守卫**（约 300 行）
- **目标**：在 `scripts/structure-inventory.ts` 加三项带基线的清单，给后面每批当验收数字：渠道外直接写 SQL 读 `lark_*` 表的文件（只减不增）；渠道外读 `config.lark` 的文件（只减不增）；`lark-cli` 的写命令字面量（`--as user`、`+chat-create`、`+messages-send`）只能在 `src/adapters/channels/lark/` 下（现有 2 处进基线）。报告里渠道引入按文件列出引入的符号，格式和第一部分 1.1 节的表一致：按被引入的文件分组，含副作用引入和再导出，动态引入按 1.1 节说的三种写法解析，解析不出的标“整个模块”（今天只有 1.1 节手工补的三处）。加 `--channel-symbols` 只打印这张清单，第三波每批用它核对自己名下的行。
- **只动**：`scripts/structure-inventory.ts`、`scripts/structure-baseline.json`、`test/structure/inventory.test.ts`。
- **不动**：`src/`。
- **验收**：`test/structure/inventory.test.ts` 加三组用例（新增报错、减少只提示）；当前代码跑出 82、43、2 三个基线数。符号清单另加用例：`loops/rules/failure.ts` 得到 `messages/lark-send.ts：sendLark`，`kernel/identity/login/login.ts` 得到 `auth/lark.ts：副作用引入`，`main.ts` 的 `.then((m) => m.pollLark(app))` 解析出 `pollLark`，`jobs.ts` 传参的 `() => import(…lark-guest.ts)` 标“整个模块”；当前代码跑出的文件集合和 1.1 节的 64 行相同。
- **依赖**：无。

**C2 插件渠道和 OneBot 并进契约**（约 300 行）
- **目标**：`registerPluginChannel` 改成建一个实例（`send`、`direct`、`owner`，没有其它能力）再 `registerChannel`；两个实例都不提供 `notice`，通知由注册表的文本缺省发，删掉各自的 `addNotificationSink`，`direct` 照今天的收件人：本人用 `owner()`（OneBot 是 `onebot.ownerUserId`），成员查 `identities`；收消息走 `receiveMessage`。OneBot 同样改走 `registerChannel`，群消息写材料的逻辑留在原文件。`PluginChannel` 类型和插件 SDK 不变。
- **只动**：`src/kernel/modules/plugins/catalog/channels.ts`、`src/adapters/channels/onebot/onebot.ts`、`src/kernel/channels/common.ts`（只删搬走的重复代码）、新建 `test/adapters/channels/onebot/onebot-inbound.test.ts`。
- **不动**：`telegram.ts`、`core/users.ts`。
- **行为要保住的两项输入**：OneBot 群里被 @ 时传 `spaceId`（`groupSpaces[群]` 或 `defaultSpace`）和 `context`（群材料前 15 行，去掉这一条）；本人私聊传 `defaultSpace`（`onebot.ts` 约 90–111 行）。
- **验收**：`test/kernel/modules/providers/plugin-channels.test.ts`（含“通知给本人或成员的私聊”那条，约 69–80 行）、`test/loops/uidesign/figma-plugin-channel.test.ts`、`test/kernel/channels/channels.test.ts`（OneBot）、`test/threads.test.ts` 不改就过；新建 `test/adapters/channels/onebot/onebot-inbound.test.ts`（假 WebSocket 服务照 `channels.test.ts` 的写法）写两条：群里先发两句、本人再 @ 机器人，这一轮记下的上下文含前两句、会话建在 `groupSpaces` 配的空间；`defaultSpace` 设为一个项目空间后本人私聊发第一条，新会话的空间是它。
- **依赖**：C1。

**C3 Telegram 走契约，做提问卡、改卡、话题**（约 600 行）
- **目标**：2.10 节“必须做”的全部。拆成 `telegram/api.ts`（请求和假接口的注入点）、`telegram/bot.ts`（轮询、收消息）、`telegram/asks.ts`（提问卡和回调）。提问卡只接会话在 Telegram 上的提问和 `deliverTo` 指向 Telegram 的提问；没有会话的提问仍走通知（今天 Telegram 的通知 sink 照发文字），这样飞书和 Telegram 同时开时，给本人的提问仍先到飞书，和今天一样。
- **只动**：`src/adapters/channels/telegram/` 下的文件、新建 `test/adapters/channels/telegram/telegram.test.ts`。`startTelegram(app)` 的签名不变，`main.ts` 不用改。
- **不动**：`main.ts`、`asks.ts`。
- **行为要保住的输入**：本人的消息和群消息传 `spaceId: telegram.defaultSpace`（`telegram.ts` 约 70–78 行），由 Telegram 适配放进 `InboundMessage`。
- **验收**：新测试覆盖收发、认人、未绑主人提示、`defaultSpace` 设为项目空间时本人私聊的第一条消息建在那个空间、回答后改卡、失效后改卡、通知的 `replaces` 改原消息、话题里收发、`callback_query` 一律应答。`test/threads.test.ts` 里 Telegram 相关用例不改就过。
- **依赖**：C1。行为变化：Telegram 的提问从带编号文本变成按钮卡（3.4 节）。

#### 第二波

**M1 飞书模块清单和工具**（约 700 行，多是搬代码）
- **目标**：`src/adapters/channels/lark/module.ts`（id `lark`），清单部件照设计模块写成 `module/tools.ts`、`module/http.ts`、`module/data.ts`、`module/start.ts`、`module/cli.ts`，后四个先是空的。飞书的 24 个工具改 `moduleDef("lark")`，`app/tools/lark.ts` 搬进 `channel/tools/`；四个分组从 `src/agents/tool-help.ts` 搬进清单 `toolGroups`；`lark_send` 的常驻地位见第四部分，先保持在 `CORE_TOOLS`。建 `hooks/index.ts` 和 3.3 节表里的 14 个空 `hooks/<名>.ts`，随模块代码加载。登记进 `src/app/module-list.ts`、`src/app/module-code.ts`；Telegram、OneBot 各建一个只有配置分区和 `start` 的清单（实际启动仍在 `main.ts`，M2 再搬）。
- **只动**：`src/adapters/channels/lark/module.ts`、`module/*`、`hooks/*`、`channel/tools/*`（含搬来的 `app/tools/lark.ts`）、`adapters/channels/lark/tools/*`（`def` → `moduleDef`）、`src/app/agent-tools.ts`、`src/agents/tool-help.ts`、`src/app/module-list.ts`、`src/app/module-code.ts`、`src/adapters/channels/telegram/module.ts`、`src/adapters/channels/onebot/module.ts`。
- **不动**：`main.ts`、`kernel/agent/jobs.ts`、业务层。
- **验收**：`test/kernel/tools/tool-help.test.ts`、`test/kernel/tools/tool-groups.test.ts`、`test/esm.test.ts`、`test/kernel/module-code-boundaries.test.ts`、`test/adapters/channels/lark/` 下全部用例不改就过；新写 `test/adapters/channels/lark/module-off.test.ts`：`modules.disabled: ["lark"]` 时 `lark_*` 不在 `toolList()`、四个分组展开为空、写着 `group:lark-msg` 的角色仍能保存。清单减少 `src/app/tools/lark.ts`。
- **依赖**：无（可以和第一波并行，排在第二波是为了第一波只有渠道契约）。

**N1 模块认领核心的旧名称**（约 250 行）
- **目标**：2.7 节的 `legacyNames`。清单类型加这一项；`kernel/runs/handlers.ts` 和 `kernel/agent/role-catalog.ts` 的 `onModuleSync` 检查改成放行认领的名字，并检查“认领的名字已不在核心清单里”“同一个名字只有一个模块认领”；关着时认领的运行进 `disabledKinds`、角色进 `disabled`，和带前缀的名字走同一条路。这一项不搬任何飞书的东西，飞书的认领由 M2 写。
- **只动**：`src/kernel/modules/manifest.ts`（只加 `legacyNames`）、`src/kernel/runs/handlers.ts`、`src/kernel/agent/role-catalog.ts`（只改 `onModuleSync` 里的检查）、新建 `test/kernel/module-legacy-names.test.ts`。
- **不动**：`run-kinds.ts` 和 `role-catalog.ts` 的核心清单（M2 删）、任何模块的清单。
- **验收**：`test/kernel/module-roles.test.ts`、`test/kernel/module-off.test.ts`、`test/kernel/modules.test.ts` 不改就过。新测试用一个测试里的假模块认领一个旧运行名和一个旧角色名：（1）模块开着，先插进 `runs` 表的旧名运行由模块的处理函数执行；（2）模块关着重启，同一条排着的旧运行被标成取消，原因写模块已关闭；（3）`roleFile(旧角色名)` 开着时是模块的文件、关着时报 404，开着时角色在声明的分组里、`upkeepRoles` 里有它；（4）认领一个还在核心清单里的名字、两个模块认领同一个名字，`syncModules` 都抛错，错误里写出名字。
- **依赖**：无，第二波前段。

**M2 飞书的运行种类、角色、定时和启动进清单**（约 650 行，第二波后段）
- **目标**：`guest`、`lark-command`、`lark-resource-parse`、`curate`、`kb-scout` 五种运行进 `runKinds`、`kb-scout` 角色进 `roles`，六个名字都写进 `legacyNames` 认领，同时从 `run-kinds.ts` 和 `role-catalog.ts` 的 `coreRoles`、`coreGroups`、`coreUpkeep` 删掉；6 种定时和 `DEFAULTS` 里的飞书项进 `schedules`；`main.ts` 约 85–139、149、341–399、473–484 行的飞书部分进 `start`，`start` 里先调 R1 的 `migrateLegacyCards(app)`（同步），再 `startLarkBot`；`jobs.ts:36,58` 两处静态引入改成在 `start` 里登记（`kb-scout` 处理、`registerMentionChannel`）；Telegram、OneBot 的启动搬进各自的 `start`。
- **只动**：`src/main.ts`、`src/kernel/agent/jobs.ts`（只删这几处登记和引入）、`src/kernel/runs/scheduler.ts`（`DEFAULTS`）、`src/kernel/agent/run/run-kinds.ts`（只删五个名字）、`src/kernel/agent/role-catalog.ts`（只删 `kb-scout` 的三处）、`adapters/channels/lark/module.ts`（加 `legacyNames`、`roles`）、`adapters/channels/lark/docs/lark-knowledge.ts`（`kb-scout` 处理改由清单登记）、`module/data.ts`、`module/start.ts`、`adapters/channels/{telegram,onebot}/module.ts`。
- **不动**：`jobs.ts` 里回复进度、规则答案那几段（B5）。
- **验收**：`test/kernel/runs/schedule-stagger.test.ts`、`test/kernel/module-roles.test.ts`、`test/kernel/module-off.test.ts`、`test/adapters/channels/lark/lark-job-accounts.test.ts`、`lark-guest.test.ts`、`docs/lark-resource-parse.test.ts`、`test/loops/mentions/lark-mentions.test.ts` 不改就过；`test/kernel/agent/role-groups.test.ts` 不改就过；`test/adapters/channels/lark/module-off.test.ts`（M1 建的）加：关着时 6 种定时不在 `listSchedules`、`start` 不调；先在 `runs` 表插五种旧名的排队运行，关着模块重启后都标 `cancelled`、原因写模块已关闭，开着时照常执行；本人改过的 `kb-scout` 角色说明开着时仍生效、关着时用到它报模块已关闭；开着时 Agent 页的“采集与归档”组里有 `kb-scout`；用一个测试里登记的假转换器，经真实的模块 `start`（假客户端）启动：`migrateLegacyCards` 在假客户端建长连接之前返回（记两者的调用顺序），关着模块时不调。清单减少 `src/main.ts`。
- **依赖**：M1、N1、R1。**和第 3 期重叠**：`main.ts`、`jobs.ts` 是第 3 期这两天改得最多的文件，等第 3 期收尾再开。`role-catalog.ts` 前段归 N1，所以 M2 排在后段。

**M3 飞书的接口、命令行、多设备命令、登录方式进清单**（约 700 行）
- **目标**：`app/http/lark.ts` 和 `channel`/`platform` 下的 `http/capture.ts` 进 `module/http.ts`，规则从 `kernel/identity/routes.ts`、`routes/knowledge.ts` 搬进 `routes.rules`，旧地址进 `legacy`；`app/cli/lark.ts` 进 `module/cli.ts`；`peer-exec.ts` 里 `lark-*` 固定命令改由新扩展点 `peerCommands`（声明在 `src/kernel/peers/` 下，仍是固定清单加参数校验）由模块登记；`login.ts:12` 的副作用引入删掉，`auth/lark.ts` 在 `start` 里 `registerLoginProvider`；`providers.ts` 的 `connectable` 不再写死 `"lark"`，改成“已登记的登录方式里排第一个是飞书”的同等结果。
- **只动**：`src/app/http/lark.ts`（删）、`src/app/http/server.ts`、`src/kernel/identity/routes.ts`、`src/kernel/identity/routes/knowledge.ts`、`src/app/cli/lark.ts`（删）、`src/cli-main.ts`、`src/kernel/peers/peer-exec.ts`、新建 `src/kernel/peers/peer-commands.ts`、`src/kernel/identity/login/login.ts`、`src/kernel/identity/connections/providers.ts`、`adapters/channels/lark/module/http.ts`、`module/cli.ts`、`adapters/channels/lark/auth/lark.ts`。
- **不动**：业务层。
- **验收**：`test/kernel/identity/permissions.test.ts`（规则两边相等）、`test/kernel/module-routes.test.ts`、`test/kernel/peers/peer-commands.test.ts`、`test/kernel/identity/connections/connections.test.ts`、`login-resume.test.ts`、`test/adapters/channels/lark/lark-webapp.test.ts`、`lark.test.ts` 不改就过；`module-off.test.ts` 加：关着时 `/api/lark/*` 返回 404、`omem lark` 执行时拒绝、对端调 `lark-*` 命令报“没有这个命令”、登录页没有飞书。清单减少 `src/app/cli/lark.ts`、`src/app/http/lark.ts`、`src/kernel/peers/peer-exec.ts`、`src/kernel/identity/login/login.ts`。
- **依赖**：M1。**和第 3 期重叠**：`routes.ts`、`providers.ts`。

**K1 提问的投递地址、按能力退化和飞书渲染表**（约 450 行）
- **目标**：提问 `context.deliverTo?: ChatAddress`；`asks.ts` 的 `show` 退化分支（约 286–297 行）改成看会话是不是登记的渠道实例（2.5 节），删掉 `channel !== "web" && channel !== "cli" && !channel.startsWith("plugin:")` 这类写死判断；`LARK_SUGGESTION_FALLBACK_MS` 的按渠道判断改成实例声明；`lark-asks.ts` 的 `targetFor` 认 `deliverTo`，`askCard` 先查渲染表 `askRenderers`。建 `cards/renderers/index.ts` 和 3.3 节表里的空渲染文件。
- **只动**：`src/kernel/asks/asks.ts`（不碰约 511 行的 `larkApprover` 守卫，它到 L2 才删）、`src/adapters/channels/lark/cards/lark-asks.ts`、`cards/renderers/*`。
- **不动**：业务层。
- **验收**：`test/kernel/asks/asks.test.ts`、`web-asks.test.ts`、`ui-ask-others.test.ts`、`caller-approval.test.ts`、`test/adapters/channels/lark/cards/lark-asks-delivery.test.ts`、`lark-cards.test.ts`、`test/adapters/channels/lark/lark-answers.test.ts` 不改就过；新测试：`deliverTo` 指向某群时卡发到那个群、渲染表命中时用它的卡、没有 `asks` 能力的实例退成文本。
- **依赖**：C1、M1、F1（退化分支要靠 `channelOf(app, "lark")` 认出飞书会话）。**和第 3 期重叠**：`asks.ts`。

**K2 卡片回调按 purpose 拆文件**（约 500 行，纯搬代码）
- **目标**：`bot/lark-actions.ts` 的分派（约 164–531 行）改成按 purpose 查表，每组 purpose 的处理搬进 `bot/actions/<名>.ts`（名字和第三波的批对应）；`ask` 分支（约 190–216 行）搬进 `bot/actions/ask.ts`，留给 R1 接旧按钮。行为、回调返回的卡和提示一字不变。
- **只动**：`src/adapters/channels/lark/bot/lark-actions.ts`、新建 `bot/actions/*`。
- **不动**：业务层、`lark-send.ts`。
- **验收**：`test/adapters/channels/lark/guest-approval.test.ts`、`lark-answers.test.ts`、`cards/lark-message-action.test.ts`、`test/loops/rules/first-look-card.test.ts`、`test/loops/intake/watch-trial.test.ts`、`test/loops/intake/listen-meetings.test.ts`、`test/adapters/channels/lark/meeting-answers.test.ts`、`test/loops/mentions/mention-at.test.ts`、`test/kernel/agent/commands/command-gate-card.test.ts`、`test/loops/supervise/long-tasks.test.ts` 不改就过。
- **依赖**：无。**和第 3 期重叠**：`lark-actions.ts`。

**X1 内核和 context 用的扩展点**（约 500 行）
- **目标**：声明并由飞书登记（包一层现有函数）：`commandMounts`、`loginTroubles`（`src/kernel/agent/commands/channel-points.ts`）；`runFeedback`、`citationPositions`、`guestPolicy`（`src/kernel/channels/points.ts`）；`sourceImporters`（`src/context/sources/importers.ts`）。飞书侧写进 `hooks/commands.ts`、`hooks/kernel.ts`、`hooks/context.ts`、`hooks/sessions.ts`。
- **只动**：上面这些新文件和飞书 `hooks/` 下对应的四个文件。
- **不动**：调用方（第三波才换）。
- **验收**：`test/kernel/extension-points.test.ts` 不改就过；新测试：模块开着时各扩展点有一个处理者、关着时为空。
- **依赖**：C1、M1。

**X2 环节用的扩展点**（约 500 行）
- **目标**：声明并由飞书登记：`ruleActions`（`invite-bot`、`capture`、`meeting-bot`、`forward` 的回到私聊）、`ruleContext`、`permissionChecks`（`src/loops/rules/channel-points.ts`）；`watchChannels`（`src/loops/intake/channel-points.ts`，照 `MentionChannel` 的写法：`watch`、`unwatch`、`groupName`、`seedContext`、`captureNow`）；`assistantChannels`（`src/loops/chat/channel-points.ts`）。飞书侧写进 `hooks/rules-actions.ts`、`hooks/rules-context.ts`、`hooks/intake-chats.ts`、`hooks/chat.ts`。
- **只动**：上面这些新文件和飞书 `hooks/` 下对应的四个文件。
- **不动**：调用方。
- **验收**：同 X1。分层基线如果因为“适配引入环节的扩展点类型”上涨，按第四部分本人定的办法处理。
- **依赖**：C1、M1。

**E1 渠道事件**（约 300 行）
- **目标**：2.2 节的 `ChannelEvent` 和 `AppEvent` 的 `channel-events`；`RuleEvent` 的渠道部分搬进 `src/kernel/channels/events.ts`，`loops/rules/types.ts` 再导出；规则在 `src/loops/rules/channel-events.ts` 订阅并转给 `dispatchRuleEvents`；飞书的四处直接调用改成发事件。
- **只动**：新建 `src/kernel/channels/events.ts`、`src/loops/rules/channel-events.ts`；`src/core/app.ts`（只加事件类型）、`src/loops/rules/types.ts`、`adapters/channels/lark/lark-personal.ts`、`docs/lark-doc-events.ts`、`meetings/join.ts`；订阅文件的加载点（`src/loops/rules/engine.ts` 顶部一行引入）。
- **不动**：规则的其它文件。
- **验收**：`test/loops/rules/rules.test.ts`、`rule-doc-events.test.ts`、`rule-fast.test.ts`、`test/adapters/channels/lark/meeting-rules.test.ts` 不改就过。分层基线 `adapters:channels/lark>loops:rules` 减少。
- **依赖**：C1。和 B1 都碰 `engine.ts`，E1 在第二波、B1 在第三波，不冲突。

**F1 飞书实现渠道实例**（约 500 行）
- **目标**：`channel/instance.ts`：每个机器人一个实例（`lark`、`lark:<bot>`），提供 `send`、`direct`、`edit`、`openTopic`、`upload`、`react`、`readState`、`reactionsBy`、`chat`、`progress`、`thread`，内部调现有的 `sendLark`、`larkOwnerOpenId`、`lark-read.ts`、`lark-feedback.ts`、`lark-progress.ts`、`session.ts`。`asks`、`view` 由 F2 在第二波后段接上；F1 合进到 F2 合进之间，提问卡、展示块和通知仍由 `registerLarkAsks`、`larkNotificationOutlet` 直接接，和今天一样。所有飞书实例（`lark` 和 `lark:<bot>`）在 F1 里都写 `notice: false`，否则注册表会按 `direct` 再发一份文本，和旧出口的卡重复。`startLarkBot` 里 `registerChannel`。
- **只动**：新建 `adapters/channels/lark/channel/instance.ts`；`bot/lark-bot.ts`（登记一行和撤销）、`bot/lark-bots.ts`（多机器人的登记）。
- **不动**：`lark-asks.ts`、`lark-send.ts`、`bot/notifications.ts`。
- **验收**：`test/adapters/channels/lark/lark-bots.test.ts`、`lark-bot-content.test.ts`、`topic-root.test.ts`、`cards/lark-progress.test.ts`、`cards/lark-feedback.test.ts` 不改就过；新测试：假客户端下 `sendTo({channel:"lark",…})` 发出的请求和 `sendLark` 一样、`reach` 找到本人私聊；配了本人的 `ownerOpenId`、再配一个也写了 `ownerOpenId` 的额外机器人，发一条 `urgent` 的普通通知，假客户端只收到旧出口的一张卡，没有多出的文本消息。
- **依赖**：C1。

**F2 飞书实例接上提问、展示和通知**（约 300 行，第二波后段）
- **目标**：飞书主机器人的实例 `lark` 提供 `asks`、`view`、`notice`，删掉同功能的独立登记，让宿主走通用流程时飞书仍画今天的卡。`lark-asks.ts` 新加 `larkAskParts(app, ownerOpenId)`：设置模块内的 `registered`（`releaseDeferredAsks` 补发延后的卡要用它），返回 `{ asks, view }`，就是今天传给 `addAskSink`、`addViewSink` 的两段，`targetFor`、`deliveryPlan` 延后、`command-gate` 特判原样保留。`registerLarkAsks(app, ownerOpenId)` 保留，签名不变，改成只给测试用的包装：调 `larkAskParts`，再把两段登记到 `addAskSink`、`addViewSink`。今天有 9 个测试文件直接引入它、靠它登记 sink 和设置 `registered`，这样不用改。生产路径 `setupLarkBot` 只调 `larkAskParts`，交给实例；主实例的 `notice` 从 F1 的 `false` 换成包今天的 `larkNotificationOutlet(app).push`，延后、替换、只给本人看的群提醒都还在出口里；`bot/lark-bot.ts` 的 `setupLarkBot`（约 146–161 行）删掉 `registerLarkAsks(…)` 和 `addNotificationSink(n => outlet.push(n))` 两处，`setPushChannel` 和每 5 分钟的 `outlet.sendDeferred()` 留着。`lark:<bot>` 实例不提供这三项，`notice` 仍是 `false`（2.2 节）。登记顺序不变：仍在 `startLarkBot` 的同一位置，所以和别的渠道的先后和今天一样。
- **只动**：`adapters/channels/lark/channel/instance.ts`、`cards/lark-asks.ts`（只加 `larkAskParts`、把 `registerLarkAsks` 改成调它的包装）、`bot/lark-bot.ts`（只删两处登记、把三项交给实例）、新建 `test/adapters/channels/lark/lark-instance-asks.test.ts`。
- **不动**：`bot/notifications.ts`（B12 再改）、`asks.ts`、`notify.ts`、`lark-send.ts`、业务层、所有引入 `registerLarkAsks` 的测试。
- **验收**：`test/adapters/channels/lark/cards/lark-asks-delivery.test.ts`、`lark-cards.test.ts`、`test/adapters/channels/lark/lark-answers.test.ts`、`test/kernel/asks/ui-blocks.test.ts`、`test/kernel/asks/notify/notification-card.test.ts`、`notify-later.test.ts`、`test/context/items/item-notice.test.ts`、`test/loops/supervise/supervisor-notice.test.ts`、`test/adapters/channels/lark/lark-bots.test.ts` 不改就过；直接引入 `registerLarkAsks` 的 `test/adapters/channels/lark/cards/lark-credential-confirm.test.ts`、`test/kernel/agent/commands/command-gate-card.test.ts`、`test/loops/rules/rule-confirmation.test.ts`、`rule-run-as-lark.test.ts`、`test/loops/improve/behavior-changes.test.ts`、`test/loops/supervise/today.test.ts`、`test/loops/uidesign/uidesign-briefs.test.ts`（连同上面的 `lark-asks-delivery`、`lark-cards` 共 9 个）也不改就过。新测试用假客户端走真实的 `setupLarkBot`（写法照 `test/loops/chat/front-desk.test.ts`）：夜间延后的提问到点后由 `releaseDeferredAsks` 补发（证明生产路径也设置了 `registered`）；普通提问发出带按钮的卡；带 `fields` 的提问发出表单卡；修订后卡被改、回答或失效后卡被关；`show` 的展示块发成卡；一条通知发出卡，再发一条 `replaces` 它的通知时改原卡、不发新卡；配了额外机器人（带 `ownerOpenId`）时，一条通知仍只有主机器人的一张卡；夜间发的 `later` 通知照旧延后、到点由 `sendDeferred` 发出；调 F1 留下的撤销函数（M2 之后由模块停止时调）后，再建提问、再展示、再通知，假客户端收不到任何请求，三项处理者都已撤销。
- **依赖**：F1、K1（两者都改 `instance.ts` 或 `lark-asks.ts`，F2 等它们合进再开）。

**R1 旧卡换绑的登记点和执行器**（约 450 行，第二波后段）
- **目标**：2.13 节的 `cards/legacy-cards.ts`：`registerLegacyCard`、`migrateLegacyCards`（先按 `legacyCard` 去重，不看 purpose；再逐行事务换绑：先查已有提问，有就核对 handler 和回答名单后复用、不调 `convert`，没有才 `convert` 并建；条件更新；一行失败不影响别的行；三个数打一行日志）、`settleLegacyCard`。`bot/actions/ask.ts` 接旧按钮：行上有 `legacyPurpose` 时先调 `settleLegacyCard` 再重新读这一行；点击不是提问卡的格式（名字不是 `opt_N`、`approve`、`reject`，值不是 `ask:N`、`long-task:…`，没有提问字段的表单）时，先经登记的 `click` 换格式，再交给 `handleAskAction`。2.13 节表里的两处只读查询（`pending.ts`、`listen-first-look.ts`）改成同时认 `purpose = 'ask'` 且提问的 `context.handler` 是原名的卡。这一项不登记任何真实的转换器，第三波才登记，所以合进后线上什么都不换绑。
- **只动**：新建 `adapters/channels/lark/cards/legacy-cards.ts`；`bot/actions/ask.ts`（只加旧按钮换格式的一段）；`src/context/items/pending.ts`、`src/loops/intake/listen-first-look.ts`（只改各自那一条查询的条件）；新建 `test/adapters/channels/lark/legacy-cards.test.ts`。
- **不动**：`module/start.ts`（M2 调它）、`lark-asks.ts`、`lark-send.ts`、`asks.ts`、`hooks/*`。
- **验收**：`test/adapters/channels/lark/lark-answers.test.ts`、`cards/lark-asks-delivery.test.ts`、`test/loops/intake/watch-trial.test.ts`、`test/loops/rules/first-look.test.ts`、`first-look-card.test.ts`（这两个引入了 `listen-first-look.ts`）、`test/context/items/pending.test.ts` 不改就过。新测试用测试里登记的假 purpose 和假 handler，不依赖任何业务：
  - 插一条旧版 open 记录，调两次 `migrateLegacyCards`：只有一条提问，`context.legacyCard` 是这条记录，记录的 `id`、`message_id` 不变，`purpose` 变 `ask`，`payload` 原有的键都在；假客户端没收到请求。
  - 经 `actOnCard`（真实回调入口）点旧按钮：`click` 被调、handler 跑一次、提问 answered、`answered_by` 是点的人；不在 `allowed` 里的人点，提示和今天一样；网页先答、再点旧按钮，得到“已经处理过了”，handler 仍只跑一次。
  - `convert` 返回 null、handler 没登记、回答名单和 `allowedUsers` 不等这三种：记录原样，没有提问，点击进假 purpose 的旧分支。
  - `convert` 第一次抛错：这一行不变，同一批的另一行照换；第二次调换好，总共两条提问。
  - 别的设备换绑过、本机还没换：先插一条 `context.legacyCard` 是这条记录、回答名单和 `allowed` 相同的 pending 提问，记录仍是旧 purpose，调两次 `migrateLegacyCards`：仍只有这一条提问，`convert` 没被调，记录换绑到它（`payload.askId` 是它的 id）。已有的那条已经答过时，照样绑上，点旧按钮得到“已经处理过了”，handler 不跑。
  - 复用的提问权限对不上：已有提问的回答名单比 `allowed` 多一个人（或少一个人），调两次：记录原样仍是旧 purpose，计入 `kept`，没有新建提问，点击进旧分支、权限照旧。handler 没登记时同样不换绑。
  - 两台设备都换绑过：记录已是 `ask`、指向提问 A；再插一条同一 `legacyCard`、`created_at` 更早的 pending 提问 B（模拟拉回来的）。调 `migrateLegacyCards`：A 变成失效，原因是“同一张旧卡的重复提问”，记录改指 B；再调一次没有变化。换一个顺序（B 比 A 晚）时保留 A、作废 B，记录不变。`created_at` 相同时按 `id` 选，两个库里各跑一遍选出同一条。
  - 运行中拉回重复提问：同上插好 B 后不重启，直接经 `actOnCard` 点旧按钮：先完成去重，由 B 回答，handler 只跑一次，A 已失效。
  - `listen-first-look.ts`、`pending.ts` 的查询：换绑过的 `watch-draft` 假卡仍算“有等确认的草稿”，计数和换绑前一样。
- **依赖**：M1（`hooks/index.ts` 加载顺序）、K1（渲染表，回答后的卡由它画）、K2（`bot/actions/ask.ts`）。

#### 第三波（业务层，按引入方模块分批）

下表每批的“飞书侧”是它独占的三个文件（3.3 节）。“搬家”指把代码从环节搬进飞书适配，或反过来。把卡改成提问的批（B2、B4、B7、B8、B10、B11）还要处理**旧卡**：升级时还开着的这类 `card_interactions`，能完整还原的由 R1 的执行器在启动时换绑成提问（同一条飞书消息、同样的卡面），还原不了的留在旧分支上、权限不变。每批只登记自己的转换器，做法见 2.13 节，测试见表后的“旧卡迁移测试”。

| 批 | 只动（业务层） | 做什么 | 清单减少 | 不改就过的测试 | 依赖 | 和第 3 期重叠 |
| --- | --- | --- | --- | --- | --- | --- |
| **B1 规则·动作和检查**（约 600） | `loops/rules/actions.ts`、`forward.ts`、`engine.ts`、`permissions.ts` | `invite-bot`、`capture`、`meeting-bot`、转发回私聊走 `ruleActions`；`forward.ts` 的以本人身份建群搬进飞书 `identity/forward-group.ts`；`chatBots` 走 `inst.chat`；飞书权限检查走 `permissionChecks`；`linkIsDoc` 随文档事件留在飞书 | 4 | `rule-forward`、`rules`、`rule-run-as-lark`、`rule-destinations`、`rule-accounts`、`rule-space` | X2、E1 | `actions.ts`、`engine.ts` |
| **B2 规则·卡片**（约 700） | `loops/rules/script.ts`、`probes/probes.ts`、`listen/first-look.ts` | `rule-script`、`probe-proposal`、`first-look` 三种卡改成提问 + 渲染器 | 3 | `first-look-card`、`first-look`、`rule-confirmation`、`rule-handoff` | K1、K2、F1、F2、R1、M2 | `script.ts`、`first-look.ts` |
| **B3 规则·上下文和失败**（约 500） | `loops/rules/context.ts`、`fast.ts`、`failure.ts`、`listen/to-listen.ts` | `fromCli` 和本人搜索的每分钟检查（`fast.ts` 的飞书部分）搬进飞书，规则经 `ruleContext` 取；失败通知走 `sendTo`；`to-listen.ts` 的群名走 `watchChannels` | 4 | `rule-fast`、`rule-failures`、`rules` | X2、F1 | — |
| **B4 运行时·命令和凭据**（约 700） | `kernel/agent/commands/command-executor.ts`、`command-mounts.ts`、`command-trouble.ts`、`command-gate.ts`、`credentials/credential-confirm.ts`、`accounts/member-run-ai.ts` | 沙箱挂载走 `commandMounts`；重登走 `loginTroubles`；命令审批卡改由渲染器画（ask 已存在，删掉另发的那张和 `command-gate` 交互），`command-gate.ts` 约 625 行找审批卡的查询改成认 `purpose = 'ask'`；凭据确认卡、AI 登录卡改成提问或通知 | 6 | `command-gate`、`command-gate-card`、`command-executor`、`command-trouble`、`caller-approval`、`lark-command-sandbox`、`cards/lark-credential-confirm` | X1、K1、K2、F2、R1、M2 | — |
| **B5 运行时·会话和任务**（约 500） | `kernel/agent/jobs.ts`、`run/runs.ts`、`session/sessions.ts`、`session/turn-others.ts` | 回复进度走 `inst.progress`；规则答案回到触发消息走 `sendTo`；`withBot` 删掉；`larkScope`、`groupReplyNote`、`lookedAbout` 走 `inst.thread`；`guestSpaces` 走 `guestPolicy`；`adapters/channels/lark/session.ts` 随之删除（飞书侧归本批） | 4 | `test/threads.test.ts`、`test/kernel/agent/sessions/*`、`lark-job-accounts`、`topic-root`、`cards/lark-progress`、`cards/lark-cot` | M2、X1、F1 | `jobs.ts`、`sessions.ts` |
| **B6 关注·群聊**（约 500） | `loops/intake/listen-first-look.ts`、`listen-http.ts`、`listen-member.ts`、`listen-triage.ts` | `prefilterBatch`、`watchBatchLimit` 从 `lark-watch.ts` 搬回 `loops/intake`（飞书侧改 `messages/lark-watch.ts`，归本批）；群名、上下文、是否在群走 `watchChannels` 和 `inst.chat` | 4 | `watch-prefilter`、`listen-member`、`listen`、`listen-items`、`watch-experience` | X2、F1 | — |
| **B7 关注·会议和试运行卡片**（约 700） | `loops/intake/listen-meetings.ts`、`meeting-answers.ts`、`watch-trial.ts` | `listen-meeting`、`meeting-answer`、`watch-brief`、`watch-draft`、`watch-promote` 改成提问 + 渲染器；会议数据经飞书扩展取 | 3 | `listen-meetings`、`listen-meetings-run`、`watch-trial`、`meeting-answers`、`meeting-rules` | K1、K2、X2、F2、R1、M2 | — |
| **B8 对话**（约 400） | `loops/chat/assistants.ts`、`commands.ts`、`front-desk.ts`、`front-separate.ts` | 成员助手的机器人走 `assistantChannels`；`/watch` 走 `watchChannels`；模型卡改成提问 + 渲染器；访客空间走 `guestPolicy`；另开话题走 `inst.openTopic` | 4 | `assistants`、`front-desk`、`front-owner-login`、`one-message`、`test/threads.test.ts` | X1、X2、F1、K1、F2、R1、M2 | — |
| **B9 持续跟进**（约 400） | `loops/situations/chat.ts`、`escalations.ts`、`instances.ts`、`tools.ts` | 升级消息走 `sendTo` + `@名字`；访客额度和“群里真人提问”走 `guestPolicy`；读群走 `inst.chat` | 4 | `situation-escalations`、`situations-chat`、`situation-instances`、`situation-claim` | X1、F1 | — |
| **B10 有人找你**（约 600） | `loops/mentions/mention-reply.ts`、`mention-card.ts` | 回复的实现（三人群、带署名、经豆包、草稿卡）搬进飞书 `messages/mention-reply.ts`，作为 `MentionChannel.reply` 的实现；环节只留和渠道无关的部分；草稿卡改成提问 + 渲染器；`mention-reply.ts` 约 240 行“本人自己回了就关卡”的扫描同时关掉换绑过的旧卡和新提问。飞书侧还改 `messages/lark-mentions.ts`（归本批） | 2 | `lark-mentions`、`mention-at`、`mention-triage-many`、`mention-wording`、`reply-ladder`、`reply-learn`、`test/kernel/identity/mention-jobs.test.ts` | K1、K2、F2、R1、M2 | — |
| **B11 长任务、编码、流程**（约 500） | `loops/supervise/long-task-card.ts`、`supervisor-report.ts`、`loops/coding/code.ts`、`loops/flows/reconcile.ts` | 长任务卡改成提问 + 渲染器（暂停等走 `ui.actions`；旧卡的七个操作要映射成 `pause`、`resume` 以外的旁路值时，改 `bot/actions/ask.ts` 里那条 `long-task:` 正则，第三波这个文件只归 B11）；编码进度改成发 `app.events` 事件，飞书 `registerCodeProgress` 订阅；对账的“发草稿到群”走 `sendTo`，“机器人在不在群”走 `inst.chat`；`supervisor-questions`、`supervisor-brief`、`supervisor-ai` 三个提问改传 `decision: { action: "identity.use", ownerId: task.userId }`，不再写 `larkApprover`（2.6 节）。新测试：成员名下长任务的这三个提问，本人或管理员来答被拒（403），成员停用后也答不了，成员自己答照常处理 | 4 | `long-tasks`、`supervisor`、`supervisor-notice`、`cards/lark-code-progress`、`code-chain`、`test/loops/flows/flow-reconcile.test.ts` | K1、K2、F1、F2、R1、M2 | — |
| **B12 context**（约 600） | `context/items/item-notification.ts`（搬走）、`context/memory/gaps.ts`、`context/profiles/profiles.ts`、`profile-jobs.ts`、`context/sources/import.ts`、`context/work/work-state-job.ts` | 通知卡四个函数搬进飞书 `cards/notification-cards.ts`，飞书侧改 `bot/notifications.ts`（归本批）；运行反馈走 `runFeedback`；导入走 `sourceImporters`；`messageText` 换成读材料行 | 6 | `item-notice`、`item-push`、`test/kernel/asks/notify/notification-card.test.ts`、`test/context/profiles/private-jobs.test.ts`、`cards/lark-feedback`、`test/context/sources/import/import-process.test.ts` | X1、K2、F2 | — |
| **B13 内核其它**（约 450） | `kernel/asks/notify-gate.ts`、`notify-read.ts`、`kernel/channels/citations.ts`、`kernel/identity/visibility.ts`、`kernel/modules/plugins/services/notifier.ts` | 已读和表情走 `readState` / `reactionsBy`；消息位置走 `citationPositions`；`feishuBase` 和文档权限判断搬进飞书 `platform/`；`larkReachable` 换成 `reach` | 5 | `notify-gate`、`notify-read`、`notify-reactions`、`test/context/sources/citations/cite-answers.test.ts`、`visibility`、`test/kernel/modules/plugin-services.test.ts` | X1、F1、M3 | — |
| **B14 豆包和远程**（约 300） | `adapters/backends/doubao/doubao-send.ts`、`doubao.ts`、`adapters/remote/demos.ts` | 经豆包发飞书私聊搬进飞书模块，豆包能力经豆包模块的 `api.ts`（第四部分要定）；`doubao.ts` 查 lark-cli 权限的诊断搬进飞书；`demos.ts` 的群名走 `inst.chat` | 3 | `test/adapters/backends/doubao/*`、`test/loops/intake/demos.test.ts`、`test/loops/mentions/lark-mentions.test.ts` | F1、B10（三人群和带署名回复已在飞书） | — |
| **B15 身份·网页应用登录和同事授权**（约 600） | `kernel/identity/http.ts`、`kernel/identity/login/login.ts`、`kernel/identity/routes.ts`（只换两条规则）、`kernel/identity/connections/providers.ts`（只加两个可选项）、`connections/connections.ts`、`connections/connection-sharing.ts`（只换引入）、`connections/grants.ts`（搬走）、新建 `connections/holders.ts`、`web/src/lark/LarkApp.vue`（只改读会话的一个字段） | 2.6 节后两条：`holders.ts` 给内核判断外部持有人；`grants.ts` 搬进飞书 `identity/grants.ts`；`larkAppLogin` 改成通用的 `appLogin(app, provider, code)`；两条路由改成带 `:provider`；会话接口的 `larkApp` 换成 `appLogin`；`docCaptureOf`、`setDocCapture` 的两个接口搬进飞书模块路由（原在 B13）。飞书侧改 `auth/lark.ts`（提供 `appLogin`、`grant`）、新建 `identity/grants.ts`、`tools/documents.ts`（只改 `grants` 的引入路径）、`module/http.ts`（加文档采集设置的路由） | 1（`kernel/identity/http.ts`） | `test/adapters/channels/lark/lark-webapp.test.ts`、`lark.test.ts`、`test/kernel/identity/connections/connections.test.ts`、`login-resume.test.ts`、`test/kernel/identity/permissions.test.ts`、`test/adapters/channels/lark/docs/lark-doc-filter.test.ts`、`lark-wiki.test.ts`；新测试见下 | M3 | `login.ts`、`providers.ts`、`kernel/identity/http.ts` 可能和第 3 期的设置层级、登录入口改动相邻，第三波本来就在第 3 期收尾之后 |

**旧卡迁移测试**（B2、B4、B7、B8、B10、B11 各写一个 `test/adapters/channels/lark/legacy-cards/<名>.test.ts`，本批每种 purpose 都过一遍）

现有的新卡测试照常不改就过，这几条另写，不能用新卡测试代替。旧记录照本批发卡代码今天写的样子插（`payload`、`allowed`、`bot`、`message_id`），能还原和还原不了的各一组。启动走真实的飞书模块 `start`（假客户端，`setLarkCliForTests`），中间停一次。

| 用例 | 步骤 | 期望 |
| --- | --- | --- |
| 换绑只做一次 | 插一条能还原的旧记录 → 启动 → 停 → 再启动 | `asks` 里只有一条 `context.legacyCard` 是它的提问；记录的 `id`、`message_id` 不变，`purpose` 是 `ask`，`payload.askId` 指向那条提问；假客户端没有发卡、改卡请求 |
| 旧按钮照常生效 | 经 `actOnCard` 用旧卡上每个按钮的原值点（表单卡带原来的表单值） | 每个按钮都映射到对应回答；处理函数只跑一次，效果和今天旧分支同样输入的效果一样；回给飞书的卡和今天这一步回的卡一样 |
| 权限一样 | 不在 `allowed` 里的人点；网页上不在名单里的用户答；名单里的用户在网页上答完再点旧按钮 | 前两个和今天一样被拒（飞书提示原文、网页 403）；第三个得到“已经处理过了”，处理函数一共只跑一次 |
| 失败能再试 | 处理函数第一次抛错，再点一次 | 和今天旧分支一样卡还能点，第二次成功 |
| 还原不了的留在旧分支 | 插一条还原不了的旧记录（缺键的 payload，或 `allowed` 里有换不出用户的 open_id）→ 启动两次 → 点旧按钮 | 没有新提问；记录的 `purpose`、`payload`、`status` 原样；点击进旧分支，权限、效果、回的卡和今天一样，处理函数只跑一次 |
| 换绑失败下次再试 | 让本批的 `convert` 第一次启动时抛错 → 启动 → 再启动 | 第一次后记录原样、同批别的记录照换；第二次后换好，提问总数等于记录数 |
| 别的设备换绑过 | 插一条能还原的旧记录，再插一条 `context.legacyCard` 是它的 pending 提问（照本批转换器建出的样子，模拟拉数据带回来）→ 启动 → 再启动 | 两次后仍只有这一条提问；记录换绑到它（`purpose` 是 `ask`，`payload.askId` 是它的 id）；点旧按钮由它回答，权限和今天一样，处理函数只跑一次 |
| 复用的提问权限对不上 | 同上，但拉回来的提问回答名单和 `allowed` 换出的用户不同 → 启动两次 | 不换绑：记录原样，点击进旧分支，权限和效果同今天 |
| 两台设备都换绑过 | 先启动一次完成换绑，再插一条同一 `legacyCard`、`created_at` 更早的 pending 提问 → 再启动 | 只剩更早那条 pending，另一条失效；记录指向更早那条；点旧按钮处理函数只跑一次 |
| 不按 purpose 查丢卡 | 本批 purpose 出现在 2.13 节“按 purpose 查卡片”表里的，换绑后跑那处查询 | 结果和换绑前一样 |

**B15 的兼容和验收**
- **旧地址和旧会话**：`POST /api/auth/lark/app`、`GET /api/auth/lark/grant/<票据>` 落在新的带参数路由上，路径不变；已经发出去、半小时内有效的授权链接照常能用（票据仍在 `kv` 的 `lark_grant:*`）；网页应用登录的会话 `via` 仍是 `lark-app`（`${provider}-app`）；连接表里 `lark:<open_id>` 的持有人不改。
- **新测试**（`test/kernel/identity/connections/holders.test.ts`、`test/adapters/channels/lark/lark-grant.test.ts`）：外部持有人的连接失效时不发通知、不能共享、不在成员列表里；用旧地址打开授权链接、完成授权后连接存在 `lark:<open_id>` 下，别人拿这个链接完成会被拒；网页应用登录走旧地址仍能建会话；飞书模块关着（登录方式没登记）时，两条旧地址返回“没有这个登录方式”，会话接口的 `appLogin` 里没有 `lark`；`src/kernel/` 下不再引入飞书的 `grants.ts`。

#### 第四波

**L1 配置段移出核心**（约 600 行）
- **目标**：2.8 节第二步。`lark` schema 从 `kernel/config/channels.ts` 移到飞书模块的 `config`；设置分区和 `settings-sections.ts` 的飞书项随清单；`core/users.ts` 的 `configuredOwner` 只看登记的 `owner()`；`capture-space.ts` 的 `lark.capture.space` 经扩展点由飞书给缺省；`app/http/settings.ts` 的私聊指令开关移进飞书模块的设置接口；`app/setup/channels.ts` 的飞书部分按 `moduleEnabled("lark")` 显示；Telegram、OneBot 的配置段同样移进各自清单。
- **只动**：`src/kernel/config/channels.ts`、`src/kernel/identity/settings-sections.ts`、`src/core/users.ts`、`src/kernel/identity/capture-space.ts`、`src/app/http/settings.ts`、`src/app/setup/channels.ts`、三个渠道模块的清单。
- **验收**：D1 的“读 `config.lark` 的文件”清单为 0；`test/kernel/module-config.test.ts`、`test/kernel/identity/users.test.ts`、`test/kernel/config/*` 不改就过；新测试：`config.json` 里有 `lark` 键时关着模块保存别的设置不丢。清单减少 `src/app/setup/channels.ts`。
- **依赖**：第三波全部，其中 B15 清掉内核身份里读 `lark.webApp` 的两处（`larkAppLogin`、会话接口的 `larkApp`），不然删掉 `Config.lark` 后类型检查不过。**和第 3 期重叠**：`users.ts`、`capture-space.ts`、`app/http/settings.ts`。

**L2 删掉 `larkApprover`**（约 300 行）
- **目标**：2.6 节表里 L2 的四处：`answerAsk` 约 511 行的守卫删掉；`held` 的参数和 context 键改成 `identityOwner`，飞书的 `tools/documents.ts`、`tools/invites.ts` 跟着改参数名；`setApprovalExecutor` 改经 `identityOwnerOf` 取审批人；`recipients.ts` 加 `identityOwnerOf`，没有 `answerPolicy` 的旧提问按身份主人补算名单。
- **只动**：`src/kernel/asks/asks.ts`（只删守卫）、`src/kernel/asks/recipients.ts`、`src/kernel/tools/approval.ts`、`src/agents/tools.ts`（只改执行器那一段）、`adapters/channels/lark/tools/documents.ts`、`tools/invites.ts`（只改 `held` 的调用）、新建 `test/kernel/asks/identity-owner.test.ts`。
- **不动**：`supervisor-report.ts`（B11 已改）、`ToolContext` 的 `larkUserId`、`larkApproved`。
- **验收**：`test/kernel/asks/caller-approval.test.ts`、`asks.test.ts`、`test/kernel/decisions.test.ts`、`test/kernel/asks/decision/*`、`test/adapters/channels/lark/lark-cli-tools.test.ts`、`lark-invite.test.ts`、`test/loops/rules/rule-run-as-lark.test.ts`、`test/loops/supervise/supervisor.test.ts` 不改就过。新测试：（1）委托审批（本人的运行用成员的飞书身份调 `lark_doc_*`）：本人来答被拒，成员停用后答不了、执行器返回“审批人或运行成员已变化”，成员答了照常执行且 `approvedBy` 是成员、`larkApproved` 为真；（2）`lark_invite` 指定本人为身份主人时同样只有本人能答；（3）直接插一条 context 只有 `larkApprover`、没有 `answerPolicy` 的旧提问，仍只有那位成员能答，成员停用后谁都答不了；（4）`src/` 下 `larkApprover` 只出现在 `identityOwnerOf` 里。
- **依赖**：B11、M1（飞书工具已搬进模块）。**和第 3 期重叠**：`asks.ts`、`src/agents/tools.ts`、`kernel/tools/approval.ts`。

**Z1 场景 A 端到端**（约 400 行）
- **目标**：一个端到端测试：`modules.disabled: ["lark"]`、Telegram 开着（假 Bot API），经真实的 `boot` 路径在单独的进程里起服务（写法照 `test/kernel/module-off-native.ts`）。配置里放一段类型不对的 `lark`（比如 `appId: 123`），用来证明没人解析它。
- **只动**：新建 `test/scenarios/channel-a.test.ts`、它起的子进程脚本 `test/scenarios/channel-a-native.ts`（必要的假 Bot API 放 `test/fake-telegram.ts`）。
- **验收**（全部在这一个测试里）：
  - 本人在 Telegram 私聊发问，`test/fake-acp-agent.ts` 回答，回复发回同一私聊。
  - Agent 调 `ask_user` 带三个选项，Telegram 收到按钮卡；点第二个，Agent 拿到选择，卡被改成“已回答”。
  - 带 `fields` 的提问退成文本加网页链接。
  - 一条 `notify` 发到本人的 Telegram 私聊。
  - **不暴露**：工具表里没有 `lark_*`，四个飞书分组展开为空；`/api/lark/*` 返回 404；`listSchedules` 里没有 `lark-*`；`roleNames` 里没有 `kb-scout`；登录页没有飞书，`POST /api/auth/lark/app` 返回“没有这个登录方式”；`omem lark` 执行时拒绝。
  - **不启动**：飞书清单的 `start` 没被调：`channelList(app)` 里只有 `telegram`，没有 `lark` 实例，“有人找你”的渠道里没有飞书，`pushesToOwner(app)` 为假。
  - **不解析配置**：服务照常起来；`app.config` 里那段 `lark` 原样保留，没有经飞书的 schema 解析（`moduleConfig` 对关着的模块直接抛错，`kernel/modules/config.ts` 约 6–10 行，没有代码调到它）。
  - **注意**：进程会加载飞书目录下的清单 `module.ts`，以及 `src/app/module-code.ts` 静态引入的飞书工具登记文件（它们再引入飞书的实现）。这符合方案第 4 节“关掉一个模块”的定义（不注册、不启动、配置段不读），Z1 不断言飞书目录零加载。要做到零加载，得先把 `module-code.ts` 改成按启用集合动态加载，那是另一件事（4.2 节）。
- **依赖**：全部。

### 3.3 热点文件归属表

同一波里一个文件只归一个交办；第二波分前段和后段（后段是 R1、M2、F2），各算一段。没列出的文件只有一个交办会碰。

| 文件 | 第一波 | 第二波 | 第三波 | 第四波 |
| --- | --- | --- | --- | --- |
| `src/kernel/channels/registry.ts`、`contract.ts` | C1 | — | — | — |
| `src/kernel/channels/common.ts` | C2 | — | — | — |
| `scripts/structure-inventory.ts`、`structure-baseline.json` | D1 | 合并的人更新基线 | 合并的人更新基线 | 合并的人更新基线 |
| `src/main.ts` | — | 后段 M2 | — | — |
| `src/kernel/agent/jobs.ts` | — | 后段 M2 | B5 | — |
| `src/kernel/asks/asks.ts` | C1（只改 `addAskSink`、`addViewSink`） | K1 | — | L2（只删 `larkApprover` 守卫） |
| `src/kernel/asks/recipients.ts`、`src/kernel/tools/approval.ts`、`src/agents/tools.ts` | — | — | — | L2 |
| `adapters/channels/lark/tools/documents.ts` | — | M1（`def` → `moduleDef`） | B15（只改 `grants` 的引入路径） | L2（只改 `held` 的调用） |
| `adapters/channels/lark/tools/invites.ts` | — | M1（`def` → `moduleDef`） | — | L2（只改 `held` 的调用） |
| `src/kernel/identity/http.ts`、`connections/connections.ts`、`connections/connection-sharing.ts`、`connections/grants.ts` | — | — | B15 | — |
| `src/kernel/identity/login/login.ts`、`connections/providers.ts`、`adapters/channels/lark/auth/lark.ts` | — | M3 | B15 | — |
| `loops/supervise/supervisor-report.ts` | — | — | B11 | — |
| `src/kernel/identity/routes.ts` | — | M3 | B15（只换两条 `/api/auth/lark/*` 规则） | — |
| `src/app/agent-tools.ts`、`src/agents/tool-help.ts` | — | M1 | — | — |
| `src/core/app.ts` | — | E1 | — | — |
| `src/core/users.ts` | — | — | — | L1 |
| `src/loops/rules/engine.ts` | — | E1（一行引入） | B1 | — |
| `src/loops/rules/types.ts` | — | E1 | — | — |
| `adapters/channels/lark/module.ts` | — | M1；后段 M2（加 `legacyNames`、`roles`） | — | L1（配置） |
| `module/tools.ts` | — | M1 | — | — |
| `module/data.ts`、`module/start.ts` | — | 后段 M2（`start` 里先调 `migrateLegacyCards`，再 `startLarkBot`） | — | — |
| `adapters/channels/lark/cards/legacy-cards.ts` | — | 后段 R1 | —（各批只在自己的 `hooks/<名>.ts` 里调 `registerLegacyCard`） | — |
| `bot/actions/ask.ts` | — | K2（建）；后段 R1（接旧按钮） | B11（只改 `long-task:` 正则） | — |
| `src/context/items/pending.ts` | — | 后段 R1（只改草稿那条查询） | — | — |
| `src/loops/intake/listen-first-look.ts` | — | 后段 R1（只改约 150 行那条查询） | B6 | — |
| `src/kernel/modules/manifest.ts`、`src/kernel/runs/handlers.ts` | — | N1 | — | — |
| `src/kernel/agent/role-catalog.ts` | — | N1；后段 M2 | — | — |
| `src/kernel/agent/run/run-kinds.ts`、`src/kernel/runs/scheduler.ts` | — | 后段 M2 | — | — |
| `module/http.ts`、`module/cli.ts` | — | M3 | B15（加文档采集设置的路由） | — |
| `bot/lark-actions.ts` | — | K2 | — | — |
| `bot/lark-bot.ts` | — | F1；后段 F2 | — | — |
| `bot/lark-bots.ts` | — | F1 | — | — |
| `channel/instance.ts` | — | F1；后段 F2 | — | — |
| `cards/lark-asks.ts` | — | K1；后段 F2（加 `larkAskParts`，`registerLarkAsks` 改成包装） | — | — |
| `messages/lark-send.ts` | — | — | — | — |
| `lark-personal.ts`、`docs/lark-doc-events.ts`、`meetings/join.ts` | — | E1 | — | — |
| `messages/lark-watch.ts` | — | — | B6 | — |
| `messages/lark-mentions.ts` | — | — | B10 | — |
| `bot/notifications.ts` | — | —（F2 只在 `lark-bot.ts` 里把 `larkNotificationOutlet` 交给实例） | B12 | — |
| `session.ts` | — | — | B5（删除） | — |
| `hooks/index.ts` | — | M1 | — | — |

**飞书侧按批独占的文件**（M1 建 `hooks/`，K1 建 `cards/renderers/`，K2 建 `bot/actions/`；X1、X2 在第二波往 `hooks/` 里写包装）

| 名 | `hooks/<名>.ts` 第二波写的 | 第三波归 | `cards/renderers/<名>.ts`、`bot/actions/<名>.ts` 第三波归 |
| --- | --- | --- | --- |
| `rules-actions` | X2 | B1 | — |
| `rules-cards` | — | B2 | B2 |
| `rules-context` | X2 | B3 | — |
| `commands` | X1 | B4 | B4 |
| `sessions` | X1 | B5 | — |
| `intake-chats` | X2 | B6 | — |
| `intake-meetings` | — | B7 | B7 |
| `chat` | X2 | B8 | B8 |
| `situations` | — | B9 | B9（只用 `bot/actions/situations.ts`：`draft` 分支里对持续跟进的调用换成扩展点；`draft` 卡仍是飞书自己的卡，不改成提问、不换绑） |
| `mentions` | — | B10 | B10 |
| `supervise` | — | B11 | B11 |
| `context` | X1 | B12 | B12（通知卡上的 `agent` 按钮） |
| `kernel` | X1 | B13 | — |
| `doubao` | — | B14 | — |

**第一波现在就能开工的**：C1、D1。C1 合进后 C2、C3 并行。M1、K2、E1、F1 不碰第一波的文件，人手够时可以提前。第二波后段里 R1 先合，M2 接着合（它调 R1 的执行器），F2 和它们不碰同一个文件、可以并行。第三波凡是把卡改成提问的批（B2、B4、B7、B8、B10、B11）都等 F2、R1、M2 合进：新提问一定经飞书实例画卡，旧卡有登记点和启动入口。

### 3.4 会改行为的地方

默认行为不变。下面几处会变，单列。

| 地方 | 改前 | 改后 | 交办 |
| --- | --- | --- | --- |
| Telegram 的提问 | 带编号的文本，回数字作答 | 按钮卡，回答后卡改成“已回答”；带表单的仍是文本加链接 | C3 |
| 飞书和 Telegram 都开时，会话在 Telegram 上的宿主提问（带 `handler` 的，如评审计划、确认推送） | 只有飞书有提问 sink，`targetFor` 发到本人的飞书私聊（`lark-asks.ts` 约 254–266 行） | 提问按实例登记的顺序问，Telegram 在 `main.ts` 里先启动（约 465 行，飞书约 479 行），会在 Telegram 会话里画按钮卡 | C3。要保持旧行为，就让 Telegram 的 `show` 对带 `handler` 的提问返回 false；代价是只开 Telegram 时这类提问退成文本 |
| 飞书的提问、展示块、通知改由飞书实例提供 | 三个独立登记 | 同样的三段代码挂在实例上，登记位置和先后不变，卡面、改卡、延后、替换都一样 | F2（不改行为） |
| 业务卡片的存储 | 写 `card_interactions`，网页上看不到 | 写 `asks`（带 `notificationOnly`，网页列表仍不显示）；`#/ui/<id>` 能打开并回答。通知卡（`agent`）仍是通知，B12 只搬代码 | B2、B4、B7、B8、B10、B11 |
| 升级时还开着的业务卡 | 按 purpose 的旧回调处理 | 能完整还原的在启动时换绑成提问：同一条飞书消息、同样的卡面、同样的人能点，多了 `#/ui/<id>` 能打开；还原不了的不变，仍走旧回调 | R1（执行器）、M2（启动入口）、B2、B4、B7、B8、B10、B11（各自的转换器） |
| `larkApprover` | `answerAsk` 里单独判断 | 由 `answerPolicy` 判断，结果相同；提问多存一份回答名单；旧提问经 `identityOwnerOf` 补算 | B11（长任务三个提问）、L2（删守卫、改执行器） |
| Agent 页“采集与归档”组里 `kb-scout` 的位置 | 第 6 个 | 模块角色追加在组末，排到最后 | M2 |
| `/api/auth/session` 返回的飞书网页应用 id | `larkApp: <应用 id> \| null` | `appLogin: { lark: <应用 id> }`，网页的 `web/src/lark/LarkApp.vue` 同一个交办里改读它；仓库里没有别的读这个字段的地方 | B15 |
| 关掉飞书模块 | 不能关 | 工具、路由、定时、角色、登录方式、命令行都没有；表和 `config.json` 里的值留着 | M1–M3、L1 |
| 插件渠道、OneBot | — | 不变 | C2 |

## 第四部分：没确认的地方，和对 restructure.md 的修改建议

### 4.1 没确认的地方

- **`Interaction.allowed` 里有没有非用户**：17 种业务卡的 `allowed` 是飞书 open_id。改成提问后谁能答由 `answerPolicy`（用户 id）决定。`draft`、`first-look`、`watch-*` 这几种发在群里的卡，`allowed` 里有没有群里的同事（不是 omem 用户）没逐个核对。有的话要给提问加“渠道外部 id 也能答”，B2、B7、B9 开工前先查。
- **旧卡每种能还原到什么程度**：2.13 节表里“要核对”一列都没核对完：各种 purpose 历史上写过哪些 `payload` 形状、`command-gate` 的三种批准怎么放进提问的回答、`supervisor` 的七个操作能不能都做成 `ui.actions`、处理失败后提问能不能再答。核对不了的那一种不换绑，留在旧回调上，行为不变。
- **多设备拉数据的反方向**：提问已在、卡片记录还是旧名的情况，由 R1 第二段第 2 步按 `legacyCard` 复用，两台设备都换绑过的由第一段去重（2.13 节）。反过来，卡片记录拉回来时已经是 `ask`、对应的提问没拉回来（`asks` 按 `sync_updated_at` 判新旧，`pull-data.ts` 约 66 行），点卡时 `getAsk` 找不到提问。拉数据是不是两张表一起拉、会不会只到一半，没核对；R1 开工前确认，需要时在 `bot/actions/ask.ts` 里对找不到提问的换绑卡提示“这张卡片已经失效”。
- **迁移事务里的遥测**：`createAsk` 在事务里会发 `ask.opened` 遥测（`asks.ts` 约 208 行），这一行回滚后遥测已经发出。只影响统计，R1 可以接受或在迁移时跳过，没定。
- **`lark_send` 在 `CORE_TOOLS` 里**：模块关着时 `CORE_TOOLS` 里写着一个不存在的工具，`contextToolNames` 会不会出错没跑。M1 要先验证，必要时清单加一种“常驻”标记。
- **`overrideFeatures` 够不够**：`kernel/identity/features.ts` 的 `LARK_*` 常量还被 `connect-wait.ts` 的旧权限名兼容逻辑用到（约 22–23、110–112 行），改由模块登记后这段兼容放在哪没定。
- **网页**：`web/src/modules/` 里 `sources`、`intake`、`rules`、`members`、`insights`、`profiles` 的前端库都提到飞书。哪些页面、设置卡要按 `modulesOff` 收起，这次没逐个看。场景 A 的“导航里只剩开着的种类”还要第 6 期的种类开关。
- **飞书未配时每个 `lark_*` 工具的报错**：没跑。
- **Telegram**：`is_topic_message` 字段这次没核对文档；机器人能不能主动给没私聊过的人发消息，文档没写。
- **豆包发送的归属**：`doubao-send.ts` 是“经豆包发飞书私聊”，放飞书模块还是豆包适配，两种都要跨适配引入，见 4.3 节第 6 条。
- **`reply_to_asker`、`meeting_suggest` 的分组**：它们在 `lark-msg` 组，代码在环节里。飞书关着时这两个工具还在（环节没关），但它们做的事只有飞书能完成。建议移到“有人找你”和“关注”自己的分组，由环节判断渠道有没有对应能力。
- **82 个文件直接查 `lark_*` 表**：第 5 期不处理。飞书关着时这些表是空的，查询返回空，功能自然不可用。要让别的渠道的群聊也能被关注、规则、跟进用，得有“群聊消息”的通用存储，这属于第 6 期的 context 契约。
- **内核和数据里的飞书字段名**：`messages.meta` 里的 `larkReplyTo`、`larkInThread`、`larkPosition`，`Notification` 的 `larkMessageId`、`larkConversationId`，`code-chain` 的 `larkKey`。改名要兼容旧数据，第 5 期不改，只让新代码经契约读写。

### 4.2 `restructure.md` 里不成立或要改的地方

| 位置 | 现在写的 | 建议 |
| --- | --- | --- |
| 第 1.3 节 | 插件渠道接口在 `src/plugins/channels.ts`，58 行 | 现在在 `src/kernel/modules/plugins/catalog/channels.ts`；渠道外直接引入数以第 14 节的 64 为准 |
| 第 8 节“平台”一行 | 飞书的文档、群聊、妙记走已有的平台接口 | 飞书没走平台接口（第一部分第 4 节）。把飞书文档、知识库（约 4,700 行）迁成平台包的读取器，不是第 5 期的目标；第 5 期只加 `sourceImporters`，让材料导入不再直接引入飞书 |
| 第 8 节“身份”一行 | 登录、本人和成员的连接走已有的连接接口 | 成员的飞书走连接；本人的飞书走 lark-cli，不在连接里。第 5 期保持 |
| 第 8 节能力表 | 七行 | 补“找某人的私聊（必需）”“读表情和已读（通知闸门）”“会话发送范围和群聊提示”；“提问卡”分成按钮和表单两档（2.3 节） |
| 第 8 节 | 没提到已有的出口 | 提问和通知已经有内核的 sink（`addAskSink`、`addNotificationSink`），进程插件已有 `Notifier` 出口，“有人找你”已有 `MentionChannel`，回复认领已有 `replyClaims`。契约在这些已有接口上收拢 |
| 第 8 节、第 11 节 | 飞书拆三份 | 一个模块、三个目录（2.7 节） |
| 第 3 节分层 | L3 只能依赖 L0 和它实现的接口 | 两处做不到：平台采集要写材料（今天平台包的宿主代码 `platforms.ts` 就引入了 `context/sources/store.ts`），飞书要实现环节声明的扩展点。建议改成“L3 可以引入 L1，可以引入环节的扩展点类型文件（`channel-points.ts`）”，并在 `structure-layers.ts` 的 `allowed` 里体现 |
| 第 11 节场景 A、第 4 节 | “飞书模块关着时不注册任何东西” | 按第 4 节的定义验收：不注册、不启动、配置段不读。现在的模块骨架是静态清单（`src/app/module-list.ts`）加静态的模块代码表（`src/app/module-code.ts`），关着的模块的清单和工具登记文件仍会被加载，只是被过滤掉。要连文件都不加载，需要先把模块代码改成按启用集合动态加载，单独排期，不放进第 5 期 |
| 第 11 节场景 A | 启动不读飞书配置 | 到 L1（配置段移出核心）才做到；在那之前关着模块时核心解析仍会填 `lark` 缺省值，只是没有代码读 |
| 第 14 节 | 渠道清单是唯一的渠道守卫 | 补三项：直接查 `lark_*` 表的文件、读 `config.lark` 的文件、lark-cli 写命令只在飞书目录（D1） |
| — | — | `kernel/asks/notify.ts` 的 `registerNotificationGate` / `channelAllows` 没有人登记也没有人调，可以删 |

### 4.3 建议本人先定的选择

| # | 问题 | 选项 | 建议 |
| --- | --- | --- | --- |
| 1 | 飞书拆成一个模块还是三个 | 一个模块三个目录 / 三个模块 | **一个模块三个目录**。没有只开平台不开渠道的使用者，三份互相依赖很重 |
| 2 | 业务卡片怎么去掉飞书 | 改成提问 + 飞书按 handler 渲染 / 把 `CardSpec` 搬进内核当中立卡片 / 业务卡整段搬进飞书适配 | **改成提问 + 飞书渲染**。任务要求契约不长成飞书卡片的样子；整段搬进飞书会让飞书适配反向引入更多环节 |
| 3 | 升级时还开着的业务卡 | 能还原的换绑，还原不了的留在旧回调上、不设到期 / 能还原的换绑，还原不了的转失效 / 一律转失效 | **留在旧回调上**。行为不变是默认；旧回调改成调本批的处理函数，不多一份业务逻辑，代价是这几种 purpose 的旧分支和它对业务文件的引入要一直留着（2.13 节） |
| 4 | 分层规则怎么对待“适配引入 context”和“适配引入环节的扩展点类型” | 放宽规则 / 扩展点类型都放内核 / 计入基线 | **放宽规则**。扩展点类型放内核会让内核认识规则、关注这些环节的概念 |
| 5 | `lark.*` 配置段什么时候移出核心 | 最后一波 / 第二波和清单一起 | **最后一波**。第二波移会让 43 个文件同时编译不过 |
| 6 | 经豆包发飞书私聊放哪 | 飞书模块，经豆包的 `api.ts` / 豆包适配，经飞书的 `api.ts` / 留在原处进基线 | **飞书模块，经豆包的 `api.ts`**：它是飞书“以本人身份发消息”的一条路，例外规则应在飞书里 |
| 7 | 飞书文档是否迁到平台接口 | 第 5 期不迁 / 第 5 期迁 | **不迁**，只加 `sourceImporters` |
| 8 | Telegram、OneBot 是否各做模块、缺省开 | 做模块缺省开 / 不做模块 | **做模块缺省开**，是否启动仍看各自的 `enabled`，和今天一样 |
| 9 | 访客模式归属 | 留飞书扩展，经 `guestPolicy` / 现在就做成通用 | **留飞书扩展**。只有飞书有“群里的同事 @ 机器人”的入口 |
| 10 | 飞书和 Telegram 同开时，会话在 Telegram 上的宿主提问发到哪（3.4 节） | 照旧发飞书：Telegram 对带 `handler` 的提问返回 false / 改发到 Telegram 会话 | **照旧发飞书**。行为不变是默认；只开 Telegram 时这类提问退成文本，场景 A 的 `ask_user` 不带 `handler`，不受影响 |
| 11 | 关着的模块要不要连文件都不加载（4.2 节） | 第 5 期按“不注册、不启动、不读配置”验收 / 先把 `module-code.ts` 改成按启用集合动态加载 | **第 5 期不做零加载**。方案第 4 节的定义已经够场景 A 用；动态加载牵涉所有模块的工具登记，单独排期 |

**第 3 条的备选：还原不了的转失效**。做法是迁移器对 `convert` 返回 null 的记录把 `status` 改成 `expired`，再用渲染器把卡面改成“已失效”。和推荐做法的差别：升级前发出、还没人点的这几种卡（规则脚本待批、会议要不要进、草稿待发、长任务控制卡等）升级后点不了，要等业务重新发卡或本人去网页处理；好处是这几种 purpose 的旧分支和它们对业务文件的引入能在第三波删干净。推荐保留兼容：哪些卡还原不了还没核对（4.1 节），转失效会把核对不到的缺口直接变成用户看得见的失效；而保留旧分支的成本只是几段改成调同一个处理函数的代码。
