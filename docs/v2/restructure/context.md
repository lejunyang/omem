# 第 6 期：context 种类、注入声明和预设

建议先登记种类与环节，再迁出注入实现，最后开放开关和预设。全开部署沿用今天的文本、工具、预算、定时记录和数据；关闭种类是后一波新增的行为。

本文依据 `docs/restructure-context` 的起点 `6cf32fab8bf640368cc259086eac40a52a495bc6`，核对日期为 2026-12-13。代码锚点采用仓库相对路径、函数名和大致行号。后续交办开始前须在合入第 3、5 期后的版本重新核对热点，不能沿用旧行号直接编辑。

## 1. 现状

### 1.1 种类和存储不一一对应

`src/context/` 有 9 个目录，`src/loops/` 有 15 个目录，与 1.4 的 15 行环节矩阵一致。目录名表示代码职责，不能直接当成知识种类：检索是服务，`profiles` 是 Agent 画像；人物画像在 `sources/profiles.ts` 和个人 Wiki 人物卡中。模块表目前只有 `mocks`、`uidesign`。依据：`scripts/structure-layers.ts` 的分层规则；`src/app/module-list.ts:7–10` 的 `moduleList`；`src/kernel/agent/role-catalog.ts:6–69` 的 `coreRoles`。

下文用短名表示种类：材料、聊天、页面、口径、人物、记忆、事项、工作线、工作近况、待决、流程、需求、技能、档案、案例、仓库经验、指标。检索、运行记录和身份属于支撑服务；其中待决虽列为状态种类，执行审批的能力仍归内核。

| 种类 | 怎么存、版本策略 | 读进运行、写工具 | 出处、维护和代码锚点 |
| --- | --- | --- | --- |
| 材料 | `sources`、`chunks`、`symbols`、`code_refs`；同空间同 URI 更新正文，删除留墓碑。代码另有基线、分支叠加索引 | 默认不自动塞全文；任务提供材料片段，或 `search/scan/find_symbol/read_source` 按需读。`import_url/save_note/write_file` 等写入 | `src:<id>#Lx-Ly`；锚点随正文变化定位。`src/context/sources/store.ts` 的 `upsertSource`（约 128–205）、`deleteSource`（约 284）、`readSource`（361）、`appendToSource`（500）；`code/code-index.ts` 管基线与刷新 |
| 聊天 | 聊天材料仍在 `sources`；外部消息、omem 会话消息另有原始消息记录。聊天按行追加，滚动会话摘要单独保存 | 采集与对话入口带消息；`read_conversation/lark_chat_history/read_source` 读。外部采集器和会话写入负责追加，通用 Agent 没有改原话工具 | `src:` 与 `msg:`；不能把会话摘要当消息原文。`src/context/sources/store.ts:500` 的 `appendToSource`；`src/kernel/agent/session/threads.ts` 的消息存储；`src/kernel/agent/jobs.ts:534–564` 的 `thread-summary` 处理者 |
| 页面 | `library/<空间>/wiki/*.md` + `pages/page_links/page_cites/page_writes` 索引；Git 版本、别名和历史读取 | 检索可命中页面，`read_page` 读正文；`write_page/move_page/delete_page/confirm_page` 等治理。主助手排除了 `write_page`，写作角色有它 | 页面链接 `[[slug]]`，正文回到 `src:`；写作、核对、巡检、整理、回扫维护。`src/context/wiki/pages/storage.ts` 的 `indexPage`（127）、`writePage`（178）、`pageAsOf`（304）；`tools/pages.ts` 写工具；`src/loops/chat/roles/assistant.md:4` 的排除项 |
| 口径 | 工作文件 `数据/口径/<系统>/<对象>.md`，存为 `sources.kind='work'`；数据源目录也是工作文件。重写整篇，写前核实工作文件修订号；无专属口径表 | 走材料检索和 `read_file/read_source`，写 `write_file`；禁止追加，表按完整表名查重，其他按对象及别名查重 | `src:`；回扫线索由 distill-scout 核查，写作流程沉淀。`src/context/metrics/definitions.ts` 的 `entries`（71）、`checkDefinitionWrite`（103）、`dataActive`（123）；`src/context/sources/work.ts` 的 `writeWorkFile`；`src/context/wiki/roles/distill-scout.md` |
| 人物与群画像 | 共享事实在 `profile_facts`，修订新增记录指向 `revises`，撤回也留记录；个人卡在 Wiki `people/`。共享画像没有独立 `space_id`，可见性由每条引用的材料决定 | `read_profile/update_profile`；整理、写作、对话和跟进会带短画像。写入检查引用读权限、行号和是否确实描述该人或群；个人卡经 `write_page` | 共享事实的 `refs` 回到材料；个人卡用页面链接。`src/context/sources/profiles.ts` 的 `writeProfileFact`（314）、`profileFacts`（413）、`STALE_AFTER_DAYS`（38）；`run-context.ts` 的 `peopleChatsContext`；`src/context/work/work-state.ts` 的 `personCard`。这是两种存储，不能整体归到 `context/profiles` |
| 记忆 | `memories` 和目录、召回、复核记录；`valid_from/valid_to/supersedes/superseded_by` 链，撤回保留 | 偏好和经验常驻注入，相关记忆每轮补充；`recall/remember/supersede/forget/organize_memories/review_memories` | `mem:<id>`，`source_refs` 可指材料、消息或记忆；写前质量检查，写后复核、目录整理、做梦。`src/context/memory/store.ts` 的 `Memory`（11）、`remember`（130）；`quality.ts`；`jobs/review.ts`；`src/kernel/agent/run/lessons.ts` |
| 事项、时间线 | `items/item_events/item_changes` 等；当前状态可更新，时间线和幂等变化记录保留 | `read_item/list_items` 和任务焦点注入；`upsert_item/note_item_change/settle_items`，跨空间更改另有提议工具 | `source_refs` 和 `item-event:<syncKey>` 锚点；提醒、到期检查、收尾、外部事项同步。`src/context/items/store.ts` 的 `Item/ItemEvent`（33–65）、`upsertItem`、`addItemEvent`；`changes/changes.ts`、`changes/expiry.ts` |
| 工作线 | `items.kind='line'`，`items.now/phase/watch_until` 和 `item_next`；现状快照覆盖，历史变化走事项时间线 | 事项焦点、群与人背景、跟进任务带线；`upsert_item` 写 line，`propose_lines/submit_line_state` 交现状，经 track/lines 工具组 | 线状态、下一步带 `refs`，观察期收尾保留总结。`src/context/items/work/lines.ts` 的 `submitLineState`（114）、`createLine`（470）；`src/context/items/changes/lifecycle.ts`。`context/work` 不是线的存储目录 |
| 工作近况 | 个人 Wiki `state/work`，人物卡同在个人 Wiki；Git 页面版本，保留用户手写小节 | 主人的普通对话、分诊、巡检等带摘要；`work-state` 角色用 `write_page` 更新，兼写共享人物画像和提议工作线 | 页面引用材料；夜间 `work-state`。`src/context/work/work-state.ts` 的 `WORK_STATE_SPACE/WORK_STATE_PAGE`（18–19）、`workStateBrief`；`work-state-job.ts`；`src/kernel/agent/session/sessions.ts:309–324`。本分支仍有固定个人页，主体期还要校正 |
| 待决问题 | `asks`、草稿和决策记录；pending 到 answered/cancelled/lapsed，一次回答落库后分派处理者 | `ask_user/wait_answer/withdraw_ask`；运行消息、待办卡、流程关卡也带它。权限审批直接调用内核 | 运行、会话、`context` 关联对象；接收人决定谁能答，失效扫描维护。`src/kernel/asks/asks.ts` 的 `createAsk`（179）、`answerAsk`（505）、`lapseAsk`（408）；`ask-expiry.ts`；`recipients.ts`、`src/kernel/identity/decisions.ts`。不是能整体关掉的普通知识模块 |
| 流程阶段 | `library/_flows` 定义 + `item_flows/item_stages/item_stage_log/item_flow_rounds`；运行保存定义快照，阶段日志追加 | `list_flows/read_flow/read_flow_object`，焦点与阶段任务带状态；`save_flow/stage_report/stage_reopen`、宿主 `changeStage` | evidence、阶段日志 refs 和关联事项；提交归属、核对、跟进、阶段 runner。`src/loops/flows/definitions.ts` 的 `saveFlow`（286）、`startFlow` 在 `engine.ts:58`；`store.ts` 的 `changeStage`（约 84） |
| 需求 | `req_nodes/req_versions/req_links` 等；版本快照和更正、业务变化记录，不仅是阶段记录 | 检索 `requirement` 命中；`req_tree/req_read/save_requirements`，编码任务和评审对照需求 | `refs/source_refs`、测试点和交办关联；req-splitter 拆分，编码验证写测试结果。`src/context/items/work/requirements.ts` 的 `ReqVersion`（52）、`snapshot`（203）、`reindexReq`（153）；`tools/requirements.ts` |
| 技能 | `library/_skills`、个人 `_users/<用户>/skills`、分组与晋升记录；Git，active/draft，内置及插件播种记录 | 索引、挂载说明、每轮相近建议；`read_skill/save_skill/organize_skills`、个人技能工具和提议路径 | 技能文件及 Git 历史，正文可带材料引用；技能整理、Agent 技能收取、复盘、晋升提示。`src/kernel/agent/prompt/specs.ts` 的 `readSkill`（292）、`saveSkill`（395）；`src/context/skills/personal-skills.ts`、`skill-promote.ts`、`jobs/organize.ts` |
| 档案与内置角色 | `_agents/*.md`、`_roles` 自定义副本和 overlay；Git。插件档案是另一来源，角色由 coreRoles 或模块 roles 登记 | 档案正文就是角色段；主助手可带档案目录；`list_agents/save_agent/propose_profile_change`，角色管理另有接口 | 文件历史和 `profile_proposals` 的理由、运行依据；`profile-review`、role-merge。`src/kernel/agent/prompt/specs.ts` 的 `readAgentSpec/saveAgentSpec`（约 160–205）；`builtin-roles.ts`；`src/context/profiles/profile-jobs.ts:213–275`。`context/profiles/profiles.ts:24` 是档案统计视图 |
| 排查与回复案例 | Wiki `cases/`、工作文件、`reply_samples`、演示经验文件并存；案例决策会更新，案例页走 Git。没有统一追加表 | `nearCases/casesText/playbookOf` 注入关注、分诊和处理；写作写案例页，`submit_playbook` 写工作文件，回复结果回扫更新样本 | Wiki/工作文件回到 `src:`；样本通过消息、运行和回复对象回查。`src/loops/intake/listen-cases.ts` 的 `nearCases`（80）、`playbookOf`（43）；`listen-coach.ts`；`src/loops/improve/outcome-review.ts`。编码的历史问题另查 review_findings，不应把两者合成一种表 |
| 仓库经验 | `repo_lessons`，含模式、路径、状态、证据与命中统计；同文本/模式合并证据，编辑更新原行，不是纯追加 | 编码与评审任务带 `lessonsText`；`propose_repo_lesson`，空间设置编辑 | `lesson:<id>`，证据关联历次评审及根交办；自动采纳门槛和编码轮守卫。`src/loops/coding/code-lessons.ts` 的 `saveLesson`（49）、`proposeLesson`（89）、`lessonsText`（129）、`previousLessonMaterial`（147）、`checkLessons`（241） |
| 指标 | `metrics/metric_points` 等；定义更新，读数按时间与维度记录；active/paused/proposed/dropped | `metric_read` 和焦点中的越界指标；`metric_define/metric_record`，管理接口和采集器写点 | 定义的依据、记录 note/runId 与查询材料；内置统计、外部/Agent 采集、门槛通知。`src/context/metrics/metrics.ts` 的 `defineMetric`（164）、`recordPoints`（332）、`readMetric`（529）、`collectDue`（738）；`src/loops/intake/tools/metrics.ts` |
| 检索支撑（search 目录） | 全文索引、向量、检索行（`search_rows`，问法也在里面）、日志和缓存；派生索引按对象重建/更新，日志追加后按期清理，不独立拥有事实正文 | `search/scan/find_symbol/recall` 取候选，不是自动注入全文；`add_asks` 写问法，材料/页面/记忆/需求的写入同步更新索引 | 命中回原材料/页面/记忆/需求；asks-writer、asks-backfill、FTS 重建和向量补齐维护。个人/空间通过用户与可读空间过滤，无独立全库知识层。`src/context/search/search.ts:17–30,67–80` 的 Hit/SearchOptions；`text-index.ts`、`asks.ts`；`src/main.ts:423–462` |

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
| 偏好、专属经验、剩余经验目录 | 对话最多 60 条偏好；专属经验最多 12 条，超过取最新的 12 条。任务最多 16 条专属偏好、12 条专属经验、8 条共享相关项；任务前 2000 字用于挑选，无向量取较新项，有向量时专属经验和共享的都要过 lessonFloor=0.55 | `run/lessons.ts:65–159` 的 `standingLessons/lessonsOfTask` → 记忆 |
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

提示词日志保存 system 和 message，按内容 hash 压缩；默认开、保留 90 天，每段最多保存 400000 字。续会话事件的 system 可能是“此刻重新准备的 system”，以 systemSent 标志判断是否真的发送。预算测试是上限断言，长度相同仍可改字，因此它不足以证明逐字兼容。依据：`src/kernel/agent/prompt/prompt-log.ts:17–39,51–88`；`test/kernel/agent/prompt-budget.test.ts:157–160,209`。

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
| supervise | 材料、页面、记忆、事项/线、流程、人物、工作近况、指标、运行、研究记录 | 事项、工作文件/周报、待决、长任务结果；supervisor 能转达编码状态和研究发现 | `src/loops/supervise/roles/{heartbeat,brief,supervisor}.md`；`weekly-report.ts:93–164`；`long-tasks.ts` 的 `upsertItem/addItemEvent` |
| studies | 事项、流程、代码材料、试验记录、研究发现 | 方向/试验/发现、待决、事项阶段与编码修复关联 | `src/loops/studies/service.ts` 的 `proposeDirections/reportTrial/readLedger`（35/101/179）；`trials.ts`、`workspace.ts`、`auto-follow.ts` |
| designs | 材料、页面、记忆、需求、事项、技能、旧方案、评审历史 | 方案版本、意见、待决、工作/事项关联 | `src/loops/designs/roles/tech-designer.md`；`store.ts` 的版本存储与 anchorHolder；`tools/objects.ts` 的 `validateItemRefs` |
| uidesign | 设计规范、快照、方案/原型、工作区、材料 | 规范提议、检查、原型版本、待决、编码/阶段关联 | 已有 `src/loops/uidesign/module.ts` 和 `module/{tools,hooks,start}.ts`，`tools/` 的 moduleDef 注册 |
| mocks | 站点、Mock 集、工作区、原始抓取内容 | Mock 集、提议与站点关系；assist 可把内容导入材料 | 已有 `src/loops/mocks/module.ts`；`assist.ts` 的 `importText`；工具和预览钩子随模块 |
| learn | 材料、页面、记忆、学习目标和复习卡 | 卡、复习状态、目标 | `src/loops/learn/jobs/cards.ts` 的 `tutor/feedGoal/learningTick`；`roles/tutor.md` 的 create_card/learning_progress |
| insights | 材料引用、口径、记忆用量、事项/线、流程、研究、运行、回复结果、指标 | 学习摘要通知等；洞察查询本身主要读统计，不能误报为写记忆 | `src/loops/insights/insights.ts:360,429,437,518`；`search-funnel.ts:15`；`learning-digest.ts` |
| improve | 运行和会话、材料、页面、记忆、技能/档案、流程、事项、案例、仓库经验、口径查询记录 | 记忆、档案/技能提议、流程定义、仓库经验、回复结果、查数记录、提名、回放/评测记录和采纳效果 | `src/loops/improve/roles/coach.md`、`roles/outcome-reviewer.md`；`replay.ts` 的 `applyEffects`；`evals/cases.ts`；`outcome-review.ts`；`behavior-changes.ts` |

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
| 材料/聊天 | activity、repo-sync、digest、archive-sweep、note-review | 无 | 导入触发整理与归属判断；启动时继续回填引用锚、刷新索引。`sources/jobs/ingest.ts`、`sources/intake/archive.ts`、`sources/quality/audit.ts` |
| 页面 | wiki-coverage、wiki-resolve、quality-audit | miss-scout | 材料变化触发 linter，写后检查、目录整理、提名写作不全依赖定时。`wiki/upkeep.ts`、`wiki/verify.ts`、`wiki/distill/tasks.ts` |
| 问法/检索 | 无独立必开的问法补写任务 | asks-backfill | 写页面和记忆时更新问法。向量由后台的队补齐。见 `search/asks/*`、`search/vectors/encode-turns.ts` |
| 记忆 | memory-review、memory-organize、dream | 无 | 写前校验；被引用记忆复核；digest 合并；`memory/jobs/review.ts`、`dream-consolidate.ts` |
| 人物/工作近况 | work-state | 无 | 整理写共享画像；stale 是读取和维护时判定，不是独立“人物定时”。`sources/profiles.ts`、`work/work-state-job.ts` |
| 事项/工作线/流程 | heartbeat、item-sweep、item-digest、item-provider-sync、object-poll | brief | 变化触发跟进、提交归属/核对、提醒；周报 weekly-report 默认开。`items/changes/*`、`loops/flows/engine.ts`、`loops/supervise/weekly-report.ts` |
| 技能/档案 | profile-review | 无 | profile-review 同时过期提议、检查技能晋升；Agent 技能整理是每分钟 loop，不在 DEFAULTS。`context/profiles/profile-jobs.ts`、`context/skills/agent-skills.ts`、`main.ts:60–65,326–339` |
| 案例/指标/复盘 | outcome-review、learning-digest、eval-collect | replay | heartbeat 调 collectDue 并收集案例、触发 listen-coach；回扫写口径提名。`kernel/agent/jobs/periodic.ts:193–218`、`loops/intake/listen-coach.ts`、`context/metrics/metrics.ts:738`、`loops/improve/outcome-review.ts` |
| 学习 | learn | 无 | 没目标不做；tutor 按目标/新材料触发。`loops/learn/jobs/cards.ts:55` |
| 待决 | 无独立 DEFAULTS | 无 | 启动 sweepStaleAsks，回答边界校验，运行/事项结束失效。`kernel/asks/ask-expiry.ts`、`asks.ts:505` |

其余 DEFAULTS：holiday-refresh、lark-docs-watch、lark-readers、review-thread-sync、platform-sync、lark-kb-discover、lark-kb-read、peer-backup 默认开；lark-curate、lark-poll 默认关。规则还登记 kind=rule 的自定义定时。它们分别是工作日、渠道采集/权限、评审平台、连接同步、设备支撑，不能遗漏到“全关后台”的验收里。依据：`scheduler.ts:25–67`；`main.ts:74,85–128`。

| 现有“开不开”的键/状态 | 默认与关掉后的实际效果 | 与种类开关的差距 |
| --- | --- | --- |
| `modules.disabled` | 默认 []；启动同步设计、Mock 的工具/角色/路由/任务/设置；重启生效 | 目前不覆盖其余 context 与环节。`kernel/modules/switch.ts:8`、`host.ts:94–103` |
| `lark.enabled/guests.enabled/commands.enabled`、`lark.capture.mode`、`telegram.enabled/onebot.enabled` | 三个 enabled 默认 false，采集 mode=subscribed（可 off）；Telegram/OneBot 默认 false | 渠道、访客和采集入口的控制，不能让聊天材料、人物或事项随它们一起消失。`kernel/config/channels.ts:23,69,172,196,279,397`；第 5 期负责迁入渠道清单 |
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

## 2. 契约草案

### 2.1 声明放模块清单，暂未模块化的目录由组装层提供

推荐让模块声明它提供哪些种类，一个模块可以提供多个种类。材料中的口径、页面中的人物卡、items 中的工作线都有共享存储；为每个种类强建一个模块会拆坏现有事务和引用关系。种类 ID 与模块 ID 分开，归属由登记它的提供方决定。

第一波增量修改现有 `src/kernel/modules/context-types.ts`，给 `ModuleManifest` 增加 `context` 和 `consumers` 两个可选字段。暂未模块化的目录各放一个仅含声明的 `context.ts`，由 `src/app/context-list.ts` 组装为 coreContext/coreConsumers。context-list 同时引入 `app/module-list.ts` 的 moduleList，展平每个 manifest 的 context/consumers，保留模块归属，与核心声明一起经内核 API 登记一次。目录变成模块后移入它的清单，删除 coreContext/coreConsumers 的那一项。

context-list 是唯一声明登记点，包含全部已宣布模块，不按本次启用集合删声明；uidesign/mocks 的 consumers 只来自各自 manifest。A0 的 syncModules/onModuleSync 读取 registry 的声明和归属，只重算有效集合，不再登记 manifest 的 context/consumers。现有 module-list 的 announceModules 仍只宣布模块清单，职责不扩展。依据：`src/app/module-list.ts:5–13`、`src/kernel/modules/sync.ts` 的 `announceModules/modules/onModuleSync`（12–42）。

正式加载链为 `app/module-code.ts` → `app/context-code.ts` → `app/context-list.ts` → 内核 context-registry 的登记 API。context-code 先引入 context-list 组装并登记好的声明表，再加载 renderer 绑定，最后调用一次 seal；host/sync 只读取内核 registry，不引入 app/context-list。现有 host 引入 app/module-list 是一处存量逆向边，不能照它再加一处。依据：`src/app/module-code.ts:1–7`、`src/kernel/modules/host.ts:6–8`；`scripts/structure-layers.ts` 的 `allowed`（114–122）和 `scripts/structure-layers-baseline.json:122`。

这复用了现有清单、moduleDef、onModuleSync、扩展点、roles、schedules、routes、config、pull。新字段只补“种类”和“读写关系”，不再注册一套工具、角色或定时任务。现有接口没有提供这两项，见 `src/kernel/modules/manifest.ts:20–75`；同步模式见 `sync.ts:17–42`。

```ts
// 草案；ID 为开放字符串，内核不列任何具体知识种类。
type ContextId = string;
type ContextScope = "personal" | "space" | "library";
type Slot = "environment" | "task" | "cold" | "turn";
type Budget = { unit: "chars" | "items"; max: number; setting?: string };
type Condition = {
  when?: readonly (readonly string[])[]; // 行内 AND，行间 OR，沿用 !
  tools?: readonly (readonly string[])[]; // 行内 OR，行间 AND
  needs?: "local" | "tools";
  predicate?: string; // 提供方绑定的现有条件，不在内核特判角色/用户
};
type Injection = {
  id: string;
  slots: readonly Slot[]; // 非空、槽不重复；一个逻辑 ID 只声明一次
  inputs: Readonly<Partial<Record<Slot, string>>>; // 每个声明槽的 payload 名，恰好覆盖 slots
  order: number;
  condition?: Condition;
  budgets?: readonly Budget[];
  group?: string; // 有共享总预算的组合，如 focus；不改现有截断算法
};
type ContextDeclaration = {
  id: ContextId;
  label: string;
  switchable: boolean; // 材料/检索支撑/执行审批等由组装层声明为 false
  scopes: readonly ContextScope[]; // 支持的存储归属，不授予访问权限
  storage: { tables?: readonly string[]; files?: readonly string[] };
  read: { tools?: readonly string[]; search: boolean; injections: readonly Injection[] };
  write: { tools: readonly string[]; check?: string; review?: string };
  origin: { refs: readonly string[]; reader: string };
  version: readonly ("latest" | "append" | "git" | "supersede" | "timeline")[];
  maintenance: readonly string[]; // consumer ID；不开另一份定时表
  promotion: readonly { from: ContextScope; to: ContextScope }[];
  requires?: readonly ContextId[]; // 真实的种类硬依赖，不能写可选输入
};
type ConsumerDeclaration = {
  id: string;
  roles: readonly string[];
  runs: readonly string[];
  reads: readonly { kind: ContextId; required: boolean }[];
  writes: readonly { kind: ContextId; required: boolean }[];
};
// ModuleManifest 的新增可选字段
type ContextContribution = {
  context?: readonly ContextDeclaration[];
  consumers?: readonly ConsumerDeclaration[];
};
```

还有一项迁移兼容需要先补。现有模块角色必须以模块 ID 为前缀，运行种类也不能与 core runKinds 同名，模块 schedules 与 DEFAULTS 重名会报错。因此 tutor、wiki-write、memory-review 这类旧名字不能直接移进现有清单。依据：`src/kernel/agent/role-catalog.ts:127–147`、`src/kernel/runs/handlers.ts:25–39`、`src/kernel/runs/scheduler.ts:135–143`。

建议清单另加一项仅用于接管旧登记的 `adopts?: { roles?: readonly string[]; runKinds?: readonly string[]; schedules?: readonly string[] }`。宿主验证这些名字确实来自既有核心目录表，且只有一个模块接管；新名字仍遵守原前缀规则。原名字、分组位置、upkeep 标记、运行类型和定时 ID 都保留，接管后原核心注册移除或由同一表重建，关闭时不允许落回核心处理者。它不允许模块覆盖别的模块，也不改数据库记录。

七项分别落在 scopes、read、write、origin、version、maintenance、promotion，storage 补足“怎么存”。switchable 决定是否允许关闭，核心种类由组装层的声明置 false，内核不按 ID 特判。check/review/reader 是现有实现的定位名，供清单和守卫核对，宿主不按这些字符串动态调用函数。promotion 默认空数组：表示今天没有这条通路，第 4 期完成某个适配后才能加。

read.search 表示是否参加当前统一检索，并非声明新搜索后端。材料、页面、记忆、需求各自仍写现有索引；人物事实、技能和档案不能因为“可读”就凭空进全文索引。支持的作用域照 1.2 填，人物共享事实暂填 space、通过引用限定，不把它伪装成有 space_id 的表。

read.tools 和 write.tools 分别声明工具读取、写入的种类，同一工具可登记到多个种类。登记表按工具名聚合种类集合，不把共享工具当成重复登记；种类 ID 重复仍报错。origin.reader 只是出处定位名，不能用来推导读工具清单。read_source 读取材料、msg:、mem: 的实际边界见 `src/app/tools/search.ts:169–219` 的工具处理者及 `src/context/sources/tools/resolve.ts:104–121` 的 `resolveSource`；各提供方按自己的读写能力登记。

以页面与记忆为第二个使用者，校验字段足以覆盖不同版本策略。待决声明由内核提供，运行角色加载和检索支撑也标为核心服务；它们不能出现在可关闭种类列表。个人/空间/实例的访问、受益人、身份、付费人沿用第 3 期入口，种类契约不重新实现这些判断。依据：`src/kernel/identity/decisions.ts`、`src/kernel/asks/recipients.ts`、`src/kernel/config/setting-levels.ts`；`docs/v2/restructure/identity.md` 第 3、5 节。

### 2.2 注入声明与实现分离

声明决定“哪些槽、什么条件、预算是什么”，提供方保留旧的取数和文本格式。实现加载时绑定 renderer 和 predicate，清单只引用 ID。内核根据声明筛选并调用绑定，不静态引入 memory、wiki、items 或任一专项。绑定方案沿用 `src/loops/uidesign/module/hooks.ts:10–18`、`bound.ts`、`bind.ts`，统一在 `src/app/module-code.ts` 装载实现。

```ts
type InjectionInput<S extends Slot = Slot> = {
  slot: S; // 当前调用槽，提供方按槽扩展专有输入
  app: App;
  runId: string | null;
  beneficiary: string;
  spaceId: string;
  readable: readonly string[] | null;
  tools: ReadonlySet<string>;
  scene: readonly string[];
  task?: string;
};
type InjectionPort<I extends InjectionInput> = {
  mode: I["slot"] extends "environment" | "cold" ? "sync" : "sync" | "async";
  render: (input: I) => I["slot"] extends "environment" | "cold"
    ? string : string | Promise<string>;
};
type InjectionPredicate<I extends InjectionInput> = (input: I) => boolean;
// 专有类型只在提供方或原入口定义；内核不导入 Role/Spec/Replay/Focus。
// LessonsInput extends InjectionInput<"environment">，增加 userId、own、
// canRecall、role、spec、replay、told: LessonSet；predicate 与 render 都接收它。
// task/turn 分别定义 PassiveTaskInput、PassiveTurnInput，不拼成全字段公共包。
// 提供方的类型化绑定函数固定 S/I/inputName，调用点显式构造 I。
// registerContextInjection<S extends Slot, I extends InjectionInput<S>>
//   (owner, injectionId, slot: S, inputName, port: InjectionPort<I>)。
// registerContextPredicate<S extends Slot, I extends InjectionInput<S>>
//   (owner, predicateId, slot: S, inputName, predicate: InjectionPredicate<I>)。
// sealContextBindings() 在 context-code 加载完全部绑定后逐声明槽校验。
```

一个逻辑 ID 只登记一次，slots 中的每个槽各有一份绑定。renderer 键是 `(injectionId, slot)`，predicate 键是 `(predicateId, slot)`；同一 ID 的不同槽合法，同一键重复失败。

inputs 的键必须与 slots 一致，每个值是该槽的 payload 名。提供方类型化绑定保证对应输入类型，seal 再校验声明、renderer 和所引用 predicate 的 inputName 一致；共享 predicate 键的声明也必须使用相同 inputName。

只保留 Condition.predicate 这一条自定义判定通路，InjectionPort 只负责 render。调用先按当前 slot 筛声明，在该槽内保留 order 和原拼接次序；检查 when/tools/needs 后，将该槽的完整 payload 交给 `(predicateId, slot)`，通过后交给 `(injectionId, slot)` 的 renderer。boardAccess/shadow/replay、role/spec 等由原入口放进专有 payload，不从 beneficiary 或 scene 猜。

原入口已经预计算的状态沿用原时点，不为了判定或渲染再查一次。条件不满足就不调用 renderer 的取数/格式化；第一波保留旧预计算顺序。没有 predicate 就只判声明条件。D0 覆盖无 predicate、逐槽已绑定 true/false、静态条件 false 不调用 predicate/renderer，以及 task/turn 使用不同专有字段的判定；不能误用另一槽的 predicate。

种类、工具和消费者元信息可以先声明。read.injections 只纳入本批能完成绑定的段，不增加 pending/migrated 状态。声明文件可先产出，正式加载必须把注入声明与各槽绑定同批接入。

C0 提供严格的 sealContextBindings。F0/S0/H0 已提交的是旧契约声明，声明迁移由 J0 负责，采用 Jm 时交 Jm。J0 在 C0 定稿、三份声明分支及 L0/M0/K0/W0/D0 交付、首批声明迁移完成后装载首批绑定。

context-code 先引入 context-list 组装并登记好的声明表，再加载全部首批绑定，最后调用一次 seal。声明登记 API 仅由 context-list 调用，context-code 只负责绑定加载和 seal。App/工具入口完成这条链后才可运行注入；后续旧段从首批 read.injections 移除，继续沿用原入口。

seal 检查 slots 非空且不重复、inputs 恰好覆盖声明槽；每个 `(injectionId, slot)` 的 renderer 和引用的 `(predicateId, slot)` 均已绑定且 inputName 一致。声明槽集合与 renderer 绑定槽集合必须相等，绑定到未声明 ID/槽的孤儿 renderer 也失败。environment/cold 强制同步，类型化绑定拒绝异步函数，seal 检查端口 mode 并拒绝同步槽的 async 绑定；缺失、同键重复或不匹配直接报错。host/sync 只重算有效集合，不重新绑定。C0 测已声明槽缺 renderer/predicate 必失败、旧段不在 read.injections 时不参与 seal；J0 从正式入口验证本批登记与绑定一起加载后启动通过。

公共 input 只保留 beneficiary（运行归属）和共享输入，不加缺省“主人”；旧 renderer 的其他输入放在提供方 payload。identity/payer 等第 3 期定稿且有 renderer 使用时再加。writable 同时用于 trimTools 的工具裁剪和 issueToolToken 的写空间限制，继续留在 prepare 的参数/局部状态中，两处传递均保留，不进入 InjectionInput。依据：`src/kernel/agent/run/prepare.ts` 的 `prepareRun`（303 行计算 writable、306 行传给 trimTools、466 行传给 issueToolToken）。

InjectionInput 只是公共基类。每个槽/提供方扩展它，调用点按声明的 inputs[slot] 名字显式传该槽的 payload，不能把它强转成只有公共字段的对象。focus、thread 去重、replay view、工作仓库等专有类型留在原入口或提供方；声明登记表不依赖 App 实现，`App` 只作为端口的类型导入。

beneficiary 表示交付归属，不能替换旧取数用户。P0 按 `prepareRun` 的实际 `userId = input.userId ?? runUser(app, input.runId)` 传专有 userId；own 保留 `spec?.name ?? roleName`，canRecall 保留裁剪后 `tools.has("recall")`。任务的 LessonSet 仍来自 runner 调用 lessonsOfTask 的原 input；成员输入由调用方原样传入，不补新缺省用户。依据：`prepare.ts` 的 `prepareRun`（207–211、386–389）、`runner.ts:288`、`lessons.ts` 的 `lessonsOfTask`（139–147）。

每轮被动记忆原样携带 prep.recall（sourceSpace/spaces/agent/own/userId）、prep.lessonIds、seen/continuing 和 profile.id；查询仍用 prep.recall.userId，记账仍用 agent。焦点使用 sessions 的 userId。规则只借成员身份时，受益人仍是发起人、身份是成员；为成员做时两者才一起切换。第 3 期字段未定部分先保留原入口取值，定稿后重采 G0 基准。依据：`session/recall.ts:30–48`、`sessions.ts:308`、`identity/run-subjects.ts` 的 `assignRun`（100–104）。

| 旧段 → 声明 ID（草案） | 迁到哪里、保留什么 | 声明 slots / 条件和预算 | 哪个入口构造哪些专有输入 |
| --- | --- | --- | --- |
| standingLessons / lessonsOfTask → `memory.lessons` | `kernel/agent/run/lessons.ts` 保留查询/回放/排序/引用改写与目录提示实现；`context/memory/injection.ts` 只接 LessonSet 做注入 render | `["environment"]`；conversation/task predicate；60/12/6 和 16/12/8 items；lessonFloor 仍读旧设置 | prepareRun 构造 role/spec、userId、own、canRecall、guest、boardAccess/shadow/replay 和 told: LessonSet；任务 told 由 runner 的 lessonsOfTask 原 input 预计算，RunView 仍经 replay.view 传入 kernel 查询（`prepare.ts:386–389`、`runner.ts:288`、`lessons.ts:139–147`） |
| passiveBlock → `memory.passive` | `context/memory/injection.ts`，每轮 seen 状态仍在 session/recall.ts | `["task", "turn"]`；answer、guest/replay、空消息条件不变；memory.passive.limit=5 和阈值不变 | runner 构造任务命中/withTools；sessions/recall 构造 prep.recall、lessonIds、seen/continuing、profile.id、text 和 hits，沿用查询与记账用户；render 收命中和原标题（`recall.ts:30–52`） |
| mounted / skillIndex / ownSkills → `skills.mounted/index/personal` | `context/skills/injection.ts`；目录选择、scope 和排除集不变 | `["environment"]`；read_skill、board/shadow/replay 等谓词；目录不增加新截断 | prepareRun 构造 role/spec、userId、guest、boardAccess/shadow/replay、skillSpaces、mounted、namedSkills、profileSkills、skillsOutside、suggest；predicate 使用同一 payload（`prepare.ts:382–402`） |
| taskSkillHints / skillsForTurn → `skills.suggest` | 同上，task/turn 去重沿原入口 | `["task", "turn"]`；limit=4 items、描述 120 chars；skillSuggestReady 条件不变 | runner 构造任务建议输入；sessions/recall 构造 prep.skillSuggest、seen/continuing、text、hits、withTools，去重集仍由原 session 管（`recall.ts:15–28,50–52`） |
| agents → `agents.index` | H0 声明、K0 首批绑定：新 `kernel/agent/prompt/injection.ts` 调用 specs.ts 的 agentIndex；档案加载和归属保留原层 | `["environment"]`；主助手、无 spec、有交办/请教工具；不改变目录文本 | prepareRun 构造 roleName、spec、agentUse，按旧顺序调用绑定，K0 的 renderer 复用 agentIndex 的原目录文本（`prepare.ts:403–405`、`prompt/specs.ts:581–585`） |
| workStateBrief → `work.summary` | `context/work/injection.ts`；stamp 和工作页更新条件不变 | `["cold", "turn"]`；普通主人对话、无 item、workState.inject；briefChars=500 | sessions 构造 userId、personalTurn/ownerTurn、resolved.context.item、brief/stamp、canResume/workStateSeen；入口维护 stamp（`sessions.ts:305–312`） |
| peopleChatsContext → `people.context` | `context/sources/` 内先提取注入部件；共享组合预算继续按原函数分配 | `["task", "cold"]`；reader 可见性、maxChats/maxPeople 不变；默认 2400，入口覆盖 1800/1500/1200 | sessions 和各任务调用方构造 chats/people、reader/userId/guest/scope、heading/lines/maxChars；不从 beneficiary 重建 reader（`sessions.ts:313–320`、`sources/run-context.ts` 的 peopleChatsContext） |
| focusBlock → `items.focus` 组合 | renderer/纯组合函数在 `context/items/injection.ts`；turn-focus 保留取数编排和旧返回值，入口仍控制首次/hash/20 轮 | `["turn"]`；focus 且 personalTurn；共享 1800 chars，子预算见 1.3 | sessions 传 Focus/userId；turn-focus 将事项/线/阶段/取舍和各提供方的指标/案例/playbook 子段构造为显式 payload，items 只接标题、详情和有序子段文本/预算（`sessions.ts:308`、`turn-focus.ts:40–95`） |
| 近似案例 → `cases.near` | J0 移除 H0 的首批注入；N18 同批登记/绑定后切原入口 | `["task", "turn"]`；分诊取 12 后过滤、最多 6，关注最多 6；条件与标题逐入口保留 | task：`loops/mentions/triage.ts` 的 triageMaterial（153、173）；turn：`loops/intake/session.ts` 的 watchedMaterial/directWatchExperience（22、70、102–108）经 `session/sessions.ts:328–331,365–367` 拼入消息；`watch-trial.ts` 的 watchExperience/directExperience（173–205）保留查询与权限 |
| 经验文件 → `cases.playbook` | J0 移除 H0 的首批注入；N18 同批登记/绑定后切原入口 | `["task", "turn"]`；分诊 2500、处理/会议 3000、关注 4000 chars，不统一入口预算 | task：triageMaterial（`triage.ts:154,174`）、startHandling（`handling.ts:237`）、listenMeetingHead（`listen-meetings.ts:196–204`，由 `adapters/channels/lark/lark-meetings.ts:480` 拼入 task）；turn：watchedMaterial/directWatchExperience（`session.ts:22,69,102–108`）沿同一会话链进入消息 |
| 仓库经验 → `repo.lessons` | J0 移除 H0 的首批注入；N14 只登记/绑定 task，再切原入口 | `["task"]`；code/review 原范围与 review.lessons.max=30；保持每次构造任务正文时的查询时点 | `loops/coding/code-lessons.ts` 的 lessonsText/previousLessonMaterial（129、147）；`code.ts:463,548,576`、`peer-code.ts:193`、reviewContext（`review/context.ts:146`）、leadTask（`review/review-chain.ts:338`）、runCheck/lookRuling（`branch/code-overlap.ts:113,579`）。这些属于任务正文，现有会话没有 repo.lessons turn 入口 |
| 材料片段/整理发现/需求 → 只登记读写关系 | 由原入口构造 task 提供，保持行号、引用和标注 | 不重复拷贝一次 task；登记这些直接读取，旧任务正文不换序 | digest/ingest/wiki/coding 等原任务入口传已读材料、发现/需求与行号；登记读写而不二次渲染 task（1.4 对应行） |
| SPACE.md/related/commands/routing/mesh/current time/common/role | 留内核的固定槽 | 不登记为可关知识；逐字兼容时也纳入输出对比 | prepareRun 保留旧局部变量与 role/spec/replay.roleText，不转为知识端口（`prepare.ts:207–210,411–418,435–437`） |
| awareness / handoff / wake / sinceLastTurn / sceneGuide | 留会话与运行的控制文本；从知识取来的跟进摘要可按种类绑定 | 不能关案例或事项时删掉“你收到新消息”的运行控制语义 | runner/sessions 保留原控制状态，知识子段单独传给所属端口，控制正文继续原样拼接（1.3 对应行） |

cases.near/playbook 的上述迁移行限定 N18 要替换的独立注入段。其他材料读取保留在所属入口：`src/context/profiles/profile-jobs.ts` 的 reviewTask（175、188）把案例/1500 chars 的经验写进复盘 task；`src/loops/intake/listen-coach.ts` 的 coachTask（94、110）带整理样本和 12000 chars 的已有经验。它们登记读写关系，不因此新增 cases.near 的注入槽。

持续跟进的 `src/loops/situations/prompt.ts` 中 situationPrompt（32–36）在 turn 带 3500 chars 经验，仍归 N16 的组合入口；飞书初筛的 `src/adapters/channels/lark/messages/lark-watch.ts` 中 prefilterBatch（281–282）带 4000 chars 经验和回复决定，交第 5 期保持原调用。N18 不编辑这两个入口，不借首批 seal 扩大跨模块交办范围。

首批声明与绑定逐项归属如下；J0 以这一表为完整加载集合。表 2.2 的后续迁移目标不会自动进入 read.injections。focus 专有子段使用独立 ID，避免把尚未绑定的 cases.near/playbook 登记进首批。

| 声明交办 | 首批 read.injections / slots | 绑定交办与加载文件 |
| --- | --- | --- |
| F0 memory | `memory.lessons` environment；`memory.passive` task/turn | M0：`context/memory/injection.ts` |
| F0 sources | `people.context` task/cold | W0：`context/sources/injection.ts` |
| F0 metrics | `metrics.focus` turn，group=focus | W0：`context/metrics/focus-injection.ts` |
| S0 work/items | `work.summary` cold/turn；`items.focus` turn | W0：`context/{work,items}/injection.ts` |
| H0 skills | `skills.mounted`、`skills.index`、`skills.personal` environment；`skills.suggest` task/turn | K0：`context/skills/injection.ts` |
| H0 agents | `agents.index` environment | K0：新 `kernel/agent/prompt/injection.ts`，调用原 agentIndex |
| H0 cases | `cases.focus` turn，group=focus | W0：`loops/intake/focus-injection.ts`；只供 items.focus 组合，保留关注文字/经验路径同一块的 200 chars 预算 |
| H0 后续种类 | `cases.near`、`cases.playbook`、`repo.lessons` 不写入首批 read.injections；对应种类的工具/维护元信息保留，消费者由 L0 声明 | N18 同批登记/绑定 cases.near、cases.playbook 的 task/turn；N14 同批登记/绑定 repo.lessons 的 task；各自接原入口 |

首批各槽的 input 名：

| ID | 槽 | input 名 | 由哪个绑定交办提供 |
| --- | --- | --- | --- |
| `memory.lessons` | `environment` | `LessonsInput` | M0 |
| `memory.passive` | `task` | `PassiveTaskInput` | M0 |
| `memory.passive` | `turn` | `PassiveTurnInput` | M0 |
| `people.context` | `task` | `PeopleContextTaskInput` | W0 |
| `people.context` | `cold` | `PeopleContextColdInput` | W0 |
| `metrics.focus` | `turn` | `MetricsFocusTurnInput` | W0 |
| `work.summary` | `cold` | `WorkSummaryColdInput` | W0 |
| `work.summary` | `turn` | `WorkSummaryTurnInput` | W0 |
| `items.focus` | `turn` | `ItemsFocusTurnInput` | W0 |
| `skills.mounted` | `environment` | `SkillsMountedEnvironmentInput` | K0 |
| `skills.index` | `environment` | `SkillsIndexEnvironmentInput` | K0 |
| `skills.personal` | `environment` | `SkillsPersonalEnvironmentInput` | K0 |
| `skills.suggest` | `task` | `SkillsSuggestTaskInput` | K0 |
| `skills.suggest` | `turn` | `SkillsSuggestTurnInput` | K0 |
| `agents.index` | `environment` | `AgentsIndexEnvironmentInput` | K0 |
| `cases.focus` | `turn` | `CasesFocusTurnInput` | W0 |

2026-12-25 加了一段：`search.opening`，`task` 和 `turn` 槽，输入 `OpeningTaskInput`、`OpeningTurnInput`，绑定在 `src/context/search/opening/injection.ts`。会话和任务在发给模型前经扩展点 `turnLeads` 取好线索再交给它（[recall.md](../context/recall.md) 第 4 节）。

分支改写由 J0 统一完成，下表是已有产物到首批清单的交接差异。F0/S0/H0 保留为旧契约产物，不把它们当成已符合首批表的声明。J0 只改声明形状、注入集合和相关声明断言；M0/K0/W0 分别提供绑定与专有输入，业务取数留在原层。

| 已有分支 / 提交与出处 | J0 改写后的首批声明 |
| --- | --- |
| `feat/context-facts@e1a8d0d89`，`src/context/memory/context.ts` 的 contextDeclarations（12、21–30） | memory.lessons 改为 slots=[environment] 加 inputs；两条 memory.passive 合为一个逻辑 ID，slots=[task,turn]，inputs 分别对应 M0 的逐槽 payload |
| 同分支，`src/context/sources/context.ts` 的 contextDeclarations（12、48–56） | 删除 sources.task 注入，保留材料的直接读取关系与原任务正文；两条 people.context 合为一个逻辑 ID，slots=[task,cold] 加 W0 的逐槽 inputs |
| 同分支，`src/context/metrics/context.ts` 的 contextDeclarations（19–20） | metrics 的空 injections 补 metrics.focus，slots=[turn]、group=focus，加 W0 的 inputs；只由原焦点组合调用，不在消息中再追加一份 |
| `feat/context-state@69ebb40b9`，`src/context/work/context.ts` 的 contextDeclarations（14–15） | 两条 work.summary 合为一个逻辑 ID，slots=[cold,turn] 加 W0 的逐槽 inputs；原 stamp、条件与预算保留 |
| 同分支，`src/context/items/context.ts` 的 contextDeclarations（14–23） | items.focus 改为 slots=[turn] 加 W0 的 inputs，保留 focus 共享预算与组合职责 |
| `feat/context-guides@aa3964d44`，`src/context/skills/context.ts` 的 contextDeclarations（16–26） | skills.mounted/index/personal 各改 slots=[environment] 加 inputs；skills.suggest 补 turn，单个 ID 的 slots=[task,turn] 加 K0 的逐槽 inputs |
| 同分支，`src/kernel/agent/prompt/context.ts` 的 contextDeclarations（16–20） | agents.index 改 slots=[environment] 加 K0 的 inputs；主助手、无 spec 和目录条件保留 |
| 同分支，`src/loops/intake/context.ts` 的 contextDeclarations（13–24） | 删除 cases.near/cases.playbook 的首批注入，保留 cases 种类、工具与维护元信息；补 cases.focus，slots=[turn]、group=focus，加 W0 的 inputs |
| 同分支，`src/loops/coding/context.ts` 的 contextDeclarations（12–16） | 删除 repo.lessons 的首批注入，保留 repo-lessons 种类、工具与维护元信息；N14 后续只恢复 task 声明与绑定 |

这三个提交是本表核对的版本；旧 `feat/context-state@d7db8c194` 之后的补交仍保留上述单槽声明。开工时按实际交付提交复核全量声明，只有首批表列出的 ID/槽可以进入首批 read.injections；没有注入的种类保持空数组。输入名按提供方实际绑定逐槽填齐。C0 保留逻辑 ID 重复失败、孤儿绑定失败和严格 seal，不加旧 slot/重复 ID 兼容，也不加 pending 状态。

K0 对 agents.index 的 predicate 保留 roleName=assistant、无 spec、有 agentUse 的原条件，renderer 只调用原 agentIndex。prepare 的顺序、标题和空段处理由 P0 原样接入；不搬档案加载、目录读取或身份判断。agentIndex 已是导出的格式函数，若要补纯函数导出也仅由 K0 编辑 specs.ts。

依据：`src/kernel/agent/run/prepare.ts:403–405,435–437`、`src/kernel/agent/prompt/specs.ts` 的 agentIndex（581–585）。

各槽的 inputs 名字由对应提供方定义，如 memory.passive 的 task/turn 分别用 PassiveTaskInput/PassiveTurnInput。budget 声明点名现有设置，入口覆盖值、条件和输出标题随该槽 payload 保留；不为共用 ID 统一两槽预算。以下首批逐槽对照纳入 P0；案例的 task/turn 随 N18 验证，仓库经验的 task 随 N14 验证。

| 逻辑 ID | 每个槽必须保留的差异与旧入口依据 |
| --- | --- |
| `memory.passive` | task 用“这次任务”和 prep.tools.has("recall")；turn 用“这条消息”和当轮 withTools。两槽分别验证空命中、guest/replay、limit=5/阈值及各自去重/查询条件；`runner.ts:540–557,617`、`session/recall.ts:30–48`、`context/memory/passive.ts:104–108` |
| `skills.suggest` | task 用 taskSkillHints/taskWithHints；turn 用 skillsForTurn/recalledForTurn。保留“这次任务”/默认消息标题、各自 read_skill/withTools 条件、limit=4、120 chars、向量 readiness 和 told/seen；`run/prepare.ts:561–570`、`session/recall.ts:15–28,47–48` |
| `work.summary` | cold 经 ownerCold/coldContext；turn 只在 briefNew 时重发并使用原“会话开始后重新整理过”标题。两槽沿用 briefChars=500、ownerTurn/无 item/inject、withTools 文本与 stamp/canResume 条件；`session/sessions.ts:305–312,342,367–368` |
| `people.context` | task 保留各 jobs/整理/分诊入口的 reader、标题和预算；cold 保留 chatId/groupReader 与 1800 chars。默认 2400、各入口 1800/1500/1200、maxChats/maxPeople 原样传入，成员可见范围逐槽核对；`kernel/agent/jobs.ts:547–550`、`session/sessions.ts:313–320`、`context/sources/run-context.ts:30–44` |
| `cases.near` | N18 分别验证 task 的分诊过滤/6 条上限，以及 turn 的关注批量与直接 @ 输入、guest/可见空间条件；沿表 2.2 的真实调用点保留标题和去重，声明/绑定同提交接入后逐字对照 |
| `cases.playbook` | N18 分别验证 task 的分诊 2500、处理/会议 3000，以及 turn 的关注批量/直接 @ 4000 chars；只替换各原调用点，不根据 cases.near 的槽推导遗漏入口；声明/绑定同提交接入后逐字对照 |
| `repo.lessons` | N14 只验证 task：编码、冲突、远程工作区、评审/复看正文保留仓库范围、30 条上限与查询时点；任务续轮仍算 task，不新增 turn 绑定。声明/绑定同提交接入后逐字对照，出处见表 2.2 |

M0 保留 lessons.ts 的实现，prepare/runner 继续调用 standingLessons/lessonsOfTask，结果作为 told 传给 memory 的 renderer。RunView 经原 replay.view 输入留在 kernel 查询侧；专有输入需要其类型时从 kernel 的 ReplayArm 引用，不从 context 直接引入 loops/improve。renderer 沿用 LessonSet.text/ids/recallNote，不重新应用回放过滤或查询。依据：`lessons.ts:12,23–43,80–147`、`prepare.ts:386–389`、`runner.ts:288`。

这保留了 kernel→improve 的存量接缝，M0 不把它转移成 context→loops 依赖。以后要移动 asOfContent/memoryWhere/RunView 的查询构造，先单开 kernel/context 端口交办，给普通查询与回放两个真实使用者做字节对照，再排迁移；不塞进 M0，也不把扩大 layers 基线作为验收办法。`scripts/structure-layers.ts` 的 allowed（114–122）禁止 context 引入 loops，当前没有 memory→improve 基线。

focus 的跨层接缝由 W0 闭合：items 的纯组合输入只有标题、详情和 `{ name, text, budget }` 有序子段，按旧剩余额截断。Focus 与 userId 留在 sessions/turn-focus 的适配输入；items 不读取关注对象，不导入 flows/intake。组合结果保留旧 `{ text, hash, blocks }` 形状，注入文本与日志共用一次组合的结果，首次/hash/20 轮判断仍归 sessions。依据：`turn-focus.ts` 的 `focusBlock`（40–95）、`sessions.ts:308,344–345`。

| focus 子段 | 构造和绑定归属（草案） | items 收到的输入 |
| --- | --- | --- |
| 事项、线、下一步、变化、取舍、阶段 | 原 turn-focus 保留 userId/可读空间与 items 查询；阶段直接用 Focus.stage/context.stage，按旧模板构造 | 原顺序的子段文本和旧预算；不向 items 传流程服务或查询回调 |
| 指标 | 新 `context/metrics/focus-injection.ts` 提取 flaggedOnLine 查询/格式化并绑定提供方子段；turn-focus 显式传已过滤的 ids/spaces | 指标文本，预算 235；查询/七点基线/最多 3 项不变（`turn-focus.ts:18–37,78`） |
| 关注案例、playbook 路径与材料引用 | 新 `loops/intake/focus-injection.ts` 保留 playbookPath 和原 sources 查询/可见性判定，绑定提供方子段；turn-focus 传 listen、item.spaceId、已算好的 spaces | 关注文本、playbook 路径/材料引用，预算 200；items 只组合文本（`turn-focus.ts:81–88`、`intake/listen-cases.ts` 的 playbookPath） |

子段按 §2.2 的提供方绑定机制接入；J0 在 F0/H0 的已有声明中分别补 metrics.focus 与 cases.focus 的 turn 槽、条件和 inputs，再加载 W0 产出的绑定后 seal。子段标为 focus 组合成员，只由原组合入口调用一次，不再独立追加到 message。turn-focus 在原调用位置取子段，不让 items 再调用上层取数。

W0 的 layers 验收比较 context→loops 各边与原基线，不能用已有 items→intake 的存量边抵销新增引用；`scripts/structure-layers.ts` 的 allowed（114–122）只允许 context 引入 kernel/context。

预算第一波保持字符和条数的混合口径，不改成 token，不统一按比例切分。每个 provider 读取原设置，声明中的 setting 只是点名其路径；旧实现里的多个门槛与排序仍留原函数。关闭可选段后不主动把它的配额分给其他种类，先沿用各段原有上限和组合剩余额算法。

when 注释和注入使用同一个 Condition 判定器。旧 `tools/needs/when` 先解析成 Condition，旧文本仍按原方法 LF/trim，不改小节正文。新增 `when: context:<id>` 作为可用种类条件，支持 !；它不加进输出 sceneWords，不改变全开时 scene 的字符串、会话 key 和 matched 小节。

旧 when 的完整固定场景词为 chat、background、memory-write、awareness、situation、data。运行词以 `src/kernel/agent/run/run-kinds.ts:1–13` 的数组为准，包括 ask/agent/front、code/review/design、wiki-*、ingest/digest/archive、item-*/flow-*、rule-*、dream/memory-*/skill-*、replay*/eval*、work-state、supervise、peer-*、mention/guest/lark-* 等；模块运行词由全部清单加入校验集合。新 context 条件也校验全部已声明种类，包括关闭者，避免关闭后保存角色抛 UnknownScene。

全开兼容验证必须同时比较 system 和 message。第一波不在生产跑两次取数或两次模型，仅在测试固定输入上保留一次旧基准文本，迁移后比对；生产继续只有一条注入链。

| 验证 | 必须满足 |
| --- | --- |
| 现有预算与条件测试 | `test/kernel/agent/prompt-budget.test.ts`、`instructions.test.ts` 不改断言就过；所有原角色、chat/background、有/无工具、HTTP 入口继续覆盖 |
| 字节对照新测试 | `test/kernel/agent/context-prompt-equivalence.test.ts` 固定时间、用户、空间、角色、消息和假向量返回；按 UTF-8 比较 system/message，不能 normalize 空白或只比长度 |
| 状态分支 | 同一会话首轮/续轮/重建；spec 的独立 instructions/skills/own；replay 的 roleText/view/hideSkills；成员普通运行、只借身份/为成员做、board read/write、shadow；standing/task lessons 预计算；passive recall 的空 text、recall=null、lessonIds 排除、seen/continuing、查询/记账用户；focus 的阶段/指标/取舍/关注与 playbook、首次/hash/20 轮；经验阈值、向量、guest、workState stamp、sceneGuide，分别固定旧输出 |
| 真实入口 | 假 ACP Agent 经现有 ACP+MCP 链记录文本，不跳过 prepare/session；`test/threads.test.ts`、`test/fake-acp-agent.ts` 继续使用 |
| 运行提示词日志 | 第 3/5 期合入后，在同一隔离演示库、相同 backend/role/settings/data/time 下采两次 prompt 事件；对比 `promptOfEvent` 的 system/message，核对 systemSent。超 400000 字的段用 Agent 收到的文本回执，不以截断 hash 判等 |

第 3 期改变了谁读什么，第 5 期可能改变渠道提示；与“今天逐字相同”的比较起点要选它们合入后的同一提交。跨版本的真实成员上下文变化不能算第 6 期注入回归。依据：`src/kernel/agent/prompt/prompt-log.ts:17,51–88`、`docs/v2/restructure/identity.md` 第 1、5 节。

G0 保留调用旧入口的 fixture 生成函数，先产出的 fixtures 是当时提交的回执。P0 的第一步是在第 3/5 期合入后的基线提交上重跑该函数，核对旧入口输出并更新 fixtures，同时记录基线提交。随后切换注入链，只比较同一基线、相同输入的旧输出与新输出；不得用新 renderer 生成旧基准。跨期合入后必须先完成这次重采，不能把 G0 首批 fixtures 当作最终冻结值。

### 2.3 读写声明的守卫

每个实际消费者登记 reads/writes，不用角色分组当权限。比如 item-follow 必需事项、可选需求与人物；Wiki 自动写作必需材料/页面/检索支撑、记忆可选；work-state 必需页面、人物/事项/编码/指标是可选输入；replay 的某个 arm 需要记忆时，只停那个 arm，不把整个回放服务关掉。

第一个守卫在全开状态就启用。它不改读写行为，只让测试失败：工具可用集合展开后的每个知识工具必须映射到种类。V0 分别按各提供方的 read.tools、write.tools 聚合工具对应的全部种类，检查消费者的 reads、writes 覆盖相应集合；Agent 工具写开关不能从角色的 `writes:false` 推导，后者表示文件工作区权限。依据：`src/kernel/agent/run/prepare.ts:230–261`；`src/kernel/tools/registry.ts`；各角色 frontmatter。

第二个守卫扫描消费者目录的 API 调用及 SQL 表使用，包括动态 import、别名、查询模板和已知读写封装。工具、表、文件分类器映射由各提供方声明；可读工具如 read_source 也能读 msg/mem，write_file 也能写口径，因此映射允许多种类。直接 SQL 与输入材料也进入矩阵，不能只验证角色工具名。

新增 `test/structure/context-contracts.test.ts` 和测试专用静态分析器，覆盖“读未声明”“写未声明”“同工具兼写多种类”“动态导入”“模块关闭再开”。静态分析无法证明运行时拼出的 SQL/属性调用完整覆盖，这些路径以显式 consumer 测试和入口回执补齐；不宣称扫描能发现任意动态访问。新代码出现无法归属的知识访问先失败，存量歧义列出逐点清单核实，不能写一个“全部种类”兜底掩盖遗漏。

所有核心知识入口最终有运行有效种类检查，工具和 HTTP 经同一边界；守卫不是授权替代品。访问权限仍取 `scopeFor/accessibleSpaces` 和第 3 期受益人/身份，种类开着并不扩大空间范围。

### 2.4 关掉种类：共用启动机制，保留两种意图

推荐增加 `context.disabled: string[]`，默认 []，与 `modules.disabled` 一起在打开数据目录时计算同一份有效快照，重启生效。模块开关控制实现，种类开关控制它提供的知识；多种类共用一个模块时仍能单独关闭。无需新数据库表。

第三波 Q0 提供 `omem context enable <id>`、`omem context disable <id>`，以及 `GET /api/context`、`PUT /api/context/:id`（请求 `{ enabled: boolean }`）。CLI 与 HTTP 共用校验/保存函数，只修改 context.disabled，沿用实例设置权限；未知 ID、不可关闭的核心种类须拒绝。响应说明配置意图、有效状态、依赖关闭原因和重启要求；打开种类不会自动打开所属模块或依赖。U0 的设置页逐项开关使用同一接口，种类关闭后管理开关仍可见以便恢复。现有模块命令的保存与重启语义见 `src/app/cli-modules.ts` 的 `setModule/modulesCommands`（19–38）。

这比强制“一种类一个模块”多一个配置字段，但不会多一个热切换系统。`syncModules` 先解析模块 requires，再计算种类硬依赖与消费者可用性，达到稳定集合后才运行各表的 onModuleSync；所有表读取同一快照，不能各自再猜一次。数据目录打开后的 CLI/MCP 也走它，不能只在 serve 加判断。依据：`src/kernel/modules/host.ts:32–53,94–103`、`sync.ts:36–42`、`src/core/app.ts` 构造入口。

| 对象 | 关闭后的语义 | 数据/恢复 |
| --- | --- | --- |
| 独占工具、注入段 | 工具不注册或不授出；调用旧名字按现有关闭模块错误返回。renderer 不取数、不出空标题 | 再开恢复，同名角色和工具组仍可保存 |
| 共享 read_source/search/write_file/upsert_item | 保留工具；在材料、结果、写入对象的分类边界过滤或拒绝已关闭子类，不能被显式 id 绕过 | sources/页面/items 原记录不改；例如口径关闭后不能改用普通 work 类型读写同一条 |
| 检索 | 停用的 page/memory/requirement 及材料子类不参与候选读取、排序、重排和插件发送 | 索引保留；不能仅在返回结果末尾删掉，否则 top K 被关闭者挤占 |
| 后台任务、事件监听、独立 loop | 必需种类关闭则不注册/不排队；可选种类关闭则跳过其段。复合 heartbeat 保留可运行的提醒等部件 | 定时行的 enabled/cron/config 原值保留；再开只恢复有效任务，不默认覆盖用户停过的任务 |
| 排队与续轮 | 已排队的必需消费者在 worker 入口按快照取消，说明关闭原因；可选消费者少带一段。重启前会话释放，重启后重新 prepare | 运行历史不删；不得继续旧 Agent session 带着被关种类工作 |
| 路由/导航/设置卡 | 独占路由不注册；内容导航/卡片不显示，直达跳安全首页；共享页只去掉对应区域。关闭功能的配置不能修改 | 保存其他设置保留原值；系统设置、运行诊断、打开模块的入口常在 |
| 引用和历史 | 日常工具不读关闭知识；历史运行页可显示已有记录，点击引用按当前种类/空间权限显示“已关闭”，不泄漏正文 | ID/行锚/Git 历史保留，再开后可解析；不删除引用 |
| 下游种类 | requires 中的必需种类关闭，下游有效状态跟着关并列出原因；可选关系不写 requires | 关闭材料目前拒绝，核心检索和审批同理；以后另拆基线再开放 |
| 下游环节 | required 的读或写目标关闭，相关消费者停；可选读少带一段，可选写撤掉能力 | 模块里可有多个消费者，只停受影响者；整个模块必需的实现依赖仍用 ModuleManifest.requires |
| 旧待决卡 | 专项 handler 被停用后按现有 lapseAsk 失效；通用审批与安全确认继续可用 | 不恢复已失效卡，重新发起业务操作；`src/kernel/asks/handlers.ts` 复用现有关闭判断 |

专门写某种知识的消费者将写目标标 required；主助手的记忆、事项、技能等可选写能力标 false，关闭后撤去对应工具，普通问答继续。具有同一工具但多种写目标的，在对象分类边界拒绝关闭的目标。不能因为主助手可能写所有种类，就让关闭一个专项停掉主助手。访客、成员、HTTP 无工具、外部 MCP、借用身份都在过滤之后取有效集合，保持原来的权限裁剪先后关系。

材料中区分口径/案例，页面中区分工作近况/人物卡，items 中区分 line 都需要提供方的分类端口。这不是新的通用表结构。分类在各提供方实现一次，内核只调用 `classify` 并查有效种类。未知普通材料仍归原材料类，已经识别出的关闭子类不能降级回材料类。分类器按启用与关闭的全部声明加载，关闭后仍能识别已有记录。

### 2.5 哪些目录成为模块

先按“关掉后其他人还能跑”判断，而不是按目录数量拆。下面的 core 表示第 6 期暂保留在内核支撑集合中，代码仍留当前层；不意味着把 context 代码搬进 kernel。每个可关目录都要补清单、moduleDef/分组、路由与规则、权限、配置段、角色/运行、任务/启动、pull 和扩展点，与 `docs/v2/restructure/modules.md` 第四部分相同。

| context 目录 | 判断 | 做成模块要补的接缝 |
| --- | --- | --- |
| sources | 核心支撑，最后或不整体关 | 材料读/引用/索引/导入的通用边界保留；聊天、人物、案例子类可关；原始消息写入依渠道期接口 |
| search | 核心支撑，不整体关 | 全文为最小必需，向量/重排继续可选；补按有效种类候选过滤，索引驱动不认识专项 |
| wiki | 可关模块 | 独占路由/工具/角色、发布核对、upkeep、任务与页面索引接起清单；工作页人物卡的共享存储分类 |
| memory | 可关模块 | 记忆工具/注入/复核/目录/做梦、HTTP、索引与召回统计；被关闭时保留引用和记录 |
| profiles | 先不动存储；可关统计和复盘模块 | 它是档案的聚合视图，先去除对 improve/渠道反馈的直接依赖；不能顺带关当前角色加载 |
| items | 可关模块，晚于专项 | 同表分事项/线/需求，提示词焦点、提醒/事件/通知/平台 provider 边界；依赖事项的流程必须先有停用处理 |
| work | 可关模块 | 近况/人物页取写、夜间工作、成员与设备视图；先等主体期固定个人页与取样身份收尾 |
| skills | 可关知识和管理模块，核心角色读取保留 | 从 specs.ts 分出技能读取/写入/建议/个人技能/晋升，播种、目录、引用各自声明；关闭后仍能加载内置 assistant |
| metrics | 可关模块，但口径独立种类 | metric 工具从 intake 登记改归提供方，heartbeat 采集拆成部件；口径分类与查重继续在材料边界 |

| loops 目录 | 判断 | 做成模块要补的接缝 |
| --- | --- | --- |
| chat | 核心对话不可整体关 | Pair、主动建议、复盘附加段可分消费者，不复制第二套会话引擎 |
| intake | 可关关注/采集维护，材料手动导入保留 | 案例、监听、指标工具分别归属；渠道事件接第 5 期，不能让手动读材料依赖全部关注功能 |
| coding | 可关专项，晚于研究/方案端口梳理 | 工作区、工具/角色、修改项、评审、CI、回执和与事项流程的交接；不能把编码权限搬到内核特判 |
| flows | 可关专项，先整理公共端口 | 定义、阶段、runner、角色、监听、权限、表；studies/designs/coding 的阶段扩展按启用集合重算 |
| rules | 可关业务规则引擎 | 规则工具、运行、快速 loop、消息交接；命令/HTTP 安全操作规则仍为内核，不随它关闭 |
| situations | 可关持续跟进 | 输入标记、对话认领、轮询和态势摘要；与 chat/rules 的认领经通用扩展点 |
| mentions | 可关代答 | 分诊/处理/回复样本、任务与权限；渠道/身份/送达接口由第 5 期先稳定 |
| supervise | 先不动整目录；长任务/简报可关消费者 | heartbeat 复合维护要拆，给每个消费者登记所需种类；不能为了停长任务停记忆或材料的维护 |
| learn | 可关，第一批 | tutor/learn-feed、学习卡/目标工具和路由、定时；关闭后无目标卡或提醒 |
| insights | 可关，第一批 | 洞察路由/权限、学习摘要通知；各来源统计插槽，关掉来源时返回清晰的缺省视图 |
| studies | 可关，但先解流程/编码接缝 | 试验记录、方向/发现、工作区、runner、提问 handler 与流程对象接口；核心不认识“研究” |
| designs | 可关，但先解编码启动接缝 | 方案版本/意见、工具/路由、tech-designer、确认 handler；关掉方案仍可直接编码 |
| improve | 可关评测/回放/复盘，第一批 | 评分、arm、冻结证据、效果采纳、自动收题、coach；运行基础统计仍属内核 |
| uidesign | 已是可关模块 | L0 只补消费者声明，复用 hooks/bound/bind，不新增知识种类或重做模块接口 |
| mocks | 已是可关模块 | 同上；不把 Mock 数据当材料全文索引或新知识种类 |

上述判断来自 1.4 的直接调用和工具矩阵。特别是 studies/service.ts 调 flows、designs/work.ts 和 coding 互相协作，当前并不满足完全独立；第二波先给它们通用端口，再登记可关闭模块。新模块不能通过“沿用旧代码”新增跨环节直接 import。

模块没有新数据表时不加迁移。旧表与历史核心迁移不动，pull 清单从旧登记点移到模块声明且关闭也保留。未来确需新业务表时走它的模块 migrations，从 1 起追加；只有运行/审批等核心基础数据才加核心链末尾。第 6 期的声明、开关、预设都不要求数据库迁移。依据：`src/kernel/modules/migrations.ts`、`src/kernel/peers/pull-data.ts`；`docs/v2/restructure.md` 第 12 节第 2、9 项。

### 2.6 三套预设和场景包

预设是一次应用的启动配置模板，不是永久锁定的产品档位。推荐内置模板放 `src/app/presets.ts`，用同一解析/预览/应用函数服务 setup、CLI 和网页。内容包仍由 `pack.ts` 生成；预设可以引用一个场景包，但安装包只提示可应用的模板，不能自动改实例开关或提权。

```ts
type Preset = {
  id: string;
  label: string;
  modules: readonly string[];       // 本版本的明确启用名单
  context: readonly ContextId[];    // 明确启用名单；核心支撑自动保留
  settings: Record<string, unknown>; // 经现有 schema 验证的默认设置补丁
  schedules: readonly { id: string; enabled: boolean }[];
  channels?: readonly string[];    // 渠道 ID，仅用于安装提示，不写连接或令牌
  pack?: string;                   // 可选内容包 ID；不包含密钥/机器路径
};
```

settings 不是允许任意配置写入的工具参数。应用先按原设置权限、有效层级、模块 schema 校验，展示将改哪些开关、现有值冲突和需要重启的项，再原子保存；密钥、具体用户、成员授权、连接和本机目录全不写入模板。首次安装可直接选；已有库应用以用户明确选择为准，只改预设列出的字段。应用后允许逐项修改，记录的 presetId 只表示来源，不每次启动重新覆盖。

channels 只供安装向导按第 5 期渠道清单解释需求、提示缺少连接；未填表示没有渠道需求提示。它不写入连接或令牌、不授予权限，也不自动启用渠道；实际启用仍由 modules 和用户配置决定。Q0 按模板的这个字段生成提示，不在内核或模板应用函数中按预设 ID 特判渠道。

| 模板 | 启用的知识/环节 | 默认设置与后台 |
| --- | --- | --- |
| 个人笔记 | 材料、页面、记忆；检索/身份/运行/审批与网页问答常驻。关闭其余可关种类与专项；档案目录/技能知识关闭，内置 assistant 仍可加载 | embeddings.provider=none、rerank.enabled=false；不要求配置渠道。所有业务维护定时、自动生成与独立业务循环关闭；材料显式导入、Wiki 显式生成、记忆写前校验保留。已有对象不删除 |
| 团队研发 | 材料、聊天、页面、记忆、人物、口径、事项/线、工作近况、需求、流程、技能/档案、案例、仓库经验；coding、designs、rules、situations、supervise；指标可开但不自动建业务指标。研究/学习/洞察/回放/设计界面/Mock 默认关 | 向量仍可不配；memory.review、notes.review、workState.inject 保留现值缺省 true；启用 wiki-coverage/wiki-resolve/memory-review/memory-organize/work-state/item-sweep/heartbeat/repo-sync。成员空间可见与决定权沿主体期；管理员读他人个人空间的选项默认关，具体键等第 3 期定稿 |
| 值班 | 材料、聊天、页面、记忆、人物、口径、事项/线、工作近况、技能/档案、案例、指标；rules、situations、mentions、intake 和分解后的 heartbeat/长任务。编码/研究/方案/学习/设计界面/Mock/评测回放默认关，流程/需求默认关 | 启用 heartbeat、item-sweep、memory-review、wiki-resolve、work-state；replies.outcome.review 可开以积累案例；代发回复仍 off，按原用户授权开启；不在模板写任何平台、工单系统或业务指标定义 |

三套的固定值是新预设建议，全开旧部署默认 `modules.disabled=[]/context.disabled=[]` 不应用它们。团队研发与值班仍需选择已有 Agent 后端；渠道由第 5 期安装配置负责，预设只声明渠道需求并提示缺少连接，不带令牌。个人笔记的 Telegram 入口只在第 5 期合入后另配，本期网页入口足以完成一次真实问答。

场景包扩展最小只加可选 preset 文件引用和所需模块/context ID 列表，复用 pack 的对象与脱敏检查。SDK 的 PluginContext/PluginSettings 不增加“改全库模块”的能力；进程外插件仍不建表、不提供原生导航，模块宿主的 context renderer 先只给仓库内可信实现。依据：`src/kernel/modules/plugins/pack.ts:18–23,175–196`、`types.ts:31–75`、`docs/v2/plugins.md:199–218`。

预设覆盖值和启用名单要与发布版本绑定。升级只保留原用户设置，新模块按原默认机制处理；不因模板新增了一个 ID 就自动替老库开启专项。若需要再次应用新版模板，让用户看差异后明确选，不能悄悄恢复他关过的后台。

## 3. 拆分计划

### 3.1 波次与统一验收约束

第一波只加声明、守卫和注入迁移，全开输出保持不变。第二波按目录接模块，先处理最易关的专项；第三波开放预设、补网页并完成三套真实启动。下面的改动量包含新增测试、删除旧登记和移动后实际修改的行，不按搬动整文件的 diff 估算。

| 波次 | 可以并行的组 | 前置条件 |
| --- | --- | --- |
| 1a，现在可开工 | C0 增量补多槽/inputName/seal；G0 沿用已落地回执 | 两者不改同一文件，也不调用对方的新 API；P0 在第 3/5 期合入后的基线重采 |
| 1b，声明 | F0 事实；S0 状态；H0 指南的旧契约产物已提交；L0 消费者矩阵 | C0；三份已有声明按 §2.2 交接清单移交 J0，不重做分支历史；L0 只登记消费者 |
| 1c，生成与守卫 | V0 读写守卫；D0 条件解析；M0 记忆 renderer；K0 技能与档案目录 renderer；W0 工作/人物/焦点 renderer；J0 统一迁移声明、装载并 seal | C0 定稿及三份声明分支；提供方按首批目标产出绑定，J0 等全部首批声明迁移及 L0/M0/K0/W0/D0 交付后执行一次 seal；J0 不依赖 P0，P0 依赖 J0；cases.near/playbook 与 repo.lessons 从首批注入移除 |
| 1d，入口切换 | P0 运行/会话入口；E0 旧登记接管兼容 | P0 只切首批已声明且已绑定段，等 G0/J0/M0/K0/W0；E0 与 P0 文件不重叠，可以并行 |
| 2a，专项 | X0 跨环节端口；N1 学习；N2 洞察；N5 评测/回放；N3 研究、N4 方案等 X0 后并行 | 第一波通过；R1 统一集成这批共享登记 |
| 2b，知识 | N6 页面、N7 记忆、N8 技能、N9 指标/口径、N10 事项/线/需求、N11 工作、N12 档案统计；A0 有效集合、B0 共享读写边界、R2 集成 | 2a 稳定，主体期相关归属收尾；B0 等 A0/N6–N10，R2 等 B0 与各 N 项 |
| 2c，其余环节 | N13 流程、N14 编码、N15 规则、N16 跟进、N17 代答、N18 关注采集；N19 简报/长任务 | 渠道期端口稳定；各目录独立，R3 集成；必需输入与循环都能关 |
| 3，预设和交付 | U0 网页；Q0 模板/CLI；Q1 场景包；Z0 三套启动验收 | 有效集合及全部需关闭路径通过；Z0 等 Q0/U0 和第 5 期 |

每个编码交办默认 300–800 行，不顺带重构领域算法。公共验收是现有 `test/structure/layers.test.ts`、`test/structure/inventory.test.ts`、`test/esm.test.ts` 和最终 `pnpm run check`；现有测试不改断言就过。下面点名的旧测试必须原样通过，新测试专门验证开/关/再开、实际入口和保留数据。

如单目录的闭合接缝经开工核对超过 800 行，先拆出 X0 这种可验证的公共端口交办，再做该目录的模块交办；不能在一个 800 行交办里只撤按钮而把后台留着。模块搬迁本身可以保留整个原文件，变更函数与注册点才计入这个量级。

### 3.2 第一波交办

下表中“只动”是允许编辑的范围；“不动”包括表名、数据与所有未列出的业务实现。原首批 **C0、G0** 互不依赖。两项已在本分支落地，下面保留最终契约与验收要求；C0 只增量补多槽/inputName/seal，G0 沿用现有生成函数与回执，不重做已有实现。

其他交办虽然属于第一波，也要等它们的依赖，不把“可并行”写成“没有前置”。

| 交办 / 预计行数 | 目标、只动文件 | 不动哪些 | 验收、依赖 |
| --- | --- | --- | --- |
| C0 / 400–650 | 定 ContextDeclaration/ConsumerDeclaration、泛型注入/predicate 端口和无依赖登记表；增量修改现有 `kernel/modules/context-types.ts`、`context-registry.ts`，`manifest.ts` 的 context/consumers/adopts 字段；提供 sealContextBindings；`test/kernel/modules/context-registry.test.ts` 的增量用例 | 不改 host/sync 行为、App、prepare、任何领域代码或开关 | 假提供方登记、重复 ID、未知硬依赖、成环、共享种类；共享读工具聚合两种类；slots 非空/不重复、inputs 精确覆盖、逻辑 ID 重复失败；同 ID 不同槽合法、同 (ID,slot) 重复失败；声明先登记/后逐槽绑定/seal，任一已声明槽缺 renderer/所引用 predicate、inputName/同步槽不匹配失败；未声明 ID/槽的孤儿 renderer 失败；未纳入 read.injections 的旧段不参与 seal；原 module-routes/module-roles/module-config 通过；无前置 |
| G0 / 350–750 | 保留从旧入口生成 system/message fixtures 的函数与 ACP 回执；新 `test/kernel/agent/context-prompt-equivalence.test.ts` 及同目录 fixtures，记录初始提交供 P0 重采 | 不改生产文件、prompt-budget、角色正文，不把旧基准用新算法重算 | 先验证旧入口；逐个覆盖 2.2 状态分支，点名 spec/replay、成员/board/shadow、passive recall 的预计算与去重、focus 子段与 hash；生成函数可在 P0 重跑。原 prompt-budget/instructions/threads 通过；无前置 |
| F0 / 350–650，已有旧契约产物 | 保留 `feat/context-facts@e1a8d0d89` 的事实声明；J0 按 §2.2 分支改写表合并 memory.passive/people.context 的多槽与 inputs，删除 sources.task、补 metrics.focus；memory.lessons 也改为 slots+inputs。`context/{sources,wiki,memory,metrics}/context.ts`、`context/search/context.ts` 的存储/工具元信息保留，绑定由 M0/W0 提供 | 不改存储/索引、tools、jobs、main、app/context-list；移交后本组不再编辑 J0 的声明文件 | 原声明形状/存储/工具测试 `test/context/declarations/facts.test.ts` 的旧注入断言由 J0 迁移（拆 Jm 时归 Jm）；现有 `context/wiki`、`context/memory/passive-recall.test.ts`、`context/metrics/metrics.test.ts` 不改就过；旧产物已提交，新契约由 J0 集成验证 |
| S0 / 300–650，已有旧契约产物 | 保留 `feat/context-state@69ebb40b9` 的状态声明；J0 按 §2.2 分支改写表合并 work.summary 的多槽与 inputs，items.focus 改为 slots+inputs；已有 `context/{items,work}/context.ts`、`loops/flows/context.ts`、`kernel/asks/context.ts` 保留；绑定由 W0 提供 | 不改创建运行、身份/设置、固定个人页、流程状态机；移交后本组不再编辑 J0 的声明文件 | `test/context/declarations/state.test.ts` 的旧注入断言由 J0 迁移（拆 Jm 时归 Jm），同表分类与必需边断言保留；原 requirements、read-item-timeline、work-state、flows 不改就过；旧产物已提交，新契约由 J0 集成验证 |
| H0 / 300–650，已有旧契约产物 | 保留 `feat/context-guides@aa3964d44` 的指南声明；J0 按 §2.2 分支改写表补齐 skills.suggest turn、全部首批 slots+inputs，移除 cases.near/playbook、repo.lessons 首批注入并补 cases.focus；已有 `context/{skills,profiles}/context.ts`、`loops/{intake,coding}/context.ts`、`kernel/agent/prompt/context.ts` 保留；K0/W0 提供首批绑定，旧段由 N18/N14 后续同批登记/绑定 | 不改 specs/builtin-roles、提议/晋升、代码任务和样本表；移交后本组不再编辑 J0 的声明文件 | `test/context/declarations/guides.test.ts` 的旧注入断言由 J0 迁移（拆 Jm 时归 Jm）；原 profiles、skill-suggest、编码经验相关测试不改就过；旧产物已提交，新契约由 J0 集成验证 |
| L0 / 400–750 | 1.4 的 15 个 loops 及后台角色消费者矩阵，按目录新 `consumers.ts`；context 的后台维护者也在各目录 consumers.ts；明确包含 `loops/uidesign/consumers.ts`、`loops/mocks/consumers.ts`，各自 `module.ts` 只加 consumers 声明引入与字段 | 不写 kinds 声明、不改角色工具、不改 jobs、role-catalog、main；不编辑 F0/S0/H0 文件，不改两个模块的其他清单内容 | `test/structure/context-consumers.test.ts` 只测声明形状与矩阵覆盖，uidesign/mocks 的 manifest 各含自己的 consumers，未列入 coreConsumers；实际 registry 登记次数由 J0 验证；原 role-groups/tool-help/module-roles/module-off 通过；依赖 C0 |
| J0 / 550–800，超限按下文拆 Jm | 唯一集成责任人：未拆 Jm 时，先按 §2.2 改写已有 `src/context/memory/context.ts`、`src/context/sources/context.ts`、`src/context/metrics/context.ts`、`src/context/work/context.ts`、`src/context/items/context.ts`、`src/context/skills/context.ts`、`src/kernel/agent/prompt/context.ts`、`src/loops/intake/context.ts`、`src/loops/coding/context.ts`；只迁移形状/注入集合。同步 `test/context/declarations/{facts,state,guides}.test.ts` 的契约断言；新 `src/app/context-list.ts` 唯一登记，`src/app/context-code.ts` 由 `src/app/module-code.ts` 引入，引入 context-list 已登记的声明表，加载全部首批提供方绑定后调用一次严格逐槽 seal | 不改 registry、host/sync、prepare/session、模块开关、业务取数；不实现 M0/K0/W0 的 renderer；不让清单加载实现，不新增 kernel→app 引入 | 未拆 Jm 时核对三份分支声明与首批表逐项一致并验收三个提供方声明测试；采用 Jm 时这些迁移验收全部归 Jm。新 `test/kernel/modules/context-loading.test.ts` 独立进程加载 registry/module-list/module-code，再经 App.open/工具正式入口验证首批完整真实集合加载后 seal 成功、uidesign/mocks 消费者各一次；重复加载/同步不增登记，关闭后声明仍在，旧案例/经验继续输出；原 esm/module-code-boundaries/layers 通过；C0 负责缺绑定、孤儿、重复、inputName/同步槽等反例矩阵，J0 复用严格 seal 验正式加载；依赖 C0 定稿、F0/S0/H0 实际交付分支、L0/M0/K0/W0/D0，完成后交 P0 作同提交逐字对照 |
| V0 / 450–800 | 静态读写扫描与守卫；按 read.tools/write.tools 聚合映射检查消费者覆盖；新 `scripts/restructure/context-contracts.ts`、`test/structure/context-contracts.test.ts` 和 fixtures | 不改生产实现/声明以压低报错，不把所有种类写进每个角色 | 显式读/写、共享读工具缺一个种类声明、动态 import、别名、同表子类、无工具角色、未知调用的反例；原 structure 测试通过；依赖完整声明 |
| D0 / 300–550 | 旧工具/场景注释转 Condition，按 (predicateId,slot) 使用绑定判定；`kernel/agent/prompt/instruction-sections.ts`、新 `kernel/modules/context-conditions.ts`、新 `test/kernel/agent/context-conditions.test.ts` | 不改角色正文、sceneWords 输出、trim/LF 行为，不改注入 renderer 和 G0 基准，不另加 matches 通路 | 旧 when/tools/needs 原测试通过；未知种类、关闭者仍可解析、!、多行条件、HTTP unavailable；无 predicate、两槽不同 payload 的绑定 true/false、静态条件 false 不调用 predicate/renderer、缺当前槽 predicate 拒绝；G0 字节一致；依赖 C0/F0/S0/H0 |
| M0 / 350–700 | 新 `context/memory/injection.ts` 按 (ID,slot) 绑定 LessonSet 的 environment 和 passive 的 task/turn render 与专有 predicate，相关绑定测试；`kernel/agent/run/lessons.ts` 保留查询/回放实现，只允许必要的输入/结果类型导出 | 不改 prepare/runner/sessions、memory SQL/quality/review、排序阈值；不搬 asOfContent/memoryWhere 或直接引入 loops/improve；不做重导出适配 | 逐槽 inputName/类型匹配、task/turn 不串 predicate；G0 的普通/spec/replay、预计算记忆及 passive 两槽标题/条件字节基准，原 passive-recall/prompt-budget 通过；layers 不新增 context→loops 边；依赖 C0/F0/G0；不与主体期 lessons 同批合并 |
| K0 / 400–750 | 提技能目录 environment、建议 task/turn 和 agents.index environment 的独立绑定；新 `context/skills/injection.ts`、`kernel/agent/prompt/injection.ts` 及绑定测试；独占 specs.ts 中必要的纯技能/档案目录格式函数导出，agents.index 调原 agentIndex | 不改档案加载、个人技能归属、晋升和角色管理；不改 prepare/sessions | 目录完整/压缩、缺向量、个人/挂载技能、回放隐藏；suggest 两槽 payload/条件/标题/预算不串用；agents.index 的主助手/无 spec/agentUse 条件、顺序和目录文本逐字相同，environment 同步绑定齐全；原 skill-suggest、personal-skills、prompt-budget 通过；依赖 C0/H0/G0，specs 热点等主体期 |
| W0 / 350–750 | work.summary cold/turn、people.context task/cold 独立绑定与 items 焦点组合；新 `context/{work,sources,items}/injection.ts`、`context/metrics/focus-injection.ts`、`loops/intake/focus-injection.ts` 及绑定测试；改 `kernel/agent/session/turn-focus.ts` 保留编排、传子段 payload 和旧返回形状 | 不改 sessions、声明文件、work-state 存储、人物权限、阶段算法；不把 playbookPath/flows/intake 导入 context，不平摊 focus 预算 | 原 work-state/`test/threads.test.ts` 不改就过；G0 的 work cold/turn、people task/cold 各自条件/预算和标题，focus 全子段、hash/blocks/stamp/成员字节对照；layers 不新增 context:*>loops:* 边；依赖 C0/S0/F0/H0/G0；主体稳定后切入口 |
| P0 / 450–800 | 第 3/5 期合入后先重采 G0 同提交基准，再按表 2.2 的首批集合构造显式专有 payload、只切换已经声明且逐槽绑定的段；不切 cases.near/playbook、repo.lessons；`kernel/agent/run/{prepare,runner}.ts`、`session/{sessions,recall}.ts`，新 context-entrypoints 测试 | 不改 G0 生成函数或用新 renderer 写期望；保留未登记案例/经验旧入口；不改主体三个人、取数 userId/own/recall.userId、工具裁剪、会话重用、渠道、旧模板/角色；不碰 renderer | 按当前 slot 筛选/构造输入，spec/replay、成员/board/shadow、focus 与同基线旧输出逐字相同；passive task/turn 的“这次任务”/“这条消息”、skills.suggest 两槽、work cold/turn、people task/cold 的条件/文本/实际预算逐槽对照；agents.index 及未迁移案例/经验原文均保留，专有字段真实从入口传入；原 prompt-budget/instructions/threads/passive-recall/skill-suggest/prompt-log 通过；依赖 G0/J0/renderers/V0/D0、第 3/5 期稳定 |
| E0 / 400–750 | 接管旧角色/运行/定时名；`agent/role-catalog.ts`、`runs/{handlers,scheduler}.ts` 实现 C0 的 adopts；新 `test/kernel/module-adopts.test.ts` | 不改 manifest、run-kinds 值、不改历史数据/配置、asks recipients、main/jobs 业务函数 | 原名/顺序/upkeep/DEFAULTS 缺省不变，关闭不落回 core、重开原记录恢复、双接管失败；原 module-roles/module-off/module-config、role-groups 通过；依赖 C0，P0 可并行 |

J0 的声明文件清单与 §2.2 的分支改写表一一对应。三份声明分支交付后，未拆 Jm 时，这九份已有 context.ts 和 `test/context/declarations/{facts,state,guides}.test.ts` 三个已有分支声明测试全部移交 J0；同波 F0/S0/H0、L0/M0/K0/W0/D0 不再编辑它们。三个测试位于 `test/context/declarations/` 目录，只迁移本期新增的 context 契约断言，已有业务测试不改断言。

提供方用首批目标契约的独立用例交绑定。J0 将改写后的声明与绑定一起接入，在完整集合上检查加载。采用 Jm 时，九份声明、三个声明测试、旧注入断言迁移及首批 ID/槽/inputs 的逐项比对全部归 Jm，J0 只负责完整真实集合的加载、正式入口和 seal 成功。

未拆 Jm 时，J0 先比对分支声明与首批 ID/槽/inputs 清单并验收三个声明测试；采用 Jm 时，这些迁移验收归 Jm。J0 等待全部首批声明迁移与绑定交付后执行一次 seal，再经 App.open 与工具正式入口验完整真实集合的加载与 seal 成功。

P0 在第 3/5 期合入后的同一候选提交中重采旧输出，与新入口逐字比较；沿用 G0 的旧生成函数，比较覆盖未迁移旧段。J0 的启动回执和 P0 的逐字回执共同完成首批集成验收；J0 不依赖 P0，P0 依赖 J0。

若开工核算声明迁移加组装超过 800 行，先串行拆 **Jm 声明迁移（300–500 行）**。Jm 只拥有 J0 行列出的九份 context.ts 和 `test/context/declarations/{facts,state,guides}.test.ts`，负责旧注入断言迁移，验收首批 ID/槽/inputs 的逐项比对、去重与后续旧段移除，三个声明测试通过，依赖 C0 定稿、三份声明分支及 M0/K0/W0 的输入契约。Jm 不改 app、绑定实现或业务算法，不单独接正式加载与 seal。

采用 Jm 时，J0 回到 300–550 行，只动 `src/app/context-list.ts`、`src/app/context-code.ts`、`src/app/module-code.ts` 和 `test/kernel/modules/context-loading.test.ts`，依赖 Jm 及 L0/M0/K0/W0/D0。Jm 提交后才轮到 J0，热点表中九份声明和三个声明测试的所有权相应全部转给 Jm，J0 不再编辑或重复验收声明迁移；完整真实集合的加载、正式入口与 seal 成功仍归 J0。这一交接同时落实 T24/T28 的已定选择，不再另开兼容方案。

第一波完成时新增的开关仍不对用户开放，登记的 kind/consumer 默认全部有效。既有 modules.disabled 对设计/Mock 的行为照常；新增声明不能让原来关着的模块变开。未迁移段没有注入声明，继续走原入口；已声明段的每个槽必须完成绑定。P0 按段替换原调用，同一段只拼一次；第一波不接管案例/经验的独立旧入口。

### 3.3 第二波：每目录一个模块交办

所有 N 项只写本目录的 module.ts/module 部件、tools/roles/jobs/settings/api 与自己的测试。旧核心注册的删除统一交 R 项，网页统一交 U0，避免每项各改 main/http/config。本目录的配置 schema 从现有字段原样抽出；R 项保留旧顶层键和已有 JSON，不借迁移改配置名。

X0 先把跨环节返回值、认领与阶段操作变成现有 ExtensionPoints 的通用登记点，类型在调用路径旁用 declare module 扩展。studies/designs 的具体逻辑仍由它们实现；流程或编码核心只遍历登记处理者，不认识专项名。通知用 app.events，只有要返回值或认领的才加扩展点。需要直接调用另一模块的 API 时必须等它有清单，在 requires 登记；不能为赶首批把跨环节 import 隐藏进新文件。

X0 使用实际存在的 `loops/flows/definitions.ts`、`objects.ts`、`plugins/` 和 `loops/coding/extension-points.ts`。本交办不新建 flows/api.ts 或 coding/api.ts。扩展点 key 统一扩展 `kernel/modules/extension-points.ts` 的 ExtensionPoints，处理者沿用 manifest.extends 或 extend，调用者沿用 extensions；不另建 handler 注册表。以后为 requires 新增 api.ts 时要明确标“新”，它只转发现有扩展点。依据：`src/kernel/modules/extension-points.ts:1–43`、`src/loops/coding/extension-points.ts:8–40`、`src/loops/flows/objects.ts` 的 flowObjects/objectKind（约 103–124）。

| 交办 / 预计行数 | 目标、只动文件 | 不动哪些 | 验收、依赖 |
| --- | --- | --- | --- |
| X0 / 450–800 | 清理研究/方案的阶段和编码返回值接缝；只动现有 `loops/flows/{definitions,objects}.ts`、`flows/plugins/` 对应边界、`loops/coding/extension-points.ts` 与原交接处 `coding/code.ts:294`、`tasks/code-works.ts:8–9`、`loop/advance.ts:26`、`review/context.ts:25,180`；新边界测试 | 不新建 flows/api.ts/coding/api.ts，不建第二套注册表；不做模块开关、不改 study/design 业务、共享登记、主体/渠道 | 原 studies/design-work/flows/flow-objects-and-tools/编码任务测试不改就过；空/单处理者同旧实现；新测试验证 extensions 的 key 类型仍来自 kernel/modules/extension-points.ts，manifest.extends/extend 走同一注册表、关闭后不执行；依赖第一波 |
| N1 learn / 350–650 | tutor/learn-feed、目标/卡/进度、工具/路由/任务登记 | 不改调度内核、全局角色表与 main；不修改学习算法 | `test/loops/learn/learn.test.ts` 原样通过；新 module-learn-off 验证旧 tutor 名、无目标卡/提醒、再开；依赖 E0，2a 可先做 |
| N2 insights / 300–650 | 洞察接口、学习摘要、各来源统计贡献 | 不把统计 SQL 搬进内核；不改回复/记忆/事项记录 | 原 `test/loops/insights/{insights,insights-breakdown,learning-digest}.test.ts`；新 module-insights-off，来源关闭不会发摘要；依赖第一波，2a 可先做 |
| N3 studies / 450–800 | 方向/试验/发现、记录、工作区、askHandlers/runInputKeys 与流程扩展登记 | 不改 flows/coding 文件、实际试验/修复算法和任务身份 | 原 studies/study-trials/study-fix/study-scope；新 module-studies-off 覆盖排队、旧 study-plan 卡、无 handler 时停阶段；依赖 X0/E0 |
| N4 designs / 350–700 | 方案版本、意见、确认、tech-designer、工具/路由与编码阶段扩展 | 不改 coding 入口、全局 agents.design 配置、提议晋升 | 原 designs/design-assess/design-work；新 module-designs-off，直接编码仍可用，旧卡失效，数据不变；依赖 X0/E0 |
| N5 improve / 500–800 | 评测/回放/复盘、judge/arm、冻结证据、结果采纳和收题登记 | 不改运行原始日志、记忆/技能写入契约，不改评分或采纳门槛 | 原 `test/loops/improve/{evals,replay,command-learning}.test.ts`；新 module-improve-off，停止采集/arm/自动效果，其他问答不受影响；依赖 E0/H0 |
| R1 / 500–800 | 集成 N1–N5；独占本波所有共享登记文件，列于 3.5 | 不改各 N 的领域逻辑，不修 UI | 原 module-off/config/roles/routes/pull 和 ESM；新 context-module-integration，开启原测试过，关闭无工具/路由/任务/循环；依赖 N 项；N3/N4 等 X0 后再汇入 |
| N6 wiki / 400–750 | 页面工具/接口、发布核对、巡检、目录、coverage/distill/resolve，按消费者拆任务 | 不改页面/Git 版本、材料引用和质量规则；不直接绑 memory | 原 `test/context/wiki/` 全组；新 module-wiki-off 无写作/巡检、引用保留、重开恢复；依赖第一波/E0 |
| N7 memory / 400–750 | 记忆工具/HTTP、注入、复核/整理/做梦分部件 | 不改 supersede/质量/召回算法；不绑全部 Wiki | 原 `test/context/memory/`；新 module-memory-off，system/message 不出现记忆，工具/事件入口不能写，旧链保留；依赖 M0/E0 |
| N8 skills / 350–750 | 技能知识、目录、个人/挂载、分组/收取/晋升登记，保留内核加载当前角色 | 不改 specs 的档案部分、主体归属、提议适配和 SDK | 原 `test/context/skills/`；新 module-skills-off 无目录/建议/收取，assistant 能启动，再开技能原样；依赖 K0/主体/第 4 期接口稳定 |
| N9 metrics / 350–700 | 指标工具/接口/采集部件；口径分类与查重独立声明 | 不改业务指标数据，不把口径迁表，不改 heartbeat | 原 metrics/metrics、collection-accounts、charts；新 module-metrics-off 验证关指标仍可读写口径，停止采集；依赖 F0、主体采集账号稳定 |
| N10 items / 500–800 | 事项/线/需求工具与接口、时间线、提醒/到期/收尾/关联、共享表分类端口 | 不改父子树、状态/数据、flows 实现、通知送达 | 原 requirements/read-item-timeline/item-expiry/change-ledger、lines/work-lines；新 module-items-off 与 line/requirement 子类关闭、父节点保留、提醒停止；依赖 W0/E0/主体归属 |
| N11 work / 350–650 | work-state、人物卡、成员/设备工作视图登记 | 不再重做个人空间路径/身份；不改 items/people/shared-lines | 原 work-state、成员工作相关测试；新 module-work-off 无近况和夜间写页，事项线仍用；依赖主体收尾/W0 |
| N12 profiles / 300–650 | 档案统计/复盘和 profile-review、role-merge 登记；可选统计通过扩展贡献 | 不关内置角色解析，不改 skills/feedback/replay 实现 | 原 profiles/private-jobs/profile-quality；新 module-profiles-off，当前 assistant 继续加载、不做复盘，关闭统计不读其他个人信息；依赖 H0/主体/第 4 期 |
| A0 / 450–800 | 实现 context 有效快照与关闭语义；`kernel/modules/{host,sync,context-registry}.ts`、新 `context-state.ts`，核心种类设置 schema、有效集合测试；只读 context-list 已登记的 registry，不再次登记 manifest.context/consumers | 不改知识内容、表、身份、预设；不改 shared search 分类实现 | 关种类必需链/可选消费者、写目标、模块关闭/再开、数据目录/CLI/MCP 同集合；多次同步不重复登记；原 module-* 原样通过；依赖各提供方声明和 E0，先在测试开关 |
| R2 / 500–800 | 集成 N6–N12，按快照分拆 heartbeat、主启动维护与索引分类注册 | 不修改 N 领域算法、身份和预设；不遗漏启动前触发 | 新 context-off-native 经 App/boot/真实工具入口验证；原 module-off/pull/config、threads 通过；依赖 N6–N12/A0/B0，第 3 期稳定 |

2b 的 sources/search 共用读写工具仍须闭合。另开 **B0（450–800 行）**：独占 `context/sources/{store,work}.ts`、`context/sources/tools/{resolve,files,catalog}.ts` 的读/写/分类边界，以及 `context/search` 的候选读取/scan/显式 ID 范围；独占 `app/tools/search.ts`，它只接通边界。N6–N12 和 R2 不编辑这些文件。不改排序、向量模型、分词或数据库；依赖 A0/N6–N10。旧检索/引用/原始材料测试原样通过，新 `test/context/search/context-off.test.ts` 在候选前过滤，覆盖“关闭者占满 top K”“显式 ID”“口径 work 子类”“line 共用工具”“向插件发送候选”。如确实改了检索结果集，按仓库既有公开集 nDCG@10 做对照并报告数字，不用几道手写题替代。

| 交办 / 预计行数 | 目标、只动文件 | 不动哪些 | 验收、依赖 |
| --- | --- | --- | --- |
| N13 flows / 450–800 | 流程定义、阶段工具/角色/运行、监听和 X0 端口归入模块 | 不改状态机/旧定义/三个人、studies/designs/coding | 原 flows/flows、flow-gates、flow-person、flow-reconcile；新 module-flows-off，数据和已失效卡保留、不执行阶段；依赖 X0/N10/E0 |
| N14 coding / 500–800 | 编码工具/角色/任务/CI/工作区入口登记，经验提供方与接口；在 `loops/coding/context.ts` 加 repo.lessons 的 slots=[task]/inputs 声明，新 `loops/coding/injection.ts` 只绑定 task；同提交只替换 `loops/coding/{code,peer-code}.ts`、`review/{context,review-chain}.ts`、`branch/code-overlap.ts` 中的原经验输出调用 | 不改交办循环/回退/评审、flow 实现、全局权限与路由；不新增 repo.lessons turn 入口 | 旧编码/评审/任务测试原样通过；新 module-coding-off，无工作区/CI/续轮，读材料/需求仍可；repo.lessons task 声明/绑定一起加载后 seal 通过，原编码/冲突/远程工作区/评审/复看任务同基线逐字比较后切换，条件/预算不变；依赖 X0/E0、第 3 期运行身份稳定 |
| N15 rules / 400–750 | 业务规则工具/任务/快速轮询与事件注册 | 不改安全操作规则、身份换人、渠道适配 | 原规则与 acting 测试；新 module-rules-off 停业务触发，命令/HTTP 审批仍生效；依赖第 5 期、A0 |
| N16 situations / 350–700 | 跟进会话认领、状态、任务、loop 与注入 | 不改 chat 引擎、成员同意逻辑、渠道 | 原 situations 测试；新 module-situations-off 不再认领消息/续轮，对话继续；依赖第 3/5 期、A0 |
| N17 mentions / 350–700 | 分诊/处理/结果与送达登记 | 不改渠道协议、代发授权、身份；triage.ts/handling.ts 的注入调用归 N18，本项不编辑这两个文件 | 原 mentions 测试；新 module-mentions-off 无代答/草稿/新案例，消息由普通入口处理；依赖第 3/5 期 |
| N18 intake / 450–800 | 关注/旁听/案例维护与工具/触发，独占本目录；按 §2.2 的真实调用清单分别加 cases.near 的 task/turn、cases.playbook 的 task/turn 与逐槽 inputs，新 `loops/intake/injection.ts` 逐槽绑定；同提交只替换 `loops/intake/{watch-trial,session,listen-meetings}.ts` 和 `loops/mentions/{triage,handling}.ts` 中的原案例/经验文本调用 | 不关 sources 手动导入、metric 提供方、不改渠道；不从一个案例 ID 的槽推导另一个 ID 的调用集合 | 原 `test/loops/intake/`；新 module-intake-off 停关注/案例维护，材料导入继续；分别验分诊案例过滤、处理/会议 playbook、关注批量与直接 @ 的两段文本和预算；声明/各槽绑定一起加载后 seal 通过，真实入口同基线字节对照，focus 专有 ID 不重复登记；依赖第 5 期/N9 |
| N19 supervise / 350–750 | 简报/周报/长任务跟进独立消费者和工具/运行登记 | 不整体关闭复合 heartbeat；不改编码/研究 | 原 `test/loops/supervise/` 的长任务测试；周报的独立旧测试没查到，新增 weekly-report-module 验证原文本与定时接入；新 module-supervise-off 无长任务/周报，已启用种类维护仍运行；依赖 N13/N14、R2 |
| R3 / 500–800 | 集成 N13–N19，清除其启动、任务、路由、权限、分组与 pull 的旧登记 | 不改上述目录、消息协议、身份或 UI | 原 module-off/ESM 与各目录旧测试；完整有效集合能仅开材料/页面/记忆；依赖 N 项、第 5 期 |

uidesign/mocks 已模块化，不再给一次整目录搬迁交办。L0 负责 `src/loops/uidesign/consumers.ts`、`src/loops/mocks/consumers.ts` 的消费者声明，并在各自 module.ts 中引入，F0/H0 不涉及。两者没有新增 context 种类，J0 不再把这两份消费者放进 coreConsumers；R1 只核对 enabled 集合继续一致。sources/search 整目录不做可关闭模块，本期 B0 只处理边界和子类过滤。

N18/N14 分别拥有后续注入的声明、绑定和原入口替换，原条件、顺序、预算不变。N18 独占 mentions/triage.ts、handling.ts 的案例/经验文本调用，N17 不编辑这两个文件；其余本目录调用见各交办，只替换输出调用，不移业务取数或身份判断。依据：`src/loops/intake/watch-trial.ts` 的 watchExperience/directExperience（173–205）、`session.ts:22`、`listen-meetings.ts:196`、`src/loops/mentions/triage.ts:153–154`、`handling.ts:237`。

N18 是“只改本目录”的一处明确范围例外：mentions 的两个文件只替换注入调用，使用内核绑定端口，不直接引入 intake/injection.ts；这两份文件只归 N18。原参数形状留在调用方或下层边界，不借迁移增加环节间直接依赖。

R3 独占 app/context-code.ts 的绑定加载与 seal，将已验证的后续绑定接入后再 seal。后续声明仍由 app/context-list.ts 组装并唯一登记。N18 从原 task/turn 入口逐项对照，N14 从原 task 入口对照，R3 重跑正式加载回归。repo.lessons 原调用依据：`src/loops/coding/code.ts:463,548,576`、`peer-code.ts:193`、reviewContext（`review/context.ts:146`）、leadTask（`review/review-chain.ts:338`）、runCheck/lookRuling（`branch/code-overlap.ts:113,579`）。

### 3.4 最后一波：网页、预设与启动验收

网页单列 U0，由本机 Codex 6.3 Astra 成批处理；后端交办不编辑 web。网页任务等待有效集合接口，先定字段再实现，不能依赖反复增长的硬编码模块名单。

| 交办 / 预计行数 | 目标、只动文件 | 不动哪些 | 验收、依赖 |
| --- | --- | --- | --- |
| U0 / 450–800 | `web/src/modules`、各模块导航/设置清单、caps 和路由守卫；设置页加入预设选择、差异预览和种类逐项开关（调用 Q0 的 context HTTP 入口） | 不改 src/HTTP schema、身份/权限和模块业务页；不把实现细节写进用户流 | 模块与种类关后无内容导航/业务卡，管理开关仍可恢复种类；逐项保存、核心项禁用、依赖原因与重启提示；直达安全返回、加载状态正确；旧 web 测试，uidesign_lint、演示数据 1440/390 截图与溢出检查；依赖 A0/Q0 的接口；界面交给本机 Codex 6.3 Astra |
| Q0 / 400–750 | `src/app/presets.ts`、`setup.ts` 安装选项、新 CLI/HTTP 预设入口；新 `app/cli-context.ts`、`app/http/context.ts`，在 `cli-main.ts`、`app/http/server.ts` 登记；`kernel/identity/routes.ts` 只加新入口的实例设置权限规则；提供 context enable/disable 和 GET/PUT 种类接口，共用校验/保存函数 | 不改各模块逻辑/网页、密钥和身份策略；不覆盖未列出的设置；不改 A0 的有效集合算法 | 新 preset-config 测试：三套新库、旧库冲突、原值保留、channels 缺省无提示/缺连接有提示，应用不写连接令牌或自动启用渠道；新 context-settings 通过正式 CLI/HTTP 验证单项开关、未知/核心 ID 拒绝、依赖原因、其他种类不变、预设后单独修改、重启一致、权限隔离；原 module-config、设置层级测试；依赖 A0/R3/主体设置定稿、第 5 期渠道清单稳定 |
| Q1 / 300–600 | `kernel/modules/plugins/pack.ts`、对应 manifest schema 与 `docs/v2/plugins.md` 的场景包说明 | 不新增 PluginContext 的实例管理权限、不导出用户/连接/路径/密钥 | 原插件 pack 测试；新 preset-pack 验证声明携带、缺依赖提示、安装不会自动应用、旧包兼容；依赖 Q0/第 4 期插件字段稳定 |
| Z0 / 350–750 | 新 `test/kernel/context-presets.test.ts`、`scripts/restructure/context-acceptance.ts`；只组织已有真实入口和回执，不修改实现 | 不改生产逻辑、不用 mock 查询结果替代真实启动结论、不安装新截图工具 | 三套各建隔离演示库、启动服务、从网页/CLI 原入口问一次并读工具记录/引用；验证无未启用功能运行/导航/配置错误；全开再跑原 check；依赖 Q0/Q1/U0/第 5 期 |

Z0 的演示输入固定为虚构项目、笔记和制度，三套用同一文档问答题，必须实际调用材料/页面/记忆中的可用入口并在回答里给出处。问答 Agent 使用已配置的真实后端；假 ACP 只作链路回归，回执分开写。个人笔记不要求联网或向量，不要求飞书；团队研发和值班只用公共/演示对象，不连真实平台。

留存启动 stdout/stderr、prompt hash 与可读文本、工具调用记录、问答及引用、导航截图和后端/配置版本。产物放修改项的 artifacts 目录，不把真实运行原样提交到公开仓库。检查新库和已有库两种情况：旧库含关闭种类数据、个人配置与旧定时记录，重开后仍在。

### 3.5 热点文件归属和两期交接

同一波内共享文件只归一个交办。N 项产出自己的清单和入口，R 项负责最终加入静态表、撤旧登记及合并检查；N 项不得提前改这张表里的集成文件。2a、2b、2c 是先后交付的小波，不并发编辑共享热点。

| 热点文件 | 第一波归属 | 2a / 2b / 2c 归属 | 与第 3/5 期交接 |
| --- | --- | --- | --- |
| `kernel/modules/manifest.ts` | C0 | A0 只补必要有效集合接口，N 不改 | 不改主体与渠道字段 |
| `kernel/modules/{host,sync,context-registry}.ts` | C0 只拥有 registry，host/sync 不改 | A0 | 数据目录同步维持单入口，避免第 3 期配置范围变化期间切换 |
| `app/{module-list,module-code,agent-tools}.ts` | J0 仅 module-code | R1 / R2 / R3 | 第 5 期渠道登记合入后按现状撤旧路径 |
| `app/{context-list,context-code}.ts` | J0；context-list 引入 moduleList 展平 context/consumers，加核心声明，唯一登记；context-code 先引入 context-list 已登记的声明表，等全部首批声明迁移与绑定交付后加载绑定并调用一次 seal | R1 / R2 迁移已模块化的声明与绑定；R3 同批接入 N18/N14 的后续注入声明/绑定 | host/sync 只读 registry 重算有效集合，保持 kernel→app 基线不增 |
| `src/context/memory/context.ts`、`src/context/sources/context.ts`、`src/context/metrics/context.ts`、`src/context/work/context.ts`、`src/context/items/context.ts`、`src/context/skills/context.ts`、`src/kernel/agent/prompt/context.ts`、`src/loops/intake/context.ts`、`src/loops/coding/context.ts` | F0/S0/H0 已有产物交付后全部移交 J0，其他同波交办不编辑；若拆 Jm，这九份文件全部归 Jm，J0 只集成 | context 的各 N 项接管所属声明；intake/coding 后续注入分别归 N18/N14 | 只改声明形状/集合，不搬业务；迁移全部完成再由 J0 正式加载，严格 seal |
| `test/context/declarations/{facts,state,guides}.test.ts`、新 `test/kernel/modules/context-loading.test.ts` | 三个声明测试在分支交付后由 J0 迁移注入契约断言，loading 归 J0；若拆 Jm，三个声明测试全归 Jm，loading 仍归 J0 | 各 N 项扩展自己声明的开关测试，集成回归归 R1/R2/R3 | 业务测试断言保持原样；声明迁移与首批清单比对归 J0（拆 Jm 时全部归 Jm），完整真实集合加载、正式入口与 seal 成功归 J0；无并行共享所有权 |
| `loops/{uidesign,mocks}/consumers.ts`、各自 `module.ts` 的 consumers 字段 | L0 独占声明形状；J0 不编辑，只展平 manifest 并测 registry 恰好各一次 | R1 只核对已有启用集合，无整目录搬迁 | 不列入 coreConsumers，不在 syncModules 二次登记 |
| `main.ts`、`kernel/agent/jobs.ts` | 不改 | R1 / R2 / R3 | 第 3 期创建运行归属、第 5 期启动/渠道迁移热点；集成项排在对应期已过检提交后 |
| `core/config.ts`、`kernel/config/{knowledge,work,agent}.ts`、设置分区 | 不改 | R1 / R2 / R3；A0 新开关只用新 schema 文件，由 R2 接入 | 第 3 期 setting-levels 归属它，不借种类关闭改变个人/空间/实例覆盖规则 |
| `kernel/identity/{routes,capabilities}.ts`、HTTP 组装入口 | 不改 | R1 / R2 / R3 | 第 3 期决定权/资源权限优先；N 只把原规则做成清单贡献，接管时逐条核对 |
| `agent/role-catalog.ts`、`runs/{handlers,scheduler}.ts` | E0 | R1 / R2 / R3 只撤核心旧声明，复用 adopts | 旧名字不能批量改，创建运行身份仍归主体期 |
| `agent/prompt/instruction-sections.ts` | D0 | 不改 | 只统一条件解析，不改变主体或渠道场景输入 |
| `context/{work,sources,items}/injection.ts`、`context/metrics/focus-injection.ts`、`loops/intake/focus-injection.ts`、`kernel/agent/session/turn-focus.ts` | W0 独占组合、子段绑定与取数适配；声明交付后由 J0（或 Jm）迁移，W0 不编辑声明；J0 只加载 W0 的绑定实现 | R2/R3 按已确认快照接入，不另搬 focus 到 work | sessions 归 P0，W0 不编辑；items 不依赖 loops，主体/渠道变动后重采焦点基准 |
| `agents/tool-help.ts`、`kernel/peers/pull-data.ts` | 不改 | R1 / R2 / R3 | 分组/权限名称和拉取项保留，不改数据 |
| `agent/run/{prepare,runner,lessons}.ts`、`agent/session/{sessions,recall}.ts` | M0 只可补 lessons 的输入/结果类型导出，保留实现；其余 P0 构造 payload 和切入口 | R2 只给已迁边界有效集合，不再改拼接模板 | 主体期直接重叠，排到其入口稳定后；P0 不调整三个人、账号与空间，回放查询端口另开交办 |
| `test/kernel/agent/context-prompt-equivalence.test.ts` 及同目录 fixtures | G0 独占生成函数与初始回执；G0 完成后 P0 只重采 fixtures | 不改 | P0 在第 3/5 期合入后的同一基线取旧输出，再比新输出 |
| `agent/prompt/specs.ts`、新 `agent/prompt/injection.ts` | K0 独占必要纯技能/档案目录格式导出和 agents.index 绑定；档案加载/归属不动 | N8 只改已独立技能实现，剩余旧登记 R2 | 主体个人技能/私有档案权限、提议期 profile 适配稳定后切换 |
| `context/work/{work-state,work-state-job}.ts`、`sources/{profiles,run-context}.ts` | 声明/renderer 用新文件，原实现不动 | N11 拥有原近况；sources 的人物身份实现不在 B0 范围 | 固定个人页、成员画像访问、身份映射归第 3/5 期，不同时重写 |
| `context/search/`、`app/tools/search.ts` | F0 只新增 context.ts 声明，原边界不动 | 2b 由 B0 独占候选读取/scan/显式 ID 与工具边界；R2 只在自己的登记文件接入 | 不改变渠道或主体权限，先过滤种类再沿用原权限 |
| `context/sources/{store,work}.ts`、`context/sources/tools/{resolve,files,catalog}.ts` | 不改 | 2b 由 B0 独占读/写/分类边界，N6–N12/R2 不编辑 | 第 3/5 期完成材料/身份边界后再接种类过滤，不动人物映射 |
| `loops/intake/injection.ts`、`loops/coding/injection.ts` | 不加载后续旧段绑定；H0 的 context.ts 改写归上面的 J0/Jm 独占行；cases.focus 子段另归 W0 | 2c：N18/N14 各自独占后续声明/绑定与原调用点替换，R3 独占 app 加载；N14 只接 task，不重做 focus | 原调用点涉及其他环节时在交办中逐项列出、只替换注入调用；先等第 3/5 期稳定 |
| `loops/mentions/{triage,handling}.ts` | 不改，P0 保留其旧案例/经验注入 | 2c：N18 独占注入调用替换；N17/R3 不编辑这两个文件 | 等第 3/5 期稳定；只换文本调用，权限与代发条件原样保留 |
| `loops/flows` 与 `loops/coding` 交接文件 | 不改 | X0 在 N 项前，N13/N14 不再重做 X0 | 不动第 3 期 FlowActor 和运行主体；渠道发送交第 5 期 |
| `web/`、预设入口 | 不改 | 不改 | 第三波 U0 独占网页逐项开关，Q0 独占预设、`app/cli-context.ts`、`app/http/context.ts` 和 `cli-main.ts`、`app/http/server.ts` 的新增登记，以及 `kernel/identity/routes.ts` 的新入口规则；有效集合字段冻结后再画界面 |
| `kernel/identity/decisions.ts`、`kernel/asks/recipients.ts`、`kernel/config/setting-levels.ts` | 全部不改 | 全部不改 | 由第 3 期独占；本期只消费它们的结果 |

场景 A 分两份回执：第 5 期负责“飞书模块关着，网页/Telegram 能收发与回答，启动不读飞书配置”；第 6 期负责“只有材料/页面/记忆参加问答、维护与内容导航”。共同集成点是 main 启动、prepare 工具/提示词和网页启用集合接口。两期各过检再合起来跑一次 Z0，不能拿只关闭 lark.enabled 的结果结算场景 A。

第 4 期的共享接缝是技能晋升、profile_proposals、口径/页面/记忆的晋升通路。本期只声明已实现的 promotion，不改 proposals 表和采纳权限；N8/N12/Q1 等它的接口稳定再接。正在进行的其他业务分支无需 cherry-pick，本文只按当前源码准备交办。

## 4. 没确认的地方与方案调整

### 4.1 没确认的地方

| 待确认 | 已查到什么、还差什么 | 推荐处理 |
| --- | --- | --- |
| 三套的真实启动日志/页面/问答 | 已查 boot、注入、工具、任务与网页清单；本交办未启动、未跑测试 | 留 Z0 执行并给真实回执；不在设计稿写“启动通过” |
| 第 3 期最终设置和私有 context 范围 | 当前 setting-levels 已覆盖部分个人/空间/实例设置，workState 仍固定页；管理员读他人个人空间的最终配置键未确认 | 等主体期定稿再填团队预设具体键；P0/N8/N11/N12 后置 |
| 第 5 期平台身份与消息接口 | 人物识别仍用渠道记录，main 有飞书启动/维护直连；渠道草案在另一交办 | 以其已确认接口替换，不在本稿杜撰通用 person/chat 结构；N15–N18 与 Z0 后置 |
| 动态调用的全量读写覆盖 | 角色工具与直接调用已盘点；静态分析无法证明运行时拼接的属性和 SQL 全部覆盖 | V0 出歧义清单，逐点追真实入口；未覆盖处不能自动补“全部种类” |
| 模块迁移的准确行数 | 每项已点名接缝与旧测试；研究/编码/流程跨引用、复合 heartbeat 最易超预算 | 开工先量改动；超过 800 行先抽公共端口，后给该目录模块交办，不混一次提交 |
| 回放关闭后的历史渲染 | 数据/Git/引用保留可确认；停用类型在历史运行页的现有展示是否够用未确认 | U0 定“关闭”提示与恢复操作；不授予额外读权限 |

### 4.2 restructure.md 中需要改的判断

| 原方案 | 本稿的调整和依据 |
| --- | --- |
| 5.2 口径“页面版本”、零散在 wiki 等 | 实际是 `context/metrics/definitions.ts` 管 sources.kind=work 的口径文件，重写/Git；保留工作文件存储，不新建口径表 |
| 5.2 人物“提议后改” | 共享 profile_facts 经 update_profile 确定性检查后写入，个人卡经 write_page；要分别声明，不能套 profile_proposals |
| 5.2 工作线在 items/agents，排查案例/经验都“追加” | 线状态覆盖 items.now，案例页/样本/playbook 多种版本；repo_lessons 编辑更新、合并证据。按实际版本声明 |
| 5.3 的环节读写表较粗 | 原表对话助手的写入只列记忆、事项、待决问题，编码与评审只列事项时间线、仓库经验（`docs/v2/restructure.md:169–181`）。实际还涉及工作文件、档案/技能、流程，以及编码的需求/测试/任务结果；后台无工具角色仍由宿主存结果。实际读写用 1.4 替换 |
| 5.3 注入规则写在环节清单里 | 本稿把 read.injections 放在种类提供方：旧取数、文本格式与预算由提供方一起维护，见 2.2 的迁移表及 `src/kernel/agent/run/prepare.ts` 的 `prepareRun`。消费者侧的差异用运行种类、角色 predicate、工具和场景条件表达；L0 只声明读写与必需关系，C0/F0/S0/H0 不在消费者清单再放一份注入规则 |
| context 可逐种类关闭 | 材料/检索与执行审批先保留；共享表子类还要前置过滤/写入拒绝。直接撤工具达不到这个目标 |
| 注入只在运行开头，预算按环节统一分 | system 与每轮 message 分两条，focus 等有共享预算；第一波保留旧预算/文本，声明覆盖两层，不重新分配 |
| 预设在场景包上加模块开关 | 场景包不带实例设置，安装无代码插件不应自动改全库；预设是显式应用的模板，内容包只带引用/依赖提示 |
| 最早一批专项都容易关 | 学习/洞察最易；研究/方案/回放仍要先处理流程、编码与效果采纳接缝，X0/E0 必须先过。不能只给它们加 module.ts 就宣布独立 |
| 第 6 期只有预设算行为变化 | 关闭种类时的检索/写入拒绝、必需消费者停用、旧卡失效和历史提示都是新增行为，必须单列验收；全开保持原样 |

### 4.3 建议先定的选择

| 选择 | 推荐项 | 另一项的影响 |
| --- | --- | --- |
| 种类与模块的关系 | 模块可提供多种类；种类声明进清单，暂未模块化的由组装层接入 | 一种类一个模块会拆 shared sources/items/wiki，需额外事务与分类协调 |
| 开关怎么存 | context.disabled 与 modules.disabled 共用启动快照，重启生效 | 只用 modules.disabled 很难独立关口径、工作线等共享存储子类；热切换还要撤路由与清会话 |
| 最小核心 | 材料、全文检索、身份、运行、执行审批先不可整体关 | 全部可关会增加引用/问答/审批的第二套空实现，超出本期目标 |
| 第一波预算与兼容 | 保留字符/条数、旧排序和文本；system/message 字节对照 | 改 token 配额或统一截断会改变全开回答上下文，难归因到结构改动 |
| 旧登记名称 | adopts 接管旧角色、运行、定时名，数据不迁 | 统一前缀改名会影响历史运行、角色副本、AI 设置与定时记录 |
| 预设应用 | 新装显式选，旧库先看差异；应用后可逐项改，包安装不自动应用 | 随升级自动追模板会重新打开用户关过的后台，丢失个人取舍 |
| 逐项修改入口 | Q0 提供 context enable/disable 与 HTTP，U0 提供设置页开关；不应用预设也能修改，重启生效 | 只允许重新应用预设会让共享存储子类难以单独调整，并覆盖更多设置 |

上述选择以推荐项编排了计划，评审时可以直接据此拆交办。
