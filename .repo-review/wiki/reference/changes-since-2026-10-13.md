---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-12-06
---

## 2026-12-06：豆包兜底回复按原阶段接回

非 ACP 主后端失败后，备用后端沿用主回答、发出前复核或退回重写的槽，发出前保存实际后端的会话归属。豆包接手后重启，即使主后端恢复或兜底配置变化，也按保存的回复 ID 续读；续聊会话归豆包。

从 `src/agents/sessions.ts` 的非 ACP 兜底调用读起。`test/doubao-restart.test.ts` 用两个 App 覆盖三个槽，检查消息只发一次、原回复续读及会话归属。

## 2026-12-06：引用锚第 3 期，网页上看到原件变了

从材料里打开一处引用时，抽屉把材料带上（`CitationTarget` 的 `holder`：Wiki 页面 `page:<空间>/<路径>`、记忆 `mem:`、方案 `design:<id>@<版本>`、评审意见 `finding:<sync_key>`、整理结果 `sf:`、画像 `pf:`），先按引用的原行号问 `GET /api/sources/:id?holder=` 要 `cite`，再在现在的位置附近读原件。顶部一行状态：挪了位置的说原行号和现在的行号并高亮现在的；记录类改了的默认显示引用时的内容，可切到“现在”；现状类改了的显示现在的内容和引用时的段落开头；删了的显示引用时的内容。原件已被清掉时只显示存下的那段。`Markdown`、`RichText`、`MemoryText` 多了 `holder` 属性，`refAction` 多了第三个参数。记忆列表、方案列表和详情、评审意见上，有引用改了或删了的条目带“引用已变”（`CiteMark`，数据来自新接口 `GET /api/cite-anchors/summary?holders=`，只数本人能读原件的空间，一次一条查询）。设置 → 检索与记忆 多了“引用”卡，选代码引用存原文还是记 Git 引用。从 `web/src/lib/cite-state.ts`、`web/src/lib/cite-marks.ts` 读起。

## 2026-12-06：引用锚第 2 期，页面、记忆、画像跟着被引段落复查

- **Wiki 过期看被引的那几行**：以前页面引用的原件整份哈希一变就过期，大文件、大文档随便改一处，引用它的页面全要巡检。现在有锚的引用只在被引段落改了（`changed`）或原件删了（`gone`）时才算，只挪了位置不算；没有锚的引用（整篇引用、旧页面）仍比哈希。巡检任务里每个过期页面下列出变了的引用：引用时的段落和现在这几行。`confirm_page` 和重写页面会对改过的段落重新建锚。判断写在 `wiki/store.ts` 的 `citeStale`，`listPages`、`pageContext`、`staleDetail` 和 `jobs.ts` 的 `stalePages` 共用。
- **记忆复查**：复核过的有效记忆，引用的代码或文档段落后来改了或删了，由每小时的 memory-review 调度排进复核（`citedForReview`），24 小时最多 `memory.review.citedPerDay` 条（默认 20），挑中的 id 记在运行的 `input.cited`。复核员看到引用时和现在的内容，照旧 keep / rewrite / retract；keep 后重新建锚，rewrite 走 supersede。
- **画像**：锚变成 `changed` / `gone` 的画像事实当场记 `stale_at`，`read_profile` 默认不给；同一条再交一次时清掉并重新建锚。
- 设计和出入见 `docs/v2/cite-anchors.md` 第 11 节，测试 `test/cite-followups.test.ts`。

## 2026-12-06：`omem doubao login` 改名 `omem doubao auth`

这条命令经飞书机器人应用（默认主机器人，`--app` 换别的）拿本人的用户令牌，让豆包 OpenAPI 以本人身份跑，和豆包命令行自己的 `doubao login` 无关。旧名不保留。提示文字、文档和测试一起改了；`src/agents/doubao-cli.ts` 里的 `doubao login` 是豆包命令行自己的命令，没动。

## 2026-12-06：引用锚，原件变了以后引用跟着走

材料里的 `src:<id>#L起-L止` 以前只按写下时的行号存，原件前面加几行就指错地方，交办工作区索引一删评审意见的引用就打不开。现在页面、记忆、画像、方案各版、评审意见、整理结果保存时，宿主把每处带行号的引用记进 `cite_anchors`：段落开头和哈希、代码来自哪次提交；记录类（方案、评审意见、整理结果）还存引用时的原文（每处最多 8 KB），或在本人选了 `citations.codeSnapshot = "git"` 时记 `git:<提交>:<路径>` 并在仓库建 `refs/omem/cited/<提交>`（核对不上就退回存原文）。原件更新时只对有锚的原件重新定位，删除标 gone，重复合并时锚跟到留下的那份。材料正文不改：`read_page`、`read_design`、`read_findings`、`read_profile`、`recall` 和评审意见进提示词时把引用换成现在的行号，标“原件已改 / 原件已删”；`read_source` 的 `as_cited` 读引用时的内容；`GET /api/sources/:id?holder=` 返回 `cite`。聊天类原件不建锚。从 `src/sources/cite-anchors.ts` 读起，设计和本人的决定在 `docs/v2/cite-anchors.md`，回归在 `test/cite-anchors.test.ts`。

## 2026-12-06：评审可以只放进本人沙箱；评审能写被 Git 忽略的文件；卡在工具调用上不算后端故障

起因：评审阶段的后端没有完全访问，在自己的沙箱里跑 vitest 时写不了 `node_modules/.vite-temp`（只读文件系统），于是申请跳出沙箱。有的后端先把这类申请交给本机用户配置的 hook（桌面上的审批面板），omem 收不到，没人点就一直等，直到 600 秒空闲时限把它停掉，还把这个后端记成“刚出故障”，15 分钟内别的运行都绕开它。改了三处：

- 沙箱按运行类型放行时，交办的评审项和评审负责人算 `review`（`runner.ts` 的 `sandboxKind`），`agents.ownSandbox.includeKinds` 里只放 `review` 就能让评审进沙箱、编码留在外面；配合 `agents.fullAccess = "sandboxed"`，评审在沙箱里用后端的完全访问，不再申请跳出沙箱。后端自己的 hook 不动。
- 评审在沙箱里只读挂载工作树时，被 Git 忽略的目录挂成可写（`workspaces.ts` 的 `ignoredDirs` 用 `git ls-files --others --ignored --directory` 列出，链接进来的按它指向的目录；`own-sandbox.ts` 的 `ownMounts` 让它们越过“只读优先”，但不会是 HOME、数据目录、`/` 或隐藏目录）。没有这一条，HOME 没有写时复制层的机器上，链到主检出的 `node_modules` 在沙箱里仍然只读，vitest 一样写不了 `.vite-temp`。
- 不能改工作区的运行经 ACP 申请改被 Git 忽略的文件时放行（`acp-permission.ts` 的 `ignoredByGit`：从最近的现有目录找仓库，跨过链接进来的目录，按第一个被忽略的目录算；被跟踪的文件即使匹配忽略规则也不算）。评审说明改成“被 Git 跟踪的不改，被忽略的可以写”（`review-chain.ts`）。
- ACP 会话停在一个开始了、没结束的工具调用里超过空闲时限时，报错写出调用名（`acp.ts` 的 `inTool`），`noteBreakdown` 照样换后端，但不记“刚出故障”。回归在 `test/stall.test.ts`、`test/acp-permission.test.ts`、`test/own-run.test.ts`。

## 2026-12-06：豆包权限缺哪几项、一次申请的链接

- **命令行**：`checkDoubaoApp` 除了必需的三项（`missing`），还列出应用没开通的可选豆包权限（`optional`：读模型、项目、附件、会话列表等），有缺的就给 `applyLink`：开发者后台一次申请全部缺项（用户身份，`larkScopeLink(..., "user")`）。`omem doubao status` 和 `omem doubao login` 把它们打出来。
- **设置页**：设置 → 飞书 → 机器人权限与事件，“成员连接飞书”一行缺权限时，显示接口早就返回的 `members.link`（“在开发者后台申请这些权限”）。豆包云端 AI 是成员可开的功能，它的权限在这一行里一起算。
- **从哪读起**：`src/agents/doubao.ts` 的 `checkDoubaoApp`、`src/cli-main.ts` 的 `doubao status`、`web/src/views/settings/Lark.vue`；测试在 `test/doubao.test.ts` 的“reports which app has the doubao user scopes”。

## 2026-12-06：分支合进基线后，分支索引里的副本变成仓库文件的别名

方案、记忆、评审意见可能引用分支索引（`br-…`）里的文件。以前分支合并后，刷新时这些文件和基线没有差别，副本被直接删掉，引用就成了“原件不存在”。现在分支的提交已在基线上时，刷新和删除索引都改由 `retireCopies` 把副本并进仓库同路径的文件（`mergeSources`）：指向它的行和标注移过去，旧 id 记成别名（`reason = 'branch-merged'`，`detail` 带副本读自的提交）。没合并的分支、交办工作区索引照旧直接删。从 `src/agents/worktree-index.ts` 的 `retireCopies`、`mergedRepo` 读起，设计在 `docs/v2/code-index.md` 第 5 节，回归在 `test/branch-review.test.ts`。

## 2026-12-06：交办活动页不再列“0 步”的会话

宿主给选 AI、等模型空位、已连接这类准备行打了会话的标签，所以会话卡在调用第一个工具之前时（豆包超时、排队时被取消、角色文件出错、重启），活动页会多出一行“0 步”。现在这样的行写“准备中”（这一段还在跑）、“没调用工具”（交了结论或写了文字）或“没开始干活”，后面跟它最后一条准备行，清理后端会话的行不算在内。宿主记录 omem 工具调用的 `tool-call` 事件也带 `phase`（start / end），之前被当成两行没有名字的会话，现在不算会话；需求拆分会话显示中文名。改动在 `web/src/components/RoundPhases.vue` 和 `web/src/lib/round-phases.ts` 的 `sessionOf`，回归在 `test/web-code-work.test.ts`。

## 2026-12-06：`web_read` 的宿主抓取只读公网地址

没有正文提供方时 `web_read` 由宿主直接抓取，成员默认也能用。现在先解析域名，解析到本机、内网、云元数据等保留地址就拒绝，重定向改为逐跳跟随并重新检查，避免借它读到本机的 omem 接口或局域网服务。内网页面照旧用 `import_url` 或浏览器工具（`import_url` 的抓取没有加这道检查）。从 `src/web/http.ts` 的 `publicFetch` 读起，回归在 `test/web-search.test.ts`。

## 2026-12-06：结束调研长任务后作废报告交回，其他报告继续交付

结果交回入口先检查接收长任务。已结束或完成时，记录作废时间与原因，保留报告，不再排工作续轮或唤醒跟进助手，也不再计入长任务的在做项。其他交回异常按记录隔离，回滚本条唤醒，登记错误与 60 秒后的重试时间；旧记录等待重试期间，后面的报告继续交回。

从 `src/web/research.ts`、`src/core/db.ts` 的最后一条迁移和 `src/agents/supervisor.ts` 的在做项查询读起。任务列表与详情接口新增 `deliveryCancelledAt`、`deliveryError`、`nextDeliveryAt`，含义见 `docs/v2/web-research.md`。回归在 `test/researcher.test.ts` 使用真实结束接口，在 `test/web-research.test.ts` 覆盖四条交回失败、重启恢复与重试。

## 2026-12-05：收尾提交保留编码 Agent 的新测试

从 `src/agents/code-branch.ts` 的 `roundCommitFiles` 和 `src/agents/code.ts` 的检查前路径快照读起。检查前已存在的未跟踪文件纳入本轮提交，包含编码 Agent 新写但未暂存的测试。`.review-tmp/` 始终排除，检查后出现的文件即使已暂存也留在工作区，状态列出留下的路径。

`test/review-restart.test.ts` 验证新测试进入提交、检查前后的临时目录都排除，以及检查后已暂存的临时测试撤出暂存区并留在工作区。

## 2026-12-05：恢复查询使用普通 SQL 候选

从 `src/agents/code-helpers.ts`、`code-overlap.ts`、`jobs.ts`、`session-cleanup.ts` 读起。助手、未完成复看、Wiki 写作查重及豆包待完成会话保护先查有上限的候选，再在 JavaScript 中比对 JSON。移除重启功能新增的四处 `json_extract` 和一处 `json_each`，保留 SQL 清单基线；助手恢复直接读取运行列表，避免逐条查库。

`test/sql-inventory.test.ts` 检查 SQLite 写法计数；`test/doubao-restart.test.ts` 用两个 App 验证待完成会话保留、已完成及无关会话清理，运行结束后释放原会话。

## 2026-12-05：写作、抽检和对话保留完成阶段

从 `src/agents/stage-results.ts`、`jobs.ts`、`src/wiki/verify.ts` 读起。通用角色批次、初稿、每轮核对及修改保存结果；逐页核查使用独立槽。Wiki 计划和沉淀批次按子运行查重，抽检保存样本、逐页结论和修改批次。梦中整理、工作近况与档案复盘保留准备材料，避免游标推进后跳过原批次。

对话保存回答及最终投递结果，发出前复核保存待完成的提示，回复校验被重启打断时继续该轮；每个阶段用独立槽。流程阶段及试验已经在宿主或云端执行时保留准入。测试从 `test/wiki-restart.test.ts`、`test/answer-restart.test.ts`、`test/agent-host.test.ts` 读起。`docs/v2/restart-hold.md` 的恢复表覆盖 `run-classes.ts` 全部类型，列出脚本、同步请教、搭档和内部评测仍需补的交接协议。

## 2026-12-05：编码评审保留完成的阶段，接回不提交临时文件

从 `src/agents/code-loop.ts` 的 `stageReview`、`review-chain.ts` 的 `reviewRound` 读起。计划按检查点和全部仓库提交保存，同轮已交结论与需求拆分沿用；汇总单独接回，状态写出保留与重跑的检查。提交变化时重新评审，明确重跑某项后重新汇总。

`code.ts` 在检查前捕获待提交路径，`code-branch.ts` 收尾排除 `.review-tmp/` 与未归属的新测试；已经写完代码的恢复不自动提交剩余改动。`code-helpers.ts` 保存助手的上下文与工作树，父轮按子运行接回助手和交付状态。两个 App 的阶段恢复、暂存临时文件及助手原进程接回分别在 `test/review-restart.test.ts`、`test/helper-restart.test.ts`。

## 2026-12-05：接回运行保留原 AI，出网代理和会话接入宿主

从 `src/agents/runner.ts` 的 `runRoleOnce`、`hosted.ts` 读起。选 AI 前按运行和槽查存活宿主，接回原后端、模型和强度，额度、规则及角色设置只影响新轮次。前台对话使用 `conversation` 槽，后台复用会话每轮更新宿主归属。出网代理移到 `agent-host.ts`，网络连接由宿保持有，判定和审批仍交给 omem；断开期间的新判定等待接回。

API key 后端经宿主代理调用中转，接回时校验并恢复原客户端令牌。豆包 OpenAPI 在 `dispatch.ts` 保存会话、请求及回复 ID，恢复时续读原回复；`doubao.ts` 的 `resumeDoubaoReply` 留给流与轮询改造接入。具体范围及仍需补的 CLI、云端工具授权见 `docs/v2/restart-hold.md`。测试从 `test/agent-host.test.ts`、`test/host-network.test.ts`、`test/doubao-restart.test.ts` 读起。

## 2026-12-05：调研角色与长任务入口

researcher 按 research 技能调查，run_agent 可直接交办这个内置角色，工具与空间继承调用者的范围。/调研 创建长任务和首个调研轮，由既有跟进助手接手；最终报告只交回发起会话一次。异步服务交回时续原角色，保留权限范围，创建续轮才登记工作轮数。工作轮数或时长耗尽时，报告链接和停止原因持久交给跟进助手，由它汇总结果或申请预算；暂停期间保留结果。外部任务交回后退出在做项统计。报告链接使用网页的 hash 路由。

从 `roles/researcher.md`、`src/web/command.ts`、`src/agents/jobs.ts` 读起；最终交回在 `src/agents/supervisor-report.ts`。网页设置、用量、任务详情与运行事件的字段在 `docs/v2/web-research.md` 的“网页接入清单”。回归见 `test/researcher.test.ts`、`test/web-research.test.ts` 和指令预算测试。

## 2026-12-05：异步深度调研与恢复轮询

web_research 接入四家提供方，任务编号与预算预留先落本机表。按索引每批最多 4 条轮询，重启后接着查；报告按固定 work/research 路径写原件，完成、失败、超时都交回发起会话或运行。工作空间与发起会话可不同：分别核验报告编辑权限、原运行和原会话的用户及访问范围。结果交回与标记在事务中登记，失败可重试。Gemini 复用 AI 提供方里的 Google 密钥。

先读 `src/web/research.ts`，官方契约在 `src/web/providers/`，预算和接口见 `docs/v2/web-research.md`。Exa 用当前 Agent Runs 与固定 effort；Tavily 用最高 credits 预留。Gemini 按 $5 估算，实际账单可能更高。测试从 `test/web-research-providers.test.ts`、`test/web-research.test.ts` 读起。

## 2026-12-05：外部搜索与读取第 1 期

新增六个公开提供方适配器和 web_search / web_read。搜索按用途顺序选择，网络、限流、额度错误换下一个；明确指定时只调用它。拦词先拒绝，访客拿不到工具，成员按设置裁剪。正文上限 60,000 字符，没有正文提供方时复用 HTML 提取，不入库。

设置与密钥 API 只给本人，密钥存 secrets；用量按 UTC 预留，本机次数和估算花费记录在 web_usage，运行记录增加 web 事件。先读 `src/web/service.ts`、`src/web/providers/`、`src/web/routes.ts`，接口与边界见 `docs/v2/web-research.md`。测试从 `test/web-providers.test.ts`、`test/web-search.test.ts` 读起。

## 清理豆包选型计数临时测试（2026-12-06）

- **测试清理**：删除 `test/tmp-eligibility-count.test.ts`，移除重复场景和调试输出。
- **从哪读起**：`test/choose-ai.test.ts`；常设用例覆盖未授权豆包被跳过后，本机候选顺序与授权提示保持正确。

## AI 组选型保留豆包授权提示（2026-12-05）

- **资格检查**：组成员先经过统一资格判断，再过滤可用性；豆包未授权或关闭功能时，选型记录的 `excluded` 保留授权原因。旧候选列表的预过滤原因也写入同一记录。
- **候选顺序**：可用后端沿用组内原有排序。
- **从哪读起**：`src/agents/choose-ai.ts`；常设回归在 `test/choose-ai.test.ts`，覆盖写作组无令牌、功能关闭和旧候选预过滤。

## 选型记录保留候选跳过的实际原因（2026-12-05）

- **原因**：类别限制、豆包未授权和策略限制沿用资格判断的说明，只有工具约束失败时写“本次任务需要 omem 工具”。当前后端也用同一判断记录原因。
- **预过滤**：没有豆包授权的候选在可用性过滤时留下授权原因，选型记录的 `left` 可以看到。
- **从哪读起**：`src/agents/choose-ai.ts`；回归在 `test/choose-ai.test.ts`。

## 豆包资格断言归入常设测试（2026-12-05）

- **策略范围**：`replay-arm`、`eval-arm` 不带策略范围的断言归入 `test/policy-routing.test.ts`。
- **类别资格**：默认类别拦下豆包、对话类别放行的断言归入 `test/doubao-auth.test.ts` 的类别用例。断言内容沿用原值，删除临时测试文件。

## 豆包 OpenAPI 长运行恢复与产物元数据（2026-12-05）

- **恢复**：回复流按最后 SSE ID 重连，最多五次，失败后每十五秒读取消息。无帧时先查会话状态，仍在生成则继续；后端档案的 `runTimeoutMs` 未设置时为两小时。
- **冲突**：409 先核对清理账本里的上一轮回复和运行身份；本运行的旧回复先等待，十分钟后中断再发，其他运行的冲突作为可重试错误。
- **产物**：正文保留链接，审计写入 `doubao.artifact` 元数据，运行详情 `cloudArtifacts` 按索引返回最多 200 条。界面展示另行实现。
- **从哪读起**：`src/agents/doubao.ts`、`src/server/http.ts`；测试 `test/doubao.test.ts`。一期实现见 `docs/v2/doubao-cloud-backend.md` 第 8 节。

## 豆包云端按人授权和按类别派活（2026-12-05）

- **授权**：账号页新增豆包云端 AI，申请对应权限。运行使用记录里的用户身份；成员只用自己的连接，本人优先独立豆包令牌。访客和无授权者跳过豆包。清理账本保存用户，恢复删除也按创建者令牌执行。
- **派活**：后端 `allowClasses` 校验已知类别，豆包默认对话、写作、Wiki 巡检、日常整理。自动候选、点名和后备共用硬约束；档案 `cloud: false` 排除云端。角色 AI 组按运行用户检查可用性，成员的云端授权不要求本机沙箱。策略接口带有效类别和默认标记。
- **从哪读起**：`src/agents/doubao-auth.ts`、`backend-eligibility.ts`；路由在 `choose-ai.ts`、`runner.ts`、`sessions.ts`。

## 豆包 OpenAPI 可选模型、项目和提示附件（2026-12-05）

- **模型**：后端探测返回模型 ID、名称和各模型的思考强度，按令牌主人与应用缓存十分钟。新建与续接传指定模型，强度只传接口列出的值。
- **会话**：标题截到 60 字，默认放进 omem 项目；`agents.doubao.project` 为空时不放项目。项目 ID 保存在本机文件。长提示上传 Markdown，消息仅留附件和一句阅读说明。
- **从哪读起**：`src/agents/doubao.ts`、`src/agents/probe.ts`；回归在 `test/doubao.test.ts`。

## 2026-12-06：Pair 建议排队时同步看运行摘要

- **状态回填**：看运行结束后本人选“照建议改”，建议登记 steering 时立即回填子运行摘要为 queued；确认送达再写 delivered 与送达时间。两个状态沿用同一摘要入口，等待下一次工具返回时摘要与表记录一致。
- **验证与入口**：从 `src/agents/pair-watch.ts` 的 `nudge` 与 `saveLook` 读起。`test/pair-watch.test.ts` 用假 ACP 禁用即时 steering，覆盖看先结束、本人再选择，核对工具调用前后两处状态与送达结果。

## 2026-12-06：Pair 按实际工具归一包装调用

- **调用计数与信号**：`omem_call` 的 ACP 包装事件和宿主实际工具事件在内存入口统一身份与内层参数，再合并成一次调用。调用 id 和晚到参数更新继续保留，连续四次同工具同参数可产生重复信号。
- **验证与入口**：从 `src/agents/pair-signals.ts` 的 `toolInput` 与事件合并读起。`test/pair-watch-signals.test.ts` 覆盖两路开始和完成顺序、直接与 MCP 包装参数、参数晚到；实时投影不查历史、不起计时器、不保留参数原值。

## 2026-12-06：Pair 第一次看完后按后续间隔调度

- **调度**：第一次看完后，工作轮继续调用工具或更新计划，下次定时只排到上次起看加 `everyMinutes`。首次门槛和提前信号仅参与第一次调度，避免重排到已经过去的首次时间。
- **验证与入口**：`test/pair-watch.test.ts` 用假 ACP 覆盖工具开始、结束和计划更新后的间隔；手动时钟持续执行到期回调并识别同一时间的重复重排。从 `src/agents/pair-watch.ts` 的 `tick` 读起。

## 2026-12-05：Pair 在长的普通回答里看进展

- **触发与出手**：默认关。时间、工具数或内存信号起短的只读 `pair-watch`，提前信号最早 2 分钟；正常只记录，具体建议经 steering 送达，一轮最多两条自动建议且中间另看一次。允许问本人时通知选继续、照建议改或停下，结束会取消看与旧按钮。
- **模型与记录**：角色与 AI 规则优先，否则找确认同档或更强、优先不同厂商的 AI；名额和额度不足跳过，不排队。本机表 `pair_looks` 保留 90 天，和前两种一起清理。固定预设都关盯着，单独开启用 custom 或 `/pair 盯着`。
- **接口与前台**：`/api/insights/pairing` 的 `looks` 只给本人，按时间、父轮、记录与用量索引在子进程聚合；缺报单列。前台只加最近一次有结论的看，没盯着计数时不查新表。设置、回答小字、看运行摘要和数据页需网页接字段。
- **从哪里读**：起停在 `src/agents/pair-scout.ts`、`pair-watch.ts`；信号在 `live-progress.ts`、`pair-signals.ts`；AI 与账号在 `pair-watch-ai.ts`；记录在 `pair-looks.ts`，角色在 `roles/pair-watcher.md`。实际配置、命令、时序与界面字段见 `docs/v2/pairing.md`。

## 2026-12-06：rowid 规则说明与直接改写实现一致

- **改了什么**：规则表和报告统一写明“普通表补同名 identity 列；整数主键别名由翻译层改写”，和检查结构中的主键记录及翻译层的读别名改写一致。
- **实测**：合并后的 5,442 个执行点中，PostgreSQL 16.16 预编译通过 4,265，含 899 条语义提醒；无方言候选排除专用操作后通过 3,245/3,267。JSONB 对照仍少通过 47 条，报告日期明确标注 UTC。
- **从哪读起**：`src/core/sql-dialect/index.ts` 的 rowid 项、`docs/v2/sql-pg-report.md` 的规则表；检查由 `scripts/sql-pg-check.ts` 重新生成。

## 2026-12-06：方言测试校验每条规则的目标 SQL

- **改了什么**：42 条逐规则用例增加完整目标 SQL 的记号断言，仅忽略排版空白，保留字符串内容。索引提示的移除同时校验原提示与索引名已消失，注释仍须保留。
- **真实数据库覆盖**：PostgreSQL 集成用例增加 unixepoch、date、json_insert、json_object、json_group_object，分别验证 PREPARE 成功及语义提醒分类。
- **从哪读起**：`test/sql-dialect.test.ts` 的期望 SQL 表与逐规则循环；`test/sql-pg-check.test.ts` 的 additionalRules 样例。

## 2026-12-05：数据库第 2 步第一轮，词法翻译和真实 PostgreSQL 检查

- **结果**：PostgreSQL 16.16 对 5,429 个清单执行点检查，编译通过 4,255，其中 898 条有语义提醒；翻译拒绝 25、PG 报错 364，范围外和 SQLite 专用另计。无方言候选排除专用后通过 3,236/3,258。实测与原 77.4% 估计的口径对照见 `docs/v2/sql-pg-report.md`。
- **做法**：`src/core/sql-dialect/` 提供词法、参数映射、规则和兼容函数；`scripts/sql-pg-schema.ts` 从全新迁移库的元数据导出检查结构；`scripts/sql-pg-check.ts` 批量 PREPARE，在临时实例中另做 JSONB 对照并保证清理。JSON 文本改成 jsonb 的对照少通过 47 条，正式结构先定类型边界。
- **从哪读起**：方言层、两个检查脚本及 `test/sql-dialect.test.ts` / `test/sql-pg-check.test.ts`。服务仍走原 SQLite 路径，下一轮先做正式表结构、参数类型和差分回归。SQL 基线增长来自方言层自己的规则和关键词字面量。

## 2026-12-05：编码交办回到本人指定的 AI，不再一直沿用接手过的后端

- **出过的事**：交办指定 traex 的 example-model-a。有一轮 traex 排满，编码换到豆包命令行的同一个模型。之后每一轮都去接那个会话，接不上就在豆包命令行上开新会话，连着三轮刚连上就“Local wait timed out”，一直没回到 traex。
- **原因**：接着上一轮的会话时，只要接手的后端不低于原编码档位就沿用它。同一个模型在别的后端上算同档，所以永远沿用。
- **现在**：本人指定了编码的 AI（`execution.source = user`）时，上一轮的会话在指定范围以外的后端上，只有指定的那个额度还没恢复才沿用；否则这一轮回到指定的 AI、开新会话从工作分支接着做，运行里写一句“回到本人指定的 AI”。指定的又排满时照常换备选。
- **从哪读起**：`src/agents/runner.ts` 里 `coding.resumeAI` 那段；`test/code-quota-resume.test.ts` 的“goes back to the named AI”。

## 2026-12-05：拉取不再把对方合并掉的副本认成同地址的新原件

- **出过的事**：备份拉取报 `UNIQUE constraint failed: source_aliases.alias_id`，整次回滚。对方把一份重复的副本合并掉（`source_aliases` 记一行）并已彻底删掉它的行，之后同一地址又采集到一份新原件、再被合并掉；本机还留着旧副本，拉取按地址把新原件对到旧副本的 id，对方两行别名改写成同一个 `alias_id`。
- **怎么改的**：`prepareData` 认原件时，本机原件的 id 出现在对方的 `source_aliases` 里，就当它在对方是另一份，不拿来对应对方同地址的原件（和“对方有同 id 的原件”同样处理）。合并时对方合并掉的副本在本机还活着（对方的墓碑已删、传不过来），本机改成墓碑并清掉索引。
- **从哪读起**：`src/core/pull-data.ts` 的 `taken`，`src/core/pull.ts` 里“Copies the other side has since merged”那段；`test/pull-incremental.test.ts` 的最后一条。

## 2026-12-05：检查通过率仅计成功结束的完整清单

从 `src/insights/pairing.ts` 的 `check_runs` 与 `check_stats` 读起。检查运行状态随候选进入聚合，completed/passed 只计成功结束且留有五项清单的运行；交齐通过清单后失败、取消或仍在运行都排除，rounds 与用量继续保留。`test/pair-check-insights.test.ts` 覆盖这些状态、成功但缺项及完整成功对照；统计口径与验收已同步。

## 2026-12-05：自定义 Pair 档位随独立开关保存

从 `src/auth/settings-sections.ts` 的 `settingsPatch` 读起。明确提交 `preset: custom` 时保留自定义档，包括已有预设也是 custom 的情况；分别切换帮查和检查不再切成固定档。旧客户端回传未变固定预设时仍按开关推导。`test/pair-check-settings.test.ts` 覆盖四种初始开关组合和连续单独保存，规则与验收同步到 Pair 文档。

## 2026-12-05：检查统计和网页接入约定

从 `src/insights/pairing.ts` 读起：原接口增加 `checks`，列检查轮数、完整清单通过率、五项缺口分布、must 占比、改答、实际等待与用量。查询在只读子进程按索引聚合，缺报单列；`src/server/http.ts` 的 `/api/pairing/display` 从统一模块提供名称与命令别名。网页的设置、消息小字、检查运行摘要和数据块字段写在 `docs/v2/pairing.md`。

类型只由事后回扫写进 `reply_tasks` 并关联旧回答，提问入口没有当前类型绑定；本期暂缓自动开，不增加提问前模型调用，不自动改名单。实际模型与飞书手工验收步骤在 `docs/v2/acceptance.md`。

## 2026-12-05：Pair 第二期清单检查共用一次补答

从 `src/agents/pair-scout.ts` 的 `startReader` 与 `finishPairAnswer` 读起：检查在答案生成后起，和帮查共享进展、停止、发送回执及一次 `pair-followup`。任一先拦时等待取较长上限，包含补答；先发后补只在 must 或晚到提醒需要时排补答。`roles/pair-checker.md` 用固定五项清单，`pair_verdict` 只给该角色；`pair-checks.ts` 记录各项、依据、严重程度和是否改答，新增本机表保留 90 天。短回答、主动不回、关闭及成员渠道限制均在入口处理。

## 2026-12-05：Pair 检查配置、预设和会话命令

先从 `src/core/config.ts` 的 `pairingSchema` 读起，再看 `src/auth/settings-sections.ts` 的部分保存规则和 `src/agents/commands.ts`。新增检查设置、关/省/稳/自定义；旧配置按开关推导，改变预设的请求优先；旧网页回传未变预设并改开关时重新推导。会话可独立开检查、选发法或切预设。宿主展示名称集中到 `src/agents/pair-labels.ts`，飞书小字使用同一入口。

## 2026-12-05：评测帮查等到并发席位后才开始自己的计时

帮查等评测并发席位时，只受工作轮的 30 分钟时限约束。拿到席位后开始计算 scout 时限，多个帮查配置同时跑时，后面的帮查也有完整执行时间。四轮并发上限和排队取消保持原有约束。

从 `src/evals/run.ts` 的 `runArm` 读起。`test/eval-pairing.test.ts` 用四个配置、三个帮查的受控运行验证等待加执行超过 scout 时限仍正常完成。

## 2026-12-05：评测帮查的出处记录支持长标注原件

评测从工具完整返回中的独立“引用格式”行记录已读出处。原件带长标注时，帮查读过仍可交提醒；工作轮读过同一出处时继续去重，不受引用行位置影响。原件返回的展示顺序保持不变。

从 `src/evals/pairing.ts` 的 `EvalPair.read` 读起，长标注原件回归见 `test/eval-pairing.test.ts`。

## 2026-12-05：Pair 分期标明已完成的评测 off/scout

`docs/v2/pairing.md` 的“怎么知道值不值”说明已支持 off/scout 对照，链接到 `docs/v2/evals.md` 的配置与用量口径。分期表标明评测 off/scout 已于 2026-12-05 实现，评测的交卷检查等待接入；普通回答的检查与盯着已实现，双答仍未做。

从 `docs/v2/pairing.md` 的价值评测和分期表读起，配置取值与成本统计以 `docs/v2/evals.md` 为准。

## 2026-12-05：评测帮查与工作轮各自消费录像、记录冻结材料

帮查与工作轮继续共用提问时刻、检索缓存和可读材料。帮查单独创建录像回放和冻结包视图，录像未命中、答案消费顺序与冻结材料使用记录各自计算，工作轮结果和判分提示只包含工作轮自己的读取记录。

从 `src/evals/run.ts` 的 `runArm` 读起。`test/eval-pairing.test.ts` 用假 ACP 覆盖未录制的 `read_profile`、同参数的两份录像答案与帮查独自读取冻结原件；配置与结果口径见 `docs/v2/evals.md`。

## 2026-12-05：评测集对比独立帮查，查完再判最终回答

评测配置新增 off / scout 与独立帮查 AI，CLI 使用 `pairing` / `pair-ai`，API 使用 `pairing.mode` / `pairing.ai`。默认单助手重答保留原有结果字段。

每道题的 scout 配置并行启动一次 `pair-scout`，多轮题只在第一轮启动。帮查复用该轮时间截断、冻结证据与回放工具范围。正常结束后才递出处；晚到提醒最多触发一次补答，最终回答进入判分、盲比和多轮查到判定。提醒留在评测结果，不写 `pair_notes`。

帮查与工作轮、等待、补答共用每轮 30 分钟和同题 4 次 Agent 调用上限，帮查另受 scout 时限和提醒条数限制。结果单列帮查用量，并计入总 token；上下文占用只用于 peak，完整用量缺报单列。评判成本不含在臂的总用量里。

实现入口为 `src/evals/pairing.ts`、`run.ts`，工具回传接在 `src/agents/tools.ts` 的回放视图。假 ACP 验证见 `test/eval-pairing.test.ts`，时间与冻结范围沿用回放测试。配置例子、成本口径和后续交卷检查入口见 `docs/v2/evals.md`；网页配置与真实模型另验。

## 2026-12-05：软额度和模型负载一起决定换不换模型

从 `src/agents/quota.ts` 的 `loadOf`、`loadAvoid`、`quotaPressure` 读起。额度命令的声明多了 `soft` 和负载字段映射（`quota-command.ts`），TraeX 的目录条目两样都写了。负载按模型存在额度快照里、单独记读取时间，默认 3 分钟内算数；`refreshLoads` 在选型、角色运行和对话每轮之前刷新候选。`chooseAI` 复用实际参与决策的组成员刷新负载，再生成状态说明；未限定 `use` 的自定义组和 `use` 指定组都覆盖，回归在 `test/quota-command.test.ts`。

- **软额度用完**：负载低于 `softQuotaLoadBelow`（80）照常用，否则按“额度快用完”排后。硬额度不受影响。
- **负载过高**：不低于 `loadAvoidAbove`（100）时，`acquire`、`profilesFor`、`chooseAI`、`runRole`、对话首选和故障后的备选链都把它排到低负载备选后面，点名的也让，原因写进换模型提示和选型记录。`capacity.ts` 的 `pressureRank` 共用额度、负载和故障的先后；对话后面没有可用低负载候选时仍用高负载模型。两类对话回归在 `test/choose-ai.test.ts`。
- **排队冷却**：`capacity.ts` 的 `downReason` 只认晚于这次超时的负载读数，低了就解除，仍高就延长 15 分钟。
- **只看额度的地方**：`quotaPressure` 多了 `plan` 字段，组里 `quota: ok` 的项和成员借用本人登录只看它。

额度视图多了 `soft`、`loads`、`loadReadAt`、`loadStale`，规则先后写在 `docs/v2/ai-models.md`，测试在 `test/quota-command.test.ts`。

## 2026-12-05：跟进每天的轮数，失败的不算，本人发起的不受限

- **出过的事**：一件研究的跟进一天 41 轮（其中 6 轮失败，多是跟进的 AI 排队超时），撞上每日 40 次的上限，下一轮排到零点；这期间交办的问题没人答，本人也没有办法叫它一轮。
- **失败不计数**：`runSupervisor` 里一轮开始时照旧记一次（`counted`），这一轮失败（AI 没排上、没交报告、被取消）就退回；交了报告的照算。隔天才失败的不退。
- **本人发起的不受限**：叫醒事件带 `owner`（本人的补充、回答问题、继续、确认任务书、改预算或换 AI）。当天次数用完后，宿主自己起的轮次仍排到零点，带 `owner` 的照样跑并计数。
- **现在跟进一轮**：`PATCH /api/long-tasks/:id {"action":"wake"}`；次数用完时进度卡写明“今天的 N 轮跟进用完了”，多这个按钮（`long-task:wake:<id>`），并新发一条，一天一次。暂停着的任务不能点。
- **从哪读起**：`src/agents/supervisor.ts`（`runSupervisor`、`refundWake`、`wakesToday`、`wakeSupervisor`）、`src/agents/long-tasks.ts`、`src/agents/supervisor-report.ts` 的 `ownerNotice`、`src/channels/long-task-card.ts`；`test/supervisor.test.ts`。卡片的新按钮没有用 `scripts/card-preview.ts` 看过。

## 2026-12-05：跟进角色能看 PR、检查和失败日志（只读）

- **改了什么**：`roles/supervisor.md` 的工具清单加了 `github_pull`、`github_checks`、`github_run` 三个只读工具，和一节“已经开了 PR 的交付”（只在这三个工具有的运行里出现）。开 PR、推送、合并仍由本人定，写入工具没有给。起因是一件研究的跟进看不到自己交付的 PR 检查结果，向本人要 GitHub 写入口。
- **顺带的通用处理**：角色直接写了某个插件的工具名、而插件停用或没装时，`prepareRun` 把没注册的工具名从这次运行里去掉，角色里只给这些工具看的小节也跟着不出现（原来名字会留在工具集里，说明照样进提示词）。
- **从哪读起**：`roles/supervisor.md`，`src/agents/runner.ts` 的 `prepareRun`（`dropUnavailable` 之后），`test/github-tools.test.ts` 的“跟进角色”。

## 2026-12-05：SQL 解构与直接调用共用签名判断，补齐驱动能力借出

从 `scripts/sql-inventory.ts` 的 `databaseMethod` 读起。prepare / exec 的调用和对象解构共用方法签名判断，首参接收字符串的结构类型、泛型约束及 Db 交叉类型均纳入入口外清单；正则 exec 和数值参数方法保持排除。解构借出的 isTransaction、location 和其他驱动能力沿 node:sqlite 声明识别，包含 StatementSync 的设置方法。

`test/sql-inventory.test.ts` 验证这些写法被归为 other，compareBaseline 即使拿更新后的基线也失败，并验证同名非驱动属性的排除。方案、状态、验收与生成清单已同步。

## 2026-12-05：SQL 解构清点沿方法声明识别类型与计算键

从 `scripts/sql-inventory.ts` 的 `sqliteMember` 和 `bindingKey` 读起。解构借出的 prepare / exec 沿方法签名回到 `node:sqlite` 的 DatabaseSync 声明，覆盖匿名属性类型、Pick、泛型约束、嵌套解构与字符串计算键。普通模块出现这些写法，更新基线仍失败。

`catch` 的 unknown/any 无法静态溯源，保留为识别边界。同名自定义类的数值参数方法不计入。验证在 `test/sql-inventory.test.ts`，方案、状态、生成清单和验收已同步。

## 2026-12-05：SQL 清点补齐解构识别，文件空闲页统计共用入口

从 `scripts/sql-inventory.ts` 的 `visit` 读起。对象解构借出的 prepare / exec 纳入入口外调用，包括重命名和 Db 类型的函数参数解构；普通模块出现这些写法，更新基线仍会失败。入口文件自身不写入直接调用分类，统计口径保持一致。

`src/core/db.ts` 的 inTx 直接返回事务状态，不读时钟；openSqliteFile 的计时保留。`src/core/storage-scan.ts` 共用 sqliteFreeBytes，空闲字节仍为空闲页数乘页大小。验证在 `test/sql-inventory.test.ts`、`test/db-entry.test.ts`、`test/storage.test.ts`，清单与验收已同步。

## 2026-12-05：数据库通用化第 1 步，SQL 收到统一入口

从 `src/core/db.ts` 读起：增加自有预编译句柄、逐行读取、脚本执行、事务状态、无迁移文件连接与 SQLite 专用入口。循环预编译仍只做一次，每次执行计时；位置与命名参数、查询结果、SQL 原文和迁移保持原样。

普通模块直接 prepare / exec / 连接 / 事务状态读取为 0。`src/core/sqlite-file.ts` 承接远程按文件查询和 CLI 空闲页、压缩操作，大文件不整体划入专用模块。文件引用与提供方初始化经普通入口。五处手写事务改用 tx，保留普通 BEGIN、立即事务、提前返回与先提交再关闭询问的边界。

`scripts/sql-inventory.ts` 明列 10 个 SQLite 文件专用模块及理由；专用调用和显式例外只减不增，普通调用硬性为 0。快照嵌入脚本保留 prepare 10 / exec 15 / 连接 3，显式例外为空。说明和逐处事务核对见 `docs/v2/external-services.md`，验证见 `test/db-entry.test.ts`、`test/db-entry-transactions.test.ts` 和 SQL 清单测试。

## 2026-12-05：重启后接回的运行不再因为查不到问法向量而失败

从 `src/agents/runner.ts` 的 `taskLessons` 读起。运行开始前按任务挑经验时，要到检索进程的向量通道查这些记忆的问法向量（`askVectorMatches`，等 30 秒）。服务重启后这条通道先装载全部向量（`src/main.ts` 发的 `prepare`），向量上百万条的库要几分钟，别的请求都排在它后面。

- **原来**：这次查询超时或检索进程断开时没人接住，`runRole` 直接抛“检索通道超时”或“检索进程通信失败”。被“重启不打断”接回的编码轮、跟进轮还没走到接回 Agent 就失败了，只能手动重试那一轮。
- **现在**：查不到就只按经验自己的向量挑（有问法向量之前的做法），日志里留一句“挑经验时没查到问法向量”，运行照常开始。
- **同一段路上的其他向量查询**：任务的相关记忆、相近的技能、`search` 里的问法向量，本来就是查不到就不带，没有改。

`test/memory-recall-scope.test.ts` 用假 ACP 复现：向量通道每次都超时，这一轮照常跑完，共享经验仍在说明里。真实大库重启后的预热没有在开发机上复现过。

## 2026-12-05：无任务页面保存可恢复握手

- **行为**：无租约时后台按 Chrome 的 documentId 直接确认无任务，不等 omem 或站点设置。首次握手失败后，下一笔写请求重新查询，并发请求共用一次握手；未确认的默认 inactive 仍挡写请求。
- **入口**：先读 `chrome/src/inject/gate-bridge.ts`、`hook-gate.ts`，后台租约判断在 `chrome/src/background/bridge-gate.ts`。页面钩子的自动注册依据是 Chrome 授权站点，见 `page-hook-registration.ts`；录制、采样可补注入，DevTools 单独补注入沿用观察模式。
- **诊断与恢复**：后台七秒无响应提示刷新页面；状态查询、文档编号、启动确认和超时失败进入现有诊断报错缓冲，console 关闭时也可见。查询 Promise 有七秒上限，下一笔保存能重查。BFCache 恢复重新握手，迟到回包和旧许可不复活。
- **回归**：`gate-bridge.test.ts` 复现首次回包失败后保存不再查询后台的路径，`bridge-gate.test.ts` 检查无连接、无租约不读连接和站点设置，以及 worker 重启后旧请求撤销和手动请求恢复。`chrome/e2e/bridge-handshake.e2e.test.ts` 用真实扩展验证无任务页面 PUT。有任务、缺文档编号和启动确认失败仍保留原保护。

## 2026-12-05：任务还没开始就失败时提醒本人

从 `src/core/run-setup.ts` 读起。运行在 Agent 启动前因 omem 自己的配置失败（缺少必需工具、范围内没有能接的 AI）时，`src/agents/runner.ts` 抛 `RunSetupError` 并记一条 run/setup-* 异常，按角色、运行类型和原因归并。`src/core/health.ts` 的 `judgeRunSetup` 每分钟看最近一天的这类异常：缺工具第一次就提醒本人，没有能接的 AI 出现 3 次起提醒；第二天还在发生再提醒一次，一天没再出现后发“已恢复”。提醒走服务状态那一套（只给本人，数据页“服务状态”同时显示），状态存在异常表里，重启不丢。测试在 `test/run-setup.test.ts`。

## 2026-12-05：收窄过工具的运行不再被要求带着被拿走的交结果工具

从 `src/agents/runner.ts` 的 `handInTools` 读起。一次运行必须带着的工具，原来是角色声明的全部交结果工具；用 `investigationTools` 收窄的运行（沉淀里“查法”那一批只留技能工具）把角色平时用的 `settle_wiki_question` 拿走了，却仍被要求带着它，于是每次都以“本次运行缺少必需工具”失败。现在被收窄拿走的不再要求。`test/distill.test.ts` 的假角色直接调 `prepareRun`、绕过了这项检查，所以以前没测出来；新测试在 `test/role-tools.test.ts`。

## 2026-12-05：按运行的 Git 交换仓库

从 `src/agents/run-git.ts` 读起。运行的交办工作区只导出工作分支和基线到数据目录里的裸仓库，`run-git-hook.ts` 生成跨平台 Node 钩子限制推送。回传提交只快进导回干净工作区；保留 origin 的现有确认推送流程。配置 `agents.cloudTools.git` 默认关，`gitMaxInputMB` 默认 50。真实 Git 验证见 `test/run-git.test.ts`，设计和验收同步到 `docs/v2/`。

`run-git-http.ts` 流式转发 smart HTTP 与 gzip 请求。`cloud-tools.ts` 的运行票新增 Git 读写范围，Basic 与 Bearer 只绑定一个活跃运行，核对当前用户和空间；运行结束撤销票、清理交换仓库，启动清理一天前的残留。HTTP 路由在 `src/auth/routes.ts` 登记为独立凭据校验，真实往返见 `test/run-git-http.test.ts`。

`src/remote-commands.ts` 给完整和轻量 CLI 提供共用的 `omem git-credential`，只从 `OMEM_RUN_TICKET` 读取票，不保存票。用法同步到工具说明 `skills/omem/references/code.md`、文档站 CLI 页和外部访问说明；往返测试直接使用轻量 CLI 的助手。

## 2026-12-05：问法分支只保留本次功能提交

- **改了什么**：分支以最新主干为基线，依次重放问法接口、补写设置、文档和未同步页面索引修复。清除旧历史与误收的合并核对临时文件，保留各项 `Omem-Task` 标记；提交消息和 trailers 不带自动署名。
- **临时文件**：`.merge-review/` 与 `.review-tmp/` 都排除版本管理。SQL 基线保留本功能在合并时补入的计数和索引项。
- **从哪读起**：`.gitignore`、`docs/v2/acceptance.md` 的 `REPO-01`；功能契约仍见 `docs/v2/asks.md`。

## 2026-12-05：保存问法保留未同步的文件差异

- **改了什么**：页面 hash 只在它与保存前文件一致时推进。手工改文件后尚未同步，替换或追加问法保留旧 hash，下一次同步会按文件重建标题、摘要、正文、链接、别名和引用索引。已同步页面只改问法仍跳过重建。
- **从哪读起**：`src/wiki/store.ts` 的 `replacePageAsks`，回归在 `test/asks-store.test.ts`；保存契约见 `docs/v2/asks.md`，验收见 `docs/v2/acceptance.md`。

## 2026-12-05：改问法使用专用接口

- **保存问法**：新增 `PUT /api/wiki/:space/asks/*` 与 `PUT /api/memories/:id/asks`，只传数组、整组替换或清空，返回修剪后的问法。页面保留日期、写入记录和引用复核状态，Git 提交说明为“改问法”；记忆保留作者、复核、正文向量和版本链。成功保存记录调用者、对象与前后条数的审计。
- **补写设置**：`GET /api/schedules` 增加可见空间里的 `pending` 总数，查询使用部分索引。无调度行时显示关闭、每日 5 批，保存时才建行。数量包含所有现行有效记忆，补写候选仍只取事实和经验。
- **SQL 基线**：将缺问法计数的两条动态查询、一个 `json_each` 来源和两个部分索引所在的一个迁移项纳入 `scripts/sql-baseline.json`。这部分在 SQL 清点建立基线前并行开发，其他数量限制保持不变。
- **从哪读起**：`src/server/http.ts` 的 Wiki、记忆与 schedules 路由，`src/auth/routes.ts` 的权限登记，`src/wiki/store.ts` 和 `src/memory/store.ts` 的问法保存；网页入口是 `web/src/lib/asks.ts` 与 `web/src/components/AsksBackfillSettings.vue`。说明见 `docs/v2/asks.md`，回归见 `test/asks-http.test.ts`、`test/asks-settings-http.test.ts`、`test/web-asks.test.ts`。

## Wiki 巡检和写作分成两类，各配各的 AI（2026-12-05）

- **改了什么**：AI 规则里的类别多了“Wiki 巡检”（`lint`：`wiki-lint` 运行、`wiki-linter` 角色），从“写作”里拆出来。写作类的规则（只用哪些、排除哪些、要不要只在范围里换）不再管巡检；巡检没有自己的规则时不受限，照角色的设置和省的那一组走。
- **已有设置**：原来写在“写作”上的规则继续只对写作生效，不会自动复制给巡检。
- **从哪读起**：`src/agents/run-classes.ts`；说明在 `docs/v2/ai-policy.md` 的类别表。

## 提名、核查与写作的批次可以在设置里改（2026-12-05）

- **改了什么**：写作每天几批、一批几条（口径类单独）、一批最多写几页，两个核查角色每天几次、一次几条、同时几次，补提名每天几次、一次几件事，原来都写死在 `src/wiki/distill.ts`，现在是配置 `wiki.distill`（默认值不变）。设成 0 是先停掉那一项，提名照常攒着。
- **在哪改**：设置 → 检索与记忆 →“提名、核查与写作的批次”（`web/src/components/DistillLimitsSettings.vue`，卡片 `distill-limits`）。
- **从哪读起**：`src/core/config.ts` 的 `distillLimitsSchema`，`src/wiki/distill.ts` 里 `limits(app)` 和 `scoutLimit` 的几处调用；测试 `test/distill-limits.test.ts`。

## Pair · 帮查接上网页（2026-12-05）

- **设置**：设置 → 自检与复盘 加一张“Pair：帮查”卡（`#/settings?card=pairing`，`keys: ['pairing']`，助手区域）：开关、先发后补 / 查完再发、帮查时限、查完再发时的等待上限（只在选了查完再发时出现，不超过时限；时限改小时等待跟着改小）、每轮条数、渠道多选、成员。用哪个 AI 不在这里选，链到 Agent 页的 `pair-scout`。
- **对话和运行页**：回答消息带 `meta.pairing` 且提醒数大于 0 时，正文下一行“Pair 提醒了 N 条，回答前送到 M 条”，链到帮查运行；`meta.pairFollowup` 的消息顶上标“补充 · Pair 后来查到的”。`pair-scout` 运行页按 `output.pairing.states` 列四种去向；父轮的“后续任务”给 `pair-scout`、`pair-followup` 写中文名（`runKindLabel` 也补了 `front`）。
- **数据页**：omem 自己 → 回答 一节下多一块“Pair · 帮查”，读 `/api/insights/pairing`，只给本人；从没开过时是空状态并链到设置卡。
- **没有的**：逐条提醒没有网页接口，页面只有计数。
- **从哪读起**：`web/src/components/PairScoutSettings.vue`、`PairNoteLine.vue`、`PairScoutSummary.vue`、`PairingInsights.vue`、`web/src/lib/pairing.ts`；演示数据在 `scripts/doc-screens.ts` 的“Pair · 帮查”一段，截图 `ask-pairing`、`settings-pairing`、`insights-pairing`。

## 数据库方言层估算排除隐含 rowid 依赖（2026-12-05）

- **改了什么**：固定映射的静态 DML 候选从 4,252 条扣除 81 条 rowid 语句，改为 4,171 条（77.4%）。rowid 单列，依赖第 3 步建表时补同名自增列并核对游标和排序语义，或逐条改写。
- **从哪读起**：`docs/v2/external-services.md` 的第 2 步估算表；`docs/v2/acceptance.md` 的 JSON 复算口径。来源方言基线与执行点估算继续分别计数。

## SQL 清点补齐结构类型的数据库句柄（2026-12-05）

- **改了什么**：直接 prepare/exec 除 DatabaseSync 外，也识别首参数接收字符串的结构类型及 SQL 关键字开头的字面量参数；RegExp.exec（含交叉类型）排除。模型探测缓存的两处 prepare 入清单，db.ts 外直接 prepare 从 154 到 156；总执行点或迁移项 5,387，静态 4,778，动态 609。
- **基线**：重建直接调用基线源于补齐遗漏。方言已按来源扫描，saveProbe 的 on conflict 来源此前已计入，来源数量仍为 226。
- **从哪读起**：`scripts/sql-inventory.ts` 的 databaseCall；`test/sql-inventory.test.ts` 的结构类型与前缀用例；`docs/v2/sql-inventory.md`、`docs/v2/external-services.md`。

## SQL 方言在来源字面量处计数（2026-12-05）

- **改了什么**：方言基线独立扫描像 SQL 的字面量，每个来源位置计一次；数组 push/join、对象字段和返回值中的片段不再依赖执行点追踪。JSON 增加 literals；模板和相加前缀中的 SQL 参数也认作转发，包含返回对象再解构的 rows。
- **清单**：5,385 个执行点或迁移项（静态 4,776、动态 609），5,316 个来源字面量；json_each 283、json_extract 690。基线重建源于覆盖修正；完整语句仍有未展开的数据流，范围见清单末尾。
- **从哪读起**：`scripts/sql-inventory.ts` 的 registerParameter、来源扫描和 createBaseline；`test/sql-inventory.test.ts` 的四类片段增长用例；`docs/v2/sql-inventory.md` 与 `docs/v2/external-services.md`。

## SQL 入口分类兼容 Windows 路径（2026-12-05）

- **改了什么**：入口所属文件与 TypeScript 的数据库文件名比较，避免 Windows 反斜杠把 all、one、run 的调用误记为转发。
- **从哪读起**：`scripts/sql-inventory.ts` 的 helper/forwarded 分类，`test/sql-inventory.test.ts` 的入口别名与命名空间用例。

## 数据库通用化先清点 SQL，数量只减不增（2026-12-05）

- **改了什么**：新增 TypeScript AST 清点工具，汇总 5,332 个 SQL 调用点、任务对象或迁移项（静态 4,743、动态 589），支持逐条 JSON 导出。SQL 参数沿转发函数追到调用方，含快照的嵌入脚本；共 10 处连接，`db.ts` 外直接 prepare 154、exec 43。
- **基线**：连接、直接调用、动态 SQL 和每种 SQLite 写法分别限量；增长报类别和新增文件，减少只提示下调，`--update-baseline` 可更新。业务 SQL、数据库运行方式和网页保持原行为。
- **从哪读起**：`docs/v2/sql-inventory.md` 的口径和汇总，`scripts/sql-inventory.ts` 的识别常量及 AST 入口，`scripts/sql-baseline.json` 和 `test/sql-inventory.test.ts`。后续入口收拢及方言层的估计更新在 `docs/v2/external-services.md`。

## 换 AI 的命令不再把链接和任务当成模型名；设置里加了命令页（2026-12-05）

- **改了什么**：`/agy neon <链接> 任务` 以前把“neon <链接>”整段当模型名，回“找不到模型”；`/gemini-4-neon …` 被当成 `/gemini` 加模型“-4-neon …”。现在只有第一行里中文和链接之前的词能当模型，取其中能对上模型的最长一段，强度可以跟在后面，剩下的是任务；都对不上时照旧报“找不到模型”（英文任务照旧写在下一行）。后端名后面紧跟 `-`、`_`、`.` 时不算这个后端；整串模型 id、显示名或换了顺序的词（`gemini-neon-4`、`neon 4`）都能找到模型和它的后端；字母和数字连写时拆成两个词（`/neon4`、`/4neon`）。
- **命令页**：设置 → 系统 → 命令（`GET /api/commands`，谁都能看）列出内置命令、各后端的命令名、别名和模型、AI 组、私聊指令；可加删后端别名。新增“我的命令” `commands.shortcuts`（`{ name, text, description? }`，设置区域 ai）：`/名字 后面的话` 在 `receive` 里先换成 `text 后面的话`，只展开一次，访客、旁听、卡片回答和材料不展开；保存时 `validateCommandNames` 和命令、后端、组名查重。
- **匹配方式可调**：`commands.match.bareModel`（off / exact / words / prefix，默认 prefix）管只写模型名时认得多宽，words 及以上要求每个纯字母的词至少 3 个字母（`/g1` 不认，`/agy g1` 照常）；`commands.match.typo` 关掉拼写纠正；`commands.prefer` 给几个后端同认的命令名或模型指定后端（排在自动顺序之前，选了就不再提示“还有…”），保存时检查后端存在。`commandConflicts` 算出这些词给命令页，同一程序的 ACP 和命令行版算一个。
- **从哪读起**：`src/agents/ai-spec.ts` 的 `argumentsOf`、`modelOwner`、`sameWords`、`commandConflicts`；`src/agents/commands.ts` 的 `expandShortcut`、`builtinCommands`；`web/src/views/settings/Commands.vue`；`test/ai-spec.test.ts`。

## Pair 第一期：帮查遗漏的材料（2026-12-05）

- **行为**：默认关闭。普通回答旁并行运行只读帮查，继承工作轮身份和范围，提醒经现有递话通道送达。先发后补档有变化才补一句；查完再发档在时限内核对，失败仍发原回答。
- **记录与展示**：本机 `pair_notes` 留九十天，回填打开、引用和改答；回答 meta 与飞书末尾小字带提醒数。本人统计接口 `/api/insights/pairing` 汇总状态占比、采纳率、等待时间与用量。网页设置卡和数据区待接入。
- **从哪读起**：`docs/v2/pairing.md`、`src/agents/pair-scout.ts`、`pair-notes.ts`、`src/insights/pairing.ts`。`test/pair-scout*.test.ts` 使用假 ACP 验证并发、身份、两种发法和统计；真实模型验收办法写在设计文档。

## 记忆也记团队的经验（2026-12-05）

- **改了什么**：“怎么写记忆”的第一问从“这和本人有关吗”改成“这对本人或这个团队以后有用吗”。本人的事照旧；群里同事之间问出来、查出来的结论（原因和机制、系统的行为与限制、谁负责什么、踩过的坑怎么绕），和本人无关也记，记在材料所在的空间。公共通知、一次性的进度、某一张工单的经过、闲聊仍然不记。
- **从哪读起**：`roles/_common.md` 的“怎么写记忆”（`skills/omem/references/memory.md` 里是同一段），`roles/ingest.md` 第 2 步，`roles/memory-reviewer.md`（“和本人无关”不再是撤回的理由）。写入前的确定性检查 `src/memory/quality.ts` 没动。
- **没验**：没有用真实模型跑过；上线后看团队空间里新记忆的数量和复核的撤回比例。

## 跟进说“等本人决定”却没带问题的报告拒收（2026-12-05）

- **出过的事**：一件研究的跟进在报告的 decisions 里写“已请本人选择”，状态写 `needs-owner`，`askOwner` 却是空的。交办里那一项一直停在等跟进，本人没有收到任何问题卡，后面几轮报告还写着“等本人答复”。
- **改了什么**：`submitSupervisorReport` 收到 `needs-owner` 且 `askOwner` 为空的报告时，查这件长任务各交办里还在等跟进的修改项问题（`code_tasks.state='assistant'`，`supervisor.ts` 的 `waitingTaskQuestions`）；有既没在本人的问题卡上、这一轮也没答的，就拒收，报错里列出编号和 `questionId`，说明要本人定的写进 `askOwner`、能答的写 `answers`、只是等已发出的卡时状态不要写 `needs-owner`。角色说明加了一句“本人只看得到 askOwner 里的问题”。
- **没管的**：报告带着别的问题、却漏了这一个的情况不拦（跟进可以有意先压着一个下游问题）。
- **从哪读起**：`src/agents/supervisor-report.ts` 的 `submitSupervisorReport`，`roles/supervisor.md`，`test/supervisor-code.test.ts`。

## GitHub 失败日志的摘要不再花在运行器的输出上（2026-12-05）

- **改了什么**：`github_run logs="failed"` 和推送后盯 CI 的失败摘要，原来有一半以上是步骤开头的 `env:` 变量表和出错之后的收尾清理（恢复缓存、清 git 配置）。现在 `env:` 块收成一行“env: …（N 个变量）”，最后一个 `##[error]` 之后从“Post job cleanup.”起的内容不要；收尾步骤自己失败时它的报错在后面，照常保留。
- **从哪读起**：`plugins/github/ci.ts` 的 `dropRunnerNoise`（`logExcerpt` 和 `actions.ts` 的 `cutLog` 都先过它），`test/github-ci-provider.test.ts`。

## 连平台的请求在网络不稳时多试两次（2026-12-05）

- **改了什么**：`authFetch`（登录换令牌、刷新、连接的 API 调用、插件的 `api.fetch` 都走它）原来只对“连接没建立”的几种错误重试一次。现在最多再试两次（隔 0.5 秒、1.5 秒）：TLS 握手完成前被重置的请求什么都没发出去，写请求也重发；读请求（GET / HEAD、没有请求体）在中途断开时重发；中途断开的写请求仍然不重发。调用方自己的超时不重试。
- **为什么**：GitHub 插件第一次连真实账号时，常驻服务器到 `api.github.com` 和日志存储的连接隔几次就在握手前被重置，`github_runs` 偶尔失败，`github_run logs="failed"` 的日志取不到。
- **从哪读起**：`src/auth/providers.ts` 的 `authFetch`，`test/auth-fetch.test.ts`。
