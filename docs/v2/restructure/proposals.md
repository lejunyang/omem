# 第 4 期：提议与晋升的接缝、契约草案和拆分计划

推荐先统一记录形状和决定入口，旧记录继续写原表。技能先验证这份契约，再新增记忆、Wiki、口径和材料的晋升。进化页可以承接统一列表，但需要补成员可见性和领域预览。

代码依据为 2026-12-13 的 `docs/restructure-proposals`，起点 `6cf32fab8bf640368cc259086eac40a52a495bc6`。下文路径均为当前目录，行号为大致位置，函数名用于再次定位。计划里的新文件与新接口是草案，不能当作已经实现。

## 1. 现状

### 1.1 “七套”的实际边界

`restructure.md` §1.5 的六张表加个人技能，需要修正三处：`profile_proposals` 就是 Agent 档案提议；个人技能分享复用这张表；命令故障的插件改动提议已退役。人物画像使用 `profile_facts`。AI 规则又是一套基于运行和提问的流程。

| 对象 | 当前记录与职责 | 出处 |
| --- | --- | --- |
| 档案、角色、团队技能改动 | `profile_proposals` 的 `prompt/skill/settings` | `src/kernel/proposals/proposals.ts` · `proposalContent/createProposal` · 29–91；`src/kernel/db/migrations/0001-0025.ts` · 建表 · 523–539 |
| 个人技能分享 | 同表的 `share`；分享复核另存 `asks` | `src/context/skills/skill-share.ts` · `proposeShare` · 25–57；`src/kernel/proposals/share-review.ts` · `requestShareReview` · 75–90 |
| 用量晋升提示 | `kv` 统计、去重通知；没有待采纳记录 | `src/context/skills/skill-promote.ts` · `notePersonalSkillRead/promoteTick` · 32–46、214–228 |
| 事项进展 | `item_update_proposals` | `src/context/items/changes/update-proposals.ts` · `submitItemUpdate` · 60–72 |
| 人物、群画像 | `profile_facts`，直接写事实和修订链 | `src/context/sources/profiles.ts` · `writeProfileFact/retractProfileFact` · 314–380；`src/loops/flows/tools/findings.ts` · `update_profile` · 150–185 |
| Mock / 设计规范 | `mock_proposals` / `uidesign_spec_proposals` | `src/loops/mocks/proposals.ts` · `proposeMockChange` · 111–131；`src/loops/uidesign/spec-proposals.ts` · `proposeSpecChange` · 216–230 |
| 沉淀提名 | `distill_nominations`，负责排写作和记录成果 | `src/context/wiki/distill/nominations.ts` · `nominate/settleNominations` · 198–289、335 起 |
| 命令故障提议 | `command_trouble_proposals` 留历史；没有现行写入方 | `src/loops/improve/command-learning.ts` · `learnedExamples/cancelPluginChangeAsks` · 292–322；`src/kernel/db/migrations/0223-0279.ts` · 建表 · 160–164 |
| AI 规则 | `runs.input/output`、`asks.context`，确认后改配置文件 | `src/kernel/agent/prompt/ai-policy-proposal.ts` · `startPolicyDraft/submitPolicyDraft` · 53–59、260–276 |

### 1.2 档案和角色改动

| 项 | 当前实现 |
| --- | --- |
| **提的人与内容** | 复盘、对话等 Agent 经 `propose_profile_change`；团队技能的成员编辑经 `save_skill(scope=team)`。记录 target、kind、title、完整正文或工具/技能增减、reason、run。没有通用 proposer 列，成员来源藏在技能 body.from。 |
| **校验与状态** | `proposalContent` 校验内容；target 必须存在；按取舍阻止相同建议。状态 `pending/applied/rejected/expired`；新版替代用 `resolved_by=revised/superseded` 表达。prompt/settings 没有提交时旧值 guard，详情对照的是当前正文。 |
| **谁采纳** | 非 share 的 `createProposal` 仍以固定安装者账号检查取舍；管理接口要求 `agents.manage`。`applyProposal` 对非 share 没有调用 `decisionMakers`。Agent 提 skill 且有运行时通常直接生效；用户改过的技能留下待确认记录。 |
| **落点与通知** | 改 `_agents`、`_roles`、`_skills` 和档案挂载。自动技能改动走 `noteBehavior` 通知；成员的团队技能改动通知安装者，决定后通知成员。 |
| **入口与撤销** | 进化页、Agent 的学习页；`/api/profile-proposals/:id/apply\|reject`、`/api/evolution`、`read_change/revise_proposal`。自动技能改动有 7 天行为撤回；普通人工采纳没有通用 undo。14 天过期，提前 2 天提醒；已有回放获益的技能有保留条件。 |

依据：`src/kernel/proposals/proposals.ts` · `createProposal/applyProposal/applyProposalContent/rejectProposal` · 59–193，`applyReviewSkill/reviewChangeUndone/expireProposals` · 206–277、406–450；`src/loops/improve/tools/proposals.ts` · `registerProfileChangeTools` · 7–85；`src/app/tools/skills.ts` · `save_skill` · 90–105；`src/app/http/agents.ts` · `registerAgentSpecRoutes` · 135–147；`src/kernel/identity/routes.ts` · `ROUTE_RULES` · 275–290。

**归层判断**：这个文件的主体应归 `context/profiles` 和 `context/skills`。复盘自动生效、旧草稿接管和行为撤回归 `loops/improve`。内核留下通用记录、注册与决定流程。现在它从 kernel 引入 skills、items 的取舍和 improve，已经逆向；`share-review.ts` 的技能引用校验也应归 skills。依据：`proposals.ts` · import · 6–18；`scripts/structure-layers.ts` · `placeOf/allowed` · 140–168。搬迁后旧导出只做兼容转出也会留下逆向依赖，因此计划改调用方导入，不留下内核转出领域实现。

### 1.3 分享复核与技能晋升

| 项 | 当前实现 |
| --- | --- |
| **提议内容** | 个人技能主人从网页 `/api/my/skills/:name/share` 或自己对话的 `share_skill` 提交。body 包含 from/source/name/to、团队版正文、Markdown 附件、note、sourceVersion。旧值校验涵盖原文件及全部附件。 |
| **复核记录** | `asks.context` 保存 handler=`skill-share`、shareProposal、shareVersion、answerPolicy。卡展示确认的团队版全文，不展示个人原稿和私人运行。它是同一份提议的审批凭据，不是第二份改动记录。 |
| **谁能采纳** | 空间用 `Decision(space.manage)`，全库用 `Decision(agents.manage)`。`decisionMakers` 优先空间及父项目管理者。回答要求原名单与当前权限的交集。直接管理接口还要求 `agents.manage`，只有空间管理权的人主要走 ask。 |
| **采纳时** | 再查目标、引用、个人技能能力、sourceVersion、团队同名冲突。写 `_skills`，空间落点更新 `spaces.settings.skills`，删除个人副本。有 `agents.manage` 且在目标决定名单里的提议人可直接发布，无提议 id。 |
| **状态与通知** | 同 `profile_proposals`。通知全部答题人，采纳/拒绝通知提议人；过期提醒只发仍有权的原收件人。重提会关闭旧 ask；页面操作会关闭未答 ask。 |
| **撤销与空间到全库** | 没有分享采纳的限期恢复个人副本操作。`takeBackSkill` 是独立的全库技能收回个人流程，有挂载等限制。空间技能与全库技能都存 `_skills`，差异是挂载；没有单独的“空间技能提给全库”提议。 |

依据：`src/context/skills/skill-share.ts` · `proposeShare` · 25–57；`src/kernel/proposals/share-review.ts` · `checkShare/requestShareReview/authorizeShare` · 16–41、75–100；`src/kernel/proposals/proposals.ts` · `applyProposalContent` · 137–150；`src/context/skills/personal-skills.ts` · `personalSkillVersion/takeBackSkill` · 129–135、末段；`docs/v2/context/personal-skills.md` §5、§9。

### 1.4 宿主发现该晋升的技能

| 项 | 当前实现 |
| --- | --- |
| **存放与来源** | `kv` 的 `personal-skill-use:<user>/<name>` 记 60 天用量、最近运行和时间；另一些 key 防重复通知。没有提议状态或改动内容。 |
| **发现方式** | 个人技能近期读得多；不同人的技能说明相近；和能读到的团队技能相近。无向量时只有用量提示。 |
| **通知与采纳** | 用得多和团队相近发给技能主人；多人相近发安装者。每轮最多 10 条。用户之后主动分享才进入 1.3；宿主不直接生成团队版，也不执行采纳。 |
| **界面与撤销** | 我的技能、成员统计；`GET /api/skills/personal-stats`。没有提议工具、采纳接口或 undo。 |

依据：`src/context/skills/skill-promote.ts` · `promoteHints/noticeOf/promoteTick` · 139–228；`src/context/skills/http/personal.ts` · `registerPersonalSkillRoutes` · 45–54。文档 §6 的提醒措辞还偏向安装者，分享的实际决定路由已更新。

### 1.5 事项更新提议

| 项 | 当前实现 |
| --- | --- |
| **谁提与内容** | 能读本人所属事项、当前空间可写的运行经 `propose_item_update`，或 `record_findings` 的进展路由。表记 item/user/from_space/run/note/source_refs/created_at；相同事项、正文、引用去重。 |
| **校验与状态** | 提交校验事项归属、可发现空间、引用。固定安装者的未关闭事项立即并入 timeline，关闭或消失则 reject；成员保持 pending。状态用 `pending/apply/reject`，没有内容旧值 guard。 |
| **决定与落点** | `resolve_item_proposal` 要提议 user 与当前 user 相同，目标事项可写、两边在范围内，采纳再验引用；写 `item_events`、合并事项 source_refs。没有 `decisionMakers`，空间管理者不能凭管理权替另一位成员决定。 |
| **通知、界面、撤销** | 发 changed 事件，没有单独的提议通知与专用 HTTP 列表；用 `list_item_proposals/resolve_item_proposal`。错误关联经 `repair_item_association` 修复并留审计，它不等于通用 undo。 |

依据：`src/context/items/changes/update-proposals.ts` · `settleItemUpdate/submitItemUpdate` · 26–72；`src/context/items/tools/proposals.ts` · `routeItemProgress/registerItemProposalTools` · 23–113、116 起。这里是追加进展，统一接入时保留自动并入规则。

### 1.6 人物画像与 profile_proposals 的区别

| 项 | 当前实现 |
| --- | --- |
| **存哪、谁写** | `profile_facts`；`update_profile` 的人或 Agent 写入。subject 是人/群，aspect、topic、text、refs、item、revises、reason；身份标准化和全部引用可见性由 sources 处理。 |
| **修订、权限与状态** | 同方面新说法需 revises；修订前读取引用。直接写新事实并使旧事实 superseded；retract 记录误判。读取按全部引用可见，写入按来源与 Writer 权限。没有待采纳状态和决定权路由。 |
| **落点与界面** | 画像组件读事实；人物卡是 Wiki 页面，另外维护私人交流偏好。写入会登记引用锚；没有“采纳画像”的通知、接口或限期撤销。修订/撤回可纠正事实。 |

依据：`src/context/sources/profiles.ts` · `writeProfileFact/retractProfileFact/profileFacts` · 314–380、413–425；`src/loops/flows/tools/findings.ts` · `update_profile/read_profile` · 150–200；`web/src/modules/profiles/components/PersonProfile.vue`、`ProfileFactRow.vue`。第 4 期先不把直接写画像改成审批，否则会改变现有采集行为。

### 1.7 Mock 与设计规范

沿用 [measure.md](measure.md) §3.3–3.4 的判断：两者都保存改动、依据、旧值 guard，再写各自目标。新增的对照是权限、归属、通知与撤销。

| 项 | Mock | 设计规范 |
| --- | --- | --- |
| **记录、提的人** | `mock_proposals`；Agent 工具，记录 set/space/revision/changes/guards/result/run/conversation。没有 created_by/decided_by 列 | `uidesign_spec_proposals`；Agent 工具，也有检查结果提例外的入口。记录 spec/file/target/change/reason/evidence/guard、创建者、决定者、commit |
| **采纳校验** | 当前 revision 不同但触及条目 guard 没变，可把操作套到新版；同目标改过、集删除则 409 | `nextFile` 再算 guard；目标改过则 409。追加 override/exception 的 guard 是 null，不应误写成全文件冲突检查 |
| **状态与权限** | `pending/accepted/rejected`；工具需 `sources.edit`，HTTP 决定需该空间 `sources.edit` | 同状态；提议工具需能读空间，HTTP 决定要可见规范、可读提议空间及 `uidesign.spec.edit` |
| **决定权** | 没有 `decisionMakers`，按领域能力直接授权 | 没有 `decisionMakers`，专用全局能力，不要求空间管理者 |
| **落点、通知** | `mock_sets/mock_set_revisions`，发布集、发 `mock-proposal` changed；对话刷新，没有提议人收件路由 | `_specs` 下文件与 Git commit，发 `uidesign-spec-proposal` changed；没有单独的采纳通知 |
| **界面、接口** | 浏览器 Mock 集/对话；`/api/mocks/:id/proposals` 预览，`…/:pid/accept\|reject`；`propose_mock_change` | 规范页提议 tab；`/api/uidesign/specs/:name/proposals`，`…/:pid/accept\|reject`；`uidesign_spec_propose` |
| **撤销** | 有集级 `/revert`，不是提议级 undo | 文件 Git 历史；没有提议级 undo API |

依据：`src/loops/mocks/proposals.ts` · `applyChanges/proposeMockChange/decideProposal` · 39–98、111–131、165–197；`src/loops/mocks/module.ts` · routes/pull · 17–53；`src/loops/mocks/http.ts` · `registerMockRoutes` · 46–55；`src/loops/uidesign/spec-proposals.ts` · `nextFile/proposeSpecChange/decideSpecProposal` · 93–165、216–230、256–272；`src/loops/uidesign/module/http.ts` · rules · 62–64；`src/loops/uidesign/http/spec.ts` · `registerUiDesignSpecRoutes` · 86–105。

### 1.8 沉淀提名

| 项 | 当前实现 |
| --- | --- |
| **存哪、谁提** | `distill_nominations`。日常运行、回扫、事项收尾、线索核查经 `nominate_distill`；宿主采集/旧查询也可留线索。带 kind、conclusion、why、detail、target、refs、origin、by/run、来源空间与目标空间、成果和批次。 |
| **校验与状态** | target 校验存在、类型与范围；数据对象查重；扩大个人或私聊材料读者范围时置 `owner`。状态 `pending/written/merged/rejected/owner`；没有目标内容版本 guard。 |
| **谁采纳** | 普通 pending 由写作角色处理，不是人审批。`owner` 可从数据页改为 pending 或 rejected，HTTP 仍是安装者入口；没有 `decisionMakers`。`settle_nominations` 只准本批写作运行交成果。 |
| **写入、通知与界面** | 案例/知识进 Wiki，经验进记忆，查法进技能，数据口径进 work 材料。页面/记忆走原复核；数据页显示提名，`/api/distill/nominations`、`POST …/:id`；无逐提名人工采纳通知和统一 undo。 |

依据：`src/context/wiki/distill/nominations.ts` · `widens/checkTarget/nominate/settleNominations` · 91–102、139–174、198–289、335 起；`src/context/wiki/tools/pages.ts` · `settle_nominations` · 138–158；`src/context/metrics/http.ts` · `registerMetricRoutes` · 115–140；`src/kernel/identity/routes.ts` · `/api/distill/*` 规则。提名先适配为“写作中/待决定”的工作流，不能把 pending 全改成等人点采纳。

### 1.9 命令故障与 AI 规则

| 项 | 命令故障旧提议 | AI 规则 |
| --- | --- | --- |
| **记录与内容** | 表保留 plugin、ask/run、examples、repo、state、时间；`learnedExamples` 读历史的 asked/running/declined/text | 起草 run 保存原话、规则/分组 revision；ask 保存 draft、revision、选项 |
| **来源与状态** | 现行故障报告学习识别例子，旧“改插件代码”提议不再创建；启动撤旧 ask | 有编辑 AI 设置权限的人传 text；ai-policy-writer 传 draft。起草中由 run 表达，待确认/已处理由 asks 表达 |
| **决定与旧值** | 没有现行采纳方或旧值校验；读/删例子仍是安装者接口 | `settings.ai.edit(ownerId)` 已走 `decisionMakers`；发起人本人确认。规则及分组 hash 变化则 409 |
| **写到哪、通知** | 当前写 `learned_command_troubles`，直接参与识别，不改插件代码；历史提议只展示 | 确认后写实例配置 `agents.policy`，记原话和 audit；预览 ask 发给发起人 |
| **入口与撤销** | `/api/command-troubles/learned`、插件的学到例子视图；删例子留 disabled 墓碑；没有旧提议 undo | `propose_ai_policy`、设置预览卡及 asks API；可“改一下/不改”，没有采纳后 undo |

依据：`src/loops/improve/command-learning.ts` · `learnedExamples/deleteExample/cancelPluginChangeAsks` · 292–322；`src/kernel/agent/agent-accounts-http.ts` · `registerAgentAccountRoutes` · 41–47；`src/kernel/agent/prompt/ai-policy-proposal.ts` · `checkEditor/startPolicyDraft/checkRevision/submitPolicyDraft` · 42–77、260–319。AI 规则确认写的是实例配置，决定人却用有权发起人，不是个人规则存储；适配时保留这个事实。

### 1.10 进化页并了什么

| source 前缀 | 读取位置 | 决定与边界 |
| --- | --- | --- |
| `change:` | asks 里的行为变化，`recentChanges` | 技能、档案、规则、关注、工作手册、分组的变化；通过原 ask 撤回 |
| `proposal:` | `profile_proposals` | 档案提议和 share；复盘已直接生效的 skill 避免与 change 重复列 |
| `lesson:` | `repo_lessons` | 仓库约定，采纳/拒绝开关 |
| `replay:` | `replay_effects` | 夜间回放自动启用技能的历史，无采纳动作 |
| `reply-level:` | `audit_events` | 代回复档位升降，无采纳动作 |
| `notify-rule:` | 免提醒规则 | 可删除规则来撤回 |
| `search-miss:` | `distill_leads` 的检索核查 | 已核查的学习记录，无行为撤回 |

每路转成 `EvolutionEntry`，按时间合并，返回 pending/applied/undone 数量；详情带 diff、运行与回放。`evolution-follow` 另连“接着改”的链。没有并入事项提议、Mock、规范、普通沉淀提名、命令旧提议、AI 规则 ask，也没有把用量提示当提议。

**当前权限**：`/api/evolution` 三个接口都是安装者专用；share 的 actions 仍用该固定用户计算。空间管理者能从 ask 决定技能，尚不能从这份列表完整处理。出处：`src/loops/improve/evolution.ts` · `SOURCES/listEvolution/evolutionDetail/actOnEvolution` · 217–297，`proposals` · 113–133；`src/app/http/agents.ts` · 135–147；`src/kernel/identity/routes.ts` · 255；`web/src/modules/improve/views/Evolution.vue`、`components/EvolutionFeed.vue`。

### 1.11 工具全表与交结果的边界

当前内置定义有 12 个以 `propose_` 开头的名字；规范工具另叫 `uidesign_spec_propose`。`share_skill/nominate_distill` 语义上也会提交候选。下表的角色是仓库声明与 handler 限制；用户自定义档案和每次运行追加工具可改变授予结果，还要经过能力检查。

| 工具 | 参数最小摘要 | 对应记录；可用角色 | 定义出处 |
| --- | --- | --- | --- |
| `propose_profile_change` | target、kind、title、reason；prompt/skill/settings；change_effect/change_reason | 档案提议；coach 显式有，主助手显式排除 | `src/loops/improve/tools/proposals.ts` · `registerProfileChangeTools` · 9–41 |
| `propose_item_update` | item_id、note、source_refs | 事项提议；track 组，主助手排除；无内置角色显式授予 | `src/context/items/tools/proposals.ts` · `registerProposeItemUpdateTool` · 32–51 |
| `propose_mock_change` | setId?/space?/baseRevision?、changes[]；每项 kind/from/reason 及领域 value | Mock；mock 组，主助手可授予 | `src/loops/mocks/tools/sets.ts` · 定义 · 33–41；`proposals.ts` · `proposalInput` · 15–35 |
| `propose_ai_policy` | text 或 draft；draft 的 changes(class/use/deny/order/strict)、prefer/unmatched | AI 规则；主助手转 text，ai-policy-writer 只交 draft | `src/app/tools/ai-policy.ts` · `registerAiPolicyTools` · 10–24；`src/kernel/agent/prompt/ai-policy-proposal.ts` · `proposalArgs` · 21–36 |
| `propose_archive_rule` | name、description、enabled、target、conditions | run.output.rule 草稿；只准 archive-rule-writer，有 run | `src/context/sources/tools/archive.ts` · `registerArchiveTools` · 83–94；`intake/archive.ts` · `archiveRuleSchema` · 47 |
| `propose_knowledge_mapping` | kb、action；space/new_space?、priority、level、reason | 知识库归属候选；只准 kb-scout 的所交知识库 | `src/adapters/channels/lark/tools/knowledge.ts` · `registerLarkKnowledgeTools` · 44–74 |
| `propose_operation_rule` | recording_id+request_id，或 method+host+path；body?/action/approver/title | 操作规则 ask；remote 组主助手，handler 限安装者运行 | `src/adapters/remote/tools/browser.ts` · 定义 · 78–86；`operation-rule.ts` · `proposalSchema` · 13–25 |
| `propose_probe` | name/description、match?、runtime/code/why、timeout_sec?/direct? | 预查 ask；wake 组主助手，限安装者运行 | `src/loops/rules/tools/manage.ts` · `registerProposeProbeTool` · 77–103 |
| `propose_situation` | name/note/recognize、item_id、steps[3–6]、until、gist | 持续跟进教学 ask；wake 组，handler 只准事项收尾来源 | `src/loops/situations/tools/manage.ts` · 定义 · 48–50；`tools.ts` · `proposeSituationArgs/proposeFromSettle` · 30–31、115 起 |
| `propose_repo_lesson` | space、text、pattern?/paths?/findings?/note? | repo_lessons；coach、review-lead；主助手 coding 组可授予 | `src/loops/coding/tools/workspace.ts` · 定义 · 242–255 |
| `propose_directions` | item、note?、directions[0–3]：goal/approach/acceptance、env?/thirdParty?/estimate?、trials(object/check/features?) | 研究阶段交结果；主助手排除，研究运行追加 | `src/app/tools/studies.ts` · `registerStudyTools` · 17–23；`src/loops/studies/schema.ts` · `proposalSchema` · 10–13 |
| `propose_lines` | lines（线名、why/goal、事项/群/文档） | 工作线交结果并直接归并；只准 work-state、固定用户、有 run | `src/context/items/tools/lines.ts` · 定义 · 70–76；`src/context/items/work/line-schemas.ts` · `proposeSchema` · 50–60 |
| `uidesign_spec_propose` | space?/spec?、change(kind、reason、evidence?、path/value 等) | 规范提议；uidesign 组，主助手可授予 | `src/loops/uidesign/tools/spec.ts` · 定义 · 49–55；`spec-proposals.ts` · `specProposalInput` · 28–53 |
| `share_skill` | name、to、new_name?/description?/body?、note | 技能 share；skills 组；自己的对话，能力与个人范围再查 | `src/context/skills/tools/library.ts` · `registerShareSkillTool` |
| `nominate_distill` | kind/conclusion、detail、why?/space?/refs?/target?/object?/leads?/task?/item? | 沉淀提名；outcome-reviewer、各 scout 和日常 distill 组运行 | `src/loops/rules/tools/wiki.ts` · `registerNominateDistillTool` · 12–56 |

角色与分组依据：`src/agents/tool-help.ts` · `ROLE_TOOLS/TOOL_GROUPS` · 36、64–95；`src/loops/chat/roles/assistant.md` · tools · 4；各角色文件的 tools 行。`propose_directions/propose_lines` 按实际职责留在交结果通路；其他归档/操作规则等候选也不是本文七类存储，后续可加适配，不因名字一并迁移。

| 交结果工具 | 定义位置与职责 |
| --- | --- |
| `submit_review/submit_change_points/submit_design` | `src/app/tools/coding/{review,design}.ts` · 注册函数 · 10、81、31；评审/方案版本 |
| `submit_brief` | `src/loops/coding/tools/tasks.ts` · `registerSubmitBriefTool` · 55；编码前简报 |
| `submit_plan/submit_level_check/submit_page_check` | `src/context/wiki/tools/plan.ts` · 注册函数 · 11、63、84；Wiki 计划与核对 |
| `submit_line_state/submit_item_step/submit_flow_reconcile` | `src/context/items/tools/lines.ts:11`、`src/loops/flows/tools/objects.ts:60`、`src/app/tools/flows.ts:80`；流程/工作线回执 |
| `submit_playbook/submit_tab_plan` | `src/app/tools/playbook.ts:7`、`src/adapters/remote/browser/browser-tabs-plan.ts:58`；手册与标签页方案回执 |
| `settle_items/settle_leads/settle_nominations/settle_wiki_question` | `src/context/items/tools/manage.ts:26`、`src/context/wiki/tools/pages.ts:119/138/256`；批次或页面结论 |
| `settle_code_task/settle_design` | `src/app/tools/coding/tasks.ts:266`、`src/loops/designs/tools/read.ts:56`；交办/方案的处置 |

这些名字保持角色交结果语义，统一提议工具不接管它们的 schema、批次权限或任务状态。

### 1.12 决定权覆盖

| 现在已覆盖 | 仍独立授权或固定用户 |
| --- | --- |
| 技能 share；AI 规则起草/确认；身份借用、工具审批、编码交办等其他身份动作 | 普通档案提议、团队技能改动通知、事项进展、规范、Mock、沉淀人工放行、进化页、操作规则/预查/知识库归属候选 |

`Decision` 目前只有 ownerId 类动作、`space.manage` 和四类实例管理动作，没有任意领域能力动作。个人资源停用不会退给管理员；空间本地管理者优先，无本地管理者才用有管理权的人。在线状态不参与筛选。出处：`src/kernel/identity/decisions.ts` · `Decision/decisionMakers` · 10–54。

`addressAsk` 保存原名单，`requireAnswerer` 用原名单与现时权限交集；旧卡不会自动加进新管理者。没有 decision 的 ask 仍有固定用户缺省。出处：`src/kernel/asks/recipients.ts` · `addressAsk/eligible/requireAnswerer` · 12–56。这两处沿用第 3 期结果，新增提议不能省略用户或 decision。

### 1.13 个人内容出现在团队空间的现成机制

| 种类 | 可以复用的部分 | 晋升缺口与引用结果 |
| --- | --- | --- |
| **记忆** | `remember` 可指定目标空间、新 id、sourceRefs；`supersede` 固定在原空间并保留版本链；目录移动也是空间内 | 可写来源 `mem:<个人id>`，底层不拒绝，但团队读者仍没有读个人记忆的权限。要新增提议、团队版正文与受控出处；旧 mem id 因保留原记录仍可用。出处：`src/context/memory/store.ts` · `remember/supersede` · 111–207；`src/context/memory/tools/notes.ts` · `remember` · 39–106 |
| **Wiki 页** | `writePage` 可写任意给定空间；同空间 `movePages` 建 aliases、改 links、保留引用观测 | 没有跨空间晋升。复制后裸 `[[slug]]` 会改指目标空间；跨空间 links 要逐个映射或保留显式空间。原页保留就保住旧链接；同空间 aliases 不提供跨空间权限。出处：`src/context/wiki/pages/storage.ts` · `writePage/linkTarget/resolveSlug` · 114–120、178–201、235–253；`src/context/wiki/store.ts` · `rewriteLinks/movePages` · 143–165、200–286 |
| **口径** | 当前口径是 `sources.kind=work`，`work/数据/口径/...`，不是 Wiki 页。`checkDefinitionWrite` 按对象和别名去重；`writeWorkFile` 写、检索、留 Git 记录 | 可写一份目标空间团队版，使用新的 src id；旧 src id 保留。必须对同对象先查重，替换现有目标时校验其 hash；不能直接用 Wiki 别名替代口径查重。出处：`src/context/metrics/definitions.ts` · `findDefinition/checkDefinitionWrite` · 102–134；`src/context/sources/work.ts` · `writeWorkFile/moveWorkFile` · 90–124、158–181 |
| **材料** | `moveSource` 改 space_id，保留 id/chunks/行号，记 `source_moves/source_routes/source_locations`；`source_aliases` 合并重复材料 | 没有两个空间共享正文的条目。`upsertSource` 每空间 URI 一条，`sourceText` 直接读 sources.text；复制会另存正文。移动后旧 src id 能解析，读权限随新空间改变；alias 指向保留原件，不是分享授权。出处：`src/context/sources/intake/archive.ts` · `moveSource` · 338–361；`src/context/sources/store.ts` · `upsertSource/getSource/sourceText` · 128–208、325–329、356–357；`src/context/sources/links/duplicates.ts` · 合并写 aliases · 130–139 |

**引用完整与可读性分开处理**：材料行级引用通过 cite_anchors 标记 same/moved/changed/gone；这不授予读取权。技能现行分享会拒绝个人空间 `src:/mem:`，没有检查 `[[slug]]`。出处：`src/context/sources/links/cite-anchors.ts` · 锚说明与 `canonicalSourceId` · 10–35；`src/kernel/proposals/share-review.ts` · `shareRefsOutside/checkShare` · 25–41。

**全库落点**：技能已有 `*` 和 `_skills`；记忆、Wiki、口径、材料均以 space_id 归属。现代码没有统一“全库 context”物理落点。`accessibleSpaces` 按现有读权限返回空间，不能用 `*` 冒充空间 id。出处：`src/core/users.ts` · `accessibleSpaces` · 154–156；`src/kernel/proposals/share-review.ts` · `SHARE_ALL/shareDecision` · 12–14。
