---
title: 2026-12-06 白天的变化
summary: 从最近变化页移出的记录，正文保持原样。
kind: reference
updated: 2026-12-07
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

## 2026-12-06：结束长任务后的新调研正常交回，满 30 轮的报告交给跟进助手

报告交回只在目标为 Agent 续轮、发起运行带 longTaskId 时检查该长任务。旧任务结束或完成后，同话题里的普通提问和新交办仍沿自己的目标交回，不再通过会话或父运行误认旧任务。旧任务原先等待的报告仍作废交回并保留。

工作满 30 轮或其他续轮错误时，先回滚本次续轮，再将报告链接和停止原因交给跟进助手；没有跟进长任务时交回工作发起会话。交付成功后退出交回队列，其他交付异常沿用逐条隔离与 60 秒重试。

从 `src/web/research.ts` 的 wakeResult 与 pollWebResearch 读起；回归在 `test/researcher.test.ts`，包含真实结束接口、同话题新问答与新交办、实际 30 轮和失败续轮回滚。接口字段沿用现有任务列表与详情，见 `docs/v2/web-research.md` 的“网页接入清单”。

## 2026-12-06：交办活动页不再列“0 步”的会话

宿主给选 AI、等模型空位、已连接这类准备行打了会话的标签，所以会话卡在调用第一个工具之前时（豆包超时、排队时被取消、角色文件出错、重启），活动页会多出一行“0 步”。现在这样的行写“准备中”（这一段还在跑）、“没调用工具”（交了结论或写了文字）或“没开始干活”，后面跟它最后一条准备行，清理后端会话的行不算在内。宿主记录 omem 工具调用的 `tool-call` 事件也带 `phase`（start / end），之前被当成两行没有名字的会话，现在不算会话；需求拆分会话显示中文名。改动在 `web/src/components/RoundPhases.vue` 和 `web/src/lib/round-phases.ts` 的 `sessionOf`，回归在 `test/web-code-work.test.ts`。

## 2026-12-06：`web_read` 的宿主抓取只读公网地址

没有正文提供方时 `web_read` 由宿主直接抓取，成员默认也能用。现在先解析域名，解析到本机、内网、云元数据等保留地址就拒绝，重定向改为逐跳跟随并重新检查，避免借它读到本机的 omem 接口或局域网服务。内网页面照旧用 `import_url` 或浏览器工具（`import_url` 的抓取没有加这道检查）。从 `src/web/http.ts` 的 `publicFetch` 读起，回归在 `test/web-search.test.ts`。

## 2026-12-06：结束调研长任务后作废报告交回，其他报告继续交付

结果交回入口先检查接收长任务。已结束或完成时，记录作废时间与原因，保留报告，不再排工作续轮或唤醒跟进助手，也不再计入长任务的在做项。其他交回异常按记录隔离，回滚本条唤醒，登记错误与 60 秒后的重试时间；旧记录等待重试期间，后面的报告继续交回。

从 `src/web/research.ts`、`src/core/db.ts` 的最后一条迁移和 `src/agents/supervisor.ts` 的在做项查询读起。任务列表与详情接口新增 `deliveryCancelledAt`、`deliveryError`、`nextDeliveryAt`，含义见 `docs/v2/web-research.md`。回归在 `test/researcher.test.ts` 使用真实结束接口，在 `test/web-research.test.ts` 覆盖四条交回失败、重启恢复与重试。
