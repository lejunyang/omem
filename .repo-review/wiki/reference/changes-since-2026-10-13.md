---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-12-11
---

## 2026-12-11：斜杠命令可以连着写几个

本人在飞书发 `/opus5.5 /topic`（用这个 AI、新开话题）时只有开头的一个命令生效，`/topic` 被当成给模型的话。

- **能连的命令**（`src/agents/commands.ts` 的 `Command.chain`）：`opens`（`/new`、`/topic`）开新会话或话题，`sets`（`/ai`、`/model`、`/agent`、`/as`、`/mode`、`/space`）改这个会话怎么答；按后端、模型或组名选 AI 的命令也算 `sets`。没写 `chain` 的（`/status`、`/search`、`/remember`……以及以后新加的）只能单独用，后面的 `/词` 是它的文字。
- **切分**（`parseCommandChain`）：只看消息开头连着的命令。第一个命令之后，下一个 `/词` 是能连的命令或认得出的 AI 名才算新命令，否则（路径 `/tmp/a.txt`、`/status`、不认识的词）归前一个命令；`/new`、`/topic` 自己带了文字、AI 名后面跟了问题时，连写到此为止，剩下的整段是问题。所以 `/opus5.5 讲一下 /topic 命令怎么用` 只认开头一个，`/new /status 是什么意思？` 的问题仍是 `/status 是什么意思？`。
- **执行**（`runChain`）：先全部解析，核对 AI（不认识的模型、对得上几个模型、不可用、规则不许）后才动手；`/new` 或 `/topic` 先执行，其余按写的顺序作用在开出的会话上，所以写的顺序不影响结果；问题交给最后那个会话，带 AI 时这一轮也带 `turnAi`。两个开会话的命令写在一起时都不执行。
- **回执**：没有问题时几条回执合成一条回复；有问题时和单个命令一样记进这一轮的步骤。中途某个命令没生效（设置类命令的失败改成内部的 `refuse`，单独用时回复的话不变）就停下，回执写明哪些已经生效、哪个没生效、后面哪些没执行、问题没交给 AI；已经开出的会话或话题留着，回执发在那里。
- **其他**：`/topic` 在连写里可以不带任务，开出话题后回“已开新话题”；`/model` 在连写里不弹模型卡片。快捷命令仍只展开开头的那一个，展开出来的文字里有几个命令同样连着生效。访客和别人的补充：连写里有选 AI、`/ai`、`/agent`、`/model`、`/topic` 任何一个时整条当普通文字。
- 测试：`test/command-chain.test.ts`。
## 2026-12-11：建规则时能指定空间，成员也能让助手建规则

本人在私聊里让助手建规则，规则只能落在个人空间：`save_rule` 没有空间参数，要放到业务空间得本人去规则页挪。

- **`space` 参数**（`src/agents/tools.ts` 的 `save_rule`、`ruleSpace`）：给了就用它，`rule.spaceId` 也认，参数优先；新建不给时用本会话的空间，改规则不给时沿用原空间（本人改全局规则仍是全局，以前会被挪进本会话的空间）；给了别的空间就是挪过去，原空间和新空间都要能放规则。写不了的空间报错里列出这次能放规则的空间；回执写明建在 / 挪到哪个空间。
- **成员**：原来有“改规则”的成员就能用 `save_rule`，只是规则只能落在会话所在的空间；默认的成员预设没有“改规则”，工具不在他的运行里。现在他能把规则放进这次能访问的任一空间。新建和停用的规则仍保持停用、确认卡片只给系统主人；投递会话、转发目标、以谁的身份运行、完全访问、脚本的限制都不变。
- **挪走已启用的规则要重新确认**（`src/rules/store.ts` 的 `persistRule`）：不是主人的人把已启用的规则换了空间，规则变回停用并发确认卡片给系统主人；网页保存同样。
- **报错说清去哪开**（`src/auth/tools.ts`）：按人给的能力（“改规则”这类）不够时，报错写着要主人在 设置 → 成员 打开哪一项。
- 文档：`docs/v2/rules.md`“助理也能建规则”一节、`skills/omem/references/owner.md`、`site/features/rules.md` 补充说明。
- 测试：`test/rule-space.test.ts`（本人指定空间、挪空间、全局规则不动、越界被拒；成员建成待确认、越界被拒、没权限的报错、投递会话 / 转发 / 以谁的身份运行被拒、挪走已启用的规则要重新确认），`test/situations-chat.test.ts`（本人用 `save_situation` 的 `space`）。

## 2026-12-11：简报的几种做法并排做成原型，设计同学看着页面选

设计助理交 `choice` 简报时只有文字选项，设计同学要自己想象差别；要看页面得有人另外发起原型，而一个仓库同时只能开一个预览，几种做法各开一个原型也比不了。

- **简报带原型**（`src/uidesign/briefs.ts`）：`uidesign_brief` 的 `choice` 可带 `prototype_in`（业务仓库空间）。宿主当场发起一个原型，简报的选项就是要并排做的做法；发起不成时简报照常交，结果里写原因。
- **一个原型里并排做**（`src/uidesign/protos.ts`）：做法写进原型的任务，处理者用地址参数切。场景多 `option`（演示哪一种）和 `value`（放进地址的场景值，几种做法共用一个 Mock 场景时和 `name` 不同）。带两种以上做法的版本按做法列场景，不发确认卡，也不能确认。`uidesign_proto_start` 也能直接给 `options`。
- **换卡片、收敛**：版本交了以后每个选项记上链接和截图，设计同学的卡片换新，这一轮的会话收到 `[原型]` 消息（`protoOptionsReady`）；他选定后宿主让同一个处理者只留那一种（`narrowProto`），那一版照常确认。
- **网页**：原型页的场景标上做法，并排的一版不显示确认按钮；简报页能显示宿主存的截图。
- 档案 `uidesign-assistant`、技能 `uidesign-intake` 和 `uidesign-prototype`、`skills/omem/references/uidesign.md` 一起改了。没用真实模型跑过。
- 测试：`test/uidesign-protos.test.ts`（并排的版本、名字对不上被拒、换卡片、选定后收敛）。

## 2026-12-11：后端的模型改了名照样能用，列不出指定模型时先重新检测；评审重试过的交办能确认推送

TraeX 升到 0.221 后模型 ID 改成了显示名（`Doubao-Seed-Evolving` → `Seed-Evolving`），设置里还写旧 ID 的评审项每次都报“这次不可用，上次检测时有它”，等满四次重开会话后整轮评审失败；本人点了“重试评审”、评审通过后确认推送，又报“只能确认已完成的交办”。

- **改名照用**（`src/agents/probe.ts` 的 `renamedModel`，`acp.ts` 的 `pickModel`，`execution.ts`）：会话里没有指定的 ID 时，看上次检测时它的显示名、检测记下的改名（`ProbeInfo.renamed`）和运行记过的名字（kv `run-model-names`），新列表里有这个名字就按新 ID 用，运行里写一句“现在把模型 X 叫作 Y”。`saveProbe` 拿新旧两次检测比，旧 ID 不在了而它的显示名是新 ID 的，记进 `renamed`，之后的检测保留到新 ID 也不在为止。
- **先重新检测**（`acp.ts` 的 `redetectModels`）：会话没列出指定模型时，不再直接按“目录没取全”等着重开，先检测一次这个后端：列出了或认出改名就马上重开；列表和上次差不多长、确实没有这个模型时直接失败（不换别的后端，`other`），报错写“刚重新检测过……最接近的是 Y，在 设置 → AI 里换成它”（`models.ts` 的 `similarModels`）；列表明显比上次短（同样没取全）时不保存，照旧等着重开。同一后端同时缺模型的运行共用一次检测，保存了的十分钟内复用。
- **评审重试后能确认**（`runs.ts` 的 `reviveReviewedRun`）：评审项全部没跑成时编码轮记为失败（“评审没有完成”）；重试的评审跑完后把它改回完成。确认推送时遇到已经评审过、只因这个原因失败的轮次也先改回（`code-branch.ts`），修之前卡住的那些能直接确认。
- 测试：`test/models.test.ts`（相近名字、改名的记录与保留）、`test/execution.test.ts`（真实 ACP 下按旧 ID 跑到新 ID、缺模型时立即重新检测并失败）、`test/stall.test.ts`（目录没取全时照旧等）、`test/review.test.ts`（只改回评审失败的轮次）。

## 2026-12-11：PostgreSQL 上检索读进程改成只读连接

- **只读**：读进程连 PostgreSQL 时带启动参数 `default_transaction_read_only=on`（重连也保留），经它发的写语句会被拒绝；全文检索要拿索引状态的 `FOR SHARE` 行锁、状态表可能要建，只有这一步单开 `set transaction read write` 的事务（`src/core/sql-driver/open.ts` 的 `readWrite`）。
- **超时**：服务给每个读任务带上截止时间，读进程开始前设 `statement_timeout`（剩余时间加 1 秒，至少 1 秒），服务超时杀掉读进程后服务端的查询也会停；读进程先收到 57014 时报回检索超时。
- **测试**：`search-process` 在 PostgreSQL 上验证写语句被拒、被杀的慢查询在服务端也停了。`db-entry-postgres` 的“缺少升级脚本”改用空的脚本目录（仓库已带真实升级脚本到 0278）；安装检查的表清单补了 `uidesign_figma_plugins`。

## 2026-12-11：借凭据不再拉人进群，确认卡上加“进入群聊”；机器人申请加人权限

借凭据的确认卡发出时，宿主会让机器人把不在来源群里的持有人拉进群，好在群里给他一张临时卡。机器人应用没开通 `im:chat.members:write_only`，飞书回 400（99991672），运行事件只写了“Request failed with status code 400”。`lark-setup.ts` 的权限清单里注释写着机器人不往已有群加人，可 `lark_invite` 先由机器人拉、持续跟进的升级拉人都靠它：前者失败时不留记录直接改用本人身份，后者整步失败。

- **不自动拉人**（`src/channels/lark-credential-confirm.ts` 的 `remindHolderInGroup`）：只有持有人已在来源群时才发群内临时卡。
- **“进入群聊”**（`joinCredentialChat`，`src/agents/credential-confirm.ts` 在来自飞书群的请求上加 `ui.actions` 的 `credential:join`，`src/channels/lark-actions.ts` 处理）：只有持有人能点，问题还开着时有效，点了不算回答；机器人拉不进且开了 `credentials.confirm.inviteAsOwner` 才用本人身份，同时通知本人。写 `credentials.confirm.join` 审计和运行事件。`hasUi` 把只有 `actions` 的 `ui` 也算上（原来会被丢掉）。
- **权限和错误说明**：机器人权限清单加 `im:chat.members:write_only`；`src/channels/lark-send.ts` 的 `botAddFailure` 把飞书错误码写成人话（99991672 点名缺的权限），借凭据、`lark_invite`（写进错误日志）和升级拉人（`src/situations/escalations.ts`）都用它。
- 测试：`test/lark-credential-confirm.test.ts`（在群、不在群、网页、私聊四种卡片；进入群聊的机器人拉进、缺权限、本人身份接手）。

## 2026-12-11：借登录只问确认有权限的人，同一资源一轮只借一次

一位成员查一个网关 PSM 的日志没权限，本人的登录预检也说没有，宿主随后给两位从没开放过凭据的同事各发了一张“想借用你的凭据”卡片：候选人只是最近用过同一种凭据的人，卡片先发、同意后才预检（同意的那位预检出也没权限）；助手并行发的几条查询各自找人，45 秒内问了两个人；其中一条看到已有卡在等，返回的却是“持有人没同意”。

- **发卡前先预检**（`src/agents/credential-execution.ts` 的 `holderCanRead`）：发起人没权限时，要发卡的持有人没有近期有权记录就先用发起人自己的登录、或开放给他的本人登录预检他（`checkAccess` 的持有人和查询对象分开），只有 `allowed: true` 才发卡；未知按没有处理。一次借用最多这样预检四位（`CARD_PRECHECKS`），被跳过的不占“一次最多试两位”的名额，说明里写跳过了几位。缺登录的出借路径不变。
- **一轮同一资源只借一次**（`lendExecution` 包住原来的 `lendOnce`）：按运行、发起人、凭据种类、资源去重；后来的调用等第一条，第一条借到了再各自走（任务内同意不再发卡），没借到就直接返回“这一轮刚为同一资源找过人借登录”，附申请链接。
- **说明写对**（`src/agents/credential-confirm.ts` 的 `confirmCredential` 返回 `"pending"`）：同一任务、持有人、资源已有卡在等时写“已有一张借用卡在等某某答复”。
- 测试：`test/credential-execution.test.ts`（预检后发卡、预检没有或未知时不发卡、并行两条只发一张卡）。

## 2026-12-11：豆包 OpenAPI 在设置里列出可选模型

宿主早已能给豆包 OpenAPI 列模型（应用读不了 `/v1/models` 时取本机豆包命令行的 `model list`，逐个建空会话核对，`src/agents/doubao.ts` 的 `doubaoModels`），但网页判断“哪些后端报得出模型”只认 ACP 和豆包 CLI，豆包 OpenAPI 的默认模型、按角色和按任务类别选模型的下拉只有“跟随默认”。

- **一处判定**（`web/src/lib/probes.ts` 的 `reportsModels`）：ACP、豆包 CLI、豆包 OpenAPI；`AiBackend.vue`、`AiPickRow.vue`、`views/settings/ctx.ts` 都用它。豆包 OpenAPI 和豆包 CLI 是两组，默认模型各存各的（OpenAPI 存模型 id）。

## 2026-12-11：帮你回复没查到东西就不发卡片，快模型超时由更强的模型接着查

一周 152 次帮你回复里，29 次快模型 90 秒没看完，本人仍收到一张只写“快模型没看完 / 还在查”的卡片；47 次“要接着查”里不少只是“我继续核”“有结果回你”这类许诺；确认和闲聊也被判成要接着查。

- **不发空卡片**（`src/rules/first-look.ts` 的 `withholdFirst`）：快模型超时、出错、没交，或交了 `escalate` 但 `text` 为空时，第一条不发（`delivered.withheld`），深查的结论就是本人看到的第一条。关注这一批的结论照样送回本人（`deliverDeep` 认 `withheld`）。
- **更强的模型接手**（`partialWork`、`unfinishedText`）：超时、出错时从这次运行的事件里取快模型完成的工具调用、返回和最后的想法，放进深查（规则的 Agent、关注这一批、有人找你的处理、持续跟进的首轮）的任务，写明接着往下查、查过的不重查。
- **角色说明**（`roles/first-look.md`）：确认、闲聊、说给别人的算 `quiet`；给配置、给权限这类只能本人做的算 `owner`，说明里写了怎么处理的不再问“接不接”；`escalate` 的 `text` 只写查实的，没有就留空，`first_look_outcome` 允许它留空，其他结果仍要有字。
- 测试：`test/first-look.test.ts`、`test/situations.test.ts`（假 Agent 的 `[slow]` 停下前先说一句，检查深查任务里带上了）。角色说明用 Haiku 在五条真实消息上重放过。

## 2026-12-11：帮你回复的卡片能写方向接着查，@ 机器人时带上之前查到的

本人反馈帮你回复的卡片只能点按钮，没法说往哪查；在话题里手动 @ 机器人，它又从头查一遍。

- **卡片带输入框**（`src/rules/first-look.ts`）：只给本人的卡片（第一条和深查结论）底部是输入框和“接着查”。没在查时起一轮深查，任务里是帮你回复查到的、上一轮深查的结论和本人写的方向（`continuedMaterial`）；“要接着查”那种卡片按钮叫“补充给它”，写的话经 `queueRunSteering` 送进正在跑的那一轮，它没读到就结束的，发完结论再带着这些话起一轮（`output.directions`）。原来一张卡片只能接着查一次、只有答完和要本人定的才有，现在都能，次数受原来的每日上限管。
- **表单提交**（`src/channels/lark-actions.ts`）：`first-look` 卡片的表单提交按 `continue` 处理，`direction` 是写的方向。
- **@ 机器人时的上下文**（`src/agents/sessions.ts`、`src/rules/first-look-material.ts` 的 `earlierLooksContext`）：群里 @ 机器人的这一轮，说的是帮你回复看过的消息（话题根消息、话题里的消息、引用的那条）时，带上这个人最近一周的帮你回复结论、依据、待查点、预查输出和深查结论，最多三次；访客和替同事答的轮次不带。
- 卡片样例加进 `scripts/card-preview.ts`（`first-look-escalate`、`first-look-answered`）。测试：`test/first-look-card.test.ts`。没在飞书上点过。

## 2026-12-11：关注接着查的结果回到本人的卡片

值班群里有人 @ 本人问一个页面为什么少了一个标签页，帮你回复在只有本人看得到的卡片上写“还在查：……我继续核”，交给关注的这一批。之后卡片再没有动静：

- **结论只送回点了“接着查”的**：`deliverRequestedLooks` 只认 `firstLookRequested`，帮你回复自己判成 `escalate` 交出的（消息上只有 `firstLook`）结束时没人管，卡片一直停在“还在查”。现在两种都送：这一批的结论按第一条的去处补一张“深查结论”；这一批自己在飞书发过话（`lark_sent`）、发过卡片（`card_interactions`）或调过 `notify` / `ask_user` 的，只收起第一条的按钮，不重复发（`src/channels/listen-first-look.ts`、`src/agents/jobs.ts`）。
- **豆包云端把整段提示当成材料**：那一批换到豆包云端开了新会话，提示七万多字超过六万字的上限，原来整段（工作说明加这一轮的任务）都放进附件“完整提示.md”，消息里只有“请先读它”。模型读完写了一份“我接手时看到的现状”，最后问本人先做哪件，两分钟就结束，什么也没查。现在超长时只把工作说明放进附件“工作说明.md”，这一轮的任务留在消息正文里，并写明附件是说明、读完直接做；任务本身就超长时才整段放附件，提示同样写明最后是要做的事（`src/agents/doubao.ts` 的 `messageContents`）。
- 测试：`test/first-look-card.test.ts`、`test/doubao.test.ts`。没在飞书上重放这一幕。

## 2026-12-11：长路径不再把空间设置的“代码”一节撑出卡片

仓库目录很深时，空间设置里“代码”一节的每一行都伸到卡片右边外面（截图里多出四百多像素）。原因是 `.field` 是不写列的 `display: grid`，默认的 `auto` 列按里面最长、不能断开的一串（`MonoLine` 里的路径）定宽。

- **`web/src/styles.css`**：`.field`、`.stack` 写明 `grid-template-columns: minmax(0, 1fr)` 和 `min-width: 0`，用这两个类的表单都不会再被长值撑宽；路径照旧单行省略，悬停或“复制”看全。
- **检查能看到这类问题**：演示数据里的“退款前端”仓库改成很深的目录（`scripts/doc-screens.ts`），`scripts/screens.ts` 的默认 `ROUTES` 加上它的空间设置；`scripts/overflow-check.ts` 不再把读屏用的隐藏文字（骨架屏的“加载中”）报成被裁掉。
- `omem-design` 写明自己写的单列网格要带上同样的列宽，新页面在演示数据里放一个真会出现的长值。

## 2026-12-11：Claude Code 不再结束一轮去等后台命令

一次查数里，宿主每分钟注入的“中途说一声”提醒到达时，Claude Code 为了让模型收到它，把正在轮询查询结果的命令挪到了后台；模型随后结束这一轮等后台通知，omem 把它最后那句英文（“Still queued; I'll wait…”）当成回答发进了群，后台命令在两轮之间接着跑、没有登录。

- **目录条目 `inTurnOnly`**（`src/agents/catalog.ts`，和 `ownMemoryOff` 一起由 `launchSwitches` 用在 ACP 与命令行兜底的每次启动）：Claude Code 带 `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`，既不能主动放后台，也不会因注入的消息把命令挪到后台。
- **提醒避开命令**：`AcpHandle.runningCommand()` 报告这一轮有没有在跑的 `execute` 调用；`nudgeLiveTurns` 遇到时不注入，命令结束后的下一分钟或下一次 omem 工具结果再提醒。
- **角色说明**：`roles/_common.md` 的“等一会再接着做”写明后台命令随本轮结束失效、长查询也用 `wake` 等。
- 测试：`test/catalog.test.ts`、`test/say.test.ts`（fake 的 `FAKE_THREAD_COMMAND`）。没在真实 Claude Code 上重放过这一幕。

## 2026-12-11：运行记录里的工具参数不再是 {}

Claude 的 ACP 适配器先报一个 `rawInput: {}` 的工具调用，参数在后面的 `tool_call_update` 里补上。`src/agents/acp.ts` 原来只给命令（`kind=execute`）在结束事件里带参数，其余工具（omem 的 MCP 工具、读写文件、ToolSearch……）的参数一直没进 `run_events`，网页运行页每一步都显示 `{}`，经 `omem_call` 的调用也认不出调的是哪个工具。现在结束事件对所有工具都带参数（`keptInput`：超过 2000 字的字符串截断，空对象不记）。测试在 `test/stall.test.ts`（`FAKE_STALL=late-input`）。

## 2026-12-11：个人技能，和它怎么变成团队技能

方案和各处的实际做法在 `docs/v2/personal-skills.md`。

- **个人层**（`src/agents/personal-skills.ts`）：每个人的技能放在 `library/_users/<用户>/skills/<名>/`，只进他自己的运行。成员要有本人给的“建自己的技能”（能力 `skills.own`，存在 `members.assist` 的 `skills` 里），只能放 SKILL.md 和 `references/` 下的 Markdown，每人 30 个。个人技能不能和团队技能同名；之后出现同名的以团队为准。本人也有一层，团队技能可以收回成个人的（`POST /api/skills/:name/take-back`）。
- **运行和工具**：运行开头多一节“自己的技能”。`list_skills`、`read_skill` 按调用者带上个人的；`save_skill` 加了 `scope`，没有管理权限的人默认存个人的，只在他自己的对话里存，存了通知他。他删掉的助手写的技能，一个月内助手不再自己存。
- **提给团队**（`src/agents/skill-share.ts`，工具 `share_skill`，`POST /api/my/skills/:name/share`）：留成一条 `share` 提议，落点是某个空间或全库，正文引用的材料必须是落点读得到的。采纳时可以改名、改正文、改落点；采纳后个人副本删掉，采不采纳都通知提的人。自己能管技能的人提的直接生效。
- **成员改团队技能**：没有管理权限的人 `save_skill(scope="team")` 改已有的团队技能时留成提议，不直接写。
- **空间挂载的读过滤**：挂在空间上的技能，成员只在读得到那个空间时能列能读（工具和 `GET /api/skills`）。原来只对借设备和派单的运行这样做。
- **发现该晋升的**（`src/agents/skill-promote.ts`，设置 `agents.skillPromote`）：`read_skill` 读到个人技能时在 `kv` 里记用量；每晚提示用得多的（问他本人）、几个人写了相近的（告诉本人）、团队里已有相近的（告诉他），每条只说一次。统计接口 `GET /api/skills/personal-stats`。
- **进化页和提议**：`profile_proposals` 多一种 `share`；`apply` 可以带改动，`reject` 可以带一句原因。技能提议的内容多了 `from` 和 `attach`。
- **Agent 档案没有个人版**：个人化靠共用档案、按人的记忆和个人技能。
- 没用真实模型跑过；设备之间拉取合并的是整个 library，`_users/` 跟着走，没在两台真实设备之间试过。

## 2026-12-11：预览的直通端口，不认基础路径的项目也能给别人看

给成员和访客看预览原来只有预览端口的 `/pv/<id>/`，要求开发服务认 `OMEM_PREVIEW_BASE`。资源地址写死 `localhost:端口`、路由基础路径写死、微前端按端口取子应用的项目用不了，设计同学只能看截图。

- **新设置** `preview.ports`（一段端口，如 `4400-4419`，启动时读；设置 → 设备 → 把预览给别人看，同一张卡也能改 `preview.port`、`preview.host`）。不设时一切照旧。
- **每个预览一个端口**：命令没走路径转发的预览开起来时分一个（`preview_records.direct_port`，迁移第 277 版），同一 id 重起沿用；都占了收回停得最久、没有有效钥匙的那个；还是没有就写明原因。`src/server/preview-direct.ts` 跟着记录开关监听。
- **转发**：`/` 给主端口，`/~<端口>/` 给别的端口；HTML、JS、CSS、JSON、`text/plain` 里这个预览的本机地址换成直通地址（`src/server/preview-rewrite.ts`，流式、跨分块安全）。鉴权、cookie 隔离、跳转、WebSocket、访问时拉起和挂钩与预览端口共用 `src/server/preview-open.ts`（`Mount`）。
- **主站**：整段直通端口都当预览来源，写请求拒、同站点的非跳转请求不认登录。
- **跟着走的链接**：交办视图“复制给别人的链接”、钥匙和票的地址（接口多 `via`）、原型的场景链接和版本消息、`uidesign_proto_status`；页面快照认直通地址；批注浮层和转发层 Mock 在直通端口上照常（挂钩请求多 `base`、`direct`）。
- 文档：`docs/v2/preview.md` 的“给别人看”改成两种方式的对照表；文档站 `site/features/ide.md` 加第 4 节、`site/features/uidesign.md` 的设置表。

## 2026-12-11：页面检查不查组件库自己的元素

原型功能第一次在真实业务仓库里跑通后，页面检查每个场景报三十多条提醒，全落在组件库内部元素、应用壳子和开发工具的徽标上，没有一条来自那次改动。

- **规范多一项** `rules.yaml` 的 `libraryClasses`（组件库的类名前缀，继承时合并；`Spec.libraryClasses`）。
- **页面检查**（`check/page-rules.ts`、`values.ts` 的 `libraryOwner`）：元素自己的类以 `libraryClasses` 或某个组件库组件的 `code.classPrefix` 开头时，不查 `token-color`、`spacing-scale`、`font-scale`；它里面由页面放进去的元素照常查，别的规则不变。结果多一个 `library`（跳过了多少个），文字摘要里会说。
- 规范页在容差下面显示这些前缀。覆盖组件库内部样式仍由源码检查的 `component-override` 报。

## 2026-12-11：omem 的 Figma 插件，助手能读选中、在画布上画图和标问题

Figma 的 REST 改不了图层。新包 `packages/figma-plugin` 是 omem 自己的 Figma 插件：设计同学从菜单启动，开着的时候接任务，插件轮询 omem 取任务、交回结果（做法同浏览器扩展）。

- **配对**：账号页“Figma 插件”生成配对码（十分钟、一次），粘进插件换成插件令牌；表 `uidesign_figma_plugins` 只存哈希，账号页能看最近一次连上的时间和开着的文件、能作废。每人配自己的，不能共享。
- **通道**：`/api/uidesign/figma-plugin/{pair,hello,poll,presence,result}` 只认插件令牌，不认登录会话、API 令牌和本机来源；插件界面的来源是 `null`，只有这几个接口回 `Access-Control-Allow-Origin: *`。任务在内存里，只发给调用者自己的插件。
- **工具**（分组 `figma-canvas`，主助手已带上）：`figma_canvas_status`、`figma_canvas_selection`（选中的图层存成 Figma 来源的页面快照，交给 `uidesign_check`）、`figma_canvas_draw`（声明式的图层描述，默认画在“AI 草稿”页、一步撤销，改已有图层要设计同学在插件里点“执行”）、`figma_canvas_annotate`（Figma 标注，不支持时退回“omem 标注”分组里的编号标签）、`figma_canvas_from_proto`（原型快照转图层：有 Figma key 的组件换实例，令牌有变量 key 的绑变量）。画和标注写审计和运行事件。
- **规范**：`tokens.json` 加可选的 `figmaVars`（令牌 → Figma 变量 key），`figma_tokens` 从变量接口读出时顺带填上。
- 不执行下发的脚本，不写变量。还没在真实 Figma 里跑过，验收见 docs/v2/acceptance.md“D1”。

## 2026-12-11：操作认定、挂载授权和兼容矩阵在网页上能看能改，网页的命令审批画出卡片上的选项

上一批只做了宿主一侧，这一批补网页。

- **操作认定**（设置 → 安全 → 操作认定，`components/OperationFacts.vue`）：列出凭据插件描述过的操作和本人的认定，待认定的排最前，可按状态、插件筛选和搜索，逐条认定为只读、写操作或撤销。操作键里有常见写操作动词时，认定为只读前先确认。
- **挂载授权**（运行的沙箱 → 挂载授权，`SandboxGrants.vue`）：列出本人在“沙箱挡住了路径”的卡片上同意过的目录，写明给谁、只读还是读写、挂过几次，可撤销，最近撤销的折叠在下面。
- **兼容矩阵**（运行的沙箱 → 兼容矩阵，`SandboxConformance.vue`）：摘要、逐计划逐项的结果，没通过的排前面并展开，可手动重新检查。服务端在结果里给每个检查项带上名字和归类（`sandbox-conformance.ts` 的 `namedReport`）。
- **网页上的命令审批**（`AskCard.vue`）：命令审批带选项时按卡片顺序画成批准按钮，和飞书卡片一致；回执（比如把带写动词的键认定为只读后的提醒）以提示显示。

## 2026-12-11：兼容矩阵走真实运行的启动链，不带工具的本人沙箱启动不再被浏览器资料目录挡住

常驻服务器上第一次真跑矩阵，除成员账号沙箱外的计划都报 `error`。三个原因，都在测试里用“HOME 是符号链接、数据目录用了很久”的夹具复现后修掉：

- **临时目录和产物目录没有取规范路径**：HOME 是符号链接时，矩阵拼出的工作目录、`artifacts/inbox/<运行>` 和挂载计划里的规范路径对不上，bwrap 建不了挂载点，执行器报“运行目录挂载已改变”。矩阵里自己拼的宿主路径现在都取规范路径。
- **矩阵自己搭的启动和真实运行不一样**：`ownBox` 给 box 额外设了 `guarded`，真实的带工具运行不设（命令垫片目录经 `agentToolEnv` 进启动环境）。现在本人和后端计划走 `agentToolEnv` 与 `launchRun → launch`，执行器走 `ownCommandWorkspace`（从 `runner.ts` 抽出，行为不变）、`executorMounts` 和 `launchExecutor`，矩阵不再自己写一份 bwrap 启动。
- **`spawn.ts` 的真实缺陷**：`guarded` 的启动会遮住桌面相关目录，其中有数据目录下的 `remote/profiles`；数据目录换成只读视图后，视图里没有给它留挂载点，bwrap 退出 1。不带工具的模型调用（`launchRun` 没有 context 和 MCP 时自动加 `guarded`）在有浏览器资料的机器上会撞上。现在这批遮罩路径也进视图的挂载点清单。

另外，计划没能跑起来（`error`）和检查没通过（`fail`）在通知里分开说：前者写“矩阵有几个计划没能跑起来”并列原因，同一组内容仍只说一次。准备抛错、计划不可用、执行结束都清理临时目录。真实沙箱的测试要求 omem 自己的四个计划必须是 `done`，检查项除列明的机器原因外不许 `fail`。

## 2026-12-11：用谁的登录跑一条命令收成一张判定表，借登录跑的命令把文件交回来

- **判定表**（`src/agents/credential-route.ts`）：`credentialExecution` 里那串依赖顺序的条件改成纯函数 `routeCredentialCall`：输入是一组事实，输出是一条出路（不处理、本人批准的写、按已知没权限借用、本人兜底、用自己的登录、缺登录时借用、提醒登录、拒绝、认不出失败后的重查）。行为和原来一样，表写在 docs/v2/credentials.md，测试枚举四千多种组合检查几条安全性质。以后加一种情况是改表和表的测试。
- **交回文件**（`lent-output.ts`）：用别人的登录跑的命令在一次性目录里执行，以前它自己写出的文件随目录删掉。现在命令结束后把新写的普通文件限量复制到本轮的 `/tmp/lent-output/<随机名>/`，输出末尾列出路径。
- **补上的一处**：插件标了“这次不能借登录”的调用如果同时命中静态只读声明，成员失败原因认不出时以前仍会用本人登录重跑，现在不会。

## 2026-12-11：本人、成员账号和命令执行器的沙箱共用一套挂载规划

同一条规矩（哪些登录位置要遮、数据目录怎么只读开放、本轮目录、授权挂载、先绑定后遮蔽的顺序）以前在 `own-sandbox.ts`、`sandbox.ts`、`command-executor.ts` 各写一遍，改一处容易漏两处。现在收进 `src/agents/mount-plan.ts`，三处调用它，有意的差别（成员的登录清单、数据视图只在本人入口、各自的 TMPDIR 和最小根）保留成参数。重构前后五组输入的 bubblewrap 参数逐项相同。

顺带补上兼容矩阵查出的一处：受保护命令的执行器现在绑定本轮的草稿和产物目录并带 `OMEM_RUN_DIR`、`OMEM_ARTIFACTS`，路径和同一轮的 Agent 一样；借别人登录的一次性执行不带。

## 2026-12-11：飞书文档素材读得慢时看得出来

常驻服务上出现过知识库读取近两小时没有进展：一篇带 62 张图的文档从取到正文到存下来用了 54 分钟，期间别的知识库都排在它后面，`lark-kb-read` 只回“正在读”，日志里也没有任何一行。手动跑同样的下载不到 1 秒，慢在哪一步当时看不出来。

- **每篇文档的素材耗时**（`src/channels/lark-docs.ts`）：读一篇文档时记下素材个数、失败数、等下载空位的合计时间、下载的合计时间和最慢的一个。素材那一段超过 30 秒的文档写一行日志（“飞书文档的素材读得慢：…”），并留在最近 30 条里。
- **现在在下什么**：`mediaDownloadState()` 给出 4 个下载空位上各自在下哪篇文档的哪个素材、处在直接下载还是预览、已经多久，以及有多少个在排队、最久的等了多久。素材 token 只留头尾几位。
- **知识库读到哪了**（`lark-knowledge.ts` 的 `readingNow`、`lark-wiki.ts` 的 `crawlPage`）：正在读的是哪个知识库、读了多久、停在哪一页多久。
- **在哪看**：`diag` 的“飞书”一节多了 `media` 和 `kbReading`；知识库总览接口的 `reading` 多了 `now`。

只加了记录，读取的行为没变。测试 `test/lark-media-cost.test.ts`。

## 2026-12-11：命令是读还是写由本人认定并记住，沙箱放行存成数据，认不出的失败用本人登录重跑，沙箱兼容矩阵

沙箱和权限上的问题以前每遇到一类就改一次代码或插件。这一批把四处改成“判断留成数据”。

- **操作认定**（`src/agents/operation-facts.ts`，表 `operation_facts`）：可信插件的 `describe` 给每次调用一个稳定的操作键和远端影响（`read` / `write` / `unknown`），可用 `lendable: false` 标这次调用不能借登录。插件不知道读写时，本人的审批卡多出“只读，以后这类直接跑”和“会改东西，这次可以”；选了就记下来，所有调用者共用。只读的判定顺序是本人的认定、命令声明的 `readOnly`、`describe`、旧的 `readOnlyCall`。认定只回答“这是读还是写”，按人授权、凭据分享和资源预检不变。`judge` 可返回 `askEffect` 让自己的审批卡也带这两个选项，`judge`、`readOnlyCall`、`outcome` 的入参带 `described`。接口 `GET/PUT /api/security/operation-facts` 只有本人能用。插件看 `api.supportsCommandDescribe` 决定注册不注册新字段。
- **认不出的失败**（`credential-execution.ts`、`command-learning.ts`）：成员的只读命令非零退出、插件和已有例子都没认出原因时，用本人开放的可用登录原样重跑一次（同一次运行同一组参数一次，最多五条不同命令，像用法错误的不跑）。本人成功就是证据：交回结果，用插件的 `check` 核查成员登录后直接把这种输出学成 denied / expired / unauthenticated。攒够例子后提议改插件代码的流程停用。
- **沙箱挂载授权**（`src/agents/sandbox-grants.ts`，表 `sandbox_grants`）：运行报告路径被沙箱挡住时，本人沙箱 HOME 里的目录仍发原来的“加进可写目录”卡；其余能放开的路径（成员账号沙箱里的、本人沙箱 HOME 外的）发授权卡，本人选只读或读写、给这个人还是这个空间，下一轮起挂载。`canGrantPath` 统一判断能不能授权（登录和凭据位置及其上下级、隐藏目录、数据目录、HOME 根、系统目录、主机 `/tmp` 不行），每轮挂载前再判一遍。本人沙箱、成员账号沙箱、受保护命令的执行器都带上；访客轮次、影子运行、借别人登录的一次性运行不带。`GET /api/security/sandbox/grants` 列出，`DELETE …/:id` 撤销。表只留在本机。
- **沙箱兼容矩阵**（`sandbox-conformance.ts`）：一组固定的检查在本人沙箱、成员账号沙箱、命令执行器和每个已装后端的真实挂载计划里各跑一遍，不调用模型。指纹（版本、沙箱和出网设置、插件声明的登录路径）变了才重跑，结果在 `GET /api/security/sandbox` 的 `conformance` 和 `omem diag` 里，有失败时告诉本人一次。矩阵查出执行器的环境不带 `$OMEM_RUN_DIR` 和 `$OMEM_ARTIFACTS`，这次没有改，标成 `skipped`。

网页上的认定管理页、授权列表和矩阵逐项结果还没做，命令审批卡在网页上只画“批准 / 拒绝”，新选项目前只在飞书卡片上。
## 2026-12-11：Figma 设计文件按页面读成材料

Figma 平台包以前把一个文件整份拉下来（`GET /v1/files/<key>`）读成一份材料：几十个页面的规范文件 JSON 很大，在主进程里一次解析；检索和引用落不到具体那一页；文字按图层顺序列、还去重，表格的对应关系被打散；字号、超链接、画框 id 都丢了。现在按页面读（`plugins/figma/pages.ts`，说明在 `docs/v2/connectors.md`“Figma 按页面”）。

- **两个读取器**：`file` 成了容器，`changes` 只取 `depth=1` 的页面清单和评论，文件或评论变了才把每个可见页面交成 `page` 项；`page` 用 `nodes?ids=` 只读那一页，流式累计字节，超过 32 MB 放弃并在材料里写明。`connect_read` 读整个 `file` 时逐页拼成一份，最多 20 万字符。
- **正文**：顶层画框一节，带回到画框的链接；文字按位置分行、同一行竖线相连、不去重；字号分档成小标题；整段和局部超链接；评论归到所在页面。分隔页和没有文字的页不存。
- **框架**（`src/plugins/platforms.ts`）：`changes` 可带 `gone`，盯着的空间里对应的材料标成删除留墓碑，以前整份存的 `figma:file/<key>` 就这样去掉；容器交出的项本身是容器时按它装着的逐项读，所以项目、团队里改过的文件也按页面存。
- **测试**：`test/figma-pages.test.ts`；`test/platform-packs.test.ts` 的 Figma 用例改成按页面的接口。

## 2026-12-11：一个空间按目录和页面用几份设计规范

一个仓库里常常 PC 端和移动端 H5 都有，两端的组件库、字号档、类名前缀不一样。以前一个空间只能用一份规范，二选一或者并成一份（移动端的字号在 PC 代码里也算合规）。现在空间设置在 `uidesign.spec` 旁边加 `uidesign.specs`，按目录和页面另配几份。

- **设置**（`src/uidesign/spec-scope.ts`，保存时在 `src/core/spaces.ts` 校验）：每行 `spec`、`label`、`paths`（仓库里的 glob 或目录名）、`pages`（路径 glob，或“主机/路径” glob）、`maxWidth`；靠前的先中，都不中用 `uidesign.spec`。仓库空间没有自己的 `spec` 和 `specs` 时整个沿用业务空间的，有其中一项就不混合。指到还没建的规范照样能存。
- **取规范**（`src/uidesign/spec.ts`）：`specNameFor` / `loadSpec` 加可选位置 `{file, page, width}`，不给时和原来一样；新增 `spaceSpecs`、`pickSpaceSpec`、`hasSpaceSpec`、`loadSpecNamed`；`specSpaces`、`visibleSpecs` 算上按范围用的。
- **各处**：源码检查（`uidesign_lint`、交任务时、`omem uidesign lint --space`）每个文件按路径用各自的规范、分段写结果，没对应规范的文件不查并写明，检查记录的 `spec` 逗号连接用到的几份；`uidesign_probe`、`uidesign_check` 按页面地址和视口宽度选，加 `spec` 参数；原型（`protos.ts` 的 `protoSpecChoice`）先按场景页面，再按原型可以改的目录；走查请求可带 `spec`、`width`，返回 `spec` 和 `specs`；`uidesign_spec` 加 `spec`、`for`；提议和“记成例外”落到对应的那份；`change.uiSpec` 有任意一份就算。
- **网页**：空间设置“界面设计”里加“按目录或页面用别的规范”；设计 → 规范的列表和详情写出“示例商城 · 移动端 H5：wap/**、/m/**”。演示数据加了 `shop-h5`。
- **测试**：`test/uidesign-spec-scopes.test.ts`，示例规范 `test/fixtures/uidesign/example-spec-mobile`。

## 2026-12-10：浏览器资料可以借给别人的一次运行

成员要做的事常常要用本人（或别的成员）登录过的网站，以前只能自己再登录一遍。现在助手调 `borrow_browser_profile` 请资料的主人批准，主人在卡上选不借、只读、可写且写请求逐条问他、可写且这次运行一律放行；借用只管那一次运行，运行结束（或主人在远程页收回）就关掉浏览器、登录写回主人的资料，并告诉主人借了多久、写请求放行和拒绝各几次。

- **挂载**（`src/remote/lending.ts`、`desktop-executor.ts`、`sandbox.ts` 的 `binds`）：批准后执行器重建，把主人那一份资料目录绑定到执行器私有 `/tmp/.omem-lent/<别名>`（`借-…`），只在沙箱的挂载命名空间里，宿主上不建链接也不复制；`browser.mjs` 经 `OMEM_BROWSER_LENT_ROOT` 找它，没借到的 `借-` 名字直接拒绝。
- **分浏览器**（`http-gate.ts`、`lending.ts` 的 `lendGate`）：aad 闸门的每个请求带 `session`，是发请求的浏览器自己的 DevTools 标识；宿主经执行器问借出浏览器的 `/json/version` 认出它，按主人判定，借用者自己的浏览器照旧。闸门清单分不开浏览器，借用期间写请求被扣着时拦全部请求，借用者自己的浏览器里多拦的直接放行、不记审计。
- **写请求**：只读直接拒绝（“借来的资料是只读的”）；逐条问经 `gateOperation` 的 `lend` 参数，主人的规则先判，没拦的换成临时规则 `lend/<id>` 发卡给主人，卡上可选“这次运行里一律放行”；一律放行只按主人的规则。都按主人记审计，主人的拒绝规则总是生效；出网仍按借用的那次运行。
- **认不出时不放过**：借出生效时删掉资料里残留的 `DevToolsActivePort`；文件在却问不出标识时，写请求和主人规则盯着的请求一律拒绝，不当成借用者自己的。
- **独占、远程页、重启**：同一份资料同一时间一个浏览器（开在别的运行执行器里的也算，看锁和握着目录的进程）；资料就在借用者本来能写的目录里时不发卡；主人在远程页看得到借出的浏览器并能收回；重启后未结束的借用作废并通知主人。
- **说明**：`AGENTS.md` 渠道一节加了这条例外；`docs/v2/remote.md` 新节；`site/features/remote.md`；`skills/omem/references/remote.md`；内置技能 `desktop-control` 一句。
- **测试**：`test/browser-lend.test.ts`；`test/desktop-executor.test.ts` 的“成员借另一位成员的浏览器资料……”。

## 2026-12-10：成员运行里助手开的浏览器又能登记了

12-08 起成员运行里 `aad omem-browser open` 每次都报 `remote registration failed (502): aad 没有按时开始`，浏览器开了，但网址没打开、远程页看不到。登记时宿主起一个 `aad assist`（它也持有页面的请求闸门，所以不能等有人看再起），它不带画面参数时把每个视频编码器都试一遍，本机的 libsvtav1 每次等满 15 秒不出帧；之前成功的几次本来就要 15–26 秒，再加上执行器里的开销就超过了宿主等它的 30 秒。

- **做法**（`src/remote/sessions.ts` 的 `attachAgentPage`）：按这个人的远程画面设置和已有的视频编码检查（`cachedProbe`）生成参数，和远程页自己开会话一样点名编码器；还没检查过时只给图片编码，并在后台检查一次（`probeVideo`）。本机实测 assist 从 15.2 秒降到 0.25 秒。
- **测试**：`test/agent-browser-assist-args.test.ts`，`test/remote-grants.test.ts` 改为区分查看器和一次性检查。

## 2026-12-10：TraeX 自己的沙箱也能写 omem 宣布可写的目录

一位成员借本人的 TraeX 登录画图，omem 在运行开头说可写的有 `~/.omem/runs/<运行>/scratch`，Python 往那里存图却报 `Errno 30 Read-only file system`。外层的 bwrap 是可写挂载；挡住它的是 TraeX 给每条命令套的内层沙箱（`:workspace` 权限档案只放工作目录和 `/tmp`）。旧式 `-c sandbox_workspace_write.writable_roots=[…]` 在权限档案下不生效（`traex sandbox linux -P :workspace` 实测）。

- **目录条目**（`src/agents/catalog.ts`）：新字段 `extraWritable`，TraeX 为 `codex-permissions`。`extraWritableArgs` 生成 `-c default_permissions="omem"`、`-c permissions.omem.extends=":workspace"`、`-c permissions.omem.filesystem={"<目录>"="write",…}`。
- **哪些目录**（`acp.ts` 启动时）：本人沙箱计划的 `work.rw`（草稿、产物、工作区、本人开的可写目录，不含后端自己的状态目录），成员沙箱的工作区，加 `$OMEM_ARTIFACTS`、`$OMEM_RUN_DIR`。
- **实测**（TraeX 0.219 的 ACP）：会话默认就是 `auto`，不切模式时档案生效；显式 `session/set_mode` 会换回内置档案（omem 只在模式不同时才切）；一个不带档案建的会话，在带档案的新进程里 `session/load` 后也能写。
- **测试**：`test/catalog.test.ts`。

## 2026-12-10：飞书文档正文里的本地图片能传上去了

`lark_doc_update` 写 `<img path="@/tmp/图.png">`，批准后失败：`local image #1: file does not exist or its path is unsafe`。lark-cli 只认它当前目录下的相对路径，而宿主把正文写进一个 Agent 看不到的临时目录再在那里执行，所以无论绝对还是相对路径都对不上；沙箱里的 `/tmp` 在宿主上又是另一个目录。

- **做法**（`src/agents/tools.ts` 的 `docFiles`）：`lark_doc_create`、`lark_doc_update`（本人和机器人身份）先找出正文里的 `path="@…"`（`@@` 是字面量），按 `runSendFile` 的口径定位（不在沙箱的本人运行用原路径；沙箱里是本轮 `/tmp`、工作区、`$OMEM_ARTIFACTS`），再由 `lark-doc-write.ts` 的 `withContent` 复制到正文旁边的 `omem-files/<序号>-<文件名>`，正文改成这个相对路径。
- **先报错再批准**：找不到、越界或超过 20MB 的，在发批准卡之前就报“文档里的本地文件 …”。
- **说明**：内置技能 `lark-docs`（SKILL.md、references/xml.md）原来写“本机文件写绝对路径”，改成上面的规则；`skills/omem/references/lark.md` 同步。
- **测试**：`test/lark-wiki.test.ts` 的“文档里的本地图片……”。

## 2026-12-10：凭据插件没加载上时，它声明的登录路径照样遮住

链接的私有插件改用了新字段 `stateFiles`，常驻服务还是旧代码，校验报 `unrecognized_keys`，“跳过插件”。`reloadLinked` 先卸旧版再加载新版，结果插件整个没了：它的凭据和闸门垫片都不在，登录目录也不再遮住。这二十几分钟里，成员的一轮在沙箱里直接跑那个插件的内部命令行查“我是谁”，拿到的是本人的身份。

- **遮住按存下的声明**（`credential-registry.ts` 的 `rememberedCredentialCommands`）：`credential_kinds` 里有、这一刻没登记的凭据，它的 `state` / `stateFiles` 仍进 `credentialStatePaths`（本人的沙箱）和 `credentialStateLayout`（成员账号目录的遮住路径）。只取登录路径，不恢复闸门、出借或回调。
- **放开**：本人删掉插件才放开（`retireCredentialPlugin`：`removeInstalled`、`unlinkPlugin`，在 `kv` 记 `credential-retired:<插件>`）；插件再登记凭据时删掉这条。停用和撤销信任不放开。
- **测试**：`test/credentials.test.ts` 的“插件的凭据没注册上时……”。

## 2026-12-10：豆包命令行和云端豆包经 omem 的工具运行受保护命令（`run_protected_command`）

豆包命令行的终端在各会话共用的后台服务里执行，拿不到本轮令牌，受保护命令在里面一律被垫片拒绝（2.39.2 实测：ACP 声明 `terminal: true` 也不会走客户端终端）。现在给这类后端一个工具：

- **工具**：`run_protected_command(command, args, cwd?, stdin?, timeout_sec=600)`，在 `commands` 组（`src/agents/protected-run.ts`）。宿主用本轮自己的令牌（`ToolContext.token`，`toolContextForToken` 带上）起本轮的命令垫片：有沙箱的运行用沙箱版垫片，放行的调用都在执行器里跑；没有沙箱的和终端能执行的后端一样在本机跑。命令规则、审批、登录、成员代办、录制、失败上报都走原来的入口，没有另写一份。命令拿到的环境去掉后端自己的密钥和 `OMEM_*`。返回退出码、stdout 前 40000 字、stderr 最后 10000 字（`[omem]` 的提示在末尾）；超时或这一轮结束时停掉命令。
- **授给谁**：`prepareRun` 在登记了受保护命令时，给有本机工具、终端却执行不了受保护命令的后端（`localTools && !protectedCommands`，即豆包 CLI），以及本人的云端豆包到 L2（`omemAccess === "cloud-cli"`）。云端调用（`ctx.via === "cloud-http"`）只执行插件登记为只读的（`readOnly` 命中或 `readOnlyCall` 答是），本人在配置里登记的命令不带读写信息、一律不执行；成员的云端运行不授予。豆包 CLI 的运行说明改成让它用这个工具，不再让它交给别的 Agent。选后端时仍先排终端能直接执行的后端，落到豆包时状态行写“它的终端执行不了，改经 omem 的工具运行”。
- **报错纠正**：在终端里被拒后报告成沙箱问题时，`report_command_trouble` 看 omem 没见过这次执行、命令又是登记的，就回答改用这个工具，不再说“omem 没有挡它”、也不记给本人。
- **令牌不外泄**：`ToolContext.token` 不进后台会话的复用键（`background-sessions.ts`，否则每轮都新建会话）、不随云端 grant 存进数据库（`cloud-tools.ts` 的 `saveGrant`），`issueToolToken` 会去掉传入上下文里带的旧令牌。
- **沙箱里的 cwd**：`/tmp` 下不是本轮工作区挂载的路径，按本轮私有 /tmp 换算到宿主上的位置。
- **测试**：`test/protected-run.test.ts`（本机路径、失败与报告、规则拒绝、超时、不受理的调用、授予）、`test/protected-run-sandbox.test.ts`（沙箱运行交给执行器）。

## 2026-12-10：插件声明的登录文件不再在成员账号目录里被建成空目录

一位成员的助手跑 `flux collab auth status`，报 `EISDIR: illegal operation on a directory, open '…/accounts/<成员>/home/.agents/auth.json'`。准备成员账号目录时（`ensureAccountHome`），宿主把凭据插件命令声明的每条 `state` 都建成目录，好让执行器只挂已有的登录路径；可插件在 `state` 里写了几条登录文件，结果每个成员的账号目录里都多了同名的空目录，相关命令读登录时就出错。

- SDK（`packages/plugin-sdk/credential.ts`）：命令声明加 `stateFiles`，写相对 HOME 的登录文件。`credential-registry.ts` 一样校验路径，`commandStateRels` 合起两类，遮住、出借、执行器挂载、登出清理、和后端状态的冲突检查都按两类算。
- 账号目录（`src/agents/accounts.ts` 的 `ensureAccountHome`，`credentials.ts` 的 `credentialStateLayout`）：`state` 照旧建目录，`stateFiles` 只建所在目录；声明为文件的位置上是空目录时删掉，有东西的不动。
- 成员 Agent 自己的 shell 里，登录文件被 `/dev/null` 盖住（存在、读出来是空的），和目录的遮法不同；执行器里成员的命令读得到自己的文件。
- 文档：`docs/v2/plugins.md`、`agent-accounts.md`、`command-gate.md`；验收见 `acceptance.md` 的“插件凭据第二期 · 登录文件”。

## 2026-12-10：插件登记的受保护命令也算“需要内部命令行”

持续跟进的一轮被排到了豆包命令行：它去跑一条内部命令行，被命令垫片以“没有 omem 运行的令牌”拒绝，最后回复说“已交给能执行的助手”，其实没有交办。原因是两处判断只看配置里的 `security.protectedCommands`（常驻服务器上是空的），凭据插件登记的命令没算进去：

- **选后端**：`prefersProtectedCommands`（`src/agents/capabilities.ts`）改按 `commandDeclarations(...)` 判断，巡检分诊、持续跟进、由执行不了的后端交出的运行重新把能执行的后端排在前面。
- **运行说明**：执行不了的后端，说明里列出的命令改用 `protectedCommandLabels`（`src/agents/credential-registry.ts`）：插件和配置的都在，只登记了部分子命令的写成“git 的 push、fetch”。
- **测试**：`test/protected-commands-routing.test.ts` 加一条只有插件登记命令的情况。
- **实测（豆包 CLI 2.39.2）**：客户端在 ACP `initialize` 里声明 `terminal: true`，豆包也不调用 `terminal/create`，命令仍在它的共享服务 `doubao --type=service` 下执行；两个会话先后开时，后开的终端里看到的是先开那个进程的环境变量。所以豆包的终端仍然拿不到本轮令牌，受保护命令在里面执行不了。

## 2026-12-10：整套测试里一直红着的 15 个文件修好，其中三处是产品问题

`npx vitest run` 在这台机器上有 15 个文件失败，HEAD 上单独跑也一样。逐个查过：

- **沙箱里登记浏览器查看器会卡住**（`runDesktop`，`src/agents/desktop-executor.ts`）：12-08 为了把“代理拒绝了什么”插在退出码前面，改成整行缓冲、总扣着最后一行；`aad assist` 只打一行就一直运行，这行永远发不出去，`/api/remote/agent-browser` 一直等。现在输出行到了就转发，只扣住 `[0, code]` 退出行。
- **决策模型被上游按分钟拒绝时不再被搁一分钟**（`src/core/decision.ts`）：12-09 的限额排队改动让“再等一分钟会超时限”直接返回上游的 429，决策随即把这个模型暂停一分钟、改了顺序；按 `ai-models.md` 的约定，这种情况只跳过、下次仍按原顺序，现在抛 `AiRateLimitWaitExpired`。
- **关注运行的向量搜索第一次被跳过**（`querySourceSpaces`，`src/agents/tools.ts`）：查本轮消息来源走只读子进程后，还用着向量模型的超时（测试里 300 毫秒），子进程冷启动就超时，返回 null 后插件拒绝向量化；改用只读进程自己的时限。
- **同一毫秒写入的消息顺序**（`addMessage`，`src/agents/threads.ts`）：命令的回复和提问同一毫秒落库时按时间排序会颠倒；新消息的时间至少比会话里上一条晚 1 毫秒。
- `cloud-probe.ts` 新加的 `insert or replace` 改成标准 SQL；`schema/postgres/deferred.json` 按行号重新生成。
- 测试本身过时或写错的：`boot()` 自己写配置的测试默认开着 Agent 宿主（`test/helpers.ts` 的 `readyHome` 现在和 `testApp()` 一样默认关）；`rule-merge` 模拟重启时要清掉已保存的阶段结果；`node-mode` 的问答要带 `answer: true` 才算有人在等；`ide-web` 等进程退出要轮询；`remote-profiles` 假浏览器的参数前要加 `--`（Node 24 把它当成自己的选项退出）；`browser-bridge-gate` 的点击步骤要带 `locator`。
- `sql-pg-diff-write`、`wiki-verify`、`instructions` 单独跑能过，整套并发时偶尔超时。

## 2026-12-10：借用凭据的确认卡把会话标题标明是标题

成员的一次运行在查数据库表结构时没有权限，宿主请本人批准用他的账号执行，卡片写着“来源会话：这次对表格的处理过程能写个skill么……”。那是会话的标题（成员在这个会话里最早说的话），这一轮其实在查别的事，本人读成了“成员要写技能，为什么让我批数据库命令”。

- `src/agents/credential-confirm.ts`：本人代执行写操作和持有人借出凭据两张卡，这一行改成“所在会话（标题）：……”，“任务”仍是这次运行的标题。

## 2026-12-10：已推送的提交被 amend 后，确认推送不再卡住

一次三仓库的交办先推上去给测试环境验证，之后规范评审报“某个提交缺 `Omem-Task` 行”（宿主其实已经按“一轮只有一项”把提交记到了那一项），评审负责人把它接受成修改项，让编码 Agent `git commit --amend` 补上。代码树没变，提交号变了；本人点“确认并推送”被拒（远端有本地没有的提交），失败通知还写着“改动还在工作区里，没有丢”，本人以为工作区里有没提交的东西。

- `pushWorkBranch`（`src/agents/code-branch.ts`）：omem 自己建的分支（`newBranch`）上，远端多出的提交用 `git rev-list --right-only --cherry-mark` 比对，全部和本地某个提交同补丁时带租约推送，结果里加一行说明覆盖了几个（`rewrittenNote`，确认和“先推上去验证”两处都有）；有一个不同补丁（同事的提交、合并提交）就照旧拒绝，提示里列出远端多出的提交。
- 确认失败的通知（`src/agents/review-chain.ts`）：工作分支上的交办写“提交都还在本地的工作分支上，没有丢”，旧式应用写“改动还在交办自己的工作区里”。
- 角色：`review-style` 不报已有提交的提交信息，`review-lead` 驳回这类问题、修改单不要求 amend / 变基 / 压缩已有提交，`coder` 不改写这一轮之前的提交；`skills/omem/references/code.md` 同步一句。
- 验收见 `acceptance.md` 的“确认并推送”项。

## 2026-12-10：持续跟进里本人已经回了，帮你回复不再弹卡片

一个值班工单群里同事 @所有人 求助，本人一分钟后就在群里追问、又把机器人拉进群 @ 它查；持续跟进的规则在这之后（约三分钟后）才命中，帮你回复照样看了 35 秒，在群里弹了一张只有本人看得到的卡片。关注早有“这几条之后本人已经在群里回了 / 已经有回复发进了这个群”的让开检查，持续跟进这条路没有。

- `chatAnsweredSince`（`src/channels/listen-first-look.ts`）：从关注的 `answeredMeanwhile` 拆出来，两边共用：触发消息之后本人在群里的发言（飞书时间），或从触发时起 omem 发进群里的回答（`lark_sent.purpose = 'answer'`）。
- 持续跟进的帮你回复（`ownerTookItUp`，`src/situations/first-look.ts`；`src/rules/first-look.ts` 调用）在预查之后、快模型之前查一次，看完准备发卡片前再查一次；命中就不看或不发，处理记录写“帮你回复让开”，输出 `yielded`，首轮的材料写“本人已经在管这一次……不重复本人的话”。这一次的跟进照常进行。
- 验收见 `acceptance.md` 的持续跟进帮你回复项。

## 2026-12-10：转发脚本不再触发垫片的“循环启动”，omem 自己的提示不再被认成没权限

12-08 至 12-10 常驻服务上“凭据插件没认出这是‘没权限’”的通知有 16 条，13 条是本人的运行；其中 9 条不是没权限。某个凭据命令的子命令内部调用 `lark-cli`，经垫片放行后找到的“真实程序”是机器上的一个转发脚本：它只跳过自己，`exec` PATH 上下一个 `lark-cli`，也就是垫片自己。垫片按 `OMEM_GATE_SPAWN` 认出“父进程是自己启动的”，报“循环启动”退出 126；这条失败后 omem 给的提示（列出没登录、登录过期、没有权限……）留在外层命令的输出里，`undeclaredDenial` 读到“没有权限”就发了通知。前后五天约 60 次这样的调用失败，几乎都在本人的运行里。

- 垫片（`GATE_SCRIPT`，`src/agents/command-gate.ts`）：被自己启动的程序再启动、而父进程正是运行同一调用的垫片（读 `/proc/<ppid>/cmdline`，只在 Linux）时，不再拒绝，也不再问服务，跳过 `OMEM_GATE_TRIED` 里已经试过的程序，执行 PATH 上下一个。参数不同或读不到父进程时照旧报“循环启动”；深度上限不变。
- `undeclaredDenial`（`src/agents/run-trouble.ts`）：先去掉每行里 `[omem]` 开头、到下一个换行（或转义的 `\n`）为止的内容，再找拒绝的字样。
- 余下真的没权限、插件没声明的几种报错补在私有插件的 outcomes 里。
- 验收见 `acceptance.md` 的命令垫片嵌套项和“凭据插件没认出”项。

## 2026-12-10：豆包云端改由本人统一确认，确认失效时说清是哪一项

本人的豆包云端 AI 在设置页显示 L0：12-07 确认的 L2 因为探测指纹对不上而失效（之后私有插件改过多次），页面上只写“启动配置、豆包授权或启用的插件变了”，也没通知。身份一栏还显示“已过期”，那是探测时拿到的两小时令牌样本。

- **统一确认**（`src/agents/cloud-probe.ts`）：`cloudAccess` 对所有人都看本人的已确认记录；成员只要有自己的豆包授权（`doubaoTokenSource`），没有就返回“还没授权豆包云端 AI”。`probeCloud`、`confirmProbe` 只接受本人，成员的接口返回 403。`cloudBackendStatus` 给成员看本人的探测，带 `shared: true`。成员运行的失败不计入降级（`cloudFailure`）。运行时身份核对不变：每轮仍要本轮用户自己的有效身份。
- **指纹**：去掉“谁的豆包授权”，版本改为 `http-probe-v6`；分项存进 `fingerprintParts`（启动配置的哈希、身份来源、启用的插件和信任级别）。确认失效时 `noteLapse` 通知本人一次（同一确认、同一原因不重复），写明哪一项变了、新增或去掉了什么；旧记录没有分项时写“比不出是哪一项”。
- **身份样本**：探测和确认不再看样本的到期时间；`probeFacts` 不再列“有效期”。
- **网页**：成员的“云端 AI 的级别”只读，写“由主人统一探测和确认”；请成员授权的通知去掉“授权后点一次探测并确认”。
- 升级后已有的确认都要本人重新探测一次（指纹算法变了）。
- 验收 12h9-doubao-shared。

## 2026-12-10：没有思考强度的模型不再因“指定了强度”而失败

成员的 AI 顺序都满了时，运行退到本人的候选里，选中 `traex · Doubao-Seed-Evolving · high`。成员运行按严格选择处理模型和强度（`strictSelection`），TraeX 的 Seed 系列没有思考强度，ACP 在设置 `high` 时等了一会儿后报“该 Agent 不支持设置 effort，无法使用指定值 high”，整轮失败。

- `runAcp`（`src/agents/acp.ts`）：检测结果（probe 的 `effortsByModel`）里这个模型的强度列表为空，且后端不在启动时接收强度（`launchConfig.effort`）时，直接不设强度，状态写“X 没有思考强度设置，不用 high，按它的默认”；指定了也不算失败，也不再等强度选项出现。模型有强度但没有指定的那一档时照旧拒绝。
- 测试：`test/stall.test.ts`。

## 2026-12-10：模型风控拒答时换后端

12-09 起常驻服务上 Claude Code 的 Sonnet 5.5 运行约五分之一（Opus 约 1%）（对话、有人找你、对账、流程阶段、整理）在第一次请求就被提供方风控拦下：claude-agent-acp 自己重试一次后以 `stopReason: "refusal"` 结束，正文是 `API Error: …safeguards flagged this message…` 和 “restrictions on developing competing model products”。原来这段报错被当成回答：对话把它发给了提问的人，对账因此“没有交对账结论”。

- `safeguardRefusal`（`src/agents/acp.ts`）：`stopReason` 为 `refusal`，或最后一段里有一行以上述报错开头，抛 `agentRunError(…, "refused")`。只认行首，回答里引用这段报错不算。
- `AgentFailureKind` 加 `refused`，`isRetryableAgentError` 认它：runRole 和对话都交给下一个候选后端。它不进 `noteBreakdown` / `noteQuota`，Claude 照常用于之后的运行。
- 对话（`threadTurn` 的 `TurnResult.refused`，`jobs.ts`）：换后端答出来时，回答末尾加一句谁触发了风控、改由谁回答；访客轮不加。
- 验收 12i-refusal。

## 2026-12-10：服务启动慢时不再报失败

常驻机器 12-09 重启后，开机自启的 `omem service start` 等了约两分钟网页还没响应（大数据目录冷启动），按失败退出，systemd 单元一直显示失败停止；PM2 早已把 omem 拉起来，之后正常运行。`upgrade.ts --restart` 偶尔打印“重启后台服务 失败”也是同一原因。

- `stillStarting`（`src/core/service.ts`）：网页检查等不到回应，但 PM2 拉起的还是同一个进程、仍在运行、等待期间没重启过，就算“还在启动”：输出写“还在启动”，`service start` / `restart` 退出码 0。进程换了、重启过或不在运行时仍是 1。
- 验收 31c。

## 2026-12-10：`git archive --remote` 走执行器，用成员自己的 Git 登录

成员的编码运行里，`pnpm gen-rpc` 按文件下载 IDL 时调用 `git archive --remote=git@<代码主机>:…`，连续报 “Host key verification failed”；同一轮里 `git clone`、`git ls-remote` 都成功。原因是宿主只把 push/fetch/pull/clone/ls-remote（以及 `remote update`、`submodule update --remote`）当远端操作交给执行器，`archive` 被当成本地命令留在 Agent 沙箱里直接跑，里面的 ssh 拿不到成员登录供给的 SSH 配置和 known_hosts。

- `remoteGit`（`src/agents/git-command.ts`）：`archive` 带 `--remote` / `--remote=` 时算远端操作；`git archive HEAD` 仍是本地。
- `remoteOnlyGit`（`src/agents/command-gate.ts`）认 `archive`：凭据插件只声明 `git archive` 等远端子命令时，本地 git 照旧在包装层直接放行，不逐条问宿主。
- **不靠枚举的那一层**（`memberSshArgs`，`src/agents/command-executor.ts`）：ssh 只从系统账户的家目录读配置、密钥和 known_hosts，不看 `$HOME`；执行器里那不是成员的账号目录。成员的 `ssh` / `scp` / `sftp` 经执行器运行时加上 `-F <账号目录>/.ssh/config`（自己带 `-F` 的不改）。沙箱里任何 git 子命令或工具最后走到 `ssh`，都用他自己的 SSH 登录；子命令清单只决定哪些 git 整条交给执行器。
- **HTTPS 地址**（`src/agents/sandbox-gitconfig.ts`）：沙箱的 Git 配置副本原来只留目标带协议头、不带用户的 `url.*.insteadOf`，插件写的 `[url "git@主机:"] insteadOf = https://主机/` 被丢掉，沙箱里的 git 遇到 HTTPS 地址就问用户名。现在改写目标可以是 SSH 形式（`用户@主机:`、`ssh://用户@主机/`，用户名不是口令，scp 形式写不进口令），带口令的照旧去掉。
- 文档：`docs/v2/command-gate.md`、状态表、验收第 20 条。

## 2026-12-10：成员没在用的登录，后台不再每天提醒

有成员每天收到一条“Codebase Git 登录过期了”：那份持有是一次运行替他装命令行工具时发起的登录，他没完成，之后再没用过，每日检查却天天把它当过期来提醒。

- **后台提醒只给在用的登录**（`src/agents/credentials.ts` 的 `idleHold`）：每日检查、续签之后、登录完成时发的“三天内到期 / 登录过期了 / 授权或检查失败”，只发给近两周用过这份登录的成员。“用过”指有命令用它成功跑过（`last_used_at`），或这期间登录过（登录完成时在 `notified.login` 记当天；不写 `last_used_at`，因为出借人按它排序）。
- **要用时照旧当场处理**：运行里的命令报没登录或过期时发起登录（`expireCommandCredential`），只读命令按兜底提醒授权（`inviteCredential`），都不受影响。本人的本机登录照常提醒。
- 文档：`docs/v2/credentials.md` 续签与检查一节、状态表、验收“插件凭据第一期”。
