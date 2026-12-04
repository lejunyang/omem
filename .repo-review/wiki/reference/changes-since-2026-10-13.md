---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-12-04
---

## 编码排队太久时换模型接着做，别的后端上的同名模型算同一档（2026-12-04）

- **来由**：一轮编码指定 traex · example-model-a · high，排队第 190 位等了 300 秒，换后端链里没有别的，这一轮停下，提示“不会降档去用更弱的模型”。档位组里 traex 的成员没写模型（落到 profile 默认的 example-model-a），example-model-a 不在任何档位，`codingCandidateFloor` 的最低档是 -1，除了原模型什么都不算“确认不低于”；档位以下的候选（`spare`）又只在额度用完时放进链。
- **同名模型**：`code-recovery.ts` 的 `sameModel` 在后端不同时按模型名比（小写，去掉空格、下划线、连字符），`codingTierRank` 和 `codingCandidateFloor` 都用它。“GPT 6.1 Sol”和“example-model-a”同档；Codex 上的 example-model-a 接得住 TraeX 上的 example-model-a，不算降档。
- **排队太久也换**：`runner.ts` 链里最后一个因 `isRetryableAgentError`（排队、限流）离开时，`codeOnQuota = switch` 同样 `takeSpare("busy")`；`failover.belowFloor` 从布尔改成 `"quota" | "busy"`，`code.ts` 据此让 `noteCodeSwitched` 写“AI 后端排不上，已换成 X 接着做”（`busy:switched` 一组）。`wait` / `stop` 时排队太久仍停下，`why("busy")` 按设置说明。
- 设置项标签改为“编码时 AI 额度用完或排不上”，各档提示写明排队时的做法。
- 测试：`test/code-quota-resume.test.ts` 加两例；`test/queue-policy.test.ts` 的 cheap 假后端改用自己的模型名（原来与 standard 里的 shallow 同名 m1，现在会被认成同一模型）。

## 飞书里转个不停的思考气泡、编码卡片和进度卡片的写法（2026-12-04）

- **来由**：一个群里出现几个一直显示“Working”的思考气泡；一次只读分支评审的卡片标题是“编码交办”，被当成直接改代码；多 Agent 工作话题里的“进度 ·”卡片写着“第 6 轮 assistant：失败”。
- **撤回的气泡**：一轮以 `stay_quiet` 结束时 `lark-cot.ts` 只 DELETE 消息，飞书仍把没结束的气泡显示成进行中。现在先 `message_cot/complete`（reason error）再撤回。
- **重启留下的气泡**：气泡状态只在内存里，重启后没人结束它（12-03 有 15 个）。已发出未结束的记在 `kv.lark_cot_open`（`rememberOpen` / `forgetOpen`），`lark-bot.ts` 启动时 `closeStaleBubbles` 逐个 complete。
- **交办后的主助手一轮**：`lark-agent-cot.ts` 对 `handoff.kind = code-tasks` 的 ask（编码 Agent 有提问、修改项等助手处理）和唤醒一样 `defer`，结束有话说才整段发；气泡标题分别写“回答编码 Agent 的提问”“处理编码交办里的修改项”“看编码交办的结果”。
- **编码卡片**（`lark-code-progress.ts` 的 `snapshot`）：标题 `编码 · <根运行标题>` / `分支评审 · …`；首行粗体状态，推送、应用、放弃后用 `landedText`（读根运行的 `appliedAt`、`pushed`、`discardedAt`、`settled`），`checkpointOf` 带上它，ROWS 多查 `landed`，推送后卡片会更新（以前停在“完成，等你确认推送”）；`checkLines` 改成一行“检查通过，用时… · 改了 N 个文件，+x −y”，命令不再贴出；运行 id 和“最多自动推进到第 N 轮”去掉，页脚是网页链接和交办标识（找回丢失卡片靠它）；别人分支的评审结束写“评审完成：意见给作者”，不出“编码说明”，评审结论译成中文。
- **多 Agent 进度卡**（`lark-work-progress.ts`）：各次分派按任务首行列出（`assistant` 不再显示），状态分完成、已停、被服务重启打断、失败；最后一次因重启失败时不说“主助手的说明在下面”。
- **编码助手停在“是否按这个规划执行”**：12-03 一个助手只写了计划就结束，0 个提交，T14、T20 拖到下一轮（多花约 40 分钟）。`code-helpers.ts` 的 `runHelper` 留住会话（`persistSession`），自己的项还在 `coding` 时在同一会话再给最多两轮（每轮要有进展），结束后清理会话；`HELPER_BRIEF` 写明没人回答确认。
- **复看选到停用的后端**：`reviewPickAllowed` 现在排除 `excluded` 的后端（本人停用、额度用完等）。12-03 两次复看都因为记下的 codex（已停用）报“模型不在检测结果中”没做成。
- 测试：`test/lark-cot.test.ts`、`test/lark-code-progress.test.ts`、`test/code-loop.test.ts`（`FAKE_HELPER_ASKS`）。

## 命令失败的原因：从证实过的报告里学，攒够了提议改插件的规则（2026-12-04）

- 新模块 `src/agents/command-learning.ts`，三张新表：`command_trouble_reports`（待证实，一天）、`learned_command_troubles`（例子，`unique(plugin, program, kind, pattern)`，带 hits / misses / disabled / covered_at / proposal_id）、`command_trouble_proposals`。
- 记：`reportCredentialTrouble` 在插件没意见时、`hostLogin` 对没登录 / 过期，调 `rememberReport`；关键输出取 `why` 里原样出现在输出中的片段（`decisiveExcerpt`），`normalizeOutput` 把链接、数字、hex id、UUID、带数字或路径符号的引号值换成占位；去掉占位和通用词后不到 12 个字（汉字算 2）的不记。
- 证实：`credentialOutcome` 成功时 `commandSucceeded`（没权限：另一份登录，或同一份登录十分钟后；没登录 / 过期：同一份登录可用、隔一分钟以上）；失败时 `commandFailedElsewhere` 作废别的登录同样失败的没权限报告。不归插件的命令由垫片在 `watchOk` 时连成功也上报（`/api/command-gate` 回 `watchOk`，`commandFailed` 改成 async，退出码 0 只用来证实）。访客的运行（`runs.kind = 'guest'`）不算。
- 用：`credentialOutcome` 在插件 `outcome` 没意见后、声明的 outcomes 前 `learnedTrouble`（只看退出码非 0）；`commandFailed` 失败时也查，命中走 `hostLogin(..., learned)`。命中写运行事件“按学到的例子认出：…”，`[omem]` 一行告诉 Agent 不用报告，申请链接按 `apply_prefix` 取新输出里的。学到的没权限三十分钟内在别的登录上也认出两次 → 停用。
- 本人：`GET /api/command-troubles/learned?plugin=|host=1`、`DELETE /api/command-troubles/learned/:id`（owner）；网页 `LearnedTroubles.vue` 放在插件卡片详情和 设置 → 安全（`?card=learned-troubles`）。删除是墓碑，一天后新证据才能重学。
- 提议：同一插件三个以上没停用、插件代码还认不出、没被提议过的例子 → 一个 ask（`command-trouble-learned`）；插件目录在不是数据目录的 Git 仓库里时同意就 `queueCodeWork`（没有对应空间时建 `plugin-<id>` 仓库空间），否则回答里给例子的文字。
- 测试：`test/command-learning.test.ts`，`test/command-trouble.test.ts` 加一例。

## 工具出错进服务状态提醒，参数名写错时给出正确名字（2026-12-04）

- **来由**：TraeX 自己的记忆里攒了一批“omem 工具的坑”。查运行记录：`stay_quiet` 报 SQLite 错 73 次（已另修），`read_run` 同样的错 46 次（11-25 至 11-28，之后没再出现），`lark_read` 带 `--help` 报 `Unexpected token` 43 次。这些错都只回给了 Agent，本人一次也没收到。
- **工具出错**：`runTool` 的 catch 用 `isHostBug`（`src/core/tool-bugs.ts`）认出宿主自己的异常（非 `HttpError` 的 TypeError、RangeError、ReferenceError、SyntaxError、SQLite 错误），按工具记 `omem.health.tools`，调用栈每种每小时写一次错误日志；`health.ts` 的 `judgeTools` 每分钟看最近一小时，同一种 3 次起发“omem 的工具在出错”（提醒类型 `tool`）。
- **参数名**：`src/agents/tool-args.ts`。`callToolNow` 先比对工具 schema 的参数名：写错且认得出本意（规范化后相同、互相包含，或长名字拼写差一两个字母）就拒绝并给出正确名字；认不出的照常执行，结果末尾说明忽略了哪个。zod 默认的英文报错改成中文（缺少必填参数、太长最多几个字、只能是哪几个值）；工具自己写的报错不动。调用不存在的工具时给出名字相近的那个。
- **read_item**：没有进行中的流程时，`flow` 原来带上所有适用流程的完整定义（一件事项 19KB 里占 6.7KB），现在只列 id 和名字，详情用 `list_flows(item)`。
- **lark_read**：带 `--help` / `-h` 时按指南处理，原样返回帮助文本。它自己的报错本来就叫 Agent 用 `--help` 看命令，以前这一步必定失败。
- **命令执行器**：“沙箱命令执行结束”事件加 `stdoutHead`（标准输出前 200 字节）。有一次成员登录下 `acme-cli … | jq` 失败，标准输出开头不是 JSON，但运行记录里没留下开头，看不到是什么。
- 测试：`test/tool-args.test.ts`。

## 持续跟进的一轮用 stay_quiet 不再报 SQLite 错（2026-12-04）

- **现象**：11-21 到 12-03 有 73 次 `stay_quiet` 失败，报 “Provided value cannot be bound to SQLite parameter 1”，Agent 只好留一句话收尾，或者改报规则失败。
- **原因**：`noteQuiet`（`src/channels/watch-trial.ts`）把这一轮的消息存成“看过不回”的样例时，持续跟进的会话没有绑群，唤醒消息又是宿主写的（speaker 为“持续跟进”，没有 chatId），群 id 是 undefined，查群名时传给 SQLite 就抛错。
- **改法**：只把群里真人的消息（带 externalId）算作样例；找不到群就不记。测试：`test/watch-trial.test.ts`。

## omem 启动的 TraeX、Claude Code 不再用它们自带的记忆（2026-12-04）

- **现象**：TraeX 的 `memories` 默认开着，omem 交给它的运行在本人的 `~/.trae/cli/memories` 攒了几十组任务记忆（含成员个人空间和各个群的事），每轮先查它自己的 `MEMORY.md` 再用 omem 的工具；同一台机器上为不同的人、不同空间跑的运行读同一份。Claude Code 的自动记忆按工作目录各存一份，也不分人。
- **改法**：目录条目新增 `ownMemoryOff`（`src/agents/catalog.ts`），启动时加上：TraeX `-c features.memories=false`，Claude Code `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`。ACP 的 `openAcpOnce`、`withAcpConnection` 和命令行兜底的 `codexArgs`、`runCli` 都经 `ownMemoryOff(profile)`，按 `entryForProfile` 找条目，所以 `traex-cli`、`claude-cli` 和成员账号的运行也关；档案自己的 env 能覆盖。Codex 默认关，不设。
- **已有内容**：TraeX 记忆里本人纠正过、omem 还没有的几条偏好已写进 omem 记忆（带原话的 `msg:` 来源）；原文件不删。
- 测试：`test/catalog.test.ts`、`test/cli-args.test.ts`。

## 命令失败的原因：扩到所有经 omem 运行的命令，凭据插件可以用代码判断（2026-12-04）

- `report_command_trouble` 的 `kind` 增加 `sandbox`（`target` 写路径 / 网络地址 / 程序，路径带 `access`）和 `missing_tool`；`[omem]` 提示改成通用的一行，每轮每个程序一次（`command-record.ts` 的 `failureHint`）。
- 执行记录移到 `src/agents/command-record.ts`，多记 cwd、是否在沙箱、归哪个插件；不归凭据插件、被垫片接管的命令失败时由垫片 `POST /api/command-gate/failed` 上报（门控决定里的 `watch`，只在这一轮有这个工具时接管输出）。omem 没看到的执行，报登录或权限问题时回答“omem 没看到这条命令的执行”。
- 分流在 `src/agents/command-trouble.ts`：凭据命令照旧（`credential-report.ts`）；本人的 lark-cli 走 `ownerLoginGone()` 重发授权；其他登录、权限问题记成运行问题（`run-trouble.ts` 新增 `login` / `denied` / `missing-tool`）；沙箱按本轮计划回答（`src/agents/sandbox-access.ts` 的 `sandboxView` / `pathAccess`），本人沙箱里 HOME 内的只读路径和被默认出网策略拒绝的主机问本人（ask handler `command-trouble-setting`，写 `agents.ownSandbox.writable` 或追加一条 `egress-allow/<主机>` 规则）；`missing_tool` 查本轮 PATH。
- 凭据命令新增可选 `outcome(call, ctx)`：每次执行结束和 Agent 报告（`call.reported`）时调用，3 秒、出错算没意见；和 `outcomes` 都有答案时以它为准，对报告说 `failed` / `ok` 时宿主不按报告处理。插件工具的 ctx 多 `credential(id)`。示例 acmeauth 改用 `outcome` 并带一个演示工具。
- 工具只给 omem 看得到命令的运行：有凭据命令、启用的命令规则、受保护命令、账号沙箱或本人沙箱打开（`runner.ts`）。

## 命令失败的原因由 Agent 判断，插件认不出的没权限、没登录也能处理（2026-12-03）

- 新工具 `report_command_trouble`（新分组 `commands`，说明页 `skills/omem/references/commands.md`）：凭据插件的命令失败、插件 outcomes 和通用拒绝检查都没认出原因时，交回的输出带一行 `[omem]` 提示，Agent 读输出后报告没登录 / 过期 / 没权限，可带输出里的申请链接。
- 宿主只核对事实：`credentialOutcome` 每次结束时按运行在内存里记最近 8 条执行（持有人、参数哈希、退出码、输出末尾，半小时）；报告必须对上一条失败、未被插件认出、未报告过的执行，申请链接必须原样在输出里。
- 之后复用原路径（`credential-execution.ts` `reportedFailure`）：`credentialOutcome` 新增 `verdict` 参数；成员只读命令按兜底（`fallbackExecution` 新增 `prior`，不再用他的登录重跑）或借用（`retryDenied`）马上重查，结果放进工具返回；写命令沿用“原样再跑请本人批准”；别人登录的输出只接受 `denied`。
- 插件 outcomes 改为可选的快路径，`docs/v2/credentials.md` 的“命令结果识别”已改写；`run-trouble.ts` 给本人的“插件没认出这是没权限”提醒改了说明。
- 测试：`test/credential-report.test.ts`。

## 飞书登录的“文档与知识库”含读评论，“让助手写文档”含写评论（2026-12-03）

- **现象**：成员授权了「文档与知识库」，让助手“看一下评论”时仍被拦下，收到一个只申请 `docs:document.comment:read` 的授权链接；发评论、回复评论也要再补一次授权。
- **改法**：`src/auth/features.ts` 的 `docs` 加 `docs:document.comment:read`，`doc-write` 加 `docs:document.comment:create` 和 `docs:document.comment:update`（lark-cli 的发评论、回复和解决评论各自认这两项；删除是高风险写，本来就不执行）。两项功能的 `requiredScopes` 固定为原来的权限，之前授权的连接仍算已授权，缺评论权限时照旧按需补。`larkCommandFeatures` 把除列出以外的评论命令算作写文档，还没连飞书的人跑这类命令时申请「让助手写文档」。应用后台已开通这几项用户权限（`/api/auth/lark/start` 的检查通过）。
- **机器人**：应用的机器人身份本来就有读评论和发评论权限，但只用来读 @ 它的评论（文档变化规则）；没有以机器人身份写评论的工具，写评论只走 `lark_write` 的本人身份。

## 成员账号的沙箱看得到本轮收到的附件（2026-12-03）

- **现象**：成员用自己的 TraeX 账号在群里 @ 机器人贴图提问，`lark_message_file` 把图片存成原件并复制到 `runs/<id>/scratch/files`，让 Agent 用图片工具打开；Agent 在沙箱里 `ls` 这个路径报不存在，只好用 `ask_user` 问图里写了什么。
- **原因**：本人的运行走 `own-sandbox.ts`，挂了本轮的 `runDir`；成员自己账号（含借用登录）的运行走 `sandbox.ts` 的 `sandboxCommand`，它遮住整个数据目录，只另挂 `OMEM_ARTIFACTS`，没有挂 scratch。
- **改法**：`runner.ts` 给按账号跑的运行传 `OMEM_RUN_DIR`（`runs/<id>/scratch`），`sandboxCommand` 启动前建好它并可写挂进沙箱；别的运行的目录仍看不到。测试 `test/member-run-dir.test.ts`。

## 命令审批合成一张群里的卡片（2026-12-03）

- **现象**：规则在群里处理“改员工号”这类申请时，助手自己发一张带批准按钮的卡片给值班的人，值班的人点了之后，执行写命令时命令拦截又给本人私聊发一张审批卡片。每条申请批两次，第一次批准宿主并不认：卡片和按钮是助手自己做的，点击没有绑定到具体命令。
- **改法**：新工具 `request_command_approval`（`src/agents/command-gate.ts` `requestCommandApproval`）。宿主逐条按命令规则核对，再在业务话题里发它自己的审批卡片，只有列出的 omem 成员点得了。一张卡片可列 1–5 条命令（`commands`，单条时仍可传 `command` / `args` / `cwd`）：有一条规则不允许就报错、整张不发，不用审批的不上卡片并在回执里列出，都不用就不发。卡片存在 ask 的 `context.pre.commands`，每条带程序名、参数 hash、目录（`null` 为不限）和自己的 `used` / `wrapperTurn` / `outcome`。执行时（`latestPre` 在运行链里找列了这条调用、还没用过的卡片，`usePreRequest`）：批准人就是规则要的审批人，直接放行；别的成员有这类命令的登录，用他的登录执行（`approvedExecution`），不再找本人；他没有登录，本人照旧收到卡片，卡片上写他已经批准。每条命令按下标单独预留和用掉（`usePreCommand`），一次批准每条只放行一次，没列上的命令不算，群里拒绝的命令被拒。旧卡片（没有 `commands`）按一条处理。
- **目录**：`cwd` 可以不写。脚本从目录 X 启动时子进程的 `process.cwd()` 也是 X，命令拦截看到的就是 X；但被卡片唤醒的那次运行不一定还在请求时的目录，所以由脚本执行的命令不绑目录，只绑程序名和参数。
- **角色和说明**：`roles/_common.md` 的“群里批命令”、`skills/omem/references/lark.md`。线上的规则说明要改成用这个工具（规则在数据目录里，不进仓库）。

## 只读命令没权限、没登录时也能借有权限的人的登录（2026-12-03）

- **现象**：成员或本人自己的登录查某个资源被拒（没权限），只会拿到申请链接；逐命令借用只在发起人完全没有登录时才会发生，三十天内已知无权的资源也一直在本地跑。发起人没登录时，借用和发登录链接二选一；已知有权的持有人登录过期了，也不会被问到。
- **改法**：`credential-execution.ts` 的 `lendExecution` 改成按 `denied` 和缺登录两种情形共用：候选由 `credential-access.ts` 的 `lendingHolders` 给出（已知有权、本人、最近使用，跳过发起人和已知无权的人，最多两位），缺权限时预检出借人、缺登录时预检发起人。成员的垫片在只读命令报 `denied` 时先扣住输出，`/api/credentials/outcome` 回 `retryDenied` 后经 `/api/command-gate` 带 `retryDenied` 重查一次，借到就换成借来的结果（`command-gate.ts`）；本人的输出照常交回并提示原样重跑，第二次命中无权记录直接借。缺登录时 `inviteMissingLogin` 与借用同时发起（本人也会收到登录链接）。`credential-confirm.ts` 的 `confirmCredential` 对登录不可用的持有人先发起他的登录，把官方链接放进确认卡，`credential-wait.ts` 的 `waitUntilCredentialReady` 等登录恢复，十分钟内两件都完成才执行；同一任务里拒绝过或正在等的不重复发卡。本人兜底的登录也被拒或登录失效时继续试下一位。

## 流程卡住时本人能直接选做法，卡片不再重复标题（2026-12-03）

- **现象**：一个流程阶段卡住，助手的 note 自带 **现在**、**做法**（三个选项）、**依据**，`waiting_on` 又写“你选一个做法：A / B / C”。卡片上“现在”“依据”各出现两次，“卡点”把三个选项又列一遍，“建议的做法”显示阶段定义里早已做完的原话；按钮只有固定的“让助手接着做 / 我已处理，继续 / 先不处理”，点“让助手接着做”重跑后助手又卡在同一个问题上，只有在文字框里写字才能把决定带过去。
- **改法**：`stage_report` 加 `choices`（只随 blocked，2–4 个，`label` ≤16 字，`detail`、最多一个 `recommended`），存在阶段的 `control.choices`，离开 blocked 时清掉（`src/flows/store.ts` `changeStage`）。卡住卡片的按钮换成这些做法加“我已处理，继续”“先不处理”，不给“让助手接着做”；“卡点”只写“选一个做法”和每个做法的一行说明（`src/flows/engine.ts` `blockerCard`、`blockerOptions`）。点做法由 `answerBlockerNow` 带“本人选了「…」：…”续这一段，记成本人的回答。`src/flows/stage-card.ts` 的 `distinctLabels` 让每个标签只出现一次：正文自带小标题时不套“现在”，和正文小标题撞名的宿主标签换说法（依据→原文与运行），生成和显示（飞书、网页、文本）都用。阶段定义的说明只在助手没写现状时显示为“建议的做法”。`answerText` 按字面匹配按钮名。角色说明和 `skills/omem/references/flows.md` 让助手要本人选做法时用 `choices`，不在 note 里列。

## 成员在群里提问时读得到被回复的消息和群里更早的消息；豆包的引用标记显示成链接（2026-12-03）

- **现象一**：同事在群里回复一条用户报障，再 @ 机器人“看下这个问题”，助手只看到“看下这个问题”这几个字。被回复的那条只在发问的是本人时才去取（`lark-bot.ts` 的 `fetchQuote`）。让它“翻群聊”，`lark_chat_history` 又报“本次任务不能访问空间 personal”：群记在本人的个人空间，成员的一轮读不了那个空间就整个拒绝。11-27 以来 9 次。
- **现象二**：本人的运行读一个机器人不在的群，飞书回 400（230002），SDK 抛出的只有“Request failed with status code 400”，今天 15 次，助手不知道原因。
- **现象三**：豆包 CLI 后端的回答把引用写成 `<RichMediaReference>["链接"]</RichMediaReference>`，原样进了群消息和通知卡片。
- **改法**：有人 @ 机器人（或私聊里的用户）回复某条消息时都取被回复的那条，放进这一轮的上下文。`lark_chat_history` 读这一轮所在的群时不再要求能读群记录所在的空间，读不了时返回不带行号的原话；读别的群仍要求。`readChatHistory`（`src/channels/lark-bot-history.ts`）从 SDK 的异常里取飞书自己的错误码，230002 说“机器人不在这个群里”，指向 `lark_read`。`src/core/agent-markup.ts` 把这个标签转成普通 Markdown 链接，在 `callTool`（所有工具参数）、`addMessage`（助手的回答）和 `notify` 三处统一处理，不按后端特判。

## 群里的图片和文件按群成员读，只存一份（2026-12-04）

- **现象**：成员在群里 @ 机器人、同一条里贴图（富文本消息），助手用 `lark_message_file` 读图总是报“附件尚未存为原件，本次运行不能在消息所在空间保存附件”（11-27 以来 11 次，全是成员的一轮）。12-03 的改法把附件另存进成员自己的个人空间，一天里散出 8 份，同群的其他人看不到，别人读时还会再存一份。
- **原因**：12-02 的“按飞书权限放开”只覆盖群聊记录（`lark:chat:<群>`），群里的附件存成原件后不在其中；`messageFile` 又把补存附件当成调用者往群所在空间写，要求运行能写那个空间。另外机器人收消息时只保存单独发的图片和文件，富文本里的图要等读的时候才下载。
- **改法**：
  - `src/channels/lark-message-files.ts`：附件一律存进群所在的空间（撤掉 12-03 的另存）。运行就在这个群里，或飞书成员名单里有它的用户（`reader`，按他能看的历史起点），就能补存；只读运行（`writable` 为空，跨设备任务板）仍只给已存的。`tools.ts` 的 `messageFileText` 读这份原件时认同一套条件，受限原件不放开。
  - `src/auth/chat-readers.ts` 的 `chatAttachments`：地址为 `lark:<群>/…` 的非聊天原件（归档到别处也算）和群聊记录一样按成员名单可读，只从某条消息起能看的人只给那之后消息里的。检索、`read_source`、网页原件页都经 `readerAccess` 生效。
  - `src/channels/lark-bot.ts` 的 `saveResource`：机器人收到保留记录的群里的富文本消息时，保存里面的图片，地址与 `lark_message_file` 相同（`lark:<群>/<消息>/<key>/<key>`），之后读时直接用这份。
  - 12-03 另存的 8 份里，6 份所在的群本来就归成员自己的空间，原地不动；另 2 份移回了群所在的空间（本人的个人空间）。
- 测试：`test/lark-message-files.test.ts`、`test/lark-answers.test.ts`。

## TraeX 已归档的会话不再被当成清理失败（2026-12-03）

- **现象**：TraeX 的清理记录有 77 条停在“会话归档命令退出码 1”，还有一批在重试。查下来一半已经在 `~/.trae/cli/archived_sessions` 里，另一半从没存下会话历史：第一次归档常因 5 秒时限被判超时、其实做完了，之后每次重试 `traex archive` 都说 “no rollout found for thread id …” 并以 1 退出；没跑过一轮的会话同样这么说。
- **改法**（`src/agents/session-archive.ts`）：归档命令的输出里说会话已不在（“no rollout found” 等）就算清理完成；时限放到 30 秒。输出只用来判断，不写进运行记录。
- **排队**：重新排队后 TraeX 的 88 条一直没动：恢复清理原来所有后端排成一队、一次一个，豆包 CLI 删一个要一两分钟，排在前面就把 TraeX 不到一秒的归档全挡住了。`recoverSessionCleanup`（`src/agents/session-cleanup.ts`）改成按后端各排一队、几队同时跑，每队仍一次一个、每轮最多 20 个。

## 豆包 CLI 的临时会话又能删掉了，没收尾的交办一周后放掉会话（2026-12-03）

- **现象**：豆包账号里 omem 留下的会话越积越多。清理记录里豆包 CLI 的待删会话几乎每次都失败在“会话清理超时”，重试 12 次后放弃。删除 ACP 会话要先把会话 ID 换成会话编号，这一步启动 `doubao acp serve`（光初始化约 25 秒）再翻 `session/list`，整体只有 30 秒。另有一批编码交办的会话一直标着保留：交办取消、失败或做完没人确认，会话就永远不放，各后端合计有几百个。
- **改法**：`deleteDoubaoCliSession`（`src/agents/doubao-cli.ts`）先读豆包登录目录 `db_storage.json` 里它自己记的 `acp:session:<ID>` → 会话编号（`localConversationOf`，成员的账号读他账号目录下的；2.38.2 写的值是 JSON 文本又编码了一层，要解两次，一轮结束几分钟后才写进去），查到就直接 `doubao delete`；查不到再走原来的查法，时限放到 150 秒（`findAcpSession` 加了时限参数，`src/agents/acp.ts`）。`releaseRetainedSessions`（`src/agents/session-cleanup.ts`）对没确认也没丢弃的交办，整条交办（各轮、评审、复看）一周没有新运行就放掉会话，之后再续轮会开新会话。

## 持续跟进的信号不再重复和刷屏，“有人找你”不再每分钟空等（2026-12-03）

- **现象**：持续跟进绑定的值班群里，同事 @ 机器人的消息机器人当场答了一遍，又作为规则信号在持续跟进的会话里开了一轮去查同一件事。群里闲聊时每条消息都建一个运行、再并进正在跑的一轮，40 分钟留下约 30 条“已取消”运行，那一轮被拉长到 19 分钟；每条信号还带一段“预查：消息不匹配它的条件，没有执行”。“有人找你”等整理时每分钟新建一个运行，6 小时 40 个运行里只有 7 个真正分诊。
- **信号**（`src/situations/instances.ts` `yieldsToGroupQuestion`）：真人 @ 机器人、机器人会当场回答或绑定群的提问路径接手的消息，持续跟进让开并记台账。采集先到时，`capturedRuleMessage`（`src/channels/lark-personal.ts`）用 `capturedBotMention`（`src/channels/lark-bots.ts`）认出 @ 的是不是自己的机器人、机器人会不会答。例行信号带 `situationRoutine`，不插进正在跑的一轮（`inbox.ts`、`steer.ts`），合批窗口按设置最多两分钟；本人发言和提问不等。`probeMaterial` 去掉没命中条件的预查。
- **有人找你**（`src/mentions/mentions.ts`）：等待改成 `ResumeRunAt` 带等待条件，同一个运行回到队列；整理运行结束、规则判断完（`rules-judged` 事件）、读群交给规则时由 `wakeWaitingMentions` 提前。截止从第一次等算起：读群 4 分钟、规则 8 分钟、整理 3 分钟。机器人收到 @ 本人的群消息时先标“规则在判断”，避免搜到的提醒抢在规则前面。

## 开网页和看板截图用这台机器上的 aad（2026-12-03）

- **现象**：规则交给自带浏览器和电脑操作工具的后端时，它用自己的工具开风神看板截图；这些工具跑在别的设备上，没有本人的登录，截图失败，周报停在一半。以前同一条规则用 desktop-control 技能在本机用 aad 截图，一直正常。
- **改法**（`roles/assistant.md` 新增“开网页、截图和操作桌面”，只给能在本机跑命令的运行）：开网页、截图、操作桌面都在本机命令行按 desktop-control 用 aad，不拿 Agent 自带的浏览器或电脑操作工具代替。

## 机器人收消息晚了会留下记录（2026-12-03）

- **现象**：常驻服务上有一段时间，群里 @ 机器人的消息都晚了约 5 分钟才开始处理，日志里什么也没有：飞书 SDK 的长连接只在 debug 级别记断线和重连，服务开的是 warn。
- **改法**（`src/channels/lark-bot.ts`）：长连接断开、重连（带断开了多少秒）、出错都写一行警告；收到的消息比发出时间晚 60 秒以上时，写一行“收到的消息晚了 N 秒”。只加记录，不改处理。

## 开发中的插件改了代码，服务又会自己重新加载（2026-12-03）

- **现象**：链接进来的插件改了 `src/` 里的代码，常驻服务没有重新加载，要重启才生效。`watchDirs` 最多看 400 个目录，原来按深度优先加：插件里排在 `src` 前面的 `skills/` 有两千多个子目录，400 个名额在它里面用完，`src` 一个监听都没有。轮询的后备（`treeStamp`，5000 个文件）也是同样的问题。
- **改法**（`src/plugins/links.ts`）：两处都改成一层一层地加，名额不够时丢掉的是最深的目录，顶层的代码目录总在。测试在 `test/plugin-dev.test.ts`。

## 成员的一轮正在跑时，本人说“用我的权限”当场生效（2026-12-03）

- **现象**：成员的一轮进行中，本人在群里补一句“用我的权限吧”，要等那一轮结束才开始一个本人自己的新轮次。原因是两处规则对不上：`isTurnAuthor` 把本人算作每一轮的发起人，所以前台不接本人的话；`mayJoinTurn` 又不让本人的话并进成员的轮次。替同事回答的一轮在开始 3 分钟内也是这样。
- **前台**（`src/agents/front-desk.ts` `frontWork`）：正在跑的一轮不是本人自己的，本人的话就先到前台。`use_owner_login` 也给成员的一轮用（`memberTurn`）：在那一轮的 `output.ownerLogin` 记下，写 `credentials.owner-login` 审计和运行事件。
- **命令**（`src/agents/credential-execution.ts` `ownerSaid`）：带 `ownerLogin` 的成员运行，只读命令不先试成员自己的登录，直接用本人的，不看兜底和出借开关，也不提醒成员授权；本人的登录没有权限时照旧把申请链接发给成员。写操作不变。共用的执行部分拆成 `ownerRun`。测试在 `test/front-owner-login.test.ts`、`test/credential-execution.test.ts`。

## 不在机器人通讯录范围的成员也能认出来（2026-12-03）

- **现象**：按邮箱建好的成员在群里 @ 机器人，一直被当成访客，运行算在本人名下，他要查的命令都发卡片给本人批（“替不是 omem 用户的同事运行 …”）。机器人应用读这个人的通讯录返回 41050（不在应用的通讯录范围，因群聊才能用），按邮箱反查 user_id 也是空的，名字只给没填邮箱的账号用；这次没对上又按“账号不变”缓存，之后再也不查。
- **改法**（`src/channels/lark-identity.ts` `claimLarkSender`）：机器人读不到邮箱时，用本人的 lark-cli 按消息 id 读同一条消息（`im +messages-mget`），同一个群、发送人是人时，拿到他在本人这边的 open_id，再按本人的通讯录查邮箱去对账号；两边的 open_id 在 `lark_people` 合成一行。审计里的 `by` 记 `message`。没对上的缓存一天后过期（原来账号不变就一直不查）。`lark-bot.ts` 把消息 id 和群传进来。测试在 `test/lark-identity.test.ts`。

## 旧的找群留下的行清掉（2026-12-03）

- **现象**：宿主自己找群的做法 12-02 删掉了，它留下的东西还在：每个看过的候选群在 `item_chat_follow` 里有一行 `active`（和真在跟的群同一个状态，一个事项可以有一百多行），`subjectsOfItems` 把它们当成事项在跟的群放进运行的“涉及的群和人”；它挂过、后来被本人移掉的群，时间线上还留着“开始跟进会话「…」”。
- **升级时清一次**（`src/core/db.ts` 最后一条迁移）：`active` 而群不在这个事项材料里的行删掉；“开始 / 重新跟进会话”的时间线记录，群已经不在事项上的删掉（`removed` 的行留着，整理不会把它挂回）。事项的事件记录不动。
- **以后**：本人把群从事项材料里移掉时，这个群的“开始跟进会话”同时从时间线拿掉（`dropFollowLines`，`src/items/chat-follow-state.ts`）。测试在 `test/item-follow-places.test.ts`。

## 临时目录不再留下来（2026-12-03）

- **现象**：系统临时目录里攒了四十多万个 `omem-*` 目录（测试的数据目录、仓库、快照），另有一百多个没关的测试小服务；都来自测试，每跑一遍全量留下几百个。
- **测试**：`test/global-setup.ts` 给每次测试运行建一个临时根目录（`omem-tests-*`）并把 `TMPDIR` 指过去，结束时整个删掉；被杀掉的运行留下的根目录，下一次运行开始时删（六小时没人往里放东西的）。测试里取临时目录一律用 `tmpdir()`，不写死路径。
- **没关的进程**：`test/preview.test.ts` 的端口扫描用例只停了启动器，它起的服务留了下来；现在启动器自成进程组，收尾时整组停掉。
- **服务自己的**：各处用完都会删自己的临时目录，只有重启或被杀时会留下（建到一半的快照可以有几个 GB）。服务启动时清一遍一天没动过的 `omem-<用途>-<六位>` 目录（`src/core/temp-sweep.ts`，异步，只删本用户的目录）。

## 主线程卡顿修掉；服务状态记下来、看得见、会提醒（2026-12-03）

- **原因**：编码进度卡片的恢复定时器（`src/channels/lark-code-progress.ts`）每 3 秒对所有交办链重算卡片（一串同步 git）并重试收尾，几条早已无事可做的旧链每轮占主线程 0.5–2 秒。单条 git 不到 100 ms，日志里只写“没有计时的同步步骤”。
- **编码进度卡片**：`deliverAs` 先判断上限、重试时间、租约和节流，要发才算卡片；卡片只读一次库里的任务（`recordedTasks`），不跑 git。定时器只看进行中、等重试和有事件的交办，全部交办 5 分钟读一次（一条 SQL）；终态的收尾成功一次就记下，失败的退避，最多 12 次；节流期间最后一次变化由尾随定时器发出。
- **别的定时器**：`pollBoardPeers` 没到期就不开写事务；定时器和事件入口带名字（`timed` / `mark`），`tx()` 记下等写锁和提交两步，以后卡在哪日志里有名字。
- **服务状态**（`src/core/health.ts`）：卡顿（次数、时长、来源、p99）、慢检索（各阶段）、内存、运行排队和失败按小时、按天记进 `metric_points`（`omem.health.*`），小时点留 14 天。宿主按代码里的常量判断：连续 3 小时是过去一周同一时段的 3 倍以上（同一时段记录不满 3 天时不比），或一小时冻住 5 分钟以上、延迟 p99 超过 1 秒；检索进程反复崩溃、内存快满另判。只给本人发一条，持续时 `replaces` 同一条，恢复后说一声。
- **看得见**：`GET /api/health`（只给本人）；数据页“omem 自己”新增“服务状态”（`web/src/components/ServiceHealth.vue`），正常时一行，展开看 24 小时和 14 天走势、卡在哪、检索各阶段和内存；`omem service status` 打印同样几行。
- **诊断**：`/api/diag` 各部分并行、各有时限，拿不到的写“没拿到”，工具耗时缓存 10 分钟；`/api/peer/snapshot`（整库快照）在调用方断开时停掉复制。
- **本地模型线程**：重排和本地向量模型的 onnx 线程数默认取一半的逻辑核、最多 16（`onnxThreads`）。64 核机器上三个检索进程同时重排 20 段，每次从 5.5–11.7 秒降到 1.6–1.8 秒；不超过 32 核的机器不变。
- **目录定级的整棵重建**（上线后对着采样又找到的两处）：有目录定级的空间里，每条原件变化、每次读到知识库节点都会让这个空间重建整棵目录树再下发定级，几千份原件的空间一次约一秒。现在只在原件在树里的位置变了（新来的、换了群或节点、换了空间）或知识库节点是新的、挪了位置时才做（`src/sources/attention.ts` `scheduleNodeLevels` 的 `sourceId`、`src/channels/lark-wiki.ts` `recordWikiNodes`）；节点只改了标题、或第一次见到一个没有副本也没有下级的节点时只丢缓存，后者十分钟后统一补一遍。一次要过几个空间时一个空间一拍，不再连着占住主线程。
- **自动压缩只看新存的文件**：`media.auto` 每分钟的检查原来只要有新文件就把 `files/` 整个目录和 `file_variants` 整张表读一遍（十几万个文件时半秒多）。现在存文件时记下名字（`src/core/stored-files.ts`），检查只看这些；启动后第一次和名字太多时才读整个目录。
- **读写页面不再跑 git log**：`pageContext` 的版本历史只有页面详情接口要（`{ history: true }`），`read_page` / `write_page` 不再每次同步查一遍。
- 测试：`test/lark-code-progress-poll.test.ts`、`test/health.test.ts`、`test/pull-snapshot-abort.test.ts`、`test/loop-monitor.test.ts`、`test/node-levels-pass.test.ts`。

## 回扫只提名、写作交给 Wiki 角色；口径条目；工作文件分成果和过程记录（2026-12-03）

- **提名**：回扫（outcome-reviewer）判完一件、事项收尾关掉一件时，用 `nominate_distill` 提名值得留下的：case 排查案例 / knowledge 知识点 / experience 经验 / data 数据口径，只写一句结论和依据，不写正文。查数记录（`data_queries`）和整理的 `definition` 类结果自动成为数据提名。提名在 `distill_nominations`，状态是待写、已写、并进已有、否了、要主人看。个人空间或私聊的材料要放到会让更多人读到的空间时，直接留给本人看。
- **写作**：新运行类型 `distill`（`src/wiki/distill.ts`）。同一空间同一类的提名攒成一批（满 3 条或等了两天，每天最多 8 批，wiki-writer 的 AI 不可用时不排）。页面由 `wiki-planner` 用 `settle_nominations` 和 `submit_plan` 决定写进哪页，再走常规的 wiki-write 和核对；经验由 `wiki-writer` 记成 experience 记忆；数据由 `wiki-writer` 写口径条目。没给结论的再等一次，第二次仍没有就交给本人。
- **被纠正过的件**：当时答题运行写的记忆退回 memory-reviewer，页面安排一次带核对的重写，各只一次（`distill_rechecks`）。
- **口径条目**：`数据/口径/<系统>/<对象>.md`（`src/data/definitions.ts`），一个对象一份，大小写、库名前缀、别名都算同一个；条目和数据源目录不能追加。场景词 `data`（空间里有查数记录、目录或条目时才为真）控制 `_common.md` 的“查数前看口径”和 `ingest.md` 的“数据口径”。内置技能 data-sources 重写。工作数据页按系统列出条目，带最近确认日期和引用次数。
- **工作文件**：`write_file` 加 `process`；不传时 `数据/查数/`、`数据/采集/` 和按日期命名的大文件算过程记录，写入时定为 ignore（设置者是 rule，本人或成员定的不动）。过程记录能按 id 和路径打开、能被引用，不进检索，最后一次写入 30 天后过期，被引用或挂在开着的事项上的不过期。
- **存量等本人点头**（`startBacklog`，`GET|POST /api/distill/backlog`）：上线前就有的查数记录（`lookups`）、以前回扫过的件（`tasks`，回扫空闲时补提名，每批 15 件、每天 6 批）、已有工作文件的归类（`files`，改动记在 `work_record_changes`，`POST /api/work-files/records {action:"undo"}` 整批退回）三部分各自开始；没开始前只处理上线之后新产生的。`GET` 给出每部分的数量。
- **数据页**：“知识”一章加“留下了什么”：提名、写成（按类别）、否了、要主人看、复核后改了的、写成后被用的次数、补提名进度。
- **接口**：`GET /api/distill/nominations`、`POST /api/distill/nominations/:id`、`GET|POST /api/distill/backlog`、`GET|POST /api/work-files/records`（都只给本人）。
- 测试：`test/distill.test.ts`。

## 归属判断运行攒批再开始（2026-12-03）

- 整理不读的材料（仅检索、忽略、关了自动整理的空间）原来每采到一份就排一个“判断材料归属”运行并立刻开始，一天四十来个。现在新开的运行等 10 分钟（`src/sources/archive.ts` `ARCHIVE_WAIT_MS`），期间同一空间来的都并进去，满 40 份立刻开始。
- 不等的几种：本人在归档规则页要的判断（`queueArchive(…, { soon: true })`）、整理交回来或判断完要接着整理的（`starts` / `source_routes.ingest`）、本来就成批排的（每晚重判、成员以前的文档、`adoptPending`）。已经在等的运行里有这类材料加入时提前到现在。
- 测试：`test/archive.test.ts`。

## 画像写准：人物画像写得出来，一个人一份，过时的退下来（2026-12-03）

- 整理任务列出这批里的人（`batchPeople`：发言的和被 @ 的，同一个人归并，带写画像用的 `subject` 和 open_id，没画像的也列，不列本人和机器人，最多 8 人），群缺用途或类型时点明，附这个群和这些人以前被记错过的（最多 3 条）。之前只列已有画像的人，聊天行里又不带 open_id，人物画像一条都写不出来。
- `update_profile` 写入检查：人要是采集到的飞书数据认得的（id、邮箱、通讯录里唯一的名字）；引用至少一行有这个人（他说的、@ 他、点到他名字、和他的私聊、文档里点到他名字），群的事实至少一行是这个群的；同一方面已有一条（群的用途和类型、人的角色、同一话题、同一事项）时不收并排的第二条，报出那条让它修订。`works_on` 可带 `item_id`（本人开着的事项或工作线）。
- 一个人只有一份画像：没有邮箱时按通讯录那一行的 lark-cli id 认；读的时候把同一个人各个 id 下的事实一起读。
- 过时：`works_on` 三周、`key_in` / `driver` 一个月没有新引用，或 `works_on` 指向的事项结束，就不再给运行（网页上标过期）。`profile_facts` 加 `item_id` 列。
- 每晚的近况整理写同一套事实：任务里每人带 `subject`、共享画像和记错过的；卡里以前写的角色、在做的事照原句带原引用迁成共享画像，卡里只留本人私有的部分；记本人自己的 role 和每条线的 works_on（本人的 id 记在 kv `profile_owner_id`）；每晚补最多 6 个最近活跃、缺用途或类型的群。work-state 多了 `read_profile`、`read_findings`。
- 给读的一方的函数在 `src/sources/people-work.ts`：`personWork`、`peopleOnItem`、`personItems`、`ownerSubject`。
- 自查：`node scripts/profile-coverage.ts [omem.db]`，只读、只输出数字。
- 文件：`src/sources/profiles.ts`、`src/sources/ingest-context.ts`、`src/sources/people-work.ts`（新）、`src/sources/profile-coverage.ts`（新）、`scripts/profile-coverage.ts`（新）、`src/agents/work-state-job.ts`、`src/agents/tools.ts`、`src/core/db.ts`、`roles/ingest.md`（第 4 步）、`roles/work-state.md`；测试 `test/profile-quality.test.ts`（新）、`test/ingest-findings-context.test.ts`、`test/source-findings.test.ts`、`test/work-state.test.ts`、`test/prompt-budget.test.ts`、`test/fake-acp-agent.ts`（work-state 模式会迁卡、补群）。

## 事项收尾并进事项跟进；所有运行用同一份“涉及的群和人”；巡检只读新行（2026-12-03）

- 内置角色 `item-keeper` 并进 `item-follow`（`roles/item-follow.md`），runs.kind 不变：`item-follow` 运行只带“有新动静”一节和 `note_item_change`，`item-settle` 运行只带“收尾”“到期前看一眼”和 `settle_items`（`src/items/item-role.ts`）。旧名的配置（`agents.roles` / `roleModels` / `roleGroups`、操作规则的角色范围）加载时搬到新名，库里的旧 overlay 并进新角色，本人改过的旧副本移到 `_roles/.retired/`（`builtin-roles.ts` `retireRoles`）；按旧名找角色、按 `role:item-follow` 筛运行都兼容。Agent 页少一行。
- `src/sources/run-context.ts` `peopleChatsContext`：一次运行涉及的群（画像、关联的未结事项）、人（本人的运行带人物卡和 omem 同事在推的线，其他读者只给可见的共享画像）、读者这几周在推的线和这件事属于哪条线，带引用、有上限、按读者过滤（访客不读个人空间，成员看不到本人的线、事项和人物卡，过期和撤回的事实不给）。事项跟进、收尾、到期前看一眼、到期前查一查、巡检、快速通道、会话摘要、有人找你的分诊和处理都带上；群对话、写 Wiki 改用同一写法；整理的详细版经 `ingestContext` 调原来的 `ingestChatContext`。
- 巡检的任务给每个聊天写明新内容在哪几行、整理读过其中哪几行，并附这些群上次巡检以来的整理结果（`src/agents/heartbeat-material.ts`）；`roles/heartbeat.md` 要它只读这些行。原来不带 `from` 的 `read_source` 从第 1 行读，一天里巡检读的聊天行九成以上是旧行。
- 事项角色和巡检的说明加了“对着本人和团队在做的事判断”。

## 新材料的归属由整理在读它时一起判断（2026-12-03）

- **现象**：规则定不了空间的新材料先排“判断材料归属”（archivist 读一遍），判完再交给整理（ingest 再读一遍）。一天一百多个这样的运行，判完八成留在原处。
- **改法**：整理会读、且这个空间的整理能判断（`ingestJudges`）的待判原件不再排 `archive` 运行，随批次进整理。整理开始时（`src/sources/ingest-homing.ts` `startJudging`）先按设置和规则再算一次，其余列为“归属待判断”，任务里带 hash 和旁证（`archiveEvidenceFor`，去掉群画像、每类最多 3 条），名单记在运行输入的 `judge`。有待判断的原件时运行才带 `classify_source`、`list_spaces`，共同说明“判断材料归哪个空间”和 ingest 的“归属待判断的原件”随之出现。
- **宿主保证**：`judgingGate`（tools.ts `callToolNow`）拒绝整理为还没判断或已判走的原件写入（`src:` 引用、原件 id、`chat_id`）；判走的（`source_moves.detail.judgedIn = "ingest"`）交给目标空间的整理，从本次起始行读，note 带判断理由；没判断的在运行结束时（成功、失败、取消）交给 `archive` 运行，判完按同一行交回整理；判走的和没判的不记 `ingest_read`。`archive` 运行跳过正被整理判断的原件；没人排整理的待判原件由 `adoptPending` 兜底（启动、每晚检查后、采集后约 16 分钟）。
- **archivist 收窄**：只处理整理不读的（仅检索、忽略、关了自动整理、仓库）、群副本由别人读的、重新判断、本人请求、成员以前的文档和整理交回来的。判断标准移进 `roles/_common.md`，两个角色共用。自定义过 ingest 角色且没有 `classify_source` 的退回旧路。
- `classify_source` 能力改为 `sources.edit`（成员个人空间的整理以成员身份跑），运行仍限 archivist / ingest；成员文档仍只进 `teamSpacesFor`。
- 界面：从个人空间归位的“自动移走”里，整理时判的标“AI 判断（整理时）”。
- **测试**：`test/ingest-homing.test.ts`（不起归属判断运行、旁证、写入前检查、留下照常写、判走后拒写并交给目标空间从同一行读、规则在开始时生效、失败后只判一次再按同一行整理、成员只进允许的空间、整理不读的仍判）；`test/homing-agent.test.ts` 新增假 Agent 走真实 ACP + MCP 的整理时判断；`archive` / `homing` / `member-homing` 按新流程改；`prompt-budget` 重新实测。

## 助手可以新建飞书群拉人，成员也能用（2026-12-03）

- 新工具 `lark_chat_create(name, people, reason, bots?, description?, message?)`（`lark-msg` 分组，`src/channels/lark-invite.ts` 的 `resolveNewChat` / `createChatAsBot`）：用 omem 的机器人建私有群，人在建群那一次调用里带上，群主是提出的人（本人或成员），机器人设为管理员；建好后读成员列表报告谁没进，`message` 由机器人发第一条，新群加进本次运行可发的会话。以前只能用 `lark_invite` 往本人已在的群里拉人。
- 不用本人身份，所以成员也能用（`src/auth/tools.ts` 能力 `ask.send`）；成员建的群里没有本人。提出的人这一轮亲口要的直接建，规则、唤醒、后台任务里先发卡片给提出的人自己批准（审批卡发到私聊，同 `lark_invite`）。同一轮同样的参数带同一个 `uuid`，重试不会建第二个群。每次写 `audit_events`（`lark.chat-create`）。
- 机器人权限加 `im:chat:create`（`LARK_BOT_ADDONS`），仍不要成员写权限；已有的应用要在 设置 → 渠道 → 飞书机器人 扫码补权限。不让借出（`LEND_DENIED`）、外部设备不给（`PEER_DENY`），“有人找你”、线的下一步、关注协助、指标代办这些后台场景照 `lark_invite` 一样禁用。
- 测试：`test/lark-invite.test.ts`。

## 事项提醒推不推飞书按人设；成员事项也收尾和预查；几人共采的群只整理一遍（2026-12-03）

- 设置 → 通知与打扰 → 事项提醒推到飞书（`notify.itemPush`，`src/core/item-push.ts`，只有本人能改）：本人默认推、成员默认不推、可按人设。不推的照样进网页通知列表和事项时间线，不算未读；临期预查卡只留在网页待处理。
- 成员的整理、事项收尾（`item-settle`）、临期预查以成员身份跑，先用成员自己的 AI 登录，没有再借本人的，不等登录、不提醒登录（`member-run-ai.ts` `QUIET_MEMBER_KINDS`）。收尾按人各排一个运行。
- 同一个群在团队空间、本人、成员的空间各有一份时，每条消息按 message_id 只由一次整理读（`src/sources/chat-copies.ts`，表 `chat_reads`），其余副本跳过并推进游标；读的整理可用 `upsert_item(for_user)` 把点名给其他 omem 用户的事建在他们名下。单聊不合并。

## 成员个人空间的整理归成员；整理新材料每个空间只排一个（2026-12-03）

- **现象一**：成员接入自己的飞书个人采集后，群里有人 @ 他，主人收到“@了你”的提醒。整理他个人空间的运行没有记用户，`runUser` 缺省成主人，事项和提醒都落在主人名下；`notify`、`stay_quiet` 是主人专属能力，成员的运行本来也发不了提醒。
- **改法一**：`scheduleIngest` 按 `memberOfSpace` 认出成员的个人空间，运行带上他的 `userId`（以前排下、`user_id` 为空的，开始时补上）。处理器里“以往提醒的反应”“自动建事项的取舍”“整理结果”“已读记录”都按这次运行的用户取；成员的批次不带“有人找你”和“本人不在这些群里”两段。任务里写明这次替谁整理、@ 别人不算找他。`notify`、`stay_quiet` 改成 `ask.send` 能力：处理器只通知运行服务的那个人、只能是他自己的事项，成员事项的 `item-follow` 也因此能提醒到成员。成员采集写进团队空间时，“（本人）”标主人而不是成员自己。共享空间的整理仍归主人。
- **现象二**：忙的时候同一空间排着好几个“整理新材料”：每批满 40 份就另排一个；重启把被打断的运行放回队列，和期间新排的那个并排等。
- **改法二**：每个空间（同一归属用户）只有一个排队运行，排队期间的材料全并进去、没有上限。开始时只读前 40 份（`INGEST_BATCH`），剩下的放回这个空间的排队运行，排在后到的材料前面。重启后（`registerRequeueHook` → `foldQueuedIngest`）、或者运行回到队列等 AI 时，多出来的排队运行并进最早的那个，被并掉的记成 `cancelled`、`quiet`、`mergedInto`。
- **测试**：`test/ingest-owner.test.ts`（成员空间的运行、事项、通知归成员；团队空间归主人；旧运行开始时补归属；提醒反应和事项取舍不串人）；`test/ingest-queue.test.ts`（100 份只排一个、开始后分批且仍只排一个、每份恰好读一次；运行中新来的接在剩余之后；重启合并，成员空间和主人空间互不串）；`test/connections.test.ts`（成员采集进团队空间时“（本人）”标主人）。

## 沙箱与成员运行的权限：执行器共用本轮 /tmp、代跑命令完整输出、成员交付工具、几处误判（2026-12-03）

- 执行器重新和 Agent 共用本轮 /tmp（906bf2acf 起丢了）：受保护命令从 /tmp/<目录> 启动就在那里跑，写出的文件 Agent 读得到；cwd 不在本轮 /tmp 或工作区时退回执行器自己的临时目录并在 stderr 说明（command-executor.ts executorCwd）。
- 宿主代跑的凭据命令（credential-execution.ts runWith）交回完整输出，每路最多 32 MB（COMMAND_FULL_OUTPUT_LIMIT），超过时丢前面、stderr 写一行 [omem]；发起人自己的登录在本轮执行器里跑（inRunExecutor / collectedExecution），/tmp 和 cwd 与执行器那条路一致；本人兜底和出借仍在一次性目录，stderr 说明要用重定向。
- 成员可用 lark_write（connector.use，只用他自己的飞书连接，别人的文件由他自己批准）；assistant 后台任务（when: agent）说明里写明做出的文件自己用 lark_send_file 发。
- lark_send_file 的 path 按“这次运行看得到的文件”解析（tools.ts runSendFile）：沙箱里或成员的运行只能发本轮 /tmp（映射到 privateTmp）、工作区、$OMEM_ARTIFACTS 和能读的 /api/files 文件，先 realpath；本人不在沙箱里的运行照旧。
- ACP 权限请求只带 id 时，用这个 tool call 先前报过的路径补全再判断（acp-permission.ts withKnownCall），改本轮 /tmp 的请求不再被拒。
- 垫片连 omem 遇到 EPERM / EACCES 时说明是命令沙箱不让联网，让 Agent 申请联网后重试。
- 凭据结局识别：退出码非 0、报错 JSON 的错误说明写着 permission denied 等时认成没权限（credential-outcome.ts genericDenial），只读命令用本人的登录兜底。
- sandbox-home 测试同时覆盖 .git 和 .codex 挂载点。

## 事项通知只推要你定、要你做的（2026-12-03）

- **现象**：一天 17 条事项通知，没有一条被处理或反馈。整理把群消息转述一遍就推，“截止时间变了”“持续跟进开始了一回”也推；同一件事“有人找你”在处理，巡检又推一张；卡片只有“已处理 / 忽略”，引用是 (1)(2) 和“原话：”。
- **改法**：
  - `notify` 加 `need`（decide / act / result / fyi）、`ask`、`did`、`options`，后台角色必须交。宿主按它决定：decide / act 推卡片，result 进汇总，fyi 只记在事项时间线和通知列表。
  - 同一件事 12 小时内还有没处理的卡片，就改那张，不另发。“有人找你”或持续跟进在处理时，后台的提醒被拒绝，改记到事项上。
  - 整理的 decide / act 交给“有人找你”，先分诊、查清再发卡片。
  - 截止时间改早而且一天内到期才推；持续跟进开始只记在通知列表。
  - 卡片改成：结论 + 要你做（按钮是动作，点了助手接着做，结果推回来）+ 助手已经做了 + 具名引用 + 一行链接 + 反馈下拉（有用 / 已经知道 / 这类不用提醒 / 结论不对 / 办完了 / 不用再跟）。反馈当场记成通知的结果，整理和巡检会参考。旧卡片的已处理 / 忽略照常可用。
- **位置**：`src/core/notify.ts`、`src/items/notice.ts`、`src/items/notice-actions.ts`、`src/channels/item-notification.ts`、`src/mentions/mentions.ts`（`handFound`）、`src/agents/tools.ts`（`notify`）、`src/items/change-deadline.ts`、`src/situations/instances.ts`；说明在 `docs/v2/item-maintenance.md`“事项通知”。

## 有人找你：自己回了就不用点，不发的原因改成下拉，连续没用上先停拟（2026-12-03）

- **自己回了就不用点**：处理结束、发提醒之前再读一次原会话（`reply-learn.ts ownerAnswered`，经 `MentionChannel.ownerSaid`）：本人在对方那条之后已经在那里说过话，草稿作废，样本记 `preempted`，查到的提醒按 `later` 进汇总、不带草稿，没查到就安静结束；帮你回复（`settleMentionLook`）同样处理。卡片发出以后，采集读到本人在这个会话的消息（`queueMention` 入口），`mention-reply.ts settleAnsweredDrafts` 关掉还开着的草稿交互（`handled_by = owner-answered`），卡片改成灰色、标“你已经自己回了”，留本人那句开头，样本记 `dropped / self` 带原话；改不动卡片不另发消息。
- **不发的原因**：草稿卡改成一个表单（可改的回复、原因下拉、一句哪里不对），提交按钮“发送”“不发”（`lark-send.ts` 表单的 `also`）。原因是不用回、我自己回、结论不对、内容不合适、没有结论、其他，下拉不选算不用回；那句存 `reply_samples.note`。旧卡片的 `drop:<原因>` 照旧，旧值 `verbose` 照旧认。`reason` 里的 `wrong`、`useless` 另有来源：关注试运行（`source='watch'`）。
- **点了起作用、看得到**：卡片点完写一句“记下了：……”。草稿档下同一类会话（群 / 私聊）连续 5 次没用上（不用回、我自己回、草稿到之前就自己回了），这一类 7 天不拟回复（`reply-ladder.ts` 的 `REST_AFTER`、`REST_DAYS`，kv `reply_rest:*`，审计 `mention-reply.rest`），处理任务写“这次不拟回复”；开始停的卡片带“还是继续拟”（`mention-reply-rest` 交互），设置页那一行也显示并可撤回（`POST /api/mentions/reply-rest/end`，审计 `mention-reply.rest-end`）。结论不对不停拟，这一类之后 30 天的处理任务最前面列最近 3 条（本人那句和实际回的话，`wrongDrafts`）。
- **分诊材料**：“本人在这个会话里”一天内的带“N 分钟前”，私聊也给；`mention-triage` 写明一小时内在这里说过话的不选 handle。
- **草稿写法**：`roles/_common.md` 新增“有人找你：替本人拟的回复”（只给有 `reply_to_asker` 的运行）：短、像聊天，不带路径、提交号和各种编号，修不修、排期不替本人说，结论只是推测时不拟；`first-look.md` 同步。
- **测试**：`test/reply-learn.test.ts`、`test/reply-ladder.test.ts`、`test/lark-mentions.test.ts`（表单回调和旧按钮、卡片等着时本人回了并连续 5 次停拟和撤回、处理结束前本人回了）。

## 提问被撤回时回答留在原群；show 的图片收本机文件、拒绝本机地址（2026-12-02）

- **撤回不再改发私聊**：成员 @ 机器人后撤回了那条消息，回答引用回复失败（230011），线程发送器把它当成群没了，整条回答改发到本人私聊。现在 `sendLark` 统一处理“只是被回复的消息没了”（`replyTargetGone`）：在原话题里回复另一条还在的消息（根消息优先），不行就直接发到群，开头 @ 提问的人，运行上记“原消息已撤回，改为直接发在群里”。位置由 `lark-bot.ts` 的 `goneReplyPlace` 从 `lark_messages` / `lark_sent` / 会话查。只有群本身进不去（`CHAT_GONE`：230002、机器人被移出、群解散）才改发本人私聊。`openLarkTopic` 和编码进度卡用 `onReplyGone: "fail"` 保留原来的失败。测试 `test/lark-reply-gone.test.ts`、`test/work-home.test.ts`。
- **图片块**：`image.url` 拒绝 127.0.0.1、localhost 之类只有这台机器能开的地址；新增 `path`，`show` / `ask_user` 的 view 里给工作区、`$OMEM_ARTIFACTS` 或本轮沙箱 /tmp 里的图片文件，宿主按文件头认图、存进 `files/` 并记 `image` 运行事件（能读这次运行的人能打开），块里换成 `/api/files/<名字>`；飞书卡片从磁盘读后上传。上传失败的图在卡片里写“图片没传上来（原因）”，不留打不开的地址。测试 `test/ui-image-path.test.ts`。
- **在网页上查看**：线上那次空白是因为整组只有一张 127.0.0.1 的图。卡片已经全部画出时不再放这个按钮；`GET /api/ui/:id` 让能读这次运行的人也能看，没权限时写明原因。

## 下一步按钮改成先附、再写正文（2026-12-02）

- **现象**：Claude（opus / sonnet / fable）附 `suggest_next` 时，常把回答正文打在思考里，调用后只补一句“详见上文”，或换成英文把正文再说一遍。近一周 Claude 带按钮的 37 次回答里 11 次调用前没有正文、只有思考，其中一次本人看到的正文只剩一句英文。昨天加的“写在回答里，不只在思考里”“之后不再补话”没有止住，后一句反而让它调用后只留一句。
- **改法**：顺序反过来。`suggest_next` 的说明、返回和 `roles/_common.md`（`skills/omem/references/owner.md` 同一段）都写成先附按钮、再把正文完整写出来作为这一轮最后的输出，用和本人对话的语言，思考里的草稿不算写过。按钮前后的文字本来就并成一段（`KEEPS_REPLY_TOGETHER`），先写正文再附按钮的后端照旧可用。

## 对话按人排队；成员的一轮能读群和发图；本人的话不并进成员的一轮；超过 TPM 的请求不再空等（2026-12-02）

- **对话按人排队**：`interactiveConcurrency` 改成每人的。原来所有人的对话共用一个总数（常驻服务器上是 5），本人开着几个长对话时，同事找机器人要等空位。现在每人各有这么多个，合计最多三个人的量，只为保护机器（`runs.ts` 的 `runningFor`、`nextRunnable` 的候选 SQL、`queueReason` 分“自己的对话空位”和“对话总空位”）。设置里那一项改叫“每人的对话同时最多”。测试 `test/run-queue-per-person.test.ts`。
- **成员的一轮能读群和发图**：`lark_chat_history`、`lark_message_file`、`lark_send_file` 原来随 `lark-msg` 分组只给本人，成员在群里找机器人时读不到更早的消息和图片（只能走 `lark_read`，要成员先授权飞书），画好的图也发不出去，回答里的图片成了打不开的本机路径。现在这三个按 `ask.send` 授出（`auth/tools.ts`），处理函数本来就把成员限在这一轮所在的会话。测试 `test/permissions.test.ts`。
- **本人的话不并进成员的一轮**：`mayJoinTurn` 在发送人是本人、这一轮是成员的时返回 false。原来本人在群里补的话会并进成员正在做的一轮，按成员的权限做，“发群里”这种只有本人能做的事就做不了。现在另起一轮。`test/steer.test.ts` 相应改写。
- **超过 TPM 的请求**：单个请求估算已经超过模型的 TPM（例如上下文 127K、接入点 TPM 100K）时，上游第一次拒绝后不再按分钟等三轮（`ai-request.ts` 的 `oversized`），转发处的错误和运行活动写明请求多大、上限多少，以限流结束让对话换后端。测试 `test/ai-relay.test.ts`。

## HOME 挂不了层时，只读的工作目录单独挂一层（2026-12-02）

- **现象**：HOME 下有别的挂载点（远程桌面的驱动器目录）时 HOME 只读挂载。基于 Codex 的后端每条命令前要在工作目录里建 `.git`、`.codex` 挂载点，工作目录也只读，于是每条命令都报 `bwrap: Can't mkdir …/.git: Read-only file system`，成员的一轮只能靠 omem 工具做事。
- **改法**：这种时候给只读的工作目录单独挂一层用完即丢的（`SandboxPlan.workLayer`，`bwrapArgs` 里是 `--overlay-src <目录> --tmp-overlay <目录>`）。`own-run.ts` 只在没有 HOME 层、工作目录只读、里面没有挂载点、本机探测过能挂层（`layersWork`）时加，运行状态里写明写进去的不落盘。
- **测试**：`test/sandbox-home.test.ts` 用真的 bwrap 跑：里面能 `mkdir .git`、改文件，宿主目录不变；可写的工作目录不加。

## 宿主直接给别人看的话不再写“本人”（2026-12-02）

- **范围**：宿主里带“本人”的有一千七百多行，绝大多数是给助手的说明、只进运行记录和本人自己看的卡片，这些不动。改的是会直接到别人眼前的。
- **两处统一替换**（`core/users.ts` 的 `wordingForOthers`，只用在宿主自己写的话上）：成员调接口得到的报错（`setErrorHandler`）；回答同事的一轮里工具返回的拒绝说明（`callTool` 的 `forReader`）。成员自己的一轮不替换：那里工具说的“本人”有时指这位成员（“to 是本人自己”），指主人的拒绝（“这项操作仅限 …”）改在写的地方用名字。
- **逐条改的**：斜杠命令的拒绝（群监听、演示）、卡片按钮的拒绝、问答卡片和命令审批卡片上的回答人、“已请 … 确认”、命令登录借用的几句说明、命令审批过期和被拒后给助手的话、网页版 VS Code 的拒绝页、机器人还没绑定主人时的提示。交办进度卡的“等本人处理”改成“等你处理”。
- **成员的一轮**：“环境”里除了“本人”指这位成员，再写明 omem 的主人是谁、提到时写名字。
- **没动的**：事项时间线、运行事件、流程和进度里的状态词（网页按这些词判断等谁），以及只发到本人私聊的卡片。

## 扩展没连上时助手改用 aad 开浏览器（2026-12-02）

- **起因**：让主助手在浏览器里做事，它总是先调扩展的 `browser_*`，扩展不在线就回一句“浏览器没连上”停下，哪怕事情用不着本人的登录、本机也装着 aad。角色说明的“使用本人的浏览器”只讲扩展，离线返回又写着“请本人打开 Chrome”，模型照着停了。
- **角色说明**：`roles/assistant.md` 那一节先写两条路怎么选：要用本人开着的页面或 Chrome 里的登录走扩展；用不着、或扩展没连上时按 desktop-control 技能用 aad 自己开浏览器。`skills/omem/references/browser.md` 同步一句。
- **离线返回**：`src/remote/browser-tools.ts` 的 `offline()`，本机装了 aad（`toolCommand("aad")`）时在“没连上”后面加上改用 desktop-control 的提示；HTTP 接口的 409 文案不变。
- **测试**：`test/browser-bridge-tools.test.ts`（装了 / 没装 aad），`test/prompt-budget.test.ts` 的主助手对话基线改为 20940。

## 本人在会话里说“用我的权限”真的生效；对外不再写“本人”（2026-12-02）

- **起因**：助手在群里替不是 omem 用户的同事查事情，命令一条条等批准。本人在群里说“换我的权限，别一条条申请了”，前台回了“已改用你的权限”，实际什么都没变：前台没有任何能放行的工具。回复里还把“本人”原样写给了群里的人。
- **`use_owner_login`**：前台多一个工具（`front-desk.ts` 的 `useOwnerLogin`），只在这条消息是本人自己发的、且有工作轮在替同事回答时给出。调用后在那次运行上记 `output.ownerLogin`，`gateOperation` 读到它就不再给这一轮的命令套“替同事运行”的卡片，等着的卡片以本人身份批准（`releaseGuestCards`）。规则或插件判定要批准的写操作照旧问。只管这一次运行，写 `credentials.owner-login` 审计。
- **前台只说工具确认过的事**：角色说明加一节，工具没成功就照实说没换成。
- **称呼**：对话场景和能给别人发消息的运行，“环境”里多一行：说明里的“本人”指谁，回答和发出去的消息里对别人写名字、对本人写“你”。宿主返回给助手的“需要 … 批准”“… 拒绝了”和前台、`/stop` 的拒绝说明也改用名字（`nameForOthers`）。
- **测试**：`test/front-owner-login.test.ts`、`test/front-desk.test.ts`（同事自己说的拿不到工具）、`test/prompt-budget.test.ts` 的基线各加 53 字。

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
