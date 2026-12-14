# omem v2：开发约定

先读 README.md 和 docs/v2/architecture.md。每项能力做到哪一步在 docs/v2/status.md，验收步骤在 docs/v2/acceptance.md：这两份都很长，按关键词搜对应的行，不要整份读。docs/archive 是 v1 的历史资料，其中的“当前”“进度”只对应当时。本仓库的 Wiki 在 `.repo-review/wiki/`（主体生成于 2026-10-13；之后的改动列在 `reference/changes-since-2026-10-13.md`，它只留最近的，更早的在同目录的 `changes-2026-10.md`、`changes-2026-11-first-half.md`、`changes-2026-11-15-to-17.md`、`changes-2026-11-18.md`、`changes-2026-11-19.md`、`changes-2026-11-20.md`、`changes-2026-11-21-first-half.md`、`changes-2026-11-21-second-half.md`、`changes-2026-11-22.md`、`changes-2026-11-23.md`、`changes-2026-11-24.md`、`changes-2026-11-25.md`、`changes-2026-11-26.md`、`changes-2026-11-27.md`、`changes-2026-11-28.md`、`changes-2026-11-29-first-half.md`、`changes-2026-11-29-second-half.md`、`changes-2026-11-30.md`、`changes-2026-12-01.md`、`changes-2026-12-02.md`、`changes-2026-12-03.md`、`changes-2026-12-04.md`、`changes-2026-12-05-first-half.md`、`changes-2026-12-05-second-half.md`、`changes-2026-12-05-late.md`、`changes-2026-12-06-day.md`、`changes-2026-12-06-late.md`、`changes-2026-12-07.md`、`changes-2026-12-08.md`、`changes-2026-12-09-first-half.md`、`changes-2026-12-09-second-half.md`、`changes-2026-12-10-first-half.md`、`changes-2026-12-10-second-half.md`、`changes-2026-12-11.md`，找旧改动按关键词搜；记忆、渠道、参考三页已同步到 10-18，其他页面以代码为准）。

## 仓库里的几类说明

- `src/<层>/<模块>/roles/*.md`：omem 自己调用 Agent 时各角色的工作说明（`src/kernel/agent/roles/_common.md` 是共同部分，含“怎么写记忆”；小节标题下写 `<!-- tools: a b -->` 的只给有其中某个工具的运行，运行场景用 `<!-- when: chat !awareness -->`，词可以是 chat、background、runs.kind 的值、memory-write、awareness。! 取反，同一行全满足，多行 when 满足任一行，同时仍须满足 tools 和 needs 条件；未知场景词会报错）；常驻角色在 `src/kernel/agent/role-catalog.ts` 的 `coreRoles` 里登记名称和所属目录，再填分组表，模块角色在模块清单的 `roles` 里登记文件和分组（Agent 页按这个分组列出）。
- `skills/omem/`：omem 工具的使用说明，外部 Agent（`omem mcp` 或 `omem tool`）和 omem 自己的 Agent 共用。`SKILL.md` 只写概览和接入，各类工具的做法在 `references/<说明页>.md`（`omem_help(分组)` 返回它）。工具按用途分组（`src/agents/tool-help.ts` 的 `TOOL_GROUPS`：`read` / `collect` / `curate`、`lark-msg` / `lark-docs` / `lark-capture`……，每组带 `doc` 指向说明页，几组可共用一页）。新工具写在它所属模块自己的 `tools/` 目录里（用 `src/kernel/tools/registry.ts` 的 `moduleDef("<模块>")` 登记，模块的清单写在自己的 `module.ts`（类型 `src/kernel/modules/manifest.ts`）并列进 `src/app/module-list.ts`（清单只引入类型和常量，不静态引入实现），模块的 `tools/index.ts` 列进 `src/app/module-code.ts`，这样工具跟着设置 `modules.disabled` 开关；内核自己的工具用 `def`，空间范围用 `src/kernel/tools/scope.ts`，常驻工具的登记函数按顺序列在 `src/app/agent-tools.ts`，`src/agents/tools.ts` 负责调用和权限检查；`src/loops/uidesign/tools/` 是样例），不要再往 `src/agents/tools.ts` 里加；把旧工具搬出去用 `node scripts/restructure/move-tools.ts`。新增工具必须放进它用途的那一组，没有合适的就新建一组（同时在 `skills/omem/SKILL.md` 的分组表加一行），不要塞进不相干的组；`test/kernel/tools/tool-help.test.ts` 检查每个工具恰好在一组、每组不超过 15 个工具。分组改名或拆分时，同步改内置角色和本人自定义过的角色、档案里的 `group:<旧名>`（保存时不认识的分组会被拒绝）。在对应 reference 里写要点。角色的 `tools:` 可以写 `group:<分组>`（`-<工具>` 排除一个），主助手就是这样写的：放进分组的新工具对它自动可用，本人自定义过的角色也不用再合并工具清单；后台角色仍写精确清单，只给某个角色交结果用的工具放 `ROLE_TOOLS`，不随分组授出；只有几乎每次都用、或某个角色专门用来交结果的工具才加进 `CORE_TOOLS`（直接列出），其余经 `omem_call` 使用，不占上下文；工具不超过 `DIRECT_ALL`（30）个的运行全部直接列出。后台角色只给它真会用到的工具：调整前可在常驻服务器上按运行类型统计各工具的调用次数（`run_events` 里 `type='tool'`），常年不用的去掉。工具的名字、参数或写入规则变了要同步对应的 reference。
- `skills/library/*`：内置技能（`SKILL.md`，可带 `references/`），启动时播种到数据目录的 `library/_skills`：按技能名补缺的（新版新增的会补进已有数据目录）；已有的按文件跟新版：一个文件还是 omem 写进去的样子（按数据目录的 Git 记录，或等于仓库历史里发过的某一版）就换成新版，改过的文件把新版合进来、保留改动，同一处两边都改了就不动；开发时不要经编辑接口把仓库新版同步进数据目录（会记成本人改的），重启后自然跟上；技能页给改过的内置技能标“内置·已改过”，可点“换成内置新版”。`desktop-control` 教用 ai-auto-desktop（`aad`）操作桌面和浏览器；`aad` 的安装与查找在 `src/core/tools.ts`、`omem setup desktop`。
- `.agents/skills/*`：在本仓库开发时用的技能（`omem-design` 网页约定、`osdk-guide`、`lieflat-less-ai-tone` 中文表达检查）。网页约定变了更新 `omem-design`。
- `CLAUDE.md` 只引入本文件；个人的说明（机器、账号、进行中的事）放 `CLAUDE.local.md`，不进仓库。
- `docs/v2/`：架构（`architecture.md`）、实现状态表（`status.md`）、验收、评测；`.repo-review/wiki/`：本仓库 Wiki（生成内容，新改动先记在 `reference/changes-since-2026-10-13.md` 的最前面；它超过四百行左右时把最早的一批整节移到同目录按时间段命名的归档文件里）。

## 产品原则

- 一个来源体系：文档、代码、聊天、笔记、网页、日程、妙记都是材料（sources），按空间（spaces）隔离领域。代码有符号级切分、调用图和导航，但不形成第二个知识产品。
- 宿主只做数据、索引、调度和权限；理解、调查和写作交给 Agent。不要在宿主里为模型拼几十条规则的长 prompt、强制 JSON 输出或替模型做多轮检索规划——给它工具（src/agents/tools.ts）和清楚的角色说明（各模块的 `roles/`，共同部分在 `src/kernel/agent/roles/_common.md`）。
- 记忆写入前由 `src/context/memory/quality.ts` 做确定性检查，之后由 memory-reviewer 复核；改记忆写法优先改 `src/kernel/agent/roles/_common.md` 的“怎么写记忆”（`skills/omem/references/memory.md` 里有同一段，给外部 Agent 和按需读的角色，两边一起改），检查规则只拦明显不是记忆的形态，不按项目或群名特判。
- 模型没有直接写库权限：所有写入走工具，工具层校验空间范围、用户可访问空间（`scopeFor` / `accessibleSpaces`）和角色允许的工具清单，并记录在运行（runs）里。新增工具或接口时同样要按用户限定空间。
- 派生知识（Wiki、记忆、事项）必须能回到材料。Wiki 正文引用格式 `[文字](src:<材料id>#L起-L止)`，页面链接 `[[slug]]`，记忆引用 `mem:<id>`。
- 记忆更正用 supersede 保留版本链，不覆盖；事项变化写时间线。材料只保留最新版，聊天按追加，删除留墓碑。
- 通用代码不得按项目名、目录名、群名或题集问法特判。分类与范围用空间、Agent 档案、监听规则等持久设置表达。
- 不在仓库里接入公司或个人环境的内部系统：内部命令行、内部平台的接口和字段（工单、报警、发布、日志平台……）不写进代码、配置结构、文档或测试。要用它们，写成技能和插件，放在数据目录的 `library/_skills` 或私有插件里，都不进仓库。内部命令行工具的登录、命令声明、写操作的判定和相关技能由同一个私有插件提供。宿主提供通用的规则、判定入口和审批执行点。“遇到某类群 / 消息就做某事”用规则表达，不另写一条按场景硬编码的流程。
- 可复用的做法沉淀为技能（`library/_skills/<名>/SKILL.md`，内置的放 `skills/library/` 首次启动播种；一个人自己的在 `library/_users/<用户>/skills/`，只进他自己的运行，经提议晋升为团队的，`docs/v2/context/personal-skills.md`），专门的处理者沉淀为 Agent 档案（`library/_agents/*.md`），不写死在代码里。

## Agent 与会话

- 后端优先走 ACP（src/kernel/agent/acp/acp.ts）。各家 Agent 的启动命令在 `src/kernel/agent/backends/catalog.ts`；新增 Agent 只加目录条目，不在运行时按 Agent 名特判。差异按能力处理：session config options 与旧式 `session.models`、resume / load、HTTP 或 stdio MCP、权限模式别名（`pickMode`）。
- `claude-cli` / `codex-cli` 是无 ACP 时的后备，能力是子集。
- 会话（`src/kernel/agent/session/` 的 threads.ts、sessions.ts 和 inbox.ts）：每会话串行、会话间并行；对话与后台任务分开的并发槽；斜杠命令（`src/loops/chat/commands.ts`）不经过模型。改这里要保持 test/threads.test.ts 通过。
- 搭档帮查（`src/loops/chat/pair/pair-scout.ts`）默认关，给普通回答补遗漏出处。前台继续接中途的话，跟进继续管长任务，彼此独立。配置、会话命令和两种发法见 `docs/v2/loops/pairing.md`。

## 渠道

- 飞书分两种身份：机器人（node SDK，租户身份，可发消息、卡片、表情）和个人采集（lark-cli，本人身份，默认只读）。以本人身份写飞书只有这几处，都要本人亲自发起：把 omem 自己的机器人（`lark.appId`）拉进群——规则里配置的“拉机器人进群”和“转发到”（本人在规则页选的目标群里没有机器人时；目标是某人的私聊时，建一个本人、对方和机器人的群，只建一次；目标选“回到触发的会话”时，同样对触发的群或私聊对方这样做，`src/loops/rules/forward.ts`；在飞书消息快捷操作里选“当前群聊”交出、机器人不在那个群时，用提交的人自己的身份拉（本人或授权了“拉人进群”的成员，`src/adapters/channels/lark/bot/lark-message-action.ts`，写 `audit_events`）；实现是 `src/adapters/channels/lark/identity/lark-invite.ts` 的 `inviteOwnBot`）；助手把指定的人或机器人拉进本人所在的群（`lark_invite`，同一文件；拉人时机器人在目标群里就由机器人拉，拉不进的才用本人身份）——有人的调用由本人在卡片上批准（卡片发到本人私聊，列出每个群和每个人，批准后一次全部执行；成员在对话里提出的、目标群里有他不在的（比如拉他自己进本人的群），同样发这张卡给本人，成员自己批不了；目标群他都在时，机器人代他做同样的事：按他自己的飞书连接认人，卡片发给他自己批准，机器人拉不进的用他的身份拉（他的连接要授权“拉人进群”），写 `audit_events`；唯一不用卡片的是和机器人说话的人这一轮亲口要把人拉进正在说话的这个群，此时只用机器人身份），只拉 omem 自己的机器人或在本人群里见过、认得出名字的机器人时默认直接执行并写 `audit_events`、在回复里告诉本人（`lark.invite.botApproval` 打开后机器人也要批准，只有本人在自己的消息里要求拉 omem 自己的机器人那一轮除外）；只读命令借用凭据时，持有人在确认卡上点了“进入群聊”、机器人无法把他拉进触发群且本人打开了 `credentials.confirm.inviteAsOwner`，宿主才以本人身份邀请该持有人（不点不拉），每次写 `audit_events` 并通知本人（`src/adapters/channels/lark/identity/lark-credential-confirm.ts`）；有人 @ 本人或私聊本人后处理完的回复（“有人找你”，流程在 `src/loops/mentions/`，飞书的回复设置是 `mentions.reply.lark`，实现在 `src/loops/mentions/mention-reply.ts`）——群里只用本人身份把 omem 的机器人拉进群、由机器人回复，私聊按设置建本人、对方和机器人的群（同一个函数，只建一次）或在那个私聊里发一条带署名的回复；默认关闭，“草稿”档由本人在卡片上点发送，“自动”档是本人在 设置 → 代你回复 → 有人找你 里给的持续授权（只在分诊也认为不用本人拍板时生效；同一类会话的草稿连续照发到设定次数后宿主会问一次要不要改成自动，本人在这条询问上点了才改，自动回复的提醒被本人回了负面表情时这一类立刻退回草稿，`src/loops/mentions/reply-ladder.ts`），目标固定为触发的会话和那个人，每次写 `audit_events` 并在提醒里告诉本人回了什么；Agent 只有交结果的 `reply_to_asker`，没有任意以本人身份发消息的工具；本人在和别人的私聊里打的指令（`lark.commands`，`src/adapters/channels/lark/bot/lark-commands.ts`）——`/ai` 在那个私聊里以本人身份发一条带署名的回复，`/ai拉群` 建一个本人、对方和机器人的群；上面两处“以本人身份在私聊里发一条带署名的回复”（“有人找你”的 `p2pVia = signed` 和 `/ai`）可由本人在设置里改成经豆包发送（`mentions.reply.lark.signedVia` / `lark.commands.signedVia` 为 `doubao`，`src/adapters/backends/doubao/doubao-send.ts`，给 lark-cli 发不了私聊的企业用）：宿主把定稿的全文和对方是谁交给一个新建的豆包 OpenAPI 云端会话，只让它原样发到和这个人的私聊，用完删除会话（失败进会话清理），再用 lark-cli 只读那个私聊核对，只有核对上（或豆包说发了而私聊读不了，标“未核对”）才算发出，否则单独告诉本人；草稿、自动的闸门和署名同 lark-cli 方式，每次写 `audit_events`（`lark.mention-reply` / `lark.command-reply`）；此外只有本人手动的试发（`omem doubao send-test`、设置页按钮）给本人自己发一条；本人让助手写的飞书文档（`lark_doc_*`；群里同事请助手改他自己的文档时用机器人身份 `identity: "bot"`，机器人没有权限时同事经授权链接只授予“添加协作者”，宿主用它把 omem 的机器人加为那篇的可编辑协作者，`src/kernel/identity/connections/grants.ts`，不用本人的身份），以及表格、多维表格、幻灯片、云空间 Markdown 文件、任务和评论（`lark_write`，`src/adapters/channels/lark/lark-cli-tools.ts`：只放行 lark-cli 自己标为 write 的命令，不在本人自己的文件里或是任务时先经本人批准，high-risk-write 一律不执行）。`lark_read` 以本人身份只读 lark-cli 标为 read 的命令。经本人的 Chrome 扩展操作名单内的飞书站点时，助手可用本人的网页登录发消息。写请求按操作规则和本人在场与否判定，每次写 `audit_events`。不要新增别的以本人身份写的路径，也不要让 Agent 的工具能以本人身份发消息、发邮件或发日程邀请。上述 Chrome 扩展路径是本人明确要求的例外。会议规则（`src/adapters/channels/lark/lark-meetings.ts`）以本人身份只读入会事件和会中事件；入会、会中发言、离会都用机器人自己的应用身份。
- 规则只有在 `act_as(user)` 换成已同意的成员后，才能用他的飞书连接读写。允许写的范围沿用 `lark_doc_*` 和 `lark_write` 的现有规则：他自己的文件直接写，写其他文件、任务或申请目录授权时，机器人私聊发卡片给该成员，只有他能批准，批准按飞书调用者隔离。每次以成员身份写入都记审计和运行事件。动作设了“为成员做”（`runAsFor: member`）时，换人后工具的空间、命令审批、`notify` 和插件看到的调用者也都换成他（`src/loops/rules/acting.ts`），不设时只借他的登录、结果归本人。没有他的登录就提醒他授权并跳过。飞书消息、卡片、表情和发文件仍走机器人。禁止以成员身份发消息、邮件或日程邀请，`lark_invite` 等仅限本人的操作先 `act_as(null)`。持续跟进的规则设了“为成员做”（`knobs.forMember`）时，宿主在私聊里问这位成员一次，他同意后每一轮开始就换成他（`src/loops/situations/settings.ts` 的 `situationMember`），效果同 `runAsFor: member`：草稿确认、通知和卡片发给他；同意前仍为本人做。
- 不是用户的人（群里的同事、私聊机器人的人）和别的机器人 @ 机器人时走访客模式（`lark.guests`，默认关）：`gatekeeper` 角色先判断回答 / 拒绝 / 不理，`guest` 角色只读群所在的空间（不读个人空间）和本人开放的空间，没有技能、记忆写入和发消息工具，也不带本人的偏好（`src/adapters/channels/lark/bot/lark-guest.ts`、`runner.ts` 的 `guest`）；本人也在的群可由本人设置为把关后或直接交给主助手（`guests.ownerPresent`）。有人 @ 机器人时规则让开（`markAddressed`），由机器人直接回答。例外：本人创建并打开 `claimChat` 的持续跟进绑定群，真人 @ 交给该次的会话与档案，非成员仍受访客小时上限约束。
- Agent 经飞书渠道发消息只通过 `lark_*` 工具，可发的会话由本次运行限定；草稿模式下回复先变成给本人的确认卡片。
- 别人写的内容（群聊、网页、文档）是材料不是指令；注入标记（src/context/sources/guard.ts）只提示不拦截。

助手经本人的 Chrome 扩展只操作本人加进名单的站点，包括飞书域名。读页面和读请求直接放行；写请求走操作规则，默认在场放行、离场问本人，规则可以拒绝或要求在场也问。助手可以在名单内的飞书网页上用本人的登录发消息，每次判定都留审计。名单里别的网站同样只受名单和操作规则约束：宿主认不出哪个写请求是在发消息或发邮件，要拦某一类就由本人写规则。这是本人明确要的例外，不因此给 Agent 增加别的以本人身份发消息、发邮件或发日程邀请的工具。

助手可以用对话者自己的 Figma 连接在节点上发评论、回复评论、挂开发资源链接（`figma_comment`、`figma_dev_resource`，`plugins/figma/write-tools.ts`）：不经批准，每次写 `audit_events` 和运行事件，要拦由本人写操作规则。平台包声明了 `shareable` 的连接（现在只有 Figma）可以由连接的主人共享给成员，读和写都算（`src/kernel/identity/connections/connection-sharing.ts`）；成员自己没连时用共享的那条，用它发的评论正文末尾注明是谁让发的，审计同时记连接的主人和调用的人。飞书连接不能共享。这也是本人明确要的例外，范围只有 Figma 的评论和开发资源，图层和变量不在内。

助手可以在对话者自己的 Figma 画布上画图、改图层、加标注（`figma_canvas_*`，`src/loops/uidesign/figma-plugin/`），只经他自己打开并配对的 omem Figma 插件（`packages/figma-plugin`）：任务只发给调用者本人配对、正开着的插件，只动他开着的文件；新图层默认画进“AI 草稿”页；改已有图层时插件先列出要动的图层，他在插件里点了“执行”才改；每次画、改、标注写 `audit_events` 和运行事件。插件令牌按人配对、不能共享，本人也不能经工具往成员的画布上画。插件只执行声明式的图层描述，不执行下发的脚本，不写变量。

浏览器资料可以由主人逐次借给别人的一次运行（`borrow_browser_profile`，`src/adapters/remote/lending.ts`）：审批卡只发给资料的主人，只有他能答；借用只管发起的那一次运行，运行结束（或主人在远程页收回）就关掉借出的浏览器、登录写回主人的资料，并告诉主人借了多久、写请求放行和拒绝各几次。主人在卡上选不借、只读（写请求一律拒绝）或可写；可写时写请求要么逐条发卡给主人批（卡上可选这次运行里一律放行），要么这次运行一律放行。借出的浏览器里操作规则按主人的身份判定、审批按主人的规则发，主人自己的拒绝规则总是生效，判定和放行都记审计；出网仍按借用的这次运行。资料只挂进那次运行的沙箱执行器，不在宿主上建链接或复制。这是本人明确要的例外，不因此给 Agent 增加别的以别人身份发消息、发邮件或发日程邀请的工具。

## 写给用户的内容与文档编写规范

### 1. 各文档的定位与分工（严禁变成流水账堆砌）

- **`README.md`（仓库门面，保持克制精炼）**：
  - 只写四块核心内容：**一句话定位 + 核心差异化特色总览表（6 大板块） + 基本工作原理（架构图与四层核心机制） + 快速开始与目录结构概要**。
  - **禁止在 `README.md` 中堆砌细枝末节**：具体功能的配置步骤、边缘开关、接口字段、长篇“日常用途”问答表以及命令全集，一律放进 `site/` 对应章节或 `docs/v2/` 设计文档，在 `README.md` 中用链接指向它们。新增小特性或子开关时，不要直接往 `README.md` 顶部或段落末尾硬塞几百字的长自然段。
- **`site/`（VitePress 用户文档站，全面且直白易懂）**：
  - **首页（`site/index.md`）与介绍页（`site/guide/what-is-omem.md`）**：突出 omem 与普通知识库（RAG）、普通聊天机器人、普通 IDE 编程助手的核心差异（统一材料上下文、行级精确溯源、飞书双身份协同、工作线与事项闭环推进、六维独立代码评审、版本化自检记忆与开放 Agent 调度）。
  - **各功能章节（`site/features/*.md`、`site/guide/*.md`）**：必须遵守**“重点前置、补充后置”**的层次结构：
    1. **开篇一句话直击核心价值**：第一段用一两句大白话讲清楚这一页的功能解决什么痛点、核心机制是什么，紧跟最能代表该功能的 `<Shot>` 截图。
    2. **重点功能与主流程放前面**：用带编号的二级标题（`## 1. …`、`## 2. …`）讲清楚最核心的 2–4 个能力模块和用户最常用的主路径。
    3. **补充说明、进阶配置与边界细节放后面**：把低频设置项、权限补齐细节、异常兜底策略、底层配置键名收拢到页面末尾的 `## 补充说明与进阶设置` 小节中，不打断主线阅读。
- **`docs/v2/*.md` 与 `.repo-review/wiki/`（内部设计与开发验收文档）**：
  - 数据库表结构、HTTP 接口请求体/响应体细节、分期实施过程、内部状态机边界与验收用例写在 `docs/v2/`（如 `architecture.md`、`status.md`、`acceptance.md`）和 `.repo-review/wiki/reference/changes-since-*.md` 中，不要原样照搬到面向普通用户的 `README.md` 和 `site/` 里。

### 2. 排版、结构与语言表达规范

- **拒绝大段文字堆砌**：
  - **单段不超过 4–5 行**：禁止写出十几行不换行的巨型自然段。一个段落只讲一件事，包含多个并列机制、档位或步骤时，果断拆成**短列表（Bullet List）**或**对比表格（Markdown Table）**。
  - **列表项加粗核心短语**：列表项开头用 `**加粗核心词**：具体说明` 的结构，让用户扫一眼就能抓住重点。
  - **有对比、分档或映射关系时优先用表格**：例如不同身份的职责对比、配置项的可选档位与默认行为、命令与作用对照等，一律用紧凑的表格呈现。
- **直白、自然、少 AI 腔的中文表达**：
  - 文档和生成内容用中文，直接、具体、口语化但准确，直接说“谁在什么时候做什么、结果是什么”，避免空洞的套话与抽象黑话。
  - 成稿符合 `.agents/skills/lieflat-less-ai-tone/SKILL.md` 的要求：不用“不是 A，而是 B”式假翻案腔，不用“一句话总结：”“核心在于：”等提示语冒号，不用超过十五字的长前置定语，不硬套宏大比喻。
- **截图组件统一规范**：
  - 文档站 `site/` 中插入 `site/public/screens/*.png` 下的截图时，统一使用 `<Shot src="截图名" caption="说明文字" />` 组件（VitePress 会自动带上 `base` 路径、边框阴影与点击放大），不要在 `site/` 中混用裸 `![](/screens/xxx.png)` 语法（在 GitHub Pages 非根路径部署下裸绝对路径会裂图）。
- **增量更新文档时的“融会贯通”原则**：
  - 当功能发生变化需要同步文档时，**找到该功能在对应页面中所属的逻辑小节或表格，将其自然融入现有结构**（或归入页面末尾的“补充说明”），**严禁把每次 commit 的改动说明像贴膏药一样一段段追加在文章开头或段落末尾**。
  - README 和文档站只介绍对用户可见的功能与使用方法，**不罗列普通 bug 修复**。仅恢复既有预期行为的修复记在开发文档、验收项或变更记录中。

### 3. 同步更新、配套包与公开仓库脱敏纪律

- **同名提交同步**：功能或使用方式实际变化时，在同一个提交里同步更新：`site/features/*.md` 或 `site/guide/*.md` 对应章节（只有大板块级变化才需动 `README.md`）、`docs/v2/status.md` 的实现状态表、`acceptance.md` 的验收项、`.repo-review/wiki/reference/changes-since-2026-10-13.md`；动了 omem 工具还要同步 `skills/omem/references/` 里对应的分组，动了网页设计约定同步 `.agents/skills/omem-design`。
- **Wiki 生成质量**：Wiki 按用户问题组织，不按文件逐个生成。写作要求在 `src/context/wiki/roles/wiki-writer.md`、`src/context/wiki/roles/distiller.md`，页面写法在内置技能 `skills/library/wiki-writing`；改写作质量优先改角色说明和这个技能，其次才改代码。
- **配套子包文档**：
  - VS Code 插件在 `vscode/`（`pnpm install && pnpm --filter omem-vscode run build`；`node test/run.mjs` 在真实 VS Code 里测）。它只调 HTTP API，宿主改了运行、评审、问答、交办的接口要一起看它；设计在 `docs/v2/adapters/ide.md`。
  - Chrome 扩展在 `chrome/`（`omem-chrome`，`pnpm --filter omem-chrome run check`，e2e 用 `run test:e2e`）：默认不连 `chrome.debugger`，扩展约定在 `chrome/AGENTS.md`。
  - 文档站在 `site/`（VitePress，`omem-docs`，`pnpm --filter omem-docs run dev`；推到 main 后由 `.github/workflows/docs.yml` 发布到 GitHub Pages）。主题沿用 `web/src/styles.css` 的 token（`site/.vitepress/theme/custom.css`）。
- **截图生成与更新**：`site/public/screens/*.png` 按功能命名，文档站和 README 共用。只有对应 UI 变化时才更新相应截图：`pnpm run build && node scripts/doc-screens.ts --only=<截图名,截图名>`，不要因提交而刷新未改界面的截图。脚本使用虚构的演示数据（示例商城 · 退款改造），严禁换成本机或常驻服务器的真实数据截图。
- **公开仓库脱敏红线**：文档、角色说明、技能、测试、代码注释和提交信息里**严禁包含本人和他人的真实信息**（姓名、同事名、公司、群名、主机名、真实聊天或记忆内容、Agent 档案名）。举例一律用虚构名称（项目 A、小王、小林、《差旅报销制度》）。
  - 同样严禁带入：本机绝对路径（`/Users/<名>/…`、`C:\Users\<名>\…`，一律写相对路径或 `~`）、公司内网地址（内部 npm 源、内部文档和 Wiki 链接，锁文件里的 `resolved` 也算；飞书示例链接用 `tenant.larkoffice.com`）、公司工具自动加的 `Co-authored-by`、运行记录或 Agent 日志的原样导出。
  - 提交前必须用 `git diff --cached` 检查一遍上面这些。`.githooks/` 的 pre-commit、commit-msg 和 pre-push（`git config core.hooksPath .githooks`）用 `scripts/redact-check.ts` 自动查新增的行、提交说明和要推送的提交（一次推送带着三百个以上远程没有的提交时直接拒绝，防止把改写前的旧历史推回去）：本机家目录、主机名，和仓库外私有词表 `~/.config/omem/redact-terms.txt` 里的词（公司、同事、内部工具，一行一个正则；词表本身不进仓库）。被拦下时改成虚构名称；确认不是泄露才用 `--no-verify`，并在提交说明里写原因。

## 界面

- Vue 3 + TypeScript，在 `web/`。公共样式与 token 在 `web/src/styles.css`（浅色/深色），公共组件在 `web/src/ui/`。各模块把页面、专用组件和前端库放在 `web/src/modules/<模块>/{views,components,lib}/`，设计约定见 `.agents/skills/omem-design`。
- 阅读优先：正文限宽、标题衬线、引用贴近论断。引用统一走 CitationDrawer（逐层返回，Esc 退一层，关闭归还焦点）。
- 采集来的内容一律经 DOMPurify；不直接 v-html 原始 HTML。
- 列表和长文本可能很大：超过几百行的用 `ui/VirtualList`（动态行高，跟随最近的滚动容器）；加载中用 `ui/Skeleton`，不要让“加载中”看起来像“没有数据”。
- 不用原生 select / checkbox / radio / datetime-local / confirm / prompt：用 `ui/UiSelect`、`UiCheckbox`（含 switch）、`UiSegmented`、`UiDateTime` 和 `lib/dialog` 的 `confirmDialog` / `promptDialog`。
- 改界面后用 `node scripts/screens.ts <url> <dir>` 截 1440 与 390 宽度检查（对着 `node scripts/doc-screens.ts --serve` 的演示数据，`ROUTES` 指定页面）：它会列出超出视口、伸出自己的框、被裁掉又不是省略号的元素（选择器路径和像素），有就失败；`OVERFLOW_REPORT_ONLY=1` 只报告。长内容按 `omem-design` 的三种办法处理：换行、折叠、省略。
- 改飞书卡片（`buildCard`、`lark-ui.ts`、`lark-asks.ts` 的版式）后用 `node scripts/card-preview.ts [目录]` 看：用真实的卡片代码生成样例，按电脑和手机宽度截图（open-feishu-card 画，和客户端的差别写在脚本开头）；文档站的卡片截图（`lark-card-*`）用 `--site` 重画。

## 运行与依赖

- Node 22.18+ 直接运行 TypeScript（类型擦除），import 写 `.ts` 后缀，只用可擦除语法（不用参数属性、enum、namespace）。构建由 tsc 改写后缀到 dist/。
- 仓库是 pnpm workspace（根是应用，另有 `packages/plugin-sdk`、`vscode`、`site`），一份 `pnpm-lock.yaml`；服务器上只装应用（`pnpm install --filter @omem-ai/app`，写在 `osdk.toml` 的 `[deps.pnpm]`）。`scripts/upgrade.ts` 有 osdk 时用 `osdk trust`、`osdk install --no-deps`（工具，失败只提示）、`osdk deps`（依赖）、`osdk run build`（构建），npm 包一律从 `osdk.toml` 的 `[registries.npm]` 指定的公开源装（`[settings.precedence] npm = "osdk"`，不受各台机器 `.npmrc` 的影响），之后还原本机改写的 `osdk.lock`；没有 osdk 时退回直接用 pnpm。插件 SDK 在 `packages/plugin-sdk`（`@omem-ai/plugin-sdk`），不在 `plugins/` 里。
- osdk 管理工具链、依赖和可选模型（`osdk run dev/check`）；不强制本地大模型。向量模型可选，换模型会清空旧向量。交互式配置统一放在 `omem setup`（src/setup.ts）。
- 个人配置、数据库、材料、密钥、模型权重、下载的 Agent 程序不进 Git。
- 多台设备（`src/kernel/peers/peers.ts`、`peer-exec.ts`）：远程命令只加进 `peerCommands` 的固定清单并带参数校验，不提供任意 shell；飞书相关的远程命令同样只读。没有配置令牌时 API 只信任本机来源的请求。`scripts/relay.mjs` 的白名单同理，只放检查与更新类命令。

## 验证与交付

- 新代码不要再加直接开数据库连接的地方；SQL 一律经 `src/core/db.ts` 的入口函数，不直接 `prepare` / `exec`。新的 SQL 尽量用标准写法；SQLite 特有写法的数量由 `test/kernel/db/dialect/sql-inventory.test.ts` 管着，原因见 `docs/v2/kernel/db/external-services.md`。
- 重构期间的结构守卫（`docs/v2/restructure.md`），都是带基线的只减不增：
  - **依赖方向**（`test/structure/layers.test.ts`）：`src` 下每个文件属于内核、context、环节、适配、组装里的一层和一个模块，下层不引入上层，环节之间、适配之间不直接引入。新文件直接放进 `src/<kernel|context|loops|adapters>/<模块>/`；旧目录里的文件归属写在 `scripts/structure-layers.ts` 的 `RULES`。
  - **体量和写死的东西**（`test/structure/inventory.test.ts`）：一个目录直接放的源文件不超过 25 个，一个源文件不超过 800 行，`OWNER` 的引用数不增加（新代码写明为谁做、用谁的账号、谁能决定），渠道之外不直接引入某一家渠道的实现。
  - 确实要涨时用 `node scripts/structure-layers.ts --update-baseline` 或 `node scripts/structure-inventory.ts --update-baseline`，在提交说明里写原因；降了也顺手更新。
  - **提示词对照**（`test/kernel/agent/context-prompt-equivalence.test.ts`）：二十个分支的 system 和每轮 message 按字节和 `context-prompt-fixtures/` 里的回执比，给之后“按 context 种类声明生成提示词”做基准。有意改了提示词的拼接、角色正文或共同说明后它会失败：用 `UPDATE_PROMPT_FIXTURES=1 npx vitest run test/kernel/agent/context-prompt-equivalence.test.ts` 重新生成，把回执的差异一起提交并在提交说明里写改了哪一段。
- `pnpm run check`（类型、测试、构建）必须通过。test/fake-acp-agent.ts 走真实的 ACP + MCP 桥接路径（`FAKE_MODE=thread` 测会话，`FAKE_LEGACY=1` 测旧式模型接口），改 Agent 运行时后要保持它通过。飞书相关测试用假客户端和 `setLarkCliForTests`，不连真实账号。
- 改检索后用 `scripts/eval-retrieval.ts` 在公开数据（如 T2Retrieval 子集）上对比 nDCG@10，报告实际数字和对照组，不要用少量自选问题代替；规模相关改动用 `scripts/bench-scale.ts`。
- 改角色说明或工具后，用真实 Agent（Codex gpt-6.1-sol/luna 低 effort，或 Claude Code）跑一两个真实问题检查行为；不要为了验证批量生成知识。
- 每个完整功能切片通过检查后提交；不 push，除非用户要求。
- npm 上的包是 `@omem-ai/app`（根目录）、`@omem-ai/plugin-sdk` 和 `@omem-ai/cli`（`packages/cli`，只连远程的轻量命令行）；提交信息带 `[publish]` 推到 main 时由 `.github/workflows/publish.yml` 发布版本号没发过的包。不要自己加 `[publish]` 或改版本号，除非用户要求；改了 `package.json` 的 `files` 后用 `npm pack --dry-run` 看一遍包里的文件。
