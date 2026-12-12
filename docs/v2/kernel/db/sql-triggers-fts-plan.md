# 触发器与全文检索迁移设计

2026-12-06。本文对应 `external-services.md` 第 4、5 步，供接入外部数据库前定方案。当前 SQLite 路径沿用现有触发器和 FTS5。最终定义取自 `schema/postgres/deferred.json`，基线生成器是 `scripts/sql-pg-schema.ts`。

推荐先保留数据库触发器维护即时一致性。全文检索另收成 `TextIndex`，先接 SQLite，再接 PostgreSQL。同步列、附件引用、增量日志涉及许多写入口，全部挪到应用层会扩大改动和漏写风险。可从主表重建的映射保留定期对账能力；日志类不能靠对账补回事件。

## A、B 期实现（2026-12-06）

本人选择即时一致性保留各数据库触发器；页面创建时间暂留。PostgreSQL 的 80 个 AFTER 行级触发器由 `scripts/sql-pg-schema.ts` 生成到 `schema/postgres/triggers.sql`。同步列 40 个共用 `scripts/sql-pg-triggers.ts` 模板，其余 40 个函数维护在 `scripts/sql-pg-triggers.sql`，不直接修改产物。安装顺序为 `compat.sql`、`baseline.sql`、`triggers.sql`，每份脚本可从空库连续安装。

A 期提供同输入双库夹具和派生表差分；B 期提供 80 个行级触发器。夹具代码在 `test/fixtures/sql-pg-triggers.fixture.ts`，执行与独立递归验收在 `test/sql-pg-triggers.test.ts`。差分从段前快照导入全部普通表，暂时关闭触发器，重放时恢复；FTS 四表继续单列。

| 组 | PostgreSQL 触发器 | 组内夹具 |
| --- | ---: | ---: |
| 同步列 | 40 / 40 | 140 |
| 附件引用 | 12 / 12 | 39 |
| 变更记录 | 7 / 7 | 10 |
| 问法向量 | 6 / 6 | 10 |
| 编码任务历史 | 1 / 1 | 4 |
| 凭据撤销 | 1 / 1 | 11 |
| Mock 站点和版本 | 3 / 3 | 5 |
| 首次检索出现 | 1 / 1 | 6 |
| 情况活跃期 | 1 / 1 | 4 |
| 情况反馈 | 3 / 3 | 4 |
| 页面创建时间 | 1 / 1 | 4 |
| 原件关注时间 | 1 / 1 | 5，另有 1 条连续写入验收 |
| 向量日志 | 3 / 3 | 5 |

247 条组内夹具，另有独立的同毫秒递归验收。凭据覆盖根、子、孙节点及独立树，附件覆盖四类来源、字段变化、重命名、空值、重复值、标量和级联删除；两组都覆盖事务回滚后派生表恢复。

六批 20 个模块文件、258 段的复验结果：范围内按序调用 33,768 → 33,919，终态读 26,706 → 26,867；终态读不同与 PG 错误均为 0。按序调用不同 804 → 137，段后表仍有 16 次行号差异，逐 SQL 判定见 `sql-pg-diff-report.md`。十张触发器维护表新增 917 次段后检查，908 次进入比较，9 次因前序范围外写入的闭包单列。

### 逐列比较

| 列 | 比法 |
| --- | --- |
| 20 张表的 `sync_key` | 新生成键为 32 位小写十六进制，同表唯一；按输入记录维护双库对应关系，后续不能换键；显式与导入键严格相同 |
| 20 张表的 `sync_updated_at` | UTC 毫秒格式，生成值位于该段双库重放的时窗；显式和未维护值严格相同。允许同毫秒保持相同值 |
| `sources.attention_at` | 维护时至少旧值加 1 ms，未来时间逐次精确加 1 ms；显式时间严格相同，理由和运行按普通列比较 |
| `change_log.at` | UTC 毫秒格式及重放时窗；对应事件的实体、空间、操作和先后次序严格比较 |
| `ask_vectors.id` | 按目标类型、目标 id、问法对应，生成 id 唯一；向量逐字节相同 |
| `code_task_run_history.rowid` | 按工作、序号、旧运行对应，主键去重严格比较 |
| `mock_set_sites.rowid`、`search_seen.rowid` | 分别按集/站点/路径和引用对应；站点及首次时间/空间严格比较 |
| `change_log.seq`、`situation_feedback.seq`、`vector_log.seq` | 按事件顺序对应；序列允许跳号，实际下一值仍检查已有水位和连续分配单调性 |
| 其他列及调用返回 | 列名、普通 text、NULL/空串、BLOB 和应用参数保持原比较规则；消费的行号继续逐调用报告差异 |

生成值保留原始摘要，契约通过单列“已知且不影响”。比较不再排除易变列；派生 identity 的对应只用于段后派生表，调用返回中的真实 id 不被抹去。这两项是对旧差分规则的明确调整。

主表同步键按表结构里的主键配对，复合主键完整使用；隐藏 rowid 因冲突候选产生差异时仍单独报告。投影没带主键时，按其普通列和已有键对应匹配，不按结果数组位置猜记录。

### 实现取舍与剩余差异

- **附件类型**：原 `typeof(json_extract(...))='text'` 同时接纳对象和数组。`omem_compat.json_text` 保留字符串、对象/数组成员顺序和紧凑文本，排除数字、布尔和 NULL；沿用已有 `json_each` 展开，避免 PG 视图的 text 列丢失类型后误收数字。
- **时间**：触发器用语句时钟和 UTC 毫秒精度，避开事务时钟在长事务内不变的问题。情况活跃时间固定 UTC，`to_char` 的 T/Z 明确按字面量格式化。
- **递归**：只给会同表再入的同步模板维护当前触发器/当前行的栈，其他触发器和其他行继续执行。SQLite 默认关闭递归，会屏蔽活动中的同一触发器在其他行的再入；打开后，同毫秒自更新可能达到递归上限。PG 按已定设计终止当前行内部再入，保留其他行级联。
- **重复输入**：直接 SQL 写入重复问法或重复 Mock 站点时，现有 SQLite 触发器会报唯一约束错误。PG 保留同一错误和原状态，不改成静默去重；正常输入仍按持久唯一键保留向量或映射。
- **首次检索的 NULL 主键**：SQLite `search_seen.ref` 的 text 主键允许 NULL，PG 基线主键禁止 NULL。夹具保留这一差异：缺空间按原 IGNORE 行为忽略，只有空间、缺引用的行在 SQLite 可写入 NULL 引用，在 PG 报非空错误。正式接入前需定主键审计与旧数据处理。

MySQL 同表 AFTER 触发器无法 UPDATE 正在写入的表，不能直接照抄这份 PG 同步模板。E 期先定同表默认值采用 BEFORE 修改 NEW 后的返回契约，再复用这套输入夹具。InnoDB 外键级联不触发子表触发器，父表删除中的附件/向量清理链路要单独实现并验同事务回滚；跨表日志、授权和附件继续同事务。还要验证 JSON_TABLE、text 的二进制排序规则、自增回读及回滚后跳号，最后再按 TextIndex 的独立方案验全文能力。

## 触发器的共同选择

| 做法 | 成本 | 适用边界 |
| --- | --- | --- |
| 应用写入函数 | 三种数据库共用一次实现；每个写入点都必须经过它，批量 SQL、导入、级联也要覆盖 | 已有单一写入口、派生行为本来属于业务动作时 |
| 各方言触发器 | SQLite、PostgreSQL、MySQL 各维护一份；改动集中于基线，应用不动 | 必须和主表同事务、多个写入口或跨进程写入时 |
| 读时计算或定期对账 | 少写一份状态；查询成本上升，对账有延迟且需要扫描上限 | 可重建的缓存与映射；不用于授权撤销、事件日志 |

写入点按 `scripts/sql-inventory.ts` 的执行位置去重，排除历史迁移和测试。通用同步与引用迁移按源码中的表集合展开到每张表，包含临时副本的写入。文件行号指调用位置；同一调用展开多个 SQL 在同一张表只算一个点。

| 模块 | 触发器数量及名称 | 主表确定写入点 |
| --- | --- | --- |
| core/pull-data（设备同步） | 40：archive_rules_sync_insert, archive_rules_sync_update, asks_sync_insert, asks_sync_update, attention_rules_sync_insert, attention_rules_sync_update, chat_settings_sync_insert, chat_settings_sync_update, code_tasks_sync_insert, code_tasks_sync_update, digest_done_sync_insert, digest_done_sync_update, item_checks_sync_insert, item_checks_sync_update, item_events_sync_insert, item_events_sync_update, item_materials_sync_insert, item_materials_sync_update, item_update_proposals_sync_insert, item_update_proposals_sync_update, lark_messages_sync_insert, lark_messages_sync_update, memory_recalls_sync_insert, memory_recalls_sync_update, profile_proposals_sync_insert, profile_proposals_sync_update, review_findings_sync_insert, review_findings_sync_update, reviews_sync_insert, reviews_sync_update, rule_firings_sync_insert, rule_firings_sync_update, source_locations_sync_insert, source_locations_sync_update, source_moves_sync_insert, source_moves_sync_update, source_notes_sync_insert, source_notes_sync_update, source_routes_sync_insert, source_routes_sync_update | archive_rules 7 点；asks 60 点；attention_rules 5 点；chat_settings 4 点；code_tasks 10 点；digest_done 7 点；item_checks 5 点；item_events 12 点；item_materials 13 点；item_update_proposals 6 点；lark_messages 16 点；memory_recalls 7 点；profile_proposals 16 点；review_findings 26 点；reviews 6 点；rule_firings 6 点；source_locations 11 点；source_moves 11 点；source_notes 15 点；source_routes 24 点 |
| search/ask-vectors（问题向量） | 6：asks_memories_delete, asks_memories_insert, asks_memories_update, asks_pages_delete, asks_pages_insert, asks_pages_update | memories 22 点；pages 4 点 |
| core/federation（跨服务同步） | 7：change_memory_insert, change_memory_update, change_page_delete, change_page_insert, change_page_update, change_source_insert, change_source_update | memories 22 点；pages 4 点；sources 34 点 |
| agents/code-works | 1：code_task_reassigned | code_tasks 10 点 |
| agents/credentials | 1：credential_grant_end | runs 118 点 |
| core/file-refs（附件引用） | 12：file_refs_lark_messages_delete, file_refs_lark_messages_insert, file_refs_lark_messages_update, file_refs_messages_delete, file_refs_messages_insert, file_refs_messages_update, file_refs_run_events_delete, file_refs_run_events_insert, file_refs_run_events_update, file_refs_sources_delete, file_refs_sources_insert, file_refs_sources_update | lark_messages 16 点；messages 27 点；run_events 5 点；sources 34 点 |
| mocks/store | 3：mock_revisions_trim, mock_sites_insert, mock_sites_update | mock_set_revisions 4 点；mock_sets 7 点 |
| wiki/store | 1：pages_created_at | pages 4 点 |
| search/search-log | 1：search_log_seen | search_log 5 点 |
| situations/instances | 1：situation_human_insert | lark_messages 16 点 |
| situations/schema | 3：situation_item_change, situation_item_change_added, situation_item_event | item_changes 22 点；item_events 12 点 |
| sources/attention | 1：sources_attention_timestamp | sources 34 点 |
| search/embedding-index（向量更新） | 3：vector_log_delete, vector_log_insert, vector_log_update | chunks 10 点 |

| 主表 | 点数 | 文件与行号 |
| --- | ---: | --- |
| archive_rules | 7 | `src/core/pull-data.ts:332`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/server/http.ts:3232`、`src/sources/archive.ts:65`、`src/sources/archive.ts:73`、`src/sources/archive.ts:74` |
| asks | 60 | `src/agents/approval-ladder.ts:94`、`src/agents/asks.ts:138`、`src/agents/asks.ts:186`、`src/agents/asks.ts:221`、`src/agents/asks.ts:237`、`src/agents/asks.ts:247`、`src/agents/asks.ts:258`、`src/agents/asks.ts:380`、`src/agents/asks.ts:393`、`src/agents/asks.ts:405`、`src/agents/asks.ts:418`、`src/agents/asks.ts:437`、`src/agents/asks.ts:438`、`src/agents/asks.ts:439`、`src/agents/asks.ts:475`、`src/agents/asks.ts:558`、`src/agents/asks.ts:582`、`src/agents/asks.ts:588`、`src/agents/asks.ts:611`、`src/agents/asks.ts:632`、`src/agents/asks.ts:678`、`src/agents/asks.ts:681`、`src/agents/asks.ts:684`、`src/agents/asks.ts:692`、`src/agents/asks.ts:711`、`src/agents/behavior-changes.ts:649`、`src/agents/behavior-changes.ts:656`、`src/agents/behavior-changes.ts:659`、`src/agents/behavior-changes.ts:732`、`src/agents/behavior-changes.ts:747`、`src/agents/code-chain.ts:401`、`src/agents/command-gate.ts:1219`、`src/agents/command-gate.ts:1470`、`src/agents/command-gate.ts:1505`、`src/agents/command-gate.ts:930`、`src/agents/command-gate.ts:932`、`src/agents/command-gate.ts:979`、`src/agents/command-gate.ts:981`、`src/agents/command-gate.ts:989`、`src/agents/command-learning.ts:386`、`src/agents/command-trouble.ts:316`、`src/agents/meeting-outcomes.ts:189`、`src/channels/lark-asks.ts:428`、`src/core/pull-data.ts:332`、`src/core/pull-data.ts:402`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/core/pull.ts:62`、`src/core/pull.ts:63`、`src/flows/gates.ts:83`、`src/items/deadline-check.ts:167`、`src/items/today-time.ts:31`、`src/items/today.ts:268`、`src/items/today.ts:286`、`src/items/today.ts:385`、`src/mentions/reply-ladder.ts:216`、`src/situations/teaching.ts:122`、`src/situations/teaching.ts:127`、`src/situations/teaching.ts:146`、`src/studies/service.ts:221` |
| attention_rules | 5 | `src/core/pull-data.ts:332`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/sources/attention.ts:317`、`src/sources/attention.ts:322` |
| chat_settings | 4 | `src/agents/threads.ts:206`、`src/core/pull-data.ts:332`、`src/core/pull.ts:363`、`src/core/pull.ts:368` |
| chunks | 10 | `src/core/pull.ts:166`、`src/core/pull.ts:309`、`src/search/embedding-index.ts:110`、`src/search/embeddings.ts:196`、`src/search/vectors.ts:417`、`src/sources/archive.ts:337`、`src/sources/duplicates.ts:136`、`src/sources/store.ts:198`、`src/sources/store.ts:224`、`src/sources/work.ts:171` |
| code_tasks | 10 | `src/agents/code-auto-follow.ts:38`、`src/agents/code-tasks.ts:276`、`src/agents/code-tasks.ts:294`、`src/agents/code-tasks.ts:450`、`src/core/pull-data.ts:332`、`src/core/pull-data.ts:349`、`src/core/pull-data.ts:363`、`src/core/pull-data.ts:373`、`src/core/pull.ts:363`、`src/core/pull.ts:368` |
| digest_done | 7 | `src/agents/digest.ts:351`、`src/core/pull-data.ts:332`、`src/core/pull.ts:344`、`src/core/pull.ts:345`、`src/core/pull.ts:363`、`src/sources/duplicates.ts:123`、`src/sources/duplicates.ts:124` |
| item_changes | 22 | `src/agents/meeting-outcomes.ts:200`、`src/agents/meeting-outcomes.ts:201`、`src/core/pull-data.ts:332`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/flows/blocker-review.ts:277`、`src/flows/follow.ts:528`、`src/flows/follow.ts:544`、`src/flows/follow.ts:585`、`src/flows/follow.ts:627`、`src/flows/follow.ts:636`、`src/flows/follow.ts:644`、`src/flows/follow.ts:656`、`src/flows/follow.ts:658`、`src/flows/takeover.ts:66`、`src/items/change-deadline.ts:15`、`src/items/change-deadline.ts:18`、`src/items/changes.ts:245`、`src/items/changes.ts:258`、`src/items/chat-follow-state.ts:69`、`src/items/lifecycle.ts:420`、`src/items/work-http.ts:365` |
| item_checks | 5 | `src/core/pull-data.ts:332`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/items/expiry.ts:338`、`src/items/expiry.ts:369` |
| item_events | 12 | `src/agents/review-fix.ts:53`、`src/agents/tools.ts:4171`、`src/agents/tools.ts:4251`、`src/agents/tools.ts:4252`、`src/core/pull-data.ts:332`、`src/core/pull-data.ts:349`、`src/core/pull-data.ts:363`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/items/expiry.ts:155`、`src/items/store.ts:140`、`src/items/update-proposals.ts:37` |
| item_materials | 13 | `src/core/pull-data.ts:332`、`src/core/pull-data.ts:349`、`src/core/pull-data.ts:363`、`src/core/pull.ts:182`、`src/core/pull.ts:347`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/flows/objects.ts:76`、`src/flows/plugin-objects.ts:168`、`src/flows/plugin-objects.ts:179`、`src/items/materials.ts:131`、`src/items/materials.ts:162`、`src/sources/duplicates.ts:127` |
| item_update_proposals | 6 | `src/agents/tools.ts:4173`、`src/core/pull-data.ts:332`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/items/update-proposals.ts:39`、`src/items/update-proposals.ts:56` |
| lark_messages | 16 | `src/channels/citations.ts:181`、`src/channels/lark-message-files.ts:91`、`src/channels/lark-messages.ts:254`、`src/channels/lark-messages.ts:500`、`src/channels/lark-resource-parse.ts:24`、`src/channels/lark-resource-parse.ts:42`、`src/channels/lark-resource-parse.ts:70`、`src/channels/lark-resource-parse.ts:77`、`src/core/pull-data.ts:304`、`src/core/pull-data.ts:332`、`src/core/pull.ts:344`、`src/core/pull.ts:345`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/sources/duplicates.ts:123`、`src/sources/duplicates.ts:124` |
| memories | 22 | `src/agents/replay.ts:741`、`src/core/federation.ts:346`、`src/core/pull-data.ts:332`、`src/core/pull.ts:167`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/memory/folders.ts:112`、`src/memory/folders.ts:137`、`src/memory/quality.ts:210`、`src/memory/store.ts:137`、`src/memory/store.ts:182`、`src/memory/store.ts:202`、`src/memory/store.ts:203`、`src/memory/store.ts:204`、`src/memory/store.ts:205`、`src/memory/store.ts:215`、`src/memory/store.ts:226`、`src/memory/store.ts:255`、`src/search/asks-index.ts:34`、`src/search/embedding-index.ts:111`、`src/search/embeddings.ts:214`、`src/wiki/distill.ts:326` |
| memory_recalls | 7 | `src/core/pull-data.ts:332`、`src/core/pull-data.ts:349`、`src/core/pull-data.ts:363`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/memory/recall-stats.ts:25`、`src/memory/recall-stats.ts:43` |
| messages | 27 | `src/agents/code-chain.ts:248`、`src/agents/code-chain.ts:388`、`src/agents/code-chain.ts:452`、`src/agents/code-chain.ts:501`、`src/agents/front-separate.ts:53`、`src/agents/inbox.ts:281`、`src/agents/inbox.ts:384`、`src/agents/inbox.ts:411`、`src/agents/long-tasks.ts:160`、`src/agents/pair-scout.ts:93`、`src/agents/steer.ts:138`、`src/agents/steer.ts:139`、`src/agents/steer.ts:215`、`src/agents/threads.ts:408`、`src/agents/wakes.ts:137`、`src/channels/citations.ts:183`、`src/channels/lark-bot.ts:1143`、`src/channels/lark-bot.ts:608`、`src/channels/lark-bot.ts:623`、`src/channels/listen-first-look.ts:208`、`src/core/message-origins.ts:70`、`src/core/pull-data.ts:332`、`src/core/pull.ts:363`、`src/designs/work.ts:279`、`src/flows/takeover.ts:278`、`src/remote/demos.ts:133`、`src/rules/actions.ts:311` |
| mock_set_revisions | 4 | `src/core/pull-data.ts:332`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/mocks/store.ts:93` |
| mock_sets | 7 | `src/core/pull-data.ts:332`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/mocks/conversation.ts:38`、`src/mocks/store.ts:112`、`src/mocks/store.ts:90`、`src/mocks/store.ts:91` |
| pages | 4 | `src/search/asks-index.ts:21`、`src/wiki/store.ts:136`、`src/wiki/store.ts:176`、`src/wiki/store.ts:222` |
| profile_proposals | 16 | `src/agents/evolution-follow.ts:55`、`src/agents/proposals.ts:110`、`src/agents/proposals.ts:145`、`src/agents/proposals.ts:164`、`src/agents/proposals.ts:185`、`src/agents/proposals.ts:194`、`src/agents/proposals.ts:233`、`src/agents/proposals.ts:338`、`src/agents/proposals.ts:350`、`src/agents/proposals.ts:367`、`src/agents/proposals.ts:46`、`src/agents/proposals.ts:69`、`src/agents/replay-skills.ts:109`、`src/core/pull-data.ts:332`、`src/core/pull.ts:363`、`src/core/pull.ts:368` |
| review_findings | 26 | `src/agents/code-loop.ts:147`、`src/agents/code-loop.ts:734`、`src/agents/code-loop.ts:871`、`src/agents/code-tasks.ts:434`、`src/agents/code-tasks.ts:451`、`src/agents/rereview.ts:123`、`src/agents/rereview.ts:150`、`src/agents/rereview.ts:179`、`src/agents/review-fix.ts:185`、`src/agents/review-fix.ts:305`、`src/agents/review-fix.ts:309`、`src/agents/review-fix.ts:463`、`src/agents/review-fix.ts:48`、`src/agents/review-fix.ts:69`、`src/agents/review-fix.ts:86`、`src/agents/review-sync.ts:145`、`src/agents/review-sync.ts:168`、`src/agents/review.ts:476`、`src/agents/review.ts:542`、`src/core/pull-data.ts:332`、`src/core/pull-data.ts:349`、`src/core/pull-data.ts:363`、`src/core/pull-data.ts:368`、`src/core/pull-data.ts:384`、`src/core/pull.ts:363`、`src/core/pull.ts:368` |
| reviews | 6 | `src/agents/review.ts:465`、`src/agents/review.ts:467`、`src/core/pull-data.ts:332`、`src/core/pull.ts:182`、`src/core/pull.ts:363`、`src/core/pull.ts:368` |
| rule_firings | 6 | `src/core/pull-data.ts:332`、`src/core/pull-data.ts:349`、`src/core/pull-data.ts:363`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/rules/store.ts:383` |
| run_events | 5 | `src/agents/egress-run.ts:49`、`src/agents/runs.ts:354`、`src/core/pull-data.ts:332`、`src/core/pull-data.ts:402`、`src/core/pull.ts:363` |
| runs | 118 | `src/agents/agent-work.ts:413`、`src/agents/agent-work.ts:64`、`src/agents/cloud-probe.ts:213`、`src/agents/cloud-probe.ts:243`、`src/agents/code-chain.ts:76`、`src/agents/code-helpers.ts:158`、`src/agents/code-helpers.ts:266`、`src/agents/code-helpers.ts:282`、`src/agents/code-helpers.ts:75`、`src/agents/code-overlap.ts:484`、`src/agents/code-overlap.ts:536`、`src/agents/code-overlap.ts:545`、`src/agents/code-steer.ts:140`、`src/agents/consult.ts:43`、`src/agents/consult.ts:62`、`src/agents/consult.ts:68`、`src/agents/credential-wait.ts:103`、`src/agents/credential-wait.ts:97`、`src/agents/digest.ts:342`、`src/agents/home.ts:73`、`src/agents/jobs.ts:1122`、`src/agents/jobs.ts:1161`、`src/agents/jobs.ts:1265`、`src/agents/jobs.ts:151`、`src/agents/jobs.ts:271`、`src/agents/jobs.ts:517`、`src/agents/jobs.ts:787`、`src/agents/jobs.ts:818`、`src/agents/jobs.ts:825`、`src/agents/jobs.ts:880`、`src/agents/outcome-review.ts:473`、`src/agents/outcome-review.ts:485`、`src/agents/pair-double.ts:123`、`src/agents/pair-double.ts:52`、`src/agents/pair-double.ts:76`、`src/agents/pair-double.ts:99`、`src/agents/pair-scout.ts:115`、`src/agents/pair-scout.ts:129`、`src/agents/pair-scout.ts:151`、`src/agents/pair-scout.ts:240`、`src/agents/pair-scout.ts:273`、`src/agents/pair-scout.ts:282`、`src/agents/pair-watch.ts:133`、`src/agents/pair-watch.ts:152`、`src/agents/peer-agent.ts:138`、`src/agents/peer-agent.ts:160`、`src/agents/peer-agent.ts:164`、`src/agents/peer-agent.ts:174`、`src/agents/profile-jobs.ts:217`、`src/agents/replay.ts:529`、`src/agents/replay.ts:536`、`src/agents/replay.ts:625`、`src/agents/replay.ts:665`、`src/agents/req-split.ts:54`、`src/agents/review-fix.ts:355`、`src/agents/run-git.ts:217`、`src/agents/runner.ts:1693`、`src/agents/runner.ts:542`、`src/agents/runner.ts:627`、`src/agents/runs.ts:124`、`src/agents/runs.ts:154`、`src/agents/runs.ts:169`、`src/agents/runs.ts:319`、`src/agents/runs.ts:537`、`src/agents/runs.ts:552`、`src/agents/runs.ts:559`、`src/agents/runs.ts:621`、`src/agents/runs.ts:623`、`src/agents/runs.ts:683`、`src/agents/runs.ts:701`、`src/agents/runs.ts:746`、`src/agents/runs.ts:764`、`src/agents/runs.ts:773`、`src/agents/runs.ts:843`、`src/agents/session-cleanup.ts:256`、`src/agents/tools.ts:4256`、`src/agents/tools.ts:7898`、`src/agents/weekly-report.ts:213`、`src/agents/work-board.ts:199`、`src/agents/work-board.ts:216`、`src/agents/work-board.ts:242`、`src/agents/work-board.ts:245`、`src/agents/work-board.ts:272`、`src/agents/work-board.ts:294`、`src/agents/work-state-job.ts:315`、`src/channels/lark-code-progress.ts:288`、`src/channels/lark-code-progress.ts:43`、`src/channels/lark-knowledge.ts:374`、`src/channels/lark-work-progress.ts:111`、`src/core/pull-data.ts:332`、`src/core/pull-data.ts:402`、`src/core/pull.ts:182`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/core/pull.ts:47`、`src/designs/assess.ts:129`、`src/evals/run.ts:424`、`src/evals/run.ts:488`、`src/flows/engine.ts:1682`、`src/flows/engine.ts:513`、`src/flows/engine.ts:523`、`src/flows/review.ts:308`、`src/rules/probes.ts:161`、`src/rules/probes.ts:182`、`src/rules/probes.ts:188`、`src/rules/script.ts:66`、`src/rules/script.ts:71`、`src/rules/script.ts:78`、`src/sources/archive.ts:315`、`src/sources/archive.ts:316`、`src/sources/ingest-homing.ts:146`、`src/studies/remote.ts:134`、`src/studies/trials.ts:229`、`src/studies/workspace.ts:70`、`src/web/command.ts:16`、`src/wiki/miss-scout.ts:88`、`src/wiki/verify.ts:140`、`src/wiki/verify.ts:417` |
| search_log | 5 | `src/search/search-log.ts:119`、`src/search/search-log.ts:127`、`src/search/search-log.ts:60`、`src/search/search-log.ts:82`、`src/search/search-log.ts:88` |
| source_locations | 11 | `src/core/pull-data.ts:332`、`src/core/pull.ts:307`、`src/core/pull.ts:344`、`src/core/pull.ts:345`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/sources/archive.ts:189`、`src/sources/archive.ts:335`、`src/sources/duplicates.ts:123`、`src/sources/duplicates.ts:124`、`src/sources/kb-home.ts:87` |
| source_moves | 11 | `src/core/pull-data.ts:332`、`src/core/pull-data.ts:349`、`src/core/pull-data.ts:363`、`src/core/pull.ts:344`、`src/core/pull.ts:345`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/sources/archive.ts:340`、`src/sources/duplicates.ts:123`、`src/sources/duplicates.ts:124`、`src/sources/work.ts:172` |
| source_notes | 15 | `src/agents/tools.ts:3070`、`src/core/pull-data.ts:307`、`src/core/pull-data.ts:332`、`src/core/pull-data.ts:349`、`src/core/pull-data.ts:363`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/sources/attention.ts:410`、`src/sources/attention.ts:412`、`src/sources/attention.ts:442`、`src/sources/attention.ts:450`、`src/sources/attention.ts:517`、`src/sources/attention.ts:519`、`src/sources/duplicates.ts:103`、`src/sources/duplicates.ts:107` |
| source_routes | 24 | `src/agents/jobs.ts:664`、`src/agents/jobs.ts:675`、`src/agents/jobs.ts:898`、`src/agents/jobs.ts:908`、`src/agents/jobs.ts:918`、`src/agents/jobs.ts:935`、`src/agents/jobs.ts:940`、`src/agents/tools.ts:5407`、`src/agents/tools.ts:5421`、`src/core/pull-data.ts:332`、`src/core/pull.ts:348`、`src/core/pull.ts:363`、`src/core/pull.ts:368`、`src/server/http.ts:3264`、`src/sources/archive.ts:187`、`src/sources/archive.ts:338`、`src/sources/duplicates.ts:129`、`src/sources/homing.ts:485`、`src/sources/homing.ts:573`、`src/sources/ingest-homing.ts:115`、`src/sources/ingest-homing.ts:40`、`src/sources/kb-home.ts:85`、`src/sources/member-homing.ts:74`、`src/sources/store.ts:188` |
| sources | 34 | `src/agents/tools.ts:5416`、`src/auth/visibility.ts:57`、`src/channels/lark-docs.ts:1256`、`src/channels/lark-docs.ts:577`、`src/channels/lark-docs.ts:625`、`src/channels/lark-docs.ts:634`、`src/channels/lark-docs.ts:718`、`src/core/federation.ts:271`、`src/core/pull.ts:182`、`src/core/pull.ts:308`、`src/core/pull.ts:324`、`src/core/pull.ts:325`、`src/core/pull.ts:351`、`src/sources/archive.ts:336`、`src/sources/attention.ts:154`、`src/sources/attention.ts:336`、`src/sources/attention.ts:353`、`src/sources/attention.ts:74`、`src/sources/code-baseline.ts:249`、`src/sources/duplicates.ts:119`、`src/sources/duplicates.ts:137`、`src/sources/guard.ts:106`、`src/sources/import.ts:242`、`src/sources/store.ts:150`、`src/sources/store.ts:164`、`src/sources/store.ts:234`、`src/sources/store.ts:244`、`src/sources/store.ts:260`、`src/sources/work.ts:170`、`src/sources/work.ts:211`、`src/sources/work.ts:256`、`src/sources/work.ts:285`、`src/sources/work.ts:60`、`src/sources/work.ts:62` |

动态点按 `pullTables`（`src/core/pull-data.ts`）的普通/整数/带 newer 三种集合和 `refTables`（`src/sources/duplicates.ts`）的 22 表展开。`pull.ts:363` 的插入覆盖 pullTables，`:368` 的更新只覆盖带 newer 的表；副本重编号只覆盖整数主键表。引用重定向的更新与删除各算一个点。

快照构造另有 `src/core/pull-snapshot.ts:47`、`:48` 两个复制入口：当前业务普通表均可进入，chunks 属于重建索引而跳过。这两处在安装触发器前复制既有状态，属于副本初始化，未混进上方的应用写点数字；每组验收仍要覆盖导入时关闭/恢复触发器的时机。数据库初始化迁移的写入也须单独验证，数量不并入日常写点。

## 逐组不变量与推荐

| 组 | 保证的不变量 | 推荐与原因 | 迁移验证 |
| --- | --- | --- | --- |
| 同步列（40 个） | 空同步键插入后补唯一键；调用者没改同步时间时更新同步时间。原触发器使用当前毫秒，**没有保证严格递增** | 三方言触发器。20 张主表的导入、批量更新与普通更新都要遵守。应用函数需要改全部入口；读时生成会改变跨设备身份 | 对照插入空键/显式键、显式同步时间、同毫秒多更新、回滚；随机值查格式和唯一性，时间查维护时机 |
| 附件引用（12 个） | 主表附件字段变更后，`stored_file_refs` 精确等于相应 `file_refs_*` 视图的有效引用；删除原记录同时删除引用 | 三方言触发器。漏一处可能让清理删除仍被引用的文件。读时计算可作对账，不能替代删除前的即时保护 | 正文/元数据更新、记录改名、空附件、重复附件、无效 JSON 标量、级联删除与回滚；派生表全部纳入差分 |
| 变更记录（7 个） | 记忆、页面和原件变化追加 `change_log`；原件跨空间同时留下旧空间删除记录 | 三方言触发器。日志需要保留事件次序；定期快照无法重建两次写之间的变化。应用入口覆盖代价最高 | 更新指定列/无关列、墓碑、跨空间、删除、事务回滚；比较操作、实体和空间，时间另查范围 |
| 问法向量（6 个） | `ask_vectors` 与目标问法列表及空间一致；仍有效的问法保留已有向量 | 三方言触发器。两个目标表都有直接 SQL 更新与导入。读时计算问法可行，但向量仍需稳定持久键 | 增删问法、重复问法、空列表、跨空间、目标删除；保留问法的向量逐字节不变 |
| 编码任务历史（1 个） | 非空旧 `coder_run` 换成另一值时按唯一键保存到历史 | 三方言触发器。历史是事件，读时无法恢复；应用写入函数可选但要覆盖所有重派入口 | 首次赋值、同值、换人、清空、重复换回、回滚；历史去重且不丢旧值 |
| 凭据撤销（1 个） | 更新运行到终态时，只有整棵授权运行树无活动节点才删除 `credential_run_grants` | 三方言触发器。授权撤销必须和终态写同事务；定期清理会延长权限 | 根/子运行先后结束、排队子节点、失败/取消、回滚；派生授权表和递归视图一起比较 |
| Mock 站点和版本（3 个） | 活跃集的站点映射等于 `sites`；非活跃集无映射；每集只保留最近 50 个版本水位内的记录 | 三方言触发器，另加对账。站点可重建，版本裁剪保持事务内执行；应用方案需覆盖发布、删除、恢复和导入 | 切换状态、站点重复/默认路径、51 版、非连续版本、多集、回滚；比较映射和保留版本 |
| 首次检索出现（1 个） | `search_seen` 按引用唯一键只记首次插入的时间和空间 | 三方言触发器。读时全扫日志代价高，日志裁剪后无法重算首次出现 | 同引用多次检索、多个空间、空/无效引用、日志删除、回滚；核对首次行仍保留 |
| 情况活跃期（1 个） | 真人消息只延长同群活跃实例的 `quiet_until`，使用该实例设置的 `quietDays` | 三方言触发器。多渠道和同步导入也会写消息；对账延迟会提前关闭活跃实例 | 乱序消息、机器人消息、不同群、已结束实例、不同设置、回滚；时间按同一输入逐字比较 |
| 情况反馈（3 个） | 事项变化、新来源和非空事件写入当前活跃实例的反馈 | 三方言触发器。事件历史无法读时补回；应用方案要覆盖自动变化和手动写入 | 空文字、重复 added、added 尾部来源、无活跃实例、多个实例、回滚；比较反馈行数与正文 |
| 页面创建时间（1 个） | 插入没给 `created_at` 时以 `updated_at` 补齐 | 应用写入函数与初始化/导入共用默认值；过渡期仍保留各方言触发器。其逻辑简单，但取消触发器前必须收拢所有写点 | 显式创建时间、NULL、更新、导入；普通列严格差分 |
| 原件关注时间（1 个） | 关注度/操作者变化且调用者没改时间时，时间至少比旧值增加 1 ms，清空旧理由和运行 | 三方言触发器。这里才有严格递增约束；与普通同步时间区别对待 | 同毫秒更新、旧时间在未来、显式时间、NULL、理由和运行清空；核对每列 |
| 向量日志（3 个） | 非空向量插入/删除写日志；跨空间通知两边；纯旧格式转量化格式不写日志 | 三方言触发器。日志推动增量缓存，定期全量重载代价大。应用方案须覆盖批量编码、导入和级联 | NULL、内容更新、跨空间、量化头转换、删除、回滚；字节前四位和日志空间精确比较 |

| 组 | 应用写入函数的范围 | 三份触发器的代价 | 读时计算/对账的代价 |
| --- | --- | --- | --- |
| 同步列 | 184个当前写点与副本初始化都要经过该函数 | 40个定义可由同一模板生成，三套时间/随机函数各验 | 身份键必须持久，读时生成不适用；对账不能恢复旧设备已见过的键 |
| 附件引用 | 78个当前写点与副本初始化都要经过该函数 | 12个定义与4份附件视图，各数据库JSON展开要验 | 四主表附件JSON展开开销；删除前仍需即时保护 |
| 变更日志 | 60个当前写点与副本初始化都要经过该函数 | 7个事件定义，跨空间双事件及回滚各验 | 全量快照只能恢复最终状态，丢中间事件 |
| 问法向量 | 26个当前写点与副本初始化都要经过该函数 | 6个定义；保留向量与问法去重各验 | 问法可重算，向量仍须稳定键和异步补齐 |
| 编码历史 | 10个当前写点与副本初始化都要经过该函数 | 1个定义与唯一键冲突各验 | 旧值事件无法重算 |
| 凭据撤销 | 118个当前写点与副本初始化都要经过该函数 | 1个定义和递归视图各验 | 轮询有撤销延迟，权限不变量不满足 |
| Mock | 8个当前写点与副本初始化都要经过该函数 | 3个定义，JSON映射和版本水位各验 | 映射可重建；版本清理延迟增加存储 |
| 首次检索 | 5个当前写点与副本初始化都要经过该函数 | 1个定义，冲突/空值各验 | 日志裁剪后无法恢复首次出现 |
| 情况活跃 | 16个当前写点与副本初始化都要经过该函数 | 1个定义，时间函数/乱序消息各验 | 对账延迟可能提前结束活跃实例 |
| 情况反馈 | 31个当前写点与副本初始化都要经过该函数 | 3个定义，新增来源与事件各验 | 不能从最终事项状态恢复完整反馈 |
| 页面创建 | 4个当前写点与副本初始化都要经过该函数 | 1个定义，RETURNING时机各验 | 写一次即可，读时COALESCE也须统一所有使用点 |
| 关注时间 | 34个当前写点与副本初始化都要经过该函数 | 1个定义，严格加1ms及理由清空各验 | 读时不能恢复关注变化的原时刻 |
| 向量日志 | 10个当前写点与副本初始化都要经过该函数 | 3个定义，二进制头/跨空间各验 | 周期全量重载向量缓存，成本随规模增长 |

采用触发器的各组均需三方言契约夹具。PostgreSQL 使用行级 PL/pgSQL，MySQL 使用对应 OLD/NEW 与 JSON 展开。`BEFORE` 改写 NEW 能减少同表二次 UPDATE，但会改变 `RETURNING` 可见值：SQLite 的 AFTER 触发器效果不在当前 RETURNING 行里。PG 第一期保持 AFTER 时机，避免改变返回约定；MySQL 的同表写入限制见上方实现取舍，返回契约单独验证。

触发器递归要独立验收：SQLite当前的recursive_triggers开关决定同一触发器能否再次进入，PG/MySQL不能默认按同一种方式执行。同毫秒的同步时间更新必须终止；只跳过当前触发器对当前行的内部再入，保留其他触发器和其他行的正常级联。不能单凭触发深度屏蔽所有嵌套写。

## 全文检索的四个索引

C 期 SQLite 收口已完成（2026-12-06）：14 处写语句、七处查询、三张映射和全部独立入口都经 `TextIndex`。下表保留抽取前清单，实际接口、逐项迁移及实测见 [C 期交付报告](text-index-sqlite-report.md)。C 期按交办要求保持行为不变，页面删除、记忆编辑事务与权限过滤前置另做。D 期已交付独立 PostgreSQL 后端、四表 DDL、批次重建与公开集对照，服务仍使用 SQLite；结果见 [D 期交付报告](text-index-postgres-report.md)。

| 表 | 索引内容 | 查询点 | FTS5 用法 |
| --- | --- | --- | --- |
| `chunks_fts` | 原件标题、片段标题、路径和 URI；片段正文 | `src/search/search.ts:309` | MATCH；bm25 标题/正文权重 4:1 |
| `pages_fts` | 页面标题、摘要、slug、问法；正文 | `src/search/search.ts:376`；`src/agents/conversation-review.ts:131` | MATCH；bm25 4:1；回顾时排除已用页面并限定更新时间 |
| `memories_fts` | 主题、问法、标签；内容 | `src/search/search.ts:418`；`src/memory/quality.ts:145`；`src/agents/conversation-review.ts:127` | MATCH；bm25 2:1；复核排除同运行、回顾排除已用记忆 |
| `reqs_fts` | 需求路径标题；正文和验收内容 | `src/search/search.ts:391` | MATCH；bm25 3:1 |

四表均为 contentless FTS5，`contentless_delete=1`，数据库不存原文。`src/search/tokenize.ts` 入库前生成中文双字、标识符整词和驼峰/数字拆词；FTS5 unicode61 再处理大小写、标点和变音符。查询由 `matchQuery` 生成最多 64 个精确词的 OR。当前查询没有 FTS5 的 snippet/highlight、前缀、NEAR、rank 列；`src/search/search.ts:121` 的 snippet 是应用自己的窗口选择。

### 原始写语句与调用路径

四张 FTS 表共有 14 处原始 DML，分布在 6 个文件；按源码语句位置计数，预编译语句的声明与循环执行合计一处。下表排除建表迁移和测试，列出当前事务边界。后面的调用表补充共用语句背后的独立入口。

| 表 | 原始 SQL（参数为 `?`） | 文件与行号 | 当前事务边界 |
| --- | --- | --- | --- |
| `chunks_fts` | `insert into chunks_fts(rowid,title,body) values(?,?,?)` | `src/sources/store.ts:199`，执行在 `:202` | `writeIndex` 由调用者持有事务；片段 INSERT 与 FTS INSERT 同事务 |
| `chunks_fts` | `delete from chunks_fts where rowid = ?` | `src/sources/store.ts:222`，执行在 `:223` | `clearIndex` 跟随更新、删除、清除或重建的外层事务，先删 FTS 再删片段 |
| `chunks_fts` | `delete from chunks_fts where rowid = ?` | `src/sources/duplicates.ts:134`，执行在 `:135` | `mergePair` 跟随每对合并的事务，删除旧片段与建立重定向同事务 |
| `pages_fts` | `delete from pages_fts where rowid = ?` | `src/wiki/store.ts:123` | `indexPageText` 跟随 `indexPage` 或 `replacePageAsks` 的事务 |
| `pages_fts` | `insert into pages_fts(rowid,title,body) values(?,?,?)` | `src/wiki/store.ts:125` | 同上，与主表及映射分配同事务 |
| `pages_fts` | `delete from pages_fts where rowid = ?` | `src/wiki/store.ts:173` | `removeIndex` 自己不建事务；当前删除、同步清理、移动入口逐条提交 |
| `pages_fts` | `delete from pages_fts where rowid=?` | `src/search/asks-index.ts:22` | 页面批次的 `tx`（`:18`），与问法 UPDATE、插入和游标推进同事务 |
| `pages_fts` | `insert into pages_fts(rowid,title,body) values(?,?,?)` | `src/search/asks-index.ts:23` | 同上，沿用已有映射行号 |
| `memories_fts` | `delete from memories_fts where rowid = ?` | `src/memory/store.ts:96` | `index` 跟随调用者；新增、更正和 pull 有外层事务，直接编辑、改问法没有 |
| `memories_fts` | `insert into memories_fts(rowid, subject, content) values(?,?,?)` | `src/memory/store.ts:98` | 同上，替换时先删后插，保留已有映射行号 |
| `memories_fts` | `delete from memories_fts where rowid=?` | `src/search/asks-index.ts:35` | 记忆批次的 `tx`（`:32`），与主表 UPDATE、插入和游标推进同事务 |
| `memories_fts` | `insert into memories_fts(rowid,subject,content) values(?,?,?)` | `src/search/asks-index.ts:36` | 同上，沿用已有映射行号 |
| `reqs_fts` | `delete from reqs_fts where rowid = ?` | `src/items/requirements.ts:149` | `indexReq` 跟随 `saveReqs` 或 pull 的外层事务；非 active 或 test 节点只删除 |
| `reqs_fts` | `insert into reqs_fts(rowid, title, body) values(?,?,?)` | `src/items/requirements.ts:155` | 同上，主表、版本、映射与索引同事务 |

| 独立调用路径 | 文件与行号 | 迁移后的归属与事务要求 |
| --- | --- | --- |
| 原件新增、更新与片段重建 | `src/sources/store.ts:147`、`:181`；`reindexSource` 在 `:213`，删/插调用在 `:215`、`:216` | 在原事务中 `remove('chunk', 旧片段 ids)` 再 `put('chunk', 新片段 records)`；片段 id 必须取本次真实 INSERT 的结果 |
| 原件删除、单个/批量清除 | `src/sources/store.ts:233`、`:243`、`:259` | `clearIndex` 的所有入口都经过 `remove`，与墓碑或主表删除同事务 |
| 原件合并重定向 | `src/sources/duplicates.ts:152`、`:169`；调用方 `src/sources/kb-home.ts:235`、`:245`、`src/agents/worktree-index.ts:96` | `mergePair` 删除旧片段走 `remove`；保留每对合并的事务，包含别名和引用迁移 |
| pull 的原件覆盖及重定向清理 | `src/core/pull.ts:326`、`:351` | 两处 `reindexSource` 均在 `:273` 的合并事务内；墓碑只删索引 |
| 页面保存、文件同步、移动及链接/别名改写 | `src/wiki/store.ts:203`、`:354`、`:607`、`:628`、`:695`、`:710` | 经 `indexPage` → `put('page', records)`，沿用各次页面写入的事务；移动的旧 id 删除和新 id 写入目前分开提交 |
| 页面问法修改 | `src/wiki/store.ts:224`（`addPageAsks` 经 `replacePageAsks`） | 经 `indexPageText` → `put`，与问法 UPDATE 同事务（`:221`） |
| 页面删除、文件同步清理与移动旧路径 | `src/wiki/store.ts:235`、`:362`、`:594` | 三处 `removeIndex` → `remove('page', ids)`；C 期保留现有逐条提交；删除事务另做，文件操作仍按原流程处理 |
| 记忆新增、更正、文本编辑与问法修改 | 四处 `reindexMemory`：`src/memory/store.ts:164`、`:206`、`:238`、`:256` | 全部经 `put('memory', records)`；前两处已有 `tx`，后两处在 C 期保留原时机，同事务修正另做 |
| 需求批量新增、修改、删除、恢复及祖先标题变化 | `src/items/requirements.ts:349`，外层 `tx` 在 `:247` | 遍历 `touched` 后走 `put/remove('requirement', …)`，覆盖受祖先路径变化影响的后代；只索引 active 且非 test 的节点 |
| pull 的记忆和需求批量重建 | `src/core/pull.ts:383`、`:384` | 已合并记录分别经 `reindexMemory/reindexReq` → `put/remove`，仍在 `:273` 的同一合并事务；dryRun 不写索引 |
| pull 后 Wiki 文件合并重建 | `src/core/pull.ts:393`、`:394` | 数据合并事务结束后 `syncWiki`，保存与删除分别走上述页面入口，不误标成整个 pull 同事务 |
| 启动游标式增量重建 | `src/main.ts:389` → `src/search/asks-index.ts:8` | 通过下述 `reindex` 批次接口；页面、记忆各批次把问法、FTS 和游标一起提交 |

记忆取代与撤回保留旧主表及其映射、FTS，供历史状态检索；`supersede` 只重建新版本，`retract`（`src/memory/store.ts:215`）没有原始 FTS DELETE。迁移时保持查询侧状态过滤，不能把撤回擅自变成物理移除。

### 三张行号映射表

| 映射表（建表位置） | 分配点 | 删除点 | 复用与独立读路径 |
| --- | --- | --- | --- |
| `page_rowids`（`src/core/db.ts:194`） | `src/wiki/store.ts:124`：`insert into page_rowids(page_id) values(?)` | `src/wiki/store.ts:174`：`delete from page_rowids where rowid = ?`，先删 FTS，再删映射和页面 | `:122` 查已有值；启动批次在 `src/search/asks-index.ts:15` JOIN 映射，不另分配。移动旧路径删除后，新页面 id 重新分配 |
| `memory_rowids`（`src/core/db.ts:217`） | `src/memory/store.ts:97`：`insert into memory_rowids(memory_id) values(?)` | 当前 `src/` 没有专门删除语句；更正、取代、撤回均保留旧映射 | `:95` 查已有值；启动批次在 `src/search/asks-index.ts:31` JOIN 映射，不另分配。更正的新版本是新 id，另分配行号 |
| `req_rowids`（`src/core/db.ts:1173`） | `src/items/requirements.ts:154`：`insert into req_rowids(node_id) values(?)` | `src/items/requirements.ts:151`：`delete from req_rowids where rowid = ?`；非 active 或 test 节点先删 FTS，再删映射 | `:148` 查已有值；恢复为 active 的非 test 节点重新分配。pull 经 `reindexReq` 复用或分配 |

推荐把三张映射表的查找、分配、删除与查询 JOIN 全部收进 `TextIndex` 实现内部。调用方只传业务 id，启动与 pull 也不再直接访问映射表。SQLite 继续维护映射。2026-12-06 的 D 期交办改为 PostgreSQL 直接用业务 id：三张旧映射仍留在 PG 基线，但新后端不读写它们。独立 DDL 暂不并入基线，等触发器分支合并后再更新 deferred 清单。

| 操作 | SQLite 实现 | PostgreSQL 实现 |
| --- | --- | --- |
| `put` | 按业务 id 复用映射；不存在时 INSERT 分配整数 rowid；删除该 rowid 的旧 FTS 行，再插完整词表 | 直接按业务 id UPSERT 加权词向量；片段 id 为 bigint，其余为 text 主键，不分配映射行号 |
| `remove` | 查映射，先删除 FTS，再删除映射；业务主表由调用者写 | 按业务 id 删除词向量行；业务主表由调用者写 |
| `query` | FTS rowid JOIN 映射取得业务 id，再按主表过滤 | 词向量行直接 JOIN 主表，全部结构化过滤在 LIMIT 前生效 |
| `reindex` | 批次只通过内部 `put/remove`，复用已有映射 | 同一批次规则；显式传入 PG 执行连接，页面 asks 与 PG 索引同批提交 |

`chunk` 已有整数主键 `chunks.id`，没有第四张映射表。草案的字符串 id 是该整数的十进制表示，索引内部按整数绑定；`remove` 必须在片段主表删除前拿到旧 ids。所有映射与索引写都使用调用者的同一数据库连接和事务。普通 `put` 保留行号；显式 `remove` 后再插允许新行号。记忆的状态变化不调用 `remove`。

### TextIndex 与游标批次接口

`TextIndex` 草案把主键与过滤一起放到检索边界。空间和权限须在候选截断前生效，否则先取 topN 再过滤会漏掉可见命中。

```ts
type TextKind = 'chunk' | 'page' | 'memory' | 'requirement';
type TextRecord = {
  id: string; spaceId: string; titleTerms: string[]; bodyTerms: string[];
};
interface TextIndex {
  create(kind: TextKind): void;
  put(kind: TextKind, records: TextRecord[]): void;
  remove(kind: TextKind, ids: string[]): void;
  query(kind: TextKind, args: {
    terms: string[]; spaces: string[]; limit: number;
    visibility: TextVisibility; weights: [number, number];
  }): { id: string; rank: number; score?: number }[];
  rebuild(kind: TextKind): void;
  reindex(kind: TextKind, args: {
    job: 'asks-upgrade' | 'full'; after: string; limit: number;
  }): { scanned: number; indexed: number; nextCursor: string; done: boolean };
}
```

`TextVisibility` 应表达当前主表查询中的有效状态、归档、使用者和可见范围，不接受任意 SQL。七个查询点还要表达排除记录、排除写入运行、有效期和更新时间上界。具体字段在第一期按这些查询提取；接口同步门面由数据库工作线程执行，将来异步版共享相同参数。

增删索引和主表写在同一事务。`put` 接收完整两列词表，用稳定 id 替换原索引；SQLite contentless_delete 仍先删后插。C 期按交办要求保留上表列出的页面删除和记忆编辑事务缺口；另做行为修正时再补齐并验回滚。外部搜索服务不具备同事务能力时需 outbox 与明确的可见延迟契约。

`create/rebuild` 由有建索引权限的初始化命令执行；`rebuild` 是管理入口，逐批调用 `reindex(job: 'full')`，不在一次事务中扫描全索引。`reindex` 属于共用的批次协调层：按类型读取主表与原文、准备词表、执行元数据更新、调用所选数据库的 `put/remove`，并提交任务游标。两种数据库共用这套流程，各自只实现索引与映射的内部操作。

`rebuildAsksIndexBatch` 保留启动调度职责，改为读取 `asks_fts_cursor` 并调用 `reindex(job: 'asks-upgrade')`。这个任务只用于 page/memory，迁移时保持以下行为：

- **扫描与限额**：主表业务 id 升序、`id > after`，默认 100、限制在 1–500；每批至多读这些页面的文件。首次等价迁移沿用已有映射的 JOIN 范围，缺映射修复另走 full 任务，不能在升级批次中悄悄扩大范围。
- **准备与提交**：页面文件在写事务前读取；在批次事务内更新页面 asks、替换 FTS，并推进 `kv` 游标。记忆保留 `update memories set asks=asks`，让问法向量触发器收到升级事件；FTS 替换与游标同事务。批次失败整体回滚，重试同一游标。
- **游标含义**：`scanned` 按选出的主表行计，`indexed` 按实际写入的记录计；有扫描行时，`nextCursor` 取最后扫描的业务 id，即使该页文件不存在也推进游标。`full` 任务另按页面同步规则清理缺文件的索引。
- **阶段与恢复**：空页面批次返回 `done: true`、`nextCursor: ''`，在同一事务把 checkpoint 换成 `{kind: 'memory', after: ''}`；调度仍继续下一批。空记忆批次完成并删除 checkpoint，后续启动返回 0。有后续批次时，返回的 `nextCursor` 与持久 checkpoint 的 after 一致；进程重启从最后提交批次恢复，不改页面/记忆的正文、更新时间和引用复核状态。
- **权限**：启动升级使用已建好的索引，只需数据 DML 与任务游标权限；不要求服务账号获得 DDL 权限。初始化全重建有独立的管理权限，不把启动批次停留在直接写 FTS 表的路径上。

分期 C/D 的对照夹具应逐条走上面的独立入口。除查询结果外，按业务 id 比较三张映射与索引的成员集合，检查孤立索引、重复映射、删除后残留及替换时行号稳定性；跨库按映射对应，不要求序列值相等。

专门覆盖缺页面文件、空页面阶段、批次失败后重试与重启恢复，以及 pull 合并失败时主表/映射/索引一起回滚。当前启动恢复的基准夹具在 `test/asks-store.test.ts`，需求、重定向、页面移动和 pull 的基准分别在 `test/requirements.test.ts`、`test/source-duplicates.test.ts`、`test/wiki-tree.test.ts`、`test/pull.test.ts`。

PostgreSQL 初版用 `to_tsvector('simple', terms.join(' '))`，不使用英语词干和停词表。标题/正文分别 setweight 后合并，用 GIN 筛选和 `ts_rank` 排序。ts_rank权重数组按接口的标题/正文比例归一化，4:1时A=1、D=0.25，不直接使用默认10:1。simple 仍会重新分词和折叠，Unicode 变音符与 unicode61 的行为需要专项夹具；要求完全保留词时应由词位清单构造 tsvector，转义单引号、反斜线和位置，不能直接拼不可信文本。

三种 PostgreSQL 排序已转为独立后端，并共用 `postgres-text-read.ts` 的 owners、可见性过滤和投影。`database.postgres.textRanking` 默认 `auto`：PG17+ 且扩展可用时用 `pg_textsearch`；否则向量可用时用 `ts_rank(0)`，向量不可用时用纯 SQL BM25。显式配置可强制指定，条件不满足则回到 auto 并记录事故。

扩展慢题源于主表统计缺失，计划误选逐条主键取文与独立打分。重建完成每类索引后刷新对应主表统计，恢复 BM25 Top-K 扫描。纯 SQL BM25 的语料与词文档频次一起分 16 片，查询汇总；四写者吞吐 31.0 → 52.1 篇/秒，采样锁等待下降约91%。质量、查询耗时和最慢十问见 [慢题与选择报告](text-index-postgres-report.md#慢问题和排序选择2026-12-07)。

独立的 `PostgresTextSwitch` 记录当前排序、目标和批次游标。同事务双写、游标提交与完成后切换/删旧表保证重启恢复；已有索引继续查询。SQLite 入口和 PostgreSQL 基线保持现状，下一期从 `preparePostgresTextIndex` 接入。扩展条件与恢复步骤见 [驱动文档](postgres-driver.md#全文排序与切换2026-12-07)。

融合使用 `src/search/search.ts:486` 的 RRF：每个候选贡献 `weight / (K + rank + 1)`，不使用 BM25 原分数。因此不要求两家分数同尺度，但名次变化仍会影响 topN 候选与融合结果。MySQL FULLTEXT 的最短词长、停词和中文双字须先验证部署参数；不满足时允许外部索引插件，不在调用点加特判。

## 夹具实测

40 条虚构文档，五个主题，包含中文、驼峰和下划线词。12 条查询；两边同词、同 OR 条件，SQLite bm25 4:1，PostgreSQL simple + ts_rank A:D=1:0.25，同分按 id 升序。只比较候选集合，不作为公开检索评测。

| 查询 | 前十重合 / 最大命中数 |
| --- | ---: |
| 退款 | 9/10 |
| 订单金额 | 8/8 |
| 凭据权限 | 9/10 |
| 事务冲突 | 9/10 |
| 原件引用 | 9/10 |
| 页面版本 | 8/8 |
| sqlQuery | 10/10 |
| json_extract | 10/10 |
| syncKey | 10/10 |
| refundPayment | 0/0 |
| 事务 退款 | 6/10 |
| 权限 引用 | 6/10 |

非空查询合计 94/106（88.7%）；空查询两边均为空，单列。

跨主题的两个查询前十重合均为 6/10。原因是 BM25 和 ts_rank 对词频、文档长度及多词组合的排序不同。第一期保留较大的召回候选预算，随后用 `scripts/eval-retrieval.ts` 的公开数据对照 nDCG@10，报告 SQLite、PG 以及融合后三组数字；这次夹具不代替该验收。

## 分期、工作量与运行风险

| 期 | 交付 | 估计 |
| --- | --- | --- |
| A 触发器契约（已实现） | 逐组夹具、派生表导入/比较、触发器时机与外键闭包 | 2–3 工程日 |
| B PG 一致性（已实现） | 80 个触发器的 PG 版本、基线安装与全组回滚/差分 | 4–6 工程日 |
| C TextIndex SQLite | 已完成行为不变的收口：14处写语句、七查询点、三张映射、独立入口与游标批次；事务缺口和权限过滤前置另做。308组基准一致，公开集 nDCG@10 69.01 → 69.01 | 已交付（2026-12-06） |
| D PostgreSQL 检索 | 已交付独立 tsvector/GIN 后端、业务主键、过滤对照、同事务 full 重建及公开集预算对照；排序测量最佳仍 ts_rank(0)，向量融合 PG 83.94 / SQLite 86.48，差 2.54 个百分点，建议开启向量时保留默认排序；三排序自动选择、强制回退与可恢复重建已完成；服务接入、并入基线另做 | 测量已完成（2026-12-06），见 D 期报告 |
| E MySQL | 触发器/JSON/全文部署参数与同一套夹具 | 另 5–8 工程日 |

原估 PG 部分合计 12–19 工程日，A–D 四期都已交付（2026-12-06）；服务接入、正式驱动与初始化另算。

SQLite 的主要风险在 TextIndex 抽取：主表与索引事务分离、权限过滤晚于截断、索引 id 映射改变。先保留同一连接和同一写入时机，以差分和公开集验收再接 PG。触发器先留 SQLite 原样；取消任何一组都要证明其全部写入口和级联已覆盖。对账每批按主键索引设置游标与条数上限，不扫描运行大表后逐行再查询。

## 已定的选择（2026-12-06）

本人选择以下各项的推荐方向。分期表区分已实现和后续接入，SQLite 本轮保持现有行为。

1. **即时一致性**：2026-12-06 已定保留各数据库触发器，应用写入路径继续沿用。PG 的 A、B 期按上方实现；MySQL 同表写入限制另验返回契约。
2. **页面创建时间**：2026-12-06 已定暂留触发器，TextIndex 与初始化入口收拢后再考虑迁到应用；取消前覆盖导入与直接 SQL。
3. **PG 排序策略**：三种都支持，auto 优先满足条件的 pg_textsearch；扩展不可用时，向量可用选 ts_rank(0)，向量不可用选纯 SQL BM25。配置可以强制指定；当前排序与选择不同则在旧索引旁重建后切换。扩展长尾已按统计与计划解决，纯 SQL 统计分 16 片；数字见慢问题报告。
4. **MySQL 的全文能力**：推荐先验证实例参数允许中文双字，满足才用 FULLTEXT；托管库限制参数时用插件索引。需要把外部索引延迟与重建另立契约。
5. **FTS 可见时机**：推荐数据库内索引与主表同事务；外部搜索插件通过 outbox 更新，会有可见延迟，需单独接受该行为。
