# 后台任务与批次清单

> [主动策略与后台整理重构](automation-policy.md)的配套清单。源码基线 `fa419534b`。下文把源码默认值和建议试点值分开。各实例可覆盖默认值，运行页应显示当时实际生效的版本与来源。

## 1. 现有入口和批次

用 `GET /api/runs/sends` 查下表的 `task`。`daily.site` 区分决策请求（`decision`）、一次性调用（`oneoff`）和 Agent 启动（`agent`）。`daily.lane` 和 `byLane` 按发送时的通道统计。升级前的记录、未登记的任务和没有独立通道的步骤都计入空串。

`byTask` 合并同一任务在各发送处的次数，附当前登记的 `label` 和 `lane`。关掉模块仍可查到名称。表中“轻判不可用时”列写登记值，横线表示没有这一步。`run` 沿用原流程，`hold` 留到补看，`skip` 跳过这批。各任务运行时读取自己的登记值和实例设置，见各模块的 `modelTasks`。

| 任务 | 发送计数的 `task` | 通道 | 轻判不可用时 | 当前一批 / 限制 | 先做的改动 |
| --- | --- | --- | --- | --- | --- |
| [新增材料精读](../../../src/context/sources/jobs/ingest.ts) | `ingest-condition`、`ingest-precheck`、`ingest-kind`、`ingest:ingest`、`ingest-shadow:ingest` | P2 | `ingest-precheck` 为 `hold`，其余为 `run` | 同一人、同一空间合并排队，每批最多 40 份。跟、常规、汇总各等安静 10、30、240 分钟，最长等 30、180、720 分钟，每人每份每天上限 12、6、2 次。常规会话连续 3 次精读没有结果就转汇总。手动固定优先于临时档位，临时档位优先于自动档位。只入库跳过。积压达 300 行或 30000 字可提前，当天次数用完留到次日。 | 有临时条件的会话每批新行先轻判。命中就马上精读，每天另计 12 次。没命中或模型不可用时照原档位排队。<br>全是自动追加且合计不超过 60 行时先轻判。判定没有就推进已读位置，拿不到结论照常精读。整份文档、手动整理、带要求或优先采集的仍等半分钟。 |
| [自动归档](../../../src/context/sources/intake/archive.ts#L264) | `archive:archivist` | P2 | — | 每批上限 40 份；执行阶段重查硬归档、版本。 | 用空间/来源路径的硬规则处理高确定性路由，低置信只建议；不同 ACL 不共批。默认不自动跨空间搬迁。 |
| [存量材料整理](../../../src/context/memory/digest.ts#L39) | `triage:triager`、`digest:distiller` | P3 | — | 选择查询一轮最多约 400 份另加在途；粗筛默认每批 150 份；精读默认 40 份、约 15 万字符，首份过大目前仍收；可设 1–300 份、1–60 万字符和并行 1–16，API 默认并行 1。精读逐份交结果，没读完的下一批先读，连着两批没读完的一次最多 5 份单独再读。 | 沿用 [DigestJobs](../../../web/src/modules/sources/components/DigestJobs.vue) 已有的范围估算、暂停与批量设置（新建表单默认并行 2）。补足过滤预览、超大切片和可验证产出；hash 未变或 run 完成不算新产出。 |
| [标注、记忆复核](../../../src/kernel/config/knowledge.ts#L128) | `note-review:note-reviewer`、`memory-review:memory-reviewer` | P2 | — | 默认每空间累计 10 条，或等待约 24 小时进入复核；批上限分别 20 / 30。引用变化默认最多 20 条/滚动 24 小时。实际触发时间取决于检查周期。逐条交结果，内容没变、已被取代或删掉、本人写过或改过的先筛掉；没轮到的下一批先看，连着两批没轮到的一次最多 5 条单独再看。 | 先排除无关段落变化。纠正/来源失效优先；已有确定性质量规则保留。重复错误聚类后修一次。 |
| [记忆目录整理](../../../src/context/memory/jobs/review.ts#L220) | `memory-organize:memory-organizer` | P3 | — | 固定 60 条/轮，最多连 20 轮；有未归档内容或周期性重整条件可启动。 | 树与增量指纹没变化时不启动；重整前计算未归档量和用户相关性；每批子运行受全局预算，不能自连 20 轮占满。 |
| [Wiki 沉淀与核查](../../../src/context/wiki/distill.ts#L25) | `distill:wiki-planner`、`distill:wiki-writer`、`distill-scout:distill-scout`、`file-scout:file-scout` | P2 | — | 普通提名 10、数据口径 25、最多规划 4 页/批；写作主批默认滚动 24h 8 批（不含作家/核验的额外调用）。核查线索 20、文件 8、漏搜 10 条/批，另有种类预算和并行。 | 同口径提名按来源指纹归并，先查页面覆盖与使用；候选低价值可延期。预留写作和检查子预算，记录每个实际产出。 |
| Wiki 的其余后台：[补写](../../../src/context/wiki/coverage.ts)、[巡检和目录整理](../../../src/context/wiki/upkeep.ts)、未决问题、[每晚抽检](../../../src/context/sources/quality/audit.ts)、指正排查 | `wiki-plan:wiki-planner`、`wiki-write:wiki-writer`、`wiki-write:wiki-checker`、`wiki-lint:wiki-linter`、`wiki-organize:wiki-organizer`、`wiki-resolve:wiki-writer`、`quality-audit:wiki-checker`、`wiki-sweep:wiki-checker` | P3 | — | 补写每晚 3 份、每空间 2 份，没被引用的文档 30 天后重排、不看材料变没变；巡检每空间 3 小时一次、每批 10 页，同步后排的那一次没有上限；未决问题每晚 20 个；抽检每晚 8 页；指正排查 15 页。新材料精读、存量整理、做梦、研究角色也直接写页面。 | 见总方案第 8 节：所有写入路径共用一道形态检查，新建页只走提名；补写按材料版本和分数下限；同步后的巡检受同一批量和冷却约束。 |
| [会话摘要](../../../src/kernel/agent/session/live.ts#L80) | `thread-summary:summarizer` | P2 | — | 新消息常规默认 10 条，闲置回收时可降到 3 条；[作业](../../../src/kernel/agent/jobs.ts#L521)最多取 80 条，逐条截长并排除命令，随后拼旧摘要。 | 空闲时释放连接。优先写入新增的证据和决定，话题内容有变化时等下次使用再更新全文摘要。 |
| [回答结果回扫](../../../src/loops/improve/outcome-review.ts#L93) | `reply-outcome`、`outcome-review:outcome-reviewer` | P3 | `reply-outcome` 为 `hold`（隔一小时再判，满一周不再等），回扫为 — | 默认 15 个回答/批、每日目标 200 个回答，发送次数按轮计，来源场所另有上限，默认夜窗。 | 优先看被纠正、已知负反馈和敏感漏报；普通案例抽样，有配额故障直接延期。保留覆盖率和抽样权重。 |
| [做梦整理](../../../src/kernel/agent/jobs/periodic.ts) | `dream:dreamer` | P3 | — | 存量轮转 80 条。 | 历史复盘由空闲预算限流。 |
| [心跳巡检](../../../src/loops/supervise/heartbeat-gate.ts) | `heartbeat`、`heartbeat:heartbeat` | P2 | `heartbeat:heartbeat` 为 `hold`，预筛为 — | 补看和新材料合计最多 60 份。预查先看精读结果和事项、会话关联。普通定时深查默认至少隔 120 分钟，间隔没到的材料留到下一轮。决策模型都在暂停时，普通材料默认留到补看。 | 按订阅的增量触发。 方案 2.4：不再起 Agent，“在盯、在等的事有回音”由精读在读的那一次里按技能处理；到期提醒和杂务仍由宿主按时做。 |
| [工作状态](../../../src/context/work/work-state-job.ts#L101)、日报、周报 | `work-state:work-state`、`brief:brief` | P2 | — | 期间的变化取自[共用的清单](../context/work-state.md#共用的变化清单)，另收集打开的事项、文档等，各限量；工作近况没有变化时不起模型，简报和周报写明没有变化。 | 在没有实质改期、交付、阻塞或负责人变更的日子不跑摘要 Agent。 |
| [工作指标取数](../../../src/context/metrics/agent-collection.ts#L48)和提议 | `agent:assistant`、`metric-proposal` | P2 | `metric-proposal` 为 `hold`（下一小时再判），取数为 — | 未绑定 provider 的到期指标按主体与空间组为 Agent 作业，最多 40 个此类作业/天（运行上限，非指标数或额度）。 | 绑定可审核的固定配方，按同来源/窗口去重；失败隔离；异常修复按故障组，不按指标逐个叫 Agent。 |
| [事项结算](../../../src/kernel/agent/jobs/periodic.ts#L59)、跟进和到期检查 | `item-settle:item-follow`、`follow`、`item-follow:item-follow`、`item-deadline-check:assistant` | P1 | 预筛和跟进为 `run`，其余为 — | 周期筛选的结算每类取至多 20 个候选，持续跟进另外由对象状态、群消息触发。精读按“事项跟进”技能记下本次任务所属用户的事项变化。读完或预判跳过就推进游标。其他人的事项仍由单独的事项跟进接手。精读没读到或等过时限的行由事项跟进读原文，结算和到期检查仍按时执行。 | 已接手、已答复、到期和明确转换可以确定性判断。只订阅与下一步相关的证据，防止每条群消息都唤起每个开放事项。 |
| [帮你回复](../../../src/loops/rules/listen/first-look.ts)、[联合分诊](../../../src/loops/intake/listen-triage.ts)、[在跟的问题](../../../src/loops/intake/listen-problems.ts) | `firstlook`、`first-look:first-look`、`listen-triage:listen-triage`、`watch` | P1 | `run` | 帮你回复限时 90 秒，超时、出错都按“接着查”起深查；规则每条每天 30 次，超过后直接交给 Agent。联合分诊本身是一次 Agent 运行，失败时每个关注照常各跑一批。在跟的问题到回查时间不过预筛，也不占关注的每日次数。 | 并进总方案 2.1 的阶梯，和有人找你共用结论和每日次数；轻判不可用时按任务的配置处理，联合分诊失败不扩散到每个关注。 |
| [规则引擎](../../../src/loops/rules/engine.ts)的模型判断 | `rule-judge`、`rule-check` | P1 | `run` | 每条规则每小时最多 60 次模型判断，计数只在内存里；另有 `check` 动作、60 秒一次的快速检查、定时、文档轮询、对象和内部事件、网页观察自动建的规则。 | 判断计数持久化并进统一预算；同一事件多条规则共用一次事实整理，不各问一遍。 |
| [持续跟进](../../../src/loops/situations/instances.ts)、[工作线现状](../../../src/loops/intake/listen-assist.ts)、[流程接手](../../../src/loops/flows/takeover.ts)、长任务和编码的自动跟进 | `situation`、`situation-awareness`、`situation-teaching`、`item-takeover:assistant`、`supervise:supervisor` | P1 | 持续跟进的归属为 `skip`，进展和提议为 `run`，其余为 — | 持续跟进每条每天 12 次（硬上限 100），归属由决策模型判；工作线每人每天 8 次；接手每件每天 6 次；长任务按检查间隔唤醒。 | 都按订阅的变化触发，没有变化不唤醒；各自的每日次数并进按人的预算。 |
| 自动建事项、流程判断和进展核对 | `item`、`flow-blocker`、`flow-when`、`flow-done`、`flow-reconcile:flow-reconcile` | P1 | `run` | 按候选事项和正在推进的阶段判断。 | 按变化触发。 |
| 认领代码提交和执行流程阶段 | `commit-claim:commit-claim`、`flow-stage:角色` | P1 | — | 流程按阶段选择内置角色，档案用 `assistant`。 | 按变化触发。 |
| 档案、关注和流程复盘，重答、评测、问法补写、未搜到的核查和归档夜扫 | `profile-review:coach`、`listen-coach:listen-coach`、`flow-review:coach`、`replay-arm:assistant`、`eval-arm:assistant`、`asks-backfill:asks-writer`、`miss-scout:miss-scout` | P3 | — | 各有批量或每日上限。归档夜扫选出材料后交给自动归档。 | 按可延迟的任务安排。 |
| 技能整理、学习补卡、筛选关注群和知识库 | `skill-organize:skill-organizer`、`learn-feed:tutor`、`curate:curator`、`kb-scout:kb-scout` | P3 | — | 按各自的批次处理。 | 按可延迟的任务安排。 |
| 对话陪练、访客把关 | `pair-scout:pair-scout`、`pair-check:pair-checker`、`pair-watch:pair-watcher`、`pair-second:assistant`、`pair-followup:assistant`、`gatekeeper`、`guest` | P0 | 访客提问和把关为 `run`，陪练为 — | 跟着一次对话或访客提问发生，陪练有秒级时限，把关问决策模型。 | 属于用户发起的交互，走保留额度；只登记和计量，不按后台限流。 |
| 到期提醒补要点、规则审批人判断、判断是否忽略通知 | `reminder-point`、`rule-approver`、`notify-ignore` | P1 | — | 每次通用模型调用按轮计。 | 按时效处理。 |
| 判断本人是否已知、后台对话跟进 | `notify-known`、`ask:assistant` | P1 | `run` | 通知按条判断，后台对话按轮计。 | 按时效处理。 |
| 学习通知偏好 | `notify-learn` | P2 | — | 按通用模型轮次计。 | 随通知反馈处理。 |
| 选后端和处理交办中的补充说明 | `choose-ai`、`route`、`fallback-order`、`work-supplement` | P0 | `run` | 按决策请求或通用模型轮次计。 | 用户发起的交互走保留额度。 |
| 试调模型、重跑决策、合并角色和编写规则 | `model-test`、`decision-test`、`decision-replay`、`role-merge`、`rule-compile`、`archive-rule-draft:archive-rule-writer`、`ai-policy-draft:ai-policy-writer` | P0 | — | 模型试调与重跑按请求计，其余按轮计。 | 用户发起的交互走保留额度。 |
| 任务内的向量、重排、图片、语音和注入检测 | `embed`、`rerank`、`image`、`voice`、`injection-guard` | 空串 | — | 按 HTTP 请求计。 | 在 `bySite` 里看 `oneoff` 的次数。 |
| [会议实时旁听](../../../src/adapters/channels/lark/lark-meetings.ts#L393)、[群关注](../../../src/adapters/channels/lark/messages/lark-watch.ts)、[有人找你](../../../src/loops/mentions/mentions.ts) | `meeting`、`meeting-answer`、`watch`、`triage`、`progress`、`handler` | P1 | `run` | 主要是时间/上下文窗口；实时会议当前以约 5 分钟/60 行作为判断节拍之一。不同入口有自己的合并与分诊。 | 直接信号不等批；把普通语义判断限制在有权限的短窗口，按主体和策略版本分桶。两种模式切换不补发旧消息。 |
| 同步、检索索引、状态审计、定时提醒、授权与过期清理 | — | — | — | 不应被当成模型作业；部分同步完成后会投递派生处理。 | 保证同步、检索和确定性提醒不被 AI 配额拖住。给独立 CPU、IO 和重试窗口；隔离派生产物，不吞游标。 |
| 对话、私聊指令、手动问答、研究、跨设备交办、整理标签页和手动出卡 | `ask`、`front`、`lark-command`、`agent`、`agent:researcher`、`peer-work:assistant`、`tab-plan`、`tutor:tutor`、`study-trial:角色`、`peer-trial:角色` | P0 | — | 研究试验按所选内置角色记账，档案用 `assistant`。 | 用户发起的交互走保留额度。 |
| 交办编码、方案设计和评审 | `code:coder`、`agent:coder`、`code:business-analyst`、`req-split:req-splitter`、`design:tech-designer`、`code:tech-designer`、`code:评审角色`、`review:评审角色`、`agent:评审角色` | P0 | — | 评审角色为 `reviewer`、`review-lead`、`review-business`、`review-arch`、`review-history`、`review-simplify`、`review-style`。 | 交办和必要评审走保留额度，限定子调用。 |
| 插件自动化 | 按调用的任务计 | 按实际任务 | 按实际任务 | 调用范围由能力声明决定。 | 插件申报来源、ACL、限额和计量能力，按申报内容检查准入。 |

每个 `task` 只登记一个通道。工作指标取数、规则的 Agent 动作、会议旁听和“有人找你”的接手共用后台助手时，都记在 `agent:assistant`（P2）。归档夜扫安排的归档判断和新增材料共用 `archive:archivist`（P2）。手动重试沿用原任务标识。

做准入时还要对照调度登记，逐个核对后台入口的任务类型、计量单位、能否使用 AI、负责人、限额和截止策略。新增的定时作业要先登记才能从低优先级后台启动 Agent。区分手动和主动时看谁发起、为谁做。

## 2. 可调的量，和用户实际看到的量

当前的每日请求上限按实例和通道设置。管理员可在 `agents.capacity.lanes` 给 P1、P2、P3 分别填 `perDay`，默认不限。通道内各任务共用次数，按实例时区零点重新计数。查 `GET /api/runs/sends` 时，`byLane` 的 `perDay` 是今天的上限（`null` 表示不限），`sends` 和 `held` 分别统计所选日期内发出和拦下的次数。

下表列出按任务试点的设法。

| 参数 | 含义 | 试点设法 |
| --- | --- | --- |
| 扫描上限、扫描游标 | 这轮可从来源读多少元数据；和模型无关 | SQL 以版本/时间和主键稳定分页。夜间回填隔离队列。 |
| 最小合并目标、最长等待、回看窗口 | 攒到目标就发；最老合格候选超过等待上限也发；过期是否丢派生任务单独设 | 常规精读目标 6 份、最多等待 8 分钟；发批上限先保留 40，不影响既有原料入索链。明确找人和紧急事项不等。 |
| 候选上限、单件/单批正文预算 | 送出多少项与文字多少是两个维度；首件过大不能无限覆盖上限 | 有巨件则按授权后的稳定片段拆分，保留父版本；默认使用摘要与出处，需证据才打开原文。决策小批可先试同证据下 4–8 项，不跨用户或风险档。 |
| 并行、最大发送次数、子任务数、时间预算 | 防止一个批次扩成无上限的模型/Agent 树 | 试点常规 lane 同主体同空间 1 个在途。同一批预算从第一次排队起生效，超过额度留待后续，不连续重试。 |
| TTL、最大积压、每小时/每日上限 | 断供时如何有界恢复，避免没价值的旧工作重新洪峰 | 紧急保时效、普通优先新鲜变化；老而仍有效的候选加年龄权重。历史补扫限额、过期与跳过都可查看。 |

批次详情把**累计扫描**和**本批不同候选**分开。按 `候选 → ACL 拒绝/硬过滤/合并/待判 → 准入 → 实际交付模型或确定性处理 → 完成/部分完成/延期/失败` 展示。每个唯一候选每阶段记录唯一终态，重试与物理发送另计；同一材料的不同版本与同一 run 的多个问题不混算。「实读」只有有模型输入或工具读取回执才报；ACP 不可见时显示未知。

空间管理员默认可看共享批次聚合；成员可看自己的批次详情、抑制原因、样例及出处。预览提供三档：纯硬规则无需 AI；对照既往决定录痕不调用模型；新版本语义回放明确显示预算，限额运行且没有副作用。提供「为什么做」「为什么没做」「标记误报/漏报」「恢复本条」「暂停同类」「调整过滤」入口。优先复用「运行」和「整理存量材料」，不另造全功能后台。

示例，仅为合成记录：扫描 100 条元数据 → 70 条不合格或版本相同 → 12 条归并 → 18 个候选入批。10 个硬匹配，6 个联合小判（两次发送，含一次重试），2 个等待；其中新产出 3 条，其余不因已判断就算成功产出。各阶段原因和父子调用能对上，原始材料仍可检索。

## 3. 怎么量真实批量和实际降幅

旧版本只能用运行的输入大小估算候选量。以下只读 SQLite 查询给出某一任务完成批次的候选数量分布；先绑定 UTC 区间和白名单参数。不要拿它当真实读取量、调用量或所有状态的吞吐。PostgreSQL 走同等语义的方言查询；应用新增统计仍用统一 DB 层。

```sql
WITH batches AS (
  SELECT CASE WHEN json_type(input, :path) = 'array'
              THEN json_array_length(input, :path) END AS candidate_count
  FROM runs
  WHERE kind = :kind AND status = 'done'
    AND created_at >= :from_utc AND created_at < :to_utc
)
SELECT candidate_count, count(*) AS batches
FROM batches
GROUP BY candidate_count
ORDER BY candidate_count;
```

入料、归档、精读和粗筛用 `$.sourceIds`；沉淀用 `$.ids`；核查用 `$.leads`；回答回扫用 `$.picks`。空值是未知或另一子类型，不归零。新版本用实际派发计数与完成回执，P50/P90 以批次为样本；再报告单件批占比、多次重试率、实际投入和新产出，分手动、在线、定时和历史补扫对比。公开仓库只保留合成例和统计方法。

验收使用匿名合成数据、假模型、假平台和可控时间，至少覆盖：

1. 强制限制、继承、成员关闭、私人/共享 prompt 隔离，排队撤权；规则缺字段与决策不可用都不能被当成负样本。
2. 双入口同事件先于判定去重。群内寒暄和明确改期混批，保留后者。待处理事件旧轮结束、新轮未开始或更换群，不产生任何旧目的地通知。
3. 稳定原件立刻可检索、不等待精读；晚到和版本更新可重入；异常中段重启只恢复未完成候选；暂停、恢复和切回旧链路不重复通知。
4. 共享总 deadline、跨模型与限流层重试一起耗尽次数；队列中途熔断，发前拦截且发送计数为零。日额度跨重启恢复后仍禁止请求；临时容量只放一个探针，本地判定与外部发送分开计量。
5. 同权限、同素材多问的一次请求只计一次发送；双模型错误时显示未知；并发执行的有效配额不可超卖；计入或明确标记未能捕获的 Agent 内部子调用。
6. 学习回放不能触发任何外部写；自动改动不覆盖手写提示词。留出集按群和时间隔开，重复话题不能一半训练一半验收；分层抽查静默与触发两侧。极少见的高风险场景样本不足时只能人工或影子，不因一周没投诉就自动收紧。

7. 同一发言人同一话题发重复消息不续跑 Agent；首次明确求助、补证据并催进度、已结束后的新事件分别走不同动作。工作线同一时间戳跨页不漏发，重新投递不重发。群内私有关注规则不进入他人有效策略。
8. 上线未开始不采样；定时汇总及阈值触发各自幂等。改阈值可复用同口径基线；新增指标先预热；改口径重新计数；换轮次、换群、删指标后旧动作不可发。
9. 决策题增删或重排不应悄悄改变高优先级的动作；评分分布 [0,1,0] 和 [.5,0,.5] 的期望同为 1，但等级至少为 2 的概率分别为 0 和 .5。反转响应键顺序仍按题 ID 解析，缺题或错型不判静默。
