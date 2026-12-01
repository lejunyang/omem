---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-12-02
---

## 中途的话记在一张卡片上，回答原地替换它（2026-12-02）

- **现象**：`say` 每说一句就在飞书里多一条消息、多一次提醒，内容又常是“正在改哪一处”这类动作，打扰人。
- **一轮一张卡片**（`src/channels/lark-progress.ts`）：`runs.output.larkTurnCard` 记这一轮在飞书里的卡片。第一条 `say` 发出“处理中”卡片，之后每条把这一轮全部中途消息重画到同一张卡片上（`sayCard`：带时间、旧的在前，超过 18000 字省略最早的），更新失败才另发一张。气泡不可用时的后备卡片（`startProgress`）和它共用：先有哪张就用哪张。
- **回答替换卡片**：机器人直接回复的路径（`lark-bot.ts` 里 `answerFromChannel` 之后）和 `postToThread`（恢复投递、转交后的轮次）都先看 `turnCard`，有就用 `answerOnCard` 原地换成回答并清掉记录；卡片更新不了时改发回复。`postToThread` 只认这一轮自己的回答（带 `replyTo`、不是 `failed`）。换 AI 重跑时卡片跟到新的运行上。卡片更新不产生新消息提醒，完成的信号是提问那条消息上的完成表情。
- **网页**（`web/src/views/Ask.vue`）：这一轮的回答出来后，`meta.runId` 指向它的中途消息不再显示；消息行还在，下一轮的上下文照常带上。
- **说什么**：`say` 的工具描述、`skills/omem/references/owner.md`、`roles/assistant.md`、并入消息的指示和宿主的定时提醒都改成：只写对方用得上的阶段结论、卡点和要对方决定的事，不写正在做的动作，没有新结论可以不说；说过的不保留，结论都写进最后的回答。
- **用例**：`test/say.test.ts`（第二条 `say` 只更新卡片；恢复投递和机器人直接回复都替换卡片）、`test/lark-progress.test.ts`（后备卡片复用、更新失败改发回复、超长省略）。

## 点名的 AI 留在会话里，`/opus` 直接选模型（2026-12-02）

- **点名沿用**：本人或成员发 `/claude opus 问题` 时，除了这一轮用它，还写进会话设置（本人：`settings.profile/model/effort` 和 `ownerNamedAi`；成员：`setMemberThreadAi`），之后的消息不再退回默认模型，也不因换模型丢掉 Agent 会话。`/ai off` 恢复自动选择。以前这种写法只管一轮，下一轮回到默认（常见的是 sonnet），模型来回换、每次换都开新的 Agent 会话。
- **只写模型名**：`/opus`、`/sonnet high`、`/opus5.5 high 问题` 在没有同名后端、组名时按模型名找后端：对话角色自己的后端优先，本机先于其他设备，已配置的优先；不带版本号的按模型名的分段前缀匹配，带版本号的按整串包含匹配。只对斜杠命令本身生效（`parseAiSpec` 的 `bareModel`），`/topic`、`/跟进` 后面的任务文字不按模型名解析。
- **从这里读起**：`src/agents/ai-command.ts` 的 `applyPick`，`src/agents/ai-spec.ts` 的 `modelOwner`；用例在 `test/ai-spec.test.ts`、`test/threads.test.ts`。

## 盯住文字遮盖后再限长（2026-12-02）

- **发送**：登记基线和变化前后文字先遮盖，再用 `clipWatchText` 截到 8000 字符。短密钥值遮盖后扩长也能登记和补发。
- **比对**：本地原文、指纹和待发变化保留原样；仅密钥值变化仍上报，相同原文不重复报。
- **从这里读起**：`chrome/src/background/watch-omem.ts`、`chrome/src/shared/watch-text.ts`；回归用例在 `chrome/src/background/watch-omem.test.ts`。

## 盯住文字只在上报边界遮盖（2026-12-01）

- **上报**：登记基线、变化前后文字和旧任务补登记复用 `shared/page-redaction.ts`；遮盖地址密钥、Bearer 和敏感键值，完整 JSON 的凭据值也遮盖。
- **比对**：本地基线、指纹和待发记录保留原文。仅密钥值变化也能检测到，发送副本遮盖，恢复补发不改变本地比较口径。
- **从这里读起**：`chrome/src/background/watch-omem.ts`、`watch-checks.ts`、`chrome/src/shared/page-redaction.ts`；测试 `watch-omem.test.ts`、`watch-service.test.ts` 与 `chrome/e2e/watch.e2e.test.ts`。隐私政策的 Watch 行和未遮盖说明同步。


## 选择内容随附的来源地址先遮盖（2026-12-01）

- **发送**：选择发给 omem 的 `pageUrl`、记录里的来源地址和当前浏览器上下文地址统一经 `redactUrl`；移除用户名密码、遮盖密钥查询，保留路径和业务参数。选择的元素内容保持原样。
- **出处**：omem 沿用遮盖后的地址存来源元数据与链接；测试核对路径仍可定位原页面。
- **从这里读起**：`chrome/src/sidepanel/use-clip-send.ts`、`chrome/src/shared/pick-clip.ts`；测试 `use-clip-send.test.ts`、`omem-send.test.ts`、`chrome/e2e/omem-send.e2e.test.ts`。隐私政策的生效日期保留，发送说明与 Changes 同步。


## 只读 Mock 集当前用户的进行中对话（2026-12-01）

- **接口**：`GET /api/mocks/:id/conversation` 返回当前对话、最近 50 条有界正文和最多 100 条本段待处理提议。无集时用 `/api/mocks/conversation?conversationId=`，id 来自 assist；无对话返回 null 和空数组。
- **隔离**：与 assist 同档权限；查用户、个人空间、渠道与进行中状态，集另查空间读权限；提议在 SQL 中按空间过滤。内部记录、唤醒和过程消息不返回。
- **当前对话**：创建与读取共用同一个认法，fresh 后读新对话。新消息保存原话供读取，历史消息沿用存量正文。消息在 SQL 截短，提议补 `(conversation_id,status,id)` 索引，迁移只追加。
- **从这里读起**：`src/mocks/conversation.ts`、`assist.ts`、`proposals.ts`、`src/auth/routes.ts`；测试 `test/mocks-conversation.test.ts`。


## 页面上下文的盯住项带登记定位（2026-12-01）

- **接口**：`GET` / `POST /api/browser/context` 的 watches 项新增原样登记的 `locator`，沿用登记的字段上限和已有 `url`；只读查询不改变登记或检查状态。
- **接线**：扩展共享 `ContextWatch` 和解析保留定位，界面可展示 CSS、角色、名称和标题；旧版未返回时省略。
- **从这里读起**：`src/search/browser-context.ts`、`browser-context-query.ts`、`chrome/src/shared/page-context.ts`；测试 `test/browser-watches.test.ts` 与扩展 `page-context.test.ts`。


## Mock 助手沿用当前浏览器上下文（2026-12-01）

- **行为**：`POST /api/mocks/assist` 接受 `browser` id；本人的在线浏览器传入消息 `meta.browser`，工具默认选它。未知或成员传入的 id 忽略，响应 `browserIgnored` 说明。
- **标签页**：浏览器上下文允许不带标签页号，助手先列这台浏览器的标签页再选；显式工具参数仍可换浏览器。
- **从这里读起**：`src/mocks/assist.ts`、`src/remote/browser-tools.ts`；测试 `test/mocks-assist.test.ts`、`test/browser-bridge-tools.test.ts`。



## 长对话不干等：中途消息、前台回应、别人的补充三档（2026-12-02）

- **背景**：常驻服务器 14 天里 23% 的对话轮超过 5 分钟、9% 超过 10 分钟；进行中再发的消息只被并入，飞书上回一个表情，要等这一轮结束才有回复；`dispatch_work` 几乎没被用过。
- **中途消息**（`src/agents/say.ts`）：工具 `say`（`CORE_TOOLS`、分组 `ask`）只在有人等的对话轮里可用，消息行 `run_id` 为空、`meta = { interim: true, runId, replyTo }`，每轮最多 8 条、间隔 20 秒。按 `run_id` 或 `meta.runId` 取“这一轮回答”的地方（渠道重试、回答效果、会话摘要、网页的“已回答”判断）都排除 `meta.interim`。满 4 分钟没出声、之后每 10 分钟，宿主提醒一次（`sayNudgeDue`，每分钟的运行检查即时注入，或附在下一次工具结果后，以 `output.sayNudgedAt` 去重）。
- **前台回应**（`src/agents/front-desk.ts`、`inbox.ts` 的 `frontWork`）：新运行类型 `front`，lane `front:<会话>`，角色 `front-desk`。发起人和本人的消息在工作轮满 3 分钟（`FRONT_AFTER_MS`）后走前台，之前照旧直接并入；别的成员和获准直接问主助手的同事的消息不看时间，一律先走前台。主会话的 lane 和 Agent 进程不动。前台的工具：`pass_to_turn`（转交，复用并入路径；没被接走就另起一轮并主动投递）、`stop_turn`、`start_separate`（`front-separate.ts`：飞书开普通话题，已在话题里则在群主线新开并留指路；网页和 CLI 新会话；`output.movedTo`）、`hand_to_assistant`。工作轮在前台开始前已结束时不调模型，直接排一轮（`output.handedTo`），渠道跟着它等。
- **看得到什么**（`live-progress.ts`）：发起人和本人看到计划、工具标题、中途消息和整棵任务树（含子任务再派出的）；别人只看到原话、公开进展和分头工作的状态。
- **别人的补充**（`turn-others.ts`）：`sessions.others` 为 `follow`（默认）/ `material` / `separate`，成员的个人选择存在 `users.settings.sessionOthers`，接口 `GET/PUT /api/me/sessions/settings`。转交给工作轮时附一段说明：谁说的、按哪一档、对方看不到哪些空间。`follow` 下发起人没要求过的写操作先用 `say` 向发起人确认。
- **规则的运行**（`rules/actions.ts` 的 `queueRuleSupplement`）：群里有规则的 Agent 运行在办事时，`@` 机器人的消息先走前台；转交给规则运行时作为追加事件并入（`RuleTrigger.front`），规则设了不合并的不接收。
- **并行的条件**：`roles/assistant.md` 新增“要查很久的时候”一节，`dispatch_work` / `run_agent` 的描述开头写任务形状；没有把 `dispatch_work` 加进 `CORE_TOOLS`。
- **网页**：对话页显示“中途说的”和“前台回应”，中途消息不让进行中的一轮显示成已结束；设置 → 代你回复 新增“别人补充进行中的会话”，账号页新增成员自己的选择；演示数据加了一个进行中的长轮次（`ask-long-turn`）。
- **没验的**：真实模型上助手主动说进展的时机、前台判断相关性的准确度、飞书开话题的真机表现。

## 附按钮前后的文字算同一段回答；`suggest_next` 写明先写正文、调用后不再补话（2026-12-01）

- **现象**：助手写完一千多字的回答，加载工具（`ToolSearch`）、调 `suggest_next` 附按钮，最后补了一句英文收尾；飞书和会话里只收到这句收尾，正文丢了。另一轮把结论写在思考里，附按钮后只写了一句英文，本人只看到这一句。
- **原因**：回答取最后一次工具调用之后的文字，附按钮和加载工具也算一次调用，把正文和收尾切成了两段；不到 80 字的收尾才会和前一段拼在一起。
- **改动**：
  - **不切段**：`cutSegment`（`types.ts`）遇到附按钮（标题以 `suggest_next` 结尾，各后端的前缀不同）和加载工具（`ToolSearch`）时不开新段，前后文字算同一段回答；ACP 和命令行后备两条路径都用它。上一版按长度和倍数猜收尾的规则撤掉。
  - **说明**：`suggest_next` 的工具说明、`roles/_common.md` 和 `skills/omem/references/owner.md` 写明先把正文写完（写在回答里，不只在思考里）再调用，调用后不再补话；工具返回也提示正文写完就结束这一轮。
- **位置**：`src/agents/types.ts`、`src/agents/acp.ts`、`src/agents/cli.ts`、`src/agents/tools.ts`、`roles/_common.md`、`skills/omem/references/owner.md`。
- **测试**：`test/agent-work.test.ts` 加“附按钮和加载工具不切开回答”一例，覆盖四种后端标题，真正的工具调用仍然切段。

## 内置技能按文件跟新版；改过的在技能页标出来（2026-12-01）

- **现象**：`desktop-control` 的 SKILL.md 被助手改过一次，之后开发时把仓库新版同步进数据目录走的是编辑接口（记成 `user: edit skill`），“助手改过”的标记也被冲掉。播种按整个技能判断，从此连没人动过的 `scripts/browser.mjs` 也停在旧版，页面上看不出来；旧脚本在成员沙箱里直接起 Chrome，没有请求守卫。
- **改动**：
  - `seedBuiltinSkills` 先按原来的规则整份更新；不行时逐个文件看：库里的文件是 omem 的（数据目录 Git 里 omem 提交过这一版，或等于仓库历史里发过的某一版，`packagedVersions` 读 omem 自己的 Git 检出，npm 安装没有这份历史）就换成新版；新版新加的文件补上，库里删掉过的不补。改过的文件用 `git merge-file` 把新版合进来，基准取 omem 发过的版本里离库里这份最近的一版（逐行 LCS 距离，没有仓库历史时用本安装播种过的版本），同一处两边都改了才不动；合并提交记 `omem: merge built-in skills`，不算 omem 的原文，所以仍标改过、以后继续合并。提交说明写 `名字（文件）`，只提交自己写的路径，没提交的手改不会被记成 omem 的。
  - `GET /api/skills` 给内置技能带 `builtin.files`（和新版不一样、会留着的文件）；技能页列表和分组树标“内置·已改过”，详情写明哪几个文件，`POST /api/skills/:name/builtin-reset` “换成内置新版”（只有库里有的文件保留）。
- **位置**：`src/agents/specs.ts`、`src/server/http.ts`、`src/auth/routes.ts`、`web/src/views/Agents.vue`、`web/src/components/SkillTree.vue`、`AGENTS.md`、`site/features/agents.md`。
- **线上数据**：三个看起来被本人改过的内置技能（`desktop-control`、`lark-docs`、`lark-messaging`），`user:` 提交都是开发会话经编辑接口同步的仓库旧版，真正的改动只有助手加的几条；已合成新版加助手的改动。
- **测试**：`test/desktop-control.test.ts` 加“按文件跟新版……”和“合并新版……”两例（前者在仓库是浅克隆时跳过）。

## 成员的写操作没权限时可请本人逐条批准；沙箱里的浏览器改走执行器（2026-12-01）

- **现象**：成员要执行一条生产写操作（接口测试调用），他自己的账号没权限，助手只能让他去申请权限，申请又交不了单接口条件，转去用浏览器代办，又报“请求守卫服务不可用”。那次调用的命令退出码是 0、输出写着权限检查没过，宿主当成了成功。
- **写操作请本人批准**：
  - `credentialOutcome` 在退出码 0 时也按插件声明的 `denied` 认没权限（垫片上报结果时总带输出）。成员自己的写命令（不是只读声明的）没权限时，按“人、凭据、参数”记一天，并在 `[omem]` 一行告诉 Agent 可以原样再跑一次请本人批准。
  - 原样再跑：`credentialExecution` 走 `ownerWriteExecution`，私聊本人发 `credential-owner-write` 卡（`confirmOwnerWrite`，只有本人能答，十分钟），批准才用本人的登录执行这一次（`runWith` 的 `ownerApproved` 让本人批准顶替“要审批”的规则；`deny` 的规则照样拦），写 `credentials.owner-write` 审计，记号清掉。只在 `credentials.ownerFallback` 打开时生效。
  - 兜底里“成员自己的登录跑出没权限”也认退出码 0 的拒绝。
- **沙箱里的浏览器**：成员运行的环境说明加一句开浏览器用 `aad omem-browser open …`（执行器跑内置脚本并接管请求守卫）。`aad` 因为没有请求守卫拒绝操作时（`BROWSER.REQUEST_GATE`），执行器在标准错误补一句该怎么开。内置 `desktop-control` 技能同步写了这条。
- **位置**：`src/agents/credential-execution.ts`、`credential-outcome.ts`、`credential-confirm.ts`、`command-gate.ts`（垫片上报）、`runner.ts`、`desktop-worker.ts`、`skills/library/desktop-control/SKILL.md`、`docs/v2/credentials.md`、`site/features/plugins.md`。
- **测试**：`test/credential-execution.test.ts` 加“成员的写操作自己没权限……”一例。

## 唤醒交给正在跑的一轮；不用后端自带的定时器；并入的一轮不显示“已取消”（2026-12-01）

- **现象**：一轮运行里命令审批 90 秒没批，命令先返回；几分钟后成员批准了，宿主排了一轮“唤醒”，它要等原来那一轮做完（十几分钟）才开始。那一轮最后说“已安排 21:02 自动复查”，用的却是 TRAE CLI 自带、只在当前会话里有效的定时任务，运行结束就没了，到点什么也没发生。成员中途追问的那句交给了正在跑的一轮，运行页却把为它排的一轮显示成“已取消”。
- **改动**：
  - **唤醒并入正在跑的一轮**：`steer.ts` 的 `claimSteering` 除了用户消息，也收下一轮里的唤醒备注（`meta.wake`：命令审批结果、交回的报告、到点的唤醒），在这一轮下一次调用工具时附在结果后；`fireWake` 写入会话后调 `steerLiveTurn`，后端支持中途接收时马上交进去。审批授权本来按原运行记，这一轮重跑命令直接用得上。
  - **角色说明**：`roles/_common.md`「等一会再接着做」补一句：命令行自带的定时随本轮结束失效，别用；说“已安排复查”前须调过 `wake`。
  - **运行页**：被并入的那一轮（`cancelled` 且有 `output.steeredInto`）显示“已并入进行中的一轮”；`listRuns` 的简略列表带上 `steeredInto`。
- **位置**：`src/agents/steer.ts`、`src/agents/wakes.ts`、`src/agents/runs.ts`、`roles/_common.md`、`web/src/store.ts`（`runStatusText`）、`web/src/views/Runs.vue`、`Work.vue`。
- **测试**：`test/steer.test.ts` 加“运行中落下的唤醒交给这一轮”一例。

## 过程列表里的长命令不再把页面撑宽（2026-12-01）

- **现象**：问答页里助手调了很长的命令行时，“过程”列表在部分浏览器里不省略，整行撑出正文栏，页面出现横向滚动条。
- **原因**：`RunActivity` 的几层网格没有写列宽，列的最小宽度由内容决定；步骤那一行是按钮，有的浏览器按按钮里的整行文字算最小宽度，`min-width: 0` 拦不住。
- **改动**：`RunActivity` 的 `.activity`、`.steps`、`.steps li` 和问答页、远程页聊天的消息列都写成 `minmax(0, 1fr)` 一列；步骤按钮给定 `width: 100%`，文字超出用省略号，点开仍能看完整参数。
- **位置**：`web/src/components/RunActivity.vue`、`web/src/views/Ask.vue`、`web/src/components/RemoteChat.vue`。

## 回扫回答只在凌晨排（2026-12-01）

- **原因**：回扫整天跟着巡检排，回补更早的回答时一段接一段，白天也占着判官的额度和并行名额。
- **改动**：
  - **时段**：`replies.outcome.review.fromHour` / `toHour`（本人时区的钟点，默认 0–7 点，可跨零点，两个数一样或 0–24 是全天）。时段外 `scheduleOutcomeReview` 不排新的一段，正在跑的照常跑完；回补也只在时段里进行。
  - **时段里连着排**：一段交出结论后马上排下一段（以前只有回补这样，平时等巡检），直到当天的回答扫完、当天的条数用完或时段结束。
  - **设置页**：代你回复 → 回复发出后看有没有用 加“回扫的时段”。`GET /api/replies/sweep` 多 `hours`（`from`、`to`、`open`）。
- **位置**：`src/core/config.ts`、`src/agents/outcome-review.ts`（`sweepOpen`）、`src/core/scheduler.ts`、`web/src/views/settings/Reply.vue`、`docs/v2/reply-sweep.md`。
- **测试**：`test/outcome-review.test.ts` 加“只在设定的时段里排”一例。

## 持续跟进按标识收信号、开始时告诉本人；后端次序按能否执行受保护命令；“查了什么”只留摘要（2026-12-01）

- **现象**：上线时持续跟进开了一回，但变更检测机器人发在本人私聊里的异常卡片没有送进这一回；本人看不到它开始了；这一回被派给执行不了内部命令行的后端，整晚只读了消息；案例的“查了什么”塞进了整条 shell 命令。
- 持续跟进的一回可以登记要盯的标识（`update_situation` 的 `watch`），之后任何本人能看到的飞书会话里出现这些标识的新消息（包括机器人发在本人私聊的卡片）都会合批送进这一回，所在会话加进事项材料；`title` 可把这一回改成看得懂的标题。规则新开一回时私聊本人一句（同一条 10 分钟一次）。事项自动找会话时，机器人消息里出现标识也算线索。新列 `situation_instances.watch`；新模块 `src/situations/watch.ts`，挂在 `lark-messages.ts` 的 `storeMessages` 之后；`auth/permissions.ts` 导出 `othersPersonal`。
- `BackendCapabilities.protectedCommands`：豆包 CLI 两种模式和云端豆包执行不了插件声明的受保护命令（`withoutRunToken`）。登记了受保护命令时，巡检分诊（class `watch`）、持续跟进的每一轮、由执行不了的后端交出去的运行，在选型结果和回退链里把能执行的后端排在前面；都用不了才用豆包，并在运行里写一句“内部命令行查不了”。会话沿用的豆包在能执行的后端恢复后重新选。给执行不了的后端的说明改成：交给别的 Agent（有 run_agent / ask_agent 时）或写明哪步没查，不要试浏览器。代码：`src/agents/capabilities.ts`、`choose-ai.ts`、`runner.ts`（`runRole`、`protectedCommandsNote`）、`sessions.ts`（`threadTurn`）、`doubao-cli.ts`。测试：`test/protected-commands-routing.test.ts`。
- 关注案例的“查了什么”（`checkedOf`）只留工具名和“程序 子命令”，按次数合并，读文件、读技能、`--help`、后端内部步骤不计，最长 200 字；启动时一次性改写已有案例（`shortenCheckedOnce`）。测试：`test/watch-trial.test.ts`。

## 回扫回答固定一个判官，数据页按判官分开（2026-12-01）

- **现象**：`outcome-reviewer` 设的是一个模型，实际的回扫结果却是几个模型混着判的：它的额度快用完时，运行按兜底顺序换到了别的后端。几个模型判的松紧差得不小（一个把两成回答判成“解决了”，另一个只有百分之六，“看不出”则反过来），当天谁在判会直接改变“回复有用的占比”。
- **改动**：
  - **只用角色自己的 AI**：`runRole` 加 `fixedAI`，这样的运行不选 AI、不带兜底链，那个 AI 接不了就失败。回扫的运行带上它。
  - **用不了就等**：`scheduleOutcomeReview` 排队前看判官现在能不能判（`sweepJudge`：后端在不在、被停用、额度用完或快用完、刚出过故障、并行名额），不能就不排，巡检下一次再看。有回答在等、连着 12 小时不能，提醒本人一次，之后一天最多一条（kv `reply_sweep_blocked`）。
  - **记下谁判的**：`reply_outcomes.swept_by`（“后端 · 模型”，迁移时按已有的回扫结论和所属的件补上）；`ReplyOutcome.judge` 由 `judgeOf` 得出：取模型，端点 ID 换成模型名，大小写和空格归一。`review_reply_outcomes` 记的 `by` 也改用模型名。
  - **换判官后重判**：`POST /api/replies/sweep` 加 `rejudge`，只清掉不是现在这个判官判的和没交出结论的回答，再照回补的办法重扫。
  - **数据页**：“做得怎么样”多一张“回扫的判官”表（每个模型回扫的回答数、只算它判的回复有用占比）；一段时间有几个判官时加一句说明；和上一段比较时两段判官不同，`quality:reply:*` 不带上一段的值并写明原因（`Section.judges`）。
- **位置**：`src/agents/runner.ts`、`outcome-review.ts`、`reply-outcomes.ts`、`tools.ts`、`src/insights/insights.ts`、`types.ts`、`src/core/db.ts`、`src/server/http.ts`、`docs/v2/reply-sweep.md`。
- **测试**：`test/outcome-review.test.ts` 加两例（判官固定、换了判官），测试里的判官改用哪台机器上都有的假后端；`test/backend-fallback.test.ts` 加 `fixedAI` 一例。

## 重启打断的运行不再记成失败，没人等的轮次失败时说一声；有人找你的回复记进群的会话（2026-12-01）

- **现象一**：服务重启时，一轮正在改文档的对话被记成失败（“Agent 没做完就结束了这一轮（cancelled）”），重启后也没接着做。那一轮是本人点卡片作答开始的，失败后飞书里什么也没收到。
- **原因一**：pm2 停服务时先给子进程发信号，Agent 先以 cancelled 结束这一轮，回到 omem 时 `stopWorker` 还没被调用，`runs.ts` 就把它记成了失败。`fromAsk` 和 `handoff` 的轮次没有飞书进度卡，成功时由 `runAsk` 发答案，失败时没有任何一处说。
- **现象二**：有人私聊本人，“有人找你”建了本人、对方和机器人的群并回复；对方在群里接着问回复里的事，助手说没读到。
- **原因二**：回复只发到了飞书，没有记进那个群的会话；接着问的轮次是新会话，“最近的对话”为空。
- **改动**：
  - **等一下再算失败**：`acp.ts` 给 Agent 自己 cancelled 的错误加 `interrupted`；`runs.ts` 的 `graceForInterrupt` 先等 3 秒，期间开始停服务的运行保持 running，下次启动照常重新排队、接着做。
  - **失败时说一声**：`runAsk` 对 `fromAsk` / `handoff` 轮次失败（不是用户取消，也不是停服务）往会话里发“这一轮没做完就停了：原因”。
  - **回复记进会话**：`mention-reply.ts` 的 `follow` 把发出的全文作为助理消息记进那个群（或话题）的会话，`meta.mentionReply` 指向处理运行。只记发出去的话。
- **测试**：新增 `test/restart-interrupt.test.ts`（假 ACP 的 `FAKE_MODE=cancelled`）；`test/lark-mentions.test.ts` 私聊建群一例加会话与新会话背景的检查。

## 排队位置太靠后就直接换后端（2026-12-01）

- **现象**：后端的服务端队列很长时（报出的位置上千），对话和后台任务仍要等满“排队最多等”的时间才换备选，这段时间基本白等。位置阈值 `agents.queue[].maxPosition` 早就有，但没有默认值，设置页也没有入口。
- **改动**：
  - **默认上限**：新增 `agents.queueMaxPosition`（默认 800）。后端报的排队位置超过它就立即以 queue 放弃、交给备选链，之后同账号的这个模型照旧进入短时排队冷却。没配规则、或规则里没写位置的都用它。
  - **按后端、按模型**：`agents.queue` 规则的 `maxPosition` 覆盖默认值，模型规则优先于后端规则。同一后端或同一模型有几条规则时按先后合并（以前只认第一条）。
  - **设置页**：排队与兜底 加“前方超过多少位就换”；每个后端“用量”里可填后端的位置和各模型的位置，留空用上一级。
- **位置**：`src/core/config.ts`、`src/agents/capacity.ts`（`queuePolicyOf`）、`web/src/views/settings/Agents.vue`、`web/src/components/AiBackend.vue`、`docs/v2/ai-models.md`、`test/queue-policy.test.ts`。

## 替群里的同事运行插件命令，先等本人批准（2026-12-01）

- **现象**：本人也在的群设成交给主助手后，不是 omem 用户的同事 @ 机器人让它查或调内部接口，插件判定放行，执行器却直接拒绝（“本轮没有使用这份命令凭据的权限”）。助手只能回“我没有权限”，本人收不到任何审批。
- **原因**：这类回答是访客轮（`sessions.ts` 的 `guestTurn`），令牌里 `commandHomeUser` 为 null；`executionPermit` 只认同身份或成员借用，访客轮一律拒绝，命令审批根本没走到。
- **改动**：
  - **审批**：新增 `guestCredential(ctx, 命令, 参数)`（`credential-outcome.ts`），只认本人的助手运行、不是 `guest` 角色、`commandHomeUser === null` 时凭据插件登记的命令。`gateOperation` 用 `forGuest` 改写判定：插件或规则拒绝的照旧拒绝；已是 approve 的保留原规则（`approver: caller` 改成本人）；其余（放行、log、没判定）合成 `guest/<插件>/<命令>` 规则，审批人本人，不给扩大授权的选项（只有“只这一次”）。卡片理由写“替群里的同事 某某 运行，用的是你的登录”，名字取自运行的 `trigger.by.name`。`takeGrant` 复核时同样经过 `forGuest`。
  - **执行**：`executionPermit` 加 `ownerApproved` 参数，`/api/command-gate` 在闸门放行后对访客轮的插件命令传 true，执行器用本人的登录运行；插件没登记的命令（git、gh、本人登记的命令……）在访客轮仍拒绝，提示改为“这一轮在回答不是 omem 用户的同事，X 不能用本人的登录运行”。
- **测试**：`test/command-judge.test.ts` 新增一例（只读也发卡、卡片写同事名、只有一次授权、caller 改本人、deny 不发卡），`test/credential-execution.test.ts` 新增执行器一例。
- **文档**：`site/features/lark-groups.md` 访客一节、`docs/v2/status.md` 访客在本人也在的群一行、`docs/v2/acceptance.md` 19h3。

## 成员也能请助手拉人进群，机器人在群里时由机器人拉（2026-12-01）

- **现象**：成员在群里对机器人说“拉我进 X 群”，助手只能回复“这需要本人来做”，本人还得自己再去说一遍。`lark_invite` 只给本人的运行，拉人也总是用本人身份。
- **改动**：
  - **成员可以提出**：`lark_invite` 的能力从 `owner` 改为 `ask.send`。成员的运行调用时，宿主用本人身份查群和人，用 `held(..., larkApprover=owner)` 把审批卡发到本人私聊，卡片写明是谁要拉。审批执行器给工具上下文加了 `approvedBy`，成员的调用只在 `approvedBy === owner` 时执行。
  - **先用机器人**：`runInvites` 拉人时先用机器人 `chatMembers.create`。主机器人用 `lark_people.bot_open_id`，其余机器人用 `user_id`。机器人不在群里、报错或这个人被拒时，回落到本人身份（lark-cli）。回执分“已用机器人把……”和“已用本人身份把……”，`audit_events` 多记 `byBot`、`left`、`requestedBy`。
  - **当前群直接拉**：说话的人这一轮亲口要求（`ownTurn`），目标正是这次会话所在的飞书群（会话 `group` 且群在 `larkChats` 内），而且只拉真人时，只用机器人直接拉，不出卡片，也不回落到本人身份。机器人拉不进的人再走审批卡。
- **测试**：`test/lark-invite.test.ts`。

## 命令审批在飞书只发一张卡（2026-12-01）

- **现象**：命令规则或插件拦下一条命令要本人批准时，本人私聊里先后收到两张卡：审批卡（带“只这一次 / 拒绝”）和一条“有操作等你批准”的通知卡，说的是同一件事。
- **原因**：审批由 `command-gate.ts` 自己发卡，它建的提问没有会话；飞书的提问出口对 `command-gate` 不发卡（`targetFor` 返回空）也没认领，`asks.ts` 的 `show` 就按“没有会话的提问”另发了通知。
- **改动**：飞书出口遇到 `command-gate` 的提问，审批人有飞书 id（审批卡会发）时算作已经发过，不再落到通知；审批人没有飞书 id 时照旧发通知。审批卡发送失败时改发“有操作等你批准”的通知，免得本人收不到。
- **测试**：`test/command-gate-card.test.ts`。

## 模型空位按登录分开算（2026-12-01）

- **现象**：模型的并行空位只按“后端 + 模型”计数。成员用自己的登录跑的运行，占的是本人那个登录的空位；本人的后台任务占满时，成员自己的登录明明闲着也要等，反过来也一样。额度耗尽和排队冷却早就按登录分开了，空位没有。
- **改动**：`capacity.ts` 的空位键前面加上登录人（`slotKeyOf`：成员自己的登录是 `acct:<用户>/后端|模型`，本机登录不变）。`usedOf`、`backendUsedOf`、`hasRoom`、`acquire` 都按这把键算，每个登录各有一份同样的上限（`perModel` 和 `limits` 不用改）。借用别的成员的登录时算在持有人那份上。
- **看得到的范围**：`GET /api/agents/load` 的 `now` 对所有人只列本机登录；成员另外看到自己登录的那几行（`own: true`），看不到别的成员的。
- **测试**：`test/capacity.test.ts`。

## 整理新材料不再整群重读，一个空间只排一个（2026-12-01）

- **现象**：运行页里“整理新材料”一个接一个，同一个空间同时排着五六个；每个都把群从第 1 行读起，单次耗时在换到较慢的模型后从 3 分钟涨到 10 分钟。常驻服务器 24 小时里整理读的 873 份原件有 833 份从第 1 行开始。
- **原因**：两处。`persistChatMessages` 整份写回飞书聊天原件，不写 `meta.appendedFrom`，`scheduleIngest` 把它当成普通文档：每来一批消息整份重读，“另一条采集路径已经读过”的去重和“几句短消息先等 15 分钟”都不生效。等待中的运行只在补充说明完全相同时合并，“飞书群新消息”“飞书新消息、日程或妙记”“会议记录”“飞书群附件”各起一个，同一空间又是串行。
- **改动**：`persistChatMessages` 追加了新行时写 `appendedFrom`（`sources/store.ts` 的 `appendedStart`：前面追加的行还没交给过整理时保留更早的起点，机器人逐条写入、五分钟后才交整理也不会只读最后一条）；`appendToSource` 用同一个函数。`ingestedTo` / `markIngestedTo` 移到 `sources/store.ts`。`scheduleIngest` 把同一空间的新材料并进第一个没满 40 份的等待运行，来历不同时写 `input.sourceNotes`（原件 → 来历），任务里按来历分行列出；只有一种来历时仍是 `input.note`。
- **升级后**：改动前建的聊天原件没有读到哪行的记录，下一次追加时从新行读起；已经排着的旧运行照原样跑完。
- **测试**：`test/ingest-queue.test.ts`、`test/background-gates.test.ts`。

## 别人点了只等你的卡片，你会收到提醒（2026-12-01）

- **现象**：成员问的事由本人接着做，回答下的下一步按钮（如“提交加白并复查”）只有本人能点。提问的同事点了只看到“只有 本人 可以处理”，本人不知道有人在等。
- **改动**：`lark-actions.ts` 在拒绝别人点击时，给卡片 `allowed` 里 omem 认得的用户发通知“谁 想点你的卡片”，正文写点的是哪一项（提问卡片取选项文字，取不到写问题）和群链接；按 `card-click:<交互 id>` 走 `notifyRecurring`，6 小时内再点只更新这一条。点击的人看到“……，已提醒”。卡片已处理过或等的人 omem 不认得时照旧只回提示。
- **测试**：`test/lark.test.ts`。

## 凭据插件可以声明几处申请链接（2026-12-01）

- **现象**：同一个命令行工具，不同的报错把权限申请链接放在不同字段（一种在 `details` 的链接列表里，另一种在 HTTP 响应体里）。`outcomes.applyUrl` 只能写一个位置，另一种报错认出了“没权限”，提醒里却没有链接。
- **改动**：`outcomes.applyUrl` 可以写成数组（最多 8 个），`classifyFailure` 按顺序取第一个是 http(s) 链接的值。写一个字符串的旧声明照旧。`credential-registry.ts`、`credential-outcome.ts`、插件 SDK 的 `CredentialCommand` 类型、`docs/v2/credentials.md`。
- **测试**：`test/credential-outcome.test.ts`。

## 运行记录里借用登录的命令不再显示成选项的值（2026-12-01）

- **现象**：成员的只读命令用自己或本人的登录运行时，运行记录写“使用某某自己的字节云账号运行 bytedcli cn user”：`--site cn --as user --json merchant-rpc …` 里的选项名去掉了，值留了下来。
- **改动**：`credential-outcome.ts` 新增 `commandWords`，取子命令的前两个词：选项后面的词当作它的值不算，常见开关（`--json`、`--verbose`、`--dry-run` 等）后面的词照常算。`credential-execution.ts` 的显示和成员 / 兜底提示都用它，命令匹配不变。
- **测试**：`test/credential-outcome.test.ts`。

## 本人在群里 @ 机器人，回答开头不再出现“@名字 名字”（2026-12-01）

- **现象**：本人在群里 @ 机器人，回答开头是一个真的 @ 加一个纯文字的名字（“@小林 小林 已改好”）。
- **原因**：入站消息里本人的 `senderName` 是 omem 里的名字“本人”。Agent 照群里的叫法写“@小林”，`lark-bot.ts` 的 `toAsker` 认不出，就在前面补了一个 @；`sendLark` 的 @ 解析再从群成员里认出小林，发现已经 @ 过，按“同一人只 @ 一次”把写的那个留成了纯文字。
- **改动**：`toAsker` 把提问者在群里的名字（`nameForOthers`：本人的飞书名 `owner_lark_name`，其他用户的 omem 名字）也对应到他的 id，写的“@名字”直接变成那一个 @。`realMentions` 另加兜底：紧跟在同一个 @ 后面的同名文字去掉。
- **测试**：`test/lark-answers.test.ts`、`test/mention-at.test.ts`。

## API key 限额排队时图片按尺寸估 token（2026-12-01）

- **现象**：API key 的 RPM / TPM 队列用请求体字节 ÷ 4 估 token。codex 看图时把图片以 base64 放进请求，一张 400 KB 的截图被估成约 13 万 token，实际计费只有几百到一两千（本机方舟后端的运行里，4 张截图一起看上下文只多了 2517）。估算超过接入点的 TPM 时，这个请求要等前一分钟清空才发；codex 每一步重发整段历史，看过图之后每一步都可能这样等。
- **改动**：`src/core/image-tokens.ts` 从 PNG、JPEG（跳过 EXIF 找帧头）、GIF、WebP 文件头读宽高，每张图按 28×28 一块记 1 token，单张至多 16384，读不出尺寸按 2048。`estimatedAiTokens` 找出 OpenAI 的 `data:image/…;base64,` 和 Anthropic / Gemini 的 `{media_type|mime_type, data}` 图片块，从按字节算的部分扣掉它们的 base64 长度，再加上按尺寸算的数。转发、决策模型、key 检查、向量与重排、图片生成共用这个估算。上游返回的实际用量照旧在响应后替换估算。
- **测试**：`test/image-tokens.test.ts`；本机 400 张已存图片的宽高和 `file` 读出的一致。

## TraeX 看图时上传失败改为换后端重试（2026-12-01）

- **现象**：TraeX 的看图工具默认先把本地图片传到它自己的 TOS 再交给模型，偶尔上传失败，返回 `Internal error：{"message":"failed to resolve image resource: tool image upload failed; retry the request","trae_error_info":"badRequest","will_retry":false}`。TraeX 自己不重试；omem 也不认这句话，运行直接失败。11-25 到 11-30 有 16 个运行因此失败（整理、归档、问答、Wiki 都有），同一张图过几分钟再跑就成功了。
- **改动**：`runner.ts` 的 `isTransientUpstream` 认这句话，按上游临时故障处理，和断流一样换下一个后端接手（带上已做的写入），这个模型连着出两次才暂时排到后面（`capacity.ts` 的 `noteFailure`）。`test/choose-ai.test.ts`。
- **另一条路**：`traex image-transport base64` 让 TraeX 直接把图片放进请求、不经 TOS。它是本机 TraeX 的全局设置，omem 不替本人改。

## 进化页搬到导航、完整对照可返回可左右排、可以接着改（2026-12-01）

- **为什么**：进化原来是 Agent 页的第五个标签，标签在窄列表栏里换行，点进去又是另一种布局；完整对照是单独一页，进去回不来，只有上下排列；一条改动只能撤回，想再调一下得撤回后重新交代。
- **入口**：`web/src/views/Evolution.vue`，路由 `#/evolution`，导航在“规则”后面（`App.vue`，只有本人可见）。两个页签“改动”（`components/EvolutionFeed`）和“评测集”（`components/EvalSets`，`?tab=evals`）。`main.ts` 的 `beforeEach` 把 `#/agents?tab=evolution` 转过来。列表的筛选写进 query。
- **完整对照**：`components/EvolutionCompare`，宽的 `SideSheet`，由 `?change=<条目 id>` 打开，关闭时有来路 `router.back()`、没有就去掉参数。助手的改动用 `BehaviorChange`，提议用 `GET /api/evolution/:id` 新增的 `compare`（`textComparison`，`src/agents/behavior-changes.ts`）。主站的 `views/UiItem.vue` 遇到改动转到这里；飞书网页应用仍是单独一页。
- **左右排列**：段落对照抽成 `components/ChangeBlocks`，按 `lib/diffLayout` 的全局设置排上下或左右，`splitFits`（视口 ≥761px）为假时固定上下。
- **接着改**：`EvolutionFeed` 把条目 id 和一句草稿带到 `/ask`，`POST /api/ask` 的 `evolution` 存进消息 `meta.evolution`（`reviseTopic`，`src/agents/evolution.ts`），`renderMessages` 把说明附给助手。`noteBehavior` 用 `followedFor`（`src/agents/evolution-follow.ts`）判断这次改动是不是接着那条，是就写 `context.follows`、不并进原条；条目带 `revise`、`follows`、`followedBy`。新工具 `read_change`、`revise_proposal`（`skills` 组，不给对等 Agent）。
- **提议被接着改**：本人说的版本直接生效，原提议 `status = expired`、`resolved_by = revised`，条目状态 `superseded`（“已有新版本”）。`applyProposal` 里“把内容用上”的部分拆成 `applyProposalContent`。
- **文档与截图**：`site/features/learning.md` 的进化页小节，`docs/v2/awareness.md`，`skills/omem/references/agents.md`，`omem-design`；截图 `agents-evolution` 改名 `evolution`，新增 `evolution-compare`。

## 助手自己提炼的技能直接生效，技能上标出是谁改的（2026-12-01）

- **直接生效**：`save_skill` 去掉 `draft`，Agent 存的技能一律启用；`propose_profile_change(kind="skill")` 不分来源都走 `applyReviewSkill`。`status: draft` 只表示停用。
- **通知、来源和撤回**（`behavior-changes.ts`）：`ownerPresent` / `ownerSaid`，本人在场的改动通知用 `silent`；`ORIGINS` / `originOf` 给出改动来源；`skillMarks` 给技能页的标记；撤回非本人要求的技能改动时记 `owner_choices`（kind `skill`）。
- **谁写的**（`specs.ts`）：`skillWriter`（owner / agent / seed / unknown），采纳提议的提交写成 `user: adopt proposal …`，不算本人亲手改；删掉 `draftSkillSummary`。
- **留给本人定的和存量草稿**（`proposals.ts`）：`holdSkillForOwner`、`adoptDraftSkills`（`kv` 的 `draft_skills_direct_at`）。
- **回放**（`replay-skills.ts`）：K1 候选只有等本人定的技能提议。
- **接口和页面**：`GET /api/skills` 多 `mark`；进化页“谁提的”拆细；网页技能的“草稿”改叫“停用”。

## 评测集：把问过的问题固定成题，几个配置并排重答（2026-12-01）

- **为什么**：想比较新模型、技能、助手说明在自己的问题上是变好还是变差，但重放时内部查询和过期数据查不回来，也没有任何快照。核对发现运行事件里工具返回只剩末尾 3000 字，受管命令的输出宿主从没见过。
- **题**：`src/evals/cases.ts`。一次问答收成一道题（`eval_cases`，id 以 `ec` 开头不变）。冻结材料在数据目录 `evals/<题 id>/`：回答引用和读过的原件、记忆、Wiki 页面（`frozen.ts` 的证据包，带 hash），和这次问答的调用录像。来源有三个：运行页“收进评测集”、`omem eval add`、每晚的 `eval-collect`（纠正和负面表情两种信号，最多 3 题，标“助手挑的”，不发确认卡）。
- **录像**：`src/evals/tape.ts`。问答运行的每次 omem 工具调用在 `callTool` 出口录下，受管命令由包装脚本（`command-gate.ts` 的 `GATE_SCRIPT`）执行完把输出报给 `POST /api/command-gate/tape`。文件是 `runs/<运行 id>/tape.jsonl`，留 14 天；查知识库的读工具只留开头，其余留全文。
- **重答**：`src/evals/run.ts`，沿用复盘的 `armTask`、`checkArm`、`judgeCall` 和只读视图。查知识库的读工具照常查现在的库（截到提问时间）；其余只读工具和受管命令只从录像回答，没录到的回答“当时没有这份数据”并计数，不执行；证据被删或改过时读冻结副本。`RunView` 多了 `frozen`、`tape`、`hideSkills`，`runRole` 的 `replay` 多了 `roleText`（跑助手说明的另一版）。
- **一次评测**：一批题 × 1～4 个配置，同一题的配置同时开跑。开跑前逐题体检，分“材料稳定 / 用了冻结副本 / 已经漂了”，漂了的不计分，连续 3 次退出默认题集。评判是新角色 `eval-judge`（没选模型时用 `replay-judge` 的）：逐条判评分要点，再两两盲比。运行类型 `eval`、`eval-arm`、`eval-judge`。
- **只在一次评测里对照**：不同日期的评测之间知识库变了，分数不比；要和旧配置比就把它放进同一次评测。没有做“只见冻结材料”的严格模式，它会偏向原配置的查法。
- **检索评测**：`src/evals/retrieval.ts`，不起 Agent，用证据包当标准证据算 nDCG@10、Recall@10/50、MRR@10；`omem eval retrieval` 可临时换重排模型、关掉某一路。
- **入口**：`omem eval list | add | case | edit | rm | run | show --compare | retrieval | collect`；接口 `/api/evals/*`（只给本人）；页面 `web/src/components/EvalSets.vue`（「进化」页的“评测集”页签）和运行页的按钮。设计在 `docs/v2/evals.md`，用户文档在 `site/features/learning.md` 第 4 节。
- **读其他页面时注意**：复盘那页说的“胜出的题收进私有回归集”还没接，但评测集已经在了；评测集的表和 `evals/` 目录不随设备拉取同步；不受管的 shell 命令重答时仍会真实执行。
- **等结果时一次没连上不算结束**：`omem eval run` 轮询服务时有一次请求没通（服务正忙或在重启）就按空结果崩掉，评测其实还在服务里跑。现在接着等，连续 40 次连不上才报错并给出 `omem eval show <id>`。

## 编码的 AI 额度用完：换模型或等恢复后自己接着做（2026-12-01）

- **为什么**：编码中途额度用完、又没有不低于原档位的后端可换时，这一轮直接失败，要本人等额度恢复后回来点重试。本人要一项设置，让它自己等恢复或换模型接着做。
- **设置**：`agents.autoAdvance.codeOnQuota`（设置 → 助手 → 推进工作 → 自动推进 →“编码时 AI 额度用完”），`stop` 停下等本人、`wait` 等额度恢复、`switch`（默认）换模型接着做，没有可换的再等。三档都先走原来的换后端（不低于原档位）。
- **换模型**：`runner.ts` 把档位以下的候选留在一边（`codingRecovery.quotaSwitch`），只在因额度用完走到链尾时按先强后弱放进链里（`codingTierRank`），仍受 AI 规则范围和“指定的 AI 从不替换”约束；事件带 `failover.belowFloor`。接手用新会话，带修改项状态和已有进展；原额度恢复前沿用接手模型的会话，恢复后回到原指定的 AI。链尾的错误是 `CodingStopped`，带最早的恢复时间。
- **等恢复**：`code.ts` 的 catch 里由 `quotaPlan`（`code-stops.ts`）定时间，记 `output.quotaWait`，抛 `ResumeRunAt` 把这一轮放回队列；到时间按重启恢复的路径接着做，还是用完就按新的时间再等，连着 4 次没接上才失败。本人补充、说继续、点“接着做”、换编码 AI 都经 `endQuotaWait`（`code-steer.ts`）让它马上试。交办阶段多一个“等额度恢复”（`quota-wait`）。
- **通知**：等恢复的进当天汇总，接上后把那条改成“交办接着做了”，不另发；同一轮换了更弱的模型只在网页留一条；停下等本人的照常推送。
- **没管的**：评审等其他角色额度用完、后端排不上，仍按原来的规则。设计在 `docs/v2/coding-loop.md` 4.8，测试 `test/code-quota-resume.test.ts`。
- **顺带的测试调整**：`test/lark-code-progress.test.ts` 里“API 报 230020 时保留卡片 id”的用例，因为 `updateLarkCard` 现在遇到限频会等一会儿再试，改成推进假时钟后再断言。

## Chrome 扩展：图标统一成 omem 的标志，商店截图重做（2026-12-01）

- **为什么**：第一版商店素材里还是改名前旧插件的图标（蓝 / 灰的圆形图案，DevTools 面板是蓝底三条线）；界面里的品牌标记是小方块里写一个文字 “o”，字形受基线影响看着偏左下；商店截图按 1:1 排了太多内容，字小，演示网页的深蓝顶栏和彩色标签也不好看。
- **图标**：`chrome/public/icons/` 换成 omem 标志（深色圆角方块 + 白色圆环，和 `site/public/logo.svg` 同一个图形）：`icon.svg`、满幅的 16 / 32 / 48 / 128 PNG（工具栏和 DevTools 面板用）、`icon-store-128.png`（manifest `icons.128`，图案 96×96 居中、四周各 16 像素透明），由 `chrome/scripts/make-icons.mjs` 生成，16 像素单独把环宽调到 2 像素。去掉了“有启用的筛选方案就把工具栏图标换成蓝色”（后台 `updateActionIconFromStorage` 和它的监听），工具栏图标固定一个。
- **品牌标记**：Vue 界面用新组件 `chrome/src/shared/ui/UiBrand.vue`，页面浮层用 `chrome/src/shared/brand.ts` 的 `brandSvg()`，两边同一份几何参数；侧边栏、popup、管理页、DevTools 导航、居中模拟器、组件一览、「选择」工具条都换了，录制控制条和页面顶部的“助手在操作”胶囊也加上了标志。
- **商店截图**：`chrome/scripts/shots-store.mjs` 按逻辑尺寸 1024×640 排版，输出 1280×800（×1.25，商店用）和 2560×1600（×2.5，带 `@2x`）；扩展所在的浏览器整体按 2.5 倍渲染，尺寸用 CDP 定（Playwright 的 `setViewportSize` 会把像素比改回 1）。演示网页结构取 `src/overlay-demo.html`，样式另写一份简洁的浅色版（白底、细边框、一个强调色、小而淡的状态标签），`overlay-demo.html` 自己不改。设备模拟那张改成横屏铺满画布；「操作」那张滚到等批准的写请求、底边被截一半的行藏掉；「选择」展开的那条换成大块的统计区，不再放大小标签。

## Chrome 扩展的隐私政策页（2026-12-01）

- **为什么**：扩展准备公开上架 Chrome 应用商店。商店要求处理用户数据的扩展提供隐私政策，只存在浏览器本地的数据也算。
- **页面**：`site/chrome-privacy.md`，英文，单独一页（不进侧边栏），发布后地址是文档站的 `/chrome-privacy`；`site/features/chrome.md` 的补充说明里有一句链接。
- **内容以代码为准**：按功能列出处理什么数据、什么时候、发到哪里、怎么关；发送前按 `chrome/src/shared/recording.ts` 遮盖什么、哪些不遮；本地存在哪、留多久、怎么删；每项权限的用途。扩展没有开发者自己的服务器，数据只去本人连接的那台 omem；登录态档案只存本地。
- **以后**：扩展的数据流变了（新增自动发送的内容、遮盖规则、权限）要同步改这一页和它的生效日期。

## Chrome 扩展：「这一页」每个站点先问一次；连接表单上写明会发给 omem 什么（2026-12-01）

- **为什么**：Chrome 应用商店要求扩展在自己的界面里说明收集什么并取得同意。原来侧边栏开着时，切到哪个网页就把地址发给 omem 查「这一页」，没问过本人。
- **「这一页」按站点同意**：`omem.here.settings` 加 `allowAll` 和 `allowed`（主机模式，和排除名单同一套写法）。`pageContextSkip` 多一个原因 `consent`，排在没连上、无痕、排除、搜索页这些原有原因之后，所以只有真的会查时才问；排除赢过同意。后台给侧边栏的状态带上要问的站点，侧边栏在那一条的位置问（`chrome/src/sidepanel/HereConsent.vue`）：「这个站点可以」进 `allowed`、立刻查；「所有网站都可以」打开 `allowAll`；「这个站点不查」进排除名单。“侧边栏关着也查”同样只查同意过的。管理页加“所有网站都查”和“同意过的站点”名单。扩展没发布过，不做旧数据兼容。
- **连接表单上的披露**：管理页「添加连接」的按钮上方一句概括，「具体会发什么」展开三类（连上后自动发的、点了才发的、只留在这台浏览器里的），末尾写明点按钮即同意，链到文档站的 `chrome-privacy` 页（还没写）。明细逐条对着代码写在 `chrome/src/shared/data-disclosure.ts`，改了发送内容或时机要一起改。新组件 `shared/ui/UiDisclosure.vue`。
- **测试环境里的一处**：侧边栏被当成普通标签页打开（e2e、截图）时，后台在设置变了时改用前一个网页重新判断，停留计时到点时也按前一个网页算，否则在侧边栏上点了同意不会生效。

## 通知出口：只是记账的不推飞书，同一件事反复发生只改原来那张卡片（2026-12-01）

- **原来**：`urgency: "silent"` 的通知只在免打扰时段里被拦，白天照样发成飞书卡片（“飞书知识库读取完成…读了 0 篇”）；Telegram、OneBot、插件渠道不看 urgency。每篇父文档有读不到的链接就单独推一条；同一条规则几分钟内失败几次就推几条；“这段时间的 N 条进展”每行只有标题。
- **silent 不出网页**：`src/core/notify.ts` 的 `deliver` 不把 silent 交给任何出口，和时段无关；带 `replaces` 的 silent 只改飞书里原来那张卡片（`lark-bot.ts` 的 `push`），改不了就不发，简单出口直接跳过。
- **同一原因反复发生**：`notifyRecurring(app, cause, input, { hours })`。第一次照常通知并在 context 记 `cause / times / since`；距第一次不到 `hours`（默认 6）再发生，新的一条 `replaces` 上一条，标题加“（第 N 次）”，正文是最新一次的情况加一行“HH:MM 以来第 N 次”。用在规则失败（`rule-failed:<规则 id>`，Agent 报告的和脚本失败共用）。会议机器人没能入会不合并，每场会议各一条（同一场的重试不再说）；后来进了会，用 `replaces` 把那一场的卡片改成绿色的“已入会”，不另发。
- **读不到的链接文档**：每篇父文档那条改成 silent。没有权限的另发一条 `later`（`lark-docs:no-permission`，24 小时内并成一条，正文是这一天全部还没读到的，开头写要做什么）；网络或登录造成的失败不通知。
- **汇总清单的行**：`summaryLine` 是标题加 `gistOf` 取的正文第一句有内容的话（跳过只有链接、只有标记的行和重复标题的行，最长 48 字）；标题在有地址可开时是链接。夜里攒下的清单同样。later 的新状态在原条目还在等时点或只是清单里一行时接着等，不立刻单发。
- **回执写在原卡片上**：提问的任务已结束、接不上回答时，那句说明写进提问的 `result`（卡片上“已选”下面），通知降为 silent；别人回答、发给提问人的那条标题改成“谁 回答了「哪个问题」”，正文不再带工具名和结构化的值（`answerInWords`）；命令审批的兜底通知在审批人是本人时为 silent，是别人时为 later。
- **Agent 写的通知**：`notify` 工具对标题和正文调 `nameIds`，裸写的事项、规则、关注、运行 id 查得到就换成 `[名字](#/…)`（标题里换成名字），链接、代码、网址里的不动。`nameIds` 自己不动查不到或收件人看不到的 id；Agent 写的通知随后再过 `withoutBareIds`（见下面“流程、巡检、提交关联”一节），剩下的裸运行 id 换成“运行记录”链接，其余的去掉。`dream` 运行发的通知不是 urgent 的按 later。`roles/dreamer.md` 第 8 条不再要求写 id，改成写名字或带名字的链接。
- **调整的档位**：知识库归属建议、整理任务完成、飞书文档重新读取完成、关注到期、预建账号认领与对应、成员对“以他的身份运行”的答复、档案改进建议（待确认、将过期）、内置角色合并源码更新改为 later；整理技能分组改为 silent。
- **批量改卡片撞限频**：一次关掉几十张旧卡片时，飞书按单个会话限频（230020）会拒掉一部分更新，卡片停在库里已经离开的状态。`updateLarkCard` 遇到这个错误码按 `cardRetryWaits` 等一会儿再试（最多 4 次，每次的等待随机拉长到两倍以内），别的错误照旧抛出。`test/mention-at.test.ts`。

## Wiki 的未决问题不再问本人，写完的通知只留在网页里（2026-12-01）

- **原来**：每个空间每晚生成结束都会把写作时查不清的问题挑 5 个做成表单卡片（`wiki-questions` ask）发给本人，多是代码和业务细节，本人答不了也没时间答；同一条“写完了”通知的标题写“N 条要你看，M 个问题要你定”，正文里有“核对角色没有提交结论（submit_page_check）”和裸的 `#/wiki/…` 路由，核对自己没跑完也算成本人的待办。
- **问题留在页面上**：`deliverReport`（`src/wiki/verify.ts`）不再建 ask；`wiki-resolve` 查不到的标 `needs-owner`（含义改成“查过，材料里没有”），留在 `wiki_questions`。`ASK_LIMIT` 删除。
- **用到时确认**：`read_page` 在页面最后列出这页没查清的点（`readerNote`，最多 `READER_LIMIT` = 8 条，回放不列）。能交答案的运行带 id 和做法，自己改页面的角色提示写进页面后 settle，只读的运行（访客）只有问题和“明说还没确认”。新工具 `answer_wiki_question(id, answer, from)`（`wiki` 分组，`wiki.write`）：记下答案和来源，走 `writeAnswers` 排写作、核对，发布后问题关掉；网页清单的回答接口共用它。主助手的做法在 `roles/assistant.md`“Wiki 页面上没查清的点”。
- **新材料**：wiki-linter、distiller 加了 `settle_wiki_question`；`nightlyQuestionCandidates` 除了 `open`，还取 `needs-owner` 里 `updated_at` 早于 `RETRY_DAYS` = 30 天、页面近 30 天有阅读的，排在同样热度的 `open` 之后；`wiki-resolve` 查完仍没答案的把 `updated_at` 推到现在。
- **通知**：默认 `silent`，标题“Wiki「空间」写完了 N 页”。`GenerationReport` 改成 `conflicts` / `otherOpen` / `unchecked` / `missing` / `questionsLeft`。只有 `standoffs`（最后两轮同一句原话都被判 cite / code / negative / conflict）才用 `later`。正文里页面写成 `[[空间:路径|标题]]`，各句之间空一行。
- **核对没完成**：`check()` 在核对角色没交结论或出错时同一轮再跑一次（`CHECK_ATTEMPTS` = 2），抽检的 `checkPublished` 共用。仍没有结论的页照常发布、记 `unchecked`；`auditCandidates`（`src/quality/audit.ts`）把这种 `wiki-write` 页排在最前，`updateFlags` 不给 `wiki-write` 算加严。
- **存量**：`retireQuestionAsks` 在启动时（有飞书机器人时等它起来之后）把还开着的 `wiki-questions` ask 用 `lapseAsk` 关掉，卡片里表里已没有的问题先补回，`asked` 的问题改回 `needs-owner`；可重入。
- **网页**：未决问题清单的状态改成“还没查 / 查过，材料里没有”，`open` 的也能答，输入框点“我知道答案”才展开；说明移到标题下面单独一行（390 宽度下原来会和标题重叠）。
- **测试**：`test/wiki-verify.test.ts`、`test/wiki-questions.test.ts`、`test/wiki-question-backlog.test.ts`；假 Agent 的核对多了 `nothing-once`、`fresh` 两种模式。角色说明和新工具没有用真实 Agent 验证。

## 流程、巡检、提交关联不再为助手自己的事打扰本人（2026-12-01）

- 上下文跟进把新消息并进流程、重开阶段后不再发“已并进新变化”；阶段任务新增“给本人的结果怎么写”，因新情况重做的阶段先说变化（`flows/follow.ts`、`flows/engine.ts` 的 `ownerResultNote`）。
- 阶段运行的 `notify` 经 `flows/stage-notice.ts`：`plain`、默认 `later`、并入流程卡片（`item_flows.card`）；`withoutBareIds` 处理 Agent 文字里的内部 id，在 `notify` 工具里接在 `nameIds` 之后：查不到的、以及提问和通知这类没有页面的 id 去掉，裸的运行 id 换成“运行记录”链接。`progress()` 不再用 `replaces` 指向还没发出去的卡片。
- 去掉一轮内按 `flows.autoAdvance` 出的开始确认，只在自己开始下一轮前保留；存量的这类卡片在下次推进时收回并开始。
- `owner-now.ts` 新增 `ownerSessions` / `ownerAlreadyThere`，`quietHandledNotification` 在决策模型之前先用它；`roles/heartbeat.md` 第 4 条重写。
- `owner-now.ts` 新增 `toldOwner` / `toldOwnerText`，`ownerContextParts` 多一个 `told` 选项（巡检用），`read_item` 返回 `told`；`roles/heartbeat.md` 第 5 条加“说过的事不再说、再提要写和上次相比变了什么”。
- `commit-claim`：`claim_commits({ item, reason })`，运行结束时 `finishCommitClaim` 直接挂上，不再问本人；去掉选择卡片和它的 ask 处理器；`withdrawLegacyAsks` 收回旧卡片。

## 评审别人的分支只出结论；编码交办的卡片和通知只在要本人出手时来（2026-12-01）

- **原来**：本人替同事评审合并请求，评审结束后收到“按评审修改 / 先不改”的提问，点了会在同事的分支上开交办；卡片上列着 `25 files changed…，检查通过`、一大段结论、带完整路径的问题表。点“确认并推送”后又来一条“已确认：交办第 2 轮：修改项 T3”。助手替本人发起“同步到 main 再推”的交办，完成时确认卡发出、一两分钟后被助手的推送撤掉。编码 Agent 估的轮数一用完就“交办暂停：自动推进到了第 N 轮”。账号额度用完时每个交办各来一条“编码停下”加原始报错。
- **别人的分支**：`CodeInput.othersWork`（`review_branch` 的 `author`；没说明时看分支提交的作者是不是仓库的 `user.email`，记 `output.othersWork`；复审沿用）。这种评审不建 `review-done` 提问，结论写 `output.reviewConclusion`（`ReviewConclusion`，自己分支和交办的评审也写），通知在助手或流程会转述时只留网页。`startFix` 拒绝卡片和 Agent（`continue_code_run`），评审页的“开始修改”带 `ownHand` 才行；`reconcileWaiting` 启动时收起存量的这类卡片。交办列表的状态改成“N 个问题给作者”，阶段 key 不变。
- **结论卡片**：`reviewDigest` 不再写改动规模和通过的检查，只写没通过的检查（命令和退出码）、最严重的 5 个问题（一句话，不带路径）、没做全的需求点；结论由 `conclusionText` 排成一句话加最多四条要点，评审负责人按这个格式写（`roles/review-lead.md`、`rule_review.summary`），有链接的合并请求和工单写成 Markdown 链接。
- **点过的卡片写结果**：`asks.ts` 的 `setAskResult` 把处理结果写到已回答的提问上并重画卡片；`review-done`、`work-deliver`、`code-sync` 三个处理器成功时只留一条 silent 通知，失败和“要先同步”才推送。交办相关通知的标题一律用交办自己的名字（`code-tasks.ts` 的 `workTitle`），轮次写进正文。
- **确认卡先扣着**：`asks.context.held` + `releaseAsk` / `heldAsks`；`code-confirm-hold.ts` 在助手发起的交办（`codeAssistantFor`）和 CI 自动再推送的接续交办（`code-ci.ts` 的 `autoConfirms`）完成时扣住确认卡，助手的回合和它为这次交办设的唤醒都结束、交办仍等确认时发出，最多扣 10 分钟；`runs.ts` 在 ask / wake / code / review 运行结束时检查。
- **预算**：`code-loop.ts` 的 `extendBudget`。`budgetBy` 不是 owner 时，刚做完的一轮在检查点里有完成的修改项就把 `until` 挪后一轮；一轮没有完成任何一项、或从 `work.since`（本人上次表态的轮次）起做满 `codeRoundsMax` 轮才暂停，原因记 `work.stopWhy`。“只剩打磨”的暂停在助手发起的交办里只留网页。
- **编码停下**：`code-stops.ts` 的 `notifyCodeStop` 沿错误的 `cause` 链用已有分类（`isAgentRunError`、`isQuotaMessage`、`isRetryableAgentError`、`isBackendDown`）归成额度 / 排不上 / 断了 / 其他；前三类按人和原因存 `kv`（`code-stop:<用户>:<原因>`），30 分钟内的用 `replaces` 合成一条并列出各交办。
- **没有验证的**：评审负责人按新格式写结论、助手传 `author`，没有用真实 Agent 跑过。

## 有人找你的提醒：宿主拼标题、成稿正文、能点的按钮，和规则不再各提醒一次（2026-12-01）

- **原来**：处理者最后写的文字第一行截 60 字当标题，草稿里的分隔线、半截引用会进标题；正文常是一条条带事项 id、运行 id 的事实，末尾跟一个“[原消息]”；“要你定”只有文字，没有动作；卡片按钮“打开链接”开的是运行页。决策模型把握不够的“不用管”被改成简短提醒，只有原话、没有要点。飞书“@我 搜索”先搜到的消息只交给有人找你，规则要等读群那一轮才拿到，两边各处理、各提醒一次。
- **标题**：`src/mentions/wording.ts mentionTitle` 拼“谁 在「哪儿」找你：要点”（要拍板的加“，要你定”）。要点来自分诊的 `what`、`mention_result.point`、`first_look_outcome.point`；`pointText` 去 Markdown、引用和结尾标点，截 40 字，空的就不带冒号。
- **交结果**：处理运行用 `mention_result(point, body, decide?, later?)`（`ROLE_TOOLS`，`ask` 分组）；处理里调 `notify(title, body)` 的由 `notifyAsResult` 当作交结果收下，不另发通知。`point` 带换行、链接或引用，`body` 有裸的事项 / 运行 id，退回。没调工具的，最后的文字经 `ownerText`（去首尾分隔线、结尾单独的原消息链接，`plainIds` 把裸 id 换成标题或删掉）作正文。写法在 `roles/_common.md` 的“有人找你：交给本人的提醒”（只在有这个工具的运行里出现）。
- **卡片**：`src/channels/mention-card.ts`。普通提醒的按钮是“打开原消息”（`citationUrl` 的 applink，推送前 `prefetchLarkPositions` 补位置）和“看助手查到的”（运行页）；草稿卡和要你定的卡把这两个排成一行小字链接。`scripts/card-preview.ts` 有三张样例。
- **要你定**：`src/mentions/decide.ts`。`decide`（或帮你回复交 `owner` 时的 `options`）建问题（`handler: mention-decide`，`notificationOnly`），由提醒的通知带出去。带 `then` 的选项或本人自己的话 → `continueDecided` 接着原会话再起一次处理（`input.decided`），工具和限制不变，回复对方仍只有 `reply_to_asker`；不带 `then` 的只结束卡片。带 `decide` 时这一轮拟的草稿不发。
- **少推**：`triage.unsure`（门槛把“不用管”改成提醒的）和要点写成“没有要本人做的事”的简短提醒、`mention_result.later` 的结果，用 `urgency: later`（没设 `notify.laterTimes` 时 `silent`）。决策模型选简短提醒且没有要点时，`triage.ts reminderPoint` 用通用模型补一句。`roles/mention-triage.md` 收紧了 notify：说不出本人看了要做什么的选 ignore。
- **和规则**：`captureMentions` 调 `queueMention(..., { ahead: true })`，运行等读群那一轮把消息交给规则（进程内 `withRules`，最多 4 次、每次一分钟）；`runMentionHandling` 开始前、结束时和 `settleMentionLook` 交结果前查 `ruleTook`，规则接手了就不提醒、不发草稿，记 `noteYield`。规则没做完时交回：`src/mentions/rule-return.ts` 听运行结束的 `run` 事件，规则的运行失败或取消时给让出去的消息排一次 `mention` 运行（`input.returned`，不再让规则，每条只交回一次）；规则触发了但动作全失败的，`ruleClaim` 标 `failed`，不算认领。
- **草稿卡经豆包发送**：`decideMentionReply` 多收卡片的消息 id，发完用 `updateLarkCard` 把同一张卡片改成“已回复 / 已发出（未核对）/ 没有发出”。核对上的不再发“已回复 某人”的通知；未核对、不一致、失败仍另发，第一句写要本人做什么。
- **测试**：`test/lark-mentions.test.ts`、`test/mention-wording.test.ts`、`test/doubao-send.test.ts`；`test/prompt-budget.test.ts` 的 mention-triage / first-look 基准按实测更新。角色说明没有用真实 Agent 验证。

## 长任务发给本人的卡：只说变化，一张卡原地更新，卡上直接暂停（2026-12-01）

- **原来**：自动接上的跟进每隔几小时推一条“长任务跟进”的长摘要，先贴整份任务目标和完成条件，进度在最后；没有新进展、一直在等本人确认时照推；卡上是事项通知的“已处理 / 忽略”，点不到暂停。

现在每件长任务在本人私聊里有一张卡（`src/agents/supervisor-report.ts` 的 `tellOwner`，通知带 `view: "long-task"`，卡片在 `src/channels/long-task-card.ts`）：

- 标题“长任务「名字」：现状”。名字取被跟进的研究或交办的标题，没有就取目标第一行（`longTaskName`）。正文（`ownerNotice`）只有阶段和用量、等本人的事、上次提醒后的进展、在做的事；任务书和每轮的完整记录留在事项时间线（`supervisorProgressText`，去掉了没有内容的“用量待后端上报”）。
- 新发一条只在：本人要的跟进开始、做完（`notifications.milestones`），卡住、跟进的 AI 用不了、等本人但没有别的卡在问（`notifications.owner`）。每个原因发一次，记在 `state.told.keys`。其余变化用 `replaces` 原地改卡；除用量数字外没有变化就不发。定时摘要（`summaryHours`、`summary` 定时器、`sendSupervisorSummary`）去掉了，`summaryHours` 和 `corrections` 只为兼容保留、不再使用。
- 有问题要本人定时只发问题卡，这张卡原地改成“等你定 N 件事”。问题卡表单下面有“暂停这件长任务”（`AskUi.actions`：宿主自己的卡上不算回答的按钮，`lark-actions.ts` 的 ask 分支按动作执行，问题留着）。
- 自己挂上的跟进（`ensureAutoFollow` 不带 `explicit`，含启动补挂）记 `state.quietStart`，第一张卡 `urgency: "later"` 进汇总；这张还没单独成卡时，新状态带 `later` 接着等（已并入汇总或没推过的只写记录、不推），出现上面的原因才新发并接替它。
- 按钮是暂停 / 继续、结束（自动接上的跟进是“不用跟进”，走 `detach`）、看完整进度，按画卡时任务的状态决定，任务的每张卡都能点；回调在 `lark-actions.ts` 的 `long-task:…`，点完卡片换成最新状态。
- 还在等回答的问题再出现在 `askOwner` 里时不再发第二张问题卡（原来每轮一张），每轮材料多一节“已经在等本人回答的问题”，`roles/supervisor.md` 要求不重复问。启动时 `sweepRepeatedQuestions` 把同一件任务里完全相同的旧问题卡取消，只留最新一张。问题卡和任务书确认卡的标题用任务名字，不再带整段目标。
- 暂停：卡片改成“已暂停”，`push` 定时器不再给暂停的任务补发，继续时重新排 `check` 定时器（原来要等下一份报告）。
- 跟进的 AI 起不来时，工作会话里的“本轮停止”和卡上的“跟进停住了”各说一次，然后停住（`state.stalled`）：原来定时检查每 40 分钟排一轮必然失败的跟进、每次都在会话里说一遍。停住期间 `wakeSupervisor` 只把事件存进 `pausedEvents`；宿主记录能解释的原因（`followAiBlock`：策略、是否安装、`excludedReason`，额度按 `outOfQuotaUntil`）由定时检查看着，恢复后清掉标记叫醒一轮；其余等本人（卡上的“再试一次”即对没暂停的任务 `resume`、换 AI、补充要求）。卡上停住时多“再试一次”“换跟进的 AI”。
- 话题里的“长任务进度”卡上面换成同一份短内容，任务书和完整记录折叠在下面。

同一批里的另外几处：

- **运行引用**（`src/channels/citations.ts`）：发出 omem 的消息里 `[文字](run:<id>)` 和裸写的 `run:<运行 id>` 原来原样发出，飞书里是打不开的链接；现在换成 `<webUrl>/#/runs/<id>`，没有网页地址时只留文字。
- **网页通知页**（`web/src/views/Notifications.vue`）：被 `replaces` 替换的旧状态不再各占一行。`listNotifications` 只列每条链最新的一条，`/api/notifications` 给它带上 `earlier`（`notificationHistory`，最近 20 次）和 `earlierCount`，页面上点“这条之前更新过 N 次”展开。
- **测试**：`test/supervisor-notice.test.ts`；卡片样例在 `scripts/card-preview.ts`（`long-task*`）。

## 助手改了技能、规则、角色后的通知：先说以后有什么不同，只留“撤回”（2026-12-01）

从 `src/agents/behavior-changes.ts` 的 `noteBehavior` 读起。

- 写技能、档案、规则、关注、技能分组和经验的工具多了可选参数 `change_effect`（`changeWords`）：做改动的 Agent 写给本人看的“以后会有什么不同”。通知正文依次是这句话、`为什么改：<change_reason>（<来源>）`、之后并进来的各次改动、一句“已经生效，不用处理；觉得不对 7 天内可以撤回”和末尾唯一的“看完整对照”。来源由 `sourceOf` 从 `runs.trigger` 写成人话，不再贴运行标题。
- Agent 没写时由 `standIn` 顶上，不调模型：新建的用它自己的 description（技能、档案、规则）或关注说明；修改的只说改到哪些小节或哪些设置（`touched`），规则另写“现在是：<说明>”。不再有“N 个文件 · 加了 N 段”和逐行的代码。
- 这条通知是“知道一下、可以撤回”，不是提问：选项只有“撤回”；`items/pending.ts` 的 `pendingView` 不列 `behavior-change`；`settleOldChanges` 在启动时和每次有新改动时把 7 天（`UNDO_DAYS`）没撤回的收起。发出时带“保留”的旧卡片按选项文字处理，仍然能点。
- 合并改成原地更新：同一份东西的上一条通知还在等汇总，或它第一次写入不到一小时（`MERGE_MS`），新的写入更新同一个 ask 和同一条通知（`asks.context.notes` 记每次的那几句），已经发到飞书的卡片经 `reviseAsk` 原地重画。卡片用 `ui.head` / `ui.body` 排版。
- 接口：`GET /api/ui/:id` 的 `change` 多了 `notes`、`undo`、`undoDays`；`GET /api/notifications` 的 `behaviorChange` 从 ask id 改成 `{ askId, undo }`。
- 测试：`test/behavior-changes.test.ts`。

## 复盘提的技能改动直接生效；Agent 页有了“进化”（2026-12-01）

- `propose_profile_change(kind="skill")` 在档案复盘的运行里不再写一条待批的提议，而是 `applyReviewSkill`（`src/agents/proposals.ts`）：技能存成启用的版本、挂到档案，`profile_proposals` 留 `applied`（`resolved_by = review`），并走 behavior-change 通知。工具新加可选的 `change_effect`、`change_reason`，写给本人看。提示词、设置和别处提的技能提议不变。
- 通知上的撤回会连带卸掉这次挂上的技能、把提议记成 `rejected`（`resolved_by = undo`）并记本人“不要”，同样内容不再提。本人停用的技能复盘不改。
- `saveSkill` 重写时保留原有 frontmatter 里它不管的字段；`skillEditedByOwner`（按库提交的 `user:` 来源和未提交的改动判断）命中的技能，复盘的改动留作 `pending` 提议并在 `reason` 开头写明，`decideSkill` 不自动采纳，一次性存量处理同样跳过。
- `adoptPendingReviewSkills`：升级后第一次启动把还在 `pending` 的复盘技能提议生效一次（同名只用最新，其余 `expired` / `superseded`；提议后又改过的技能不覆盖），发一条汇总通知，`kv` 的 `review_skills_direct_at` 防重复。
- `src/agents/evolution.ts` + `GET /api/evolution`、`GET /api/evolution/:id`、`POST /api/evolution/:id/:action`（仅本人）：把 behavior-change 的 ask、`profile_proposals`、`repo_lessons`、`replay_effects` 的技能启用、`audit_events` 里代你回复的升降档、免提醒规则规整成同一种条目，不建新表。网页 `EvolutionFeed.vue`：Agent 页的“进化”tab（`#/agents?tab=evolution`），档案页“进化”小节和技能页“最近的改动”用同一个组件。
- `AskOption.style`（`"default"`：第一个按钮也不高亮）和 `lapseAsk` 的第四个参数（收起后卡片上的标签，默认“已失效”）：behavior-change 的“撤回”是灰色按钮，7 天后收起写“已保留”。
- 测试：`test/behavior-changes.test.ts` 新增三个用例，`test/evolution.test.ts` 新文件。

## 早上的“今天”只留要本人定的几件事；提议类的不再逐条问（2026-12-01）

- **原来**：“今天”把每晚的各种提议全铺在一张卡上：等你处理按类别计数、要建成工作线吗、要不要跟、明天会过期、AI 提议的指标、下次同类的事、各线新的下一步、复盘提的改动。本人不看，积压越来越多。
- **卡片**（`src/items/today.ts`）：简报两三句 → 要你定的 → 等你做的 → 快到期（三天内）→ 我在跟的（现状有变化的线各一句）→ 最后一行指向工作页。每块有上限（`TODAY_MAX`），都空就不发。选项标题经 `cardLine` 清掉引用编号。复盘提议只在当天有新的或有快过期的时带一句数量。
- **工作线**：`propose_lines` 直接归线并标成助手自己归的（`src/items/tentative.ts`，`kv` `line_tentative:<id>`），要有 `why` 和至少一件本人未结束的事项，最多 5 条；工作页可留下、解散；不进卡片，久无动静自己解散。
- **下一步**：没有 `ask`、不改代码的步骤在“能做就做”的线上直接开始（一天最多 6 步）；其余上卡片，显示 `ask` 那句话（存在 `item_next.refs` 的 `ask:` 条目）。
- **自动建的事项**（`src/items/auto.ts`）：后台新建要 `why` + `follow`，可带 `my_step`；判定为直接建、助手先跟着、不建。先跟着的 7 天没动静放下；`my_step` 在卡片上问一次。候选事项不再列进待处理清单。
- **到期**（`src/items/expiry.ts`）：过期前交 item-keeper 看一眼，`settle_items` 多了 `later`（先放着，90 天）。不再问“明天会过期”。
- **指标**（`src/data/metrics.ts`）：`METRIC_BAR` 门槛，提的时候拒掉不合格的，`sweepMetricProposals` 每小时收存量，收掉的在数据页可拿回来。提议的指标不再列进待处理清单。
- **跨空间的事项进展**（`src/items/update-proposals.ts`）：本人的事项当场并入时间线，成员的仍等复核。
- **学到的做法**（`src/situations/teaching.ts`）：一句话、带 `gist`，只在卡片上问一次。
- **没有迁移**：新状态都在 `kv`、`item_next.refs`、事项事件和 ask 的 context 里。

## 操作规则可保存特殊字面键的字段路径（2026-12-01）

HTTP 请求体与工具参数共用的字段路径校验接受 JSON 双引号下标。含点号、括号、空格或引号的键可按完整键名保存规则，合法 JSON 转义保留原义；无效转义和裸控制字符在保存时拒绝。

旧点号路径仍表示嵌套字段，不归并到同名的字面键。针对字面键的旧规则须改用引号下标。保存后的特殊字面键规则能匹配原值；浏览器上报字段已遮盖时，在场和离场都转单次审批，不提供记住选项，批准只供原请求使用一次。

从 `src/core/config.ts` 的 `jsonPattern` 读起。`test/operation-policy.test.ts` 覆盖保存、重载及 HTTP / 工具匹配；`test/browser-bridge-gate.test.ts` 验证实际审批、原请求隔离和旧点号规则的嵌套语义。
