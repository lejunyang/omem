---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-12-01
---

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

## 带行号的配置截图保留完整凭据遮盖（2026-11-30）

截图按原 DOM 节点合并正文与实际渲染两路识别出的遮盖范围。高亮 JSON 的可见 aria-hidden 行号混入截图文本时，正文视图仍提供跨行凭据父值的结构；凭据对象和数组的子值继续隐藏。属性隐藏但实际渲染的独立配置仍由截图视图遮盖，普通配置与金额保持可见，截图后恢复原节点。

从 `chrome/src/inject/actuator-view.ts` 读起。`chrome/e2e/bridge-config-command.ts` 与 `bridge-http.e2e.test.ts` 补带行号场景，核对实际 browser_read PNG 的敏感值区域、普通字段像素及整页恢复。验证记录见 `chrome/docs/changes/bridge/validation.md`。

源码 `aff98f1c` 的完整扩展 e2e 连续三遍通过，每遍 35 文件、104 项，零失败、零跳过。宿主相关回归 19 文件、268 项及扩展 627 项单测通过；命令、耗时和像素核对结果见上述验证记录。

## 截图按实际渲染遮盖属性隐藏的配置（2026-11-30）

正文继续过滤 hidden、aria-hidden 属性下的内容。截图单独按实际渲染建立遮盖视图，再复用完整 JSON 遮盖和节点映射。CSS 覆盖 hidden 或 aria-hidden 内容仍显示时，其中的凭据对象和数组也会在截图中隐藏。普通配置保持可见，截图后恢复原节点。

从 `chrome/src/inject/actuator-view.ts` 和 `dom-actuator.ts` 读起。`chrome/e2e/bridge-config-command.ts` 解码实际 browser_read 返回的 PNG，核对敏感值区域无文字像素、普通配置像素不变及截图后整页恢复。

源码 `2ae04341` 的完整扩展 e2e 连续三遍通过，每遍 35 文件、103 项，零失败、零跳过。命令和耗时在 `chrome/docs/changes/bridge/validation.md`；宿主相关回归 19 文件、268 项及扩展 627 项单测也通过。

## 遮盖路径先匹配完整结构，再归并旧别名（2026-11-30）

宿主先有界收集正文节点的完整路径与旧格式别名，再解析上报的遮盖标记。完整路径优先匹配，字面键的同名旧别名不会抢走嵌套 URL 的标记；只有完整路径未命中时才尝试旧别名。旧别名有歧义时，全部候选保留为未知；无法还原或超限时，整个正文按未知处理。

两种键顺序及在场、离场均要求单次批准，不提供记住选项。批准仅供原 requestId 使用一次，普通字段继续按规则匹配。

从 `src/remote/browser-bridge-redact.ts` 读起，路径比较仍复用 `src/agents/operation-policy.ts` 的现有分段。`test/browser-bridge-gate.test.ts` 覆盖实际审批与原请求授权，`test/browser-bridge-redact.test.ts` 覆盖完整路径优先、歧义候选及扫描上限。

## 配置读取与截图共用保留节点的遮盖视图（2026-11-30）

网页 JSON 只替换敏感值的原文范围，保留缩进与普通字段。正文、选择器和截图复用结构化遮盖和节点对应关系；命中凭据对象或数组内的子节点时，仍按敏感父值隐藏。普通文本跨节点的键值也遮盖，之后才分页和截断。

共享视图保留没有布局盒的 `display: contents` 容器，可见后代仍参与完整 JSON 遮盖，块内选择器沿用节点映射。正文过滤 `display: none`、隐藏可见性和隐藏属性的内容；截图按实际渲染过滤，属性隐藏但仍显示的配置也参与遮盖。

截图按实际遮盖范围隐藏原节点，普通缩进配置保持可见；截图后恢复原节点。读取过程不修改原页面。

从 `chrome/src/shared/page-redaction.ts`、`chrome/src/inject/actuator-view.ts` 和 `dom-actuator.ts` 读起。`chrome/e2e/bridge-config-command.ts` 核对隔离执行器输出、实际 browser_read 截图、普通配置像素和 extract 结果。

## 遮盖路径在生成时保留字面对象键边界（2026-11-30）

扩展与宿主对含点号、括号、空格或引号的对象键使用 JSON 引号下标。`$.items[0]["amount.secret"]` 与嵌套路径 `$.items[0].amount.secret` 分开匹配；`.0` 和 `[0]` 仍读取同一成员。宿主按正文实际结构转换旧扩展的未转义标记，无法还原时按字段未知审批。

从 `chrome/src/shared/bridge-redaction.ts`、`src/remote/browser-bridge-redact.ts` 和 `src/agents/operation-policy.ts` 读起。宿主回归验证两种数组写法的普通字段放行、零待批，并保留八组单次审批与原请求授权断言；隔离桥单测和通道 e2e 核对引号路径传递、判定正文遮盖与实际发送保留原正文。

## 遮盖路径保留对象键中的空格和后缀（2026-11-30）

操作规则路径先统一数组下标，再按完整路径分段。遮盖路径不丢弃对象键中的空格和后缀，`amount secret` 与同级普通字段 `amount` 分开匹配；普通字段放行规则仍可生效。被遮盖字段及其父子路径继续单次审批，`.0` 和 `[0]` 等价。

从 `src/agents/operation-policy.ts` 读起。`test/browser-bridge-gate.test.ts` 覆盖同一数组元素中普通字段和带空格敏感键并存，并保留八组在场、离场、字段及元素父路径的单次审批断言。

## 网页 JSON 配置先按结构遮盖再分页（2026-11-30）

网页读取对完整 JSON 正文和可见的独立配置块复用录制的结构化遮盖。敏感键对应对象或数组时隐藏整个值，普通字段保留。配置与标题并列或被高亮标签拆开时，先处理完整块，再合并正文、处理普通文本、分页及选择器截断；原页面保持原样。

从 `chrome/src/shared/bridge-results.ts` 和 `chrome/src/inject/actuator-dom.ts` 读起。`chrome/e2e/bridge-http-command.ts` 用非安全 HTTP 配置页核对隔离执行器输出、短页续读和选择器结果。

## 遮盖数组路径与规则字段读取统一分段（2026-11-30）

操作规则的 `.0` 与 `[0]` 都按成员键 `0` 读取和比较。被遮盖数组字段、其子路径和数组元素父路径在本人在场或离场时都转单次审批，不提供记住选项；批准只供原请求使用一次，同级普通字段继续按规则匹配。

从 `src/agents/operation-policy.ts` 读起。`test/browser-bridge-gate.test.ts` 覆盖两种写法、数组元素父路径、在场与离场，以及原请求批准的消费与隔离。

## 浏览器回归等待异步条件的实际真值（2026-11-30）

连接切换用例的异步运行态和结果等待提前结束，任务没有被取消而等到步骤超时。Playwright 的 waitForFunction 将 Promise 视为真值；等待 Chrome 消息、storage 或 fetch 的结果时，改用共享的 waitCondition，实际为 true 才继续。

最终源码 `9cffe940` 的完整扩展 e2e 连续三次通过，每遍 35 文件 101 项，零失败、零跳过。时长和完整命令见 `chrome/docs/changes/bridge/validation.md`。

从 `chrome/e2e/wait-condition.ts`、`bridge-browser-commands.ts` 读起。HTTP、真实宿主与 popup 响应检查沿用同一等待；`test/browser-e2e-wait.test.ts` 覆盖异步 false 不提前继续、持续 false 按期限失败。

## 生效连接变化才停止浏览器任务（2026-11-30）

通道比较当前连接的归属、实际地址、令牌、浏览器身份、站点集合和 CDP 能力。无关连接增改删、连接显示名与默认空间变化保留原任务和审批，名单换序及重复项也不触发重连。开启 CDP 时先返回 CDP 拒绝，再检查任务代次。

从 `chrome/src/background/bridge-client.ts`、`bridge-service.ts` 及 `bridge-service.test.ts` 读起。通道 e2e 经 `chrome/e2e/bridge-isolation.ts` 分别使用临时资料目录，先等待后台注册完成，结束后整体关闭；覆盖无关配置变化保持单次发送、有效连接切换停止和 CDP 同时切换的原因。

## 遮盖字段所在父对象也转单次审批（2026-11-30）

HTTP 字段规则读取包含遮盖字段的父对象时，按信息缺失转单次审批。遮盖字段的子路径同样处理；数组其他元素、同级普通字段和名字相似的字段继续正常匹配。

从 `src/agents/operation-policy.ts` 的字段规则判定读起。`test/operation-policy.test.ts` 覆盖父子路径、数组与同级字段，`test/browser-bridge-gate.test.ts` 检查在场也转单次审批。

## 浏览器回归的连接、注册和预期等待边界（2026-11-30）

本地 Mock 集测试隔离扩展里共享的连接：旧假连接没有 Mock 接口时，标签页先加载远端列表会得到 404。用例明确复现这个错误，建集、选集和清理期间切为本地，结束后恢复。观察入口测试先等内容脚本注册队列完成，再移除自动脚本；CDP 状态回复也等待这条队列，迟到的注册不会覆盖测试前提。

审批超时用例先等原任务的 pending，再让假服务将审批过期。回放动作完成后，预期探测跨过截止时间归为 expectation；动作执行超时仍为 timeout。

从 `chrome/e2e/mock-local-set.ts`、`pick-browser-commands.ts`、`bridge-observer-command.ts`、`bridge-browser-commands.ts` 和 `chrome/src/background/actuator-service.ts` 读起。`actuator-replay.test.ts` 用慢响应分别检查两个阶段的分类。

## 操作状态补齐来源、失败现场和审批依据（2026-11-30）

任务状态提供歧义候选、运行标题、发起人及会话来源，结束状态保留 30 秒。记录提供在场、规则、技能、批准和默认依据；待批请求带有界的遮盖后正文、原因和能否记住批准。

写请求地址与正文在离开扩展前遮盖。规则要读取的 JSON 路径被遮盖，或要匹配的父对象包含遮盖字段时，转为单次批准，其他字段沿用规则匹配。原请求 id 区分遮盖后相同的请求；响应和页面内容沿用通用遮盖边界。页面正文、提取值与错误文字复用录制的完整敏感键判定，pwd、ticket、credential 和回跳字段也遮盖。

从 `chrome/src/shared/bridge-messages.ts`、`bridge-protocol.ts`、`bridge-redaction.ts` 和 `src/remote/browser-bridge-gate.ts`、`src/agents/operation-policy.ts`、`command-gate.ts` 读起。发起信息从运行和会话主键查询，不扫描运行事件。

## 浏览器任务确认领取后才结束重发（2026-11-30）

宿主在 poll 响应后继续保留未确认任务，再次轮询按原 id 重发。扩展先存领取账本再确认；运行中不重复执行，已完成的任务重交原结果。焦点、在场和侧边栏变化使用独立上报，不打断携带任务的响应。

从 `src/remote/browser-bridge.ts` 的 acknowledge、`browser-bridge-http.ts` 的 ack / presence 和 `chrome/src/background/bridge-client.ts`、`bridge-service.ts` 读起。两端单测覆盖响应被对端中止、持久幂等与在场上报。

## HTTP 页写请求异常回传步骤失败（2026-11-30）

注入脚本共用可在非安全上下文使用的消息 id。请求在登记前读取正文或准备判定时出错，也将当前文档与任务范围内的失败材料交给后台。普通操作和回放都在请求核对完成后记录步骤成功；末步保留请求收尾窗口。所有完成握手的文档都能回传内部错误，解除启动保护只认主文档。

从 `chrome/src/inject/request-id.ts`、`hook-gate.ts`、`gate-bridge.ts` 和 `chrome/src/background/bridge-gate.ts`、`actuator-service.ts` 读起。`chrome/e2e/bridge-http.e2e.test.ts` 用非回环 HTTP 测试页覆盖规则拒绝及登记前内部错误；执行器单测覆盖写请求失败不记点击成功。

## 关注程度对着“这个空间收什么”定；存量整理不再一次只跑一批（2026-11-30）

- **原来**：当天早些时候给“忽略”加的一类写的是“和本人不相干的别人的私事”，例子和措辞都按工作场景写（“以后工作里不会去查它”）。omem 也用在学习和生活上，一个空间收什么各不相同。存量整理（`digest`、`triage`）在 `runs.ts` 里固定一个槽，十个空间的分级任务只能一批一批排着跑，模型的并发名额和角色的其他后端都用不上。
- **判断标准**：`roles/triager.md` 的四档改成对着“这个空间收什么、本人拿它做什么”定，同一份材料在不同空间可以不同档。依据的顺序：任务里的“本人要的”、“本人在这个空间定过的档”、环境里的空间说明（SPACE.md 的范围）和本人的偏好，都没有时看空间名字、类型和已有材料。流水账式的记录留不留看本人对这个空间怎么说，没说过不自己定成忽略。`roles/ingest.md`、`roles/distiller.md`、`set_source_attention` 的描述和 `skills/omem/references/sources.md` 同步成“这个空间不收的”。
- **本人定过的档当例子**：`ownerChoices`（`src/agents/digest.ts`）列出本人在这个空间亲手定的原件（每档最近 8 份）、本人定的目录档和本人否定过的 Agent 目录档（最近 12 个），写进分级任务的“本人在这个空间定过的档”。Agent 定的不算例子。
- **并发**：`bulkSlots(app)` = 后台并发数的三分之一、至少 1 个，替换原来的常量 `BULK_SLOTS = 1`。存量整理仍是单独一类，不占后台槽；每批用哪个账号由 `capacity.ts` 的模型槽决定（角色默认的满了用 `roleModels` 里配的其他后端）。各任务每批结束才排下一批，所以几个空间自然轮着跑。
- **测试**：`test/attention.test.ts`（`ownerChoices`、`broughtBy`）、`test/run-bulk-share.test.ts`（并发 6 时同时两批）、`test/prompt-budget.test.ts` 的 triager / ingest 基准按实测更新。

## 原件目录树收起零散文档和已忽略的；“忽略”包括和本人不相干的（2026-11-30）

- **原来**：采集不看内容，定级靠新材料整理（`ingest`）和手动发起的分级任务（`triager`），两处的“忽略”都只写了“没有信息量的”（空模板、刷屏通知）。别人的二手转让帖、接龙这类写得很完整但和本人不相干的文档一直留在“一般”。目录树里每个知识库是一个顶层目录，别人分享的单篇文档各占一个（常驻服务器的个人空间顶层 303 个节点，288 个是知识库，其中 181 个只有一篇）；忽略的原件仍留在原目录。
- **判断标准**：`roles/triager.md`、`roles/ingest.md`、`roles/distiller.md` 和 `set_source_attention` 的描述里，忽略分两类：没有信息量的；和本人不相干的别人的私事和个人记录。看讲的是谁的事、本人有没有份，不看写得认不认真；别的团队的业务资料是“仅检索”。本人自己写的、点名本人的不忽略。
- **旁证**：`broughtBy`（`src/agents/digest.ts`）按 `meta.parentUrl` 给出“跟着《…》里的链接带进来的”，写进分级、精读和新材料整理任务里每份材料的那一行。
- **目录树折叠**：`treeChildren` 的 `fold`（只有 `GET /api/sources/tree?fold=1` 用，Agent 的 `list_sources` 不变）。没有级别和关键词筛选时，忽略的原件不计入各节点，只剩忽略原件的节点不显示，返回里多 `ignored`；总数仍含忽略的。顶层的知识库节点若只显示一篇文档、往下是一条没有旁支的链，收进虚拟节点 `~loose`（“零散的知识库文档”，不是目录节点，不能设档），里面直接列那篇文档的节点（键不变，`from` 是知识库名）；这样的知识库少于 3 个时不收，知识库或途中节点设过档、指定过空间（`wiki_node_homes`）的保留原目录。
- **网页**：`SourceTree.vue` 请求都带 `fold=1`；根上有 `ignored` 时在最下面加“已忽略”，它下面是同一棵树按 `level=ignore` 读的结果，键加 `~ig~` 前缀（`locate` 负责还原）；“零散的知识库文档”“已忽略”“仓库”这三个收纳目录没有设档菜单。
- **测试**：`test/source-catalog.test.ts`（折叠前后顶层、`~loose` 的内容、忽略计数、设过档的知识库保留、关键词筛选时忽略的照常出现）。

## 同一个会话里每个人有自己的 Agent 会话（2026-11-30）

- **原来**：一个会话只有一个后端 Agent 会话（`conversations.agent_session` 等列），会话键里带发起人和账号，换人说话就对不上。群里 A、B、A 轮流问时每次换人都新开会话，只带摘要和最近 12 条消息，A 原来的会话被覆盖丢掉；成员每次换人还重新选 AI（`otherSender`），后端跟着来回换。
- **现在**：新表 `conversation_sessions`（迁移追加在 `src/core/db.ts` 末尾），会话 × 人一条：会话键、后端会话 id、工作目录、轮数、`state`（上次给的场景、焦点、这个人这一轮所在的空间、上一轮最后一条消息时间）、最近使用时间。人是本人、成员 id，或 `guest:<飞书 id>`（几个同事一起、认不出是谁时不留会话）。`threadTurn`（`src/agents/sessions.ts`）只找自己那条：键、工作目录相同、没满 `maxTurns`、空间没变才恢复；满轮数、换了 AI 或账号时新开并删掉自己的旧会话。会话的 `agent_*` 列是最近使用那条的副本（`/status`、拉取和旧代码照旧读）；只有这几列的旧会话第一次读时按会话键认人（`personOfKey`）补成一条。
- **中间的话**：接着自己的会话（在线或恢复）前，若上一轮之后有别人说过话，提示词前加“你上一轮之后会话里的其他消息”（`sinceLastTurn`）：从第一条别人的消息开始，含对他们的回复，最多 16 条、8000 字，更早的提示用 `read_conversation`。没人插话时不加。
- **AI 跟人走**：重新选 AI 的条件从“没有会话或换了发起人”改成“这个人没有能接着用的会话、满轮数、或这一轮类型变了”；选中的照旧记在 `memberAuto[人]` / `auto`。换成别的时写状态“X 在本会话用的 AI 从 A 换成 B（原因，重新选择）”；规则不允许原来的 AI 时写“这一轮不能用（原因），改用 …”。额度、限流、故障时的换用仍由原来的回退链处理并写状态。
- **上限与清理**：每个会话最多 3 人（`MAX_PEOPLE`），保存时把最久没用的挤出去，并立即删除它的后端会话（`retireSession`）。`resetAgentSession`（`/compact`、`/space`、`/link`）和 `updateThread({ agentSession: null })` 清空所有人的条目；删除会话（`DELETE /api/conversations/:id`）删掉条目；停用或删除的成员在读取时和清理循环里（`pruneUnusableSessions`）去掉。清理循环原来只保留被 `conversations.agent_session` 引用的对话会话，现在也保留被任何条目引用的，其余交给后端删除。拉取覆盖数据库时（`src/core/pull.ts` 的 `localize`）清空这张表，它不随拉取同步。在线进程每个会话仍只有一个（`Live.person`），换人时释放，记住的“已经给过的记忆和技能”也按人分开。
- **测试**：`test/person-sessions.test.ts`（假 ACP：A、B、A 恢复 A 的会话并带上 B 的问答、没人插话不加；本人和成员的键与会话互不串；第 4 人挤掉最久没用的并删除其后端会话、他再来时冷启动；停用的成员被去掉并由清理循环删除；`/compact` 清空所有人、清理循环删除；旧会话按键认人后恢复）；`test/threads.test.ts` 不变通过。

## 凭据插件可以在调用时判定只读，兜底不再只认事先列出的子命令（2026-11-30）

- **原来**：成员没有可用登录、靠“本人的登录兜底”或出借跑命令时，只认插件 `readOnly` 里事先列出的子命令（每条命令最多 256 条）。按方法名判断的通用 RPC、一条 SQL、上千个查询子命令都列不进去，成员在这些查询上一律被拒。
- **现在**：`CredentialCommand` 多了可选的 `readOnlyCall(call, ctx)`（`packages/plugin-sdk/credential.ts`，登记校验在 `src/agents/credential-registry.ts`）。`credentialExecution` 没命中 `readOnly` 时问它一次（`readOnlyCredentialCall`，`src/agents/credentials.ts`）：上下文用本人的（借出去的是本人的登录，成员自己的插件设置不参与），3 秒超时，出错或不是 true 都算否；true 等同命中 `readOnly`，走兜底和出借，不参与资源预检。本人自己的运行不问。
- **测试**：`test/credential-execution.test.ts`（判定为只读时走兜底、上下文是本人的、判否和出错都不借）。

## 对话里 CLI 后端起不来时换下一个；豆包 CLI 在本人沙箱里能拿到运行锁（2026-11-30）

- **对话不换后端**：对话的第一个后端不是 ACP（豆包 CLI、claude-cli、codex-cli）时，`threadTurn` 只在额度、排队和沙箱起不来时换下一个，进程启动即退出、连接断开这类故障直接让这一轮失败，后备清单形同虚设（例：豆包 CLI 报“无法开始运行”，一轮 5 秒就失败）。现在和 ACP 一样：`isRetryableAgentError` 或 `isBackendDown` 时记下故障（`noteBreakdown`）换下一个，状态写“<后端> 出错（原因），改用 …”；这一次已经写过东西时，把写过的告诉接手的后端（`partialAttemptNote`）。豆包自己报的“Local wait timed out … Remote task completion is not confirmed”不算故障，仍让这一轮失败（远端可能还在做，换后端可能做两遍）。
- **豆包 CLI 在沙箱里起不来**：豆包 CLI 每次启动都要写 `doubao_cli/app/runtime.lock`。本人沙箱把成员账号用的安装挂载（`account.mounts`，即整个 `doubao_cli/app`）当运行时只读挂上，盖住了可写的状态目录，锁打不开（`file_error=-5`），沙箱里的豆包运行从没成功过。现在落在后端可写状态目录里的这类挂载不再只读，可执行文件所在的 `app/current` 仍只读（`ownMounts` 按 `installRoot` 处理）。
- **测试**：`test/choose-ai.test.ts`（对话的 CLI 后端启动即退出时改用后备）、`test/own-run.test.ts`（沙箱里 `doubao_cli/app` 可写、`app/current` 只读）。

## 成员 AI 顺序用完后改用本人的其他 AI；失败原因不再贴到群里（2026-11-30）

- **顺序用完就失败**：`selectMemberRunAccount` 按 `agents.members.order` 逐项试，都不行就抛错，本人另有额度充足的 AI（不在顺序里）也不用。现在顺序用完后，按这一轮的 failover 列表（`failoverProfiles`，含这一轮原本的 AI）再试，借本人登录仍要额度已知且充足；都不行才失败。运行状态写明改用了哪个。
- **失败原因贴到群里**：`answerFromChannel` 把 `处理失败：<错误>` 原样发回会话，错误里是选账号的过程（谁没登录、本人哪个模型额度用完）。现在只有本人在自己读的会话里才看原文；群里或成员看到一句“这次没处理成，已经告诉…”，原因带运行 id 私下通知本人（`failureReply`）。
- **测试**：`test/member-ai.test.ts`（顺序用完改用本人的 AI，全无空位才失败）、`test/channel-failure.test.ts`。

## 成员借用本人的 AI 登录时，命令仍用他自己的登录（2026-11-30）

- **原来**：成员的一轮借用本人的 AI 登录（`commandHomeUser` 是本人、`userId` 是成员）时，凭据插件登记的命令一律被执行器以“命令的登录不跟着借”拒掉，只有登记为只读、且打开了“本人的登录兜底”的子命令能跑。成员自己登录了某个公司 CLI，提交、部署这类写命令照样跑不了，Agent 还会让他去接自己的 AI 账号。没隔离的这类运行里，命令则直接用本人环境里的登录。
- **现在**：用哪份登录只看发起人。`borrowedAiLogin(ctx)`（`src/agents/credential-outcome.ts`）认出这类运行，命令拦截（`src/server/http.ts`）把插件登记的命令全部交给 `credentialExecution`，读写都算。他有可用登录时：沙箱运行照常经这一轮的执行器流式执行，`executionPermit` 以发起人身份放行（`asRequester`），`executorMounts` 用他的账号 HOME，登录变量取 `credentialMemberEnv`（不取本人的 AI 账号），工作区和 stdin 照旧，垫片回报的结局经 `/api/credentials/outcome` 记到他名下；没隔离的运行由 `requesterExecution` 经 `runWith` 在他的账号沙箱里跑（空工作目录、没有 stdin），结局（`credentialOutcome`）同样按他记。没有时：只读命令先按出借（`lendExecution`，从原函数拆出）和兜底处理，和他用自己的 AI 时一样；其余由 `askForLogin` 替他发起登录，对话等授权完接着做，没有对话的运行只提醒（`inviteCredential`），命令不执行。这类运行里没执行的命令一律拒绝，不再落到本人环境的登录上；兜底让命令在本人环境里跑的那一支用 `ownerHome` 标出。
- **审批**：`runWith` 原来要求持有人的操作规则是放行，用发起人自己的登录时，命令拦截已经批准过的“需审批”也放行。
- **拒绝说明**：执行器只会因为标准登录（git、npm、gh 等）和本人登记的受保护命令拒绝这类运行，说明改成“凭据插件登记的命令会改用发起人自己的登录运行，X 不是这类命令……请接入自己的 AI 账号”（`src/agents/command-executor.ts`）。成员运行的常驻说明（`commandLoginNote`）列出全部登记的命令，写明和这一轮的 AI 用谁的登录无关。
- **测试**：`test/credential-execution.test.ts`（借用时已登录读写都用他的登录、审批后执行；未登录时不执行、不用本人登录、提醒授权或对话等待；兜底旧行为；新拒绝说明）、`test/command-executor.test.ts`（本人沙箱里的成员运行经执行器拿到他的 HOME、登录变量、工作区文件和 stdin，结局记他名下，没登录时拒绝）。

## 群里截图读得到了：只知道 key 的图片存成图片原件，复制到本轮能打开的地方（2026-11-30）

- **存不成图片**：上下文里的图片没有采集名，`messageFile` 用 file_key（`img_v3_…`，没有扩展名）当文件名导入，`importFile` 认不出是图片、当二进制丢掉，只回“已下载到 …，omem 读不了它的正文”。现在名字没有扩展名时补上下载文件的扩展名。
- **沙箱里看不到**：成员沙箱里 omem 的文件只经启动时固定的数据视图露出，中途下载的文件不在里面。`lark_message_file` 给的图片和读不了的附件、`read_source` 给的图片原始文件，都复制一份到本轮的 `runs/<id>/scratch/files` 再给路径（复制不链接，Agent 能写那里）。
- **不知道用哪个工具**：群里上下文行只有 `![Image](img_…)` 和行末的消息 id，Agent 去试了公司 CLI 的飞书子命令。上下文带图片或文件时，这一轮后附一句用 `lark_message_file` 读。
- **测试**：`test/lark-message-files.test.ts`（只知道 key 的图片存成图片原件、路径在本轮 scratch 里）。

## 一轮开始后第一个超时点不再误杀正在干活的 Agent；成员命令被拒的说明写准（2026-11-30）

- **误杀**：`idleWatchdog` 的 `close()` 只清掉定时器，之后再 `touch()` 会重新开一个。会话建好（setup 计时关掉）到第一轮开始之间，Agent 发来的更新（命令列表、配置变化）会碰到 setup 计时，把它重新打开；之后没人再碰它，一个超时长度后它照样触发，把正在干活的第一轮当作“超过 N 秒没有任何活动”停掉。一周内报这个错的 8 次运行里有 5 次是这样：这一轮开始后正好 601 秒被停，停之前几秒到一分多钟还有工具调用。现在关掉的计时器不会再被碰开（`src/agents/spawn.ts`），setup 结束后 `touch` 也先换成空操作（`src/agents/acp.ts`）。
- **成员命令被拒的说明**：成员的一轮借用本人的 AI 登录时，命令的登录不跟着借，只有凭据插件登记为只读的子命令能用本人的登录兜底。兜底已经打开时，原来的拒绝仍写“只读命令在打开‘本人的登录兜底’后用本人的登录”，像是让人去打开开关。现在兜底打开时写明这条子命令没有登记为只读（`src/agents/command-executor.ts`）。
- **测试**：`test/stall.test.ts`（关掉的计时器不再触发）、`test/credential-execution.test.ts`（两种拒绝说明）。

## 点名 AI 的提示不再进回答，重启时被取消的对话轮次不再发空回答（2026-11-30）

- **同名后备不算另一个选择**：`/claude` 同时对得上 `claude`（ACP）和它的后备 `claude-cli`，原来每次都提示“还有 /claude-cli，可用对应命令或设备名选”。现在选中 ACP 后端时不再列同一程序的 CLI 后备（`src/agents/ai-spec.ts`），别的设备、带密钥的后端照旧提示，`/claude-cli` 仍能点名。
- **提示不进回答**：点名时的提示原来拼在这一轮回答的最前面，发进群里。现在记成运行的一步（`status` 事件，`src/agents/jobs.ts`）。
- **重启时的对话轮次**：对话轮次不经 Agent 宿主，重启时 Agent 和 omem 一起收到停止信号。Claude 的 ACP 会把进行中的一轮按 `cancelled` 正常结束，omem 当成正常回答，群里出现“（Agent 没有给出文字回答）”。现在 omem 没要求取消而 Agent 以 `cancelled` 结束的一轮按失败处理（`src/agents/acp.ts`）：关停期间运行留在“运行中”，重启后在同一会话里接着做；不在关停时报失败，不发半截回答。
- **测试**：`test/ai-spec.test.ts`（不提同名后备）、`test/stall.test.ts`（替身自己按 cancelled 结束时报失败）。

## 豆包 CLI 的说明列出这一轮的 omem 工具名（2026-11-30）

- **现象**：11-29 起后台角色（笔记复核、质量巡检、评审负责人、评审项）开始落到豆包 CLI 上，这几类运行大多一次 omem 工具也没调到。评审负责人没登记计划，退回按条件选档。
- **原因**：豆包把 ACP 传入的每个 MCP 服务都改名成 `acp_<十六进制>`（叫 `omem` 时也一样，11-26 起的记录都是），工具不直接列出，要先 `tool_search`。它的搜索不保证确切工具名排第一，搜 `submit_review` 曾返回内置的 `submit_plan`。工具不超过 30 个的运行没有 `omem_help` / `omem_call`，模型却按说明去搜这两个名字，或按 “omem” 搜，搜不到就认定没有 omem 工具；`DOUBAO_ACP_NOTE` 里“名字以 omem_ 开头”也是错的。
- **改法**：`doubaoAcpNote(工具名)`（`src/agents/doubao-cli.ts`）替代固定的说明，`dispatch.ts` 按运行令牌取这一轮 MCP 列出的工具名（`doubaoToolNames`）写进去：说明服务在豆包里的名字、按工具名搜、搜不准就按用途搜，没有 `omem_help` 时说明列出的就是全部。豆包这边的三点（服务名丢失、MCP 工具一律延迟加载、确切名字不优先）已整理给豆包团队。
- **测试**：`doubao-cli.test.ts` 两条（说明列出工具名、取到的就是本轮 MCP 的工具）。
