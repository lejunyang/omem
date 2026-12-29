# 快速通道：预查、帮你回复、按需深查

群里有人报问题时，原来的路径是：规则交给 Agent，或关注攒一批再交给 Agent，Agent 从零开始查。很多问题其实跑一两条固定的只读查询、看一眼就能答。快速通道把一次处理分成三层：

1. **预查**：本人存好的只读脚本，按消息跑，输出交给后面的层。不经模型，几秒内出结果。
2. **帮你回复**：一个快模型（便宜档、低 effort）拿着消息、前后几句、预查结果和说明，几步内给结论，四选一：`answered`（答完了）、`escalate`（要接着查）、`owner`（要本人定）、`quiet`（不用处理：通知、例行提醒、别人已经答了的确认，宿主什么都不发）。
3. **深查**由 `escalate` 或本人点“接着查”触发。任务里带上预查输出和帮你回复的结论。持续跟进的首轮照常开始。

入口有四个：规则的 Agent 动作、关注、持续跟进的规则，以及有人找你（设置 `mentions.firstLook`）。这一层原来叫“先看一眼”，2026-11-28 改名“帮你回复”；运行种类、角色、设置键（`first-look`、`firstLook`）不变。

宿主只做数据、调度和权限：查什么、怎么答由 Agent 判断（`src/loops/rules/roles/first-look.md`），宿主不替模型拼规则。

## 预查库

代码在 `src/loops/rules/probes/probes.ts`，存在 `kv` 表（键 `rule-probe:<名字>`），不加新表。每个预查有：

| 字段 | 说明 |
| --- | --- |
| `name` | 名字，文字、数字、下划线、点或短横线，最多 40 字 |
| `description` | 一句话：它查什么、输出什么、要哪些参数（模型读预查结果、选脚本时看到） |
| `match` | 可选，正则（不区分大小写）；消息不匹配就跳过，不起运行。捕获组交给脚本：`"0"` 是整段匹配，`"1"` 起是分组，命名组按名字 |
| `runtime` | `node` / `python` / `bash` |
| `code` | 代码，最多 5 万字 |
| `timeoutSec` | 默认 20，最多 120 |
| `direct` | 默认关。打开后，预查成功且有输出时，输出原样作为帮你回复的结论（`answered`），不经模型 |

**安全线**

- 只有本人能保存、修改、删除预查（`saveProbe` / `deleteProbe` 的 `actor` 必须是本人，HTTP 接口也只给本人）。Agent 只能用 `propose_probe` 提议，本人在卡片上看完整代码后点“保存”才进库。规则里引用的预查必须已在库里，保存规则时检查。
- 执行沿用规则脚本的 `execScript`（`src/loops/rules/script.ts`，从 `runScript` 抽出，没有另写一份）：在数据目录 `rules/scripts/<运行>` 里跑，跑完删掉；环境只带 PATH、HOME、语言、临时目录，拿不到 omem 的密钥和令牌；超时杀掉；命令门禁照旧。
- 事件以 JSON 交给脚本：标准输入和环境变量 `OMEM_EVENT`，捕获组另在 `OMEM_CAPTURES`，[唤醒](script-wake.md)给的参数在 `args`（另有 `OMEM_ARGS`），预查名在 `OMEM_PROBE`；消息内容不拼进代码或命令行。
- 每次执行是一个 `probe` 运行（运行页能看到输出、退出码和耗时），挂在帮你回复或规则触发下面。
- 失败、超时或跳过不挡后面：结果里写“失败 / 超时 / 不匹配”和报错那一行，后面的模型当作没有这条信息。
- 输出交给后面时截短（单条 4000 字，帮你回复里 3000 字），放进 ```` ```text ```` 代码块（输出里的三个反引号换掉），所以在卡片、通知、模型材料里都不会被当成 Markdown 或 HTML。

**提议**：`propose_probe(name, description, match?, runtime, code, why, timeout_sec?, direct?, replace?)`。有“提议预查脚本”权限的成员也能提交，名字按发起人区分。提议不会启动脚本。保存前复查提议人权限、持有人身份和脚本版本。新卡记录发出时的持有人，答复时仍需是同一人。未记录持有人和成员提议人的旧卡，只接受原名单中明确指定的一人处理。

宿主私聊本人一张卡片（完整代码、为什么提），点“保存”以本人名义存入（`via: "proposal"`），点“不要”记进 `items/choices.ts`（种类 `probe`，按名字），以后同名的不再提。库里已有同名的，要传 `replace: true` 才能提，卡片写明是换掉哪个；提出以后本人又改过的，保存时不覆盖。主助手的角色说明里写了什么时候提（`src/loops/chat/roles/assistant.md`「一类会反复发生的事」）。

## 帮你回复

运行种类 `first-look`（`src/kernel/agent/first-look/first-look.ts` 的 `firstLookRun`），角色 `first-look`（`src/loops/rules/roles/first-look.md`）：只读工具（`search`、`scan`、`read_source`、`read_page`、`recall`、`read_conversation`），必须用交结果的 `first_look_outcome(outcome, text, evidence?, next?)` 结束（在 `ROLE_TOOLS` 里，只给这个角色）。

**快模型的选择顺序**（`firstLookAI`）

1. 角色绑了 AI 组（`agents.roleGroups`）时，先从组里挑符合本次任务规则、能用的 AI，沿用组里的模型和思考强度。
2. 组里没有合适的，或没绑组，再看给角色指定的后端和模型（`agents.roles`、`agents.roleModels`）。
3. 角色没有指定 AI 时，从省组（`cheap`）里挑。思考强度优先用 `low`，不支持时用组里写的，没写就用最低档。
4. 省组也没有合适的，就用默认后端的最低档。

快模型有 **90 秒**（`FIRST_LOOK_BUDGET_MS`）。超时或出错前已经交了结论，仍用这份结论。没有交结论时按 `escalate` 处理（`by: "host"`），不发第一条。后续处理和每天的上限见下表。

**`quiet`**：快模型判断没有要答的、本人也不用知道时交它（`text` 一句写为什么）。宿主不发第一条（`stages.first.to` 为 `none`，原因“帮你回复认为不用处理”），不起深查，处理记录记 `ignored`；关注里这几条同样从这一批拿走，会话里留一条“看过这几条，不用处理”。持续跟进照常跟这一次。加它之前，“不用回”只能当 `answered` 交，结论写着“无需回复”的卡片照样发给本人。

**决策模型复核（`legacy`）**：快模型说 `answered` 时，有决策模型就问一次场景 `firstlook`（“帮你回复的结论”，冒险选项“够了”，谨慎选项“接着查”，默认门槛 0.7，见 ../kernel/ai-models.md）；不到门槛改成 `escalate`，`next` 写“核对快模型的结论”。没有决策模型就信快模型。`direct` 预查给的结论不复核。

**运行页**：`output.stages` 记每一层的耗时和结果：`prefilter`（关注）、`probes`（`ms`，每个预查的名字、成败、跳过原因、耗时、运行 id）、`look`（`ms`、结论、`by`、原因、用的 AI）、`decision`（门槛、概率、说法，或为什么跳过）、`first`（发到哪、为什么降级）、`deep`（深查运行 id）。运行事件里每层一条状态。深查运行的 `input.firstLook.runId` 和 `parentId` 指回来。

## 入口

### 四个入口共用处理阶梯

`firstLook.ladder` 默认 `shared`（设回 `legacy` 是原来各入口各走各的做法）：实例主人按资格和预查、轻判、快看、深查处理。各入口沿用自己的触发条件和发送范围，按需跳级。成员沿用原来的处理方式。飞书认领单独读 `lark.replyClaim`。

快看答完直接采用结论。`noteLookVerdict` 把静默、提醒、答完、请本人定、接着查分别记成 `quiet`、`notify`、`answered`、`owner`、`escalate`。第一条按各入口的设置发送。本人点“接着查”直接交给原处理者。

`firstLook.perDay.quick` 和 `firstLook.perDay.deep` 分别限制每天自动快看、深查的次数。默认 `null`，即不限。个人总数按实例时区在零点重计。预查直接答完只占入口份额。某一级总数或入口份额先用完就记一次 `held`。

| 入口 | 快看用完 | 深查用完 |
| --- | --- | --- |
| 规则 | 执行原 Agent 动作 | 停在这次动作，运行里写明原因 |
| 关注 | 交回原批次 | 会话记下跳过原因 |
| 持续跟进 | 沿用本轮会话 | 会话跳过本批信号 |
| 有人找你 | 简短提醒 | 简短提醒 |

本人能查看全部运行，且未按空间或运行筛选时，`GET /api/insights?sections=yield` 的 `yield.ladderToday` 返回 `quick` 和 `deep`，各有已用次数 `used` 和上限 `limit`。

### 规则

- `agent` 动作里用 `firstLook` 打开帮你回复，`probes` 选预查名（最多 8 个），`firstTo` 选第一条发到哪（`chat` / `dm` / `ephemeral`，不写用设置 `firstLook.to`）。触发时先跑预查，再帮你回复。快模型交 `escalate` 或本人点“接着查”时，交给原来的 Agent 动作（`deepAgent`）。
- 深查任务里多一节“帮你回复已经做的”（预查输出、快模型的结论和还要查什么、第一条发到了哪）。第一条在群里就允许直接回复，否则只告诉本人。深查不并入同一规则正在跑的会话。
- `firstLook.rulePerDay` 限制每条规则每天帮你回复的次数，默认 30，按服务器本地时间零点重新计数。达到上限后，后续触发直接交给 Agent。没有会话或消息的触发（定时、文档变化等）也直接交给 Agent。
- `rules.aiPerHour` 限制每条规则每小时请模型判断条件的次数，默认 60。即时判断和等待后判断共用进程内的计数，整点或重启时清零。两项上限都填非负整数。
- 把 `{"type": "probe", "name": …}` 放在 `agent` 前面，消息正文匹配才跑。等脚本结束或超时，Agent 才接手。合并排队和追加到运行中的消息都各带自己的结果，见 `RuleTrigger.stepOutputs`。
- `probe` 的输出和 `script` 的输出交给后面的动作：Agent 动作的任务（“前面的步骤拿到的”一节）、`check` 的判断材料、`notify` 的正文、`forward` 转发的正文。`script` 需要批准时照旧排队等批准，拿不到输出；`approval.by = none` 且后面有用得到输出的动作时当场执行。输出随 `delay` 带到延时之后；`wait-message` 之后不带。

### 关注

飞书的 `lark.replyClaim` 默认是 `single`：只有本人的关注按消息认领（设回 `legacy` 是原来的做法）。规则还在等时，消息照常进关注批次，关注先让开，避免两边各发一张草稿卡。
批次开始时逐条看谁接手了，前面的入口已放手，能回复的关注就可以接手。批次选了 `stay_quiet` 且没告诉本人，就把这条消息交回去。

关注的设置（`knobs`）新增同样三项：`firstLook`、`probes`、`firstTo`。打开后（`src/loops/intake/listen-first-look.ts`）：

- 消息照旧进这一批，同时排一个帮你回复，**不等这一批的窗口**。同一关注、同一个群 20 秒内到的消息并成一次看（`LISTEN_MERGE_MS`，固定窗口，不往后推）；已经在跑的那次不再并入，之后到的等下一次。选 20 秒是为了把“连发三条说一件事”并起来，又不让第一条等太久。
- 帮你回复开始时：关注已停或关掉了帮你回复就交回；这一批已经开始处理这几条就让开；然后有决策模型时先做和这一批一样的预筛（`prefilterBatch`），不用看就交回这一批照常处理；再跑预查和快模型。
- 帮你回复工作时，这一批被压住（最多 5 分钟，防止帮你回复的运行死掉后这一批一直不跑），只有一方回答：
  - `answered` / `owner` / `quiet`：这几条从这一批里拿走（拿空了这一批取消），关注的会话里留一条“帮你回复已经答了 / 交给本人定 / 看过这几条，不用处理”的记录；这一批还剩下的是看的时候新来的消息，它们已经排了下一次帮你回复，所以这一批再等到那一次开始之后 15 秒（`LOOK_LEAD_MS`，那一次开始时会再压住它），不然连发的几条里只有第一条轮得到帮你回复；
  - `escalate`：预查输出和快模型的结论作为一条消息（发言人“帮你回复”）并进这一批，这一批马上跑，按关注自己的回复方式回复；
  - 发出第一条前再看一次：这一批已经开始处理这几条（重启、窗口比帮你回复还短）就让开，不发，在处理记录里记“让开”。
  - 这几条进来以后群里已经有了回复（omem 的回复发进了这个群，比如本人刚点了发送的草稿；或本人自己在群里回了），或者这个关注给这个群拟的草稿还在等本人确认（一天内）：开始时和发出第一条前各查一次，查到就让开，不发，这几条留在这一批里，由知道前面说过什么的这一批接着判断。
- 每条消息只由一个关注帮你回复：多个关注读同一个群时，取回答的那个（没有就第一个），且它要打开了帮你回复。
- 每天的次数计入关注原有的 `perDay`，只算真正看了的：开始时就让开的（这一批已在处理、群里已经有回复、预筛认为不用看、关注已停）不经快模型，不算。@ 本人或机器人的消息和这一批一样不受这个上限。原来让开的也算，忙的群里大半次数花在进退群和系统卡片上，一天几十次很快用完，之后连 @ 本人的也没有帮你回复。
- 不打开时行为不变。

**`shared` 下的关注预筛**。快看预筛通过的消息带上 `triaged`，批次沿用这个判断。判为跳过的消息移出批次，其余消息仍按原定时间处理。`firstLook.watchCanContinue` 默认开。

### 有人找你

设置 → 代你回复 → 有人找你 的“先帮你回复”（`mentions.firstLook`，默认关）。没有关注接手的群里有人 @ 本人、或私聊本人，分诊（`mentions/triage.ts`）认为值得查时，原来直接交给主助手（或分诊选的 Agent 档案）；打开后先排一次帮你回复（`src/loops/mentions/first-look.ts`）。`shared` 下分诊判为只提醒时也走这一步。关着帮你回复时，提醒标题用最后一条消息的摘录。

- `mentions.firstLook` 写 `true` 或对象都开启。默认不跑预查，`mentions.firstLook.probes` 填预查库里的名字就会先跑，最多 8 个，每个 1 到 40 字。默认没有“接着查”，可把 `mentions.firstLook.canContinue` 设为 `true` 打开。两项可以一起写成 `{ "firstLook": { "probes": ["查单号"], "canContinue": true } }`，放在 `mentions` 里。
- 快模型读分诊整理的材料。前后的聊天作为“前后的讨论”，发送人、分诊说明、相关的在办事项、记忆和页面、本人以往回不回、相近的案例、有人找你的经验作为说明。快模型和处理者一样能读本人所有空间。
- `answered`：发有人找你的提醒，标题和简短提醒一样（“小王 在「项目 A 讨论群」找你：…”，冒号后面是它交的 `point`，没交用分诊的要点），正文是原消息和依据（`evidence` 原样成段放，不再切成一条条，末尾不放原消息链接，卡片上有“打开原消息”）；本人打开了“替你回复对方”时，结论作为拟好的回复放在同一张卡片下面（和处理者拟的草稿同一张卡片、同一条发送路径），设置是“自动”也只拟草稿，本人点了才发；关着时结论写进提醒正文。草稿和本人怎么处理它照常记进回复样本（`reply_samples.handle_run` 是这次帮你回复）。
- `owner`：提醒本人要定的事，标题是“…找你，要你定：…”。交了两个以上 `options` 时它们是卡片上的按钮（[mentions.md](mentions.md#提醒的样子) 的“要你定”）：本人点了带 `then` 的选项或写了别的回答，起分诊当时选的处理者去做，任务里带本人的选择和帮你回复看到的。`quiet`：不提醒，处理记录写“帮你回复：不用告诉本人”。
- 交结果前查一次规则有没有接手这条消息，接手了就不提醒（[mentions.md](mentions.md#和规则的关系)）。
- `escalate`、超时、出错或没交：交给分诊选的处理者，和没打开时一样（回复方式按设置，“自动”仍可直接回），任务里多一节“帮你回复已经看过的”。有人找你的运行 `output.handleRun` 指向它。
- `legacy` 下和其他入口一样复核 `answered`。占当天“交给助手查”的一次（`perDay.handle`），转给处理者不再另算。
- 答完的不会像处理者那样顺手记事项、`track_problem` 跟进；要的话不打开这项。

### 持续跟进的规则

[持续跟进的规则](situations.md)共用关注的设置和 `perDay` 上限。开始一次跟进时，预查和帮你回复排在首轮处理前，同一会话串行。首轮任务会带上预查输出、帮你回复的结论和实际投递去处。快模型给出结论、超时或失败，首轮都照常跟进。

- 首张卡片默认没有“接着查”。把 `firstLook.situationCanContinue` 设为 `true`，本人可以在自己的卡片上点“接着查”，把方向交给这一次跟进的处理者。
- `chat` 和 `ephemeral` 只对触发的群消息可用，直接发还须关注允许直接回复。其他信号（包括手工开始）私聊本人。并进已有那一次的事件默认只跑所选预查。`shared` 下打开 `firstLook.situationFollowup`，后续信号也可以发第一条。
- 触发的群消息之后本人已经在群里说了话，或 omem 已经往群里发了回答（帮你回复开始前或看完时都查），帮你回复让开，处理记录写明原因。首轮读到“本人已经在管这一次”接着跟进。

按群规则可单独开[团队私卡](situations.md#原群里的团队私卡)。只 @ 其他项目成员的消息单独给被点名的成员看，跳过个人预查和深查。下面的投递选择和失败后转私聊都不适用于团队私卡。

## 第一条发到哪

设置 `firstLook.to`（默认 `dm`）；规则的 Agent 动作和关注各自可用 `firstTo` 改。

| 去处 | 怎么发 |
| --- | --- |
| `chat` | 机器人在触发消息下回复（话题内） |
| `dm` | 机器人私聊本人（本人和主机器人的私聊） |
| `ephemeral` | 群里只有本人看得到的卡片，顶部 @ 本人（点按钮后换上的卡片也保留）；带“发给大家”（以机器人身份把结论回复到触发消息下）和“不用了” |

降级（`resolveDest`），每次降级的原因记在 `stages.first.why`：

- `owner` 只发给本人：`chat` 改 `ephemeral`；
- `chat` 只在允许直接回复时才真的发到群里：规则的 Agent 动作 `reply` 是 `auto` 或 `silent`、关注的回复是 `auto` 且这个群是关注的群；关注的回复是 `none` / `draft`、规则是 `none` / `draft` 时改 `ephemeral`；
- 私聊里没有“只有本人看得到”：改 `dm`；
- `ephemeral` 发不出（本人不在群里、接口报错、不知道本人在这个机器人里的 id）改 `dm`；`dm` 也不知道怎么私聊本人时记一条通知；
- 快模型没给结论（超时、出错、没交）时不发到群里。

运行可发的会话仍由运行限定：深查只在触发的群里发；第一条只发到触发的群或本人私聊。

`escalate` 之后：

- 快模型超时、出错、没交，或交了 `escalate` 但 `text` 是空的（它只写查实的，没有就留空）：不发第一条（`delivered.withheld`），深查的结论就是本人看到的第一条（`withholdFirst`）。超时、出错时宿主从这次运行的事件里取它做过的（完成的工具调用和返回、最后的想法，`partialWork`），放进深查任务（`unfinishedText`），由深查用的更强的模型接着往下查，不从头来；
- 其余的第一条写已经查实的和“还在查什么”，带“不用查了”（停掉深查运行；关注是停掉那一批）；
- 深查的结论发到第一条去的地方：在群里就是话题内回复；`ephemeral` 再发一张只有本人看得到的卡片，带“发给大家”；`dm` 私聊本人。第一条卡片上的“不用查了”去掉，能改的卡片（群里、私聊）注明“深查已经交了结论”；
- 关注的深查就是这一批：这一批自己在飞书发过话、发过卡片或用 `notify` / `ask_user` 告诉过本人的，只收起第一条的“不用查了”；什么都没说的，把这一批的回答当深查结论发到第一条去处（`deliverRequestedLooks`）。

卡片的按钮只有它所属的用户能点（`card_interactions.allowed` 是那个用户在这个机器人里的 open_id）。规则和关注目前都属于本人，所以是本人；id 按用户查（`larkOwnerOpenId` / `larkOpenIdOf`），不写死。每次发送记在 `lark_sent`、卡片交互（`card_interactions`，用途 `first-look`）、运行事件和处理记录（`core/handling.ts`：在群里答了记 `replied`，给本人看的记 `drafted`；点“发给大家”后改 `replied`）。

### 本人在卡片上接着查

- 规则或关注只发给本人（私聊或群里仅本人可见）的卡片，不论第一条还是深查结论，末尾默认有一个输入框和“接着查”（`continueDeep`，表单 `continue`，字段 `direction`）。框里写往哪个方向查、查什么，也可以不写。公开回复不带这个按钮。
- 持续跟进和“有人找你”分别用 `firstLook.situationCanContinue` 和 `mentions.firstLook.canContinue` 打开。两处共用 `canContinue` 和 `continueFirstLook`。持续跟进把补查方向交回原会话，首轮跟进照常进行。
- “有人找你”交给分诊选的处理者。补查结论仍按“有人找你”的提醒方式发给本人，回复草稿和“要你定”的选项留在原卡上。再次点“接着查”会带上上一轮的结论。
- 深查还在跑时，写的话经 `queueRunSteering` 在下一次调用工具后送进去，空着提交会提示先写方向。它没读到就结束了，带着这些话再起一轮。补充的方向记在第一条运行的 `output.directions`。
- 没在跑（答完了、要本人定、上一轮已经交了结论）：起一轮深查，材料是帮你回复查到的、上一轮深查的结论（有的话）和本人写的方向（`continuedMaterial`）。
- 规则用原动作的 AI；关注交给原处理者，有待跑批次就并入，没有就另起一批。材料从 `output.firstLookResult` 读取结论、依据、待查点和说明，写明是本人要求；预查全文读不到，就写“预查结果见帮你回复运行 <id>”，不重跑预查。规则动作已经改动、规则或关注停用时，卡片提示原因。`legacy` 下达到每日上限也会暂停卡片上的深查。
- 提交后显示“已交给深查”或“已补充给正在查的这一轮”。运行页 `output.stages.deep` 和消息处理记录都记下交接。规则和关注的卡片注明谁在何时写了什么，在跑时显示“补充给它”和“不用查了”。深查结论回第一条去处。关注的深查卡片没有“发给大家”，群内回复仍按关注原来的档位处理。
- 卡片依次是触发的消息、紧跟其下折叠的“背景和依据”（写成一整段的按句号、分号拆成一行一条）、分隔线、回复。回复先显示一句结论（需要时另起最多三条行动要点）；无换行的单段超过 120 字时，只在可按句号或分号切开时把后半段放进“展开”，带换行或要点的不动。“发给大家”和直接发在群里的只有回复本身，依据只留在本人的卡片和运行里。回调动作是 `share` / `stop` / `dismiss`，表单提交是 `continue`（旧卡片上的“接着查”按钮也按 `continue` 处理）。
- 有人在群里 @ 机器人，说的是帮你回复看过的消息（话题的根消息、话题里别的消息、引用的那条）时，这一轮的上下文多一节“这件事之前已经查过的”：最近一周、属于这个人的帮你回复的结论、依据、待查点、预查输出和深查结论，最多三次（`earlierLooksContext`）。访客和替同事答的轮次不带。

## 默认值

| 项 | 默认 | 在哪改 |
| --- | --- | --- |
| 第一条去处 | `dm` | 设置 `firstLook.to`；规则动作 / 关注的 `firstTo` |
| 帮你回复时限 | 90 秒 | 代码常量 |
| 规则每天帮你回复次数 | 每条 30 次 | `firstLook.rulePerDay` |
| 规则每小时用模型判断条件的次数 | 每条 60 次 | `rules.aiPerHour` |
| 关注每天次数 | 关注的 `perDay`（只算真正看了的；@ 本人或机器人的不受限） | 关注设置 |
| 有人找你先帮你回复 | 关 | 设置 → 代你回复 → 有人找你（`mentions.firstLook`） |
| 有人找你先跑的预查 | `[]` | `mentions.firstLook.probes` |
| 有人找你卡片上的“接着查” | `false` | `mentions.firstLook.canContinue` |
| 持续跟进卡片上的“接着查” | `false` | `firstLook.situationCanContinue` |
| 关注并消息窗口 | 20 秒 | 代码常量 |
| 关注这一批最长被压住 | 5 分钟 | 代码常量 |
| 后面排着的帮你回复先开始的余量 | 15 秒 | 代码常量 |
| 决策复核门槛（`legacy`） | 0.7 | 设置 → 决策 → `ai.decision.thresholds.firstlook` |
| 预查超时 | 20 秒，最多 120 | 每个预查 |
| 预查输出交给后面 | 单条 4000 字 | 代码常量 |
| 每个动作最多预查数 | 8 | — |

## HTTP 接口

都要登录；“本人”指系统主人（`OWNER`），在 `src/kernel/identity/routes.ts` 和处理函数里各查一次。

| 方法和路径 | 参数 | 返回 | 谁能调 |
| --- | --- | --- | --- |
| `GET /api/probes` | — | `[{ name, description, match?, runtime, timeoutSec, direct, createdBy, createdAt, updatedAt, via?, lines }]`，不含代码 | 有 `rules.view` 的人 |
| `GET /api/probes/:name` | — | 完整预查（含 `code`）；没有返回 404 | 本人 |
| `PUT /api/probes/:name` | body：`{ description, match?, runtime, code, timeoutSec?, direct? }` | 保存后的预查；正则写错、运行时不可用返回 400 | 本人 |
| `DELETE /api/probes/:name` | — | `{ ok: true }`；没有返回 404 | 本人 |
| `POST /api/probes/:name/try` | body：`{ text?, event? }`（样例消息文字；`event` 是事件的其他字段，如 `chat`、`sender`） | `{ matched, captures, ok, output, stderr, exitCode, timedOut, ms, runId }`；不匹配时 `matched: false`、不执行 | 本人 |
| `POST /api/probes/try` | body：同 `PUT` 再加 `name` 和 `sample: { text?, event? }`，试跑还没保存的 | 同上 | 本人 |
| `GET /api/first-look/options` | — | `{ to, destinations: [{ value, label, note? }], probes: [{ name, description, match, direct }], budgetSec, rulePerDay, probeTimeoutMax }`，给规则页和关注设置用 | 有 `rules.view` 的人 |

沿用的接口：

- 规则：`POST /api/rules`、`PUT /api/rules/:id` 的 `actions[]` 里，`agent` 动作可带 `firstLook`、`probes`、`firstTo`；新动作 `{ type: "probe", name }`。引用不存在的预查返回 400。
- 关注：`POST /api/listen`、`PUT /api/listen/:id` 的 `knobs` 可带 `firstLook`、`probes`、`firstTo`（`null` 清掉）。
- `PUT /api/settings` 接受 `firstLook.to`、`firstLook.rulePerDay`、`firstLook.situationCanContinue`、`mentions.firstLook`、`rules.aiPerHour` 和 `ai.decision.thresholds.firstlook`。`GET /api/first-look/options` 的 `rulePerDay` 返回当前设置。
- 运行：`GET /api/runs?kind=first-look` 列出帮你回复（关注的帮你回复 `lane` 是 `firstlook:listen:<关注>:<群>`）；`GET /api/runs/:id` 的 `output.stages` 是每层的耗时和结果，返回里的子运行就是它下面的预查（种类 `probe`）和规则的深查（`GET /api/runs?parent=<id>` 也能列）；`POST /api/runs/:id/cancel` 停下。关注的深查是那一批（`output.deep.runId`）。
- 飞书卡片回调（`lark-actions.ts`）处理 `probe-proposal` 的 `save` / `drop`，以及 `first-look` 的 `continue` / `share` / `stop` / `dismiss`。

## 没做的

- 网页（规则页、关注设置里的三项，预查库的编辑页和试跑）：接口已经齐，界面另做。
- 成员可以提议预查，保存仍要本机账号持有人确认。成员自己的规则和关注不会因此获得脚本执行权限。
- 规则的 `wait-message` 之后不带前面步骤的输出；需要批准的 `script` 不会等批准完再把输出交给后面。
- 时限和合并窗口是代码常量。
- 关注正在跑的帮你回复不并入新消息；新消息等下一次（这一批会等那一次先开始）。
- `ephemeral` 卡片发出后不能改，所以深查结论另发一张，第一张上的按钮不变（“不用查了”点了会提示已经查完）。
