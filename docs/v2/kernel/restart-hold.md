# 重启不打断正在跑的一轮

本人一天要往常驻服务器上部署好几次（`omem peer call <设备> update`：拉代码、构建、重启服务），而那台机器上几乎一直有交办、评审、跟进、课题试验在跑。以前重启会把正在进行的一轮切断：重启后运行回到队列，在同一个 Agent 会话里接着做（`markRestarted` / `takeRestart`），但模型正在想的、正在调的工具、并行的几个评审检查都丢了要重做，恢复会话失败时整轮从头来。部署也常要等一个没人在跑的空档，这个空档很少有。

现在一轮 Agent 的进程可以活过 omem 的重启：重启前的 omem 把它交出去，重启后的 omem 接回来，这一轮接着跑完，不重发提示，结果照常交给运行。实现在 `src/kernel/agent/host/agent-host.ts`（宿主进程）、`src/kernel/agent/host/hosted.ts`（omem 这边：启动、登记、接回、清理）、`src/kernel/agent/host/host-frames.ts`（两边之间的帧），接进 `src/kernel/agent/acp/acp.ts` 的 `openAcpOnce`、`spawn.ts` 的 `launch`。

## 怎么做的

每一轮运行里的 ACP Agent 不再是 omem 的直接子进程，而是放在一个很小的“Agent 宿主”进程下面。宿主由 omem 起，但起完马上脱离（先起一个启动器，启动器再以独立会话起宿主后退出），不是 omem 进程树里的一员：PM2 重启 omem 时按进程树停进程，停不到它。宿主拿着 Agent 的 stdin、stdout、stderr，在数据目录的 `agent-hosts/` 下开一个本机套接字（Linux / macOS 是 Unix 套接字，Windows 是命名管道），omem 经这个套接字和 Agent 说 ACP，用起来和自己的子进程一样（`HostedChild`）。连接要带宿主启动时给的密钥。

宿主只懂一点 JSON-RPC：哪个请求是正在进行的这一轮（`session/prompt`）、Agent 发来的哪些请求还没人回答（比如问权限）。其余原样转发。

### omem 停下时

- 正常停止（`omem service restart`、部署后的重启）：`serve` 的退出流程先告诉每个宿主“我要走了”（`detachHostsForShutdown`），再给正在回答的工具调用最多 5 秒做完（`drainToolCalls`），然后退出。崩溃时没有这一步，宿主看到连接断了，同样处理。
- 宿主没有了 omem：Agent 照常跑；它这一轮说的话（`session/update`）宿主都记着；它问 omem 的事（权限）先压着，等下一个 omem 来回答；这一轮的最后结果也先存着。
- 宿主等一段时间（设置 `agents.restartHold.minutes`，默认 5 分钟）。到时没有 omem 回来，就取消这一轮、停掉 Agent、退出，这次运行回到以前的重启做法（同一会话里接着做，告诉它是重启打断的）。
- 宿主连着 omem 时 omem 主动停它（这一轮结束、取消、看门狗超时），宿主停掉 Agent 后退出；omem 断开时宿主上没有进行中的一轮（还在建会话，或这一轮已经交回），也直接停掉退出。

### omem 回来时

- 启动时照旧把被打断的运行放回队列。选 AI 前按运行和槽查 `agent_hosts`：唯一存活的宿主优先接回，沿用登记的后端、模型和强度，普通选型、排队和影响新轮次的超时设置不会换掉旧进程。原后端已移除或工作目录变化时停止接回。`hostSlot` 区分检查、档案和角色；同一评审负责人的定计划与汇总使用不同槽。
- 本机进程不能靠换工具令牌改变已有权限。托管时将身份、进程权限和挂载的摘要连同账号选择方式记进 `agent_hosts.ai`。接回前按原来的运行种类、成员或空间任务的账号政策重新准备。自动选择和明确指定来源分开处理，按任务类别出借的登录须仍获准。
- 成员账号实际注入的环境也计入摘要，登记中不保存这些值。前台继续用原进程前也核对同一份权限摘要。空间、账号或额外 MCP 服务器变化时，按新权限重开进程。
- 把旧工具令牌指向新授权前，核对摘要、原令牌和当前授权。身份、挂载、登录遮罩或出网隔离不符就停止，避免自动重发。缺少摘要的旧版本有令牌的轮次也要停，第一次升级前先等重要任务结束。云端回复只按原后端接续。
- 接回时宿主把这一轮里 Agent 说过的话交给新的 omem：重启前已经交给旧 omem 的那部分只用来拼出完整的回复，不再重复记成运行事件；之后的照常记下。然后 omem 发 `_omem/await_turn`，宿主把压着的权限请求、接回之后 Agent 新说的话交过去，这一轮做完时把原来那个 `session/prompt` 的结果作为它的回答。这一轮在 omem 不在时已经做完的，直接拿到结果。
- 允许交付文件的本机任务在接回后拿到最终答复时收取一次产物。上下文已满、交接给另一会话时，保留原来的收件目录，等最后一轮结束再收。
- 同一个槽有多个候选宿主时只按后端和目录选择唯一匹配，其余停掉。当前开关关掉后，已经托管的一轮仍接回，新轮次直接启动。
- 和以前的重启做法一样，“接回”的是这次运行里这个角色或检查重启后的第一轮。编码交办重启后的第一轮本来就是“接着做被打断的这一轮”，接回的正是那一轮。

### 这一轮里的工具调用

- Agent 拿到的 omem 地址（HTTP MCP 的地址、stdio 桥和 `omem tool` 用的 `OMEM_URL`）都换成宿主自己开的本机 HTTP 代理（宿主转发 `session/new` 时改写，起 Agent 时改环境变量），代理再转给 omem。omem 不在（或正在接回）时，调用在代理里等；接回之后放行，连接被拒（omem 还没起完）就过半秒再试。到时没有 omem 回来，等着的调用返回 503。
- omem 已经收到、做到一半时被重启切断的调用不重发（可能已经写了），照常失败，Agent 自己看着办。重启前那 5 秒就是为了让这种调用尽量做完。
- Agent 启动时拿的工具令牌只在旧 omem 的内存里。接回时宿主把它交给新的 omem，新 omem 核对它的哈希（登记里记着）后，让它代表这一轮重新准备的令牌（`aliasToolToken`）：同样的工具、空间和运行，一起撤销。命令拦截的垫片用的也是这个令牌和地址，同样经代理。
- 在 omem 自己的沙箱里跑的，Agent 的 `/tmp` 是启动时建的那个目录；接回时执行器替它跑受保护命令也改用这个目录（`private_tmp`），重跑时新建的那个删掉。

### 本人沙箱的 HOME 层和只读视图

符合托管条件的 Linux ACP 轮次在 omem 重启后继续使用原来的 HOME 层和只读视图。

- **启动交接**：omem 先把自己的 PID 写入 `agent-hosts/<id>.sandbox/pid`，HOME 层的 `run/pid` 符号链接指向它。宿主在启动 Agent 前锁住沙箱目录，原子替换持有者文件，写入宿主 PID。托管的 FUSE 进程在独立会话中运行，不监视宿主 PID；挂载持续到显式卸载。
- **Agent 退出**：宿主先合回 HOME 层、显式卸载视图。无论此时是否连着 omem，只要收尾有提示，就把 JSON `{runId,text}` 写入 `agent-hosts/<id>.status`。已连接或接回的 omem 在处理退出时读取该文件；断线期间退出则由扫描补读。提示记入对应运行的 `status` 事件，退出帧格式不变。
- **宿主被强杀**：omem 启动时和之后每分钟扫描托管资源，在锁内复核持有者 PID。只在该 PID 已消失时卸载遗留视图、丢弃未合回的层；持有者还活着时保留资源供接回。新开 HOME 层时（`begin`）也会回收同一会话下持有者已消失的层。

直接启动时，由 omem 在 Agent 退出后合回层、卸载视图。附件和产物的权限由视图打开时问 omem，接回后问的是新的 omem；断线期间以前问过能看的照看。层的合并规则和资料的可见范围见[日常沙箱](sandbox-everyday.md)。

### 登记

表 `agent_hosts` 记这台机器上的宿主：运行、槽、AI（含模型和强度）、目录、会话、Agent 的能力和名字、进程号、套接字、密钥、工具与中转令牌哈希、`owner`（现在和它说话的是哪个 omem）。它是本机进程状态，不同步到别的设备。运行和槽有索引，接回前最多读取两条登记。

宿主持有的后端会话登记宿主的进程号，活着时清理器会保留。启动时和每分钟的 `sweepAgentHosts` 清掉已退出的宿主，停止运行已经结束的宿主。停止只经带密钥的套接字，不按可能被复用的进程号杀进程。

## 哪些一轮会这样跑

- 第一期是运行里经 `runRole` 跑的 ACP 一轮：交办编码、评审和它的检查、跟进、课题试验、流程阶段、规则交给 Agent 的任务等。设置 `agents.restartHold.enabled`（默认开）关掉后都回到原来的直接启动。
- 对话会话用 `conversation` 槽托管进行中的一轮，发出前复核和退回重写分别使用 `conversation/recheck`、`conversation/revise`。备用后端沿用当前阶段的槽，发出前按实际后端保存会话归属；豆包接手后重启，仍读取原回复 ID，续聊记录归豆包。
- 后台复用会话每轮把登记转到当前运行，保持原工具令牌的运行归属。重启后接回这一轮，回复仍由原运行的渠道投递；两轮之间空闲的进程退出，前台以后按已存会话续接，后台以后新建会话。
- 探测直接启动。其他后端的范围见下表。

## 后端接回范围（2026-12-06）

| 后端或通道 | 重启后的行为 | 实现与剩余限制 |
| --- | --- | --- |
| 普通 ACP，包括支持 ACP 的豆包 CLI | 接回原进程的原轮次 | `acp.ts`、`hosted.ts`；不重新发送提示 |
| Claude 等使用出网隔离的 ACP | 接回原轮次；已建立的出网连接继续 | `egress-run.ts` 将代理交给 `agent-host.ts`；检查是否需要读请求体、出网权限及审批经套接字交给 omem，断开时等待。退出后把主机用量交回运行 |
| API key 中转的 ACP | 接回原轮次，恢复原中转客户端令牌 | Agent 的中转地址改到宿主代理，接回后核对 `relay_hash` 再恢复客户端登记。上游密钥与限流仍在 omem；重启切断已经进入 omem 的模型 HTTP 流时，由原 Agent 的后端重试机制处理。以后可将推理流与限流租约一起移到独立中转进程 |
| HTTP / HTTPS 工具入口，含 stdio MCP 桥 | 经宿主代理等 omem 回来 | HTTP 与 HTTPS 转发分别使用对应的请求客户端；stdio 桥的 `OMEM_URL` 一样改写 |
| 豆包 OpenAPI | 接着读取原回复，L3 恢复原 Git 交换仓库和授权 | `dispatch.ts` 保存 `output.doubaoTurns[slot]` 的会话、请求、回复 ID 和截止时间；有回复 ID 时用 `resumeDoubaoReply`，否则读原事件流。L2/L3 按槽保存票哈希与作用域，L3 保留交换仓库；没有保存工具票的旧轮次直接续读，不要求宿主工具服务；接回后继续工具和 Git 请求，不重新发任务、不延长总时限。接回前取消或失败也导回并撤票清理；原会话仍在队列或执行中时保留 |
| 不支持 ACP 的豆包 CLI、Claude / Codex CLI 后备 | 仍按后端会话续接，可能重新发送这一轮的任务 | 宿主目前识别 ACP 的 `session/prompt` 与结果；这些 CLI 的启动参数和输出格式不同。需要另加 CLI 宿主：保存请求或任务 ID、输出偏移与退出结果，接回时读原结果 |
| 非 HTTP(S) 的工具基址 | 直接启动，按旧会话续接 | 当前宿主代理只转发 HTTP(S)。需要把本地管道或其他连接的桥一并交给宿主；普通 stdio MCP 桥已经支持 |
| 云端工具授权 | L2/L3 接回原票；L1 只续读已有回复 | `cloud-tools.ts` 在本机 kv 保存支持接续轮次的哈希、作用域与槽，明文票不落库。请求时恢复并核对当前配置、用户、身份和空间。排队接回时返回 503，不撤票；结束、取消、会话清理或手动作废删除授权 |

## 编码评审从完成的阶段接着做

评审计划归属同一个检查点和全部仓库的提交。`code-loop.ts` 保存 `reviewCheckpoint`、`reviewPlanHeads`，一致时直接沿用 `reviewPlan`。未跟踪的评审临时文件不改变提交归属；已跟踪内容还有改动、仓库增减或提交变化时重新定计划。

`review-chain.ts` 按 `reviewHeads` 和轮次恢复：

| 重启时的位置 | 接回后执行什么 |
| --- | --- |
| 计划已交，检查未开始 | 用原计划，开始这一轮的检查 |
| 部分检查已交结论 | 保留成功的结论，只跑未完成或失败的检查；同轮需求拆分已交时也保留 |
| 负责人正在汇总 | 保留全部检查，接回汇总槽；宿主已消失时只重跑汇总 |
| 负责人汇总已保存 | 用原汇总继续交付；明确要求重跑某项时重新汇总 |
| 任一仓库的评审提交变化 | 重新检查并汇总，不沿用旧结论 |

状态逐项写出重跑和沿用的检查。计划、需求拆分、汇总分别使用 `review-plan`、`review-split`、`review-summary` 槽，互不接错轮次。中断时保留已有结论，不把未结束的检查记成失败。

恢复查询先用普通 SQL 限定候选，再在 JavaScript 中比对 JSON 字段。编码助手与未完成复看按父运行索引各取最多 100 条，Wiki 写作按父运行和类型取最多 1,000 条；助手直接复用运行列表，避免逐条读库。会话清理每次取最多 100 条到期记录，同时读入所属运行的状态和输出；豆包运行仍在排队或执行、且保存的回复尚未完成时保留对应会话。

编码已完成的恢复不自动提交剩余工作区改动。正常轮次在检查前记录编码待提交的路径，包含编码 Agent 新建但未暂存的测试，收尾只提交这一批。`.review-tmp/` 始终排除；检查后才出现的文件留在工作区，即使已暂存也先撤出暂存区。状态列出留下的路径，供编码 Agent 核对。

编码助手保存派发时的仓库提交、作用域及工作树。父轮恢复后按子运行找回已派发的助手，助手从自己的宿主接回编码轮次，已完成的追加轮次也保留。合并完成的助手记录交付状态，父轮不再次拣选它；恢复期间不重新分派同一批项。

## 各类运行的恢复位置（2026-12-05）

下表按 `src/kernel/agent/run/run-classes.ts` 列出的类型核对实际处理器。表中的“原轮次”指有存活宿主的 ACP 或已登记 ID 的豆包回复；后端会话接不回时执行未完成阶段，已经写入的业务对象仍由工具查重。机器重启不在独立宿主的保持范围内。

通用阶段结果写在 `runs.output.stageResults`，成功结束后才保存。键包含批次、页或轮次，失败及中断的阶段继续执行。处理器恢复后还会核对业务对象的当前状态：事项已结、页面已删除、规则已撤销时结束这次运行。

| 类别 | 运行类型 | 重启后的恢复位置、处理器 |
| --- | --- | --- |
| 日常整理 | `ingest`、`archive`、`archive-rule-draft`、`thread-summary` | 原轮次；通用 `agent` 调用保存完成结果，继续归属、游标及摘要收尾。`agents/jobs.ts` |
| 日常整理 | `ingest-shadow`、`memory-review`、`note-review` | 原轮次；已写的判定按材料、记忆及复核状态保留。`agents/jobs.ts` |
| 日常整理 | `memory-organize`、`skill-organize`、`curate`、`learn-feed` | 原轮次；通用阶段结果保留，接着工具写入后的收尾。`agents/jobs.ts` |
| 日常整理 | `item-settle` | 原轮次；事项状态和时间线保留，通用阶段结果保留。`agents/jobs.ts` |
| 日常整理 | `item-follow`、`item-takeover`、`commit-claim` | 接当前批次；跟进轮结果保留，接管与提交认领按各自已登记的步骤及证据接着做。`loops/flows/follow/index.ts`、`takeover.ts`、`commits.ts` |
| 日常整理 | `sync`、`lark-resource-parse` | 重新核对本批目录或附件；同步按已有材料更新，附件已解析时跳过。`agents/jobs.ts`、`channels/lark-resource-parse.ts` |
| 日常整理 | `role-merge` | 重新比较当前角色版本，确定性合并；需要模型的冲突处理重新调用。`agents/profile-jobs.ts` |
| 日常整理 | `distill-scout`、`file-scout`、`asks-backfill` | 原轮次；已结线索和已有问法保留，只处理尚待补齐的对象。`wiki/distill.ts`、`search/asks-backfill.ts` |
| 巡检分诊 | `heartbeat`、`triage`、`digest` | 原轮次；完成的阅读批次保留，接游标及下一批。`agents/jobs.ts`、`digest.ts` |
| 巡检分诊 | `mention` | 接当前分诊或等待点；已登记的接手、回复和等待期限保留。`mentions/mentions.ts` |
| 巡检分诊 | `first-look` | 已交判断、已发结果及深查登记保留；未交判断接原轮次。预筛和探测重查。`rules/first-look.ts` |
| 巡检分诊 | `problem-follow`、`item-deadline-check`、`wake` | 重新核对当前条件，再接续或唤醒；问题、事项及已交回报告按登记查重。`channels/listen-problems.ts`、`items/deadline-check.ts`、`agents/wakes.ts` |
| 巡检分诊 | `kb-scout`、`listen-coach` | 原轮次；知识库提案和场景经验已提交时保留。`channels/lark-knowledge.ts`、`listen-coach.ts` |
| 搭档 | `pair-scout`、`pair-followup` | 帮查在前台会话内运行，已有补查笔记保留；内存中的搭档对象不恢复，重启后的补答结束。没有独立的 `pair-scout` 队列处理器。`loops/chat/pair/pair-scout.ts` |
| 对话 | `ask` | 接当前回答、发出前复核或回复校验；已完成回答及最终轮次保存，已交付轮次不再次生成或投递。`agents/sessions.ts`、`jobs.ts`、`awareness.ts`、`reply-check.ts` |
| 对话 | `front`、`lark-command`、`guest`、`tutor`、`tab-plan` | 原轮次；短时命令解析、访客把关及界面材料准备会重做。`agents/front-desk.ts`、`jobs.ts`、`channels/lark-commands.ts`、`lark-guest.ts`、`remote/browser-tabs-plan.ts` |
| 写作 | `wiki-plan` | 已完成计划保留，已创建的写作子运行沿用，继续未派发的页面。`agents/jobs.ts` |
| 写作 | `wiki-write` | 初稿、补提交、每轮核对与修改分别保存；还原对应草稿，接未完成阶段。`wiki/verify.ts` |
| 写作 | `wiki-organize`、`brief` | 原轮次；完成结果保留，继续分类或简报收尾。`agents/jobs.ts` |
| 写作 | `wiki-resolve` | 原轮次；已解决的问题保留，继续未决问题。`wiki/verify.ts` |
| 写作 | `wiki-sweep` | 保存候选页、逐页核对及修改批次，只核未完成的页，沿用原修改子运行。`wiki/corrections.ts`、`verify.ts` |
| 写作 | `distill` | 页面计划及写作结果保留，已创建的页面子运行查重。已结提名跳过。`wiki/distill.ts` |
| 写作 | `dream`、`work-state` | 准备材料与写作阶段保留；整理游标推进后仍可恢复原批次。`agents/jobs.ts`、`work-state-job.ts` |
| Wiki 巡检 | `wiki-lint` | 原轮次；通用阶段结果保留，已标的问题保留。`agents/jobs.ts` |
| 编码 | `code` | 编码、检查点、助手、计划、检查、拆分及汇总按上节恢复；复看沿用原子运行与快照。`agents/code.ts`、`code-loop.ts`、`code-helpers.ts`、`code-overlap.ts` |
| 编码 | `design`、`req-split` | 原轮次；已提交的方案和需求节点保留，接关联材料及交付。`designs/assess.ts`、`agents/req-split.ts` |
| 评审 | `review` | 按同轮提交保留已完成的检查、拆分和汇总。`agents/review-chain.ts` |
| 评审 | `quality-audit` | 抽样、逐页及定级核对、修改批次分别保存；继续尚未完成的样本。`quality/audit.ts` |
| 评审 | `outcome-review`、`flow-review` | 原轮次；已回扫的回答、提名和流程复盘保留。`agents/outcome-review.ts`、`loops/flows/review.ts` |
| 评审 | `profile-review` | 复盘材料与结果保留；游标在复盘完成后推进。`agents/profile-jobs.ts` |
| 评审 | `replay-judge`、`eval-judge` | 内部评测子运行重启后报中断；父运行保留已完成的题目，未完成题目重建子运行。`agents/replay.ts`、`evals/run.ts` |
| 评审 | `speaking-review` | 退役类型，处理器直接结束。`agents/jobs.ts` |
| 调查交办 | `agent` | 原轮次；普通任务、发出前复核和回复校验分别保留。编码助手和复看各自恢复。同步请教的调用栈无法恢复，子运行结束为中断，提问方需重新取材料。`agents/jobs.ts`、`consult.ts` |
| 调查交办 | `peer-work`、`ai-policy-draft` | 原轮次；按原工作请求或草稿继续交付。`agents/peer-work.ts`、`ai-policy-proposal.ts` |
| 调查交办 | `rule-fire` | 重新检查等待条件，接延时或等待消息后的动作；已派发的 Agent 由自己的运行恢复。`agents/jobs.ts`、`rules/fast.ts`、`engine.ts` |
| 调查交办 | `rule-script` | 批准状态保留，脚本从头执行；尚需进程宿主适配脚本的输出与退出结果，写操作的重放需由脚本或插件按请求 ID 查重。`rules/script.ts` |
| 调查交办 | `peer-agent`、`agent-followup` | 前者为远端同步调用的旧运行，重启后结束；后者是保留的分类名称，没有队列处理器。`agents/jobs.ts`、`run-classes.ts` |
| 流程研究 | `flow-stage`、`study-trial` | 只接正在做的阶段或试验；完成阶段由事项状态保留。原轮次已有宿主或回复 ID 时保留准入，不按新额度把它退回。`loops/flows/engine.ts` |
| 流程研究 | `flow-runner` | 依据 `runnerResult.ref` 检查原外部作业；未拿到引用时以运行 ID 作幂等键启动。`loops/flows/plugins/runner.ts` |
| 流程研究 | `flow-reconcile`、`flow-blocker-check` | 保留已核对的进展，阻塞核对接原轮次；只应用仍属于当前阶段的结果。`loops/flows/reconcile.ts`、`blocker-review.ts` |
| 流程研究 | `peer-trial` | 在执行设备接回原轮次；试验证据和报告仍归原请求。`studies/remote-host.ts` |
| 长任务跟进 | `supervise` | 唤醒计数、分支汇总与已交报告保留；接当前跟进轮次，不再次派发已交报告的工作。`agents/supervisor.ts` |

内部类型 `probe` 的同步探测中断后结束；`replay`、`eval` 保留完成的题目，`replay-arm`、`eval-arm` 与裁判子运行仍报中断。它们需要将题目的调用上下文与结果通道持久化，才能在父运行接回原子运行。同步请教、搭档补答也需要独立的结果交接协议，不能仅靠保留 Agent 进程恢复原 JavaScript 调用栈。

## 限制

- Agent 自己对工具调用有超时：Codex 调 MCP 工具默认 60 秒，Node 的 fetch（stdio 桥）等响应头 5 分钟。omem 重启加上接回超过这个时间，那一次工具调用在 Agent 那边就算失败了，和以前一样由模型自己决定重试。重启越快越好：构建在重启之前做完，接回发生在运行重新开始的那一刻。
- 接回之前，运行要先备好这一轮的说明：按任务挑经验、带上相关记忆和相近的技能，这几步都要查检索进程的向量通道。重启后这条通道在装载全部向量（向量上百万条的库要几分钟），查询排在它后面，每次最多等 30 秒，查不到就不带（挑经验时只按经验自己的向量挑），这一轮照常接回，最坏要晚两分多钟。2026-12-05 之前，挑经验时查问法向量超时会让接回的一轮直接以“检索通道超时”失败（`runner.ts` 的 `taskLessons`）。
- 机器重启、`systemctl` 重启整个服务单元，会连宿主一起停掉；这时回到以前的做法。
- 每一轮多一个 Node 进程（宿主，几十 MB 内存），起一轮多一两百毫秒。
- Linux 上 bubblewrap 沙箱、固定挂载的描述符、npm 源配置的管道经启动器和宿主原样传给 Agent（同样的描述符号）。

## 测试

`test/kernel/agent/sandbox/hosted-sandbox.test.ts` 在本机 Linux 用临时 HOME 和 store 运行真实 overlay、FUSE 挂载，三条用例均通过：接回后退出、断线期间退出、宿主被 `SIGKILL`。三种情况下的文件、挂载和运行记录预期见[沙箱验收](../acceptance.md#linux-本人沙箱)。

`test/kernel/agent/agent-host.test.ts` 用两个 App 实例开同一个数据目录，代表重启前后的两个 omem（第一个交出宿主、停掉 HTTP 服务、忘掉工具令牌），用 `test/fake-acp-agent.ts` 的 `FAKE_MODE=gap`（说一段、等一个文件、再调 omem 的搜索、可以先问一次权限）和 `FAKE_MODE=thread`（`FAKE_DELAY` 拖长一轮）：

- 第一个 omem 开始的一轮在第二个 omem 下做完：同一个 Agent 进程，只收到过一次提示；omem 不在时发出的搜索在接回后成功，地址是宿主的代理；回复里有重启前说的话，那部分不再重复上报。
- omem 不在时 Agent 问的权限，交给第二个 omem 回答。
- omem 不在时这一轮已经做完，第二个 omem 接回时直接拿到结果。
- 到时没有 omem 回来：宿主和 Agent 都退出，第二个 omem 按以前的做法在同一会话里接着做（提示里有“omem 重启打断了这次任务”）。
- omem 不在时运行结束了：清理时停掉宿主。
- 没有重启的一轮照常跑完，宿主随之退出。

`OMEM_TEST_HOSTED=1` 让测试里所有一轮都经宿主跑（`test/helpers.ts` 默认关），可以用它把会话、卡住、换后端、权限、会话清理、跟进这些测试经宿主再跑一遍。
