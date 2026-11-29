---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-11-29
---

## 跟进按干活的时间算预算，停下来也会被叫醒，能判定研究的发现、交给改，等推送的交付合成一问（2026-11-29）

- **起因**：研究的跟进开起来当天就停了。跟进的 8 小时预算是从开跟进起的墙上时间（`workBudgetStop`、研究关卡 `checkStudyGate`），过了以后跟进只能选“这一轮不跑”，研究里修复交办的新一轮被拦“需要本人加预算”；活都停了以后定时检查只看在跑的活，不再叫醒它。评审通过、等本人推送的交付不在跟进的材料里，“交办完成”卡一挂好几天没人提。认不认一条发现、挑哪些去改只有本人能做，跟进没有这两个工具，待判定的发现越攒越多。
- **预算**：`supervisor.ts` 加 `supervisorHours`：跟进自己各轮和它跟的交办、评审、工作运行的运行时长之和，从跟进开始算，研究的试验不算。工作集（`workers`）多认一类：研究里跟进开始以后发起的修复交办（`study_findings.work_id`），从第一轮起算轮数、时长和进展。进度卡写“工作用时”。
- **叫醒**：`supervisorFacts` 分出 `lastProgress`（运行事件、修改项、检查点、研究的试验和发现），`lastChange` 再加流程自己的记账。有活在跑时照旧比上次叫醒；活都停了时比跟进上次交报告（状态里的 `reportedAt`），跟进自己那一轮做的不算，流程记账不算。
- **交付**：`supervisor-report.ts` 的 `deliveriesForOwner` 列本任务的 `review-done` 卡，进跟进的提示和进度卡。askOwner 的问题可以带 `deliveries`（只能是这些卡），第一个选项是确认推送；本人选它时 `confirmDeliveries` 逐个答“确认并推送”，已经单独处理过的跳过，结果写进本人补充。
- **发现**：跟进多了 `read_ledger`、`revise_study_finding`、`queue_study_fixes`、`list_ai_backends`。宿主每轮列研究里待判定、已认可没交给改、排队等改的数。跟进只能动自己跟进的研究、推进中、本轮没交报告；判定只改状态（confirmed / rejected / later）、reason 必填，记成“跟进判定：…”；交给改要跟进的预算没用完。`queue_study_fixes` 加 `ai: { coder?, reviewer? }`，换研究范围的 fixAI（之后的修复都用它）。角色说明加了这几件事和“交办停在轮数预算时授权内用 continue_code_run 续上”。
- **验证**：`test/supervisor-deliveries.test.ts`（交付合成一问、选别的不推、停下来后有进展才叫醒）、`test/supervisor-code.test.ts`（两天没人干活照样能派、并行的各算各的）、`test/studies.test.ts`（跟进只判自己研究的状态、要依据、预算用完不交给改）。没用真实模型跑过跟进的新做法。`test/study-fix.test.ts` 的三条“改后重跑的实际运行配置”在改前的提交上同样失败，不是这次带来的。
## 飞书知识库：读取和整理分开、全天持续读、没读到的页面能看原因和重试；Wiki 目录名用中文（2026-11-29）

- **起因**：常驻服务器上 30 个已归入的知识库读了 2,740 篇、失败 2,410 篇。失败的绝大多数是早先登录失效时逐页记成失败并移出了队列（后来才改成暂停），只留下计数和前 50 条报错，看不到原因也没法重试；读取又被“前面读的还没整理完”卡住，一晚只读得动几个库。
- **读取和整理分开**：`lark-wiki.ts` 的 `handOver` 对整库爬取不再直接 `scheduleIngest`，改调 `deferDigest` 记进 `lark_kb_pending`。`lark-knowledge.ts`：`digestPending`（每晚按 `digestDocs` 分给各库，前一批还在排队的空间不交；本人要的全部交）、`knowledgeNightly`（定时任务 `lark-kb-read` 现在调它：先读一批、再交一批）、`tickKnowledgePace` / `pickForPace`（`readMode: steady`，每分钟的节拍里按间隔读几篇，分给最近一天按权重读得最少的库，固定份额是一天的上限）。读取不再看整理的积压。
- **失败逐篇记**：表 `lark_kb_failures`（空间 + 链接 + 页面 / 子页面列表为键，原因分类 `failureKind`、原文、试过几次、重新排队的时间），读到、已有或不是文档时清掉。`requeueCrawl` 把页面放回队首（读完的爬取重新变成暂停；正在读的拒绝），`retryFailures` 按知识库或全部重试，默认不重试旧版文档和已删除的。`backfillFailures` 启动时给没有 `tracked` 标记的旧爬取补记：走过（seen）、不在队列里、空间里还没有的文档页，原因取爬取自己留下的报错，取不到记“当时没记下原因”。
- **接口和界面**：`POST /api/lark/kb/digest`、`GET /api/lark/kb/:id/failures`、`POST /api/lark/kb/retry`，`PUT /api/lark/kb/settings` 多了 `readMode` / `steady` / `digestDocs`；远程命令 `lark-kb-digest`、`lark-kb-failures`，命令行 `omem lark kb digest` / `failures`。设置从知识库页搬到 设置 → 采集 → 飞书知识库（卡片 `lark-kb`）；知识库页首改成 发现 / 读取 / 整理 / 没读到 四行，各库显示待整理篇数、停住的原因、没读到的清单。两张新表都是本机的，不随拉取走。
- **Wiki 目录**：英文目录名来自角色说明里“目录用英文短横线”的要求，不是代码里的分类。`wiki-planner`、`wiki-organizer`、`ingest` 改成目录名用页面标题的语言、知识库文档写成的页面参照知识库的层级；ingest 任务里知识库文档带上“在知识库《…》的目录：A / B”（原件 meta 的 `wikiPath`）。`organizeNeeds` 多一类 `unnamed`：名字没有中文、下面的页面多数是中文标题、又没有 index 页的目录，整理运行（手动点的，或因散落、太挤自动起的）顺带让 `wiki-organizer` 改名或写 index，单为改名不自动起运行；`buildNav` 给固定路径 `cases` / `people` / `state` 显示中文名（`FOLDER_NAMES`）。
- **没验的**：真实飞书上的全天持续读和重试；真实模型按新说明给目录改名的效果。

## 删交办索引不再卡住主线程；备份失败经别的设备发到飞书（2026-11-29）

- **起因**：常驻服务器的服务日志里，确认交办（`POST /api/asks/:id/answer`）时“事件循环卡了”187 秒、97 秒，清理过期索引时 112 秒，每条 `delete from chunks where source_id = ?` 0.4 秒。是 `dropWorktreeSpace` 在一个调用里逐个 `purgeSource` 整个 `wt-` / `br-` 空间（插件仓库的交办几千个文件）。那台库大、有向量，页面不在缓存里时每份原件的删除都要读盘；本机 SSD 上同样的删除 30 份只要 19 毫秒，所以只改成批量语句不够。
- **改法**：`store.ts` 加 `purgeSources(app, ids, budgetMs)`（一个事务删到时间用完）。`dropWorktreeSpace` 返回 Promise、不会 reject：清掉成员和关联，设置换成 `{ repo, base, dropping }`，当场删 150 毫秒，没删完的每 10 毫秒再来一批，删完删空间；同一个空间再调用拿到同一个 Promise。`expireOverlays` 把带 `dropping` 的当作要删（重启后接着删），`sweepWorktreeSpaces` 跳过它，`codeIndexView` 不列它；`indexBranch` 重建同一分支时设置被覆盖，删除随之停下。`indexFiles` 的写入和删旧也每 150 毫秒让一次。调用处都是 `void`，命令行 `--drop` 等它删完。测试钩子 `setIndexSliceForTests`。
- **备份通知**：`notify.ts` 加 `setPushChannel(app, name, live)` / `pushesToOwner(app)`，主飞书机器人登记 `lark`。备份通知在这台推不出去时 `tellElsewhere` 依次问被备份的设备（连不上时跳过）和其他配对设备的远程命令 `backup-alert`（`from`、`title`、`body`，只通知本人，返回 `pushed`）。
- **没改**：日志里另外几处长卡顿不是这件事：更新命令前后约 50 秒（`POST /api/peer/exec`，接着就重启）、确认推送时同步的 `git fetch` / `git push` 约 18 秒、`scan` 的一条查询约 19 秒。

## 没有会话的提问变成通知时，点开就是能回答的页面（2026-11-29）

- 命令审批这类没有会话的提问，宿主发成通知，原来正文是给聊天渠道写的“回复‘批准’或‘拒绝 + 理由’”，链接却是首页（只有带表单的才去 `#/ui/<id>`），网页通知里既没按钮也没输入框。现在 `asks.ts` 的通知一律链到 `#/ui/<id>`（那里用 AskCard 回答，审批可写理由），正文用新的 `askNotice`：问题、选项和“打开这条通知……”，不再叫人回复。测试 `test/asks.test.ts`。

## GitHub 的日常开发工具、插件工具分组和补授权（2026-11-29）

- **工具**：`plugins/github/` 拆成 `api.ts`（调用、错误、`issueRef` / `repoRef`、功能表）、`access.ts`（`accessProblem`）、`checks.ts`（`commitChecks`、`verdictOf`，PR 对象的“检查”也用它）、`actions.ts`（`failedRunSummary`、日志的 302 和裁剪）、`read-tools.ts` / `write-tools.ts` / `ci-tools.ts`；`server.ts` 只做登记。共 25 个 `github_*` 工具，分进 `github`、`github-write`、`github-ci` 三组（`TOOL_GROUPS` 里先留空的静态条目，`doc: "github"`），合并仍在 `object-actions`，多了 `title` / `message` / `sha` / `delete_branch`。主助手 `tools:` 加了三组。说明页 `skills/omem/references/github.md`。
- **插件工具的 `group` 和 `rung`**（`src/plugins/types.ts`）：`group` 是插件 id 或 `<id>-<用途>`，不能占已经有别的工具的组；`registry.ts` 的 `groupTools` 按组填、记在 `LoadedPlugin.groups`，`releaseGroups` 卸载时清空（有 `doc` 的留空条目）或移除；隔离进程的工具声明同样带这两项。`rung` 由 `seedActionRungs(app, plugin, declared)` 种一次，和对象动作共用 kv `object_action_rung:<工具>`。GitHub 的合并、关闭、删分支、发布、删发布、手动触发、提交评审是 ask，取消运行是 report。
- **审计**：`withObjectActions` 多一个参数，内置插件的 `write` 工具（不是对象动作的）每次调用写 `plugin.tool.write`（`auditArgs` 只留短参数，正文记长度）。
- **补授权**：`connect-wait.ts` 的 `needConnection` 带 `provider`（默认飞书，飞书的文字和测试不变），等待记录按 provider 分；`connectionGranted` 对非飞书的 provider 也让本人接着做；新增 `needOutsideAccess`（只发平台页面，不登记）。插件上下文 `ctx.needAccess`（`registry.ts` 的 `asPlugin`，校验 provider 存在、link 是 https）。登录页对只能连接的平台（`connect-github`）从 `/api/auth/connections` 取功能，补授权的勾选照样出现。
- GitHub 平台包的功能改成：读公开仓库、读私有仓库、写：PR、issue、合并和 Actions（id 仍是 `merge`）、改工作流文件（`workflow`）、组织和团队（`read:org`）。补授权的链接带上已经有的功能。
## 推送后盯 CI，没过交回同一次交办接着修（2026-11-29）

**起因**：交办确认推送后就结束了，没有人看这个提交的 CI。GitHub 上的仓库推上去以后，CI 没过要本人自己发现再交办一次。

**改了什么**：

- **通用的 CI 提供者**：SDK 加 `CiProvider`（`match(remoteUrl)` 返回仓库键，`status(ctx, { repo, sha, branch })` 返回总状态、各项检查和失败摘要 `{ summary, signature, cause }`），`api.ciProvider`、清单 `permissions.ciProvider`；只在进程内运行。GitHub 插件的实现在 `plugins/github/ci.ts`：认 https、scp 式和 `ssh://` 三种远端，check runs 和 commit statuses 合起来判断（全是 skipped / neutral 算通过，没有检查时看排队的工作流），失败时读失败的 Actions 任务日志（302 的地址用宿主 fetch、不带令牌），去掉时间戳和颜色，每个任务留失败步骤附近和末尾，总长约 12,000 字符；取消、超时、起不来、网络错误、缺密钥算 `infra`。
- **宿主盯**（`src/agents/code-ci.ts`，表 `ci_watches`，不进同步）：确认推送、先推送验证、研究推送、接收目录手动推送之后建 watch；同一提交不重复，同一交办同一仓库同一分支是一条线（`lineage`），新推送取代旧的。每 30 秒看到点的四个，退避到 5 分钟，出错指数退避到 15 分钟；没检查 10 分钟记“没有 CI”，三小时没结果放弃并通知；重启后表里的接着盯。结果写进那一轮的运行事件和交办根运行的 `output.ci`。
- **没过怎么办**（`agents.codeCi`）：交办开着就加修改项（`ownerNote`，`by: "supervisor"`），已确认就在同一分支发起“修 CI：原标题”（`ciOf`、`ciLineage`，沿用 AI 和评审档位，该分支已有开着的交办时加到它上面）；像环境问题、同一签名修过还失败、到了 `maxFixRounds` 时出卡片“再修一轮 / 我自己处理”。手动推送的只通知。`redeliver: auto` 在交办完成出确认卡后，对 CI 修复的接续交办自动确认推送、对本人推送过的开着的交办自动再推送，失败留卡片。发起修复、自动推送、放弃都记审计。
- **入口**：工具 `code_ci`（status / recheck / stop / fix，`git` 组，受限运行的禁用清单里都加了）、`GET/POST /api/runs/:id/ci`、运行页分支栏的 CI 一行和“重新检查”、设置 → 推进工作 → 推送后盯 CI。

**没验**：没连真实 GitHub 仓库、没用真实交办跑过；自动再推送只测了条件和失败的路，没测成功推送。

## 托管运行的视图不放在 HOME 里（2026-11-29）

- 合并“沙箱运行跨重启”后，托管运行的沙箱目录（层的 pid 链接、两个 FUSE 视图）放在 `<数据目录>/agent-hosts/<id>.sandbox`。数据目录在 HOME 里时，HOME 下就挂着 FUSE；沙箱在无特权用户命名空间里把 HOME 挂成 overlay，内核拒绝下层里带挂载点的目录（`Can't make overlay mount … Invalid argument`），所有进沙箱的运行都起不来。`hosted.ts` 新增 `hostedSandboxRoot`：数据目录在 HOME 里时放到 `/tmp/omem-hosts-<uid>/<数据目录摘要>/`（本账号私有，不是就报错），否则仍在 `agent-hosts/`；`sweepAgentHosts` 两处都扫。`test/hosted-sandbox.test.ts` 加了数据目录在 HOME 里的一例，并在视图挂着时另起一个沙箱运行。

## 命令审批卡片显示完整调用，插件判定可选“以后不再审批”（2026-11-29）

- 原来插件判定（`judge`）的命令，卡片上的命令行用的是规则匹配到的子命令，判定类规则没有子命令，于是只剩程序名和参数摘要，审批人看不到在调什么。现在 `gateOperation` 把 `shownArgv(op.argv)`（`src/agents/command-args.ts`：沿用 `remote/redact.ts` 的敏感名，再加 jwt、accesskey 等；参数、请求头、赋值、JSON、地址、JWT、像密钥的长串）放进授权上下文的 `shown`，网页问题、飞书卡片、`command.ask` / `command.approve` 运行事件和唤醒提示都用它；有 `shown` 时不再显示参数摘要。
- 判定新增 `remember: { setting, value, label? }`（`credentials.ts` 的 schema、SDK 的 `CommandVerdict`）。卡片在“只这一次”“本轮对同一对象放行”之后加“以后不再审批”，`rememberChoice` 记它的序号，飞书按钮的值按序号对应 approve / run / always。选它：本次按 once 放行，`rememberJudged` 用 `withEntry` 把 value 加进被判定者的插件文字设置（`savePluginSettings`），写审计 `operation.remember`；失败只记运行事件。审批人或本人才能选。

## 规则以成员身份运行：任何同意过的成员、为成员做（2026-11-29）

- **不用列名**：Agent 动作的 `runAsAnyone`（只有本人能打开）不预先问人；运行第一次 `act_as` 某人（id、飞书 open_id 或唯一的名字）时私聊发同意卡片并跳过他，问过的人进规则页名单。`src/rules/run-as.ts` 的 `switchIdentity`、`runAsOf`、`syncRunAs`。
- **为谁做**：`runAsFor: member` 时换成谁就为谁做：工具调用的空间按他收窄（`callTool`），`operationWho` 的调用者是他（命令规则和 `approver: caller`），`notify` 发给他，插件工具看到的调用者是他（`asActing`）。默认仍是借登录给本人汇总，原有用法不变。换人状态放到 `src/rules/acting.ts`（`actingMember` 只管登录，`actingFor` 管为谁做）。
- **插件和静默动作**：插件 `ctx.runAs()` 返回名单、状态、`usable` 和主机器人下的 open_id（隔离插件经 `runAs` 调用）；工具可标 `members: true` 给成员用；`PUT /api/plugins/:id/settings` 改为人人改自己的值。静默排查的 Agent 动作也带上 `runAs`、`runAsAnyone`、`runAsFor` 和说明。规则页加了两个勾选项。凭据的 `ctx.userSettings` 是这个人自己的插件设置值（命令判定时就是调用者的），`ctx.settings` 仍是本人的全局配置。`test/rule-run-as-member.test.ts`。[以成员的身份运行](../../../docs/v2/rules.md)

## Linux 本人沙箱随托管轮次接回（2026-11-29）

- **断线后继续读写**：HOME 层的 `run/pid` 链到持有者文件，初值为 omem PID。宿主在起 Agent 前持锁将文件原子替换为宿主 PID。FUSE 在独立会话中运行，不监视宿主 PID，直到显式卸载。
- **正常退出与强杀**：Agent 正常退出时，宿主合回层并卸载视图。无论连接是否还在，非空收尾提示都以 JSON `{runId,text}` 写入 `agent-hosts/<id>.status`；omem 接回后处理退出或扫描时记入运行的 `status`，退出帧格式照旧。启动和每分钟扫描只回收持有者 PID 已消失的资源，卸载遗留视图并丢弃未合回的层。新开层时也会回收死 PID 的层。
- **验收与入口**：`test/hosted-sandbox.test.ts` 在本机 Linux 的临时 HOME/store 用真实挂载验证了接回后退出、断线期间退出和宿主被 `SIGKILL`。交接与回收见 `scripts/sandbox-lifecycle.py`，状态读写见 `src/agents/agent-host.ts`、`src/agents/hosted.ts`。[重启保持](../../../docs/v2/restart-hold.md) · [日常沙箱](../../../docs/v2/sandbox-everyday.md) · [三条验收用例](../../../docs/v2/acceptance.md#linux-本人沙箱)。

## 受保护的命令装在数据目录里时，沙箱运行起不来（2026-11-29）

- 数据目录在 HOME 里、本人运行进沙箱（数据只读视图）时，`commandMounts` 要把受保护命令的真实程序换成包装脚本，那个程序如果装在数据目录里（例如工具管理器装在 `<数据目录>/service/tools/…` 的桌面工具），只读视图里没有这个文件，bubblewrap 建不了挂载点，报 “Can't mkdir parents … Read-only file system”，所有后端都在开始前失败。`spawn.ts` 现在先算出命令的挂载，把落在数据目录里的目标（`command-mounts.ts` 的 `mountTargets`）一起交给 `openDataView`，视图给它们留空的挂载点（不可读）。测试：`test/sandbox-data.test.ts`“受保护的命令装在数据目录里时…”（Linux）、`test/own-sandbox.test.ts`。

## 跟进研究时补跑的试验能记进研究；方案等本人确认时进度卡写明（2026-11-29）

**起因**：一项研究的跟进在第 36 轮决定不再开新题目，转去整理结果。最后三次试验（重跑一个被挡住的样本、两个真实项目）是它用 `run_agent` 派的普通运行，不算研究的试验。跟进没有写研究记录的工具，小结只认研究自己的试验，它只好发卡请本人“恢复原小结”，这件事本人做不到。另一项研究里，两次交办写好方案、发卡等本人确认后停了五个多小时，进度卡一直写“按计划推进”。

**改了什么**：

- **`record_follow_trial`**（跟进角色专用，在 `supervise` 分组，`ROLE_TOOLS`）：把本长任务里派出、已经结束的 `agent` 运行记成研究的试验，带对象、检查、结果和摘要（摘要末尾加“跟进补跑，运行 r…”，`run_id` 指向那次运行）。试验归到研究最近的方向（先找进行中的，再找做完的，都没有就用最后一个），轮次是当前轮。这一轮的小结已经写完或跳过时，宿主以 `supervisor` 身份重开小结，原因写明补记的试验、要求只归并新的。小结正在写、但已经读过研究记录（`read_ledger` 时宿主在它的运行上记下 `ledgerReadAt`）时再记的试验，会让小结重新开始；还没读的照常等它读。没结束的运行、别的长任务的运行、已经记过的运行都拒绝。实现在 `src/studies/service.ts` 的 `recordFollowTrial`。
- **等你确认的方案**：`plansForOwner`（`src/agents/supervisor-report.ts`）找出待答的 `design-confirm` 卡里属于这件长任务的交办（按 `longTaskForRun`），进度卡多一段“等你确认的方案”，带方案链接。方案卡发出和方案被确认或退回时，`src/designs/work.ts` 当场刷新进度卡；跟进下一轮的材料里也多一段“等本人确认的方案”。
- **角色说明**：跟进研究时计划外的试验派出后，读报告核实，再用 `record_follow_trial` 记进研究。

**没验**：没用真实模型跑过；重开的小结在真实研究里是不是只归并新的试验，要看下一次。

## 拉取设备快照能断点续传，备份连续失败会提醒并拉长重试间隔（2026-11-29）

**起因**：一台 Windows 电脑每晚经中间设备备份常驻服务器，连续两周没成功，状态里先后是 `Invalid empty pathname`、“aborted due to timeout”、“terminated”。查到的是几件事叠在一起：

- **Windows 上解包失败**：`untar` 调的 `tar` 在服务进程里解析到系统自带的 bsdtar，它把没有 pax 名字的 tar 头按系统代码页读。Linux 上打的包里文件名是 UTF-8：中文名的页面在 GBK 下要么变成别的字，要么字节数凑不成合法字符，报 `Invalid empty pathname`，整次拉取失败。知识库里出现一个三个汉字的目录之后，每次传完都倒在这一步。
- **某一批附件永远拿不到**：`@fastify/compress` 会看流的前几个字节判断“是不是已经压缩过”，前两个字节像 zlib 头（RFC 1950）就原样放行，但 `Content-Encoding: gzip` 已经写上，对面按 gzip 解就报 `incorrect header check`，转发的那台再回 500。tar 流以第一个文件名开头，十六进制文件名里恰好 `80` 这一对满足条件：哪一批附件的第一个名字以 `80` 开头，这一批每次重试都失败，整次拉取跟着失败。缺的附件一多（两周攒了 3.9 万个，78 批）就容易撞上。
- **快照一次传不完就全部作废**：`GET /api/peer/snapshot` 每次请求现做一份、整份流式发出。中间设备转发一次请求总共只给 15 分钟（`/api/peers/:id/*` 的 `AbortSignal.timeout` 连响应体一起算）；常驻那台的主线程被成批的同步 SQL 卡住一两分钟时流就停住；中间设备是台空闲就睡眠的笔记本，睡着后只在收到网络包时醒十秒，中间一睡几分钟，转发的连接就断了。任何一种发生，已收到的几个 GB 全丢。
- **越失败越大**：`pull_since:<设备>` 只在成功后前移，两周的原件和运行事件攒到快照里，数据库部分从几百 MB 涨到 3.3 GB，更传不完。
- **攒大了合并时内存不够**：`prepareData` 改写引用时把每张表整张读进内存（`all`）。两周的 `run_events` 是 218 万行、1.2 GB 文本，进程涨到 2 GB 以上后崩溃，传完、解完也合不进去。
- **两份原件被认成一份**：对方把一份原件搬去别的空间后，原地址上又来了一份新的（两周里有 35 处）。`prepareData` 按“空间 + 地址”找本机对应的原件时，把新来的认成了本机还留在原地的旧的那份，旧的那份又按 id 认到自己：两份映射到同一个本机 id，`source_routes` 这种一份原件一行的表报 `UNIQUE constraint failed`。
- **合并里有一条查询每行扫一遍整张表**：2026-11-15 给合并加的“同一个 `sync_key` 本机已有就不再取”是 `not exists(select 1 from main.<表> k where k.sync_key = x.sync_key)`，而 `sync_key` 上的索引是带条件的（`where sync_key != ''`），这样写用不上它。三十万条飞书消息对十九万行，一次合并要跑一天以上。这是上次成功之后第二天加的，从那以后没有一次合并能跑完。
- **准备阶段也有一处每行扫整表**：整数主键的表（`memory_recalls`、`item_events` 等九张）逐行到本机库里找对应的行，写成一条 `sync_key = ? or sync_key = (配对过的) or 自然键` 的语句，带了 `or` 一个索引都用不上。本机 `memory_recalls` 补到十五万行后，十五万行对十五万行，一次备份光这一步就要几个小时。
- **失败后每 20 分钟重试**：每次都让对方重新生成整份快照，对方磁盘和主线程跟着变慢。
- **提醒没人看到**：三天一次的通知只进了备份那台设备自己的站内通知，那台没有推送渠道。

**改法**：

- **解包时告诉 bsdtar 文件名是 UTF-8**（`pull-transfer.ts` 的 `tarReading`）：`tar --version` 认出 bsdtar 就给列目录和解包都加 `--options hdrcharset=UTF-8`；GNU tar 不用。这一条只改拉取方，对方不用更新就生效。
- **对方把快照留在磁盘上**（`src/core/pull-held.ts`）：`POST /api/peer/snapshot` 开始生成并返回 id，`GET /api/peer/snapshot/:id` 看状态和大小，`GET /api/peer/snapshot/:id/data` 按 `Range` 取字节，`DELETE` 用完删除。文件放在数据目录的 `tmp/pull-held/<id>/`，tar 直接写文件，不经过服务进程；半小时没人问就删，最多留两份，服务启动时清掉上一个进程留下的。只有本人令牌能用，四个路由登记在 `settings-sections.ts` 的 `node` 一组。
- **拉取方分块取**（`pull-transfer.ts` 的 `fetchHeldSnapshot`）：每块 32 MB，一块中途断了从已写到的字节接着要，不从头来；等待从 5 秒翻倍到 1 分钟，连续 15 分钟一个字节都没收到才放弃（`FetchOptions.stallMs`）。对方重启丢了快照（404）就重新要一份，最多三次。对方是旧版本（`POST` 返回 404 / 405）时退回原来的整份流式下载。中间设备只转发，不用更新：它本来就透传 `Range` 和 `Content-Range`。
- **附件列表和每批附件**同样按“15 分钟内没成功才放弃”重试（`patiently`），原来是 5 秒、10 秒各试一次。
- **归档不再经过响应压缩**：`GET /api/peer/snapshot`、`GET /api/peer/snapshot/:id/data`、`POST /api/peer/files` 三个路由加 `compress: false`；转发路由（`/api/peers/:id/*`）对不是文本、JSON、脚本的响应设 `x-no-compression`，网页文件照常压缩。
- **拉取方自己也绕开**（对方和中间设备没更新时同样有效）：`fileBatches` 排每批附件时，第一个名字不取前两个字节像 zlib 头的（`readsAsZlib`），缺的全是这种名字时拿一个本机已有的文件排在最前；分块取快照时每块从已收到的、不可能是 zlib 或 gzip 头的那个字节开始要（往回退一到几个字节，重复的部分原样覆盖）。
- **合并按页读大表**（`pull-data.ts` 的 `paged`）：改写引用和评审发现编号的两处循环按 rowid 每次取两千行，读一页改一页。
- **按地址认原件时排除对方自己还留着的**（`prepareData` 的 `find`）：本机那份的 id 对方也有（在快照的 `sources` 或 `pull_source_keys` 里），它就是对方的那一份，不拿来顶替对方的另一份。`mergeLibrary` 先执行“跟着对方换空间”再写原件，旧的先腾出地址；地址上仍有本机另一份原件的，跳过这一份并在日志里说，不让整次拉取失败。
- **按 `sync_key` 去重走索引**（`pull.ts` 的 `knownBySyncKey`）：子查询里补上 `k.sync_key != ''`，查询计划从 `SCAN k` 变成 `SEARCH k USING COVERING INDEX`。
- **整数主键的表分三步找对应行**（`prepareData`）：先按 `sync_key`（带 `!= ''`，走那条带条件的索引），再按以前配对过的，最后按自然键，各是一条走索引的语句，语句每张表只准备一次。
- **备份的状态多记 `fails`**（`peer-backup.ts`）：连得上但拉取失败的连续次数。满 3 次通知一次（之前只按“3 天没成功”），之后仍是每 3 天一次；失败后的重试间隔按 20 分钟翻倍，最久 6 小时（`backupHoldOff`），手动 `--now` 不受限。只是连不上时照旧每 20 分钟看一眼。备份目录 `.pull-tmp` 里一天以前的 `omem-pull-*`（拉到一半被杀掉的进程留下的半份快照，每份几个 GB）在下一次拉取前删掉。

**没改的**：通知仍只发在备份那台设备上（`notify`）；那台没有机器人或通知出口时还是只在它的站内通知里。跨设备转发提醒会让一台设备能在另一台上给本人发消息，和 `PEER_DENY` 不让别的设备调 `notify` 的约定相冲，留给本人定。跨进程的续传（上一次进程留下的半份文件下次接着用）没做：一次拉取之内能续就够用。

测试：`test/pull-resume.test.ts`（两个节点之间放一个会掐断响应的转发器：每块传 100 KB 就断，下一块从断点开始；15 分钟换成 300 ms 验证放弃；对方丢了快照重新要；旧版本对方走整份下载；`Range` / 416 / 最多两份 / 半小时清理；`fileBatches` 的排法）、`test/peers.test.ts`（名字以 `80` 开头的附件经中间节点取回来是原样的 tar）、`test/pull-incremental.test.ts`（4500 条运行事件跨页改写引用；对方搬走一份、原地址来一份新的，两份都在各自的空间；`knownBySyncKey` 的查询计划走索引）、`test/pull-untar.test.ts`（手工拼一个只有 UTF-8 文件名的 tar 头，默认的 tar 和 Windows 自带的 tar 都要解出中文名）、`test/peer-backup.test.ts`（连续三次失败通知一次、重试间隔、成功后清零）。

## 沙箱卡片：主目录的层、登记命令，HTTP 规则的来源（2026-11-29）

- `web/src/components/SandboxSettings.vue`：新行“主目录的改动”读 `GET /api/security/sandbox` 的 `overlay` 和 `layers`，每层按人列出大小（`lib/sandbox.ts` 的 `layerRows`、`fmtBytes`，成员名字取 `/api/users`），“清空”确认后调 `DELETE /api/security/sandbox/layers/:identity`；`overlay.ok` 为假时写原因。卡片说明和 `/tmp` 那行改成写时复制、按这件事保留之后的说法。
- 新组件 `ProtectedCommands.vue`（放在同一卡片“你登记的命令”）：读写 `/api/security/protected-commands`，整份保存；表单的格式检查在 `lib/protected-commands.ts`（`parseCommand`：`~/` 去掉、拆词去重、名字和变量名格式、不收 `OMEM_`），服务端的拒绝留在表单下；403（本机直接打开、不是本人登录）只说明，不给重试。
- `OperationRulesSettings.vue`：HTTP 规则多一个“请求来自”（任何来源 / Agent 直接发的 / 执行器里的命令 / 浏览器里的），对应 `match.source`。文档截图 `settings-sandbox` 带上示例的层和登记命令。

## 已信任的插件也刷新自己播种的技能（2026-11-29）

- `src/plugins/registry.ts` 的 `seedSkills`：原来只有内置插件刷新技能库里自己播种、没被改过的副本（`canUpdateSeededSkill`，按技能库 Git 记录里 `omem: add/update skills of plugin <id>: …` 那次的内容逐文件比），数据目录和链接的插件只补缺，插件里的技能改了也到不了技能库。现在信任状态是 `trusted`（含永久信任、按目录信任的链接插件）的也刷新；`changed` / `required` 和不带代码的场景包仍只补缺（信任的代码指纹覆盖 `skills/`）。
- 技能库里同名、但不是这个插件播种的副本不刷新：要让它跟随插件，整目录移出后重新加载插件补进来。测试 `test/plugin-dev.test.ts`“技能：没信任时只补缺…”。

## 精简每次运行的说明：经验过门槛，技能说明按相关度带（2026-11-29）

起因是常驻服务器上最近 800 次运行的 `prompt` 事件：几乎每个后台角色都固定带 8 条共享经验和约 2,700 字的技能目录（会话摘要的角色说明只有 366 字），主助手的技能目录约 8,800 字，其中每行有 80 多字是技能文件的路径。

- **经验过门槛**：`runner.ts` 的 `taskLessons` 原来按余弦取前 8 条共享偏好与经验、前 12 条自身经验，只要求余弦大于 0，所以总是取满。现在还要过 `memory.lessonFloor`（默认 0.55，比被动召回的 0.60 低一档：按 `docs/v2/evaluation.md` 的校准，0.55 留下约九成相关的）。自身经验 12 条以内仍然全带；没有向量时仍取最新的。
- **经验带编号**：说明里的经验行写成 `- 经验 mem:<id>（主题）：内容`，末尾一句说明用到了照常引用、不对就用编号更正。以前这些行没有编号，召回统计里 `via = lesson` 的“用到”只能是 0。偏好不带编号。运行页“偏好与经验 N 条”改成数行，不再把目录提示算进去。
- **技能行不带路径**：`skillIndex` 每行只有“名字：说明”。技能有附带文件时，`read_skill` 的结果写出它所在的目录。
- **技能说明按相关度带**（`src/agents/skill-suggest.ts`）：每个可用技能的“名字：说明”算一次向量，按文本哈希存在 `<数据目录>/cache/skill-vectors.json`（换向量模型后重算），后台补齐。`skillSuggestReady` 为真（开关开着、有向量模型、每个技能都有向量）时，`prepareRun` 让技能目录只列名字、分组只列“组名「标题」N 个”（主助手改用角色自己挂的技能作为带说明的那几个），并在 `PreparedRun.skillSuggest` 里留下已经带了说明的技能。任务运行（`runRole`）和对话每一轮（`sessions.ts` 的 `skillsForTurn`）用任务或消息的向量取余弦过 `agents.skillSuggest.threshold`（默认 0.55）的前 `limit`（默认 4）个，作为“可能用得上的技能”附在消息后面；对话里给过的记在 `skillSeen`，不重复。复盘的回放轮次不参与。
- **还要比别的技能明显更近**：上线后看到，技能有几百个、向量模型又整体打分偏高（bge-m3）时，任何一段文字都能找到 4 个过了 0.55 的技能，每次都带满。现在除了过门槛，分数还要比全部技能对这段文字的平均分高出 `agents.skillSuggest.standout` 个标准差（默认 3.5，设置卡片里“要比别的技能明显更近”）；技能少于 30 个时没有分布可比，只看门槛。常驻服务器上 393 个技能的实测：平均分 0.44–0.49、标准差约 0.04，前几名在 0.57–0.63；按 3 个标准差时 5 次里带了 0–2 个，其中刚过线（3.0–3.4）的两个并不相关，相关的那个是 4.0。附带的每条说明截到 120 字。每次算出来的结果记成运行的 `skills` 事件（技能总数、平均分、标准差、前 6 名的分数和是否带上），用来对照和调门槛。
- **没有条件时的退路**：没有向量模型、向量还没算完、插件向量提供者不能看本人的个人空间、或 `agents.skillSuggest.enabled` 关着时，目录是原来的写法（只是没有路径）。
- **设置入口**：设置 → 检索与记忆 多一张“每次运行带上的经验和技能”卡片（`web/src/views/settings/Search.vue`，`#set-run-context`）：`memory.lessonFloor`、`agents.skillSuggest` 的开关、门槛和个数、`agents.promptLog` 的开关和天数。`agents` 下这两个子键单独提交，不带整个 `agents` 对象。
- 没验的：门槛没在真实的技能说明上校准，没用真实模型看过“只有名字时会不会漏用技能”。上线后先在“看提示词”里对照。

## 运行页能看提示词原文，Agent 页列表分组和搜索（2026-11-29）

- **看提示词**：`sessionPrompt` 发出的 `prompt` 事件带上这一轮的说明和消息原文，`addRunEvent` 落库前把原文交给 `src/agents/prompt-log.ts`：按内容的 sha256 前 32 位存成 `<数据目录>/prompt-log/<前两位>/<哈希>.gz`，事件里只留 `kept: { system, message }` 两个哈希。同一份说明（后台角色几分钟跑一次）只有一个文件，再用到时刷新修改时间；超过 `agents.promptLog.days`（默认 14）没用到的由 `main.ts` 每小时清一次；单条超过 40 万字截断。这些文件只在本机，不进拉取和备份。
- **接口和页面**：`GET /api/runs/:id/prompts/:seq` 返回 `{ via, systemSent, system, message, kept, expired, days }`，只给本人和这次运行为之工作的人（说明里带着那个人的偏好和经验）；`GET /api/runs/:id` 的 `can.prompts` 告诉页面能不能看。运行页和编码交办页“上下文”卡每个角色一行有“看提示词”（`web/src/components/PromptViewer.vue`）：说明和消息按 `#` / `##` 标题分节，列字数和占比，可搜、可看原文。接上原会话的轮次没有再发说明，存的是当时一个新会话会收到的那份，页面写明。
- **Agent 页分组**：内置角色按用途分七组，定义在 `src/core/config.ts` 的 `roleGroups`（新增角色要放进一组，`test/role-groups.test.ts` 检查每个角色恰好在一组），`GET /api/roles` 按组的顺序返回并带 `group`。档案 frontmatter 加 `group`（最多 24 字，本人自己的分组，`save_agent` 也能写），只决定列表怎么排，不进提示词、不影响选型。
- **搜索**：列表顶上的搜索框按名字、用途、分组名筛档案和内置角色，搜索时各组都展开；技能标签下按名字、说明、用途、分组名筛，结果跨分组平铺。折叠状态记在浏览器的 `localStorage`（`omem.agents.groups`）。

## 豆包 CLI 跟随角色的“完全访问”（2026-11-29）

本人自己的运行里，Agent 页给角色开了“完全访问”时，豆包 CLI 也用 `--permission-mode always_allow`。以前只有会写的角色和本人沙箱里的 `sandboxed` 轮次才这样，巡检这类不写文件的后台角色即使开了完全访问仍是 `ask_risky`，遇到风险操作会在本人的豆包客户端里弹确认。访客的轮次照旧用 `ask_risky`。`src/agents/own-sandbox.ts` 的 `runAccess`，测试 `test/full-access.test.ts`。

## 版本号读自 package.json（2026-11-28）

`omem --version`、ACP 和 MCP 的 `clientInfo` / 服务名里的版本原来写死成 `0.0.1`，发 0.0.2 后仍报 0.0.1。现在统一由 `src/core/version.ts` 的 `packageVersion()` 读包的 `package.json`（源码和 `dist/` 两种位置都认）。

## 重启不打断正在跑的一轮（2026-11-28）

- 运行里经 `runRole` 跑的 ACP 一轮（交办编码、评审检查、跟进、课题试验、流程阶段等）的 Agent 放在 Agent 宿主下（`src/agents/agent-host.ts`）：omem 起一个启动器，启动器以独立会话起宿主后退出，宿主不在 omem 的进程树里，PM2 重启 omem 时停不到它。omem 经数据目录 `agent-hosts/` 下的套接字（Windows 是命名管道）说 ACP（`src/agents/hosted.ts` 的 `HostedChild`，帧格式在 `host-frames.ts`）。设置 `agents.restartHold`（默认开，留 5 分钟）。
- `omem serve` 退出前先把宿主交出去（`detachHostsForShutdown`），再给正在回答的工具调用最多 5 秒（`src/server/http.ts` 的 `drainToolCalls`）。宿主在 omem 不在时让 Agent 照常跑：记下这一轮的 `session/update`，压着 Agent 问的权限，它对 omem 的调用在宿主的本机代理里等（MCP 地址和 `OMEM_URL` 都改成代理）；到时没人回来就取消这一轮、停掉 Agent。
- 重启后运行的处理函数照常重跑，`openAcpOnce` 先按运行、角色或检查（`AgentRequest.hostSlot`，runner 填）、AI 和目录找留着的宿主（`claimHost`）：接回后重放输出（重启前已上报的只拼回复），发 `_omem/await_turn` 等原来那个 `session/prompt` 的结果，不重发提示。Agent 的旧工具令牌核对哈希后代表新的一轮（`tools.ts` 的 `aliasToolToken`），沙箱的 `/tmp` 沿用启动时那个。对不上的宿主停掉。
- 表 `agent_hosts`（本机，不同步）。宿主持有的后端会话在清理账上记成宿主的 pid，活着时不会被清理；启动时和每分钟清一遍（`sweepAgentHosts`），只经套接字让宿主停，不按 pid 杀。
- Linux 本人沙箱的资源交接、正常退出与强杀回收见[托管沙箱](#linux-本人沙箱随托管轮次接回2026-11-29)。直接启动仍由 omem 收尾。
- API key 中转、出网隔离、云端 HTTP 工具、对话和后台复用会话、探测沿用原有启动方式。
- Agent 在 omem 第一次连上宿主之前就退出时（沙箱挂载失败、命令没登录），宿主留着它的 stderr（最多 64 KiB）和退出码，等 stderr 读完、omem 连上后按顺序交出（`src/agents/agent-host.ts`）。以前宿主只转发给已连上的 omem，启动失败的原因丢掉，运行只报“Agent 进程退出（1）”或 10 秒没有活动。
- 测试：`test/agent-host.test.ts`，`test/fake-acp-agent.ts` 加 `FAKE_MODE=gap`；`OMEM_TEST_HOSTED=1` 让任何测试经宿主跑（`test/helpers.ts` 默认关）。设计在 `docs/v2/restart-hold.md`。

## 沙箱可读取已有本地仓库的远端副本（2026-11-28）

跨设备拉取后，本机记录每份仓库副本所属的空间。即使本地工作区有未提交的修改，本人和获准成员也能在沙箱中读取副本里的远端版本。重复拉取同一版本沿用原登记。实现见 `src/core/pull-repos.ts`，联合验收见 `test/pull-complete.test.ts`。

## 本机沙箱按身份保存 HOME 并提供只读资料（2026-11-28）

普通 HOME 修改和缓存保存在身份层，每个进程独立写入。状态接口给出大小和回退原因。代码、原件和产物经只读视图访问，成员按空间、原件和运行权限筛选。宿主预览仍从本人的交办页面启动。见 `docs/v2/sandbox-everyday.md`。

## 插件工具能改自己的设置（2026-11-28）

- 插件工具的 `ctx.saveSettings(patch)` 保存这次调用的人的几项插件设置，校验和 设置 → 插件 相同（`null` 恢复默认），返回保存后的值；在 omem 里运行和隔离运行的插件都能用。以前要改自己的名单只能引用宿主内部模块。实现在 `src/plugins/blocks.ts`（`pluginContext`）、`src/plugins/sandbox.ts`（`settings.save`），测试在 `test/plugins.test.ts`、`test/plugin-sandbox.test.ts`。
- 凭据插件一份声明里的命令从最多 32 条放宽到 128 条（`src/agents/credential-registry.ts`）：内网命令行多的插件已经用满 32 条，再加一条整个插件会加载失败。

## 从录制里挑一个需要批准的网页请求（2026-11-28）

- 本人说某一步的接口要审批，助手从远程或扩展录制中挑一个请求。`propose_operation_rule` 把数字、UUID 和哈希路径段换成通配，并按请求体条件核对目标、读请求和噪声。
- 本人点“启用”后，规则才排进现有操作规则，aad 随即能查到对应的主机和方法。卡片和规则保留录制来源。实现见 `src/remote/operation-rule.ts`，验收见 `test/recording-rule.test.ts`。
- 旧放行规则限定正文字段时，取消审批草稿可以不限正文，也可以限定另一个字段。录制中的取消请求同时满足两条规则时，启用后优先审批。

## 本人登记受保护命令（2026-11-28）

本人通过 `/api/security/protected-commands` 管理没有凭据插件的工具。Linux 沙箱按当前身份隐藏登记的登录目录和变量，获准的调用走同身份执行器。声明格式与例子见 `docs/v2/command-gate.md`。

## 沙箱通过执行器使用桌面（2026-11-28）

每个获准运行有独立的 aad 网络与后台进程。网页远程查看沿用原来的访问授权，只连接本轮的托管浏览器。

## 出网规则可以限定来源（2026-11-28）

HTTP 匹配可限定 Agent、执行器或浏览器。本人 Git 执行器中的 OpenSSH 经授权的 CONNECT 隧道到远端。

## 卡片预览画出 Markdown 表格；沙箱设置页跟上执行器（2026-11-28）

- `scripts/card-preview.ts` 画之前把 Markdown 元素里的管道表格换成表格组件（每列 125px、每页 5 行），手机宽度下和客户端一样要横着滑；以前画成原样的竖线文字。在卡片搭建工具的手机视图里核对过客户端：JSON 2.0 的 Markdown 表格每页 5 行带翻页，每列约 125px，四列在手机上只露出前两列多一点。`skills/omem/references/owner.md` 的 `fold` 写明 fold 里的明细一项一行或只留两三列，列多的放成 fold 外的 `table`；`docs/v2/lark-cards.md` 同步。
- 设置 → 安全 → 运行的沙箱（`web/src/components/SandboxSettings.vue`、`web/src/lib/sandbox.ts`）：加“只让这些运行进”“这些不进”两个多选（`agents.ownSandbox.includeKinds` / `excludeKinds`，选项是运行类型的中文名）；“默认藏起来”分清 omem 的数据目录和插件命令的登录（以前每一项都写成数据目录），能展开看常用登录文件和浏览器资料的清单（`defaults.loginPaths`，配置了 `loginPaths` 时用配置的）；帮助文字改成执行器之后的说法，“你加的可写目录”不再让人把登录目录加进来。操作规则卡的说明写明进了沙箱的运行里绝对路径和改过的 PATH 也落到垫片上，没进沙箱时才拦不住。截图 `settings-sandbox` 重拍。
- `src/agents/own-sandbox.ts` 的 `canonical` 在 Windows 上按盘符路径的规则拆不存在的路径：以前把它当 POSIX 路径拆，成员账号下还没建的状态目录被判成“越界或含符号链接”，`scripts/doc-screens.ts` 在 Windows 上给演示成员登录时就退出。Linux 上不变。

## 跟进对修改项答 later / skip 是放下或不做（2026-11-28）

- 跟进在报告的 `answers` 里回答修改项问题（`task:…`）时，宿主一律当作“重做，做法是这段回答”。跟进写 `later` 想放到以后，结果修改项变成待做、指示是“later”，交办续轮时编码会照着这个空话去改（11-28 osdk 研究的 5 项和一轮 PATH 修复）。现在 `answerWorkerQuestion` 认 later / 以后再做 → 放到以后，skip / 不做 → 不做，理由取这条回答的 `basis`；同样的回答再交一次不报错。报告 schema 的 `answers` 说明里写了这个用法。`test/supervisor-code.test.ts`。

## 跟进等模型空位不再往话题里发（2026-11-28）

- 跟进的一轮等模型空位（`hasRoom`）、后端刚出故障被排后（`downReason`）、服务商排队或限流（`isRetryableAgentError`）时，原来等满 `queueTimeoutMinutes` 就停止本轮，往话题里发“等待超过 10 分钟，本轮停止”，这一轮的事件也随之丢了。现在这类等待留在队列里每分钟再看一次，不限时长、不发话题（`supervisor.ts` 的 `waitForAi` 分 slot / retry / owner）；中途断了的轮次悄悄重试三次（`output.silentRetries`）后才在话题里说；设置、登录、额度用完照旧。每次尝试各等自己的 `queueUntil`。`test/supervisor.test.ts`。

## 最高思考强度多给空闲时间（2026-11-28）

- 后端的空闲看门狗原来一律按 Agent 档案的 `idleTimeoutMs`（默认 10 分钟）。Codex 在 xhigh / max 时会十几分钟不出声地思考，11-26 到 11-28 有六次运行在工具返回后被判“超过 600 秒没有任何活动”停掉，一次停在它刚要回答的时候，其中两次是长任务跟进。现在 xhigh 乘 2、max 乘 3（`src/agents/spawn.ts` 的 `idleTimeoutFor`），`openAcp`、命令行后端和豆包 CLI 都按它算。代价是真卡住的运行要多等一会儿才停。`test/stall.test.ts`。

## 研究可以重新交给跟进（2026-11-28）

- 研究退出跟进后，或 `longTasks.auto.studies` 关着时，本人可以在事项页的流程块点“交给跟进”（`POST /api/items/:id/flow/follow`，权限 `flows.operate`），用设置里的跟进 AI 新开一份跟进（`source_generation` 加一）。`ensureAutoFollow` 多了 `explicit`：本人要求的不看自动开关，也不受之前退出的限制，设置不对时直接报错。
- 研究的补挂和重新交给跟进共用 `adoptStudy`（`src/studies/auto-follow.ts`）：等着的选方向、验收结果改问跟进；退出后已经发给本人的“下一轮”卡先撤回，再问跟进，不会有两张。
- 研究里改缺陷的交办（没有 `codeChain`，不向哪个助手汇报）没有跟进时，修改项改不好就直接问本人。交给跟进时，`handOwnerTasksToFollow`（`src/agents/code-tasks.ts`）把这些还没答的改成等跟进，关掉本人的卡；自动接管编码交办（`followCodePlan`）也调它。
- 跟进交报告时，`askOwner` 里带 `task:` 编号的问题，修改项必须还在等跟进（`submitSupervisorReport` 校验）。同一轮里已经重做或放下的那项再问本人，本人答了也落不到任何地方。卡片发出后修改项才变的，本人的选择照样记成补充并叫醒跟进，不再整张卡报 409、丢掉选择。
- 流程视图多了 `supervisor`（`{id,status,ai}`），流程块显示由谁跟进，旁边是“不用跟进”或“交给跟进”（`web/src/components/ItemFlow.vue`）。

## API key 的每分钟限额和英语课程的网页（2026-11-28）

- 设置 → 后端与模型 → API key 每一行多了“每分钟限额”：`web/src/components/AiKeyLimits.vue`，整体和按模型的 RPM / TPM、最近一小时排队、各模型这一分钟的用量；保存走 `ai.providers[].limits`，清空传 `null`（`AiModels.vue` 的 `plain` 现在带上 `limits`）。
- 插件设置的 `source-spaces` 字段在 `PluginSettings.vue` 里是多选。英语练习页：`plugins/english/web/LessonCard.vue`（课程卡，`?lesson=<日期>` 打开）、`MaterialLink.vue`（“出自”，经外壳打开 `#/sources/<id>?from=&to=`）；页面工具 `english_lesson_get` 读某天的课程，不带答案。文档截图 `english-lesson`。

## 英语陪练的默认读范围和跨设备出处（2026-11-28）

- 材料空间留空时沿用档案读范围，选定后可读所选空间及插件自己的空间。读范围从 `src/plugins/blocks.ts` 的 `materialSpaceScope` 看起。
- 设备拉取重排聊天行号后，开题时按本地行号核对单行出处，题目和画像都保存完整行号区间。见 `plugins/english/materials.ts`。

## 英语陪练用材料出题与今日学习（2026-11-28）

- 从 `plugins/english/server.ts` 看题目、口语简报、评价及每日课程，从 `materials.ts` 看引用核对与去重。表达跟着画像里的知识点复习，语音模型收到匿名简述。
- `src/plugins/settings.ts` 和 `src/agents/runner.ts` 限定材料读取范围。规则 `plugins/english/rules/daily-lesson.yaml` 初次导入停用；启用后每天准备课程并用宿主通知发链接。页面数据约定在 `docs/v2/plugins.md` 的“材料出处和今日学习”。

## 研究里改缺陷的交办归研究自己的跟进（2026-11-28）

`longTaskForRun`（`src/agents/supervisor-code.ts`）认交办的事项上开着的研究跟进；`followCodePlan` 不再因为“来自流程”给研究的每个修复交办各起一件跟进（事项有研究方向即算研究）。常驻服务器上线自动跟进时，服务启动补挂给两个研究的 11 个修复交办各起了一件跟进，同时排了十几轮强模型，已改回。

## 交回的报告只存报告本身，网页上折叠（2026-11-28）

`run_agent` 的报告交回会话时（`src/agents/wakes.ts` 的 `returnChildReport`），会话里那条消息的正文只有报告；“按报告给本会话写回复……stay_quiet”这段说明放在 `meta.wake.note`，`meta.wake.report` 记下是哪个 Agent、哪次运行。助手那一轮看到的内容没变：`renderMessages` 把说明拼回报告前面，署名“<Agent> 交回的报告（宿主转交，不是本人说的）”；摘要和 `read_conversation` 也按这个署名，不再记成“助理”。问答页把交回的报告、多 Agent 工作里各轮的报告和定时唤醒都收成一行，点开看正文；旧数据里正文带着说明的，展示时去掉说明只留报告。这类消息本来就不发到飞书。

## “用一句话改”的规则卡：倾向不写成规则，提醒被挡住的指定 AI（2026-11-28）

起草角色 `ai-policy-writer` 只把“禁止 / 别用 / 只用 / 必须用”这类话写成 `use` / `deny`；“优先 / 尽量 / 可考虑”放进草稿新加的 `prefer`，卡片上单列，不改范围。预览（`src/agents/ai-policy-proposal.ts`）在长任务跟进用的 AI 或角色默认 AI 会被新规则挡住时加一段提醒，起草时也把这些指定告诉起草角色。卡片上的具体 AI 写成“Codex · gpt-6.2-astra · xhigh”（原来是 `ai:codex · · high`），后端去掉“(ACP)”，每个类别的范围、顺序、兜底写在类别的框里，不再用飞书上画成半宽、值另起一行的字段块。

## 回扫：分几次做完的事，中间的进展算接着往下（2026-11-28）

`roles/outcome-reviewer.md`：盯发布、等部署、交办的一轮这类如实报告做到哪一步、之后助手自己接着做的回答标 `next`，不再标 `supplement`；`supplement` 只留给漏了原话要的、说做完其实没做完、运行没出结果的。

## 回补时回扫一段接一段（2026-11-28）

`src/agents/outcome-review.ts` 的运行交完一段、回补还没完时立刻排下一段，不再等巡检的下一个节拍（原来一刻钟只跑一段，每段三四分钟）。这一段一次回答都没交时不接着排，留给巡检。

## 研究正常完成后再来一轮（2026-11-28）

从 `src/agents/auto-follow.ts` 读起。正常完成后再开研究，新一轮有自己的任务书和预算，上一轮的报告和进度保留在原话题。已选择“不用跟进”的研究继续由本人确认方向。

## 研究、编码交办与多 Agent 工作自动跟进（2026-11-28）

从 `src/agents/auto-follow.ts` 读起。自动跟进记录工作来源，首版任务书随报告生效。原会话可退出，之后仍能查到已作出的决定。三类工作各有独立开关，编码交办另按拆分和轮数判断。进度卡、可编辑的必问清单和每轮报告在 `src/agents/supervisor-report.ts`。

服务启动时同时补挂研究和编码。编码交办即使没有活跃运行，只要当前轮还在等确认或等修改项答复，重启时也会按原门槛补挂一次。等待中的研究关卡随退出操作交回本人。研究流程的运行阶段可在 `done: confirm` 旁写 `confirm: supervisor`，详见 `src/flows/engine.ts`。

## 沙箱在启动前报告后端与命令的登录目录冲突（2026-11-28）

从 `src/agents/credential-registry.ts` 的 `checkBackendCommandState` 读起。本人、成员及借用账号启动 Linux 沙箱时检查两个路径是否相同或互相包含。冲突时提示分开供给独立凭据或改用其他后端。

## 登录目录重合的凭据插件可注册（2026-11-28）

从 `src/agents/credential-registry.ts` 读起。注册接受后端与命令的状态目录相同或互为父子。本人关闭沙箱时可照常使用这类登录。

## 按运行类型分批启用沙箱，分开后端与命令登录（2026-11-28）

从 `src/agents/own-run.ts` 读起。非空的 `includeKinds` 只隔离列出的本人运行，`excludeKinds` 优先。飞书 CLI 在执行器里使用本账号的登录，常见浏览器资料加入默认隐藏清单。凭据插件分别供给后端与命令状态的例子见 `examples/plugins/acmeauth`。

## Git 远端与子模块更新使用本身份的登录（2026-11-28）

`src/agents/git-command.ts` 供垫片和执行器共同识别 `git remote update` 与 `git submodule update --remote`。这两类更新与 fetch 共用执行许可和命令审计。查看、添加或删除 remote 仍按本地操作处理。

## 执行器恢复命令登录变量（2026-11-28）

`src/agents/command-executor.ts` 为 gh、npm 等命令恢复各自的登录环境，受信任的凭据插件可按子命令声明 `loginEnv`。本人使用后端档案或宿主环境中的值，成员只使用本账号的值。

## 沙箱命令使用本人授权的额外目录（2026-11-28）

从 `src/agents/own-sandbox.ts` 的挂载计划读起。执行器沿用启动时确定的工作区权限，额外仓库可通过 cwd 或 Git 的 `-C` 使用。后端状态、隐藏路径和各命令自己的登录仍分别隔离。

## 沙箱保留 npm 的源设置（2026-11-28）

从 `src/agents/sandbox-npmrc.ts` 读起。Linux 本人和成员沙箱把用户 npm 配置作为只读快照挂回原位，保留源、作用域、代理及 CA 设置，去掉登录字段。私有源需要认证时由明确授权的执行器处理，或由本人安装。

## 本人沙箱的登录路径与运行类型（2026-11-28）

从 `src/agents/own-run.ts` 读起。挂载工作区后再遮住登录文件、SSH agent 套接字和插件状态，设置可替换内置路径或排除指定类型的本人运行。`src/agents/egress-run.ts` 将本人沙箱接入已有的 all-sandboxed 出网模式。命令启动从 `src/agents/command-executor.ts` 读起，同身份的命令使用独立沙箱和流式管道，原有借用流程保留。

## API key 检查等待分钟额度（2026-11-28）

- 从 `src/core/ai-keys.ts` 读起。对同一个接入点试调用 OpenAI 和 Anthropic 两种格式时，共用分钟额度。轮到请求发往上游时才开始计 30 秒超时，`rpm: 1` 时第二种格式可以等到窗口释放后完成检查。

## 决策等不到 API key 分钟额度时的处理（2026-11-28）

- 从 `src/core/decision.ts` 读起。所有决策模型都来不及等额度时，按决策失败处理。配置 `fallback: general` 时改问通用模型，配置 `fallback: none` 时按否处理。等待超时仍不计入提供方故障，设置页试用会显示等待超过时限。

## API key 的分钟限额（2026-11-28）

- 在 `ai.providers[].limits` 设置 RPM / TPM，可按模型名或接入点 ID 覆盖。同一 key 和请求模型共用滚动 60 秒窗口，按到达顺序排队，收到用量后修正预占。实现从 `src/core/ai-rate-limit.ts`、`ai-request.ts` 读起。
- 中转收到明确的分钟限额时保留连接，按原 key 和模型最多等三轮。决策时限不够就跳过。运行记等待秒数，设置接口给出最近一小时的等待和各模型窗口用量。入口见 `src/core/ai-relay.ts`、`decision.ts` 和 `src/server/http.ts`。

## 用 /跟进 开启和管理长任务（2026-11-28）

从 `src/agents/supervisor-command.ts` 读起。在工作话题发 `/跟进` 看进展，进度卡显示由哪个 AI 跟进。跟进消息沿用主助手署名，设置项名为“长任务跟进用的 AI”。

## 群工作话题接收斜杠开头的补充（2026-11-28）

从 `src/channels/lark-bot.ts` 的群话题入口读起。发起人在工作话题直接发接口路径或目录名，会按原文追加到任务书并立即唤醒。路径的首段即使是后端名（如 `/claude/settings.json`），群入口与会话收件也都按补充处理。其他已注册命令和选择 AI 的命令仍按群消息原有的 @ 规则处理。

## Codex 启动流量（2026-11-28）

- omem 启动的 Codex 关闭 `plugin_discovery_prefetch`。ACP 用 `CODEX_PATH` 给原本选中的 Codex 传启动参数，CLI 后备和额度查询直接传同一开关。仍可按需浏览和使用插件。

## 云端后端调工具（2026-11-28）

- 试验、编码和评审、带工作区或要求运行本机命令的阶段只走本机后端。流程用 `by.run.local: true` 声明；入口见 `src/flows/engine.ts` 和 `src/agents/runner.ts`。
- 云端工具凭据按活动运行续期。名单外的调用返回本轮工具及用途，无头 GET 可用 next 继续。工具失败事件写截断脱敏的原因。角色说明按 HTTP 名单裁剪。见 `src/agents/cloud-tools.ts` 和 `instruction-sections.ts`。
- 试验、阶段和研究发现可随结果交 `evidence_text`，宿主保存为文本产物并引用。飞书 `msg:om_…` 能定位到可读聊天原件的一行；误用事项参数、试验编号或飞书 token 时提示正确工具。见 `src/agents/tools.ts`、`artifacts.ts`。

## 进度块的任务行对齐（2026-11-28）

- 运行页“分头在做的”、事项和工作页“在做的”（`ProgressBoard`）：同一块里的任务行共用列宽（`.pg-tasks` 定列，各行 `subgrid`），结果列至少 6em，产出列不再随“已接受”“29 条取舍”“阻塞”的宽度左右错开；圆点对齐标题第一行，不再在产出占两三行时掉到中间。研究的试验行在列里缩进（圆点平移、标题加内边距），不加宽圆点那一列。演示数据上 1440 和 390 宽度核对过，没有溢出。

## 回扫回答代替每晚复查：按件判、两种新标注、任务类型、查数记录；工作文件可以改路径（2026-11-28）

- 设计在 docs/v2/reply-sweep.md。发出满一天的回答按会话分段（一个会话当天的回答，最多 15 次一段，几个短会话可以一起，一次一个运行，同一会话按时间先后），`outcome-reviewer` 读整段对话交 `review_reply_outcomes(tasks)`：分件（能接上之前的件）、每次回答的标注和缺的是什么、件的结论、类型、主题、查数记录。原来按信号挑三十条复查的逻辑去掉了（`reviewCandidates`、`pickForReview`、随机抽查），`replies.outcome.review` 去掉 `sample`，`max` 改成每天最多回扫几次回答（默认 200），`batch` 默认 15。
- 标注：“被追问”拆成“接着往下”（`next`，算有用）和“要补充”（`supplement`）；第一遍小模型也用新的六种，旧的 `followup` 照原样留着、数据页单列。回扫同意记 `checked_pick = 'sweep'`，不同就改判（`revised_by` 是“回扫（模型）”），会盖过此前模型的改判，不碰本人的和表情的。
- 新表 `reply_tasks`、`task_types`、`data_queries`，`reply_outcomes` 加 `task_id`、`missing`、`swept_at`、`sweep_tries`，都随拉取同步。类型两级，起始为空，回扫自动建（一段最多三个，本人删掉过的不再建），本人可改名、挪层级、合并（件跟过去）、删除（`/api/task-types`）。
- 回补：`POST /api/replies/sweep {since, until?, limit?, perDay?, reset?}` 先补登记更早的回答（标“没判”），从最早的开始扫，到条数上限或扫完就停；`reset` 清掉那一段回扫的结论、件和查数记录。`GET /api/replies/sweep`、`/api/reply-tasks`、`/api/data-queries` 看进度和结果。两回都没交结论的回答按第一遍留着。
- 数据页：“谁触发的”显示飞书姓名（`askerOf`：成员按邮箱认成成员），模型名归一（`modelKey`），“回扫过的”“回扫同意第一遍的占比”“还没回扫的”。
- `move_file`（“收进材料”组）和 `POST /api/sources/:id/move` 的 `path`：工作文件改路径或空间，id 不变，移动记录写着从哪条路径到哪条。数据相关的放法（`数据/数据源目录.md`、`数据/观测计划/`、`数据/采集/`、`数据/查数/`、`数据/报表/`）写进 `roles/_common.md` 和技能 data-sources、observation-plan。

## 跟进命令沿用话题的 AI 写法（2026-11-28）

从 `src/agents/supervisor-command.ts` 读起。创建任务和更换跟进的 AI 都用 `parseAiSpec` 按发起人解析后端、别名、组、设备或密钥。任务保存选中的具体 AI。指定后端时，英文目标另起一行。模型简称有多个候选时，回复会列出完整型号。

## 飞书工作话题的暂停和结束命令刷新原卡（2026-11-28）

从 `src/channels/lark-bot.ts` 的群消息入口看起。发起人可以在工作话题直接发送 `/跟进 暂停` 或 `/跟进 结束`。接收机器人按群和话题定位任务，命令沿用空间写权限校验。只有在该话题向机器人提问或接着发附件，才会延长两分钟的附件跟随时间。

命令、HTTP 和卡片按钮在 `src/agents/long-tasks.ts` 保存变更后共用一次刷新。原卡在暂停后显示“继续”，结束后收起全部操作按钮。

## 跟进汇总卡上的修改项决定（2026-11-28）

从 `src/agents/supervisor-report.ts` 的汇总卡回调看起。本人选择的做法记入修改项和长任务补充。助手已经让同一项重做两次时，本人仍可决定继续，下一轮沿用长任务剩余预算。

## AI 规则和组有了网页（2026-11-28）

- 设置 → 后端与模型 多一个子页“规则”（`web/src/components/AiRules.vue`）：顶上“用一句话改”（`AiPolicyPropose.vue`，起草运行好了在原处出确认卡，运行 id 存在标签页里，回来接着跟）；“任务类别”（`AiClassRules.vue`）一类一行，点开改能用的组或 AI、排除、先后、只用这些，看规则来源、近 7 天用量和被排除的角色默认 AI，整份 `PUT /api/ai/policy`；“AI 组”（`AiGroups.vue`）整份 `PUT /api/ai/groups`。
- 规则里的写法（`backend:` / `model:` / `ai:` / `key:`）在页面上一律换成人话、用下拉选（`web/src/lib/ai-policy.ts` 的 `selectorText`、`AiDenyPicker.vue`）；冲突标记按服务端 `policyReason` 的读法在前端算一遍（`scopeReason`）。
- 原来“默认 AI 与档位”的三档编辑和后端里的“适合做什么”（任务选型候选）去掉，改由 AI 组编辑：第一次保存前编辑器从旧档位和候选预填（`effectiveGroups`），保存后服务端清掉旧的两处。通用页只列各组并链过去；旧链接 `?card=tiers` 落到 AI 组。
- 后端点开后多了“命令别名”（自动命令词灰色只读，自定义的存在 ACP 那份配置的 `aliases`）和“在哪些 AI 组里”。保存任务选型后有 `guidanceWarning` 时提示并可“转成规则”。
- Agent 页：档案的“默认 AI”换成“能用的 AI”（`AgentAiScope.vue`：`class`、先用的 AI、`ai.use` / `deny` / `strict`）；内置角色的默认 AI 下写它那一类的范围和冲突。决策页加“按类别选 AI 的结果”（报告的 `routes`）。
- 服务端只加了一处：`GET /api/ai/policy` 带 `backends`（每个后端的程序、key、不用问后端就知道的模型、自动命令词，`policyBackends`）。

## 回复结果把成员说的话记在他名下；取不到的指标不再每个节拍都重取（2026-11-28）

- 成员和机器人的会话里，他的话只带 `userId`、不带 `speaker`，判断回复结果时被当成“本人”说的；飞书里那份同样的话前面带着机器人的 @，去重认不出来，每句话出现两遍。决策模型看到的是“本人又问了一遍”，夜里复查也会误报“本人之后在那里自己答了”。现在第一遍（`followUps`）和复查的材料（`readAfter`）都按 `turnSpeaker` 认人（`speaker` → 成员名 → 本人），去重的键去掉 @ 提及（`messageKey`）。已经标过的旧记录不重判。
- Agent 取的指标没记下值时，宿主不记“试过了”（`lastAttemptAt` 只有插件取数会写），每个巡检节拍都当它到期。在常驻服务器上，七个缺读权限或口径的指标让“取指标”运行一天跑 34–48 次、合计三个半到五小时，直到每天 40 次的上限。现在排上一轮就给这批指标记一次尝试，下一轮等满一个周期，和插件取数一样；没取到的原因照旧写在那一轮的记录里。

## “先看一眼”改名“帮你回复”；关注里触发得更多；有人找你也能先帮你回复（2026-11-28）

- 快速通道的第二层改名“帮你回复”（卡片标题、运行标题、角色名、设置页、文档）；运行种类 `first-look`、角色 `first-look`、设置键 `firstLook` 不变。
- 关注的每天次数（`perDay`）原来把开始时就让开的帮你回复也算进去（这一批已在处理、群里已有回复、预筛认为不用看）。在常驻服务器的一个关注上，三天 72 次里 44 次是这种，一天能用掉三十几次，之后连 @ 本人的消息也没有帮你回复。现在只算真正看了的，@ 本人或机器人的不受上限（和这一批一样）。
- 连发时只有第一条轮得到：帮你回复答完后放开这一批，这一批马上带着看的时候新来的消息跑掉，排着的下一次帮你回复开始时发现它们已被处理，只能让开。现在放开时若有排着的帮你回复看这一批的消息，这一批等它先开始（多等 15 秒，`LOOK_LEAD_MS`），由它再压住这一批。
- 有人找你新增“先帮你回复”（`mentions.firstLook`，默认关，设置 → 代你回复 → 有人找你）。分诊说要查时先排一次帮你回复（`src/mentions/first-look.ts`），快模型读分诊整理的材料和本人所有空间：答得了就发有人找你的提醒，回复作为草稿附在同一张卡片下（“自动”档也只拟草稿）；要本人定的提醒本人；不用回的不提醒；答不了交给分诊选的处理者，任务里多一节“帮你回复已经看过的”。占一次 `perDay.handle`。
- `FirstLookInput` 加 `source: "mention"`、`mention`（和处理者一样的 `MentionInfo`，草稿卡片、发送、回复样本照用）、`mentionLook`、`spaces`；`startHandling` 多一个参数带上帮你回复的结论。

## 飞书卡片不用登录也能预览；文档站加了卡片截图（2026-11-28）

- `node scripts/card-preview.ts`：用真实的卡片代码（`askCard`、`viewCard`、阶段卡和方案确认的排版）在临时数据目录里生成样例，用开发依赖 open-feishu-card 按电脑和手机宽度画出来截图；`--json` 画任意卡片，`--site` 重画文档站的 `lark-card-stage` / `lark-card-design` / `lark-card-view`（机器人与卡片页）。和客户端的差别写在脚本开头和 docs/v2/lark-cards.md 第 5 节。
- 方案确认的排版提成纯函数 `designConfirmation`（`src/designs/work.ts`），脚本和交办共用。
- 预览里看出来的：回答后的宿主卡片原来还是灰色卡片头，灰色的“已回答”标签几乎看不见；现在宿主卡片回答后也是不着色的卡片头，颜色只在标签上。展示块的卡片（`show`）第一个结论不是需要关注或故障时，卡片头从灰色改成不着色：飞书规范里灰色表示失效，真实 Agent 的一张运行盘点卡看起来像过期了。
- 常驻实例上用真实 Agent（codex gpt-6.2-sol）问了一次“过去 24 小时的运行情况”：它用了 `callout`、`metric` 和四个 `fold`（明细收在折叠里），没用 `list`。
