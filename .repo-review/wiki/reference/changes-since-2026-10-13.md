---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-12-10
---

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

## 2026-12-10：设计页点测后的几处修正

在演示数据上把设计页的流程点了一遍（提议的接受和拒绝、改原文件并保存、批注、批量忽略并记成例外、交给修复的面板、对应关系的增删、数据页），改了这些：

- **例外的日期**：检查页“记成例外”写进规范的 `at` 原来取 UTC 的日子，早上八点前会写成前一天；现在按配置的时区（`src/uidesign/checks.ts`）。
- **提议的依据**：例外提议的依据是某次检查（`uidesign-check:<id>`），规范页原来把这串内部写法原样显示，现在是链到那次检查的“这次检查”；提议标题不再重复前面标签里的种类。
- **小处**：原型页批注框的提示用场景的名字；“转成正式代码”弹层里的分支名是单行输入（`promptDialog` 的字段加了 `line`）。
- **演示数据**：退款原型的各个场景有了截图（代码里画的示意图，存成那一版运行的产物）；确认的那一版的页面检查和场景摘要对上；源码检查所在的交办有分支，“交给修复”的分支会预填。`uidesign-proto`、`uidesign-check`、`uidesign-compare` 三张文档截图重画。
- **没点的**：“按批注改”“转成正式代码”“交给修复”只看了弹层和面板，没有提交（演示服务上提交会起真的 Agent）；这三条的后端路径在测试里用假 Agent 走过。

## 2026-12-10：文档站有了“界面设计协作”一页

- **新页** `site/features/uidesign.md`，放在导航“编码”一组里：规范库、设计助理和简报、原型（三种做法、版本和场景、批注、调样式、按批注改、确认、转正的四档完成度）、源码 / 页面 / 对照三种检查和问题怎么处理、扩展里走查这一页、Figma 能读能写什么；末尾是设置键、三项权限、`omem uidesign lint` 和已知的限制。
- **相关页各加一句链过来**：Agent 与技能（插件带的三个档案）、浏览器扩展（「选择」页的提给原型和走查）、编码（交付时的界面检查、章节表）、交办与评审（“界面规范”评审项）、数据（编码与流程里的“界面设计”）、插件（Figma 平台包）。
- **六张截图**：`uidesign-specs`、`uidesign-brief`、`uidesign-proto`、`uidesign-check`、`uidesign-compare`、`insights-uidesign`，由 `scripts/doc-screens.ts` 用示例商城的演示数据生成。

## 2026-12-10：页面问题记成例外时带上元素的选择器

- 页面检查和对照检查的问题，`node` 存的是元素的选择器；原来记成例外时按节点 id 去快照里找，找不到，例外只带页面路径，等于把整页都放过。现在直接用问题上的选择器。
- 没有指到元素的页面问题不能一键记成例外（会放过整页），提示在规范里手写范围。原型的检查对象不是地址，例外只带选择器。
- 代码 `src/uidesign/checks.ts` 的 `exceptionOf`，测试 `test/uidesign-checks.test.ts`。

## 2026-12-10：扩展里走查这一页（uidesign X1）

- **入口**：扩展侧边栏「选择」页顶上多了分段“选择 / 走查”。“走查这一页”在当前标签页采页面快照（和助手的 `uidesign_probe` 同一套采集，节点文字先遮盖），按页面所在空间的设计规范检查，不经助手。
- **接口** `POST /api/uidesign/walk`：不带快照时回空间、规范、认组件的规则，原型预览页另回能不能和确认的版本对照；带快照时跑页面检查（给了 `baseline` 再对照），按“页面地址 + 场景”存成检查，上次忽略的问题沿用。没对上空间、没有规范、规范读不了各有回答。
- **结果**：摘要、按规则分组的问题；点一条在页面上框出元素并滚到可见，悬停临时框；每条可忽略（可记成例外）、提给原型、复制；“在 omem 里打开”到检查页。页面刷新或地址变了提示重新走查。
- 代码 `src/uidesign/walk.ts`、`chrome/src/sidepanel/WalkPanel.vue`、`use-walk.ts`、`chrome/src/inject/walk-marks.ts`；设计在 `docs/v2/ui-design.md` §8.6。
## 2026-12-10：设计页补上对照、修复、样式补丁的入口，数据页有了“界面设计”（uidesign U2）

- **检查页的对照检查**：标题区写基准（原型的版本和场景、Figma 节点、页面快照，能链的链过去），问题按“没找到 / 多出来的 / 组件 / 样式 / 布局关系 / 尺寸”分块。“对应关系”一块列出人给的配对和这次用上的配对（按选择器、按打分和把握），能删一对、加一对（`PUT /api/uidesign/pairs`）；“没找到”的问题上“指给它”预填基准一边。页面上没有“重新检查”，存下后让助手在对话里再对照一次。
- **交给修复**：多选问题后“交给修复…”选仓库空间和分支、补一句，调 `POST /api/uidesign/fix`；只交有文件位置的问题；不能交时写原因（权限、没配路径、沙箱、没有文件位置）。仓库空间的“界面设计”设置里能填 `uidesign.fixPaths` 了。
- **原型页**：样式补丁的批注带标记，列出每个属性的原值 → 新值和 token，写不回的写原因；场景的页面检查链到检查记录；转正后每个场景的对照结果列在完成度下面。
- **数据页**：数据 → omem 自己 → 编码与流程 下面多“界面设计”，简报、原型、检查各一排数，没有数据时写清楚。新接口 `GET /api/uidesign/stats?space=&days=`（`src/uidesign/stats.ts`）。
- **检查详情多了只读字段**：`fix`（能不能交给修复、原因、默认分支），对照检查的 `compare`（基准、对应关系存在哪），`?pairs=1` 再带配对明细和“没找到”的基准节点（`src/uidesign/checks-http.ts`）。

## 2026-12-10：对照检查接上了（uidesign C2b）

- **`uidesign_check` 能对照了**：给 `baseline` 时把页面快照和基准逐层比（组件、样式、布局关系、尺寸），存成一次 `compare` 检查，忽略过的问题下次仍是忽略；默认同时跑页面规则检查，另存一次。`target` 给检查对象起名。代码 `src/uidesign/compare-check.ts`。
- **三种基准**：快照句柄 `prb…`；Figma 节点 `figma:<文件 key>:<节点 id>`（或带 node-id 的链接），宿主以调用者的 Figma 连接读、转成同一种树并存成快照（`figma-probe.ts`，组件名按规范的 `figma.names` 换）；原型版本的场景 `proto:<原型 id>[:<版本>]:<场景>`，用出版本时存下的快照。`figma_node` 加了 `save: true`（插件上下文的 `saveProbe`）。
- **对应关系**：人给的 `pairs`（区域的根，节点 id 或选择器）按“基准 + 页面路径 + 根选择器”存进表 `uidesign_pairs`，下次自动用上；两个页面快照之间没有对应关系时按相同选择器自动配。配不上的区域在结果里提示可以给对应关系。接口 `/api/uidesign/pairs*`。检查表加了 `baseline`、`baseline_probe_id`（第 273 版迁移）。
- **原型的版本**：每个场景存页面快照（句柄记在版本的场景上），页面检查存成检查记录（对象 `proto:<id>#scene=<场景>`），上一版忽略的问题这一版仍是忽略，“有没过的检查”只看还开着的错误。`uidesign_probe` 可以直接给原型 id（可带版本和场景）。
- **转正后自动对照**：原型进到“前端迁移完成”时，宿主起转正交办工作区的预览，逐个场景和确认的版本对照，结果说在原型的会话里（`compare-migrated.ts`，设置 `uidesign.compareOnMigrated`，默认开）；起不来、采不到、没有快照都只说明，不影响转正。
- **工具分组**：`uidesign`（规范、检查与对照、简报）和新的 `uidesign-proto`（原型的发起、继续、批注、交版本、转正），说明页共用；主助手的工具加上这两组。评审可用 `uidesign_probe`、`uidesign_check`。
- 测试 `test/uidesign-compare-wire.test.ts`。
## 2026-12-10：先改后写的样式补丁，只改样式的交办（uidesign C1b）

- **调值面板**：原型预览页的批注浮层里，选中元素后点“调样式”，能改内外边距、间距、字号、字重、行高、文字和背景颜色、圆角、宽高。候选是规范的 token（间距档、字号档、带色块的颜色），也能填任意值，档位外的会标出来。改动马上作用在页面上，可以逐项或全部撤销；同一类元素有好几个时可以选“只改这一个 / 改这一类”。纯函数在 `src/uidesign/tweak-overlay.ts`。
- **样式补丁**：“存成补丁”记成一条批注（`uidesign_comments.patch`，第 273 版迁移），正文是宿主写的一句话，访客也能存（`src/uidesign/patches.ts`）。这一版没写回的补丁页面上自动套上；旧版本的、写不回的点“再套上看看”才套。
- **写回源码**：按批注改时补丁结构化地交给原型处理者（选择器、范围、元素文字、源码位置、原值、新值、token）；技能 `uidesign-prototype` 加了“样式补丁怎么写回”；写不回的标 `cannot`，退成普通批注、补丁留着。
- **只改样式的交办**：工具 `uidesign_fix(repo_space, branch, request?, findings?)`（分组 `uidesign-fix`）和 `POST /api/uidesign/fix`。不做编码前检查、不写方案，评审最轻一档且只过一次；仓库空间设置 `uidesign.fixPaths` 限定能改的文件，越界的一轮整轮回退重做，连续两次停下；结果在新分支 `fix/…` 上；评审通过后重查带来的问题，没再出现的标“已改”（`src/uidesign/fix.ts`）。
- **成员**：能力 `uidesign.fix`（按仓库，默认关），是“发起交办只限本人”的一个例外；成员发起的在沙箱里跑，他的这次交办里编码和评审能用交结果的工具（`src/uidesign/fix-runs.ts`）。
- 测试 `test/uidesign-tweak.test.ts`、`test/uidesign-fix.test.ts`。

## 2026-12-10：网页的“设计”：规范、简报、原型、检查（uidesign U）

- **入口**：侧栏“设计”，列表列顶上四个标签，地址 `#/uidesign/<specs|briefs|protos|checks>/<对象>`；列表按当前空间（和它的仓库）取，换空间跟着换。代码 `web/src/views/UiDesign*.vue`、`web/src/components/UiDesign*.vue`，纯逻辑 `web/src/lib/uidesign.ts`。
- **规范**：合并后的 token、组件和自有块、页面模式、规则和例外，每项写来自哪份规范（页面读继承链上每一份的 `own` 自己判断）；读不了时写出文件和字段；这份和上一级的提议带“现在 / 提议改成”的对照，有 `uidesign.spec.edit` 的人接受或拒绝；原文件逐个改、加、删，保存时服务端校验，失败写在那个文件下面。
- **简报**：覆盖判断、状态、用时，全文和设计同学的决定。
- **原型**：版本时间线、场景截图、预览票和钥匙链接（把 `t` / `k` 加到场景地址上）、每版的检查、批注和“按批注改”、确认、放弃、转正、确认下一档、交付包；按钮照服务端给的 `can`。
- **检查**：按规则分组的问题清单，筛选，多选标已改 / 忽略（可记成例外）/ 重新打开，源码问题能复制 `文件:行`。
- **设置**：空间设置加“界面设计”一组（`uidesign.spec`、`repoProto`、`playground`、`previewMock`），推进工作加“交任务时查界面规范”。
- **接口只加字段**：原型的 `createdByName`、`designerName`、`itemTitle`、`busy`、`can`、`packageText`，简报的 `designerName`、`itemTitle`，提议的 `createdByName`。
- 演示数据 `scripts/doc-screens-uidesign.ts`（示例商城 · 退款改造），测试 `test/web-uidesign.test.ts`。
## 2026-12-10：原型转成正式代码，独立页面（uidesign C3、B3）

- **四档完成度**：确认的原型记 `confirmed` → `migrated`（前端迁移完成）→ `integrated`（真实接口接入完成）→ `gated`（上线检查通过），每档记谁、何时、依据，有事项时进时间线（表 `uidesign_protos` 加 `stage`、`stages`、`promote`、`promote_run_id`，第 271 版迁移）。只能记下一档、不能往回；Agent 不能记任何一档；确认版本时宿主记第一档，转正交办评审通过时宿主记第二档，后两档由人在 `POST /api/uidesign/protos/:id/stage {stage, note}` 带说明确认。代码 `src/uidesign/promote.ts`。
- **转正交办**：工具 `uidesign_proto_promote(proto, branch?, note?)`（分组 `uidesign`，也算进 `CODE_STARTERS`）和 `POST /api/uidesign/protos/:id/promote`，要 `code.delegate`。宿主从主干新开分支，检查命令是仓库检查 `&&` `uidesign.repoProto.promote.check`，任务书含交付包、确认的版本和场景、硬要求（拆演示依赖、接真实接口、没确认的接口留标明的 Mock 并列为“未接入”、视觉以确认的版本为准、Mock 不进线上产物）、仓库的转正技能和检查表全文（编码和评审角色没有 `read_skill`）。转正检查的结果记进 `promote.gateCheck`，只作 `gated` 的依据。`onProtoStage` 是留给走查（C2）的挂钩。
- **技能 `uidesign-promote`**（内置插件 `uidesign`）：交互、加载、媒体和上传、依赖、接口约定、上线门禁六类检查表。
- **独立页面**：空间设置 `uidesign.playground` 指向原型工作区仓库空间；`uidesign_proto_start(carrier: "page")` 在那里 `protos/<原型 id>/` 下做页面，数据写死，状态用地址参数（默认 `state`）切，不需要 `repoProto`。示例模板在 `test/fixtures/uidesign/playground/`。
- 测试：`test/uidesign-promote.test.ts`、`test/uidesign-playground.test.ts`。
## 2026-12-10：界面设计的页面快照（`uidesign_probe`）

- 页面能读成带计算样式的节点树了，两个来源结构相同：本人 Chrome 里的扩展（助手通道的 `read` 任务带 `probe`，登录态和真实数据都在），和宿主经 ai-auto-desktop 开的无界面浏览器（只开 omem 的预览地址和本机开发服务）。
- 采集代码只有一份（`src/uidesign/probe/collect.ts`）：扩展打包进注入脚本，宿主拼成源码文本执行。节点带选择器、相对父节点的位置、有意义的样式、按规范认出的组件和变体、源码位置、文字是否被裁；看不见的跳过，包装元素折掉，最多 5000 个元素。
- 工具 `uidesign_probe(target, selector?, via?)` 把快照存成句柄、截图存成产物，交给 `uidesign_check` 做页面检查；原型每出一版也用宿主这一路给每个场景截图和查页面。
- 这台机器没装 aad 时宿主这一路直接说“还没有页面快照”，服务状态提醒一次。
## 2026-12-10：原型的批注，成批交给处理者改（uidesign C1a）

- **一张表**：`uidesign_comments`（第 271 版迁移，PostgreSQL 升级脚本一起生成，进拉取）记原型的每条批注：原型内编号、版本、场景、选择器和定位、正文、图片、谁提的、来源（预览页、扩展、飞书、网页）、状态（待改、在改、改好了、关掉了）、在哪一版改掉、处理者的回话。代码 `src/uidesign/comments.ts`。
- **预览页上提**：属于原型的预览，转发层在页面里插一段浮层脚本（`comment-overlay.ts`，原生 JS、Shadow DOM），脚本和它的接口由宿主在 `/pv/<id>/__omem/` 下直接回（`comments-preview.ts`，用 A4 留的两个挂钩），按预览 cookie 认人：登录的人记账号，钥匙访客填名字。右下角“批注”展开侧栏，点选元素提、切版本和场景、看谁说了什么；元素上有编号标记，路由变了重摆，元素找不到时标记放在原来的位置。
- **扩展和网页**：扩展「选择」在原型预览页上多一个“提给原型”，带计算样式、间距和截图；网页接口 `/api/uidesign/protos/:id/comments`（列表、提）、`/api/uidesign/comments/:id`（改）、`…/comments/hand-off`（按批注改）、`/api/uidesign/comment-target`（扩展认页面）。
- **飞书**：版本消息发到飞书后记下消息 id；在它下面回复（不 @ 机器人）记成这一版的批注，带图片，不再交给助手。
- **按批注改**：`uidesign_proto_continue(comments=true)` 把待改的批注作为一批交给同一个处理者会话，标“在改”；处理者用 `uidesign_proto_comments(update=…)` 逐条标改好或留话；交新一版时改好的记在那一版、其余退回待改，版本消息列出改了哪些、没改哪些。处理者的技能 `uidesign-prototype` 加了“按批注改”一节。
- **权限**：能看原型所在空间的人和钥匙访客能看和提；改状态要是提的人、原型的发起人或本人。
- 测试 `test/uidesign-comments.test.ts`、`chrome/src/shared/pick-proto.test.ts`。

## 2026-12-10：界面设计的页面规则检查器（`checkProbe`）

- `src/uidesign/check/page-rules.ts` 的 `checkProbe(probe, spec)` 实现了：对一棵带计算样式的页面树（来自扩展、宿主的无界面浏览器或 Figma 节点）查 `token-color`、`spacing-scale`、`font-scale`、`raw-control`、`text-overflow`、`contrast`、`pattern-consistency`。纯函数，三种来源同一套代码；`pageCheckText` 出给 Agent 的文字版。
- 例外按页面路径（glob）和选择器（自己或祖先命中）；规范里“允许的覆盖”按 `where` 和属性放行；每条规则最多报 50 条，多出来的记数。
- 页面上判断不了的不查：`component-override`（拿不到组件默认值，只在源码检查里查）；和祖先同色的文字按继承处理；渐变、图片背景和整层 `opacity` 不参与对比度。
- 还没有调用方：页面快照的采集、存检查结果的表和工具在后面的包。测试 `test/uidesign-page-rules.test.ts`。

## 2026-12-10：一万片段以上的空间走向量图索引

- `src/search/vector-graph.ts`：usearch（可选依赖，`allowBuilds` 放行，经 CommonJS 入口加载，ESM 入口在 pnpm 目录里找不到二进制）的 HNSW 图，余弦、int8，连接数 32，查询看 512 个候选。每个空间一代两份文件：`<键>.g<代>.rows`（头 32 字节 `OMG1` + 按片段 id 排好的 int8 向量 + ids + scales）和 `<键>.g<代>.hnsw`（键是行号），`<键>.graph.json` 指向当前一代（模型哈希、日志位置、行数）。`GraphRows.open` 只把 ids 和 scales 读进内存，图用 `view` 映射。
- `MemoryIndex`（`vectors.ts`）新增 `graph: { min, build }`：过门槛的空间先找能用的一代，校验模型、日志下限、行数和抽样后打开，从 `vector_log` 回放（改过、删掉的行进 `masked`，当前内容进旁边的小矩阵 `delta`）；没有就照旧载入内存并排队建图，建好后下一次 `prepare` 换上并删掉旧一代和原来的 `.vec` 快照。检索时图给 `max(200, 2 × limit)` 个候选（再加最多 200 补被屏蔽的），从 rows 文件读回向量，按和矩阵相同的式子打分。`masked` 加 `delta` 超过该空间 5%（至少 5000）时建新一代；失败的空间一小时内不重试。
- 建图：`vector-graph-build.ts` 的 `buildGraph` 从库里按 id 分页读，边写 rows 文件边加进图，最后写指针；`vector-graph-worker.ts` 是检索进程派生的子进程（nice 10，一半核最多 8 线程），写 `<键>.graph.building` 标记，检索进程退出时不停。别的进程在建时只等它的结果。
- `read-worker.ts`：usearch 能加载时打开图，门槛默认 1 万，`OMEM_VECTOR_GRAPH_MIN` 改门槛或 `off`。`scripts/eval-retrieval.ts` 输出带上检索进程的 `vectorIndex` 统计。
- 效果（数字和对照组在 `docs/v2/evaluation.md`「向量图索引对照」）：T2 子集融合 nDCG@10 86.55 → 86.48；真实问题完整检索 150 个里 146 个前 10 条不变；向量一路跨全部空间 3.7 s → 0.43 s，内存 2.75 GB → 0.21 GB，`cache/vectors` 2.1 GB → 5.3 GB。
- 测试：`test/vectors.test.ts` 的 graph spaces。

## 2026-12-10：目录树：知识库文档原地更新，知识库节点变化只清相关空间

- `src/sources/catalog.ts`：知识库文档只改了标题（地址、节点、知识库都没变，最常见的情况）时 `retitlePage` 只改它的节点或副本叶子的标题和排序，放回原父节点（由下面更早的页面先建成目录的节点保留原排序键；新位置与邻居同级相同才整棵重建）。其他改动由 `patchCatalog` 调用 `rebuildHead`，按 `build` 的做法把该文档所在知识库（`wiki:<id>` 或 `wiki:?`）那一支从树里的行重新生成（行按 `rowOrder`、灰显节点按 `wiki_nodes` 顺序逐轮加入，用 `WikiData.kids` 索引），只在依赖其他分支的情况下放弃（“知识库互相挂靠”“同级排序相同”）。返回值里的 `others` 是位置跟着变了的其他材料（第二份副本成为节点本身），逐篇重算目录关注程度。
- 新增 `catalogWikiChanged(app, touched, {moved, added})`：只丢掉含有被改节点、其上下级或所在知识库的树；`moved` 时整空间重算只针对丢掉树的空间和没有缓存树的空间（`scheduleNodeLevels` 新增 `except`）；新读到的节点和读权限变化（`shift`）只逐篇重算其下材料。`scheduleNodeLevelsLater` 也带 `except`。`catalogRenamed` 不带 `touched` 时行为不变。
- `src/channels/lark-wiki.ts` `recordWikiNodes`：记录改动的节点、上下级、知识库，交给 `catalogWikiChanged`；带副本的新节点改为只重算这篇副本的目录关注程度，不再丢掉该空间的树。
- `catalogChanged`：没有空间的材料事件按材料原地更新（以前清掉所有空间的树）；带空间、id 不是材料的事件（设目录关注程度）不再丢树，调用方已在同一棵树上传过关注程度。`setAttention`、`fileWorkRecords` 对每篇改动的材料通知目录树。
- `scheduleNodeLevels`：材料删除时忘掉上次经过的位置，恢复时重新传关注程度（以前恢复的材料会留着删除前的值）。
- 测试：`test/catalog-incremental.test.ts` 随机等价测试加入两个知识库、两个域名、/docx/ 副本、位置未读取的页面、跨库节点、节点改名/新增/移动/无权限，每一步对比整棵重建和关注程度；另加五个确定性用例（原地改名、跨分支回退、副本升为节点后的关注程度、灰显节点的轮次顺序、跨库挂靠时最后一篇被删）。`test/node-levels-pass.test.ts` 第二个用例改为断言无关空间的树保持不变。
- 合成数据（1 万篇材料、2 万个知识库节点）上：整棵重建 130–290 ms；知识库文档改标题 4–5 ms，删除或恢复（重建一支）80–110 ms。
- `/api/diag` 的 `eventLoop.catalog` 新增 `clearedBy`（整棵丢掉的原因：空间变了（空间 id）、知识库节点、知识库节点移动、知识库归位、合并重复文档、拉取等）、`recentClears`（最近 30 次，带时间和空间，`*` 为全部）和 `buildsBy`（没有缓存 / 缓存过期），用来查还在整棵重建的来源。
- 常驻服务上按上面的原因计数查到两处还在整棵丢树：同一个上级无权限的知识库页面被定时刷新反复读到（`recordWikiNodes` 先把 error 写空再写回，每次都算“改了”，一个空间每分钟重建一次），改为只在能读和不能读之间变化时才算；空间的变更事件（设置、上级、代码索引、删除）以前丢掉所有空间的树，改为只丢这个空间的。
- 之后剩下的主要是爬取知识库时一次读到一个没人采集、下面也没有节点的新页面（灰显），每次都丢掉显示它上级的树（一个空间一两分钟重建一次）。现在这种调用（`recordWikiNodes` 只有新叶子节点、不带副本）在缓存的树上重建它所在知识库那一支（`addLeaves` → `rebuildHead`）；上级显示在别的知识库下面、树里已有同名键等情况仍丢树。过期的树被清掉时不再计入 `cleared`。`clearedBy` 的“知识库节点”带上变化种类（新节点、改名、移动、读权限变了、上级读不了、知识库名）和树里显示的是这个节点、相邻节点还是所在知识库。

## 2026-12-10：界面检查的结果存下来，接进交付和评审（uidesign B1c）

- **存下每次检查**：新表 `uidesign_checks`（一次检查）和 `uidesign_findings`（一条问题，带状态 open / fixed / ignored、备注、改的人和时间），进拉取同步，第 269 版迁移（PostgreSQL 升级脚本一起生成）。同一对象（`task:<交办>:T<n>`、`work:<交办>`、页面地址加场景）再查时沿用“忽略”：按问题 id 认，行号变了按规则、文件或节点、值认。代码 `src/uidesign/checks.ts`。
- **交付时自动查**：按修改项推进的交办里，`finish_task` 时这一项的提交改了界面文件、仓库空间有设计规范，宿主查这一项改的行（`src/uidesign/finish-lint.ts`）。有错误：这一项不算完成，工具报错并给问题清单；只有提醒：照常完成，提醒附在这一项上；连续三次被挡：放行，这一项上写“界面规范检查未过”给评审；规范读不了：不挡，写明没查。设置 `uidesign.lintOnFinish`（默认开，在“助手”区域）；没有规范的空间不跑 Git、不多花时间。
- **工具**（分组 `uidesign`）：`uidesign_check(probe)` 对页面快照跑页面检查并存下（页面检查器还是桩，B1a 在写；`target` / `baseline` 是对照检查的参数，先说明还没做）；`uidesign_findings` 列检查、读问题、批量改状态，忽略时 `exception: true` 生成一条规范的例外提议（不直接改规范），评审运行里只读；`uidesign_lint` 加 `save` 存成一次检查。页面快照的最小存取 `src/uidesign/probe-store.ts`（存在数据目录 `uidesign/probes/`，按空间限定），合并 B1b 时对齐。
- **接口**：`GET /api/uidesign/checks`（按空间、交办、运行、对象、种类）、`GET /api/uidesign/checks/:id`、`GET /api/uidesign/findings`（按空间和状态）、`POST /api/uidesign/findings/status`（批量），都只到看的人能读的空间。
- **评审项“界面规范”**：内置插件 `uidesign` 加档案 `uidesign-checker` 和技能 `uidesign-check`。Agent 档案的 frontmatter 现在可以写 `review`（标签、阻断级别、加入条件）：本人没在 `review.checks` 里配它时，它就是一个评审项（`src/agents/review.ts` 的 `offeredChecks`），本人的配置优先。评审条件加字段 `change.uiSpec`（有改动的仓库所在空间有规范）；`uidesign-checker` 的条件是它为真且改了样式或组件文件。按修改项推进的交办里，评审负责人的说明会列出满足加入条件的评审项。评审运行可用 `uidesign_spec`、`uidesign_lint`、`uidesign_findings`。
- **编码角色**：`coder` 加 `uidesign_lint`、`uidesign_spec` 和“界面规范”一节；`skills/omem/references/code.md`、`uidesign.md` 同步。
- 测试 `test/uidesign-checks.test.ts`（假 Agent 走一轮：`FAKE_UI_LINT` 让编码 Agent 先写出档位外的间距，被挡后照建议改）。
## 2026-12-10：仓库里的原型（界面设计协作 B2）

- **约定**：仓库空间设置 `uidesign.repoProto` 写这个仓库怎么出原型：`command`（带 Mock 起开发服务的预览命令名）、`paths`（原型可以改的目录）、`sceneParam`（地址里选场景的写法，含 `{scene}`）、`scenes`、`quickCheck`、`skill`、`promote`（只存）。保存时校验；发起时缺什么就列什么。代码 `src/uidesign/repo-proto.ts`。
- **一个原型**：表 `uidesign_protos`（第 269 版迁移）。处理者是内置插件 `uidesign` 的档案 `uidesign-prototyper`，做法在技能 `uidesign-prototype`。每一轮是标了 `uidesign.proto` 的 `agent` 运行（`agents/jobs.ts` 交给 `src/uidesign/protos.ts` 的 `runProtoTurn`）：第一轮从交办的工作区池租工作区、从主干开 `proto/<id>`、起固定 id 的预览；之后的要求沿用同一个 Agent 会话，工作区和开发服务不关。在做和等确认的原型，工作区不会被交办收回。
- **交版本**：`uidesign_proto_snapshot`。宿主先核对改动都在 `paths` 里（越界整版不收），再提交、跑 `quickCheck`、逐个场景请求开发服务、做源码检查；有页面快照的实现（`setSceneCapture`，B1b 注册）时再截图和调 `checkProbe`。检查没过的版本照存，标出来交给处理者定。版本存在 `uidesign_proto_versions`，消息发到发起的会话。
- **确认和交付包**：发起人和简报里的设计同学各收到一张“确认这一版”卡；确认后原型进 `confirmed`，宿主把交付说明（`uidesign_proto_handoff`）、场景、检查和改动的文件整理成 Markdown，存成运行产物并记进事项时间线。再交版本回到 `review`。
- **工具和接口**：主助手用 `uidesign_proto_start`、`uidesign_proto_continue`、`uidesign_proto_status`（发起人可要钥匙链接）、`uidesign_proto_comments`（批注还没做）；接口 `/api/uidesign/protos*`（列表、读、确认、放弃）。
- **成员**：新能力 `uidesign.proto`（空间，默认关）。成员发起要这台机器能放进沙箱；这一轮实际没进沙箱时在后端启动前失败（`runRole` 的新选项 `requireSandbox`）。
- **顺带修的**：内置插件 `uidesign` 和宿主的工具分组 `uidesign` 同名，加载插件时分组的工具被清空，成员拿不到任何 `uidesign_*` 工具（`src/plugins/registry.ts`）。
- 测试 `test/uidesign-protos.test.ts`，假 Agent 的 `FAKE_MODE=uidesign-proto`。没做：确认版本的静态构建、推送原型分支；同一仓库两个原型的预览会互相停掉。

## 2026-12-10：界面设计的源码检查（`uidesign_lint`）

- 方案 `docs/v2/ui-design.md` 第 12 节的 A5。检查器在 `src/uidesign/check/`，纯函数：`scan.ts` 从 CSS、Less、SCSS、Vue 单文件、JSX / TSX、HTML 里取出样式声明和模板里的原生标签，`values.ts` 读颜色和长度，`source-lint.ts` 按规范出 `Finding[]` 和给 Agent 的紧凑文字版。不加依赖。
- 五条规则：`token-color`、`spacing-scale`、`font-scale`、`component-override`、`raw-control`，级别取规范的 `rules`，没列的规则不查。组件 `overrides` 里列过的声明哪条规则都不报。`raw-control` 只认原生 button / input / select / textarea（含 checkbox、radio）和带点击的 div / span，别的 `insteadOf` 短语不查并在结果末尾列出。例外按 `file` 和 `selector` 生效，只写 `page` 的留给页面检查。
- 工具 `uidesign_lint`（新分组 `uidesign`，说明页 `skills/omem/references/uidesign.md`）：在运行自己的工作区里查，默认只报相对交办基线改动的行（`git diff -U0`，没跟踪的新文件整份），参数 `paths`、`base`、`all`。路径按真实路径判断，不能出工作区。只读。
- 还没接进 `finish_task` 和编码角色的说明（B1 做）；`loadSpec` 要等 A2，之前真实空间上都会回“没有设计规范”。测试 `test/uidesign-lint.test.ts`，夹具 `test/fixtures/uidesign/lint-spec.json`。
## 2026-12-10：界面设计规范库（uidesign A2）

- **放在哪**：一份规范是知识库里的 `library/_uidesign/<规范名>/`，随知识库的 Git 留版本：`tokens.json`、`components.yaml`（组件对照、允许的覆盖 `overrides`、`kind: custom` 的自有块）、`patterns/<id>.md`、`rules.yaml`（`extends`、规则、例外、容差）、`README.md`。缺的文件按空，只有 `tokens.json` 也能用。
- **读和校验**：`src/uidesign/spec.ts` 用 zod 校验，`SpecError` 带文件和字段（如 `components.yaml 第 1 项（Button）.overrides[0].where`，YAML 写法错时给行列）。`loadSpec(app, 空间)` 返回合并了继承的规范，没有规范时返回 null，规范读不了时抛 `SpecError`；按文件 stat 缓存，omem 自己写完清缓存。
- **继承**：token 逐键（档位整组替换），组件按名字（字段覆盖，`overrides` 追加），页面模式和规则按 id，例外追加，容差逐键，README 基础的在前。循环、继承自己、继承不存在的都报错。
- **空间用哪份**：空间设置 `uidesign.spec`；仓库空间不设时用所属业务空间的，分支和交办索引跟仓库。
- **工具**（新分组 `uidesign`，说明页 `skills/omem/references/uidesign.md`）：`uidesign_spec` 读（默认摘要，`part` 选 tokens、components、pattern:<id>、rules、readme，最多约 1.2 万字）；`uidesign_spec_propose` 只提议，一次一项（组件、自有块、覆盖、例外、页面模式、规则、token），带理由和材料引用，提议当时就校验。
- **接口和权限**：`/api/uidesign/specs*`（列出、读合并前后和原文件、写文件、写一整份 tokens、提议列表、接受、拒绝）。新能力 `uidesign.spec.edit`（全局，默认谁都没有，本人按人打开）管写文件和接受拒绝；读按能读的空间（空间用到的规范和它继承的）。接受时那一项在提议后被改过就 409。新表 `uidesign_spec_proposals`（第 266 版迁移，PostgreSQL 升级脚本和基线一起生成，留在本机不随拉取）。
- **示例**：`test/fixtures/uidesign/example-spec/`（示例商城，组件库 `@acme/ui`），后面的检查器拿它当样例。
- 测试 `test/uidesign-spec.test.ts`。
## 2026-12-10：预览经 omem 地址打开（界面设计协作 A4）

- **单独的预览端口**：设置 `preview.port`（可另配 `preview.host`、`preview.url`，改了要重启）后，omem 在那个端口上只服务 `/pv/<预览 id>/*`，把 HTTP 和 WebSocket 转给预览的开发服务，热更新照常。没配时这一功能关着，预览照旧只给本人经 `omem peer open` 看。实现在 `src/server/preview-open.ts`。
- **预览命令配合**：命令拿到 `OMEM_PREVIEW_BASE`（`/pv/<id>/`），用它设开发服务的基础路径（`vite --base "$OMEM_PREVIEW_BASE"`）；命令文字里没用到它的预览不提供路径转发。另有 `OMEM_PREVIEW_ID`、`OMEM_PREVIEW_PORT`、`OMEM_PREVIEW_URL`。
- **谁能开**：能看预览所在空间的登录用户，从 omem 拿一次性票（60 秒）；没有账号的人用钥匙链接（`?k=`，能看的人生成，1 小时到 30 天，只对这一个预览，可作废）。都换成只在 `/pv/<id>/` 下有效的签名 cookie（`src/agents/preview-access.ts`）。没权限、停了的给说明页。
- **隔离**：转发前去掉 omem 的 cookie 和授权头，开发服务的 `Set-Cookie` 限定在预览路径。主站这边，来源是预览端口的请求不算同源；预览端口开着时，`Sec-Fetch-Site: same-site` 又不是页面跳转的请求不认登录 cookie（`src/server/origin.ts`）。几个预览共用一个源、可以互相读，建议预览用和 omem 不同站点的域名。
- **访问时拉起**：因空闲或 omem 停止而停的预览，有权限的人打开链接时用同一个 id 重新起，先给等待页。记录在 `preview_records`、钥匙在 `preview_keys`，都只在本机。
- **挂钩**：`src/agents/preview-hooks.ts` 的 `registerPreviewRequestHook`（宿主直接回请求，给之后的转发层 Mock）、`registerPreviewHtmlHook`（往页面 `<head>` 后插片段，给之后的批注脚本），默认没有。
- **不只交办**：`output.worktrees` 里记了工作区的运行也能开预览。交办视图的预览多了“复制给别人的链接”。
- 测试 `test/preview-open.test.ts`；文档 `docs/v2/preview.md` 的“经 omem 地址打开”。

## 2026-12-10：设计助理（界面设计协作 A3）

- **档案和技能**：内置插件 `plugins/uidesign/` 带档案 `uidesign-assistant` 和技能 `uidesign-intake`。它跑在本人建的持续跟进规则上：认出群里的界面提问，按清单一次问清，对照规范，交简报，设计同学定了以后回群里。建法见 `docs/v2/ui-design.md` 5.2。
- **`uidesign_brief`**：分组 `uidesign`，只给点名它的档案。`covered=yes` 给设计同学一条带“不对，我来看”的知会，助手可以照规范答；`choice` 给带选项的卡片；`no` 给背景、链路和要定的那一点。卡片私聊发给设计同学，网页也能答，回答以 `[设计同学]` 开头回到这次跟进的会话。同一会话同一标题再交，旧卡片收回。
- **表和接口**：`uidesign_briefs` 记每份简报、状态、从提问到简报的时长和是否被推翻；`GET /api/uidesign/briefs`、`/:id` 按看的人能读的空间筛。
- **持续跟进能为成员做**：新设置 `knobs.forMember`（`save_situation` 的 `for_member`）。机器人先私聊问这位成员，他同意后每一轮都为他做，草稿确认、通知和简报卡发给他，读写按他的权限。规则空间要选他能读、能改事项的。换人后不能手动绑群，用 `instanceKey: chat`。
- **草稿确认发给成员**：“先给我看”的草稿卡原来一律发给本人；换成为成员做（规则的 `act_as` 加 `runAsFor: member`，或上面的持续跟进）时改发到成员私聊，只有他能点。
- 测试 `test/uidesign-briefs.test.ts`。没用真实模型跑过；规范库（A2）还没合进来时助手一律按没覆盖交。
## 2026-12-10：Figma 读写工具、插件存图片、连接共享给成员（界面设计协作 A1）

- **读（分组 `figma`）**：`figma_node` 把节点读成和网页检查同一种的节点树（`ProbeNode`：相对父节点内容区的 box、自动布局、填充、文字样式、圆角、描边、阴影、组件实例和变体、绑定的变量名），默认深 4 层、最多 8 层，结果超过 `max_chars` 从最深一层往上截；`figma_render` 渲染节点并存下来；`figma_tokens` 把变量整理成规范的 `tokens.json` 结构，非企业版回退到发布的样式；`figma_components` 列文件或团队库的组件集和变体取值。转换是 `plugins/figma/probe.ts` 的纯函数，对照检查和 Figma 插件以后复用。
- **写（分组 `figma-write`）**：账号页 Figma 多两项功能“写评论”（`file_comments:write`）、“写开发资源”（`file_dev_resources:write`）。`figma_comment` 在节点上发评论或回复，`figma_dev_resource` 把链接挂到节点上；以调用者的连接写，不走审批。内置插件的写工具每次写 `audit_events`，现在也在运行里记一条状态事件。`connect_request` 仍只读。
- **插件存图片和二进制**：`ctx.saveArtifact({ name, data, caption })`，有运行时存成运行产物（运行页可见、带 key 的地址），没有时存成调用者的存储文件（`/api/files/…`）；单个 20 MB。隔离运行的插件经 rpc 同样能用。
- **连接共享给成员**：平台包可以声明 `shareable`（目前只有 Figma）。连接的主人在账号页选只给自己 / 指定成员 / 所有成员（用户设置 `connectionSharing`）。成员自己没连时插件的 `ctx.connection()` 用共享的那条并带 `shared`，`whenConnected` 的工具也对他开放；用共享连接发的评论末尾写“（由某某经 omem 发出）”，审计的 actor 是调用的人、`connectionOwner` 是连接的主人。自己有连接（哪怕过期）时不借用。
- `whenConnected` 也认插件平台包所依的连接（Figma 工具跟着 `connect-figma`）。`ProbeNode` 加了可选字段 `name`、`vars`、`more`。
- 测试 `test/figma-tools.test.ts`、`test/plugin-artifacts.test.ts`；没有连真实 Figma。

## 2026-12-10：界面设计协作的方案

- 方案在 `docs/v2/ui-design.md`，未实现：设计规范库（token、组件对照和允许的覆盖、项目自有的块、页面模式、规则和例外）、设计助理（持续跟进规则加档案，交简报）、原型（主要在业务仓库的分支上改，Mock 在仓库这一层；也可独立页面或在 Figma 里画）、预览对成员和访客开放（`/pv/<id>/` 路径转发）、批注与快改、检查（写代码时的源码检查、页面检查、四层对照）、确认的原型转成正式代码、Figma 的读写工具和插件。
- 12-10 按本人的意见改过：不限制只用组件，覆盖和自绘都允许，质量靠检查；原型的主要方式改成在业务仓库里改；检查提前到写代码和交任务时；Figma 评论不用批准；改图层只做自己的 Figma 插件（`packages/figma-plugin`，最后一批），不用官方 MCP。
- 代码里这件事叫 `uidesign`，和技术方案的 `design` 分开。分包和并行顺序在文档第 12 节，要本人定的在第 13 节。

## 2026-12-09：写方案的角色改名 `tech-designer`，Figma 平台包补全读权限

- **角色改名**：内置角色 `designer`（写技术方案、评估别人的方案）改叫 `tech-designer`，把 “designer” 留给以后和视觉设计有关的角色。只换名字，说明和工具没变。
- **不兼容旧名**：流程文件或设置里还写 `designer` 的要手动改成新名；`agents.roles` / `roleModels` / `roleGroups` 里记在旧名下的 AI 选择、`library/_roles/designer.*` 的自定义和叠加设置不会自动跟过来。
- **旧角色名的迁移一并去掉**：12-03 `item-keeper` 并入 `item-follow` 时加的 `RETIRED_ROLES`、`currentRoleName`、加载时搬设置（`moveRetiredRoles`）、启动时并 overlay 和挪副本（`retireRoles`）都删了。旧名不再认：流程阶段或设备调用写 `item-keeper` 会报没有这个角色，按 `item-follow` 筛运行时看不到 12-03 以前记在旧名下的那些。
- **Figma 授权失败**：平台包的“读项目和团队的文件列表”申请的是 `projects:read`，Figma 已弃用，新建的应用勾不了，授权页直接报 “invalid scope for this app”。改成 `folders:read`。
- **Figma 多了四项功能**：读版本历史（`file_versions:read`）、读组件库（`library_content:read`、`library_assets:read`、`team_library_content:read`）、读变量（`file_variables:read`，仅企业版）、读开发资源（`file_dev_resources:read`）。官方文档里的 `selections:read` 在应用后台勾不到，没有加。都只读，各自在账号页打开；读成材料的仍是文字大纲和评论，这些接口由助手用 `connect_request` 读（平台包的说明里写了路径）。写权限没有申请，现在没有能写 Figma 的工具。
- **已连接后也能批量授权**：账号页里没打开的功能都是勾选框，下面一个“授权选中的 N 项”和“全选”，不用一项一项跳去平台；没连接时还是“连接”。
- **再打开一项功能时带上已有的 scope**：飞书的新令牌带着以前授过的，别的平台新授权会顶掉旧的，只申请新功能的 scope 会让已打开的功能失效。现在连接时把这条连接已有、且仍有功能在用的 scope 一起申请（`src/auth/connections.ts` 的 `scopesToKeep`）。
- **告诉主人要开通哪些 scope**：设置里平台应用的“额外的权限”一栏下面，列出这个平台各项功能会申请的 scope（`src/auth/apps.ts` 的 `appView`）。平台应用后台没开通的 scope 一旦出现在授权链接里，整次授权都会被拒。
- 测试 `test/platform-packs.test.ts`。

## 2026-12-09：主线程卡顿修复（同步 git、全文扫描、目录树、fork、检查点）

常驻服务一天记了 4858 条“事件循环卡了”，合计约 7800 秒。profile 里的大头有五类：整点 repo-sync 里的同步 git（110 秒里占 28 秒）；`scan` 全文扫描每次 10–25 秒，一天约 190 次；目录树一天整棵重建约 1600 次，每次 0.5–1.8 秒；fork 的耗时随进程内存涨（52 MB 时 1.3 ms，1.7 GB 时 51 ms，4.2 GB 时 119 ms），抓飞书时每分钟要起 375–557 个 lark-cli；每次远程升级前服务冻住 57 秒。下面按来源分条。

- **仓库同步和后台清理的 git 改成异步**：`refreshRepoSpaces`、`refreshBranchIndexes` / `indexBranch`、`recordCodeActivity`、过期清退的合并检查和后台各处 `worktree remove` 不再在主线程等 git。同一个共享仓库一轮只跑一次 `for-each-ref`（`src/core/git.ts` 的 `repoRefsAsync`），分支文件先查大小、每批最多读 100 个对象。过期清退待核对的分支记在原空间的 settings 里，中途重启接着核对。交互里的丢弃、工作区准备和基线内容读取仍用同步 git。远程命令（`peer-exec.ts` 的 `sh`，含升级）改用 `spawn`，超时、输出上限和截断不变。测试 `test/git-refs.test.ts`、`test/peer-sh.test.ts`。
- **大查询挪进只读子进程**：`scan` 的材料查询和逐行匹配都在检索读进程里做（`src/search/scan-lines.ts`），只带回命中行和上下文，十几 MB 的群聊全文不再传回主线程；回放按时间截断的聊天仍整份带回，由主线程先藏掉截断后的行。预算 60 秒，超时时提示缩小空间、时间段或换更具体的词。`read_source` 等按地址找材料时先按 URI 精确查（走索引），查不到才在子进程里做后缀匹配，方案的 URL 别名同样处理。空间详情的各表计数在子进程里一次算完，删空间先用 `limit 1` 看有没有内容。飞书阅读范围同步（`syncDocPublic`、`syncMemberDocAccess`）的候选查询也挪过去，新增 `sources_doc_token` 部分索引（第 265 版迁移，PostgreSQL 一起加）。测试 `test/stall-queries.test.ts`。
- **技能读盘缓存，定时任务错开整点**：`src/agents/specs.ts` 的 `readSkill` / `listSkills` 按 SKILL.md 和技能目录的 stat 缓存解析结果，两秒内改过的不缓存；omem 自己写技能后调 `forgetSkillCache()`，外面手改的下次读时按 stat 发现。`*/5` 到 `*/30` 的任务和每小时的 repo-sync 原来都在整点一起跑，现在默认从每小时第 1 到第 22 分错开起跑，repo-sync 改到第 5 分；库里还是旧默认值的行自动换成新值，本人改过的不动。设置页认得 `a-59/n`，照旧显示“每 N 分钟”。测试 `test/skill-cache.test.ts`、`test/schedule-stagger.test.ts`。
- **短命令交给常驻的小进程起**：`src/core/spawner.ts` 第一次用时 fork 一个小 Node 进程，之后 lark-cli、`gitAsync` 和 `git cat-file --batch`、ffprobe 和截图压缩的 ffmpeg、沙箱清理的 `du`、文档转换命令都由它起，主线程只发一条 IPC，结果和报错与 `promisify(execFile)` 一致。辅助进程退出或卡住不回 ping 时，在等的命令报错、不重发，下一次调用自动重启；5 分钟内退出 3 次，之后 10 分钟由主进程自己起。实测 RSS 4.2 GB 时起一个进程，主线程阻塞从 109.5 ms 降到 0.19 ms。飞书文档的图片下载全局同时最多 4 个。`omem diag` 的内存一节有 `spawner`。mock `node:child_process` 的测试用 `setSpawnerDirectForTests` 在本进程里跑命令。同步的 `git()`（`spawnSync`）没改。测试 `test/spawner.test.ts`、`test/spawner-wedge.test.ts`。
- **目录树增量维护**：材料变化时不再丢掉整个空间的树，`src/sources/catalog.ts` 的 `catalogSourceChanged` 在缓存的树上删掉旧节点、按顺序插入新节点，结果和 `buildCatalog` 整棵重建一样；知识库文档、被别的文档链接、聊天类型变了、同级排序键和标题都相同时才整棵重建。目录定级只给位置变了的那一条重算，`wiki_nodes` 在进程内缓存。绕过 `upsertSource` 改 meta、uri 或删除材料的地方（飞书文档、purge、合并重复、拉取）现在要显式通知目录树。`/api/diag` 的 `eventLoop.catalog` 记重建、补丁和回退次数，卡顿日志里整棵重建叫“目录树：整棵重建”。测试 `test/catalog-incremental.test.ts`。
- **群聊来新消息只重写尾部切块**：`upsertSource` 对聊天走 `patchChatIndex`（`src/sources/store.ts`），窗口位置和行都没变的切块连同向量、全文索引行原样保留，其余重写，结果与整段重切一致，对不上就退回整段重建。`persistChatMessages` 查材料不再 `select *`，每个材料只读一次文本，追加时不再整段 split，行号先用 `lark_messages` 记的。测试 `test/chat-index.test.ts`。
- **大群按月留作历史档**（2026-12-10 合入）：活群聊材料到 2000 行以上、来了新月份的消息时，原材料的 id、文本、行号、切块都不动，只把地址改成 `lark:<群>@<最新月份>`（同月已有历史档时加 `~2`），新消息记到一份继承空间、归档判断、关注级别、可见性和查看者的新活材料；启动 5 分钟后分批处理现有大群（`src/channels/lark-chat-roll.ts`，进度在 kv `chat_roll_migration`）。目录里跨月整份留下的显示“起始月 至 最新月”。读群聊的几处跟着改：挂着旧材料的事项同时挂上新材料；判断本人回过没有时，活材料晚于查询时刻才开始就连上一份历史档一起读；机器人补历史时每行标出它所在的材料；从地址取群 id 统一走 `src/channels/chat-uri.ts` 的 `chatOfUri`。测试 `test/chat-roll.test.ts`。
- **SQLite 检查点交给后台线程**：`src/core/wal-checkpoint.ts` 起一个 worker 线程，用自己的连接每 5 秒做一次 PASSIVE 检查点（WAL 在用超过 16 MB 时每秒一次，文件超过 64 MB 时每 10 分钟最多一次 TRUNCATE）。主连接改为 `synchronous = NORMAL`，`wal_autocheckpoint = 10000` 只作兜底，`journal_size_limit = 64 MB`。线程退出后自动重启，连续 5 次退出就只靠兜底。超过 200 ms 的写入和提交在卡顿日志里带 WAL 的用量（“WAL 已用 x MB、未写回 y MB（n 秒前），文件 z MB”），`/api/health` 多了 `wal` 字段。2026-12-10 补：WAL 文件在两次重置之间保持大小，忙时一直是 64 MB，所以用量改按检查点返回的 `log` / `checkpointed` 帧数乘帧大小（页大小从 WAL 文件头读，`walFrameBytes`）算，`wal` 多了 `usedMb`、`pendingMb`，没写回的超过 256 MB 也提醒；每秒一次的快档也改看在用的量，不再因为文件停在 64 MB 一直每秒跑。PostgreSQL 不变。SQL 基线的 `pragma` 加一。测试 `test/wal-checkpoint.test.ts`。
- **引用锚补建先让一轮**：`src/sources/cite-backfill.ts` 在第一片之前先让出一次事件循环，启动它的请求先回“running”。

## 2026-12-09：主进程堆采样（`diag.heapSampling`）

- **起因**：主进程的 V8 堆几天里有三次在 6–9 小时里从约 1 GB 涨到 3.5–4 GB，12-08 撞到 4.2 GB 上限崩了一次；其中一次没重启也降了回来，不像永久泄漏，现有指标对不出是哪类活动。整堆快照要停服务一分钟，所以改用采样。
- **做法**：开关打开后，服务启动时经 `node:inspector` 在进程内开 V8 采样堆分析（32 KB 间隔，只算存活对象，不开调试端口），每分钟看一次堆。
- **存什么**：堆超过 2048 MB 后每再涨 512 MB、以及到上限的 85% 时各存一份到 `cache/heap-sampling/abnormal/`，不自动删（每个进程最多 10 份）；每 2 小时一份到 `routine/`，留最近 12 份。文件名带时间、进程号和堆大小，旁边的 `.txt` 按文件和分配位置汇总存活内存和最常见的调用方。
- 代码在 `src/core/heap-sampling.ts`，配置 `diag.heapSampling`（默认关，归在“系统”），测试 `test/heap-sampling.test.ts`。

## 2026-12-09：附件压缩按内存排队，视频最大 4K

- **起因**：自动压缩同时开 8 个 ffmpeg 把一批 8K 短视频转 AV1，每个占 15–22 GB，247 GB 内存用完；机器没有 swap，内核一直回收页缓存，没触发 OOM，卡死约 40 分钟后重启。SVT-AV1 不认 ffmpeg 的 `-threads`，按全部核数开线程和帧缓冲：同一个 8K 文件实测 24 GB、近 1,900 个线程。
- **视频最大 4K**：长边上限是“保持原尺寸”或大于 3840 时，视频也缩到 3840（`VIDEO_MAX_SIDE`）；图片不受影响。
- **限线程**：ffmpeg 支持 `-svtav1-params` 时（5.1 起）加 `lp=min(核数÷并发, 6)`。8K 缩到 4K、lp=6 实测 5.5 GB，1080p 1.2 GB。
- **按内存排队**：每个文件先用 ffprobe 读尺寸，估算峰值（解码每像素约 64 字节、编码每输出像素约 600 字节，另加 512 MB）。可用内存减去预留（总量 15%，1–8 GB）和在跑的还要涨的部分，放得下才开始，否则进度里显示“等内存”；大于 2560×1440 的视频同时只跑一个。没有别的在跑、又等了 10 分钟还不够时，记为失败。
- **看门狗**：有 ffmpeg 在跑时每 2 秒看一次，可用内存低于总量 5%（512 MB–4 GB）就停下占得最多的那个，记为失败（“压缩时可用内存只剩 …”），其他文件继续。
- **中断后接着做**：中断时正在压的文件排到最后、单独压；同一个文件第二次在压时中断，记为失败、不再自动压，避免开机又卡死。计数存在作业的 `interrupted`。
- 代码在 `src/core/media.ts`，测试 `test/media.test.ts`；设置 → 占用 → 压缩附件的说明改了，正在处理的文件会显示“等内存”。

## 2026-12-09：第二次 PostgreSQL 全量后剩下的 26 条

- **第二次全量**：78 失败，减掉同一批文件在 SQLite 上也失败的（本机 Windows 的 EPERM、EFTYPE 等），只在 PostgreSQL 上的剩 26 条（第一次 315 条）。修掉 20 条，4 条单独跑能过，2 条没过（检索统计的 1 秒线、检索读进程）；明细在 `docs/v2/pg-suite-report.md` 第 8 节。
- **compat 与驱动**：`json_each` 改成可内联的 SQL 函数（60 万个元素 4.9 秒到 1.3 秒）；`json(x)` 换成 `omem_compat.json`，保持成员顺序并去空白，完全访问规则清单在 PostgreSQL 上找得到了；`json_compare` 补实数、整数版；explain 后面的递归 CTE 照常改写，驱动对 explain 不套输出约定；`group by` json_each 的值时一起分它的类型；表或列不存在时错误文字带上名字（只从服务端英文报错的固定格式里取）。
- **产品**：Pair 统计的时长先转 numeric 再排序取最大；整理批次和飞书历史补全排序；判断同一个 AI 或规则动作时不看 JSON 键的顺序（`sameJson`）；节点写入授权在代码里比范围，不再拿 JSON 文本在 SQL 里比；探测票据的类型转换不再依赖条件的求值顺序。
- **开着、要定的**：检索读进程在 PostgreSQL 上不是只读会话；研究“改后重跑”时修改队列先把发现标成已改好（两种库都有）；检索统计在 PostgreSQL 上 5.5–7.3 秒（文本存的 JSON 解析太慢，要过得改 jsonb 列或换统计来源）。

## 2026-12-09：只在 PostgreSQL 上失败的测试，按类修了四批

- **翻译层与 compat**（`src/core/sql-dialect/`、`compat.sql`）：条件位置的 `json_extract` 按 SQLite 真值转 boolean（`omem_compat.truth`）；UNION 同一列混着比较和其他值时比较转整数；sum/avg 里的 JSON 文本和类型看不出的列先转数值（`omem_compat.num`）；带位数的 `round` 走 numeric；coalesce 里有数值列时 JSON 分支取数值；`json_compare` 可以和文本比；JSON 路径支持带引号的键。strftime 格式里的字母文本加 to_char 引号：原来 `%dT%H` 的 `TH` 被当成序数后缀，`'%Y-%m-%dT%H:%M:%fZ'` 在 PostgreSQL 上全错，事项到期和临期查询因此失效。
- **驱动值形状**（`src/core/sql-driver/`）：numeric 结果（sum、avg、numeric 字面量、`json_numeric`）按 SQLite 读成整数或浮点，超出安全整数报 `range`；不带 AS 的 `json_extract` 投影、只投影一个 `json_extract` 的标量子查询、逗号连接的 `json_each` 值都按 JSON 类型返回。迭代器开着时同一连接上跑别的语句，先把剩下的行读进内存（每次 1,024 行）再执行，嵌套迭代也行。JSON 写入、构造和聚合输出和 SQLite 一样的紧凑文本（`omem_compat.json_minify`），对象成员顺序仍按 jsonb。约定写在 `docs/v2/postgres-driver.md`“值与错误”。
- **产品代码**：浏览器站点查询的宽松 GROUP BY 换成窗口函数每组取一行；记忆查重、运行故障指纹、近况消息查询不再用 NUL 当哨兵或分隔符；“有人找你”整理上下文时没有消息就不查（`Math.min()` 的 Infinity 绑不到 bigint）；记忆按最近召回排序写明 `nulls last`（PostgreSQL 的 desc 把 NULL 排前面）。翻译层加 `substr-negative`：`substr(x, -n)` 走 `omem_compat.substr`，负起点按 SQLite 从末尾数（前台找群里正在跑的规则就靠它，原来在 PostgreSQL 上永远找不到）。
- **兼容函数随升级更新**：`omem_compat` 不算进结构版本，`--migrate` 先在一个事务里把 `compat.sql` 按 `create or replace` 重放，再跑升级脚本；`--check` 报缺函数时提示 `--migrate`。函数体有变化时，同一个事务里重建所有用到 `omem_compat` 函数的表达式索引（PostgreSQL 不会自己重算，按索引查会漏行）。守卫 `test/pg-json-indexes.test.ts`：基线的每个 JSON 表达式索引配一条产品代码里的代表查询，要求在 PostgreSQL 上按条件用上；外键两边逐条对照。
- **测试写法**（`test/db-backends.ts`）：`sqlitePlan` / `postgresPlan` / `usesIndex` / `queryPlan`（PostgreSQL 上问“这个索引能不能按条件用上”：回滚的事务里删掉同表别的索引、把统计改成真实规模、关掉顺序扫描）；`failWrites` / `dropFailure`（SQLite 建触发器、PostgreSQL 建触发器函数，失败按 `sqlState` 加约束名比对）；测试自己建的目录用 `openHome` / `testHome` / `readyHome` 也分到自己的库（74 个 `boot(临时目录)` 的文件都改了），改写 `config.json` 的用 `writeHomeConfig` 保留 `database` 一节。只测旧版 SQLite 文件迁移和存 NUL 的标 `sqliteOnly`。
- **各批在 PostgreSQL 下的数字**（各自那一类的文件，改前 → 改后失败数）：翻译层 18 个文件 65 → 14、驱动 27 个文件 77 → 23、测试写法 45 个文件 87 → 36；剩下的分属别的类。

## 2026-12-09：现有测试整套能在 PostgreSQL 上跑（夹具和第一次全量归类）

- **夹具**（`test/global-postgres.ts`、`test/postgres-test-db.ts`）：`OMEM_TEST_DATABASE=postgres` 时 vitest 整个运行共用一个临时集群（`scripts/sql-pg-check.ts` 拆出的 `startPostgres`，Windows 上照样有看守进程），模板库按 `--init` 装好；`testApp()` 给每个 home 一个库，同一 home 再打开连同一个库。复制模板在 Windows 上要几秒，所以库放进池子：测试进程用 advisory 锁占住，进程结束后下一个进程经 `omem_test.reset()` 清掉插入过行的表、恢复种子和序列，结构被改过就重新复制。不设变量时一切照旧。
- **测试侧**：拿 SQLite 当对照的用 `sqliteTestApp()`；只测 SQLite 文件功能的（设备间拉取、占用扫描、旧版文件迁移、WAL）标 `sqliteOnly("原因")`。`OMEM_TEST_PG_DEBUG` / `OMEM_TEST_PG_LOG` 留失败 SQL 和服务端日志供排错。
- **第一次全量**（Windows 本机）：SQLite 56 失败；PostgreSQL 369 失败，其中 315 条只在 PostgreSQL 上。归类和分派建议在 `docs/v2/pg-suite-report.md`：测试侧 88 条已处理，其余主要是翻译层的布尔上下文和类型统一、数字取回成文本、NUL 字符、查询计划和触发器注入这类测试写法。

## 2026-12-09：选了 PostgreSQL 时服务真正用它；写契约收尾；真实 PG 测试能在 Windows 上跑

- **服务入口**（`src/core/database.ts`、`app.ts`）：`config.json` 的 `database.backend = "postgres"`（或 `OMEM_DATABASE_BACKEND`）时 `App.open` 打开 PostgreSQL 门面，检索读进程、导入进程、附件引用线程各开自己的连接。驱动没装、连不上、空库、没有版本记录或版本不符时服务不启动、也不退回 SQLite，错误里写原因和要跑的命令。去掉了“PostgreSQL 还在开发，服务不会用它”和启动时的 `setup-sql-driver` 事故。
- **初始化与升级**：`omem setup database --init` 只在空库上装 compat、基线、触发器和全文 DDL，写版本表 `omem_schema_version`；`--migrate` 按 `schema/postgres/migrations/<版本>.sql` 逐版执行，`scripts/upgrade.ts` 选了 PG 时自动跑；脚本由 `node scripts/sql-pg-migration.ts <版本>` 生成。守卫测试：`migrations` 超过 PG 基线版本而缺脚本时失败。现在基线等于 264，不需要脚本。
- **单写者**：`tx` 的 immediate 在 PG 上 BEGIN 后取事务级 advisory 锁，deferred 不取；`lock_timeout` 不配时默认 5 秒，同 SQLite 的 busy_timeout。
- **SQLite 专用的地方**：浏览器站点匹配两种后端都在应用层做；`miss_knowledge_query` 在 PG 上用 compat 里的同名函数；设备间拉取、`omem db`、占用扫描在 PG 上明确拒绝（`SqliteOnlyError`，HTTP 409）。去向表在 `docs/v2/postgres-driver.md`“服务入口”。
- **写契约**（`src/core/sql-driver/metadata.ts`、`sql-dialect`）：显式写了行号后经 `omem_compat.advance_identity` 推进序列；REPLACE 按 SQLite 语义（只有一个冲突键、没有触发器和指向它的外键时保留 DO UPDATE，否则删冲突行再插入），`columns.json` 加 `triggers` 和 `referencedBy`；REPLACE 两个分支都记插入历史；`exec` 脚本里的 INSERT 也更新 `lastInsertRowid`。修了 `credential_run_grants` 的 REPLACE 在行已存在时 changes 为 0（`credential-confirm.ts` 会误判授权没写进去）。
- **Windows 上的临时 PostgreSQL**（`scripts/sql-pg-check.ts` 的 `withPostgres`）：只听 127.0.0.1、随机端口和密码，复制一份模板集群加快启动，脱离进程树的看守进程在测试进程消失后停库删目录。`OMEM_PG_BIN` 要指向 PostgreSQL 真正的 bin 目录（osdk 的垫片 Node 起不了）。`installDriver` 不再对盘符根目录 mkdir。
- **测试**：`db-entry-postgres`、`sql-pg-write-contracts`（新）；本机 Windows 上 61 个相关文件 775 过、30 跳过；`sql-pg-diff-write` 的“段前快照缺少应用同步表”在 Windows 上超时，改动前同样超时。
