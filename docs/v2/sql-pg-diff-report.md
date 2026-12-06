# PostgreSQL 同数据读写差分回归

2026-12-06；20 个测试文件，258 个段，录制及双库回放合计 832.4 秒。每批两个 worker，批间停 3 秒；只使用隔离测试数据。

读查询在每段结束快照上重新执行，用于和第三轮的同数据只读结果对照。写差分从每段开始快照的副本执行全部录制调用，保留事务顺序、影响行、RETURNING 和约束类别；段后比较碰过的普通表、级联受影响表及实际下一自增值。

## 第三轮与第四轮的读查询对照

| 类别 | 第三轮调用 | 第四轮调用 | 第四轮不同 SQL |
| --- | ---: | ---: | ---: |
| 结果一样 | 790 | 25538 | 1040 |
| 类型表示不同 | 28 | 1165 | 35 |
| 已知且不影响 | 0 | 3 | 1 |
| 结果不同 | 560 | 0 | 0 |
| PG 错误 | 0 | 0 | 0 |
| 范围外 | 58 | 424 | 148 |

第三轮 98 条范围内不同读 SQL、1,378 次回放；第四轮 1066 条、26706 次。第三轮不同包含列形状 557 次和 JSON 值 3 次；第四轮的差异原因如下，类型表示继续单列。

## 分批实测

| 批 | 文件 | 段 | 秒 | 读回放 | 写调用 |
| --- | --- | ---: | ---: | ---: | ---: |
| 1 | `test/miss-scout.test.ts`、`test/pending.test.ts`、`test/rules.test.ts`、`test/sql-pg-diff-cases.test.ts`、`test/sql-pg-semantic-cases.test.ts` | 64 | 161.4 | 1429 | 735 |
| 2 | `test/sql-dynamic-read-gaps.test.ts`、`test/sql-dynamic-read-lists.test.ts`、`test/sql-dynamic-navigation.test.ts` | 17 | 57.6 | 365 | 112 |
| 3 | `test/long-tasks.test.ts`、`test/reply-outcomes.test.ts`、`test/flow-signals.test.ts`、`test/learning-digest.test.ts` | 48 | 251.3 | 12033 | 2570 |
| 4 | `test/mocks-store.test.ts`、`test/credentials.test.ts` | 64 | 150.3 | 4338 | 1249 |
| 5 | `test/profiles.test.ts`、`test/spaces.test.ts`、`test/users.test.ts` | 23 | 82.5 | 1573 | 283 |
| 6 | `test/source-duplicates.test.ts`、`test/progress.test.ts`、`test/supervisor.test.ts` | 42 | 129.3 | 6968 | 1460 |

## 语义提醒规则覆盖

完整静态检查有 1036 个语义复核执行点。按规则列出实际回放的不同原 SQL；执行点与 SQL 不是同一口径，规则可重叠，同一 SQL 在不同参数下也可分别落入一致、类型、不同或错误。应用 SQL 与边界夹具分别计数，不能把夹具数当作应用执行点覆盖率。

| 规则 | 静态执行点 | 读 SQL | 写 SQL | 应用 SQL | 夹具 SQL | 一样 SQL | 不同 SQL | 类型 SQL | PG 错误 SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| boolean-arithmetic | 0 | 12 | 0 | 9 | 3 | 12 | 0 | 0 | 0 |
| char | 0 | 6 | 0 | 3 | 3 | 6 | 0 | 0 | 0 |
| coalesce-types | 0 | 104 | 21 | 122 | 3 | 123 | 0 | 6 | 0 |
| concat | 0 | 10 | 4 | 9 | 5 | 14 | 0 | 1 | 0 |
| cross-join-on | 0 | 15 | 0 | 12 | 3 | 15 | 0 | 2 | 0 |
| date | 0 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| datetime | 0 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| division | 0 | 4 | 0 | 1 | 3 | 4 | 0 | 0 | 0 |
| glob | 0 | 9 | 0 | 6 | 3 | 9 | 0 | 0 | 0 |
| group-concat | 0 | 6 | 0 | 3 | 3 | 6 | 0 | 0 | 0 |
| ifnull | 0 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| insert-ignore | 0 | 0 | 14 | 11 | 4 | 12 | 0 | 0 | 0 |
| insert-replace | 0 | 0 | 7 | 4 | 3 | 4 | 0 | 0 | 0 |
| instr | 0 | 10 | 1 | 8 | 3 | 11 | 0 | 0 | 0 |
| integer-predicate | 0 | 38 | 0 | 35 | 3 | 37 | 0 | 5 | 0 |
| is-value | 0 | 12 | 1 | 10 | 3 | 10 | 0 | 3 | 0 |
| json | 0 | 4 | 4 | 5 | 3 | 8 | 0 | 0 | 0 |
| json_array | 0 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| json_array_length | 0 | 24 | 0 | 21 | 3 | 23 | 0 | 3 | 0 |
| json_each | 0 | 90 | 2 | 85 | 7 | 87 | 0 | 11 | 0 |
| json_extract | 0 | 182 | 8 | 173 | 17 | 177 | 0 | 21 | 0 |
| json_group_array | 0 | 6 | 1 | 2 | 5 | 7 | 0 | 0 | 0 |
| json_group_object | 0 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| json_insert | 0 | 3 | 2 | 2 | 3 | 5 | 0 | 0 | 0 |
| json_object | 0 | 7 | 2 | 2 | 7 | 9 | 0 | 0 | 0 |
| json_patch | 0 | 3 | 2 | 2 | 3 | 5 | 0 | 0 | 0 |
| json_remove | 0 | 3 | 4 | 4 | 3 | 7 | 0 | 0 | 0 |
| json_set | 0 | 3 | 8 | 7 | 4 | 11 | 0 | 0 | 0 |
| json_type | 0 | 9 | 0 | 6 | 3 | 9 | 0 | 1 | 0 |
| json_valid | 0 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| json-arrow | 0 | 3 | 0 | 0 | 3 | 0 | 0 | 3 | 0 |
| json-each-number | 0 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| json-numeric | 0 | 16 | 0 | 12 | 4 | 13 | 0 | 3 | 0 |
| json-numeric-is | 0 | 9 | 0 | 6 | 3 | 6 | 0 | 3 | 0 |
| json-parameter | 0 | 6 | 7 | 5 | 8 | 13 | 0 | 0 | 0 |
| julianday | 0 | 5 | 0 | 2 | 3 | 5 | 0 | 0 | 0 |
| miss_knowledge_query | 0 | 1 | 0 | 1 | 0 | 1 | 0 | 0 | 0 |
| nocase | 0 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| recursive-terms | 0 | 17 | 2 | 17 | 2 | 19 | 0 | 2 | 0 |
| rowid | 0 | 129 | 1 | 128 | 2 | 130 | 0 | 0 | 0 |
| scalar-minmax | 0 | 5 | 1 | 3 | 3 | 6 | 0 | 0 | 0 |
| sqlite-catalogue | 0 | 7 | 0 | 4 | 3 | 6 | 0 | 0 | 0 |
| strftime | 0 | 7 | 0 | 4 | 3 | 7 | 0 | 0 | 0 |
| typeof | 0 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| unary-plus | 0 | 11 | 0 | 11 | 0 | 11 | 0 | 2 | 0 |
| unixepoch | 0 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| update-ignore | 0 | 0 | 22 | 22 | 0 | 22 | 0 | 0 | 0 |

## 读查询差异与范围

| 原因 | 调用 | 不同 SQL |
| --- | ---: | ---: |
| SQLite 回读/参数编码失败：Error: no such table: r.archive_rules | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.asks | 2 | 2 |
| SQLite 回读/参数编码失败：Error: no such table: r.attention_rules | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.card_interactions | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.card_reviews | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.cards | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.chat_settings | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.cite_anchors | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.code_checkpoints | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.code_tasks | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.conversations | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.data_queries | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.design_revisions | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.designs | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.digest_done | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.digest_jobs | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.distill_leads | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.distill_nominations | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.feedback | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.file_variants | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.flow_gate_grants | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.flow_objects | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.handled_messages | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.identities | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.item_changes | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.item_chat_follow | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.item_checks | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.item_events | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.item_flow_reviews | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.item_flow_rounds | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.item_flows | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.item_materials | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.item_next | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.item_repairs | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.item_stage_log | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.item_stages | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.item_update_proposals | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.items | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.lark_messages | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.lark_people | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.lark_sent | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.learn_goals | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.listen_contexts | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.listen_problems | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.long_tasks | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.member_capability_overrides | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.memories | 2 | 2 |
| SQLite 回读/参数编码失败：Error: no such table: r.memory_folders | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.memory_recalls | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.memory_rejections | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.messages | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.metric_points | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.metrics | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.mock_set_revisions | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.mock_sets | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.notifications | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.owner_choices | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.page_corrections | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.plugin_blocks | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.plugin_records | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.profile_facts | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.profile_proposals | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.replay_effects | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.replays | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.reply_outcomes | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.reply_samples | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.reply_tasks | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.repo_lessons | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.req_links | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.req_nodes | 2 | 2 |
| SQLite 回读/参数编码失败：Error: no such table: r.req_status | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.req_versions | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.review_findings | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.reviews | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.roles | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.rule_firings | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.rule_handled | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.rules | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.run_events | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.run_scope | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.runs | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.schedules | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.shadow_writes | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.source_aliases | 2 | 2 |
| SQLite 回读/参数编码失败：Error: no such table: r.source_cites | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.source_findings | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.source_locations | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.source_moves | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.source_node_levels | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.source_notes | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.source_routes | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.space_members | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.space_relation_declines | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.space_relations | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.spaces | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.stored_file_uploads | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.study_directions | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.study_findings | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.study_pushes | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.study_scopes | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.study_trials | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.task_types | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.ui_pages | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.ui_views | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.users | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.voice_sessions | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.wiki_coverage_tries | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.wiki_node_homes | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.wiki_nodes | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.wiki_questions | 1 | 1 |
| SQLite 回读/参数编码失败：Error: no such table: r.wiki_spaces | 1 | 1 |
| SQLite 文件元数据 | 1 | 1 |
| missing-table: relation "main.spaces" does not exist | 1 | 1 |
| spaceContent 逐表检查 space_id；这21张 FTS/影子/内部表没有该列，不进入内容统计 | 3 | 1 |
| type-only | 1165 | 35 |
| 全文检索/触发器维护表 | 174 | 27 |
| 快照导入失败：Error: no such table: agent_hosts | 132 | 3 |
| 数据库当前时间/随机值 | 1 | 1 |

## 写操作差分（第一版）

以下只统计 INSERT/UPDATE/DELETE，包含冲突写和 RETURNING；事务命令、按序读调用、段后表和序列在后面的阶段表单列。

| 写结果 | 调用 | 不同 SQL |
| --- | ---: | ---: |
| 结果一样 | 5739 | 374 |
| 类型表示不同 | 0 | 0 |
| 已知且不影响 | 132 | 22 |
| 结果不同 | 83 | 1 |
| PG 错误 | 0 | 0 |
| 范围外 | 455 | 212 |

| 写差异维度 | 调用 | 不同 SQL |
| --- | ---: | ---: |
| 影响行相同，INSERT 返回 rowid 不同 | 83 | 1 |

SQLite 主表保留触发器；PG 未安装这些触发器，派生表仍范围外。逐调用的触发器标记保存在统计里，下面按主表汇总。

| 主表 | 原触发器 | 录制写调用 |
| --- | --- | ---: |
| asks | asks_sync_insert、asks_sync_update | 65 |
| chat_settings | chat_settings_sync_insert、chat_settings_sync_update | 2 |
| chunks | vector_log_delete、vector_log_insert、vector_log_update | 190 |
| code_tasks | code_task_reassigned、code_tasks_sync_insert、code_tasks_sync_update | 55 |
| digest_done | digest_done_sync_insert、digest_done_sync_update | 2 |
| item_changes | situation_item_change、situation_item_change_added | 44 |
| item_events | item_events_sync_insert、item_events_sync_update、situation_item_event | 288 |
| item_materials | item_materials_sync_insert、item_materials_sync_update | 31 |
| item_update_proposals | item_update_proposals_sync_insert、item_update_proposals_sync_update | 2 |
| lark_messages | file_refs_lark_messages_delete、file_refs_lark_messages_insert、file_refs_lark_messages_update、lark_messages_sync_insert、lark_messages_sync_update、situation_human_insert | 39 |
| memories | asks_memories_delete、asks_memories_insert、asks_memories_update、change_memory_insert、change_memory_update | 7 |
| memory_recalls | memory_recalls_sync_insert、memory_recalls_sync_update | 1 |
| messages | file_refs_messages_delete、file_refs_messages_insert、file_refs_messages_update | 167 |
| mock_set_revisions | mock_revisions_trim | 57 |
| mock_sets | mock_sites_insert、mock_sites_update | 58 |
| pages | asks_pages_delete、asks_pages_insert、asks_pages_update、change_page_delete、change_page_insert、change_page_update、pages_created_at | 4 |
| profile_proposals | profile_proposals_sync_insert、profile_proposals_sync_update | 9 |
| review_findings | review_findings_sync_insert、review_findings_sync_update | 6 |
| reviews | reviews_sync_insert、reviews_sync_update | 23 |
| rule_firings | rule_firings_sync_insert、rule_firings_sync_update | 26 |
| run_events | file_refs_run_events_delete、file_refs_run_events_insert、file_refs_run_events_update | 63 |
| runs | credential_grant_end | 758 |
| search_log | search_log_seen | 139 |
| source_locations | source_locations_sync_insert、source_locations_sync_update | 29 |
| source_moves | source_moves_sync_insert、source_moves_sync_update | 2 |
| source_notes | source_notes_sync_insert、source_notes_sync_update | 2 |
| source_routes | source_routes_sync_insert、source_routes_sync_update | 48 |
| sources | change_source_insert、change_source_update、file_refs_sources_delete、file_refs_sources_insert、file_refs_sources_update、sources_attention_timestamp | 127 |



测试用例段前快照导入 PostgreSQL，SQLite 使用原快照副本。按调用顺序重放并比较影响行、RETURNING、INSERT 分配的 rowid 和约束类别；段后核对受影响普通表（含外键级联），再由两库实际分配下一自增值。UPDATE/DELETE 的 lastInsertRowid 是 SQLite 连接历史值，未纳入返回值比较。exec 脚本没有影响行数，比较约束与段后状态。

| 类别 | 调用次数 | 不同 SQL |
| --- | ---: | ---: |
| 结果一样 | 41417 | 1479 |
| 只有类型表示不同 | 1162 | 34 |
| 已知且不影响 | 257 | 58 |
| 不一样 | 820 | 29 |
| PostgreSQL 执行报错 | 0 | 0 |
| 范围外 | 3659 | 1123 |

| 比较阶段 | 项数 | 一致 | 类型表示 | 已知且不影响 | 不同 | PG 错误 | 范围外 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 按序调用 | 37355 | 31666 | 1162 | 136 | 804 | 0 | 3587 |
| 段后普通表 | 4980 | 4907 | 0 | 21 | 16 | 0 | 36 |
| 下一自增值 | 4980 | 4844 | 0 | 100 | 0 | 0 | 36 |

同步列比较边界：

- code_tasks：同步列默认值范围外：sync_key,sync_updated_at
- review_findings：同步列默认值范围外：sync_key,sync_updated_at
- reviews：同步列默认值范围外：sync_key,sync_updated_at
- rule_firings：同步列默认值范围外：sync_key,sync_updated_at
- lark_messages：同步列默认值范围外：sync_key,sync_updated_at
- asks：同步列默认值范围外：sync_key,sync_updated_at
- item_checks：同步列默认值范围外：sync_key,sync_updated_at
- item_events：同步列默认值范围外：sync_key,sync_updated_at
- item_materials：同步列默认值范围外：sync_key,sync_updated_at
- item_update_proposals：同步列默认值范围外：sync_key,sync_updated_at
- profile_proposals：同步列默认值范围外：sync_key,sync_updated_at
- source_locations：同步列默认值范围外：sync_key,sync_updated_at
- source_notes：同步列默认值范围外：sync_key,sync_updated_at
- source_routes：同步列默认值范围外：sync_key,sync_updated_at
- sources：同步列默认值范围外：attention_at
- item_stage_log：同步列默认值范围外：sync_key
- chat_settings：同步列默认值范围外：sync_key,sync_updated_at
- memory_recalls：同步列默认值范围外：sync_key,sync_updated_at
- digest_done：同步列默认值范围外：sync_key,sync_updated_at
- source_moves：同步列默认值范围外：sync_key,sync_updated_at

同一条 SQL 在不同参数或快照下可落入不同类别，表中不同 SQL 列不能相加；调用次数互斥。

### 比较规则

行数、列名、NULL/空字符串严格比较。JSON 对象/数组文本解析后按值比较，时间文本逐字比较。数值 1/1.0 相同；整数文本与数字、布尔与 0/1 相同值归为类型表示差异，单列且不计通过。BLOB 按字节。无外层排序或排序键在结果中有并列时比较保留重复次数的多重集合；只有投影中可确认且唯一的外层排序键才逐行比较。未投影、复杂排序表达式保守按集合。

### 差异与范围外的原因

| 类别 / 原因 | 调用 | 处理建议 |
| --- | ---: | --- |
| JSON 标量动态类型/条件 | 9 | 逐条 SQL 的根因与处理见下一张判定表 |
| SQLite 原副本重放约束与录制不同 | 115 | 逐条 SQL 的根因与处理见下一张判定表 |
| SQLite 文件元数据 | 4 | 保持 SQLite 文件检查专用入口，外部数据库不重放。 |
| eligibleIds 只用于 SQL IN 和 Set 成员判断，不读取聚合数组顺序 | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较 | 7 | 逐条 SQL 的根因与处理见下一张判定表 |
| run 读取返回 SQLite 历史变化数 | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| spaceContent 逐表检查 space_id；这21张 FTS/影子/内部表没有该列，不进入内容统计 | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| sqlite-administration | 1569 | 逐条 SQL 的根因与处理见下一张判定表 |
| type-only | 1162 | 在驱动值编码边界明确数字文本、布尔与 0/1 的返回契约，继续单列直到调用方核对。 |
| 全文检索/触发器维护表 | 438 | 逐条 SQL 的根因与处理见下一张判定表 |
| 凭据按user_id/kind定位，检查队列按check_day排序；不消费自身rowid | 11 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：agent_work_tasks | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：archive_rules | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：asks | 2 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：attention_rules | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：browser_watches | 7 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：card_interactions | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：card_reviews | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：cards | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：chat_settings | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：chunks | 5 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：ci_watches | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：cite_anchors | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：code_checkpoints | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：code_refs | 5 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：code_tasks | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：conversations | 5 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：credential_holds | 9 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：data_queries | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：design_revisions | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：designs | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：digest_done | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：digest_jobs | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：distill_leads | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：distill_nominations | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：eval_cases | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：external_item_links | 2 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：feedback | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：feedback,designs | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：file_variants | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：flow_gate_grants | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：flow_objects | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：handled_messages | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：identities | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：improve_goals | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：incidents | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：item_changes | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：item_chat_follow | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：item_checks | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：item_events | 11 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：item_flow_reviews | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：item_flow_rounds | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：item_flows | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：item_materials | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：item_next | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：item_provider_targets | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：item_provider_writes | 2 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：item_repairs | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：item_stage_log | 2 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：item_stages | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：item_update_proposals | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：items | 8 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：lark_doc_subscriptions | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：lark_kb_failures | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：lark_kb_pending | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：lark_kb_reads | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：lark_meetings | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：lark_message_lines | 2 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：lark_messages | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：lark_sent | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：learn_goals | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：listen_contexts | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：listen_problems | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：long_tasks | 8 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：member_capability_overrides | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：memories | 10 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：memory_folders | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：memory_recalls | 2 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：memory_rejections | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：messages | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：metric_points | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：metrics | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：mock_proposals | 7 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：mock_set_revisions | 5 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：mock_sets | 8 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：notifications | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：notifications,long_tasks | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：owner_choices | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：page_aliases | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：page_corrections | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：page_writes | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：pages | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：peer_shares | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：platform_watches | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：plugin_blocks | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：plugin_records | 5 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：profile_facts | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：profile_proposals | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：pulled_repositories | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：quality_audits | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：replay_effects | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：replays | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：reply_outcomes | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：reply_samples | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：reply_tasks | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：repo_lessons | 9 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：req_links | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：req_nodes | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：req_status | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：req_tests | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：req_versions | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：review_findings | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：reviews | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：roles | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：roles,runs | 2 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：rule_firings | 2 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：rule_handled | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：rules | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：run_artifacts | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：run_events | 2 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：run_scope | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：runs | 6 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：schedules | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：shadow_writes | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：source_access | 2 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：source_aliases | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：source_cites | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：source_findings | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：source_locations | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：source_moves | 2 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：source_node_levels | 5 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：source_notes | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：source_routes | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：source_viewers | 2 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：sources | 5 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：space_members | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：space_relation_declines | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：space_relations | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：spaces | 13 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：stored_file_uploads | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：study_directions | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：study_findings | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：study_pushes | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：study_scopes | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：study_trials | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：symbols | 5 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：task_types | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：ui_pages | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：ui_views | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：users | 2 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：voice_sessions | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：web_research_tasks | 3 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：wiki_coverage_tries | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：wiki_node_homes | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：wiki_nodes | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：wiki_questions | 4 | 逐条 SQL 的根因与处理见下一张判定表 |
| 前序范围外写入影响表：wiki_spaces | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 100 | 逐条 SQL 的根因与处理见下一张判定表 |
| 应用不读该次 run 的插入行号 | 125 | 逐条 SQL 的根因与处理见下一张判定表 |
| 开通提醒只消费插入changes，以user_id去重；不消费自身rowid | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 按message_id关联反馈，汇总按at过滤，不消费自身rowid | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 按origin_space/uri与source_id定位，同步用自然键，不消费自身rowid | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 按source_id/message_id关联，按line排序，不消费自身rowid | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 按source_id定位路由，同步用自然键，不消费自身rowid | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 按提案id定位，状态列表按created_at排序，不消费自身rowid | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 排序/截断选择 | 108 | 逐条 SQL 的根因与处理见下一张判定表 |
| 数据库当前时间/随机值 | 7 | 逐条 SQL 的根因与处理见下一张判定表 |
| 普通列值差异 | 686 | 逐条 SQL 的根因与处理见下一张判定表 |
| 段前快照导入失败 | 200 | 逐条 SQL 的根因与处理见下一张判定表 |
| 段后普通表不同 | 16 | 逐条 SQL 的根因与处理见下一张判定表 |
| 结构/文件管理脚本或非基线表写入 | 925 | 逐条 SQL 的根因与处理见下一张判定表 |
| 行数/筛选/分页差异 | 1 | 逐条 SQL 的根因与处理见下一张判定表 |
| 隐含行号没有排序/翻页消费；主表用自然键定位，普通列继续比较 | 4 | 逐条 SQL 的根因与处理见下一张判定表 |

### 逐条 SQL 判定

| 位置 / SQL | 现象 | 根因 | 归类 | 处理 |
| --- | --- | --- | --- | --- |
| src/rules/store.ts:388 · `select * from rule_firings where rule_id = ? order by id desc limit ?` | 13 次；排序/截断选择；列 sync_key,sync_updated_at | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| 段后/夹具 · `下一自增值 rules.rowid` | 1 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `下一自增值 schedules.rowid` | 1 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `下一自增值 kv.rowid` | 7 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `insert or replace into kv(key,value) values(?,'replaced-0')` | 1 次；kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较；列 lastInsertRowid | kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `insert or ignore into kv(key,value) values(?,?)` | 2 次；kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较；列 lastInsertRowid | kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `insert or ignore into kv(key,value) values(?,'ignored-1')` | 1 次；kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较；列 lastInsertRowid | kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `insert or replace into kv(key,value) values(?,'replaced-1')` | 1 次；kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较；列 lastInsertRowid | kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `insert or ignore into kv(key,value) values(?,'ignored-2')` | 1 次；kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较；列 lastInsertRowid | kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `insert or replace into kv(key,value) values(?,'replaced-2')` | 1 次；kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较；列 lastInsertRowid | kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/items/pending.ts:47 · `with recursive scope as (select value from json_each(?)) select a.*, i.id itemId, coalesce(json_extract(a.context,'$.deadline'),json_extract(a.context,'$.expiresAt')) deadline from asks a left join ru` | 1 次；JSON 标量动态类型/条件；列 sync_key,sync_updated_at | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| src/wiki/miss-leads.ts:86 · `with recent as materialized (select s.*, r.space_id from search_log s indexed by search_log_at join runs r on r.id=s.run_id join spaces p on p.id=r.space_id where s.at>=:recent and s.at<:at and s.purp` | 1 次；eligibleIds 只用于 SQL IN 和 Set 成员判断，不读取聚合数组顺序；列 eligibleIds | eligibleIds 只用于 SQL IN 和 Set 成员判断，不读取聚合数组顺序 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/sources/cite-anchors.ts:142 · `select sync_key, text, source_refs from item_events where id = ?` | 282 次；普通列值差异；列 sync_key | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| src/sources/store.ts:201 · `insert into chunks(source_id,space_id,ord,kind,title,path,line_start,line_end,text) values(?,?,?,?,?,?,?,?,?)` | 83 次；普通列值差异；列 lastInsertRowid | 实际插入的行号因冲突消耗序列或 REPLACE 保留旧行而不同 | 应用依赖或夹具语义 | 消费点保留失败；可选择保留 SQLite 分配或独立回放并映射生成 id，另核对 REPLACE 删除/级联 |
| src/sources/store.ts:220 · `select id from chunks where source_id = ?` | 52 次；普通列值差异；列 id | 普通列值差异 | 应用依赖待定 | 保留失败及具体差异列，按调用方消费评估；不放宽数值、排序和普通列比较 |
| 段后/夹具 · `select "id","source_id","space_id","ord","kind","title","path","line_start","line_end","text","embedding" from "chunks"` | 12 次；段后普通表不同；列 id | 段后普通表不同 | 应用依赖待定 | 保留失败及具体差异列，按调用方消费评估；不放宽数值、排序和普通列比较 |
| 段后/夹具 · `下一自增值 chunks.id` | 12 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/items/materials.ts:141 · `select * from item_materials where item_id = ? and kind = ? and ref = ?` | 28 次；普通列值差异；列 sync_key,sync_updated_at | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| src/flows/store.ts:76 · `select * from item_stage_log where item_id = ? order by id desc limit ?` | 37 次；排序/截断选择；列 sync_key | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| src/agents/asks.ts:142 · `select * from asks where id = ?` | 64 次；普通列值差异；列 sync_key,sync_updated_at | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| src/agents/asks.ts:387 · `select * from asks where id = ? and status = 'pending'` | 7 次；普通列值差异；列 sync_key,sync_updated_at | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| 段后/夹具 · `下一自增值 item_stages.rowid` | 25 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/agents/asks.ts:158 · `select * from asks where json_extract(context, '$.notificationOnly') is not 1 order by created_at desc limit 50` | 3 次；JSON 标量动态类型/条件；列 sync_key,sync_updated_at | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| src/agents/reply-outcomes.ts:107 · `insert into reply_outcomes(run_id, at, channel, chat_id, conversation_id, message_id, due_at) values(?,?,?,?,?,?,?) on conflict(run_id) do update set at = max(at, excluded.at), due_at = max(due_at, ex` | 2 次；应用不读该次 run 的插入行号；列 lastInsertRowid | 应用不读该次 run 的插入行号 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `下一自增值 reply_outcomes.rowid` | 2 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/agents/asks.ts:158 · `select * from asks where json_extract(context, '$.notificationOnly') is not 1 and status = ? and conversation_id = ? order by created_at desc limit 50` | 5 次；JSON 标量动态类型/条件；列 sync_key,sync_updated_at | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| src/items/store.ts:132 · `select * from item_events where item_id = ? order by id` | 2 次；排序/截断选择；列 sync_key,sync_updated_at | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| src/core/pull-data.ts:232 · `select name from sqlite_master where type = 'trigger' and name glob '*_sync_*'` | 1 次；行数/筛选/分页差异；列 name | SQLite 目录包含 FTS、影子表和内部表；PG 目录只列普通表 | 已知且不影响 | 清理/统计入口先筛选所需列；PG 用 current_schema 的信息目录，迁移后索引单独管理 |
| 段后/夹具 · `下一自增值 space_members.rowid` | 2 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `select "rowid","id","space_id","slug","title","summary","kind","body","hash","updated_at","created_at","asks" from "pages"` | 2 次；段后普通表不同；列 created_at | 段后普通表不同 | 应用依赖待定 | 保留失败及具体差异列，按调用方消费评估；不放宽数值、排序和普通列比较 |
| src/items/materials.ts:131 · `insert into item_materials(item_id, kind, ref, label, meta, added_by, created_at) values(?,?,?,?,?,?,?) on conflict(item_id, kind, ref) do update set label = excluded.label, meta = excluded.meta, adde` | 1 次；应用不读该次 run 的插入行号；列 lastInsertRowid | 应用不读该次 run 的插入行号 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `select "id","item_id","kind","ref","label","meta","added_by","created_at" from "item_materials"` | 2 次；段后普通表不同；列 id | 段后普通表不同 | 应用依赖待定 | 保留失败及具体差异列，按调用方消费评估；不放宽数值、排序和普通列比较 |
| 段后/夹具 · `下一自增值 item_materials.id` | 2 次；前序范围外写入影响表：item_materials；列  | 前序范围外写入影响表：item_materials | 范围外 | 只传播到该表、触发器派生表及外键级联闭包；其他表继续回放 |
| src/items/materials.ts:44 · `select * from item_materials where item_id = ? order by kind, id` | 1 次；排序/截断选择；列 sync_key,sync_updated_at | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| src/flows/signals.ts:129 · `insert or replace into kv(key,value) values(?,?)` | 2 次；应用不读该次 run 的插入行号；列 lastInsertRowid | 应用不读该次 run 的插入行号 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `select "rowid","key","value" from "kv"` | 2 次；隐含行号没有排序/翻页消费；主表用自然键定位，普通列继续比较；列 rowid | 隐含行号没有排序/翻页消费；主表用自然键定位，普通列继续比较 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `下一自增值 item_follow_cursors.rowid` | 2 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `下一自增值 listen_contexts.rowid` | 2 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/flows/store.ts:101 · `insert into item_stages(item_id,stage_id,state,attempt,entered_at,done_at,"by",waiting_on,evidence,note,ask_id,since,control,updated_at,round) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) on conflict(item_id` | 2 次；应用不读该次 run 的插入行号；列 lastInsertRowid | 应用不读该次 run 的插入行号 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/flows/follow-findings.ts:47 · `insert into item_follow_cursors(item_id,source_id,started_at,line,source_updated_at,seen,updated_at) values(?,?,?,0,?,'',?) on conflict(item_id,source_id) do nothing` | 1 次；应用不读该次 run 的插入行号；列 lastInsertRowid | 应用不读该次 run 的插入行号 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `select "rowid","item_id","source_id","started_at","line","source_updated_at","seen","updated_at" from "item_follow_cursors"` | 1 次；隐含行号没有排序/翻页消费；主表用自然键定位，普通列继续比较；列 rowid | 隐含行号没有排序/翻页消费；主表用自然键定位，普通列继续比较 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `select "rowid","item_id","stage_id","state","attempt","entered_at","done_at","by","waiting_on","evidence","note","ask_id","since","control","updated_at","round" from "item_stages"` | 1 次；隐含行号没有排序/翻页消费；主表用自然键定位，普通列继续比较；列 rowid | 隐含行号没有排序/翻页消费；主表用自然键定位，普通列继续比较 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `下一自增值 item_flows.rowid` | 1 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `下一自增值 credential_holds.rowid` | 30 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `select "rowid","set_id","revision","snapshot","note","updated_by","updated_at" from "mock_set_revisions"` | 3 次；段后普通表不同；列 rowid,set_id,revision,snapshot,note,updated_by,updated_at | PG UPSERT 保留旧行，SQLite REPLACE 重插或普通序列分配不同 | 行号/REPLACE 语义 | 依赖表保持失败；无行号消费的 REPLACE 表单列，并继续比较普通列与级联 |
| src/agents/credentials.ts:95 · `insert into credential_holds(user_id,kind,state,account_name,expires_at,refresh_at,check_day,checked_at,sharing,notified,last_used_at,error,provision,supplied_backends) values(?,?,?,?,?,?,?,?,?,?,?,?,` | 27 次；应用不读该次 run 的插入行号；列 lastInsertRowid | 应用不读该次 run 的插入行号 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `select "rowid","user_id","kind","state","account_name","expires_at","refresh_at","check_day","checked_at","sharing","notified","last_used_at","error","provision","supplied_backends" from "credential_h` | 12 次；凭据按user_id/kind定位，检查队列按check_day排序；不消费自身rowid；列 rowid | 凭据按user_id/kind定位，检查队列按check_day排序；不消费自身rowid | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/agents/credential-registry.ts:146 · `insert into credential_holds(user_id,kind,sharing) values(?,?,?) on conflict(user_id,kind) do update set check_day=''` | 1 次；应用不读该次 run 的插入行号；列 lastInsertRowid | 应用不读该次 run 的插入行号 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `下一自增值 credential_kinds.rowid` | 4 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `下一自增值 conversation_sessions.rowid` | 2 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/agents/credentials.ts:688 · `insert into credential_onboarding(user_id,notified_at) values(?,?) on conflict(user_id) do nothing` | 1 次；应用不读该次 run 的插入行号；列 lastInsertRowid | 应用不读该次 run 的插入行号 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `select "rowid","user_id","notified_at" from "credential_onboarding"` | 1 次；开通提醒只消费插入changes，以user_id去重；不消费自身rowid；列 rowid | 开通提醒只消费插入changes，以user_id去重；不消费自身rowid | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `下一自增值 credential_onboarding.rowid` | 1 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/agents/proposals.ts:46 · `insert into profile_proposals(id, target, kind, title, body, reason, status, run_id, created_at) values(?,?,?,?,?,?,'pending',?,?) on conflict(id) do update set body = excluded.body, reason = excluded` | 2 次；应用不读该次 run 的插入行号；列 lastInsertRowid | 应用不读该次 run 的插入行号 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `select "rowid","id","target","kind","title","body","reason","status","run_id","created_at","resolved_at","resolved_by","expiry_notice_at" from "profile_proposals"` | 1 次；按提案id定位，状态列表按created_at排序，不消费自身rowid；列 rowid | 按提案id定位，状态列表按created_at排序，不消费自身rowid | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `下一自增值 profile_proposals.rowid` | 1 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/core/spaces.ts:278 · `select name from sqlite_master where type = 'table'` | 3 次；spaceContent 逐表检查 space_id；这21张 FTS/影子/内部表没有该列，不进入内容统计；列 name | spaceContent 逐表检查 space_id；这21张 FTS/影子/内部表没有该列，不进入内容统计 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/agents/code-tasks.ts:241 · `select * from code_tasks where work_id = ? and seq = ?` | 113 次；普通列值差异；列 sync_key,sync_updated_at | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| src/agents/code-tasks.ts:238 · `select * from code_tasks where work_id = ? order by seq` | 33 次；排序/截断选择；列 sync_key,sync_updated_at | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| src/agents/review.ts:492 · `select * from reviews where code_run_id in (?) order by round, created_at` | 14 次；排序/截断选择；列 sync_key,sync_updated_at | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| src/agents/review.ts:494 · `select f.*, t.seq as task_seq from review_findings f left join code_tasks t on t.id = f.task_id where f.review_id in (?) order by f.id` | 2 次；排序/截断选择；列 sync_key,sync_updated_at | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| src/sources/cite-anchors.ts:132 · `select sync_key from review_findings where id = ?` | 2 次；普通列值差异；列 sync_key | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| src/agents/review.ts:492 · `select * from reviews where code_run_id in (?,?) order by round, created_at` | 3 次；排序/截断选择；列 sync_key,sync_updated_at | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| src/agents/review.ts:494 · `select f.*, t.seq as task_seq from review_findings f left join code_tasks t on t.id = f.task_id where f.review_id in (?,?) order by f.id` | 1 次；排序/截断选择；列 sync_key,sync_updated_at | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| src/channels/lark-feedback.ts:36 · `insert into lark_sent(message_id, chat_id, run_id, conversation_id, purpose, bot, at) values(?,?,?,?,?,?,?) on conflict(message_id) do update set chat_id = coalesce(excluded.chat_id, lark_sent.chat_id` | 13 次；应用不读该次 run 的插入行号；列 lastInsertRowid | 应用不读该次 run 的插入行号 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/sources/archive.ts:107 · `select * from source_routes where source_id=?` | 54 次；普通列值差异；列 sync_key,sync_updated_at | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| src/sources/archive.ts:187 · `insert into source_routes(source_id,origin_space,mode,reason,rule_id,decision_hash,pending) values(?,?,?,?,?,?,?) on conflict(source_id) do update set mode=excluded.mode,reason=excluded.reason,rule_id` | 25 次；应用不读该次 run 的插入行号；列 lastInsertRowid | 应用不读该次 run 的插入行号 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/sources/archive.ts:189 · `insert or ignore into source_locations(origin_space,uri,source_id) values(?,?,?)` | 25 次；应用不读该次 run 的插入行号；列 lastInsertRowid | 应用不读该次 run 的插入行号 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/sources/store.ts:188 · `insert or ignore into source_routes(source_id,origin_space,mode,reason,decision_hash) values(?,?,'manual','导入时指定空间',?)` | 2 次；应用不读该次 run 的插入行号；列 lastInsertRowid | 应用不读该次 run 的插入行号 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/channels/lark-messages.ts:254 · `insert into lark_messages(message_id,chat_id,thread_id,parent_id,sender_id,sender_name,sender_kind,msg_type,content,create_ms,source_id,line,archive,resources,reactions,mentions,raw_content,position) ` | 9 次；应用不读该次 run 的插入行号；列 lastInsertRowid | 应用不读该次 run 的插入行号 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/channels/lark-messages.ts:292 · `insert into lark_message_lines(source_id,message_id,line) values(?,?,?) on conflict(source_id,message_id) do update set line = excluded.line` | 9 次；应用不读该次 run 的插入行号；列 lastInsertRowid | 应用不读该次 run 的插入行号 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/agents/home.ts:141 · `insert into kv(key, value) values(?, ?) on conflict(key) do nothing` | 3 次；应用不读该次 run 的插入行号；列 lastInsertRowid | 应用不读该次 run 的插入行号 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `select "rowid","source_id","message_id","line" from "lark_message_lines"` | 2 次；前序范围外写入影响表：lark_message_lines；列  | 前序范围外写入影响表：lark_message_lines | 范围外 | 只传播到该表、触发器派生表及外键级联闭包；其他表继续回放 |
| 段后/夹具 · `select "rowid","message_id","chat_id","thread_id","parent_id","sender_id","sender_name","sender_kind","msg_type","content","create_ms","source_id","line","archive","resources","reactions","mentions","` | 1 次；段后普通表不同；列 rowid | PG UPSERT 保留旧行，SQLite REPLACE 重插或普通序列分配不同 | 行号/REPLACE 语义 | 依赖表保持失败；无行号消费的 REPLACE 表单列，并继续比较普通列与级联 |
| 段后/夹具 · `select "rowid","message_id","chat_id","run_id","conversation_id","purpose","bot","at" from "lark_sent"` | 1 次；按message_id关联反馈，汇总按at过滤，不消费自身rowid；列 rowid | 按message_id关联反馈，汇总按at过滤，不消费自身rowid | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `select "rowid","origin_space","uri","source_id" from "source_locations"` | 2 次；前序范围外写入影响表：source_locations；列  | 前序范围外写入影响表：source_locations | 范围外 | 只传播到该表、触发器派生表及外键级联闭包；其他表继续回放 |
| 段后/夹具 · `select "rowid","source_id","origin_space","mode","reason","rule_id","decision_hash","pending","ingest","verdict","suggested" from "source_routes"` | 2 次；前序范围外写入影响表：source_routes；列  | 前序范围外写入影响表：source_routes | 范围外 | 只传播到该表、触发器派生表及外键级联闭包；其他表继续回放 |
| 段后/夹具 · `下一自增值 lark_message_lines.rowid` | 2 次；前序范围外写入影响表：lark_message_lines；列  | 前序范围外写入影响表：lark_message_lines | 范围外 | 只传播到该表、触发器派生表及外键级联闭包；其他表继续回放 |
| 段后/夹具 · `下一自增值 lark_messages.rowid` | 1 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `下一自增值 lark_sent.rowid` | 1 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `下一自增值 source_locations.rowid` | 2 次；前序范围外写入影响表：source_locations；列  | 前序范围外写入影响表：source_locations | 范围外 | 只传播到该表、触发器派生表及外键级联闭包；其他表继续回放 |
| 段后/夹具 · `下一自增值 source_routes.rowid` | 2 次；前序范围外写入影响表：source_routes；列  | 前序范围外写入影响表：source_routes | 范围外 | 只传播到该表、触发器派生表及外键级联闭包；其他表继续回放 |
| 段后/夹具 · `下一自增值 member_capability_overrides.rowid` | 1 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| src/sources/attention.ts:455 · `select * from source_notes where source_id = ? order by coalesce(line_start, 0), id` | 2 次；排序/截断选择；列 sync_key,sync_updated_at | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| src/sources/attention.ts:463 · `select * from source_notes n where n.source_id in (select value from json_each(?)) and n.status != 'rejected' and n.stale_at is null` | 1 次；普通列值差异；列 sync_key,sync_updated_at | 返回行的同步/关注列由 SQLite 触发器或默认值生成；PG 缺相同维护时机 | 待迁移的一致性 | 按 sql-triggers-fts-plan.md 对应组安装等价触发器；分别验证唯一键格式和时间，不删返回列 |
| 段后/夹具 · `下一自增值 wiki_nodes.rowid` | 1 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |
| 段后/夹具 · `下一自增值 wiki_spaces.rowid` | 1 次；序列跳号在契约内：不低于两库下界，连续实际分配单调；列 next | 序列跳号在契约内：不低于两库下界，连续实际分配单调 | 已知且不影响 | 保留独立计数；实际消费的行号和序列下界仍严格验证 |

### 不一样例子

- **规则**：output-star, parameters；位置 omem · src/rules/store.ts:388；入口 all/all；参数形状 string, number。

```sql
select * from rule_firings where rule_id = ? order by id desc limit ?
```

原因：排序/截断选择。SQLite：{"rowCount":1,"rows":[{}],"missing":[]}；PostgreSQL：{"rowCount":1,"rows":[{}],"missing":[]}。

- **规则**：output-star, parameters；位置 omem · src/flows/store.ts:76；入口 all/all；参数形状 string, number。

```sql
select * from item_stage_log where item_id = ? order by id desc limit ?
```

原因：排序/截断选择。SQLite：{"rowCount":5,"rows":[{},{},{}],"missing":[]}；PostgreSQL：{"rowCount":5,"rows":[{},{},{}],"missing":[]}。

- **规则**：output-star, output-alias, parameters, json_each, json_extract, coalesce-types, integer-predicate；位置 omem · src/items/pending.ts:47；入口 all/all；参数形状 string, string, string。

```sql
with recursive scope as (select value from json_each(?)) select a.*, i.id itemId, coalesce(json_extract(a.context,'$.deadline'),json_extract(a.context,'$.expiresAt')) deadline
     from asks a left join runs r on r.id=coalesce(a.run_id,json_extract(a.context,'$.runId')) left join conversations t on t.id=a.conversation_id
     left join items i on i.id=coalesce(json_extract(a.context,'$.itemId'),json_extract(a.context,'$.lineId'),json_extract(r.input,'$.itemId'),json_extract(r.input,'$.lineState'))
     where a.status='pending' and a.user_id=? and (i.id is null or coalesce(i.user_id,'owner') = ?)
       and json_extract(a.context,'$.codeQuestionWorkId') is null
       and coalesce(json_extract(a.context,'$.handler'),'')!='behavior-change'
       and not (a.kind='suggestion' and json_extract(a.context,'$.handler') is null)
       and (coalesce(json_extract(a.context,'$.handler'),'')!='item-step' or i.status not in ('done','cancelled','expired')) and 1
       and 1 and 1 and 1
       and 1
       
     order by a.created_at desc, a.id limit 100
```

原因：JSON 标量动态类型/条件。SQLite：{"rowCount":1,"rows":[{}],"missing":[]}；PostgreSQL：{"rowCount":1,"rows":[{}],"missing":[]}。

- **规则**：output-star, json_extract, json-numeric-is, is-value；位置 omem · src/agents/asks.ts:158；入口 all/all；参数形状 。

```sql
select * from asks where json_extract(context, '$.notificationOnly') is not 1 order by created_at desc limit 50
```

原因：JSON 标量动态类型/条件。SQLite：{"rowCount":1,"rows":[{}],"missing":[]}；PostgreSQL：{"rowCount":1,"rows":[{}],"missing":[]}。

- **规则**：parameters；位置 omem · src/sources/cite-anchors.ts:142；入口 one/get；参数形状 number。

```sql
select sync_key, text, source_refs from item_events where id = ?
```

原因：普通列值差异。SQLite：{"rowCount":1,"rows":[{}],"missing":[]}；PostgreSQL：{"rowCount":1,"rows":[{}],"missing":[]}。

- **规则**：parameters；位置 omem · src/sources/store.ts:201；入口 stmt/run；参数形状 string, string, number, string, string, string, number, number, string。

```sql
insert into chunks(source_id,space_id,ord,kind,title,path,line_start,line_end,text) values(?,?,?,?,?,?,?,?,?)
```

原因：普通列值差异。SQLite：{"rowCount":1,"rows":[{"lastInsertRowid":17}],"missing":[]}；PostgreSQL：{"rowCount":1,"rows":[{"lastInsertRowid":34}],"missing":[]}。

- **规则**：；位置 测试夹具；入口 segment/table；参数形状 。

```sql
select "id","source_id","space_id","ord","kind","title","path","line_start","line_end","text","embedding" from "chunks"
```

原因：段后普通表不同。SQLite：{"rowCount":5,"rows":[{"id":4},{"id":12},{"id":14}],"missing":[]}；PostgreSQL：{"rowCount":5,"rows":[{"id":8},{"id":20},{"id":24}],"missing":[]}。

- **规则**：；位置 测试夹具；入口 segment/table；参数形状 。

```sql
select "rowid","id","space_id","slug","title","summary","kind","body","hash","updated_at","created_at","asks" from "pages"
```

原因：段后普通表不同。SQLite：{"rowCount":2,"rows":[{"created_at":"<文本>"},{"created_at":"<文本>"}],"missing":[]}；PostgreSQL：{"rowCount":2,"rows":[{"created_at":null},{"created_at":null}],"missing":[]}。

- **规则**：sqlite-catalogue, glob；位置 omem · src/core/pull-data.ts:232；入口 all/all；参数形状 。

```sql
select name from sqlite_master where type = 'trigger' and name glob '*_sync_*'
```

原因：行数/筛选/分页差异。SQLite：{"rowCount":40,"rows":[{"name":"<文本>"},{"name":"<文本>"},{"name":"<文本>"}],"missing":[]}；PostgreSQL：{"rowCount":0,"rows":[],"missing":["name"]}。


### 只有类型表示不同例子

- **规则**：output-alias, parameters；位置 omem · src/auth/capabilities.ts:83；入口 one/get；参数形状 string。

```sql
select role, kind, status='active' and disabled_at is null active from users where id=?
```

原因：type-only。SQLite：{"rowCount":1,"rows":[{"active":1}],"missing":[]}；PostgreSQL：{"rowCount":1,"rows":[{"active":true}],"missing":[]}。

- **规则**：output-alias, json_extract；位置 omem · src/auth/capabilities.ts:95；入口 all/all；参数形状 。

```sql
select id,kind,owner_id,parent_id,json_extract(settings,'$.mirror') is not null mirror from spaces
```

原因：type-only。SQLite：{"rowCount":1,"rows":[{"mirror":0}],"missing":[]}；PostgreSQL：{"rowCount":1,"rows":[{"mirror":false}],"missing":[]}。

### 覆盖范围

| 来源模块 | 不同 SQL | 范围内调用 | 范围外调用 |
| --- | ---: | ---: | ---: |
| src/agents | 349 | 9772 | 45 |
| src/auth | 35 | 5056 | 200 |
| src/browser | 1 | 1 | 0 |
| src/channels | 89 | 1095 | 0 |
| src/core | 1106 | 5053 | 3000 |
| src/data | 2 | 4 | 0 |
| src/designs | 4 | 378 | 0 |
| src/evals | 2 | 5 | 0 |
| src/flows | 80 | 5732 | 0 |
| src/insights | 36 | 93 | 15 |
| src/items | 62 | 1945 | 4 |
| src/learn | 8 | 11 | 0 |
| src/memory | 21 | 47 | 8 |
| src/mentions | 3 | 6 | 0 |
| src/mocks | 15 | 299 | 5 |
| src/plugins | 18 | 260 | 1 |
| src/remote | 1 | 18 | 0 |
| src/rules | 26 | 331 | 0 |
| src/search | 19 | 32 | 5 |
| src/server | 9 | 12 | 0 |
| src/situations | 10 | 4 | 97 |
| src/sources | 130 | 2316 | 193 |
| src/studies | 12 | 36 | 0 |
| src/web | 2 | 2 | 0 |
| src/wiki | 36 | 346 | 4 |
| 段后表与序列 | 258 | 9888 | 72 |
| 测试夹具 | 299 | 914 | 10 |

导入跳过的 FTS/派生表及相关视图：`ask_vectors`、`change_log`、`chunks_fts`、`code_task_run_history`、`credential_run_grants`、`memories_fts`、`mock_set_sites`、`pages_fts`、`reqs_fts`、`search_seen`、`situation_feedback`、`situation_instances`、`stored_file_refs`、`vector_log`。

### 范围与后续

普通表导入跳过 FTS 与跨表触发器派生表，关联查询列范围外。URL 应用函数、当前时间/随机函数和 SQLite 元数据另列。结构/文件管理写脚本和非基线表写入列范围外。导入失败按段单列；错误使用约束类别与 SQLSTATE，参数只展示类型，文本预览脱敏。

FTS、跨表触发器派生表待共用能力后纳入。主表保留 SQLite 原触发器；段后仅剔除默认值或同表触发器赋值使用随机/当前时间的列，逐项列出列名。同步列的默认值、维护行为和显式返回仍是后续一致性边界。无法重放的写调用只把触及表、触发器目标和外键级联闭包标成范围外；其余调用继续比较，下一段重新恢复。事务失败后各库实际执行状态保留，回滚后继续比较。
