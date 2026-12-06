---
title: 2026-12-05 晚到 12-06 凌晨的变化
summary: 从最近变化页移出的记录，正文保持原样。
kind: reference
updated: 2026-12-06
---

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
