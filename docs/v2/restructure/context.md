# 第 6 期：context 种类、注入声明和预设

建议先登记种类与环节，再迁出注入实现，最后开放开关和预设。全开部署沿用今天的文本、工具、预算、定时记录和数据；关闭种类是后一波新增的行为。

本文依据 `docs/restructure-context` 的起点 `6cf32fab8bf640368cc259086eac40a52a495bc6`，核对日期为 2026-12-13。代码锚点采用仓库相对路径、函数名和大致行号。后续交办开始前须在合入第 3、5 期后的版本重新核对热点，不能沿用旧行号直接编辑。

## 1. 现状

### 1.1 种类和存储不一一对应

`src/context/` 有 9 个目录，`src/loops/` 有 16 个目录。目录名表示代码职责，不能直接当成知识种类：检索是服务，`profiles` 是 Agent 画像；人物画像在 `sources/profiles.ts` 和个人 Wiki 人物卡中。模块表目前只有 `mocks`、`uidesign`。依据：`scripts/structure-layers.ts` 的分层规则；`src/app/module-list.ts:7–10` 的 `moduleList`；`src/kernel/agent/role-catalog.ts:6–69` 的 `coreRoles`。

下文用短名表示种类：材料、聊天、页面、口径、人物、记忆、事项、工作线、工作近况、待决、流程、需求、技能、档案、案例、仓库经验、指标。检索、运行记录和身份属于支撑服务；其中待决虽列为状态种类，执行审批的能力仍归内核。

| 种类 | 怎么存、版本策略 | 读进运行、写工具 | 出处、维护和代码锚点 |
| --- | --- | --- | --- |
| 材料 | `sources`、`chunks`、`symbols`、`code_refs`；同空间同 URI 更新正文，删除留墓碑。代码另有基线、分支叠加索引 | 默认不自动塞全文；任务提供材料片段，或 `search/scan/find_symbol/read_source` 按需读。`import_url/save_note/write_file` 等写入 | `src:<id>#Lx-Ly`；锚点随正文变化定位。`src/context/sources/store.ts` 的 `upsertSource`（约 128–205）、`deleteSource`（约 284）、`readSource`（361）、`appendToSource`（500）；`code/code-index.ts` 管基线与刷新 |
| 聊天 | 聊天材料仍在 `sources`；外部消息、omem 会话消息另有原始消息记录。聊天按行追加，滚动会话摘要单独保存 | 采集与对话入口带消息；`read_conversation/lark_chat_history/read_source` 读。外部采集器和会话写入负责追加，通用 Agent 没有改原话工具 | `src:` 与 `msg:`；不能把会话摘要当消息原文。`src/context/sources/store.ts:500` 的 `appendToSource`；`src/kernel/agent/session/threads.ts` 的消息存储；`src/kernel/agent/jobs.ts:534–564` 的 `thread-summary` 处理者 |
| 页面 | `library/<空间>/wiki/*.md` + `pages/page_links/page_cites/page_writes` 索引；Git 版本、别名和历史读取 | 检索可命中页面，`read_page` 读正文；`write_page/move_page/delete_page/confirm_page` 等治理。主助手排除了 `write_page`，写作角色有它 | 页面链接 `[[slug]]`，正文回到 `src:`；写作、核对、巡检、整理、回扫维护。`src/context/wiki/pages/storage.ts` 的 `indexPage`（127）、`writePage`（178）、`pageAsOf`（304）；`tools/pages.ts` 写工具；`src/loops/chat/roles/assistant.md:4` 的排除项 |
| 口径 | 工作文件 `数据/口径/<系统>/<对象>.md`，存为 `sources.kind='work'`；数据源目录也是工作文件。重写整篇，Git 记录；无专属口径表 | 走材料检索和 `read_file/read_source`，写 `write_file`；禁止追加，同对象及别名查重 | `src:`；回扫线索由 distill-scout 核查，写作流程沉淀。`src/context/metrics/definitions.ts` 的 `entries`（71）、`checkDefinitionWrite`（103）、`dataActive`（123）；`src/context/sources/work.ts` 的 `writeWorkFile`；`src/context/wiki/roles/distill-scout.md` |
| 人物与群画像 | 共享事实在 `profile_facts`，修订新增记录指向 `revises`，撤回也留记录；个人卡在 Wiki `people/`。共享画像没有独立 `space_id`，可见性由每条引用的材料决定 | `read_profile/update_profile`；整理、写作、对话和跟进会带短画像。写入检查引用读权限、行号和是否确实描述该人或群；个人卡经 `write_page` | 共享事实的 `refs` 回到材料；个人卡用页面链接。`src/context/sources/profiles.ts` 的 `writeProfileFact`（314）、`profileFacts`（413）、`STALE_AFTER_DAYS`（38）；`run-context.ts` 的 `peopleChatsContext`；`src/context/work/work-state.ts` 的 `personCard`。这是两种存储，不能整体归到 `context/profiles` |
| 记忆 | `memories` 和目录、召回、复核记录；`valid_from/valid_to/supersedes/superseded_by` 链，撤回保留 | 偏好和经验常驻注入，相关记忆每轮补充；`recall/remember/supersede/forget/organize_memories/review_memories` | `mem:<id>`，`source_refs` 可指材料、消息或记忆；写前质量检查，写后复核、目录整理、做梦。`src/context/memory/store.ts` 的 `Memory`（11）、`remember`（130）；`quality.ts`；`jobs/review.ts`；`src/kernel/agent/run/lessons.ts` |
| 事项、时间线 | `items/item_events/item_changes` 等；当前状态可更新，时间线和幂等变化记录保留 | `read_item/list_items` 和任务焦点注入；`upsert_item/note_item_change/settle_items`，跨空间更改另有提议工具 | `source_refs` 和 `item-event:<syncKey>` 锚点；提醒、到期检查、收尾、外部事项同步。`src/context/items/store.ts` 的 `Item/ItemEvent`（33–65）、`upsertItem`、`addItemEvent`；`changes/changes.ts`、`changes/expiry.ts` |
| 工作线 | `items.kind='line'`，`items.now/phase/watch_until` 和 `item_next`；现状快照覆盖，历史变化走事项时间线 | 事项焦点、群与人背景、跟进任务带线；`upsert_item` 写 line，`propose_lines/submit_line_state` 交现状，经 track/lines 工具组 | 线状态、下一步带 `refs`，观察期收尾保留总结。`src/context/items/work/lines.ts` 的 `submitLineState`（114）、`createLine`（470）；`src/context/items/changes/lifecycle.ts`。`context/work` 不是线的存储目录 |
| 工作近况 | 个人 Wiki `state/work`，人物卡同在个人 Wiki；Git 页面版本，保留用户手写小节 | 主人的普通对话、分诊、巡检等带摘要；`work-state` 角色用 `write_page` 更新，兼写共享人物画像和提议工作线 | 页面引用材料；夜间 `work-state`。`src/context/work/work-state.ts` 的 `WORK_STATE_SPACE/WORK_STATE_PAGE`（18–19）、`workStateBrief`；`work-state-job.ts`；`src/kernel/agent/session/sessions.ts:309–324`。本分支仍有固定个人页，主体期还要校正 |
| 待决问题 | `asks`、草稿和决策记录；pending 到 answered/cancelled/lapsed，一次回答落库后分派处理者 | `ask_user/wait_answer/withdraw_ask`；运行消息、待办卡、流程关卡也带它。权限审批直接调用内核 | 运行、会话、`context` 关联对象；接收人决定谁能答，失效扫描维护。`src/kernel/asks/asks.ts` 的 `createAsk`（179）、`answerAsk`（505）、`lapseAsk`（408）；`ask-expiry.ts`；`recipients.ts`、`src/kernel/identity/decisions.ts`。不是能整体关掉的普通知识模块 |
| 流程阶段 | `library/_flows` 定义 + `item_flows/item_stages/item_stage_log/item_flow_rounds`；运行保存定义快照，阶段日志追加 | `list_flows/read_flow/read_flow_object`，焦点与阶段任务带状态；`save_flow/stage_report/stage_reopen`、宿主 `changeStage` | evidence、阶段日志 refs 和关联事项；提交归属、对账、跟进、阶段 runner。`src/loops/flows/definitions.ts` 的 `saveFlow`（286）、`startFlow` 在 `engine.ts:58`；`store.ts` 的 `changeStage`（约 84） |
| 需求 | `req_nodes/req_versions/req_links` 等；版本快照和更正、业务变化记录，不仅是阶段记录 | 检索 `requirement` 命中；`req_tree/req_read/save_requirements`，编码任务和评审对照需求 | `refs/source_refs`、测试点和交办关联；req-splitter 拆分，编码验证写测试结果。`src/context/items/work/requirements.ts` 的 `ReqVersion`（52）、`snapshot`（203）、`reindexReq`（153）；`tools/requirements.ts` |
| 技能 | `library/_skills`、个人 `_users/<用户>/skills`、分组与晋升记录；Git，active/draft，内置及插件播种记录 | 索引、挂载说明、每轮相近建议；`read_skill/save_skill/organize_skills`、个人技能工具和提议路径 | 技能文件及 Git 历史，正文可带材料引用；技能整理、Agent 技能收取、复盘、晋升提示。`src/kernel/agent/prompt/specs.ts` 的 `readSkill`（292）、`saveSkill`（395）；`src/context/skills/personal-skills.ts`、`skill-promote.ts`、`jobs/organize.ts` |
| 档案与内置角色 | `_agents/*.md`、`_roles` 自定义副本和 overlay；Git。插件档案是另一来源，角色由 coreRoles 或模块 roles 登记 | 档案正文就是角色段；主助手可带档案目录；`list_agents/save_agent/propose_profile_change`，角色管理另有接口 | 文件历史和 `profile_proposals` 的理由、运行依据；`profile-review`、role-merge。`src/kernel/agent/prompt/specs.ts` 的 `readAgentSpec/saveAgentSpec`（约 160–205）；`builtin-roles.ts`；`src/context/profiles/profile-jobs.ts:213–275`。`context/profiles/profiles.ts:24` 是档案统计视图 |
| 排查与回复案例 | Wiki `cases/`、工作文件、`reply_samples`、演示经验文件并存；案例决策会更新，案例页走 Git。没有统一追加表 | `nearCases/casesText/playbookOf` 注入关注、分诊和处理；写作写案例页，`submit_playbook` 写工作文件，回复结果回扫更新样本 | Wiki/工作文件回到 `src:`；样本通过消息、运行和回复对象回查。`src/loops/intake/listen-cases.ts` 的 `nearCases`（80）、`playbookOf`（43）；`listen-coach.ts`；`src/loops/improve/outcome-review.ts`。编码的历史问题另查 review_findings，不应把两者合成一种表 |
| 仓库经验 | `repo_lessons`，含模式、路径、状态、证据与命中统计；同文本/模式合并证据，编辑更新原行，不是纯追加 | 编码与评审任务带 `lessonsText`；`propose_repo_lesson`，空间设置编辑 | `lesson:<id>`，证据关联历次评审及根交办；自动采纳门槛和编码轮守卫。`src/loops/coding/code-lessons.ts` 的 `saveLesson`（49）、`proposeLesson`（89）、`lessonsText`（129）、`previousLessonMaterial`（147）、`checkLessons`（241） |
| 指标 | `metrics/metric_points` 等；定义更新，读数按时间与维度记录；active/paused/proposed/dropped | `metric_read` 和焦点中的越界指标；`metric_define/metric_record`，管理接口和采集器写点 | 定义的依据、记录 note/runId 与查询材料；内置统计、外部/Agent 采集、门槛通知。`src/context/metrics/metrics.ts` 的 `defineMetric`（164）、`recordPoints`（332）、`readMetric`（529）、`collectDue`（738）；`src/loops/intake/tools/metrics.ts` |

### 1.2 归属和晋升的实际边界

“空间里共用”和“全库能查到”不同。现有 API 以可读空间过滤，多数种类没有单独的全库存储层；实例级目录也不等于所有成员都能读。以下的晋升是现状，第 4 期统一通路仍在准备。

| 种类 | 个人 / 空间 / 全库支持到哪 | 现有晋升或共享 |
| --- | --- | --- |
| 材料、聊天、页面、口径 | 个人空间与普通空间；跨空间可联查，无全库独立层 | 材料归档和移动、平台副本；没有通用“不复制正文的晋升”。依据 `src/context/sources/work.ts` 的 `moveWorkFile`、`intake/homing.ts`；页面目录在 `wiki/pages/storage.ts:62` |
| 记忆 | `space_id` + 可空 `user_id/agent`；个人记忆与空间共享记忆，专属角色经验可随角色跨空间使用 | 更正链已有，统一晋升没有。依据 `src/context/memory/store.ts:11–45,110–130`；`src/kernel/agent/run/lessons.ts:23–43` 的 `lessonRows` |
| 人物 | 共享事实按引用可见性；个人卡目前是主人的个人 Wiki | 共享画像可直接写入，无独立晋升步骤。依据 `src/context/sources/profiles.ts:314–370,413`；`src/context/sources/run-context.ts:82–103` 的 `personBrief` |
| 事项、工作线、需求、流程 | 事项有 `space_id/user_id`，需求按空间；流程定义在实例库，可限定适用空间，实例不是全员可见承诺 | 共同线已有成员跟进关系，事项跨空间更新有提议；没有统一状态晋升。依据 `src/context/items/members/shared-lines.ts`、`work/requirements.ts`、`src/loops/flows/definitions.ts:231–286` |
| 工作近况、待决 | 近况仍固定个人页；待决有用户、会话、运行和接收人，不是三层知识库对象 | 不应晋升私人的未答问题；结果可成为材料/决策记录。依据 `src/context/work/work-state.ts:18–24`、`src/kernel/asks/asks.ts:179–225` |
| 技能、档案 | 技能有实例目录、空间挂载和个人目录；档案有实例目录/插件来源及空间限定，没有对称的每人档案目录 | 个人技能有晋升提示和确认；档案/技能更改有 profile_proposals。依据 `src/context/skills/personal-skills.ts`、`skill-promote.ts`；`src/kernel/agent/prompt/specs.ts` 的目录与 SpecSource |
| 案例、仓库经验、指标 | 案例页/工作文件按空间，回复样本按关注等归属；仓库经验按 repo 空间；指标可关联空间、事项、关注、采集人 | 经验合并证据可自动启用；其他暂无统一三层晋升。依据 `src/loops/intake/listen-cases.ts:80`、`src/loops/coding/code-lessons.ts:89–125`、`src/context/metrics/metrics.ts:53–109` |

### 1.3 一次运行实际怎样拼提示词

执行入口已搬到 `src/kernel/agent/run/runner.ts`，不是 `src/kernel/agent/runner.ts`。`prepareRun` 先选角色、身份和工具，按权限、评审、访客、后端能力裁剪，再拼 `[common, body, environment].join("\n\n---\n\n")`。任务运行先算 `lessonsOfTask`，每轮相关记忆和技能加到 message。会话另经 `sessions.ts` 构造冷启动背景与续轮消息。依据：`run/prepare.ts:210–280,378–437,490–516`；`run/runner.ts:530–557,617`；`session/sessions.ts:280–380`。

| 注入段 | 决定条件和数量 | 当前实现 → 将来归属 |
| --- | --- | --- |
| 共同说明、角色正文、AGENTS.md | `toolSections` 按工具、本地能力和场景删小节；没有统一 token 配额，预算测试检查整个 system 字符数 | `prepare.ts:410–418`、`prompt/instruction-sections.ts` → 内核角色渲染；专项小节随种类声明过滤 |
| 当前空间、SPACE.md、工作目录 | 空间必须存在；本地工具后端才带目录；正文 `.trim()`，无统一截断 | `prepare.ts:378–384,436` → 空间/运行内核；目录不是材料全文 |
| 仓库说明、相关空间 | 工作仓库由运行关联取出；相关空间按可读范围，访客不联查；列出检索工具名 | `prepare.ts:380–385` 和前面的 readable/related 计算 → 空间内核 + 材料相关说明 |
| 偏好、专属经验、剩余经验目录 | 对话最多 60 条偏好；专属经验 ≤12 全带，否则最新 6。任务最多 16 条专属偏好、12 条专属经验、8 条共享相关项；任务前 2000 字用于挑选，无向量取较新项，向量有 lessonFloor=0.55 | `run/lessons.ts:65–159` 的 `standingLessons/lessonsOfTask` → 记忆 |
| 每轮相关记忆 | `memory.passive.enabled`，缺向量返回空；默认 cosine≥0.6，最多 5；重排可另设门槛，等待 3 秒。任务只给 recallPurpose=answer 的角色，upkeep 角色不被动带；会话按 session 去重 | `memory/passive.ts` 的 `nearMemories/passiveRecall`；`run/runner.ts:540–555`；`session/recall.ts:30–57` → 记忆 |
| 空间挂载技能 | 有 `read_skill`；当前空间、父空间和工作仓库，过滤可读范围；挂载技能说明及名字由 spaceSkillsText 生成 | `prepare.ts:382–385`；`prompt/specs.ts` 的 `spaceSkillsText` → 技能 |
| 技能目录、相近技能 | 有 `read_skill`；建议开且所有技能已有向量才压缩目录，否则沿用完整目录。建议最多 4，threshold=0.55，standout=3.5；描述最多 120 字。回放禁用自动建议，hideSkills 影响目录 | `prepare.ts:393–402,561–570`；`context/skills/skill-suggest.ts:80–104,154–199` → 技能 |
| 个人技能 | 有 `read_skill`，排除 guest、boardAccess、shadow、replay；为当前 userId 取个人技能 | `prepare.ts:402`；`context/skills/personal-skills.ts` 的 `personalSkillLines` → 技能 |
| Agent 档案目录 | 主助手且没有指定 spec，有 run_agent 或 ask_agent；不是全部角色都带 | `prepare.ts:404–405`、`specs.ts` 的 `agentIndex` → 档案；执行当前角色本身仍归内核 |
| AI 选型、网络、命令与浏览器能力 | 有交办工具且 routing.automatic；网络提示还限制用户和工具。按后端、本地命令能力和模型是否读图给提示 | `prepare.ts:406,419–436,541–558` → 运行内核，不伪装成 context 种类 |
| 工作近况、群和人 | 主人的普通手输对话，未绑定事项且 workState.inject，摘要默认 500 字；冷启动带，页面变动续轮再带。群常见发言人最多 5，短画像 1800 字；成员/访客只读可见共享画像 | `session/sessions.ts:303–327`；`work/work-state.ts` 的 `workStateBrief`；`sources/run-context.ts` 的 `peopleChatsContext` → 工作近况、人物、工作线 |
| 事项、线、阶段、变化、指标、取舍 | 真实 focus 且 personalTurn，首次、hash 变化或 20 轮后再带；总预算 sessions.turnContextChars=1800。内部子预算线 300、下一步 225、事项 175、阶段 160、待定 260、变化 400、指标 235、取舍 260、关注 200，按剩余额截断 | `session/turn-focus.ts` 的 `focusBlock`；`sessions.ts:308,344–345` → 事项、线、流程、指标、案例；选择记录依原事项 |
| 态势感知、正在跟进、其他人的消息 | awarenessNote 回调与会话协调、转交、唤醒、关注分支；本轮小节场景变化会单独补 sceneGuide。不是 prepare 的统一常驻段 | `prepare.ts:410–411`；`src/loops/chat/awareness.ts:68`；`session/sessions.ts:350–380` → 跟进状态 + 运行/会话内核 |
| 专项任务背景 | 整理带更完整群画像；巡检带事项和人物；分诊/处理带案例与 playbook；编码任务、评审带需求和仓库经验。各入口自己定预算 | `sources/intake/ingest-context.ts`；`loops/supervise/heartbeat-material.ts:66`；`loops/mentions/triage.ts:143–154,handling.ts:237–242`；`loops/intake/watch-trial.ts:174–178`；`loops/coding/code-lessons.ts:129` → 对应种类的 task 注入 |

人物背景默认总预算 2400 字，最多 4 群、8 人、6 条线；首次对话和分诊又有更小预算。`peopleChatsContext` 会同时读画像、事项和工作线，拆声明时要保留组合顺序及共享总预算。依据：`src/context/sources/run-context.ts:30–44` 的 `ContextOptions/LIMITS`。

`<!-- when: -->` 的场景词实际是 `chat/background/memory-write/awareness/situation/data` 加 `run/run-kinds.ts` 全部运行种类，以及全部模块声明的 runKinds。`memory-write` 来自 remember 或 supersede，`data` 由调用者判断空间有没有数据工作。`tools:` 每行任一工具匹配，多行仍全部满足；`needs:` 只接受 local 或 tools。when 每行全部满足，多行任一满足，`!` 取反；即使小节已被工具隐藏，未知词仍报错。只有紧跟二级标题的注释解析，返回文本统一 LF 并 trim；HTTP 模式还去掉提及 unavailable 工具的整段。依据：`src/kernel/agent/prompt/instruction-sections.ts:5–45`；`run/run-kinds.ts:1–13`；`context/metrics/definitions.ts:123` 的 `dataActive`。

提示词日志保存 system 和 message，按内容 hash 压缩；默认开、保留 14 天，每段最多保存 400000 字。续会话事件的 system 可能是“此刻重新准备的 system”，以 systemSent 标志判断是否真的发送。预算测试是上限断言，长度相同仍可改字，因此它不足以证明逐字兼容。依据：`src/kernel/agent/prompt/prompt-log.ts:17–39,51–88`；`test/kernel/agent/prompt-budget.test.ts:157–160,209`。

### 1.4 环节读写矩阵

“读”包含角色授予的读工具、宿主直接读和任务输入；“写”以实际工具和宿主落库为准。授予工具表示可能读写，不能声称每轮都使用。`prepareRun` 还给非访客补 list_skills/read_skill、给档案和主助手补问答/工作文件等，表内省略反复出现的技能和常驻记忆，具体门槛见 1.3。

| 环节目录 | 实际读 | 实际写 | 直接调用或角色依据 |
| --- | --- | --- | --- |
| chat | 材料、页面、记忆、事项/线、需求、流程、人物、档案、案例、指标、待决 | 记忆、事项、待决、工作文件、档案/技能、流程等工具授予范围；主助手不能直接 write_page | `src/loops/chat/roles/assistant.md` 的工具组及排除；`src/kernel/agent/session/sessions.ts:303–380`、`turn-focus.ts` |
| intake | 消息、材料、画像、事项/线、案例、指标 | 采集归属/订阅、材料、案例 playbook、指标、事项关联 | `src/loops/intake/listen-cases.ts`、`listen-coach.ts`、`listen-items.ts`、`tools/metrics.ts`；curator/listen-coach/listen-triage 角色 frontmatter |
| coding | 代码材料、页面、记忆、技能、事项/线、需求、方案、仓库经验、运行/评审历史 | 代码；需求树、交办修改项/测试结果、事项时间线、仓库经验、待决 | `src/loops/coding/roles/req-splitter.md`、`business-analyst.md`、`review-lead.md`；`tasks/req-split.ts`、`tasks/stage-results.ts`、`code-lessons.ts`。交结果工具由运行补齐，不能只看 coder frontmatter |
| flows | 事项、材料、需求、流程状态、对象、运行、技能 | 定义、阶段日志、事项变化、待决；调用声明的 runner 产生专项结果 | `src/loops/flows/engine.ts` 的 `startFlow/attachFlows`；`store.ts` 的 `changeStage`；三个 roles 文件 |
| rules | 消息、材料、页面、记忆、画像、案例、事项、条件对象 | 规则记录、工作文件、待决；agent 动作可写其实际工具允许的种类 | `src/loops/rules/engine.ts`、`listen/first-look.ts:135`、`roles/first-look.md`；`acting.ts` 切换身份与范围 |
| situations | 消息、事项、工作线、运行进展、已有调查材料 | 跟进状态、待决、助手产生的事项/材料/记忆等 | `src/loops/situations/settings.ts` 的 `situationMember`；`awareness.ts` 的 `tickSituations`；`src/kernel/agent/session/sessions.ts` 的 situation 分支 |
| mentions | 原消息、材料、工作近况、共享画像、事项、近似案例、playbook | 回复样本、待决、事项/调查结果，深查取当前助手工具；triage 本身无工具 | `src/loops/mentions/triage.ts:143–154`、`handling.ts:237–242`、`roles/mention-triage.md` |
| supervise | 材料、页面、记忆、事项/线、流程、人物、工作近况、指标、运行、研究台账 | 事项、工作文件/周报、待决、长任务结果；supervisor 能转达编码状态和研究发现 | `src/loops/supervise/roles/{heartbeat,brief,supervisor}.md`；`weekly-report.ts:93–164`；`long-tasks.ts` 的 `upsertItem/addItemEvent` |
| studies | 事项、流程、代码材料、试验台账、研究发现 | 方向/试验/发现、待决、事项阶段与编码修复关联 | `src/loops/studies/service.ts` 的 `proposeDirections/reportTrial/readLedger`（35/101/179）；`trials.ts`、`workspace.ts`、`auto-follow.ts` |
| designs | 材料、页面、记忆、需求、事项、技能、旧方案、评审历史 | 方案版本、意见、待决、工作/事项关联 | `src/loops/designs/roles/tech-designer.md`；`store.ts` 的版本存储与 anchorHolder；`tools/objects.ts` 的 `validateItemRefs` |
| uidesign | 设计规范、快照、方案/原型、工作区、材料 | 规范提议、检查、原型版本、待决、编码/阶段关联 | 已有 `src/loops/uidesign/module.ts` 和 `module/{tools,hooks,start}.ts`，`tools/` 的 moduleDef 注册 |
| mocks | 站点、Mock 集、工作区、原始抓取内容 | Mock 集、提议与站点关系；assist 可把内容导入材料 | 已有 `src/loops/mocks/module.ts`；`assist.ts` 的 `importText`；工具和预览钩子随模块 |
| learn | 材料、页面、记忆、学习目标和复习卡 | 卡、复习状态、目标 | `src/loops/learn/jobs/cards.ts` 的 `tutor/feedGoal/learningTick`；`roles/tutor.md` 的 create_card/learning_progress |
| insights | 材料引用、口径、记忆用量、事项/线、流程、研究、运行、回复结果、指标 | 学习摘要通知等；洞察查询本身主要读统计，不能误报为写记忆 | `src/loops/insights/insights.ts:360,429,437,518`；`search-funnel.ts:15`；`learning-digest.ts` |
| improve | 运行和会话、材料、页面、记忆、技能/档案、流程、事项、案例、仓库经验、口径查询记录 | 记忆、档案/技能提议、流程定义、仓库经验、回复结果、查数记录、提名、回放/评测记录和采纳效果 | `src/loops/improve/roles/coach.md/outcome-reviewer.md`；`replay.ts` 的 `applyEffects`；`evals/cases.ts`；`outcome-review.ts`；`behavior-changes.ts` |

内核登记的后台角色按 **role-catalog 的分组** 再核对一次。角色所在目录与分组并不总一致，tutor 在 wiki 组，ai-policy-writer 在 improve 组。

| 分组 | 角色和实际读写差异 | 依据 |
| --- | --- | --- |
| research | researcher 读材料/页面/记忆，写工作文件/页面/记忆/待决 | `src/loops/chat/roles/researcher.md:4` |
| chat | assistant 见上表；front-desk 读运行、材料、记忆、事项；pair-scout/checker/watcher 读页面、画像、记忆、材料，交 Pair 结果；guest 只读材料/页面/聊天；gatekeeper、mention-triage、summarizer 无工具，任务输入和宿主保存仍有读写；first-look 读材料/页面/记忆/会话交分诊；listen-triage 只交分诊；tab-organizer 操作浏览器页和计划 | 各 `roles/*.md` 的 frontmatter；`src/kernel/agent/role-catalog.ts:84–86`；`src/kernel/agent/jobs.ts:75,534` |
| work | heartbeat、brief、supervisor 见上；item-follow 读事项/材料/需求/整理结果，写变化和收尾；flow-reconcile 读流程对象/事项/运行/材料，写阶段；commit-claim 读材料/事项写提交归属；work-state 读材料/页面/记忆/事项/运行，写个人页、画像和线提议 | `src/loops/flows/roles/*.md`；`src/context/work/roles/work-state.md`；role-catalog:87 |
| code | req-splitter 写需求；business-analyst 只调查并交简报；tech-designer 写方案；coder 写代码与任务结果；reviewer 与五项评审读材料/页面，各自有不同的记忆/事项/需求工具；review-lead 多 propose_repo_lesson | `src/loops/coding/roles/*.md`、`src/loops/designs/roles/tech-designer.md`；`prepare.ts:253–261` 的评审过滤 |
| intake | ingest 读材料/页面/记忆/事项/人物，写整理发现/画像/记忆/事项/页面/标注/提名；archivist 写归属；archive-rule-writer 只提归档规则；triager 写关注度；curator 写订阅；note-reviewer 读材料/页面，写标注复核；kb-scout 读平台目录、交归属建议 | `src/context/sources/roles/*.md`、`context/memory/roles/note-reviewer.md`、`loops/intake/roles/curator.md`、`src/adapters/channels/lark/roles/kb-scout.md` |
| wiki | planner/writer 读材料/页面/人物/整理结果，写规划/页面/问法/整理结果修订；checker 交核对；linter 写页面/未决状态；organizer 移/写页面；distiller 写页面/记忆/标注；distill-scout/file-scout/miss-scout 核查并提名/补问法；asks-writer 只读页面/材料补问法；tutor 写学习卡 | `src/context/wiki/roles/*.md`、`context/search/roles/asks-writer.md`、`loops/learn/roles/tutor.md` |
| memory | dreamer 可写页面/记忆/事项/技能/档案；memory-reviewer 只交记忆复核/问法；memory-organizer 整理记忆目录；skill-organizer 整理技能分组 | `src/context/memory/roles/*.md`、`src/context/skills/roles/skill-organizer.md` |
| improve | coach 见上；listen-coach 写 playbook；outcome-reviewer 写回复结果/提名；replay-judge/eval-judge 无工具，宿主写评分；ai-policy-writer 只提 AI 规则 | `src/loops/improve/roles/*.md`、`src/loops/intake/roles/listen-coach.md`、`src/kernel/agent/roles/ai-policy-writer.md` |

### 1.5 维护任务、定时和开关

内置定时由 `src/kernel/runs/scheduler.ts:25–67` 的 `DEFAULTS` 登记，`src/main.ts:26–128` 注册 runner，`src/kernel/agent/jobs.ts:565–643` 等注册运行处理者。DEFAULTS 的 enabled 只决定新库，已有库的行保留；模块新增 schedules 则由 `scheduler.ts:124–145` 的 onModuleSync 重算。以下是 context 相关的完整默认任务分组，渠道和设备维护另归第 5 期或内核。

| 维护对象 | 默认开的任务 | 默认关的任务 | 额外触发和维护实现 |
| --- | --- | --- | --- |
| 材料/聊天 | activity、repo-sync、digest、archive-sweep、note-review | 无 | 导入触发整理与归属判断；引用锚回填、群聊拆分、索引刷新在启动段。`sources/jobs/ingest.ts`、`sources/intake/archive.ts`、`sources/quality/audit.ts` |
| 页面 | wiki-coverage、wiki-resolve、quality-audit | miss-scout | 材料变化触发 linter，写后检查、目录整理、提名写作不全依赖定时。`wiki/upkeep.ts`、`wiki/verify.ts`、`wiki/distill/tasks.ts` |
| 问法/检索 | 无独立必开的问法补写任务 | asks-backfill | 写页面/记忆时问法更新；问法 FTS 重建、向量打包/补齐在启动循环。`search/asks/*`、`main.ts:423–462` |
| 记忆 | memory-review、memory-organize、dream | 无 | 写前校验；被引用记忆复核；digest 合并；`memory/jobs/review.ts`、`dream-consolidate.ts` |
| 人物/工作近况 | work-state | 无 | 整理写共享画像；stale 是读取和维护时判定，不是独立“人物定时”。`sources/profiles.ts`、`work/work-state-job.ts` |
| 事项/工作线/流程 | heartbeat、item-sweep、item-digest、item-provider-sync | brief | 变化触发跟进、提交归属/对账、提醒；周报 weekly-report 默认开。`items/changes/*`、`loops/flows/engine.ts`、`loops/supervise/weekly-report.ts` |
| 技能/档案 | profile-review | 无 | profile-review 同时过期提议、检查技能晋升；Agent 技能整理是每分钟 loop，不在 DEFAULTS。`context/profiles/profile-jobs.ts`、`context/skills/agent-skills.ts`、`main.ts:60–65,326–339` |
| 案例/指标/复盘 | outcome-review、learning-digest、eval-collect | replay | heartbeat 调 collectDue 并收集案例、触发 listen-coach；回扫写口径提名。`kernel/agent/jobs/periodic.ts:193–218`、`loops/intake/listen-coach.ts`、`context/metrics/metrics.ts:738`、`loops/improve/outcome-review.ts` |
| 学习 | learn | 无 | 没目标不做；tutor 按目标/新材料触发。`loops/learn/jobs/cards.ts:55` |
| 待决 | 无独立 DEFAULTS | 无 | 启动 sweepStaleAsks，回答边界校验，运行/事项结束失效。`kernel/asks/ask-expiry.ts`、`asks.ts:505` |

其余 DEFAULTS：holiday-refresh、lark-docs-watch、lark-readers、review-thread-sync、platform-sync、lark-kb-discover、lark-kb-read、peer-backup 默认开；lark-curate、lark-poll 默认关。规则还登记 kind=rule 的自定义定时。它们分别是工作日、渠道采集/权限、评审平台、连接同步、设备支撑，不能遗漏到“全关后台”的验收里。依据：`scheduler.ts:25–67`；`main.ts:74,85–128`。

| 现有“开不开”的键/状态 | 默认与关掉后的实际效果 | 与种类开关的差距 |
| --- | --- | --- |
| `modules.disabled` | 默认 []；启动同步设计、Mock 的工具/角色/路由/任务/设置；重启生效 | 目前不覆盖其余 context 与环节。`kernel/modules/switch.ts:8`、`host.ts:94–103` |
| `schedules.<id>.enabled`（表字段，不是 config.json 嵌套键） | DEFAULTS 见上；改行停止定时触发 | 工具、手动运行、事件触发和导航仍在。`kernel/runs/scheduler.ts:80–118,184–195` |
| `archive.autoMove/members`、`archive.nightly` | true/true/60；nightly=0 停夜间归档预算 | 不关材料、整理、归属判断工具。`kernel/config/knowledge.ts:75–80` |
| `wiki.coverage.nightly/perSpace`、`wiki.questions.nightly`、`wiki.corrections.sweep` | 3/2、20、15；零缩停对应批次 | 页面读写与变化触发仍在。`knowledge.ts:88–90` |
| `wiki.distill.writing.runsPerDay`、`scouts.<distill-scout/file-scout>.perDay`、`backfill.runsPerDay` | 8、各 60、6；零停止对应队列 | 各自控制写作、核查、补提名，不能总称“Wiki 开关”。`knowledge.ts:13–38` |
| `notes.review.enabled`、`memory.review.enabled`、`memory.passive.enabled` | 全为 true；关闭分别停标注复核、记忆复核、每轮相关召回 | 常驻偏好/经验不受 passive 开关控制；记忆工具仍在。`knowledge.ts:130,156,185`、`run/lessons.ts:23` |
| `dream.consolidate.perNight`、dream.gate 条件 | 2，阈值决定攒多久；perNight=0 只关合并这一路 | dream 定时和其他整理仍须单独关。`knowledge.ts:44–61` |
| `embeddings.provider`、`embeddings.kinds`、`rerank.enabled`、`search.provider` | 向量 provider 可选 none；kinds 可选 chunk/page/memory；rerank=false；全文服务仍独立 | 模型/检索线路开关，不能替代种类开关。`knowledge.ts:193–238`、`search/providers.ts` |
| `quality.audit.enabled/fix` | true / wrong；fix=off 只停自动修复 | 抽检和页面发布核对是不同入口。`knowledge.ts:260–276` |
| `items.expiry/infer` | true/true；分别停自动过期/根据原会话推断办完 | 不停手动事项、提醒、线和流程。`kernel/config/work.ts:171–182` |
| `flows.commits.enabled/gateLadder.enabled/follow.enabled`，`follow.maxRunsPerDay` | true/true/true、12；停提交归属、自动过关升级、消息跟进；0 停跟进额度 | flow runner、定义和阶段工具还在。`work.ts:210–221` |
| `workState.inject`、`workState.people` | true、8；关摘要注入或人物卡数量设 0 | 夜间任务与共享画像读写继续。`work.ts:236–243` |
| `agents.skillSuggest.enabled/skillPromote.enabled`、`agentSkills.takeOver/autoOrganize` | true/true、false/true | 分别停建议、晋升提示、收取、分组；技能目录和 read_skill 留着。`kernel/config/agent.ts:337–340,421–429` |
| `agents.autoAdvance.taskLoop/preCheck`、`agents.codeCi.enabled`、`agents.design.mode` | true/true、true、auto（可 never） | 编码自动推进/检查/CI/先设计；不能停编码或方案工具。`agent.ts:232–247` |
| `longTasks.auto.studies/code/agentWork` | true/true/true | 停自动成为长任务，不停研究、编码、Agent 工作。`work.ts:185–188` |
| `replies.check`、`replies.outcome.enabled/review.enabled` | true/true/true | 发出前核对、结果判定、回扫分别控制；案例照样存。`knowledge.ts:94–116` |
| `pairing.preset` 及 scout/check/watch/double.enabled | 默认 off；自定义分别控制 | Pair 是可选环节，问答本身仍运行。`kernel/config/conversation.ts:1–62` |
| `mentions.enabled/firstLook/reply.lark.*` | mentions=true、firstLook=false；代发 group/p2p=off | 代答/快速分诊的开关，不是聊天材料开关。`kernel/config/channels.ts:304–336`；`firstLook.to` 只决定结果送达位置，不是启停开关 |
| `notify.today.enabled/itemPush.owner/learnFromReactions`、members 的 routine/listen/skills/today/flowReview/push | 前三项默认 true；成员限制按分配 | 通知和成员使用授权；种类开关不得覆盖这些权限。`channels.ts:346–369`；`work.ts:49–64` |
| `agents.promptLog.enabled`、`media.auto.enabled` | true、false | 日志和附件压缩，不代表运行或材料关闭。`agent.ts:328`、`kernel/config/system.ts:231` |
| skills 的 active/draft、分组开关；metric 的 status/schedule；规则/关注/插件 enabled | 各对象自身状态 | 对象级开关，种类停用后这些值都必须保留。`prompt/specs.ts:426`、`context/skills/skill-groups.ts`、`context/metrics/metrics.ts:34–36`、`loops/rules/store.ts` |

后台总入口是 `boot(...,{background:false})`，但在它之前仍会同步 Wiki、队列迁移、播种技能/流程、挂 flow 监听、清理旧待决和安排归属任务；worker 仍启动。普通 serve 的 background 段另有规则、持续跟进、技能、渠道轮询等定时器。指标维护在 heartbeat 内。故“不开 DEFAULTS”无法保证没有后台业务动作。依据：`src/main.ts:144–176,208–280,304–364,413–462`；`src/kernel/agent/jobs/periodic.ts:193–218`。

### 1.6 硬依赖与可以解开的接缝

| 使用方 → 依赖 | 今天为何依赖 | 第 6 期处理 |
| --- | --- | --- |
| 页面 → 材料 + 检索 | 引用索引直接读 sources，规划/核对依赖 search/read_source | 当前保留必需；页面仅手写可不查库，但不能用它冒充自动写作验收。`wiki/pages/storage.ts:103–160`、`wiki/roles/*` |
| 记忆 → 材料锚 + 检索索引 | remember 写 textIndex，source_refs 定位；相关召回依向量服务 | 全文检索支撑必需，向量可选；后续可让索引 provider 接收事件。`memory/store.ts:1–9,130`、`memory/passive.ts:43–47` |
| 口径 → 材料 | 是 sources.kind=work 的子集，通用 write_file 执行口径检查 | 保留存储，增加分类声明；不能关指标时顺带关口径。`metrics/definitions.ts:71–113`、`sources/work.ts` |
| 人物 → 材料 + 当前身份/渠道映射；个人卡 → 页面 | 每条事实的引用决定可见性，识别人/群仍读取渠道记录 | 材料必需；人物 ID 解析由第 5 期交通用身份/平台接口；个人卡可选。`sources/profiles.ts:70–119,232–284,413` |
| 工作线 → 事项 | 同一张 items 表、树、变化和下一步 | 事项必需；同提供方内分种类，逐行分类，不能仅撤工具。`items/store.ts:12–25`、`items/work/lines.ts:114–145` |
| 工作近况 → 页面 + 多种输入 | 写 state/work，采样事项、编码、会话、文档和人 | 页面必需；其他输入做可选段，不要求开全部环节。`work/work-state-job.ts`、`work/work-state.ts` |
| 流程 → 事项 + 待决内核 | item_flows 以事项为对象，关卡需要 asks | 事项必需；审批内核常驻。研究/设计/编码阶段可用性按 runner 声明，不绑死全部专项。`loops/flows/engine.ts:58`、`definitions.ts:203` |
| 需求 → 检索/材料 + 编码关系 | 自己有 req_nodes，不是 items 的一行；关联交办/测试，引用材料 | 需求树可独立保留；编码关联作为可选，不要求为了读需求开启编码。`items/work/requirements.ts:153–155,203` |
| 档案统计 → 技能 + 记忆 + 回放 + 反馈 | profileDetail 直接聚合，且有跨层引用 | 统计插槽可拆，当前角色加载不依赖全部统计。`context/profiles/profiles.ts:1–12,24–63` |
| 案例 → 原消息/运行；playbook → 材料；仓库经验 → 编码/评审记录 | 多种来源，没有统一存储 | 按现有来源声明；历史阅读与校验经 api/扩展点解开，先不迁表。`loops/intake/listen-cases.ts:43,80`、`loops/coding/code-lessons.ts:147` |
| 指标 → 事项/关注/通知/采集实现 | 关联可空，但采集与提醒调用它们 | 手动读数可以独立；关联状态和通知可选。`context/metrics/metrics.ts:53–97,332,747` |
| improve/insights → 多数种类 | 直接 SQL 联表及来源视图 | 按已启用种类选择统计/效果，不让默认启用反过来拉起全部知识。`loops/insights/insights.ts`、`loops/improve/replay.ts` 的 `applyEffects` |

### 1.7 最小启动的起点与场景包

这里是源码推导，未实际启动服务，也未采集启动日志或页面截图。因本交办只写文档，三套启动结果留给最后的编码验收；“没报错”和“页面不空白”尚未确认。

| 配置/操作 | 源码可确认的行为 | 验收还要看什么 |
| --- | --- | --- |
| 不配飞书，lark.enabled=false | 不启动机器人；飞书配置、路由、登录监听及部分启动维护仍被读取/加载 | 第 5 期须做到模块关着完全不注册。`main.ts:150,342–364,473–481` |
| embeddings.provider=none，rerank.enabled=false | 全文检索、符号检索、材料/页面读写、显式 recall 可用；自动相近记忆/技能返回空或使用完整目录；任务常驻经验按较新项挑选 | 真实问答需要可用并登录的 Agent，不能把“无向量”写成“无模型也能问答”。`search/search.ts`、`memory/passive.ts:43–47`、`skills/skill-suggest.ts:95–104`、`run/lessons.ts:129–146` |
| 全部 schedules 行 enabled=false | 定时表不触发，手动问答/采集/生成 Wiki 可运行 | main 的独立循环及导入触发仍在；boot background=false 也仍启 worker。`scheduler.ts:184–195`、`main.ts:144–280` |
| 只关闭设计、Mock | 可用 modules.disabled，数据保留 | 事项、学习、研究、洞察、回放等仍有导航/接口；无法得到“三种类”页面。`app/module-list.ts:10`、`web/src/modules/index.ts:5` |

场景 A 的起点应为“网页问答 + 材料/页面/记忆 + 必要的检索、身份、运行、审批内核”。Telegram 是第 5 期验收渠道，本期不重新实现。关闭其余 context 后仍保留系统设置与运行诊断入口；“只剩三类导航”指内容导航。

| 场景包现在能带什么 | 代码和限制 |
| --- | --- |
| 空间形状、档案、技能目录、规则、流程文件、MCP 定义 | `src/kernel/modules/plugins/pack.ts:18–23` 的 packSchema，`packPlugin`（80–183）；`docs/v2/plugins.md:199–218` |
| 空间仅 project/topic/learning，排除 personal、repo、rootPath | `pack.ts:97–114`；只带形状与选中的挂载技能，不带目录、成员、内容或完整空间 settings |
| 规则可移植字段、依赖提醒 | `pack.ts:123–159` 的 portableRule/流程依赖核对；接收方仍要启用提供对象的插件 |
| MCP 命令/URL 和密钥名 | `pack.ts:160–183`；值不带，命令仍经原信任门槛；档案 tools 目前打包时展开 |
| 不含模块/context 开关、通用预设设置和后台计划 | packSchema 无这些字段；场景包是无代码插件，安装它不应默默改整个实例 |
