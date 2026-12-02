---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-12-02
---

## 只读命令少打扰：替同事跑的不再逐条问本人，申请提醒一天一条，报错文案也能认成没权限（2026-12-02）

- **起因**：一个成员一轮排查里连着收到三条“去申请权限”的提醒（三个服务各一条），其实每次都已经用本人的登录查到了；同一轮里另一种“没权限”的报错文案带着本次调用的参数，`outcomes` 只能整字段相等，认不出来，于是既没换本人的登录也没提醒。另一轮替不是 omem 用户的同事查资料，每条只读查询都发卡片问本人，卡片只有“只这一次”。
- **替同事跑的只读调用**：`gateOperation`（`src/agents/command-gate.ts`）在 `credentials.ownerFallback` 打开且出借为 `auto` 时，对 `guestCredential` 的调用先问是不是只读（`readOnly` 声明或插件的 `readOnlyCall`，`guestReadOnly`），是就不再套“替同事运行”的审批规则，按原判定放行，写运行事件和 `credentials.command` 审计（`asker` 是提问人）。规则或插件判定为 approve / deny 的不变。
- **卡片多一个选项**：替同事运行的卡片加“这次运行里的同类操作”（`runChoice`，只有本人能点，只在这次运行里有效；这条规则是宿主临时合成的，没有“以后按这条规则放行”）。
- **申请提醒合并**：`inviteCredential` 在本人的登录已经查到（`covered`）时按凭据记一天一次（`denied:covered`），正文写明这次已用本人的登录查了；没人查到的仍按申请链接各发一次。
- **`outcomes` 的 `contains`**：`{ json, contains }` 在字段是字符串且含这段文字时命中（4–200 字），`packages/plugin-sdk/credential.ts`、`credential-registry.ts`、`credential-outcome.ts`。
- **测试**：`test/command-judge.test.ts`（替同事的只读放行、开关关闭、运行内放行）、`test/credential-outcome.test.ts`（`contains`、提醒合并）。

## 改文件工具可以动本轮自己的临时目录；拒绝说明带路径（2026-12-02）

- **起因**：成员的对话轮不能改工作区，后端自带的改文件工具因此一律被拒，哪怕目标在本轮的 `/tmp` 里（同一个文件用命令写是允许的）。拒绝说明只有“Editing files”，看不出是哪个文件；`upsert_item` 被拒时提示“写工作文件（write_file）”，模型拿后端自带的改文件工具去写，又被拒一次。
- **放行范围**：`acpPermission` 新增 `scratch`（`acp.ts` 按本次运行的沙箱给出：`/tmp`、私有临时目录在沙箱里的别名、`runs/<id>/scratch`；不在沙箱里时为空）。不可写的运行里，edit / delete / move 请求报了路径且全部落在这些目录下就放行，操作规则照常再判一遍；有一个路径在外面或没报路径仍拒绝。
- **说明更具体**：拒绝说明带上请求里的路径（最多三个）；被拒后接着做的那句说明写清“改文件的工具这一轮只能动 /tmp 里的文件，要留跟进记录用 omem 的 write_file”；`upsert_item` 的提示点名 omem 的 `write_file` 工具。
- **实测**：traex 在它自己沙箱允许的目录里（工作目录、`/tmp`）改文件不发许可请求，只有它写不了的路径才来问，所以放行规则主要对每次改文件都问的后端起作用，对 traex 起作用的是带路径的说明。
- 测试：`test/acp-permission.test.ts`。

## 自己接着说的不再被前台另开话题，别人的默认当补充（2026-12-02）

- **起因**：成员在自己交代的事进行中补了一句线索，前台判成“另一件事”，在群里另开了话题。人要说别的事一般会换个地方说。
- **硬约束**：`runFrontDesk` 里发消息的人和进行中那一轮的发起人相同（`turnPerson`，全部是对话轮）时，这次前台运行的 `denyTools` 带上 `start_separate`。本人接别人发起的那一轮不算同一个人。
- **角色说明**：`roles/front-desk.md` 把另开拆成“别人说的另一件事”一节（`<!-- tools: start_separate -->`，没有这个工具的运行读不到），写明别人的话默认当补充转交，明说是另一件事或完全不沾边又要花时间才另开；`hand_to_assistant` 单独一节。
- 测试：`test/front-desk.test.ts`（自己跟进时工具清单里没有 `start_separate`；三个另开的用例改成由别人发起的那一轮）。

## 一步操作被拒不再断掉整轮；失败说明另发；重启不再误判后端故障（2026-12-02）

- **起因**：一位成员让助手建需求单并上线，这一轮跑了十一分钟后失败，接手的后续一轮几分钟后同样失败。两次都是 Agent 想用改文件的工具、宿主按“这一轮不能改文件”拒绝，codex 一系的 Agent 把拒绝当成中断，以 cancelled 结束整轮。
- **被拒后接着做**：`acp.ts` 记下本轮最近一次被拒的操作；Agent 因此以 cancelled 结束、而 omem 没有要它停时，在同一个会话里再发一句说明（哪一步没放行、这不是让它停、改文件类的改用命令写到临时目录），最多两次（`REFUSED_RETRIES`）。
- **失败说明另发**：这一轮失败或被停下时，飞书上不再用失败说明悄悄替换进展卡片（原地替换不提醒，卡片又在后来的消息上面）。`endTurnCard` 把卡片改成“没做完”、保留已说的话，说明作为新回复发出；经会话发送的失败通知同样处理。
- **前台**：原来那一轮已结束时前台一律不回话，已转交的消息由后续一轮自己回答；“工作轮已结束，已把这几条消息排成后续一轮”改成“刚才那一轮已经结束，这条消息接着处理”。角色说明补一句：拿不准是不是另一件事就当补充转交，不另开话题。
- **重启**：pm2 停服务时沿进程树逐个发信号，Agent 比 omem 早几秒被杀。原来只有“Agent 自己以 cancelled 结束”会等一等，进程被信号杀掉的会立刻记后端故障并换后端，一次重启让好几个运行换了 AI。现在被信号杀掉（没有退出码，连接先断开的也等进程报退出）同样标成 `interrupted`，等待从 3 秒改成 8 秒，`runner.ts`、`sessions.ts` 在记故障和换后端之前先 `stoppedMeanwhile`。
- 测试：`test/acp-permission.test.ts`、`test/say.test.ts`、`test/restart-kill.test.ts`、`test/front-desk.test.ts`。

## 前台不设时限、答不出就不回；模型显示具体名称（2026-12-02）

- **起因**：成员在本人发起的一轮进行中问进度，前台以成员身份运行，读不了那一轮的运行记录，反复试工具到 45 秒超时，只回一句“请再问一次”，再问还是一样；那句话发出时原来那一轮其实已经答完。
- **去掉时限和固定句**：`front-desk.ts` 不再有 45 秒限时。前台监听进行中的工作，最后一个结束时取消自己的模型会话，运行以 `output.silent` 结束、不写消息；`answerFromChannel` 对它返回 null，渠道只撤掉“处理中”表情。模型出错或没给出回答时，别人的消息同样不回；发起人自己的消息照旧转给进行中的一轮。
- **快照写明读不到**：给非发起人的快照多一行，说明那一轮的运行记录和会话读不到、进展只有快照里写的；`roles/front-desk.md` 的“问进度”同步改成快照里有的直接答、不用工具去试。
- **模型名**：经密钥接入、只收推理点 ID（`ep-…`）的后端，下面这些地方原来直接显示 ID，现在都经 `modelDisplayName` 显示它背后的模型：飞书回答的脚注（`answerNote`）、运行里的“使用 AI”状态行、`/model` 的当前后端、排队超时和额度用完的提示、内部命令行不可用的提示、Wiki 核对用的 AI、前台快照、`switch_run_ai` 的结果，以及评测集两个侧栏。运行记录里存的仍是 ID。

## 成员读得到的飞书原件改按飞书的成员名单和文档权限（2026-12-02）

- 上一版按“最近 30 天在群里说过话”认成员、只从他第一次发言起给看，只说不看的人读不到，过 30 天也回溯不了；文档只认群里贴过的、答复一天后变回只有标题。改为跟飞书一致：
- 新表 `lark_chat_members`（群成员名单和他的历史起点）、`lark_chat_member_sync`（每个群列没列成）、`lark_doc_public`（文档链接是否对全公司公开）。新的后台任务 `lark-readers`（每 10 分钟，`src/auth/lark-readers-sync.ts`）：用本人 lark-cli 列群成员、本人不在就用机器人，open_id 经 `identities`/`lark_people` 对上账号；列失败或被截断时不改名单；新进名单且连了飞书的成员用他的身份取第一条能看的消息作为起点（取不到就整个群）；文档用本人身份查 `permission.public`，`tenant_readable` 等算全公司公开；连了飞书的成员用他的身份逐篇问其余文档。机器人收到进群事件时把这个群排到下一批。
- `src/auth/chat-readers.ts` 改为读这些表：群按名单（说没说过话都算），单聊和列不出的群按说过话；文档按公开范围或答复，答复一直有效到下一次刷新；读一篇不公开的文档时答复超过一天先重问，问不到沿用。`askFeishu` 按文档的实际类型（`wiki_nodes.obj_type` 或链接）问，不再一律当 docx；空间内“按飞书权限显示”对全公司公开的文档直接放行，`readableSourceIds` 同样认它。
- 测试 `test/chat-readers.test.ts` 重写：没说过话的成员、退群、列失败、按他能看的第一条截、单聊、公开和不公开的文档、成员连飞书后的逐篇核对、网页。

## 群里的同事读得到记在本人空间的群（2026-12-02）

- 新的 `src/auth/chat-readers.ts`：成员最近 30 天在某个群里发过言（`lark_messages` 按发送人查，新索引 `lark_messages_sender`），就能读这个群记在别处空间的副本，从他第一次发言起（`lark_message_lines` 对上消息时间，对不上的行不给）。群里在那之后贴过的飞书文档按他自己的飞书连接核对（`askFeishuAbout`，结果在 `source_access` 留一天）。只认群：采集游标或原件标成 group/topic 的，没标过的要有三个以上的人说过话。受限原件、停用账号、本人、访客、回放、读取范围不含他个人空间的运行都不放开。
- 接入：`search` 工具在平常范围之外按 `SearchOptions.sourceIds` 另查这些原件后按分数合并，命中块夹着更早的行时只显示能看的行，且能看的部分也要对得上查询词；`read_source`（含 `msg:om_…`）按行截；`read_conversation` 和会话类材料认同一个群的会话（`readerConversation`），别人的会话只给他第一次发言之后的消息；`validateItemRefs` 在带上调用者时允许引用能看的行；网页 `GET /api/sources/:id`、`/messages` 经 `auth/routes.ts` 放行后按行截，不带标注、引用页和归档记录，原件页不再取归档记录。
- `addMaterials` 从 `upsert_item` 收到运行 id（之前没传），会话类材料据此认出正在回答的群。
- 设计见 `docs/v2/multi-user.md` “按飞书权限放开”；测试 `test/chat-readers.test.ts`。

## 修复：成员在群里问助理时读不到、引用不了这个群的会话（2026-12-02）

- 群会话按群的采集空间归档（多半是本人的空间），成员那一轮只能读自己的空间，所以 `read_conversation` 报“不能访问空间 … 的会话”，`upsert_item` 等引用群里的 `msg:` 报“无权引用空间 … 的来源”。
- `src/items/evidence.ts` 新增 `inAnsweredChat`：这一轮正在回答的会话，以及同一个飞书群或私聊里的其他话题（`external_id` 的 `#` 前相同），算作调用者看得到的内容。`read_conversation` 和以调用者自己为准的 `validateItemRefs` 调用（带上 `runThread(ctx)`）放行这些；别的会话和给别人写的引用不变。
- 测试：`test/answered-chat.test.ts`。

## 运行里沙箱和权限出问题时通知本人（2026-12-02）

- 新的 `src/agents/run-trouble.ts`：`addRunEvent` 写下失败的工具调用和状态时顺手检查（不扫表）。`bwrap:` 报错、只读文件系统、`EROFS`、沙箱起不来、资料视图不可用算沙箱问题；runner 给这一轮套了 omem 沙箱（`markSandboxedRun`，令牌撤销时移除）就报“omem 沙箱里的命令出错”，否则报“后端自己的沙箱挡住了命令”（`later`，进稍后汇总）。
- `credentialOutcome` 判成普通失败、输出却像拒绝（HTTP/status/errno 后跟 401、403，permission denied、no permission、没有权限……）时报“凭据插件没认出这是‘没权限’”，带命令和前几个子命令，提示去插件补 outcomes。
- 签名去掉运行 id、哈希、数字和家目录；同一签名一轮只算一次，第一次等 1 分钟让同时出错的运行并进来，之后至少隔 10 分钟更新，经 `notifyRecurring` 24 小时内合成一张卡（飞书卡片不会因频繁更新撞上限频）。

## 修复：命令把报错 JSON 夹在文字里时认不出“没权限”，成员的只读命令没有用本人的登录兜底（2026-12-02）

- 成员的只读命令先用他自己的登录跑，宿主按插件的 `outcomes` 认出“没权限”才发申请链接并改用本人的登录。有的命令行报错是 `错误: {"permission_url": …} (errno=401)` 这种文字里夹 JSON，宿主只认整段或整行 JSON，于是当成普通失败交回，没有兜底。
- 宿主现在也读一行文字里夹着的 JSON 对象；`outcomes` 多了 `{ json, present: true }`（字段有非空值就算命中，SDK 的 `CredentialOutcome` 同步）。具体命令的声明在私有插件里补。

## 修复：traex / codex 在沙箱里跑命令报“Read-only file system”（2026-12-02）

- 11-28 起沙箱的 `/tmp` 改为绑定挂载 `~/.omem/sandbox/tmp/<范围>/files`（跨轮保留）。绑定挂载在 `/proc/self/mountinfo` 里露出宿主路径，traex、codex 这类后端执行命令前要把 `/tmp/codex-daemon-<uid>` 在这个宿主路径上也遮住，而该路径在沙箱里被数据目录遮罩盖着、建不出来，于是它们自己的每条命令都报 `bwrap: Can't mkdir parents for …/files/codex-daemon-<uid>: Read-only file system`（成员、本人、回放都中招）。
- 现在 `bwrapArgs` 把同一个目录也挂在它自己的路径上（`privateTmpAlias`，目录本身在 `/tmp` 下时不挂），数据只读视图为它留挂载点；`test/own-sandbox.test.ts` 检查两处挂载。

## 修正：成员看到的借用确认文案不再说“本人”（2026-12-02）

- 成员的写命令请主人用自己的登录执行时，发到成员会话的“已请…确认”、运行事件和给 Agent 的提示（`credential-confirm.ts`、`credential-execution.ts`、`credential-outcome.ts`）改用 `nameForOthers` 给出的主人名字。

## 修复：同一个群在两个关注里时，收集本人回复的步骤整段失败（2026-12-02）

- `collectOwnerReplies`（`src/channels/listen-coach.ts`）给本人的回复建案例时用 `rs_own_<消息>` 作 id，存在检查却按关注查：同一个群在两个开着的关注里，第二个关注插入同一 id 就报 `UNIQUE constraint failed: reply_samples.id`。这一步在心跳的同一个 try 里排在 `coachDue`、`problemsDue` 前面，于是三步一起停：游标不前进，关注不再整理经验，跟进中的问题不再按时回看。
- 现在第二个关注的案例 id 带上关注 id（`ownCaseId`，`learnFromHistory` 同样），插入遇到已有 id 跳过；`test/listen.test.ts` 加了两个关注共用一个群的情形。

## 下游改读整理结果：事项跟进、事项收尾、写 Wiki、归空间、定关注（2026-12-02）

同一批群消息原来被整理、事项跟进、事项收尾、写 Wiki 各读一遍。第二期让下游按整理结果工作，只按引用读那几行；设计见 `docs/v2/source-findings.md` 第二期。

- **整理读过哪些行**：本人的 ingest 运行正常结束时记下每份原件这次读的行区间（kv `ingest_read:<人>:<原件>`，文档记版本；`src/sources/store.ts` 的 `noteIngestRead` / `ingestRead` / `ingestReadRanges`）。失败、取消、跳过（只供检索、忽略、关了自动整理）的不记，这些行下游照旧读原文。
- **事项跟进**（`src/flows/follow.ts` 的 `collect`，`src/flows/follow-findings.ts`）：整理读过的行只推进游标，批次内容换成这件事和下面事项新增的整理结果（游标是 `item_follow_cursors` 的 `~findings` 行，按 `created_at, id` 前进，每批最多 60 条）；有整理结果的批次不再调决策模型预筛。退路：omem 会话、整理没读的材料按原始行给，另起一节；整理还拿着的行等，最多 `ingest.chatWaitMinutes + 45` 分钟。`note_item_change` 接受整理结果引用的行和本次 `read_source` 读过的行。整理任务里加上正在跟进这份原件的事项（`itemsFollowing`），整理才能关联到它们。
- **事项收尾**（`src/items/expiry.ts`）：推断已办的依据改为关联到这件事或其下事项的 `owner_reply` / `result` / `decision` 整理结果，以及引用本人后来原话的未关联同类；只引用事项来源行的不算。整理没读过的本人原话照旧附原话，排队中的批次最多等 12 小时。`item_checks` 加列 `findings`，同一条只判一次；item-settle 自己修订出的整理结果也记为判过。DONE 表情路径不变。到期前看一眼附最近的整理结果。`chatOpenItems` 补上来源引用了这个群的本人事项。
- **写 Wiki**（`src/sources/chat-brief.ts`）：规划和写作任务附涉及的群的画像和整理结果（只取决定、结果、背景、阻塞、进展，带引用），写明整理读过哪些行、其余回原件读；整个空间规划列最近整理过的 8 个群。`wiki-planner`、`wiki-writer` 加 `read_findings`、`read_profile`、`revise_source_finding`，页面引用原件行。distiller（存量整理）不变。
- **归空间和分级**：archivist 的旁证加 `chatProfile`（不进重判指纹，同一个群已有判断照旧沿用）；`digest_jobs` 的分级不再选整理定过档的原件（`attention_run` 是 ingest 运行），任务写了要求时例外，聊天原件附群画像和整理定的档。
- 角色：`item-follow`、`item-keeper` 加 `read_findings`、`revise_source_finding`；各角色依据原件行引用，整理有误时先 `read_source` 再 `revise_source_finding` 并写依据。

## 登录态的「试一下」只试草稿、不保存（2026-12-02）

- 扩展 DevTools 登录态页“怎么看出现在是谁”：「试一下」把表单里的草稿过一遍本地校验后带在 `omem-user-state:identity` 里取一次（`tryIdentityDraft`，`chrome/src/panel/login-settings-view.ts`），不保存；按钮不再变成“保存并试一下”，有没保存的修改时结果后跟“· 还没保存”。「保存」仍是单独的按钮。
- 有清单的档案点「不用了」时显式传 `identity: null`（之前省略 identity，后台按“保留原探针”处理，清不掉）。e2e `user-state-panel-settings` 加了改路径不存、试一下、刷新后探针仍是旧的一步。

## 整理结果与画像；事项跟哪些群改由整理决定（2026-12-02）

起因：一个研究事项被自动挂进三个无关的值班群。事项跟进前的找群先按标题两字切词和群消息字面重合打分（“修问题”的“问题”），再让决策模型只看标题和一句现状判断；挂上一个后，值班同学和自动回复账号又被当成“共同参与者”把同团队的群连带进来。设计见 `docs/v2/source-findings.md`。

- **整理结果**（新表 `source_findings`，`src/sources/findings.ts`）：整理每批用 `record_findings` 交“几行说明了一件事”，带引用、类型、话题、相关的人，可带 `item_id`；带 `item_id` 的进展走原 `propose_item_update` 的路径进时间线（抽成 `routeItemProgress` / `submitItemUpdate`，`info` 不进），整理角色不再有 `propose_item_update`。读者只拿到引用原件全部可见的；修订写新行（`superseded_at / superseded_by`），标有误是 `retracted = 1` 的新行；`revise_source_finding` 和带 `revises` 的 `update_profile` 要求本次运行 `read_source` 过对应行（`read_source` 记 `source-read` 运行事件；没有运行的本机 `omem mcp` 记在进程内，一次性 `omem tool` 改不了）。`revise_finding` 已被编码评审占用，所以叫 `revise_source_finding`。
- **画像**（新表 `profile_facts`，`src/sources/profiles.ts`）：群的用途、类型、话题、谁在推，人的角色、在做什么、在哪里是关键人物；人的键邮箱优先（复用 work-state 的 `personEmail`）；群话题 14 天没新引用算过期。整理和 work-state 用 `update_profile` 写；`personBrief` 给本人运行人物卡加卡里没有的共享事实，给成员和访客运行只给能看到的共享事实（`ownerContextParts` 的 `reader`、分诊、群对话开头）。
- **整理任务**附“群的背景”（`src/sources/ingest-context.ts`）：群画像、这批发言人的画像、群已关联的开着的事项（`chatOpenItems`，排除本人移除过的）、最近的整理结果，各有上限。`roles/ingest.md` 第 3 步改为整理结果与事项，加“群和人的画像”一节（值班轮转的人、自动回复账号、只说客套话的人不算关键人物）。
- **事项关联**：删掉 `discoverFollowChats` / `observeFollowChats` / 历史证据行和决策场景 `item-place`（旧配置的键被忽略）。整理结果带 `whole_chat` 时宿主把群挂进事项材料（“整理关联”，`linkChatFromFinding`），本人移除或从关注拿掉的不挂回；助手挂的群连续 5 批整理（ingest 结束时 `settleIngestBatch` 计，只算写了这个群整理结果的运行）没有这件事就放下；`item_chat_follow` 的 after_ms / checked_at / clues / evidence 不再写。
- **接口和网页**：`GET /api/findings`、`GET /api/profiles`、`GET /api/profiles/person-of-page`、`POST /api/findings/:id/retract`、`POST /api/profile-facts/:id/retract`，返回带 `canRetract`。群原件页“群画像与整理结果”（`ChatDigest`），事项面板和工作线“整理结果”（`FindingList`），人物卡“共享画像”（`PersonProfile`）；演示数据只在 `doc-screens.ts --serve` 时写入。
- 工具分组：`read_findings`、`read_profile` 进 read 组（15 个，已到上限），`record_findings`、`revise_source_finding`、`update_profile` 进 curate 组；`record_findings` 在 `ROLE_TOOLS` 和 `CORE_TOOLS`。

## 操作截图按原任务卡停下，假服务补齐领取确认（2026-12-02）

- **脚本问题**：刚结束的任务卡保留 30 秒，截图脚本点第一个“停下”会点到旧卡，当前任务继续占用标签页。改为按 taskId 等待并点当前卡，任务结果超时直接报告，不吞掉后继续排队。
- **假服务**：明确处理 ack 和 presence，任务保留到领取确认、结果到达后清理该任务的待批；等待空闲只看未结束的任务，不等旧卡消失。
- **入口**：`chrome/scripts/shots-act.mjs`；假服务单测 `test/browser-shots-act.test.ts`。`pnpm --filter omem-chrome run shots` 新增为现有 `shots.mjs` 的命令入口，Mock 和操作截图仍由同一脚本调用，商店截图用 `shots:store`。


## 通道 e2e 按领取确认和原任务事件等待（2026-12-02）

- **假通道**：poll 返回的任务保留到 ack 或 result，在场变化取消回包后仍能重发；取消包只交一次。结果等待以原 taskId 的 result 事件完成。
- **用例状态**：审批等原任务的 pending；worker 重启前等本任务发出请求并进入下一步。XHR 先等 hello 和钩子安装，超时用例等原生请求到达后保持响应未结束，验证 timeout 事件和失败结果。
- **入口**：`chrome/e2e/bridge-fixture.ts`、`bridge-browser-commands.ts`、`bridge-extra-scenarios.ts`、`bridge-xhr-command.ts`；假服务回归在 `test/browser-bridge-fixture.test.ts`。


## 浏览器判定的无效地址返回 400（2026-12-02）

- **参数错误**：判定 schema 先确认 URL 能解析，再检查 http(s) 或 omem-extension 协议。非法地址按入参错误返回 400。
- **入口**：`src/remote/browser-bridge-gate.ts`；HTTP 回归在 `test/browser-bridge-login.test.ts`，合法登录态操作地址和协议限制保持原约定。


## 登录态身份探针可试未保存的草稿（2026-12-02）

- **消息**：`omem-user-state:identity` 增加可选 `identity`，带了用草稿，不带用档案；取值和已存探针共用同源、站点名单、GET 和字段路径校验，不写档案。
- **界面接口**：`shared/use-user-state-context.ts` 的 `probeIdentity(profileId, tabId, identity?)` 已接草稿。组件 `LoginIdentityEditor.vue` 的先保存流程和“保存并试一下”文案仍需调整；有清单档案清除探针须显式传 `identity: null`。
- **入口**：`chrome/src/background/user-state-inspect.ts`；回归 `user-state-assistant.test.ts`、`use-user-state-context.test.ts`，真实浏览器消息在 `user-state-browser-commands.ts` 的面板场景。


## 登录态设定只改传入的字段（2026-12-02）

- **扩展编辑消息**：`omem-user-state:configure` 的 `keep` 可省略（保留）或传 null（改回整份）；`identity` 可省略（保留）或传 null（清掉）。助手提议仍走必带 keep 的原契约。
- **接管和快照**：传清单时当场删掉未列出的值，接管勾选项只随有键/无键状态翻转。只改探针不裁快照、不改接管。共享层将两处旧本地保存调用转到后台。
- **入口**：`chrome/src/shared/user-state-settings.ts`、`chrome/src/background/user-state-service.ts`、`chrome/src/shared/use-user-state-context.ts`；回归见 `user-state-assistant.test.ts` 和 `use-user-state-context.test.ts`。


## 登录态判定的页面地址先遮盖（2026-12-02）

- **判定材料**：存、切、停用档案时，页面地址按普通写请求的 `redactUrl` 处理，去掉凭据、敏感查询参数和非路由片段。动作、档案和站点摘要保持原有字段。
- **入口**：`chrome/src/background/login-state-task.ts`；回归见同目录 `login-state-task.test.ts`。英文隐私政策同步说明已遮盖。


## 登录态的两样设定接上界面：只存这几项、现在是谁（2026-12-02）

- **DevTools 登录态页**：档案详情多两栏，组件 `LoginKeepEditor.vue`、`LoginKeyPicker.vue`、`LoginIdentityEditor.vue`，纯函数在 `chrome/src/panel/login-settings-view.ts`，三条消息（`omem-user-state:inspect`、`identity`、`configure`）由 `use-user-state-context.ts` 的 `inspectTab`、`probeIdentity`、`configureProfile` 发。
  - **只存这几项**：勾这一页现在的键名（同名 Cookie 合成一行，值只显示长度），读不到时退回档案里已有的键并说原因；设了以后三组标签可增删。保存走 `configure`，后台保存时马上按清单裁掉已存的值，新加的键下次存时才有值。“改回存整份”因为 `configure` 要求 `keep`，由界面经 `updateProfile({ keep: undefined })` 直接写。
  - **怎么看出现在是谁**：保存前用 `identityProblem` 查同源、助手站点名单、字段路径（补上开头的 `$.`），后台的 zod 错误由 `configureErrorText` 按字段翻；「试一下」后台只认已存的探针，有改动时先保存。没有 `keep` 的档案单独设探针，先过 `validateUserStateSettings` 再本地写。
  - **现在是谁**：`whoTargets` / `whoWatchKey` 决定问哪几份、什么时候问（打开页面、换档案、切换或停用、探针改了、页面跳走），取不到不显示。
  - **本人手动切换以后**：列表上方“已切到「X」，已打开的页面刷新后生效”加「刷新当前页」；停用按钮下一句说明。
- **「操作」页**：`chrome/src/sidepanel/login-pending.ts` 把登录态的两种待批（`/login-state/propose`、`/login-state/<动作>`）的 `body` 摆成字段，档案 id 换成本地的名字；提议的卡按钮是「存成这份设定」「不用」。
- **测试和截图**：`login-settings-view.test.ts`、`login-pending.test.ts`；e2e `user-state-panel-settings.e2e.test.ts`（`runLoginScenario("panel")`，`panel-page.ts` 的替身可以指定被检查的真实标签页）；截图 `scripts/shots-login.mjs`（`panel-login-who`、`panel-login-settings*`、`panel-login-pick`、`panel-login-switched`）和 `shots-act.mjs` 的 `side-act-*-login-state`。
- **没有的**：设定由谁定的档案里不记，界面不标；隐私政策页按现状补了助手看得到什么。

## 扩展接上 Mock 对话读取、当前浏览器和盯住定位（2026-12-02）

- **Mock 对话以 omem 为准**：侧边栏的新命令 `history` 读 `GET /api/mocks/:id/conversation`（没有集时按记下的对话 id 读），在打开、换集、重连、一轮跑完和收到这段对话的 `conversation` 事件时读；助手的回答也显示。`omem.mock.conversations` 改成缓存（多了可选的 `conversationIds`、`messages`，只留最近 20 条的消息），离线或接口报错时显示缓存并标“离线，显示的是上次的记录”。换资料目录也接得上。
- **带上这台浏览器**：发问时问后台 `omem-bridge:context` 拿通道登记的 id，作为 `assist.browser` 发出；`browserIgnored` 写成对话里一行说明。
- **提议**：读回的待处理提议和事件走同一个读详情入口，`upsertById` 保证同一张卡只留一张。
- **盯住定位**：新消息 `omem-watch:locate`（`background/watch-marks.ts`）按 omem 给的定位在当前页闪一下那一块，形状和限长在 `normalizeWatchLocate` 校验，页面里只用 `locateWatchElement`；「这一页」单子的盯住项和「盯住」页别的浏览器建的任务用它。
- **从这里读起**：`chrome/src/sidepanel/use-mock-assist.ts`、`chrome/src/shared/mock-history.ts`、`mock-conversations.ts`、`chrome/src/background/mock-tab-service.ts` 的 `history`、`watch-marks.ts`、`watch-page.ts` 的 `highlightLocator`；测试 `mock-history.test.ts`、`mock-conversations.test.ts`、`watch-locate.test.ts`，e2e `mock-history.e2e.test.ts`、`watch-result.e2e.test.ts`。

## 助手帮着认、存和切登录态；值不出浏览器（2026-12-01）

- **现象**：扩展的“登录态”只会照档案整份存整份切，本人不容易判断一个站点上哪些 Cookie 和存储键算登录、哪个接口能看出“现在是谁”；助手也碰不到这套档案。
- **改动**：
  - **档案可以只存指定的键**：`UserStateProfile` 加可选 `keep`（Cookie / `localStorage` / `sessionStorage` 三组键名）和 `identity`（同源 GET 的地址和字段路径）。显式给出后捕获、切换、自动回写和清空都只碰列出的键，空列表表示这一类不存；没有这两项的老档案行为不变。字段路径和操作规则共用 `src/core/json-path.ts`。
  - **身份探针**：扩展在页面环境用页面自己的登录取完整响应，只取出指定路径上的一个标量、限长 200 并遮盖，其余不出浏览器；对象、数组、缺字段、失败响应都不返回。
  - **三个工具**（`browser` 分组）：`browser_login_state` 看档案、键名和长度、探针的账号名；`browser_login_propose` 提议一份设定，omem 建审批卡、总要本人确认，同意后才交扩展保存；`browser_login_switch` 存、切、停用，算写操作。
  - **通道**：任务类型 `login-state` 和能力 `bridge-v1:login-state`；任务带 `title` 给「操作」页，待批项的 `body` 是键名摘要。存切执行前对 `POST omem-extension://<站点主机>/login-state/<动作>` 走同一个判定入口（在场放行、不在场要批准、操作规则可拒绝），任务和判定都记审计。
  - **Mock**：场景和维度上的 `loginProfile` 只是提示和「切过去」，本人点了才切；助手没有切场景的工具，所以没有经 Mock 带起切换的路径。
- **位置**：`chrome/src/shared/user-state-profiles.ts`、`user-state-settings.ts`、`user-state-identity.ts`、`chrome/src/background/user-state-service.ts`、`user-state-inspect.ts`、`login-state-task.ts`、`chrome/src/inject/browser-fetch.ts`、`src/remote/browser-login-contract.ts`、`browser-login-tools.ts`、`src/core/json-path.ts`、`skills/omem/references/browser.md`、`docs/v2/browser-extension.md` 第九节。
- **测试**：`chrome` 单元测试（键名清单、`keep` 的存切和清空、探针只取一个字段、各出口不含值）与 `user-state-login.e2e.test.ts` 的 `assistant` 场景（看键名 → 保存设定 → 存 A → 换 B → 切回 → 探针读到 A）；omem 侧 `test/browser-bridge-login.test.ts` 用假扩展覆盖能力检查、提议的批准与拒绝、存切的在场/规则判定和审计。

## 中途的话记在一张卡片上，回答原地替换它（2026-12-02）

- **现象**：`say` 每说一句就在飞书里多一条消息、多一次提醒，内容又常是“正在改哪一处”这类动作，打扰人。
- **一轮一张卡片**（`src/channels/lark-progress.ts`）：`runs.output.larkTurnCard` 记这一轮在飞书里的卡片。第一条 `say` 发出“处理中”卡片，之后每条把这一轮全部中途消息重画到同一张卡片上（`sayCard`：带时间、旧的在前，超过 18000 字省略最早的），更新失败才另发一张。气泡不可用时的后备卡片（`startProgress`）和它共用：先有哪张就用哪张。
- **回答替换卡片**：机器人直接回复的路径（`lark-bot.ts` 里 `answerFromChannel` 之后）和 `postToThread`（恢复投递、转交后的轮次）都先看 `turnCard`，有就用 `answerOnCard` 原地换成回答并清掉记录；卡片更新不了时改发回复。`postToThread` 只认这一轮自己的回答（带 `replyTo`、不是 `failed`）。换 AI 重跑时卡片跟到新的运行上。卡片更新不产生新消息提醒，完成的信号是提问那条消息上的完成表情。
- **网页不变**：对话页照常逐条显示“中途说的”，回答出来后也保留（打扰人的是群里的消息，网页上不存在这个问题）；消息行照常进下一轮的上下文。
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
