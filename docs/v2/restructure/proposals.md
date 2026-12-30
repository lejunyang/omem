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
| 知识更新建议 | `distill_nominations`，负责排写作和记录成果 | `src/context/wiki/distill/nominations.ts` · `nominate/settleNominations` · 198–289、335 起 |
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
| **通知、界面、撤销** | 发 changed 事件，没有单独的提议通知。工作页取 `/api/work` 返回的 `pending`（与 `GET /api/pending` 同源 `pendingView`），按当前用户把其 pending 的事项更新提议列进“需要你处理”的“在别的页面等你确认”组；工具用 `list_item_proposals/resolve_item_proposal`。错误关联经 `repair_item_association` 修复并留审计，它不等于通用 undo。 |

依据：`src/context/items/changes/update-proposals.ts` · `settleItemUpdate/submitItemUpdate` · 26–72；`src/context/items/tools/proposals.ts` · `routeItemProgress/registerItemProposalTools` · 23–113、116 起；`src/context/items/pending.ts` · `pendingView/pendingActions` · 155–160、193–195；`src/context/items/work/work-http.ts` · `workOverview/registerWorkRoutes` · 143–150、280–282；`src/context/items/members/member-work.ts` · `memberOverview` · 221–225；`web/src/modules/work/views/Work.vue` · `load/WorkWaiting` · 59、447；`web/src/modules/work/components/WorkWaiting.vue` · `elsewhere/标题/分组` · 23、145、199。这里是追加进展，统一接入时保留自动并入规则。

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
| **落点、通知** | `mock_sets/mock_set_revisions`，发布集、发 `mock-proposal` changed；对话刷新，没有提议人收件路由 | `_uidesign` 下文件与 Git commit，发 `uidesign-spec-proposal` changed；没有单独的采纳通知 |
| **界面、接口** | 浏览器 Mock 集/对话；`/api/mocks/:id/proposals` 预览，`…/:pid/accept\|reject`；`propose_mock_change` | 规范页提议 tab；`/api/uidesign/specs/:name/proposals`，`…/:pid/accept\|reject`；`uidesign_spec_propose` |
| **撤销** | 有集级 `/revert`，不是提议级 undo | 文件 Git 历史；没有提议级 undo API |

依据：`src/loops/mocks/proposals.ts` · `applyChanges/proposeMockChange/decideProposal` · 39–98、111–131、165–197；`src/loops/mocks/module.ts` · routes/pull · 17–53；`src/loops/mocks/http.ts` · `registerMockRoutes` · 46–55；`src/loops/uidesign/spec-proposals.ts` · `nextFile/proposeSpecChange/decideSpecProposal` · 93–165、216–230、256–272；`src/loops/uidesign/module/http.ts` · rules · 62–64；`src/loops/uidesign/http/spec.ts` · `registerUiDesignSpecRoutes` · 86–105。

### 1.8 知识更新建议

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

每路转成 `EvolutionEntry`，按时间合并，返回 pending/applied/undone 数量；详情带 diff、运行与回放。`evolution-follow` 另连“接着改”的链。没有并入事项提议、Mock、规范、普通知识更新建议、命令旧提议、AI 规则 ask，也没有把用量提示当提议。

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
| `propose_repo_lesson` | space、text、owner_request?/same_as?、pattern?/paths?/findings?/note? | repo_lessons；coach、review-lead；主助手 coding 组可授予，带本人这一轮的原话时直接启用 | `src/loops/coding/tools/workspace.ts` · 定义 · 242–255 |
| `propose_directions` | item、note?、directions[0–3]：goal/approach/acceptance、env?/thirdParty?/estimate?、trials(object/check/features?) | 研究阶段交结果；主助手排除，研究运行追加 | `src/app/tools/studies.ts` · `registerStudyTools` · 17–23；`src/loops/studies/schema.ts` · `proposalSchema` · 10–13 |
| `propose_lines` | lines（线名、why/goal、事项/群/文档） | 工作线交结果并直接归并；只准 work-state、固定用户、有 run | `src/context/items/tools/lines.ts` · 定义 · 70–76；`src/context/items/work/line-schemas.ts` · `proposeSchema` · 50–60 |
| `uidesign_spec_propose` | space?/spec?、change(kind、reason、evidence?、path/value 等) | 规范提议；uidesign 组，主助手可授予 | `src/loops/uidesign/tools/spec.ts` · 定义 · 49–55；`spec-proposals.ts` · `specProposalInput` · 28–53 |
| `share_skill` | name、to、new_name?/description?/body?、note | 技能 share；skills 组；自己的对话，能力与个人范围再查 | `src/context/skills/tools/library.ts` · `registerShareSkillTool` · 92–119 |
| `nominate_distill` | kind/conclusion、detail、why?/space?/refs?/target?/object?/leads?/task?/item? | 知识更新建议；整理（ingest）、outcome-reviewer、各 scout 和日常 distill 组运行 | `src/loops/rules/tools/wiki.ts` · `registerNominateDistillTool` · 12–56；`src/context/sources/roles/ingest.md` · tools · 3 |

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
| **口径** | 当前口径是 `sources.kind=work`，`work/数据/口径/...`，不是 Wiki 页。`checkDefinitionWrite` 按完整表名去重，其他对象按名称和别名去重；`writeWorkFile` 写 sources.text 并重建索引，保留最新版 | 可写一份目标空间团队版，使用新的 src id；旧 src id 保留。必须对同对象先查重，替换现有目标时校验其 hash；不能直接用 Wiki 别名替代口径查重。出处：`src/context/metrics/definitions.ts` · `findDefinition/checkDefinitionWrite` · 102–134；`src/context/sources/work.ts` · `writeWorkFile/moveWorkFile` · 90–124、158–181 |
| **材料** | `moveSource` 改 space_id，保留 id/chunks/行号，记 `source_moves/source_routes/source_locations`；`source_aliases` 合并重复材料 | 没有两个空间共享正文的条目。`upsertSource` 每空间 URI 一条，`sourceText` 直接读 sources.text；复制会另存正文。移动后旧 src id 能解析，读权限随新空间改变；alias 指向保留原件，不是分享授权。出处：`src/context/sources/intake/archive.ts` · `moveSource` · 338–361；`src/context/sources/store.ts` · `upsertSource/getSource/sourceText` · 128–208、325–329、356–357；`src/context/sources/links/duplicates.ts` · 合并写 aliases · 130–139 |

**引用完整与可读性分开处理**：材料行级引用通过 cite_anchors 标记 same/moved/changed/gone；这不授予读取权。技能现行分享会拒绝个人空间 `src:/mem:`，没有检查 `[[slug]]`。出处：`src/context/sources/links/cite-anchors.ts` · 锚说明与 `canonicalSourceId` · 10–35；`src/kernel/proposals/share-review.ts` · `shareRefsOutside/checkShare` · 25–41。

**材料条目还要接页面保存与核对**：当前 `resolveSourceRef/indexPage` 只解析 sources；`citeIssues` 找不到 entryId 会报缺失，解析成个人原件后又按原件空间报不可达。`write_page` 将这些 errors 作为 400 拒绝保存。`citationReach`、`citedExcerpts` 与共享线的 `readableIn/copyIn` 也只认原件，P14b 必须一起接条目授权。

依据：`src/context/wiki/pages/storage.ts` · `resolveSourceRef/indexPage` · 103–111、156–159；`src/context/wiki/checks.ts` · `citeIssues/checkPageWrite` · 98–134、211；`src/context/wiki/tools/pages.ts` · `write_page.handler` · 207–210、223–233；`src/context/sources/links/reach.ts` · `citationReach` · 44–65；`src/context/wiki/verify.ts` · `citedExcerpts` · 151–173；`src/context/items/members/shared-lines.ts` · `copyIn/readableIn` · 61–89。

页面详情和过期统计也直接 join sources。保留 `page_cites.source_id` 的原件语义后，这些版本查询继续有效；P14b 补 entry 的授权、撤销与展示标识，不把 source_id 换成条目 id。出处：`src/context/wiki/pages/storage.ts` · `pageContext/listPages` · 262–290、322–330；`src/context/wiki/store.ts` · `confirmPage/staleDetail` · 360–394。

**检索没有“额外放行原件”的参数**：`TextQuery.spaces` 限制空间，`TextVisibility.sourceIds` 再全局限制原件，两者取交集。向量召回也先按 spaces 取候选，search 再按 excluded 过滤。目标条目不能仅靠现有 sourceIds 穿过个人空间过滤；把原件空间加入 spaces 会扩大该空间其他材料的召回范围。

依据：`src/context/search/text-index.ts` · `TextVisibility/TextQuery` · 12–22；`src/context/search/sqlite-text-index.ts` · `query` · 85–99；`src/context/search/postgres/postgres-text-read.ts` · `postgresTextRead` · 46–60；`src/context/search/vectors/embeddings.ts` · `vectorSearch` · 349–367；`src/context/search/search.ts` · `searchInner` 的 vector 分支 · 397–411。

**口径版本以实现为准**：`definitions.ts` 顶部注释说“data directory 的 Git”，实际 `writeWorkFile`（90–124 行）只写 sources 并更新索引，没有文件写入或 commit。晋升与撤销按 DB 最新正文和提议保存的 before 设计，不能把注释当已有历史接口。

**全库落点**：技能已有 `*` 和 `_skills`；记忆、Wiki、口径、材料均以 space_id 归属。现代码没有统一“全库 context”物理落点。`accessibleSpaces` 按现有读权限返回空间，不能用 `*` 冒充空间 id。出处：`src/core/users.ts` · `accessibleSpaces` · 154–156；`src/kernel/proposals/share-review.ts` · `SHARE_ALL/shareDecision` · 12–14。

## 2. 契约草案

### 2.1 一条记录与存储选择

**推荐混合接入**：新增内核 `proposals` 表，只存新晋升记录和宿主发现的候选。现有各套仍读写原表，由适配者返回同一形状。统一 id 是“种类 + 原记录 id”，同一提议只由一个仓库对象保存状态；asks 保存决定凭据，不复制提议状态。

| 选择 | 判断 |
| --- | --- |
| **新记录用新表，旧记录适配** | 推荐。新通路有完整的创建者、目标、版本、成果和决定记录；旧表和备份语义不变。与 §7 的“旧表先不并”一致 |
| **全部只做视图，不建表** | 放弃。新记忆/页面/材料晋升没有合适的旧表；塞进 profile_proposals 会扩大当前错层。asks 也不是可反复编辑的提议仓库 |
| **立即合并全部表** | 放弃。Mock 的 guards/结果、写作批次、AI 规则的 run/ask 有不同事务和生命周期，迁移收益尚未量出 |

下面的最小类型放 `src/kernel/proposals/types.ts`。`change` 的实际 schema 属于提供方；内核不列 skill/mock/spec 等专项联合类型。

```ts
type Level =
  | { level: "personal"; userId: string; spaceId: string }
  | { level: "space"; spaceId: string }
  | { level: "library" };
type ProposalRef = { kind: string; id: string };
type ProposalState =
  | "draft" | "pending" | "processing" | "applied"
  | "rejected" | "expired" | "withdrawn";
type Proposal = {
  ref: ProposalRef;
  from: Level;
  to: Level | null; // 仅尚未选择落点的宿主 draft 可以为空
  title: string;
  change: unknown;
  origin: { type: "human" | "agent" | "host"; userId: string | null;
    runId: string | null };
  evidence: { refs: string[]; usage?: { runs: number; days: number };
    published?: { ref: string; version: string; text: string }[] };
  state: ProposalState;
  nativeState: string; // 原表状态原样展示，避免把 owner/merged 擦掉
  version: string; // 记录修订版本，用于列表、详情、决定之间的校验
  decision: Decision | null; // processing、历史记录可没有人工决定
  decided: { by: string; at: string } | null;
  expiresAt: string | null;
  undoUntil: string | null;
  resultRefs: string[];
  createdAt: string;
};
```

`origin.userId=null` 仅用于旧数据无法查到创建者，界面显示“创建人未记录”。新写入必须传主体；宿主发现用资源主人作为受益人，type 仍是 host。不能把旧的 `resolved_by=review/host` 当成人。Mock 原表没记决定者时显示未记录，审计提供可找到的补充依据，不改旧数据。

**新表字段**：`id/kind/from_scope/to_scope/title/change/origin/evidence/state/version/decision/decided_by/decided_at/expires_at/undo_until/result_refs/created_at/updated_at`；复杂结构以 JSON 文本存储，使用现有 DB 入口。schema 可约束 draft 的空目标，其余状态必须有目标。新增索引只覆盖 state+时间、kind+时间；不为每个种类另加列。

**迁移归属**：提议记录是常驻内核能力，新表追加到核心迁移链末尾，不写模块版本。材料共享条目也先走核心链末尾：sources 尚未登记为可关模块，不能为建表临时把它塞进 `moduleList`。P12 只建 source_entries；P14b 在它完成后独占 `page_cites.entry_id` 的增量核心迁移、链尾登记及 PostgreSQL 同步，旧行默认 null，不改表名或旧迁移。以后 context 模块化再归链，历史链保留。Mock/规范若未来新增自己的列，走各自模块链。依据：`src/app/module-list.ts` · `moduleList` · 10；`src/kernel/modules/manifest.ts` · migrations · 66；`src/kernel/modules/migrations.ts` · `migrateModules` · 9–29；`scripts/sql-pg-migration.ts` · `generateMigration` · 51 起。

新提议的成果正文仍在原 context 存储，不进 proposals.change 的第二份“生效内容”。提议保存的是确认过的候选快照，采纳后仅添成果引用。旧表的 device/pull 规则原样保留；新表登记到核心 pull 清单，asks 的本机 id 不作为跨设备决定凭据。跨设备导入的 pending 需本机重新路由，不接受旧设备卡。

### 2.2 种类登记与已有扩展点

**推荐提供方自登记**。现有 `moduleDef` 和同步扩展点已经采用“实现加载时登记、按启用集合过滤”。增加一张通用种类表，注册时带所属模块；未模块化的常驻 context 暂传 null，不在本期新建第二套 context 清单。

```ts
type ProposalCaller = { userId: string; runId: string | null };
type ProposalKind = {
  id: string;
  label: string;
  schema?: z.ZodType;
  promotions?: readonly { from: Level["level"]; to: Level["level"] }[];
  create?(app: App, input: unknown, caller: ProposalCaller): Promise<Proposal>;
  list(app: App, query: ProposalQuery, caller: ProposalCaller): Promise<ProposalPage>;
  read(app: App, id: string, caller: ProposalCaller): Promise<ProposalDetail>;
  decision(app: App, proposal: Proposal): Decision | null;
  validate(app: App, proposal: Proposal, caller: ProposalCaller): Promise<void>;
  preview(app: App, proposal: Proposal): Promise<ProposalDiff>;
  adopt?(app: App, proposal: Proposal, caller: ProposalCaller): Promise<Proposal>;
  reject?(app: App, proposal: Proposal, caller: ProposalCaller,
    note: string): Promise<Proposal>;
  withdraw?(app: App, proposal: Proposal, caller: ProposalCaller): Promise<Proposal>;
  undo?(app: App, proposal: Proposal, caller: ProposalCaller): Promise<Proposal>;
  summary(proposal: Proposal): { text: string; link: string | null };
};
function registerProposalKind(moduleId: string | null, kind: ProposalKind): void;
```

`ProposalQuery={state?,space?,kind?,cursor?,limit}`，`ProposalPage={entries,next}`。`ProposalDetail={proposal,diff,actions,originView,review?}`，`review={askId:string,version:string}` 用于绑定现有 share ask，不另存状态；服务比较入口 ask/version 与这份可信凭据后才给动作。actions 由服务端按当前用户、原决定名单和种类能力算出。diff 最小形状为 `{label,before:string|null,after:string|null}[]`，结构化专项可另返回自己的预览数据；摘要只带文字和站内链接。

种类提供方做对象校验、旧值校验、目标写入、反向动作和摘要；内核做记录授权、列表合并、决定名单、版本核验、过期与审计。旧表的 provider 直接调用原仓库函数，不能先改统一状态，再让原函数失败。只读历史没有 create/adopt/reject；工具与界面按这些方法是否提供生成能力。旧专项的 create 不强制暴露为通用 Agent 工具。

| 现有接口 | 复用方式与新增部分 |
| --- | --- |
| `ModuleManifest` 的 toolGroups/toolMarks/routes/migrations/pull | 继续登记工具、接口、表；不增加平行的 proposals 清单字段。提供方在实现加载时一次自登记 |
| `onModuleSync` | 重算 enabledKinds，恢复/停用可逆；不动态关闭 Fastify 路由，统一路由查当前有效种类 |
| `extend/extensions` | 复用启用过滤和类型扩展做法。种类需要按 id 查找、分页和拒绝重名，单纯遍历扩展点不够，增加 registry 是有第二个使用者的表 |
| `module/bound.ts/bind.ts` | 同步读取摘要/能力需在实现加载时绑定；异步 preview/adopt 可按调用加载。清单只引类型、常量、schema，不能引提议仓库实现 |
| 第 5 节 context 的“晋升” | 本期提供方声明 promotions（personal→space、space→library 等）和对象解析，复用种类 id；第 6 期的 context 登记接这份声明，不再复制一份晋升算法 |
| `PluginApi/PluginContext` | 已有 tool、object、hook、有限存储，未提供宿主迁移或提议生命周期。进程外插件先经宿主工具提出内置种类候选；不增加能传 approvers、直接写 context 的插件接口 |

依据：`src/kernel/modules/manifest.ts` · `ModuleManifest` · 35–78；`src/kernel/modules/sync.ts` · `onModuleSync/runModuleSync` · 18–45；`src/kernel/modules/extension-points.ts` · `extend/extensions` · 24–46；`src/loops/uidesign/module/{hooks,bound,bind}.ts` · hooks/bound/绑定赋值；`src/kernel/modules/plugins/types.ts` · `PluginContext/PluginTool/PluginApi` · 32–110、208 起、289 起。

**装载位置**：新增 `src/app/proposal-code.ts` 引入常驻 context 和 improve 的提供方，在 `src/app/module-code.ts` 接上；Mock/规范由各自 `tools/index.ts` 加载提供方。registry 只引类型、`sync.ts` 和通用身份入口，不从 app 引入任何提供方。

### 2.3 三种来源与决定流程

| 来源 | 进入同一入口的做法 |
| --- | --- |
| **人提** | 登录用户 POST 或自己的对话发起；宿主解析自己的源对象、目标层、确认版改动，写 pending |
| **Agent 提** | 专项 propose 工具或 `propose_promotion`；身份来自 ToolContext/运行受益人，先校验来源范围。扩大个人内容读者必须在资源主人自己的明确交办中提出，后台仅留 draft |
| **宿主发现** | 用量/相似线索写 draft，先只给资源主人看。主人选择落点、确认通用版后，同一记录转 pending，再交目标管理者；用量不是对外公布正文的授权 |

技能现有“用得多先问本人”的取舍保留；多人相近仍先通知，不替几个人合成可采纳记录。新 draft 将同一 used 提示收进统一页，用原 kv 标记避免重复。它是新增候选存储行为，单列验收；不把旧提示批量回填成待管理者决定的记录。

宿主流程：解析源与目标 → 确认版内容及依据 → 提供方校验/预览 → 持久化 → 解析 `Decision` → 建 ask 并通知 → 人决定时再校验 → 原仓库写入和状态更新 → 发成果与结果通知。

| 情况 | 宿主行为 |
| --- | --- |
| **个人 draft** | 决定人是资源主人；目标管理者看到的是主人提交后的公开版本。管理者不需要读取个人空间 |
| **空间晋升** | 用 `space.manage`，复用现有本地/父项目管理者优先路由；提议人仅需可读目标及可分享自己的源，不要求有目标写权 |
| **全库晋升** | 技能用 `agents.manage`；其他种类由实例管理能力路由。不能把所有具有空间编辑能力的人提升为全库决定者 |
| **决定人离线** | 仍发给有权的人，留 pending。在线状态不改权限，不转给安装者；没找到决定人时保留 draft，向提议人说明目标暂无管理者 |
| **名单变化** | 答案只接受原名单∩当前权限。全部原决定人失权时，重新路由同一记录、作废旧 ask，并增加 version；不偷偷给旧卡加人 |
| **过期** | 旧记录保留原期限与提醒。新 pending 推荐 14 天、提前 2 天提醒；draft 不自动发布，过期只收起提示。离线恢复后至少给 2 天提醒窗口，沿用档案提议做法。<br>**已接上**（2026-12-25）：每晚的 `profile-review` 定时调用 `sweepProposals`。每人每次只收一条提醒，几条合在一起；不通知就提的种类（`quiet`）到期也不提醒；宿主自己提的、提议人自己就能决定的，过期不另说。以前攒下的第一晚只提醒，满两天才过期。Wiki 合并放到过期的不再提同一对，读空会话改只入库放到过期的 30 天内不再提 |
| **目标或来源已变** | 返回 409，保持原状态和原文件。由提议人重提或管理者打开新预览再确认。Mock 保留“未触及条目可以套新版”；不统一成整对象 hash 冲突 |
| **采纳后撤销** | provider 明确提供 undo 且仍在期限内才给按钮。新复制型晋升推荐 7 天，复查成果仍是采纳版本；有新修订则走新提议，不覆盖别人后来的改动 |

**决定权扩展**：旧规范、Mock 不能强改成只有 space.manage。给 `Decision` 新增 `{action:"capability", capability:Capability, spaceId:string|null}`，由内核找有该能力的人；仍由 provider 限定对象可见性。事项保留资源主人决定，新增通用 `{action:"resource.decide",ownerId:string}`，再查两边的 items.edit。两种都复用 recipients 的原名单校验。

新晋升的管理者路由与旧专项的能力路由共用一个入口，保持不同资源的授权语义。原 `Decision` 的 ownerId/space/manage 分支不重写。扩展安排在第 3 期收尾之后；具体来源见 §1.12。

**HTTP 与 ask 必须一致**：统一 POST 决定接口也绑定记录 version 和现有 ask 的 answerPolicy。它不接受请求体里的 by/userId/approvers；授权用户来自请求。旧专用 API 保留原能力与参数，但接同一个领域执行器。这样不会出现列表能点、卡却没权，或绕过旧卡版本检查的路径。

没有原 ask 的旧记录继续按当前领域能力判定，不因读取列表创建审批卡。新晋升必须保存决定名单；旧记录第一次经新流程发卡后，也按原名单校验。旧适配保留领域事件、通知收件人和原 ask 名单/版本校验；通知链接可以指向统一详情。新晋升默认通知决定者和提议人。

**分享通知入口采用方案①**：技能首次通知与到期提醒都改指向统一详情，携带稳定的 `ProposalRef(skill.share,id)`、对应 askId 和 shareVersion。这是明确的入口行为变化，由 P4 改通知和后端映射，P15 接统一详情路由与旧地址桥接，P16 验真实通知入口。详情和列表使用同一决定接口；收到旧通知后不能丢掉 ask/version，再按当前记录生成新的可采纳凭据。

旧 `#/ui/:askId` 的有效技能分享也进入同一详情；重提、过期或内容版本失效时显示失效，或返回 409，原名单失权仍拒绝。依据：`src/kernel/proposals/share-review.ts` · `remindShareReview/requestShareReview/authorizeShare` · 64–102；`src/app/http/asks.ts` · `registerAskRoutes` 的 `/api/ui/:id` · 104–123；`web/src/modules/asks/views/UiItem.vue` · `load` 与 AskCard 分支 · 27–33、61–62。其他专项通知保持原入口。

**事务**：DB 型写入和状态更新在同一事务内。Git 文件型沿用现有写文件/commit 再落状态的边界，增加失败后的人工可恢复结果说明；不宣称文件与 DB 天然原子，也不加自动重试覆盖正文。第二次确认发现目标已经是本次成果时，按成果版本核对，不再删个人源。

### 2.4 现有各套怎么适配

| 提供方 | 状态映射与执行 | 并表判断 |
| --- | --- | --- |
| **档案、团队技能改动** | pending→pending；applied→applied；expired/rejected 原义；复盘直接生效仍走 improve。新版替代保留 nativeState 和说明 | 最值得以后并：都是候选内容+采纳。但先抽出 profiles/skills/improve，再评估；本期不搬数据 |
| **技能 share** | 全程原表，复用 checkShare/authorizeShare；公开列表隐藏私人 run，校验原附件 hash | 可与新晋升记录最终并表；本期先作为记录形状的第一个真实使用者 |
| **事项进展** | apply→applied；reject→rejected；自动并入照常。成员 pending 只给资源主人及原写权限 | 永久适配。追加事件和领域修复的语义归 items，不另存一份变更状态 |
| **Mock** | accepted→applied，pending/rejected 原义；执行原 guards/revision/save/publish；原表未记的身份不补造 | 永久适配。原提议包含操作和重放结果，是 Mock 版本模型的一部分 |
| **设计规范** | accepted→applied；执行原 nextFile/guard/writeSpecFile/commit | 本期适配。以后可共存储元数据；change/guard/commit 仍由规范提供方拥有，不要求并表 |
| **知识更新建议** | owner→pending；普通 pending→processing；written/merged→applied；rejected 原义。人工放行只是排写作，完成状态等原写作回执 | 永久适配。批次、重试和成果记录是写作工作流；不给 processing 采纳按钮 |
| **人物画像** | 不虚构 pending；保留直接事实修订。只在以后明确新增个人事实分享时登记新晋升种类 | 现行 profile_facts 不并入。它不是提议表 |
| **命令旧提议** | 只读历史，nativeState 原样；actions 为空 | 永久历史适配，不恢复已退役的插件修改流程 |
| **AI 规则** | run 起草→processing，ask 未答→pending；确认成功才 applied，不改→rejected | 永久适配。复用原 run/ask revision 与配置审计；不制造第二个待确认 ask |

**范围扩展的先后**：已有 share 在新列表里能处理属于界面授权增强；普通档案提议由固定用户收通知改为有权管理者，是行为变化，独立验证。现有规范/Mock 的可采纳人集合、自动技能生效、事项追加、沉淀写作默认保持。

### 2.5 四条新晋升通路

新增种类共享 from/to、主体、确认版正文、源版本、目标旧值与结果引用。它们不能共享一段“移动记录到目标空间”的 SQL。

| 种类 | 提议与采纳 | 引用与撤销 |
| --- | --- | --- |
| **记忆** | 源是个人或空间的 active memory，冻结源 id+内容版本；团队版用原 MemoryKind/subject/content/sourceRefs，个人偏好需改成团队约定或经验。采纳在目标写新 id，`userId=null/agent=null`；保留原条，不调用跨空间 supersede。同主题目标存在时提更正它的候选，guard 后在目标 supersede | 新条 sourceRefs 包含 `mem:<源id>` 表示来源链；其他事实依据必须目标可读。原条不动，旧 mem 引用保持。撤销只 retract 本次新条；目标已被更正时停止 undo |
| **Wiki 页** | 源 space+slug+页面 hash；提交目标 slug 和通用版 meta/body。复用 writePage。复制前逐个解析 links 与附件 URI：目标已有对应页则改为目标链接，否则保留显式 `[[源空间:slug]]`，只有目标读者能读时才允许保留。目标同 slug 已有页时提供合入版，guard 其 hash | 保留源页与源 aliases；不复制源 aliases、未决问题、复核状态和私人写作运行。src/mem 引用重用目标可读材料或经材料分享新条目映射。撤销删除本次新页；合入旧页只能在 hash 未变时恢复采纳前版本 |
| **口径** | 源是 work 类型定义；freeze hash，目标按 definitionKey/object/aliases 查重。没有目标时 writeWorkFile(mode=replace)，有目标时提交合入那份的完整正文并校验 hash。保留系统、对象、字段、筛选、确认日期，移除私人查询过程和私有事项关联 | 新 src id 指目标 work；源 work 保留。附公开依据与晋升来源。不能复用 moveWorkFile，否则个人源消失。目标没有 Git 历史，提议的领域 change 保存必要的目标 before 正文；撤销仅本次新记录或 hash 未变的合入版本 |
| **材料** | 新增 `source_entries`：id、space_id、source_id、created_by/at、proposal_id、revoked_at；记录指向同一原件，不在目标插入第二份正文。采纳仍保留个人原件，重复 source+目标空间只返回已有条目 | 新引用 `src:<entryId>`；resolver 返回对应原件的正文和相同行号。引用锚内部跟 originalId 观察版本，外部仍保留 entryId 的访问与撤销状态，不用 source_aliases 代替授权。原 src id 的权限保持。撤销条目使 entry 引用显示撤销原因；原件与其旧引用保留 |

记忆的写入底层已支持新 id/sourceRefs，材料条目的 resolver 和索引授权还没有；两者都需要晋升边界。具体可复用函数见 §1.13。Wiki 的 source 来源链可通过 proposals.resultRefs 回查；不为派生页再虚构一种材料原件。

**个人来源的受控展示**：新提议保存主人确认过的公开依据摘录及源 ref/version，管理者只能查看这份公开内容。原个人 mem/page 的正文权限不变。成果详情带 `{proposalRef,originRef,version}`，点击来源可打开公开确认版；有源权限的人再回原文。引用保住 id 不等于团队能直接打开私人原条。

这份公开依据存进 proposals.evidence 的可选 `published`（ref/version/text），由提供方从原件抽取指定段落并请主人确认，必须逐字对应原版本，不能由 Agent 假造出处。它是采纳时的版本证据，不给读者读取个人空间其他内容的权利。公开摘录不是扩大原 mem/page 读取权的捷径：原 ref 的直接访问照常校验权限。普通可读 src 仍按原引用格式展示。此处需要新详情接口与引用抽屉衔接，归网页交办。

**材料条目要补的读取与索引边界**：

| 边界 | 最小做法 |
| --- | --- |
| **正文、引用** | sources 提供带调用者的 `resolveEntry/readEntry`。先检查 entry 的目标空间及撤销状态，再解析原件；entryId 和 originalId 分别保留，不能把条目写进 source_aliases 来抹掉权限边界 |
| **页面引用索引** | `page_cites.source_id` 始终保存 originalId，新增可空 `entry_id` 保存正文中的 entryId；普通旧引用 `entry_id=null`。hash、行号和 cite_anchors 继续跟原件版本，对外正文仍用 `src:entryId`。保存入口授权后由 `resolveSourceRef/indexPage` 同时落 originalId/entryId，授权判断保留 entry 身份。P14b 增量 `alter table page_cites add column entry_id text`，不改旧行和表名。出处：`src/context/wiki/pages/storage.ts` · `resolveSourceRef/indexPage` · 103–111、156–159；`src/kernel/db/migrations/0001-0025.ts` · 建表 · 84–85 |
| **保存与复核** | `citeIssues` 与共享页预检先解析正文引用；索引已有 `entry_id` 时，`citationReach` 按条目目标空间、撤销状态、持续授权和源限制判断读者。`citedExcerpts` 从正文解析 entry，按同一规则取原件正文；只有无 entry 的旧引用继续原授权。共享线 `readableIn/copyIn` 返回目标空间合法 entry；撤销与原件删除分别提示，越权仍拒绝 |
| **源权限** | 个人主人分享本地内容后，条目授权只及该原件。P12 在 `visibility.ts` 新增 `sourceVisibleViaEntry(app,userId,originalId,entrySpaceId): boolean \| "check"`：`sources.view` 检查条目目标空间，restricted/viewer 与飞书分支复用原件判断；源空间的管理者豁免、larkAccess 设置和 source_access 仍按原件，目标管理权不替代 viewer。`perReader` 的不可晋升条件由 sources 条目 API 保留；来源未知或无分享权时保留 draft |
| **检索** | 复用原 chunks/向量，给查询增加显式 entrySources 放行，仅包含已授权且目标在本次范围内的条目。LIMIT 前用“可读空间或获准原件”取候选，命中后投射为 entryId/目标空间；不把个人原件空间加入 spaces。全文/向量合并后同一原件 chunk 只计一次，目标不复制正文/向量 |
| **追加与删除** | 推荐条目跟同一原件的最新版，分享时主人明确确认持续共享整份原件；仅想分享一句时走派生内容或公开摘录。原件删除，条目返回墓碑；撤销分享只关条目 |
| **复用与再次晋升** | 空间→全库为同一 originalId 新建条目；再校验原分享范围与源限制，不能让空间管理者绕过原主人的分享范围。独立撤销一个条目不影响其他已获授权条目 |

**保留原件关联的存储推荐**：增加一列和一条迁移，换来现有反向引用、计数、覆盖率、保留判断和写作源收集继续按原件工作。放弃把 source_id 改存 entryId：那会要求下面每个读取方另加解析，遗漏时还会让被团队页引用的工作文件过期。授权与对外引用用 entry_id，原件关联用 source_id，两者分别保存。

| 现有原件消费者 | 保持的查询；出处 |
| --- | --- |
| **原件详情“被引用”** | `src/context/sources/http/read.ts` · `registerSourceReadRoutes` 的 citedBy · 101，按原件查团队页；P14b 仅补返回页的当前用户可读过滤，不改 ID 解析 |
| **引用计数** | `src/context/sources/links/cites.ts` · `citeCounts` · 35–42，原件计数包含团队页，查询不改 |
| **工作文件保留** | `src/context/sources/work.ts` · `workFileHeld` · 49–55，合法条目引用的原文件继续被页面保留，查询不改 |
| **覆盖率与未覆盖建议** | `src/context/wiki/coverage.ts` · `uncited/coverage/uncovered` · 20–40，原件仍被计为已覆盖，查询不改 |
| **浏览器上下文** | `src/context/search/browser/browser-context-query.ts` · `browserCitedQuery` · 78–83，原件命中的团队页仍能找到；已有 pages scope 过滤保持 |
| **跨空间候选** | `src/kernel/identity/space-candidates.ts` · `relationCandidates` 的 Pages 查询 · 119–125，按原件空间统计，不引入条目模块 |
| **写作源与聊天上下文** | `src/context/wiki/verify.ts` · `writeAndVerify` 的 cited/chatBrief · 287–294，原件源收集不改；原件可读时现有 chatBrief 路径保持 |
| **材料归位统计** | `src/context/sources/intake/homing.ts` · `citationsFor/collectRecheck` · 79–96、289–304，原件仍关联团队页，查询不改 |

**展示权限仍在读取边界核对**：能读原件不自动取得所有引用页的权限。P14b 在 `sources/http/read.ts` 的 citedBy 响应按用户的页面读范围过滤；浏览器现有 pages scope 不变。`pageContext/staleDetail` 等展示路径保留 originalId 做版本计算，返回引用标识取 `entry_id ?? source_id`，entry 的标题/状态/正文先走条目授权，不用原件个人空间权限替代。相同原件的不同 entry 不能按 originalId 合并授权。

写作的 cited 收集继续返回 originalId，旧 `chatBrief` 不扩大私人群画像与整理结果的可读范围。写作者仅有条目权限时，P14b 在 `verify.ts` 通过合法 entry 的行摘录补写作依据，输出 `src:entryId`；不把个人源空间加进 readSpaces。当前 chatBrief 的 `sourceBlock` 还分别校验材料、画像和 findings，分享原件不等于分享这些派生记录。出处：`src/context/sources/intake/chat-brief.ts` · `sourceBlock/chatBrief` · 60–82、113–135；`src/context/wiki/verify.ts` · `citedExcerpts` · 151–173。

**跨设备分别映射两个 ID**：P14b 在 pull 副本中用原件映射改 source_entries.source_id、page_cites.source_id 和 anchor 的 source_id，用条目映射改 source_entries.id、page_cites.entry_id 及正文中的 `src:entryId`，行号取原件行映射；旧 null 保持。目标设备重新核对条目目标空间、当前用户、持续授权和源限制，pending 重新路由，不复用旧设备 ask/决定名单或访问缓存。复用 `src/kernel/peers/pull-data.ts` · `prepareData` · 234–343 的映射框架，内核仅处理列与 ID，不引入 sources 实现。

当前 page_cites 是由 Wiki 文件重建的索引，没有列在 corePullTables；本期不把它加成第二份业务同步表。准备副本时分别映射两列与正文，目标继续由现有 syncWiki/indexPage 重建双 ID 索引。依据：`src/kernel/peers/pull-data.ts` · `corePullTables/rewriteLibrary` · 12–151、421–432；`src/kernel/peers/pull.ts` · `mergeLibrary` 的 Wiki 合并/同步 · 400–402。实施时用真实 pull 验重建后的两列，不能只断言副本被改写。

**复用源权限的落点**：P12 在 `src/kernel/identity/visibility.ts` 内抽出共用源限制判断，保留原件 Row，`sourceVisible` 的现有三参调用行为保持。新只读入口仅替换 `sources.view` 所检查的空间；`sourceReadable` 增加可选 `entrySpaceId`，条目读遇到 `"check"` 时复用文件内的 `askFeishu`，用原件 id 和读者连接核对，不能再经原件空间检查。sources 的 `resolveEntry/readEntry` 先验证有效条目和持续授权，再调用它们，HTTP 用户不能自行指定该空间。

P12 同时给 `hitFilter/visibleHits` 增加可选的条目解析回调，最小返回 `{originalId,entrySpaceId}`；默认调用保持。P14a 从 sources 条目 API 提供可信回调，条目命中改调 `sourceVisibleViaEntry`，飞书权限未知时只展示权限提示并按同一条目空间核对。内核只接描述和回调，不引入 sources 实现。普通原件命中继续走原 API。

依据：`src/kernel/identity/visibility.ts` · `rowOf/feishuDecides/sourceVisible/sourceReadable/hitFilter/visibleHits` · 28–50、112–125、165–169、179–203。当前 `perReader` 在 `src/context/sources/intake/member-homing.ts` · `promotable` · 49–51 阻止晋升，`src/context/sources/store.ts` · `originKeyOf` · 107–117 按采集者分原件；P12 的条目创建、读取均保留这一限制，不把按人采集的正文变成团队正文。

**持续共享是材料的新行为选择**。§7 只说同一原件，没有说明后续采集是否自动公开。推荐整个原件明确持续授权；放弃“仅靠当前 hash 永久可读”，现有 sources 只存最新正文，旧 hash 无处读取。若要冻结，需原件版本存储后再建指针，单列后续交办，不复制一份目标正文冒充原件。

**检索过滤的最小契约**：在 `TextVisibility` 增加 `entrySources?: { originalId: string; entryId: string }[]`，经 `TextQuery.visibility` 传入；`vectorSearch` 及其 worker/索引同样接这份已授权映射。映射只在 `search()` 内部、进入全文/向量候选查询前生成一次：调用 sources 条目 API，按 `opts.userId` 重算当前 `search.use/sources.view` 空间、有效条目、持续授权和源限制，再与 `opts.spaces` 取交集。调用方的 spaces 只缩小范围，不授予读权；没有 userId 或显式 `spaces=[]` 时映射为空。`SearchOptions`、HTTP query、Agent 工具 schema 不开放 entrySources，调用方不能传原件放行名单。它只用于材料 chunk，页面、记忆、需求的空间过滤保持原义。

`opts.shared` 存在时，`search()` 在生成条目映射前直接选择原件检索，entrySources 为空，候选和结果均不投射条目。联邦本期排除条目及其摘要；`fedSearch` 已传 shared，无需新增入口开关。`keptHereIds/fedSource` 保持现有原件语义，条目 id 的联邦读取仍 404。放弃本期扩展联邦读取条目：它还需要跨服务的源限制与撤销契约。

| 检索入口 | 本期条目行为与接口归属 |
| --- | --- |
| **网页 `/api/search`、Agent `search`** | 接入，已有登录 userId 传给 search；P14a 在 `src/app/http/search.ts` 与 `src/app/tools/search.ts` 为 `hitFilter/visibleHits` 提供 P12 的可信条目解析回调，不在入口生成 entrySources |
| **聊天 `/search`** | 接入，保留当前用户与会话/相关/个人空间范围；P14a 改 `src/loops/chat/commands/knowledge.ts` 的命中可见性消费和显示，条目按目标空间与 `src:entryId` 展示，权限未知不输出原件摘要 |
| **本地 CLI `search`** | 本期保留原件检索；`src/app/cli/sources.ts` 当前未传 userId，search 的条目映射为空。该文件明确不改，不为 CLI 补造用户身份 |
| **联邦 `fedSearch`** | 本期排除条目及摘要；`src/kernel/peers/federation.ts` 明确不改，依靠现有 shared 参数触发 search 内的排除路径，新测试从真实 fedSearch 入口验收 |
| **其他 search 调用** | 同一规则：显式 userId 且无 shared 时按其当前授权生成；缺省 userId 或有 shared 时映射为空。复盘/评测等原有时间、源名单过滤继续取交集，不在各调用点另生成映射 |

依据：`src/context/search/search.ts` · `search/searchInner` · 286–311；`src/context/search/text-index.ts` · `TextVisibility/TextQuery` · 12–22；`src/app/http/search.ts` · `registerSearchRoutes` · 24–38；`src/app/tools/search.ts` · `viewSearch` · 64–72；`src/loops/chat/commands/knowledge.ts` · `knowledgeCommands.search.run` · 65–73；`src/app/cli/sources.ts` · `search` action · 127–146；`src/kernel/peers/federation.ts` · `fedSearch/fedSource` · 112–149；`src/kernel/identity/visibility.ts` · `keptHereIds` · 101–106。上述条目接入与排除是新增契约，当前入口均未实现条目检索。

全文 SQL 的空间条件改为 `(space_id in (spaces) or source_id in (entryOriginals))`，无显式 spaces 时保留原 excludeSpaces 分支并同样追加原件放行。后面的 sourceKinds、sourceIds、删除/忽略等限制继续取交集；sourceIds 保持用户限定原件的含义。`spaces=[]` 且映射为空才返回空；显式空目标范围不生成条目映射。向量在取 top-k 前使用同等范围，search 的 excluded 仅对已授权条目命中放行，源限制仍执行。

合并时先按 originalId+chunkId 去重，再展示目标条目。同一原件有多个可读条目时，优先本次显式目标，余下按目标空间/entryId 稳定选一条；普通原件也命中时仍只计一次。返回 sourceId 为 entryId、spaceId 为选中条目的目标，行号保持原件行号。search 对映射命中按 P12 的条目空间核对源权限，`"check"` 只返回权限提示；原件空间的 `opts.visible` 检查不能再次拦掉已授权条目。普通原件沿用原 visible，外层 hitFilter/visibleHits 通过可信条目回调保持同一语义。放弃按条目分路再查询：本期选共享的显式映射接口，让全文、计数和向量使用同一过滤语义。

### 2.6 全库层的具体落点

**推荐新增配置指向一个普通的共享空间**作为非技能种类的全库落点。界面仍显示“全库”；内核先解析成配置中的真实空间 id，context 继续调用原存储和检索。这个空间使用既有成员权限，包含所有可使用团队知识的活跃成员；新增成员时按这份配置补读授权，停用成员按原规则撤权。

技能仍按既有 `_skills` 存储，空间→全库是确认取消所有空间限定后的发布：从各空间 settings.skills 移除该名字，原空间仍能用全库技能，档案明确挂载不变。`skillsOutsideScope` 按全库所有挂载计算范围，仅移除一个空间的限定仍可能受别的空间限定（`src/kernel/agent/prompt/specs.ts` · 521–535）。非技能“全库”不等于给用户所有空间的读权限。全库采纳人用 `settings.manage`；普通空间管理者不能通过这个共享空间的本地身份采纳全库晋升。

| 备选 | 取舍 |
| --- | --- |
| **真实共享空间，配置其 id** | 推荐，复用全部 space_id、页面路径、材料引用和检索；配置与成员读授权要单独交办 |
| **每个实体增加 library scope 列** | 放弃，所有查询、FTS/向量、URL、引用、备份都要新增第二种寻址；超出第 4 期最小范围 |
| **向每个空间复制一份** | 放弃，多份各自修改，违背同一来源和材料不复制正文 |

这是对 §7 尚未定义的落点补充，需要评审先定。材料再次晋升必须得到原资源主人对全库范围的明确许可；先在同一条 draft 让原主人确认范围，再转 pending 交全库管理者，不扩大个人空间访问权。

### 2.7 界面和工具

**推荐沿用进化页地址**，增加“待决定 / 我提出的 / 已处理 / 变化记录”。前三种读统一接口，变化记录保留既有 evolution 数据与撤回逻辑；同一个提议卡不在同一列表重复展示。专项页仍可打开同一详情，编辑与集级回滚仍留原页面。

不直接放开 `/api/evolution` 的 owner 限制：那份返回包含私人运行、全库行为历史和检索核查。新增 `/api/proposals` 先提供成员安全的数据，前端切换后逐渐复用旧 UI。旧接口作为兼容读取不改返回形状。

| 接口草案 | 用途与服务端要求 |
| --- | --- |
| `GET /api/proposal-kinds` | 仅有效种类、label、支持的晋升层级、可创建动作；不带私人对象 |
| `GET /api/proposals?state=&space=&kind=&cursor=&limit=` | 返回 entries/next；每路先按用户可见范围过滤再取分页，用 at+kind+id 稳定游标；draft 仅给主人，pending 展示给提议人和决定者，公开成果按目标可读 |
| `GET /api/proposals/:kind/:id` | 统一详情、diff、当前可用 actions、公开 originView；skill.share 详情附原 askId/version。通知入口的可选 query `ask/version` 必须匹配该 ask，过期或重提返回失效/409；不把未获授权源正文或私人 run 混入 |
| `GET /api/skills/share-asks/:askId/proposal` | P4 在 `src/context/skills/http/personal.ts` 提供，映射逻辑归 P2 搬迁后的 `share/review.ts`；返回 `{ref,askId,version}`，version 对应保存的 shareVersion。先校验原 ask 名单与当前权限，再核对 handler、当前提议/ask 和版本；失效返回 409，不为旧卡换新凭据 |
| `POST /api/proposals` | 请求 `{kind,input}`，身份由登录解析；注册 schema 校验并生成记录；无自行指定决定名单的字段 |
| `POST /api/proposals/:kind/:id/decide` | `{version,askId?,action:"adopt"\|"reject",note,change?}`；`change` 是改过再采纳的内容，只收种类声明了 `revise` 的（`wiki-outline`），过了种类检查才写进记录并换版本，别的种类带了它返回 400；skill.share 的 version 与 shareVersion 一致，通知/旧地址进入时携带原 askId。服务校验它与当前 ask 一致，并接原名单与版本核验；列表入口也绑定同一 ask，成果由 provider 写入 |
| `POST …/submit` | host draft 主人确认公开版与落点后提交同一条记录；重新计算目标路由 |
| `POST …/withdraw`、`POST …/undo` | 只有提供方支持且用户有权时可用；undo 校验成果版本及期限；不承诺所有旧类型能撤销 |

材料条目另需 `GET /api/source-entries/:id`，返回 entryId、originalId、目标空间、按行读取的正文和墓碑状态。由 sources 的处理器按调用者检查条目和原来源限制；`src:entryId` 的引用抽屉使用这个接口，普通 src 继续原接口。`read_source` 在原件读取之前识别条目并走同一个 sources 入口，不能将 entryId 当 alias 后直接套原件的空间授权。

统一详情路由采用 `#/evolution?proposal=<kind:id>&ask=<askId>&version=<version>`，各参数分别编码。P4 的首次/到期通知生成该链接，P15 解析并把原凭据交详情和决定接口。旧 `#/ui/:askId` 经上述映射接口进入同一路由；有效映射不另建 ask。P3b 登记映射路由的成员权限规则，后端实现由 P4 独占，网页交办只消费接口。

工具推荐保留各个专项 `propose_*` 的明确 schema，全部通过同一个服务入口或原表适配者。新增 `propose_promotion` 只负责技能以外的新晋升（kind/source/to/content/note），以及 `list_proposals/read_proposal`。技能继续 `share_skill`，减少第一步兼容成本。

`propose_promotion` 的 content 由有效种类 schema 校验，工具说明通过 `omem_help` 展示种类参数；不能让模型传 from.userId、origin、approvers 或 sourceVersion。源版本由宿主读取生成。人工决定只走 HTTP/ask，不新增可以让后台 Agent 冒充有权用户自动批准的通用工具。

放弃立即删除专项工具、只留 `propose_change(kind,unknown)`：既有角色、用户档案、权限与说明都依赖它们，载荷差异也需要可读参数。工具分组仍按原用途，新增统一读/晋升说明独立成一个不超过 15 个工具的组；交结果工具保持 ROLE_TOOLS。

## 3. 拆分计划

### 3.1 波次、依赖和行为变化

每个交办按含测试与说明的 300–800 行估算；整文件移动单列，不把它当逻辑改写行数。超过上限时按下面文件边界再拆，不跨组抢改热点。

| 波次 | 交办 | 依赖与交付目标 |
| --- | --- | --- |
| **第一波，现在可开工** | P1 记录与登记骨架；P2 技能分享归层 | 两者互不依赖，P1 动通用登记与新迁移，P2 只整理现有技能流程；原 API 行为保持 |
| **第二波** | P3a 通用决定；P3b HTTP/工具/组装；P4 技能接入；P5 档案与复盘归层 | P3a 等 P1 和第 3 期身份收尾，P3b 随后；P4 等 P1/P2；P5 等 P2，不依赖新晋升 |
| **第三波，可并行** | P6 Mock/规范适配；P7 事项/提名适配；P8 AI/历史适配；P9 记忆晋升 | 等 P3/P4 的契约已用技能证过；P6–P8 与新增通路不争文件 |
| **第四波，可并行** | P10 Wiki 晋升；P11 口径晋升；P12 材料条目；P13a 宿主候选；P13b 全库落点 | P10/P11 可先接目标可读引用；要分享私人材料时再等 P12。P13a 等 P4，P13b 等第 3 期设置收尾；二者不争文件 |
| **第五波** | P14a 材料检索；P14b 引用与备份；P15 网页 | P14a/P14b 等 P12，引用验收再等检索；P15 等 API 冻结，可先按契约开发，最终验收等各提供方。网页由本人或 Opus 子代理实现 |
| **最后** | P16 验收场景 B 端到端 | 全部接入后验成员视角与管理员离线 |

| 保持的行为 | 明确新增/改变的行为 |
| --- | --- |
| 事项自动追加；技能自动生效及 7 天撤回；Mock 条目 guard；规范能力；提名自动写作；旧工具/接口参数 | 成员可安全读统一列表并由空间管理者直接决定；新四种晋升；宿主候选有 draft；材料持续共享授权；非技能全库落点 |
| 旧表、旧数据和历史迁移链；专项关着时不注册工具/提供方 | 普通档案提议通知按有权管理者路由；技能首次/到期通知改进统一详情，旧地址兼容且保留原卡权限与版本；原件详情的引用页只展示当前用户可读的页；旧卡失权后重新路由；复制型晋升可限期撤销；P2 暂保留既存逆向接缝，P5 清零 |

**测试搬迁例外**：现有测试直接 import `kernel/proposals/proposals.ts` 的技能/复盘实现。彻底消除逆向依赖需要改这些测试的 import 路径，断言与测试场景保持原样。它违反“测试文件全文不改”的字面要求，推荐允许仅导入调整；若不允许，P2/P5 暂缓搬迁，不能把内核独立算作完成。已有证据：`test/kernel/skill-share-review.test.ts` · import · 4，`test/kernel/proposals/proposal-expiry.test.ts`、`test/loops/improve/evolution.test.ts` 的同类导入。

### 3.2 每个编码交办

#### P1 记录、登记与新存储（约 550–750 行）

- **目标**：新增 types/registry/repository，按 §2.1–2.2 保存新记录、合并原表提供方；重复 kind 拒绝，开关可逆。核心迁移由本交办统一追加，包含 proposals，不预建材料条目表，不改旧迁移。
- **只动**：新增 `src/kernel/proposals/{types,registry,repository}.ts`；新增核心迁移分段与 `src/core/db.ts` 的链尾登记；按现有生成器同步 `schema/postgres/` 的基线与本版迁移；`test/kernel/proposals/{registry,repository}.test.ts`；新表 pull 声明由 P3 后接，不在此抢改。
- **不要动**：现有 `proposals.ts/share-review.ts`、identity、asks、module-list、任何 context/loops 实现与网页。
- **验收**：`test/kernel/module-migrations.test.ts`、`test/kernel/modules.test.ts`、`test/kernel/db/dialect/sql-inventory.test.ts` 不改就过；新测旧表无变化、新库/升级、重名、enable→disable→enable、两路原表提供方分页。检查 `test/structure/layers.test.ts`。
- **依赖**：无；第一波。

#### P2 技能分享从内核归回 skills（约 500–750 行，移动另计）

- **目标**：share schema、校验、请求复核与采纳归 skills；仍保存 profile_proposals 和原 ask handler。个人副本删除、版本校验、通知收件人/领域事件、直接发布条件保持；本交办保留旧链接，P4 再接统一详情。
- **只动**：`src/context/skills/skill-share.ts`，新增 `src/context/skills/share/{schema,review,apply}.ts`；移出 `src/kernel/proposals/share-review.ts` 的技能逻辑；现有 `src/kernel/proposals/proposals.ts` 将 share 校验/执行委托给 skills，替换原个人技能导入，保持已有逆向边数不增；`src/context/skills/tools/library.ts`；上述函数的直接 import 调用方。
- **不要动**：identity/recipients、profile 自动学习分支、Mock/规范、统一 HTTP、网页；共同导入改动一次交给本交办，不让其他交办改同一行。
- **验收**：`test/context/skills/{personal-skills,personal-skills-tools,web-personal-skills}.test.ts` 不改就过；`test/kernel/skill-share-review.test.ts` 只改移出实现的 import，全部原断言通过。新测源附件变动/删除、重提旧卡失效、公开版不含私稿。
- **依赖**：无；第一波。此单暂保留既存 kernel→skills 接缝，P5 搬走剩余档案实现后清零，不添加临时通用转发层。若要求每单都无逆向依赖，则 P2/P5 串行成组交付。

#### P3a 统一服务与决定（约 450–650 行）

- **目标**：接 registry，落实 §2.3 的通用读/写/决定服务，能力 Decision 与资源主人 Decision，公共 ask handler、通知和过期。提供方只负责领域校验。
- **只动**：新增 `src/kernel/proposals/{service,asks}.ts`；`src/kernel/identity/decisions.ts`；新 `test/kernel/proposals/service.test.ts`、`test/kernel/decisions.test.ts` 的新场景。
- **不要动**：`recipients.ts`、run-subjects、创建运行入口、设置层级；各领域原表与旧 API；网页。通知按显式收件人，不新增固定安装者缺省。
- **验收**：`test/kernel/skill-share-review.test.ts`、`test/kernel/asks/asks.test.ts`、`test/threads.test.ts` 原断言通过。新测来源伪造、跨空间列表、权限撤销/重新路由、版本409、两人抢答、停用种类与旧适配通知收件人/事件不变；技能链接的变化由 P4 验收。
- **依赖**：P1；第 3 期 identity 收尾。

#### P3b HTTP、工具、组装与提议备份（约 450–650 行）

- **目标**：实现 §2.7 的通用接口与工具，加载常驻 provider，新表参加 pull；为 P4 的 share ask 映射接口登记权限规则，专项 HTTP 实现归 P4。列表在各路 LIMIT 前完成授权，HTTP 和 ask 使用同一服务。
- **只动**：新增 `src/kernel/proposals/{http,tools}.ts`；`src/kernel/identity/routes.ts`；`src/kernel/peers/pull-data.ts`；`src/app/http/server.ts`；新增 `src/app/proposal-code.ts`，接 `src/app/module-code.ts`；`src/app/agent-tools.ts`、`src/agents/tool-help.ts`；`skills/omem/references/proposals.md` 与技能分组概览；新 HTTP/工具/pull 测试。
- **不要动**：decisions/recipients/run-subjects、旧 API 参数和领域表、网页；不把领域实现静态引入清单。
- **验收**：`test/kernel/module-routes.test.ts`、`test/kernel/tools/tool-help.test.ts`、`test/kernel/module-code-boundaries.test.ts` 不改就过；新测分页、旧记录版本409、伪造用户被忽略、HTTP/ask 同权、恢复模块、pull 后旧卡不可答。
- **依赖**：P3a，之后各单所说的 P3 指 P3a/P3b 都完成。

#### P4 技能作为第一个契约使用者（约 450–700 行）

- **目标**：新增 skill.share provider，旧表读取适配；统一列表和通用决定可让空间管理者处理同一条 share。补空间→全库的技能发布，保持原个人→团队“采纳后收个人副本”的取舍。空间→全库需取消该技能在所有空间上的范围限定，并保留已有使用者；有权确认范围变化后才可发布。
- **只动**：新增 `src/context/skills/proposals/{provider,promotion}.ts`；P2 搬迁后的 `src/context/skills/share/review.ts`，修改 `requestShareReview/remindShareReview` 两类通知的链接并提供 ask→ProposalRef 映射；`src/context/skills/http/personal.ts` 实现 §2.7 的映射接口；P2 的 share API 和 `src/context/skills/tools/library.ts`；`test/context/skills/proposal-provider.test.ts`、`test/kernel/skill-share-review.test.ts` 的链接断言；对应工具说明。首次/到期链接传原 askId/shareVersion，统一详情动作复用 `authorizeShare` 的名单、内容版本、过期校验。
- **不要动**：identity/asks、app 组装、profile_proposals 表、网页、宿主提示。
- **验收**：个人技能原测试不改就过；`test/kernel/skill-share-review.test.ts` 的权限、采纳、源保留、版本和收件人断言保持，只调整直接匹配 `#/ui/:id` 的链接断言，这是入口变化的测试例外。新测首次/到期通知同一详情路由且保留 ask/version、旧地址映射同 ref、失效卡409、失权/新管理者不能借旧卡采纳、同 id 的旧/新接口同状态、lead 只有空间权也能决定、私稿不出列表、全库决定须 agents.manage、space→library 不丢空间使用者。
- **依赖**：P1/P2；接 P3 后验通用 API。P9–P14 以这份 provider 作为第二个实现的参照。

#### P5 档案与复盘归层（约 600–800 行，移动另计）

- **目标**：profile_proposals 的通用档案读写归 profiles，自动学习/草稿接管/行为撤回归 improve；内核文件只留统一契约。登记 profile provider，沿用旧状态，普通提议通知按目标管理权路由。profiles 不引入 improve；自动学习由 improve 调 profiles API，通知/撤回由该环节处理。
- **只动**：`src/kernel/proposals/proposals.ts` 的剩余领域实现；新增 `src/context/profiles/proposals/{store,apply,provider}.ts`、`src/loops/improve/proposals/{learning,expiry}.ts`；`src/loops/improve/{evolution,evolution-follow,replay-skills}.ts`、`tools/proposals.ts`；`src/context/profiles/{profiles,profile-jobs}.ts`；`src/context/items/{pending,today}.ts`；`src/app/http/agents.ts` 和 `src/app/tools/skills.ts` 的领域导入。
- **不要动**：P2 share 目录、identity、通用组装、Mock/规范和网页；不改复盘自动生效的业务条件。
- **验收**：`test/context/profiles/{profiles,profile-quality,private-jobs}.test.ts`、`test/loops/improve/evolution.test.ts`、`test/kernel/proposals/proposal-expiry.test.ts`，必要时仅调整搬迁 import。新测管理员收件、成员只看安全提议、旧复盘获益延期/7 天撤回不变；逆向依赖只减。
- **依赖**：P2，P3 后接统一决定；整文件移动拆独立提交，不混入权限逻辑。

#### P6 Mock 与规范原表适配（约 500–750 行）

- **目标**：各模块登记 provider，返回标准摘要、diff、能力决定与原结果；调用现有采纳器。原规范/Mock 可采纳人集合不变。
- **只动**：新增 `src/loops/mocks/proposal-provider.ts`、`src/loops/uidesign/proposal-provider.ts`；各自 `tools/index.ts`、原 `proposals.ts/spec-proposals.ts` 和专用 HTTP 的执行边界；新 provider 测试。
- **不要动**：manifest 运行时 import、表名/旧迁移、identity、app、旧 guards/revision 算法、网页与 Chrome。
- **验收**：`test/loops/mocks/mocks-proposals.test.ts`、`test/loops/uidesign/uidesign-spec.test.ts`、`test/kernel/module-off.test.ts` 不改就过。新测另一字段改动可采纳、同条 guard 409、原能力用户仍可采纳、模块关闭不列 kind/数据/动作、恢复再列；公开旧表未知身份不伪造。
- **依赖**：P3/P4。两份模块实现可分给两个编码交办，注册文件归各自，不需要动同一个中心清单。

#### P7 事项与沉淀适配（约 500–700 行）

- **目标**：items provider 保留追加进展和个人归属；distill provider 区分待人决定与写作中。通用采纳 owner 提名只是授权排写作，成果由 settle_nominations 更新。工作页取 `/api/work` 返回的 `pending`（与 `GET /api/pending` 同源 `pendingView`），保留“需要你处理”中的“在别的页面等你确认”快捷入口，与统一列表去重合并；两路都映射到同一 `ProposalRef(kind,id)`，不新建记录或迁走 pending 接口。
- **只动**：新增 `src/context/items/changes/proposal-provider.ts`、`src/context/wiki/distill/proposal-provider.ts`；`items/changes/update-proposals.ts`、`items/tools/proposals.ts`；`src/context/items/pending.ts` 的 `pendingView` 在 `add("item-update", ...)` 生成的动作上补同一提议标识和详情链接，让两个 HTTP 入口一起取得；`wiki/distill/nominations.ts` 的领域执行器；`src/context/metrics/http.ts` 的提名边界。
- **不要动**：画像事实、身份缺省清理、定时写作策略、已有工具 schema、表名和源数据、网页。
- **验收**：`test/context/items/item-evidence.test.ts`、`test/context/sources/source-findings.test.ts`、`test/context/wiki/{distill,distill-limits}.test.ts` 不改就过。新测 `/api/work` 的 `pending` 与统一列表返回同一事项提议标识、采纳后两路同时消失、self 不读其他人的 pending；另断言 `GET /api/pending` 与同一用户 `/api/work` 的 `pending` 同源。自动 apply 不弹待决定、管理者不能替资源主人改私有事项、processing 无采纳按钮、扩大读者必须经源主人确认、放行到写成全流程仍归原批次。
- **依赖**：P3/P4；`pending.ts` 等 P5 搬迁完成再改；若与第 3 期这些入口仍重叠，后置，仅新增 provider 先做。

#### P8 AI 规则与历史来源适配（约 300–500 行）

- **目标**：AI run/ask 同一条记录列表，调用原确认 handler；进化已有历史用只读桥接，命令旧提议仅历史。不给历史记录复活的动作。
- **只动**：新增 `src/kernel/agent/prompt/policy-proposal-provider.ts`、`src/loops/improve/proposals/history.ts`；`ai-policy-proposal.ts` 的结果读取边界、`command-learning.ts` 的只读导出；新测试。
- **不要动**：AI 配置保存算法、个人设置、operation-rule/预查等新迁移、旧提议表、网页、evolution 主实现（归 P5）。
- **验收**：`test/kernel/agent/backends/ai-policy-proposal.test.ts`、`test/loops/improve/command-learning.test.ts` 不改就过。新测各人的列表不串、规则 revision 变409、同一 ask 不重复创建、旧命令记录 actions 为空。
- **依赖**：P3/P4；AI 身份入口等第 3 期完成。

#### P9 记忆晋升（约 450–700 行）

- **目标**：实现 §2.5 的复制与目标更正、公开依据和撤销；不给团队记忆继承个人 user/agent 归属。所有质量检查从原入口复用。
- **只动**：新增 `src/context/memory/proposals/{promotion,provider}.ts`；原 `store.ts/quality.ts` 的可复用写入边界；新 `test/context/memory/promotion.test.ts`；工具种类说明。
- **不要动**：记忆召回策略、后台复核身份、folder 规则、核心迁移、网页；不覆盖源记忆，不拿 supersede 的空间固定行为做跨空间移动。
- **验收**：`test/context/memory/{memory-quality,memory-recall-scope,memory-folders}.test.ts` 不改就过。新测源保留/目标新 id、mem 来源链、个人偏好团队化、来源/目标变动409、目标 supersede、仅撤新成果、团队看不到私稿。
- **依赖**：P3/P4；不依赖 Wiki/材料通路，先以目标可读依据验证。

#### P10 Wiki 页晋升（约 450–700 行）

- **目标**：复制或合入确认版，处理裸 links、target hash、aliases 和来源展示；保留写作核对边界，不把旧页复核状态复制过去。
- **只动**：新增 `src/context/wiki/proposals/{promotion,links,provider}.ts`；`pages/storage.ts/store.ts/verify.ts` 可复用边界；新 `test/context/wiki/promotion.test.ts`。
- **不要动**：生成规划/后台身份、画像卡特殊处理、共享空间配置、材料读取、网页和核心迁移。
- **验收**：`test/context/wiki/{wiki-page-asof,wiki-tree,wiki-verify}.test.ts` 不改就过；新测裸链接映射、显式跨空间且不可读时阻止、原 aliases 保留、新页无私有运行、同 slug 合入 guard、undo 不盖新改动。检索读到目标页。
- **依赖**：P3/P4；P9 已证记录形状；私人 src 的共享映射等 P12/P14。

#### P11 口径晋升（约 350–550 行）

- **目标**：按完整表名或其他对象的名称、别名查重，确认完整团队版定义，写目标 work 材料，保存新 src 与原来源链。
- **只动**：新增 `src/context/metrics/proposals/{promotion,provider}.ts`；`definitions.ts` 查重边界；`sources/work.ts` 给带 guard 的 replace 和受限 undo；新 `test/context/metrics/promotion.test.ts`。
- **不要动**：Wiki 存储、材料原件 store、数据采集/查数流程、核心迁移、网页；不移动源 work、不复制 expires/私人 item 链接。
- **验收**：`test/context/work/work-files.test.ts`、`test/context/metrics/metrics.test.ts` 不改就过；新测对象别名撞名、目标 hash409、原记录留存、新目标进 listDefinitions、源与目标 src 可读范围不同、撤销不影响原文件。
- **依赖**：P3/P4/P9；与 P10 可并行。只有需晋升私人材料引用的用例等 P14。

#### P12 材料条目与授权（约 550–800 行）

- **目标**：创建指向同一原件的条目、显式持续分享授权、按源限制读取/撤销、目标间再次晋升；采纳不插入第二份 sources.text。
- **只动**：新增 `src/context/sources/shared/{entries,access,promotion,provider}.ts` 和 `http/shared-entries.ts`；`tools/resolve.ts` 的条目解析；`src/kernel/identity/visibility.ts` 实现 §2.5 的 `sourceVisibleViaEntry`、`sourceReadable` 可选空间与 `hitFilter/visibleHits` 可选解析回调，共用原件权限判断。source_entries 由本交办新增核心迁移分段并在 `src/core/db.ts` 链尾登记（P1 已完成，无同波争抢）；按现有生成器同步本版 PostgreSQL 基线/迁移；新 `test/context/sources/shared-entries.test.ts`。原件 `store.ts` 的 getter 直接复用，P14a 接 `read_source`。
- **不要动**：page_cites 及 entry_id 迁移（归后置 P14b）、现有 restricted/viewer/飞书判定规则、身份缺省与创建运行入口、upsert/归档策略、source_aliases 数据、全文检索实现、网页；P14 接索引与引用。
- **验收**：`test/context/sources/source-duplicates.test.ts`、`test/kernel/identity/visibility.test.ts` 不改就过。新 `shared-entries.test.ts` 测同 originalId 两空间条目、正文只有一份、目标外不可读、原件新增内容的持续授权；读者无原件空间权但有目标空间权时，restricted 按原 viewer 名单放行/拒绝，目标管理者不自动获得 viewer；飞书按原件设置、读者连接及来源权限放行/拒绝，`"check"` 复用异步核对，未知权限无正文；perReader 原件禁止条目创建/读取。再测单条撤销/源删除、全库再分享必须有源范围许可。
- **依赖**：P3/P4/P9，材料共享方式评审已定。`visibility.ts` 与第 3 期重叠，等身份收尾后归 P12；仅扩展条目只读入口，旧调用行为不变。

#### P13a 宿主发现的候选（约 350–500 行）

- **目标**：used 提示写 draft，经主人选择落点/确认版后提交同一记录，保留原用量去重和多人相近通知。
- **只动**：`src/context/skills/skill-promote.ts`、新增 `skills/proposals/hints.ts`；新候选测试与技能说明。
- **不要动**：setting-levels 的层级模型、个人技能正文、AI 付费/身份、创建运行入口、原相似算法、网页；不自动发布多人相近技能。
- **验收**：`test/context/skills/skill-promote.test.ts` 原用量/去重断言通过；新测 draft 仅给主人、提交同 id 转 pending、未确认不通知管理者、多人相近不自动公开、disabled 提示不写记录。
- **依赖**：P3/P4；个人空间权限收尾。

#### P13b 非技能全库落点（约 400–600 行）

- **目标**：配置真实共享空间并按原权限给成员读；全库采纳用实例能力，跨层再次分享保留源主人授权范围。
- **只动**：新增 `src/kernel/proposals/library-target.ts`；`src/core/config.ts`、`src/core/users.ts` 的成员建立/停用读授权边界；设置 HTTP；全库配置/授权测试和对应说明。
- **不要动**：setting-levels 模型、AI 付费/身份、创建运行入口、skill-promote、网页；不授予其他空间读权。
- **验收**：`test/kernel/run-identities.test.ts`、`test/kernel/asks/asks-settings-http.test.ts` 原断言通过；新测全库解析到真实空间、新成员/停用读授权、仅空间管理者不能采纳全库、原主人只授权某空间时禁止再次晋升。
- **依赖**：P3；第 3 期设置/个人空间边界收尾；全库表示方式评审已定。

#### P14a 材料检索与读取（约 650–800 行）

- **目标**：落实 §2.5 的显式 entrySources 放行，只在 search 内按 opts.userId 经 sources 条目 API 重算，调用方不能传；LIMIT/top-k 前只增加授权原件，不扩大个人空间范围。命中投射到目标条目，保留原 chunks/向量和行号；网页/Agent/聊天接入，CLI 保留原件，联邦 shared 通路排除条目及摘要。全文、向量与计数同一语义。
- **只动，查询/全文**：`src/context/search/{text-index,sqlite-text-index,search,present,text-reindex}.ts`；`src/context/search/postgres/{postgres-text-read,postgres-text-index,postgres-bm25-text-index,postgres-pg-textsearch-index}.ts`。TextVisibility 增加 entrySources，TextQuery 经 visibility 传入；SQLite 与 PostgreSQL 公共过滤实现“空间或 entryOriginals”，三个 PG query 入口的空范围判断一起对齐。sourceIds 不充当额外放行，命中投射和 excluded 条目放行在 search.ts；所有原件删除/种类/可见性限制保留。
- **只动，向量/读取与入口**：`src/context/search/vectors/{embeddings,vectors}.ts`；`src/context/search/{read-process,read-worker}.ts` 的向量请求与执行；`src/app/tools/search.ts`、`src/app/http/search.ts`、`src/loops/chat/commands/knowledge.ts` 的可见性消费与条目显示；新 shared-entry 查询/入口测试及 `test/context/search/shared-entry-federation.test.ts`。vectorSearch 从当前线程到 worker 传同一映射，VectorIndex 在筛候选和 top-k 前放行指定原件的 chunk；不把整个个人空间传进普通 spaces。`hitFilter/visibleHits` 的条目命中通过 P12 的可信解析回调调用 `sourceVisibleViaEntry`，读取用带条目空间的 `sourceReadable`，普通原件不变。入口只传登录用户和范围，不生成或接收 entrySources。直接测试 embedder 与真实 worker 路径都覆盖。
- **不要动**：P12 的条目权限规则及 `identity/visibility.ts` 实现、`src/kernel/peers/federation.ts`、`src/app/cli/sources.ts`、页面复制策略、向量模型、旧表名、网页。联邦继续传 shared，search 内排除条目；CLI 缺省 userId 不接条目。P14a 消费 P12 新只读入口，引用与 pull 归 P14b。
- **验收**：`test/context/memory/memory-recall-scope.test.ts`、`test/context/search/text-index/{text-index,text-index-postgres,text-index-pg-bm25,text-index-pg-textsearch}.test.ts`、`test/context/search/{vectors,embeddings,search-process}.test.ts`、`test/kernel/peers/federation.test.ts` 原断言通过。新测网页/Agent/聊天按同一用户返回 entryId/目标空间，CLI 缺省 userId 无条目；伪造 spaces 不授予读权、HTTP/工具不能传 entrySources、显式空范围不放行。同一条目全文/向量命中只计一次，多条目及原件同时命中不重复，原件空间其他材料不出现且不进计数，sourceIds 仍限制结果，read_source 行号，撤销条目后不再命中；SQLite、PG 三个排序提供方与向量 worker 同口径。
- **联邦新测**：在 `shared-entry-federation.test.ts` 创建团队空间条目指向个人 restricted 原件，团队空间共享给服务账号；调用真实 `fedSearch`，断言无 entryId、无该原件摘要，原件普通允许共享的命中仍返回。同时断言 `fedSource(entryId)` 为 404，原件的 keptHere 限制仍生效；用共享空间内的普通原件作正例，防止靠整批返回空通过。
- **依赖**：P12；与 P10/P11 的目标可读引用用例合验。外部来源可见性仍按原规则，查询之前过滤。超过 800 行时按查询/worker 与入口消费/回归拆成两个串行提交，search.ts 只归查询提交，入口提交依赖它，不争热点。

#### P14b 材料引用与跨设备映射（两份串行子单，各约 350–700 行）

- **目标**：团队页、记忆和共享线接受合法条目，越权引用拒绝。`page_cites.source_id=originalId`，新增 `entry_id=entryId|null`；hash/行号/anchor 跟原件，对外正文仍用 src:entryId。已有原件“被引用”、计数、覆盖率、保留与写作源收集继续有效；撤销与删除分别说明。
- **只动，P14b-1（约 350–550 行）**：新增核心迁移分段与 `src/core/db.ts` 链尾登记，仅追加 nullable entry_id，同步 `schema/postgres/{baseline.sql,columns.json,migrations/<本版>.sql}` 及相关基线；`src/kernel/peers/pull-data.ts` 的双 ID/正文/行号映射与 source_entries 声明；迁移、pull 新测试。P12 的 source_entries 迁移先完成，不同时改链尾；page_cites 不新增业务 pull 声明，目标按文件重建。
- **只动，P14b-2（约 450–700 行），sources**：`src/context/sources/links/{cite-anchors,duplicates,reach}.ts`；P12 新源 HTTP 的引用响应；`src/context/sources/http/read.ts` 的 citedBy 仅补当前用户可读页面过滤。`citationReach` 读取原件 source_id 和可空 entry_id，有 entry 时按条目目标空间、有效持续授权、撤销和源限制判断，不能按原件个人空间判；无 entry 走原逻辑。相同原件不同条目分别授权；anchor 的版本关联保持 originalId。
- **只动，P14b-2，Wiki**：`src/context/wiki/pages/storage.ts` 的 `resolveSourceRef/indexPage/pageContext/listPages`；`src/context/wiki/checks.ts` 的 `citeIssues`；`src/context/wiki/tools/pages.ts` 的共享页预检；`src/context/wiki/verify.ts` 的 `citedExcerpts` 与写作条目摘录；`src/context/wiki/store.ts` 的 `confirmPage/staleDetail` 及移动/重写引用边界。入口授权后解析并保存 originalId/entryId，keep 保留每条引用的 entry_id 与旧 hash；不能把一个原件的不同条目凭据混成一个。正文摘录保留 entryId，版本 join 继续用 source_id。页面展示先核对条目授权；撤销提示“分享条目已撤销”，原件删除提示“原材料已删除”。
- **只动，P14b-2，记忆/事项**：`src/context/memory/quality.ts`、`src/context/items/work/evidence.ts` 的引用校验；`src/context/items/members/shared-lines.ts` 的 `readableIn/copyIn`；条目引用/原件消费者的新回归测试。共享线按条目目标空间与有效授权处理 source_refs/item_materials，可读时返回 entryId，正文只有一份。
- **不要动**：P12 权限、P14a 搜索、identity/visibility、网页、旧迁移、旧表名和旧数据。§2.5 列出的 cites.ts、work.ts、coverage.ts、browser-context-query.ts、space-candidates.ts、homing.ts 以及 verify 的原件 cited 收集不加 ID 解析层；chat-brief.ts 不扩大私人派生记录权限。展示过滤只动上面点名的边界。
- **已有验收**：`test/context/sources/source-duplicates.test.ts`、`test/context/sources/citations/cite-anchors.test.ts`、`test/context/wiki/{wiki-checks,wiki-verify,wiki-coverage}.test.ts`、`test/context/work/work-files.test.ts`、`test/context/sources/chat/chat-brief.test.ts`、`test/context/sources/import/homing.test.ts`、`test/adapters/remote/browser/browser-context.test.ts`、`test/context/items/lines/shared-lines.test.ts`、`test/kernel/peers/pull.test.ts` 原断言通过。
- **新增验收，P14b-1**：SQLite 新库/旧库升级、旧行 entry_id 默认 null；PostgreSQL 增量迁移与基线一致。准备副本时分别断言 source_id/entry_id、正文引用和原件行号的映射，既有真实 pull 用例保持。双 ID 页面索引由 P14b-2 接通后，再从真实 pull 验 source_entries.source_id/page_cites.source_id 指向本机原件、entry_id/正文指向本机条目；增量与全量均验。最终合验还测撤销同步及目标设备重新授权，旧 ask/权限缓存不可复用，副本映射用例不代替这项验收。
- **新增验收，P14b-2**：从实际 `write_page` 保存 src:entryId，索引同时存 originalId/entryId；原件详情“被引用”能查到有权看的团队页，越权页不展示；citeCounts/coverage 有效，workFileHeld 保留只被该团队页引用的原文件；原件可读时 cited/chatBrief 保持，仅条目可读时写作拿到合法行摘录且不带私人画像/findings。再验旧引用 null 不变、同原件多条目不串授权、citationReach/核对摘录、撤销与原件删除不同提示、越权 entry 保存仍 400、共享线/remember/事项同权、原件移动和行变化可跟踪。
- **依赖**：P14b-1 等 P12 和 P3b 的 pull；P14b-2 等 P14b-1、P9/P10，并与 P14a 最终合验。两子单分别提交，迁移与 pull 文件只归 P14b-1，Wiki/共享线与展示文件只归 P14b-2；保持原 P14b 的文件边界，不并行争热点。

#### P15 网页独立交办（约 600–800 行）

- **目标**：由本人或 Opus 子代理实现统一进化页的成员提议列表、diff、来源、权限动作、期限/冲突提示；材料/记忆晋升的公开来源能打开。保留既有行为变化历史。工作页取 `/api/work` 返回的 `pending`（与 `GET /api/pending` 同源 `pendingView`），继续在“需要你处理”中的“在别的页面等你确认”展示快捷入口；与统一提议数据按 `ProposalRef(kind,id)` 去重合并，同一页只展示和计数一次，打开同一统一详情。
- **只动**：`web/src/modules/improve/{views/Evolution.vue,components/EvolutionFeed.vue,components/EvolutionCompare.vue}`；新增统一 proposals lib/详情组件，接 §2.7 的 proposal/ask/version 路由；`web/src/modules/asks/views/UiItem.vue` 的 skill-share 兼容桥接；`web/src/modules/work/components/WorkWaiting.vue` 与工作页待处理数据装配；技能页的晋升入口、`web/src/ui/citations/CitationDrawer.vue` 的公开 originView 入口；本模块路由/导航权限；相关前端测试。
- **不要动**：后端 provider、identity/API 权限、原工具、数据模型和任务调度；不交给 traex/codex 实现。
- **要的接口**：§2.7 全部接口与 `/api/me`、`/api/source-entries/:id`；P4 的 `/api/skills/share-asks/:askId/proposal` 映射返回原 ref/ask/version，后端文件归 P4，P15 不补后端；`/api/work` 的 `pending` 带 P7 在 `pendingView` 动作上补的同一提议标识和详情链接；各类详情可选的结构化 diff；成果响应中的 promotion 来源；旧 `/api/evolution` 作为当前用户获授权的历史来源。服务器统一计算 actions，前端不能按角色名猜权限。
- **入口验收**：首次通知、到期通知和旧 `#/ui/:askId` 都进入同一详情并展示 diff/actions；桥接保留原 ask/version。重提或过期的旧地址显示失效或409，不跳到新版本继续采纳；失权保持原拒绝。没有 evolution 路由的飞书 Web 入口需打开完整站点的同一详情，不能退回一张可绕过版本校验的确认卡。
- **验收**：先读 omem-design，跑 uidesign_lint、网页类型检查和既有相关测试；新测从 `/api/work` 的 `pending` 与统一列表装配同一事项提议时，工作页“需要你处理”中的“在别的页面等你确认”只展示和计数一次，采纳后刷新移除。保留一条 `GET /api/pending` 与 `/api/work` 的 `pending` 同源的断言，网页取数仍走 `/api/work`。用演示数据跑 `node scripts/screens.ts <url> <dir>` 的 1440/390 宽度，留有权/只读/私有 draft/409/过期/撤销截图。卡片如改版则用 `scripts/card-preview.ts`。原测试与截图数据不带真实信息。
- **依赖**：P3/P4 冻结接口，先由 P4 交付通知链接与 ask 映射再接旧地址，最终等 P6–P14；P5 改后端热点不与此争文件。

### 3.3 热点文件归属表

| 文件/目录 | 同一波唯一归属 | 与第 3 期重叠、规避 |
| --- | --- | --- |
| 新 `kernel/proposals/types/registry/repository`、核心迁移末尾；PostgreSQL 基线/本版迁移 | 第一波 P1；第四波 P12 仅建 source_entries；之后 P14b-1 独占 page_cites.entry_id | 三单顺序追加，P14b-1 依赖 P12；迁移编号由宿主同步后确认，不改第 3 期已加的列和旧行 |
| 旧 `kernel/proposals/proposals.ts` | 第一波 P2；第二波 P5 | 技能权限在第 3 期刚收尾，先按当前版本抽出；P4 只动新 skills 文件 |
| `kernel/identity/decisions.ts`；`routes.ts` | P3a；P3b | 明确重叠，等身份收尾再动；`recipients.ts/run-subjects.ts` 本期不改 |
| `app/module-code.ts/agent-tools.ts/http/server.ts/proposal-code.ts`、tool-help | P3b | 组装热点；各 provider 只导出登记，P3b 一次组装 |
| `app/http/agents.ts/app/tools/skills.ts`、improve 主文件 | P5 | 原提议通知和缺省用户有交叉；先搬再接决定，不与 P3 同波抢改 |
| `context/skills/share/*/tools/library.ts`；`context/skills/http/personal.ts` | share/review.ts 第一波 P2 搬迁，第二波 P4 修改两类通知/映射；personal.ts 映射仅归 P4 | 主体与个人技能能力先复用现结果；P15 等 P4 映射接口，不改创建运行 |
| `loops/mocks/*proposal*/tools/index.ts/http.ts` | P6 的 Mock 子单 | 无身份入口共享改动 |
| `loops/uidesign/*proposal*/tools/index.ts/http/spec.ts` | P6 的规范子单 | 同步能力绑定只在模块实现，不改 manifest 热点 |
| `context/items/changes/*/tools/proposals.ts`、wiki/distill/nominations；`context/items/pending.ts` | P7；pending 先归 P5 搬迁，之后归 P7 | 不同波串行；第 3 期整理/事项身份若仍改同文件，则延后 |
| `kernel/agent/prompt/ai-policy-proposal.ts`、command-learning 读取 | P8 | AI 起草受益人和权限有重叠，后置 |
| `context/memory/store.ts/quality.ts/proposals/*` | P9；quality 后归 P14b | 不同波串行；memory maintenance 的主体在第 3 期，不改后台创建者 |
| `context/wiki/pages/storage.ts/store.ts/verify.ts/proposals/*` | P10；storage/store/verify 后归 P14b | 不同波串行；第 3 期写作复核入口先收尾，再接复制与 entry 引用 |
| `context/metrics/definitions.ts/proposals/*`、sources/work.ts | P11 | P7 仅动 metrics/http，不碰此组 |
| `context/sources/shared/*/http/shared-entries.ts/tools/resolve.ts`；`kernel/identity/visibility.ts` | P12 | visibility 等第 3 期收尾，新增条目只读函数与可信回调，共用原件判定；P14a 只调用。`store.ts` 的 captureUserId/来源归属不动，复用原件 getter |
| skill-promote.ts；`core/config.ts/users.ts`、设置 HTTP | P13a；P13b | 配置入口等设置与个人空间权限收尾，两单不争文件 |
| search/text-index/sqlite-text-index、postgres/text-read 与三个索引提供方；vectors/embeddings/vectors、read-process/read-worker；`src/app/tools/search.ts`、`src/app/http/search.ts`、`src/loops/chat/commands/knowledge.ts` | P14a | search 内重算映射，入口只消费；保持第 3 期传入用户，消费 P12 的 sourceVisibleViaEntry 与 hitFilter/visibleHits 条目回调，不改其权限实现 |
| `src/kernel/peers/federation.ts`、`src/app/cli/sources.ts` | P14a 明确不改；只拥有新增入口回归测试 | 联邦的 shared 参数使 search 排除条目；CLI 缺省 userId 保留原件。联邦新增测试在 `test/context/search/shared-entry-federation.test.ts`，不与 P14b 的 pull 文件重叠 |
| `kernel/peers/pull-data.ts` | P3b 先接提议；之后 P14b-1 接条目及双 ID 映射 | 不同波串行；原件与条目分别映射，目标重新授权 |
| sources/links 的 cite-anchors/duplicates/reach；`sources/http/read.ts`；wiki/checks.ts/tools/pages.ts；items/work/evidence.ts/members/shared-lines.ts | P14b-2 | P9/P10 完成后再改其 quality/storage/store/verify；read.ts 只加引用页的可读过滤；复用第 3 期身份 |
| cites.ts、work.ts 的 workFileHeld、coverage.ts、browser-context-query.ts、space-candidates.ts、homing.ts、chat-brief.ts | P14b 只加相关回归测试，原件查询不改 | P11 仍独占 work.ts 的写入改动；source_id 语义保持，不添加大范围解析层 |
| improve 网页、工作页 WorkWaiting/待处理装配、技能入口、CitationDrawer；`web/src/modules/asks/views/UiItem.vue` | P15 | UiItem.vue 仅归 P15，消费 P4 的后端映射，接旧分享地址；仅网页交办拥有，其他编码单不得改 |
| 场景 B 新 `test/e2e/proposals-team.test.ts`、专用演示 fixtures；`scripts/doc-screens.ts` 的场景数据/启动回执 | P16 | 最后落地，仅测试和演示支持，不补业务实现；不改 Vitest include |

**第一波只有 P1/P2**。P2 不创建新记录，也不依赖 P1 类型。它先移领域实现、保留已有一处 kernel→skills 接缝，P5 消除；这是分批搬迁的临时例外。要求每单都完全符合分层时，两单串行交付，第一波仅 P1。

### 3.4 P16：最后一个交办，场景 B 端到端（约 500–750 行）

**目标**：三个真实登录用户，安装者/实例管理员全程离线；成员提出技能，空间管理者从统一界面采纳；成员自己的审批与后台成果仍归成员。它是本期最终交付门槛，不能用直接调用 applyProposal 的单测替代。

**只动**：新 `test/e2e/proposals-team.test.ts` 和专用演示 fixtures/报告收集；`scripts/doc-screens.ts` 仅补场景 B 数据和测试需要的启动回执。沿用 Vitest 与已装的 playwright 库，文件名匹配 `test/**/*.test.ts`，不改 `vitest.config.ts` 的 include，不安装新框架。不要动业务实现。依赖 P3–P15，第 3 期场景 B 身份测试完成。

**启动与命令**：先 `pnpm run build` 生成待验网页；复用 `node scripts/doc-screens.ts --serve` 的演示数据启动，由测试管理临时服务的地址、令牌、退出和清理。浏览器按 `scripts/screens.ts` 的 `CHROMIUM`/playwright 选择：设置 CHROMIUM 时传 executablePath，否则用 playwright 默认 chromium。运行 `pnpm exec vitest run test/e2e/proposals-team.test.ts`；耗时步骤在本用例设置 timeout，不放宽全库配置。

**浏览器缺失**：本文件会被普通 `pnpm test` 收集。收集时先按上述选择检查 `CHROMIUM` 或 `chromium.executablePath()` 对应的可执行文件是否可用；缺失时用 `test.skipIf` 跳过场景 B，在启动演示服务和浏览器之前生效。报告显式写“未执行：无可用浏览器”，记录缺少的是 CHROMIUM 配置路径还是 playwright 默认浏览器，并列出执行数 0、跳过数及原因。环境安装浏览器后重跑才能取得场景 B 验收通过；文件可用却启动失败、服务失败或断言失败，按失败报告，不转成跳过。实现时新增“缺失时跳过且有回执”和“可用后实际执行”两条环境验证，保留 §4.1 的运行环境未确认项。

**依据**：`vitest.config.ts` · `test.include/testTimeout` · 6；`scripts/doc-screens.ts` · `App.open/startServer/serveOnly/cleanup` · 87、2560–2597；`scripts/screens.ts` · `chromium.launch` · 10–20。仓库当前没有 Web 的 test/e2e 入口，P16 新建测试文件；复用的是演示服务与浏览器启动方式。浏览器请求走真实服务，提议/审批接口不由 page.route 伪造响应。

| 顺序 | 用户真实入口与断言 |
| --- | --- |
| **1 建场景** | 共享空间有成员与本地管理者，第三人是实例管理员；三人独立登录/令牌，不借管理员身份。关闭管理员在线连接，保留其角色；不是删除管理员来改路由 |
| **2 成员提** | 从“我的技能”编辑公开版并提给空间。核对统一页显示同一 pending 记录，管理者收到自己的通知，管理员没有这项决定；私有原稿、附件版本与运行内容不出给管理者 |
| **3 管理者采纳** | 从管理者收到的首次通知实际 href 进入统一详情，核对 ref/ask/version、正文/diff/actions 后采纳，不直接拼进化页地址替代通知。核对 `_skills` 和空间挂载、原个人副本收掉、同一原表状态、采纳人、成员收到唯一结果；重答409。另建待采纳样例，触发到期提醒并从其 href 验同一路由；访问保存的旧 `#/ui/:askId` 验同一详情及失效/409。业务接通由 P4/P15 完成，P16 只补测试与演示支持 |
| **4 冲突与失权** | 原附件改后旧版本采纳409，源保留；重提旧卡失效。管理者被撤权后旧按钮失败，新管理者需新卡；两人并发只有一次写入 |
| **5 成员自己的审批** | 从成员对话触发一项项目已有的真实工具审批入口，卡只给成员；管理员离线不影响成员回答。沿用第 3 期授权测试所用无外部副作用操作 |
| **6 成员后台任务** | 从成员真实页面/对话排一个已有后台任务，核对运行受益人/身份/付费人与成员授权一致、结果只给成员。模型执行用已配置的测试后端时，报告明确区分真实调度链与测试模型 |
| **7 四种晋升** | 同一成员依次提记忆、Wiki、口径、材料，管理者在同一列表决定；检查源保留、目标可检索/可读、来源展示、不可读链接阻止、材料正文单份及撤销条目 |
| **8 全库与现有部署** | 空间管理者无全库权，不能擅自扩全库；管理员恢复后按明确源范围许可采纳。全开回归保持旧 assertions；模块关闭时统一页无该种类动作 |

**验证回执**：分别报网页/HTTP/真实调度/测试模型覆盖及通过、失败、跳过数；无浏览器的跳过单列“未执行”和原因，场景 B 保持未验收。不要把 helper 或 mock 模型称作真实外部模型验收。截图、报告和关键日志放 `$OMEM_ARTIFACTS/P16/`，可按实际交办修改项改目录；不导出真实登录信息。现有 `test/kernel/skill-share-review.test.ts` 已有 HTTP 层用例覆盖技能主路径，新测试补浏览器入口、统一列表和后台三主体。

## 4. 没确认的地方与方案调整

### 4.1 没确认的地方

| 事项 | 还差什么；推荐 |
| --- | --- |
| **第 3 期最终版本** | 本文基于起点 commit；身份和设置仍在同仓库推进。实施前由宿主 sync_branch 合入其最终结果，再核对热点；不从其他工作分支自行覆盖身份文件 |
| **材料持续共享** | 没有原件历史正文接口可供 frozen entry 读取。推荐主人明确授权共享整份原件最新版；若要逐版授权，先做原件版本存储再接材料晋升 |
| **全库定义** | 当前没有非技能全库落点。推荐配置真实共享空间，配成员读授权；这会新增设置与成员入口的代码，等第 3 期收尾 |
| **匿名旧来源** | Mock 与部分历史记录没记录人，run 可能已清理。推荐显示未记录，不从当前登录者或固定安装者补造历史 |
| **统一页结构化预览** | Mock/规范的数据量与现有前端差异较大。推荐统一摘要/diff，原专项深编辑保留；网页实施者先拿演示数据验手机长文本 |
| **E2E 的运行环境** | 已有 playwright、Vitest 和截图脚本；没确认交付环境可用的浏览器及后台测试后端。推荐沿用项目依赖，P16 运行时明确记录真实模型或测试模型 |
| **Git 与 DB 恢复** | 当前文件采纳不跨两者原子提交。推荐为新晋升测写入失败后的核对；不能据文档静态盘点认定所有文件型采纳可安全重试 |

### 4.2 restructure.md 要修正或补充的地方

| 位置 | 现状/补充 | 推荐调整 |
| --- | --- | --- |
| **§1.5 六表加技能** | 档案与 share 共用 profile_proposals；人物画像是 profile_facts；命令旧提议退役；AI 是 run/ask | 按 §1.1 列“现行提议、写作候选、直接事实、历史”四种职责，不按表数描述完成量 |
| **§7 三种来源** | 宿主现有用量仅通知，没有可采纳团队版 | 增加 draft→源主人确认→目标管理者决定，同一记录，不扩大私人内容读者 |
| **§7 材料指同一原件** | 当前 move/alias 不能实现两个空间条目；未来更新范围也未定义 | 新 source_entries 与读取/检索授权；先定持续共享或冻结版本，推荐持续共享整份原件 |
| **§7 引用保持有效** | 页面引用索引、计数、覆盖率和保留判断共用 source_id 的原件含义 | 保留 originalId，新增可空 entry_id 承担条目授权；增量迁移归 P14b，原件查询复用，展示路径另核对权限 |
| **§7 记忆来源指个人那条** | 存来源 ref 可行，目标读者打不开私有原条 | 保留来源链，另展示主人确认的公开依据；不授予个人空间读权 |
| **§5.2 口径是页面版本** | 现行口径存 work 材料，按 src 引用；定义注释里的 Git 历史与实际写入不符 | 按 work 存储/完整 replace/只留最新正文写契约；不要给 P11 派成 Wiki 页迁移 |
| **§7 先统一界面和工具** | 进化已有七路历史，仍安装者专用；专项 schema 有实际使用者 | 复用地址，新增安全 proposals API；保留专项工具，增加通用晋升与统一读取 |
| **§11 行为不变** | 新晋升、通知路由、draft、材料共享和全库读取会变；彻底归层需改测试 imports | 把这些行为变化与仅导入调整明确写进交办，旧断言不改；其他回归保持全文不变 |

### 4.3 建议先定的选择

| 选择 | 推荐项 | 放弃的备选与影响 |
| --- | --- | --- |
| **新记录存哪** | 新 proposals 表只装新通路，旧表 provider 适配 | 全部只读视图缺新通路存储；一次并表会混进原专项状态 |
| **材料更新怎样共享** | 主人明确持续授权整份原件，目标条目指最新内容 | 冻结需要新增原件版本存储；仅保存 hash 会失去可读正文 |
| **页面引用存储** | source_id 保留 originalId，新增可空 entry_id；对外用 src:entryId，授权与版本关联分开 | 增加一列和一条迁移；把 source_id 改存 entryId 会要求十来处读取方改解析，并影响原件保留与统计 |
| **非技能全库落点** | 指向一个真实共享空间，读授权单独维护 | 实体全库 scope 列需要重写查询；向各空间复制形成多份 |
| **归层与原测试** | 允许移出实现的测试只改 import，断言不变；P2 的既存逆向接缝在 P5 清零 | 完全不改测试则 P2/P5 保留旧路径；要求每个提交都无逆向依赖则两单串行交付 |
| **界面和工具** | 进化页承接安全统一列表，专项提议工具保留，补 propose_promotion | 直接放开旧 evolution 会暴露历史；删所有专项工具增加角色/档案迁移成本 |
| **分享通知入口** | 采用方案①：首次/到期通知进入统一详情，旧地址经原 ask 版本与名单映射 | 保留旧确认卡会使场景 B 的通知路径与“一处界面”分开，需另补交办；本计划由 P4/P15 接通，P16 验真实 href |
