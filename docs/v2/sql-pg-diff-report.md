# PostgreSQL 同数据读写差分回归

2026-12-06；17 个测试文件，216 个段，录制及双库回放合计 523.1 秒。每批两个 worker，批间停 3 秒；只使用隔离测试数据。

读查询在每段结束快照上重新执行，用于和第三轮的同数据只读结果对照。写差分从每段开始快照的副本执行全部录制调用，保留事务顺序、影响行、RETURNING 和约束类别；段后比较碰过的普通表、级联受影响表及实际下一自增值。

三类列形状差异全部为 0：星号多出的隐含行号（第三轮 487 次）、默认表达式名（27 次）、别名大小写（43 次）。原三处 JSON 数值文本条件、空聚合、聚合类型/顺序差异也为 0。扩大后新发现的 3 次读不同是同一条目录枚举 SQL，属于目录内容范围差异。

成功五批的测试共 190 通过、1 个既有条件跳过。前四批由批脚本执行，第五批单独执行后合并统计；当前批脚本已包含完整五批。523.1 秒是各批录制/回放之和，含暂停和进程启动约 542 秒。

修复前的首轮尝试保留摘要为 414.8 秒，第二次前两批合计 156.3 秒、第三批测试 98.8 秒后兼容函数安装失败；单独第三批复验为 192.8 秒，原四文件复验为 86.8 秒。假 ACP 回答的定点录制复验另用 16.8 秒。已保留摘要合计约 24.8 分钟；部分失败尝试的完整秒数未重建，包含暂停/启动/异常清理的保守估计低于 30 分钟，满足一小时预算。最终统计只用成功的五批，各次失败和复验没有重复计入覆盖。

## 第三轮与第四轮的读查询对照

| 类别 | 第三轮调用 | 第四轮调用 | 第四轮不同 SQL |
| --- | ---: | ---: | ---: |
| 结果一样 | 790 | 18895 | 888 |
| 类型表示不同 | 28 | 597 | 26 |
| 结果不同 | 560 | 3 | 1 |
| PG 错误 | 0 | 24 | 5 |
| 范围外 | 58 | 314 | 143 |

第三轮 98 条范围内不同读 SQL、1,378 次回放；第四轮 917 条、19519 次。第三轮不同包含列形状 557 次和 JSON 值 3 次；第四轮的差异原因如下，类型表示继续单列。

## 剩余读差异逐条说明

| SQL / 位置 | 调用 | 原因与边界 |
| --- | ---: | --- |
| `select name from sqlite_master where type = 'table'` · `src/core/spaces.ts:278` | 3 | SQLite 250 行、PG 229 行，列名均为 name。差的 21 张是 4 张 FTS、16 张影子表和 sqlite_sequence；目录兼容函数只列 PG 普通表，保留为不同结果。该清理入口需在 FTS/一致性迁移时统一表清单 |
| `src/agents/profile-jobs.ts:76` | 1 | COALESCE types boolean and integer cannot be matched；已有动态类型缺口 |
| `src/core/run-trigger.ts:109` | 1 | argument of AND must be type boolean, not type numeric；已有 JSON/数值条件缺口 |
| `src/agents/supervisor.ts:184` | 9 | related 递归引用出现在 PG 的非递归项中 |
| `src/agents/supervisor.ts:170` | 5 | 同上，完整 SQL 是另一种输出投影 |
| `src/agents/supervisor.ts:161` | 8 | 同上，完整 SQL 是第三种输出投影 |

最后三条对应第三轮已经列出的递归缺口，不在本轮列规则里改源语句。24 次 PG 错误未算通过。597 次类型表示差异来自 26 条 SQL，按 `external-services.md` 的值返回约定交给驱动边界；普通文本不根据内容猜类型。

所有第三轮零回放的规则都有至少三条不同 SQL。日期、时间、NOCASE、JSON 箭头及若干写函数仍主要由固定边界夹具覆盖，应用数另列。unary-plus 的三条应用 SQL 均被递归错误挡住，去亲和性的成功应用结果仍有缺口；数字字面量的一元加号边界已有独立执行用例。

## 分批实测

| 批 | 文件 | 段 | 秒 | 读回放 | 写调用 |
| --- | --- | ---: | ---: | ---: | ---: |
| 1 | `test/miss-scout.test.ts`、`test/pending.test.ts`、`test/rules.test.ts`、`test/sql-pg-diff-cases.test.ts`、`test/sql-pg-semantic-cases.test.ts` | 64 | 121.2 | 1429 | 735 |
| 2 | `test/sql-dynamic-read-gaps.test.ts`、`test/sql-dynamic-read-lists.test.ts`、`test/sql-dynamic-navigation.test.ts` | 17 | 37.6 | 363 | 112 |
| 3 | `test/long-tasks.test.ts`、`test/reply-outcomes.test.ts`、`test/flow-signals.test.ts`、`test/learning-digest.test.ts` | 48 | 180.7 | 11809 | 2570 |
| 4 | `test/mocks-store.test.ts`、`test/credentials.test.ts` | 64 | 119.6 | 4338 | 1249 |
| 5 | `test/profiles.test.ts`、`test/spaces.test.ts`、`test/users.test.ts` | 23 | 63.9 | 1580 | 291 |

## 语义提醒规则覆盖

完整静态检查有 1036 个语义复核执行点。按规则列出实际回放的不同原 SQL；执行点与 SQL 不是同一口径，规则可重叠，同一 SQL 在不同参数下也可分别落入一致、类型、不同或错误。应用 SQL 与边界夹具分别计数，不能把夹具数当作应用执行点覆盖率。

| 规则 | 静态执行点 | 读 SQL | 写 SQL | 应用 SQL | 夹具 SQL | 一样 SQL | 不同 SQL | 类型 SQL | PG 错误 SQL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| boolean-arithmetic | 19 | 12 | 0 | 9 | 3 | 11 | 0 | 0 | 1 |
| char | 7 | 6 | 0 | 3 | 3 | 6 | 0 | 0 | 0 |
| coalesce-types | 252 | 81 | 13 | 91 | 3 | 88 | 2 | 2 | 6 |
| concat | 38 | 9 | 3 | 8 | 4 | 11 | 0 | 1 | 1 |
| cross-join-on | 3 | 6 | 0 | 3 | 3 | 3 | 0 | 0 | 3 |
| date | 1 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| datetime | 7 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| division | 5 | 4 | 0 | 1 | 3 | 4 | 0 | 0 | 0 |
| glob | 16 | 7 | 0 | 4 | 3 | 7 | 0 | 0 | 0 |
| group-concat | 0 | 5 | 0 | 2 | 3 | 5 | 0 | 0 | 0 |
| ifnull | 0 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| insert-ignore | 49 | 0 | 9 | 6 | 4 | 9 | 1 | 0 | 0 |
| insert-replace | 29 | 0 | 5 | 2 | 3 | 2 | 4 | 0 | 0 |
| instr | 25 | 8 | 1 | 6 | 3 | 9 | 0 | 0 | 0 |
| integer-predicate | 0 | 18 | 0 | 15 | 3 | 17 | 0 | 1 | 0 |
| is-value | 9 | 11 | 1 | 9 | 3 | 9 | 0 | 3 | 0 |
| json | 29 | 4 | 3 | 4 | 3 | 7 | 0 | 0 | 1 |
| json_array | 3 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| json_array_length | 3 | 11 | 0 | 8 | 3 | 10 | 0 | 1 | 0 |
| json_each | 176 | 65 | 0 | 58 | 7 | 60 | 0 | 5 | 0 |
| json_extract | 509 | 137 | 5 | 126 | 16 | 126 | 0 | 13 | 4 |
| json_group_array | 5 | 6 | 0 | 1 | 5 | 6 | 0 | 0 | 0 |
| json_group_object | 0 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| json_insert | 3 | 3 | 2 | 2 | 3 | 5 | 0 | 0 | 1 |
| json_object | 3 | 7 | 1 | 2 | 6 | 8 | 0 | 0 | 0 |
| json_patch | 9 | 3 | 1 | 1 | 3 | 4 | 0 | 0 | 1 |
| json_remove | 10 | 3 | 2 | 2 | 3 | 5 | 0 | 0 | 0 |
| json_set | 74 | 3 | 3 | 3 | 3 | 6 | 0 | 0 | 0 |
| json_type | 13 | 8 | 0 | 5 | 3 | 7 | 0 | 0 | 1 |
| json_valid | 0 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| json-arrow | 3 | 3 | 0 | 0 | 3 | 0 | 0 | 3 | 0 |
| json-each-number | 1 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| json-numeric | 45 | 13 | 0 | 9 | 4 | 9 | 0 | 3 | 1 |
| json-numeric-is | 7 | 8 | 0 | 5 | 3 | 5 | 0 | 3 | 0 |
| json-parameter | 45 | 6 | 2 | 2 | 6 | 8 | 0 | 0 | 0 |
| julianday | 3 | 4 | 0 | 1 | 3 | 3 | 0 | 0 | 1 |
| miss_knowledge_query | 1 | 1 | 0 | 1 | 0 | 1 | 0 | 0 | 0 |
| nocase | 0 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| rowid | 73 | 125 | 0 | 123 | 2 | 125 | 0 | 0 | 0 |
| scalar-minmax | 13 | 5 | 1 | 3 | 3 | 4 | 0 | 0 | 2 |
| sqlite-catalogue | 3 | 7 | 0 | 4 | 3 | 6 | 1 | 0 | 0 |
| strftime | 3 | 7 | 0 | 4 | 3 | 7 | 0 | 0 | 0 |
| typeof | 0 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |
| unary-plus | 1 | 3 | 0 | 3 | 0 | 0 | 0 | 0 | 3 |
| unixepoch | 2 | 3 | 0 | 0 | 3 | 3 | 0 | 0 | 0 |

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
| missing-table: relation "main.spaces" does not exist | 1 | 1 |
| recursive-cte: recursive reference to query "related" must not appear within its non-recursive term | 22 | 3 |
| type-mismatch: COALESCE types boolean and integer cannot be matched | 1 | 1 |
| type-mismatch: argument of AND must be type boolean, not type numeric | 1 | 1 |
| type-only | 597 | 26 |
| 全文检索/触发器维护表 | 65 | 23 |
| 快照导入失败：Error: no such table: agent_hosts | 132 | 3 |
| 数据库当前时间/随机值 | 1 | 1 |
| 行数/筛选/分页差异 | 3 | 1 |

## 写操作差分（第一版）

以下只统计 INSERT/UPDATE/DELETE，包含冲突写和 RETURNING；事务命令、按序读调用、段后表和序列在后面的阶段表单列。

| 写结果 | 调用 | 不同 SQL |
| --- | ---: | ---: |
| 结果一样 | 3771 | 187 |
| 类型表示不同 | 0 | 0 |
| 结果不同 | 177 | 20 |
| PG 错误 | 7 | 6 |
| 范围外 | 1002 | 285 |

| 写差异维度 | 调用 | 不同 SQL |
| --- | ---: | ---: |
| 影响行相同，INSERT 返回 rowid 不同 | 175 | 18 |
| 影响行数不同 | 2 | 2 |

run INSERT 按深度 0 的写操作类型识别，WITH、递归 CTE 和前置注释都比较 lastInsertRowid。PG 在段前快照导入后先消耗一个序列值，影响行相同而 rowid 不同的调用归为 different。

新增 7 个真实双库用例全部通过：3 个 WITH/注释前缀用例核对相同 rowid，4 个普通/WITH/注释前缀用例核对 rowid 差异。递归 CTE 一次插入两行，比较最后一行的 rowid。上方五批统计保留修复前的原实测口径，修复后的模块复验单独统计。

凭据模块复验共 61 段，录制及回放 118.3 秒。`test/credentials.test.ts` 中插入 200 位成员的 WITH INSERT 在两边均为 changes=200、lastInsertRowid=206，调用仍归为 same。

| 凭据模块复验 | 一致 | 类型差异 | 不同 | PG 错误 | 范围外 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 终态读查询 | 4058 | 81 | 0 | 0 | 127 |
| 写调用（INSERT/UPDATE/DELETE） | 924 | 0 | 137 | 0 | 52 |
| 段后普通表 | 729 | 0 | 12 | 0 | 28 |
| 下一自增值 | 703 | 0 | 38 | 0 | 28 |

137 次写差异均为影响行相同、INSERT 返回 rowid 不同。该表是单模块复验，不与上方五批数字相加。

SQLite 主表保留触发器；PG 未安装这些触发器，派生表仍范围外。逐调用的触发器标记保存在统计里，下面按主表汇总。

| 主表 | 原触发器 | 录制写调用 |
| --- | --- | ---: |
| asks | asks_sync_insert、asks_sync_update | 45 |
| chat_settings | chat_settings_sync_insert、chat_settings_sync_update | 1 |
| chunks | vector_log_delete、vector_log_insert、vector_log_update | 114 |
| item_changes | situation_item_change、situation_item_change_added | 44 |
| item_events | item_events_sync_insert、item_events_sync_update、situation_item_event | 223 |
| item_materials | item_materials_sync_insert、item_materials_sync_update | 28 |
| item_update_proposals | item_update_proposals_sync_insert、item_update_proposals_sync_update | 2 |
| lark_messages | file_refs_lark_messages_delete、file_refs_lark_messages_insert、file_refs_lark_messages_update、lark_messages_sync_insert、lark_messages_sync_update、situation_human_insert | 10 |
| memories | asks_memories_delete、asks_memories_insert、asks_memories_update、change_memory_insert、change_memory_update | 6 |
| memory_recalls | memory_recalls_sync_insert、memory_recalls_sync_update | 1 |
| messages | file_refs_messages_delete、file_refs_messages_insert、file_refs_messages_update | 139 |
| mock_set_revisions | mock_revisions_trim | 57 |
| mock_sets | mock_sites_insert、mock_sites_update | 58 |
| pages | asks_pages_delete、asks_pages_insert、asks_pages_update、change_page_delete、change_page_insert、change_page_update、pages_created_at | 4 |
| profile_proposals | profile_proposals_sync_insert、profile_proposals_sync_update | 9 |
| rule_firings | rule_firings_sync_insert、rule_firings_sync_update | 26 |
| run_events | file_refs_run_events_delete、file_refs_run_events_insert、file_refs_run_events_update | 27 |
| runs | credential_grant_end | 490 |
| search_log | search_log_seen | 139 |
| source_routes | source_routes_sync_insert、source_routes_sync_update | 12 |
| sources | change_source_insert、change_source_update、file_refs_sources_delete、file_refs_sources_insert、file_refs_sources_update、sources_attention_timestamp | 78 |



测试用例段前快照导入 PostgreSQL，SQLite 使用原快照副本。按调用顺序重放并比较影响行、RETURNING、INSERT 分配的 rowid 和约束类别；段后核对受影响普通表（含外键级联），再由两库实际分配下一自增值。UPDATE/DELETE 的 lastInsertRowid 是 SQLite 连接历史值，未纳入返回值比较。exec 脚本没有影响行数，比较约束与段后状态。

| 类别 | 调用次数 | 不同 SQL |
| --- | ---: | ---: |
| 结果一样 | 27513 | 927 |
| 只有类型表示不同 | 536 | 24 |
| 不一样 | 454 | 61 |
| PostgreSQL 执行报错 | 46 | 25 |
| 范围外 | 7250 | 1515 |

| 比较阶段 | 项数 | 一致 | 类型表示 | 不同 | PG 错误 | 范围外 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 按序调用 | 28049 | 21238 | 536 | 355 | 46 | 5874 |
| 段后普通表 | 3875 | 3165 | 0 | 22 | 0 | 688 |
| 下一自增值 | 3875 | 3110 | 0 | 77 | 0 | 688 |

同步列比较边界：

- code_tasks：同步列默认值范围外：sync_key,sync_updated_at
- review_findings：同步列默认值范围外：sync_key,sync_updated_at
- reviews：同步列默认值范围外：sync_key,sync_updated_at
- rule_firings：同步列默认值范围外：sync_key,sync_updated_at
- lark_messages：同步列默认值范围外：sync_key,sync_updated_at
- item_checks：同步列默认值范围外：sync_key,sync_updated_at
- item_events：同步列默认值范围外：sync_key,sync_updated_at
- item_materials：同步列默认值范围外：sync_key,sync_updated_at
- asks：同步列默认值范围外：sync_key,sync_updated_at
- item_stage_log：同步列默认值范围外：sync_key
- chat_settings：同步列默认值范围外：sync_key,sync_updated_at
- profile_proposals：同步列默认值范围外：sync_key,sync_updated_at

同一条 SQL 在不同参数或快照下可落入不同类别，表中不同 SQL 列不能相加；调用次数互斥。

### 比较规则

行数、列名、NULL/空字符串严格比较。JSON 对象/数组文本解析后按值比较，时间文本逐字比较。数值 1/1.0 相同；整数文本与数字、布尔与 0/1 相同值归为类型表示差异，单列且不计通过。BLOB 按字节。无外层排序或排序键在结果中有并列时比较保留重复次数的多重集合；只有投影中可确认且唯一的外层排序键才逐行比较。未投影、复杂排序表达式保守按集合。

### 差异与范围外的原因

| 类别 / 原因 | 调用 | 处理建议 |
| --- | ---: | --- |
| JSON 标量动态类型/条件 | 3 | 按具体 SQLSTATE 与值边界补回归 |
| JSON 聚合标量类型/内部顺序 | 1 | 标量先保留 JSON 类型再聚合，空数组/对象聚合补默认值；内部顺序须有明确来源。 |
| sqlite-administration | 3 | 按具体 SQLSTATE 与值边界补回归 |
| type-only | 536 | 在驱动值编码边界明确数字文本、布尔与 0/1 的返回契约，继续单列直到调用方核对。 |
| 下一自增值不同 | 77 | 按具体 SQLSTATE 与值边界补回归 |
| 全文检索/触发器维护表 | 57 | 按具体 SQLSTATE 与值边界补回归 |
| 前序写入范围外，段状态已分叉 | 7162 | 按具体 SQLSTATE 与值边界补回归 |
| 排序/截断选择 | 53 | 按具体 SQLSTATE 与值边界补回归 |
| 数据库当前时间/随机值 | 2 | 按具体 SQLSTATE 与值边界补回归 |
| 普通列值差异 | 292 | 按具体 SQLSTATE 与值边界补回归 |
| 段前快照导入失败 | 25 | 按具体 SQLSTATE 与值边界补回归 |
| 段后普通表不同 | 22 | 按具体 SQLSTATE 与值边界补回归 |
| 约束类别不同 | 46 | 按具体 SQLSTATE 与值边界补回归 |
| 结构/文件管理脚本或非基线表写入 | 1 | 按具体 SQLSTATE 与值边界补回归 |
| 行数/筛选/分页差异 | 6 | 按具体 SQLSTATE 与值边界补回归 |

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

- **规则**：；位置 测试夹具；入口 segment/sequence；参数形状 。

```sql
下一自增值 rules.rowid
```

原因：下一自增值不同。SQLite：{"rowCount":1,"rows":[{"next":1}],"missing":[]}；PostgreSQL：{"rowCount":1,"rows":[{"next":2}],"missing":[]}。

- **规则**：；位置 测试夹具；入口 segment/sequence；参数形状 。

```sql
下一自增值 schedules.rowid
```

原因：下一自增值不同。SQLite：{"rowCount":1,"rows":[{"next":1}],"missing":[]}；PostgreSQL：{"rowCount":1,"rows":[{"next":2}],"missing":[]}。

- **规则**：parameters, insert-replace；位置 测试夹具；入口 run/run；参数形状 string。

```sql
insert or replace into kv(key,value) values(?,'replaced-0')
```

原因：普通列值差异。SQLite：{"rowCount":1,"rows":[{"lastInsertRowid":5}],"missing":[]}；PostgreSQL：{"rowCount":1,"rows":[{"lastInsertRowid":4}],"missing":[]}。

- **规则**：parameters, insert-ignore；位置 测试夹具；入口 run/run；参数形状 string, string。

```sql
insert or ignore into kv(key,value) values(?,?)
```

原因：普通列值差异。SQLite：{"rowCount":1,"rows":[{"lastInsertRowid":4}],"missing":[]}；PostgreSQL：{"rowCount":1,"rows":[{"lastInsertRowid":10}],"missing":[]}。

- **规则**：output-star, output-alias, output-expression, parameters, parameter-null, json_each, indexed-by, boolean-arithmetic, json_extract, json-numeric, coalesce-types, miss_knowledge_query, json_group_array；位置 omem · src/wiki/miss-leads.ts:86；入口 stmt/all；参数形状 object。

```sql
with
    recent as materialized (select s.*, r.space_id from search_log s indexed by search_log_at join runs r on r.id=s.run_id
      join spaces p on p.id=r.space_id where s.at>=:recent and s.at<:at and s.purpose='answer'
      and r.status not in ('queued','running') and p.kind<>'worktree' and (:space is null or r.space_id=:space)
      and (r.scope is null or r.space_id in (select value from json_each(r.scope)))),
    repeats as materialized (select s.query_hash, s.user_id, r.space_id, count(*) n from search_log s indexed by search_log_at
      join runs r on r.id=s.run_id where s.at>=:week and s.at<:at and s.purpose='answer'
      group by s.query_hash,s.user_id,r.space_id having count(*)>=2 and max(s.opened<>'[]' or s.opened_other>0)=0),
    cooled as materialized (select distinct json_extract(q.value,'$.hash') hash, l.space_id,
      json_extract(l.miss,'$.userId') user_id from distill_leads l, json_each(l.miss,'$.queries') q
      where l.kind='miss' and l.outcome in ('covered','nothing') and l.settled_at>=:month
      and json_extract(q.value,'$.eligible')=1),
    eligible as materialized (select s.*, coalesce(p.n,0) repeated,
      exists(select 1 from reply_outcomes o join reply_tasks t on t.id=o.task_id where o.run_id=s.run_id
        and (t.outcome='unfinished' or t.corrections>0 or t.supplements>0)) bad,
      not exists(select 1 from search_log x where x.run_id=s.run_id and (x.opened<>'[]' or x.opened_other>0)) whole
      from recent s left join repeats p on p.query_hash=s.query_hash and p.user_id=s.user_id and p.space_id=s.space_id
      where s.opened='[]' and s.opened_other=0 and miss_knowledge_query(s.query)=1
      and not exists(select 1 from cooled c where c.hash=s.query_hash and c.space_id=s.space_id and c.user_id=s.user_id)
      and not exists(select 1 from distill_leads l where l.kind='miss' and l.ref_id=s.run_id))
    select run_id runId, space_id spaceId, user_id userId, min(at) at, max(bad) bad, max(whole) wholeRun, max(repeated) repeated,
      json_group_array(id) eligibleIds from eligible where bad or whole or repeated>=2
    group by run_id, space_id, user_id order by bad desc, repeated desc, at desc, run_id limit :limit
```

原因：JSON 聚合标量类型/内部顺序。SQLite：{"rowCount":1,"rows":[{"eligibleIds":"<文本>"}],"missing":[]}；PostgreSQL：{"rowCount":1,"rows":[{"eligibleIds":{"json":"<JSON>"}}],"missing":[]}。

- **规则**：output-star, json_extract, json-numeric-is, is-value；位置 omem · src/agents/asks.ts:158；入口 all/all；参数形状 。

```sql
select * from asks where json_extract(context, '$.notificationOnly') is not 1 order by created_at desc limit 50
```

原因：JSON 标量动态类型/条件。SQLite：{"rowCount":1,"rows":[{}],"missing":[]}；PostgreSQL：{"rowCount":1,"rows":[{}],"missing":[]}。

- **规则**：output-star, parameters, json_extract, json-numeric-is, is-value；位置 omem · src/agents/asks.ts:158；入口 all/all；参数形状 string, string。

```sql
select * from asks where json_extract(context, '$.notificationOnly') is not 1 and status = ? and conversation_id = ? order by created_at desc limit 50
```

原因：行数/筛选/分页差异。SQLite：{"rowCount":1,"rows":[{"id":"<文本>","run_id":"<文本>","conversation_id":"<文本>","user_id":"<文本>","kind":"<文本>","question":"<文本>","options":"<文本>","allow_text":0,"tool":null,"args":null,"context":"<文本>","status":"<文本>","answer":null,"choice":null,"approved":null,"result":null,"consumed":0,"shown_at":"<文本>","created_at":"<文本>","answered_at":null,"answered_by":null,"sync_key":"<文本>","sync_updated_at":"<文本>","ui":"<文本>","value":null,"draft":null}],"missing":[]}；PostgreSQL：{"rowCount":0,"rows":[],"missing":["id","run_id","conversation_id","user_id","kind","question","options","allow_text","tool","args","context","status","answer","choice","approved","result","consumed","shown_at","created_at","answered_at","answered_by","sync_key","sync_updated_at","ui","value","draft"]}。

- **规则**：output-star, parameters；位置 omem · src/agents/asks.ts:142；入口 one/get；参数形状 string。

```sql
select * from asks where id = ?
```

原因：行数/筛选/分页差异。SQLite：{"rowCount":1,"rows":[{"id":"<文本>","run_id":"<文本>","conversation_id":"<文本>","user_id":"<文本>","kind":"<文本>","question":"<文本>","options":"<文本>","allow_text":0,"tool":null,"args":null,"context":"<文本>","status":"<文本>","answer":"<文本>","choice":null,"approved":null,"result":null,"consumed":1,"shown_at":"<文本>","created_at":"<文本>","answered_at":"<文本>","answered_by":"<文本>","sync_key":"<文本>","sync_updated_at":"<文本>","ui":"<文本>","value":"<文本>","draft":null}],"missing":[]}；PostgreSQL：{"rowCount":0,"rows":[],"missing":["id","run_id","conversation_id","user_id","kind","question","options","allow_text","tool","args","context","status","answer","choice","approved","result","consumed","shown_at","created_at","answered_at","answered_by","sync_key","sync_updated_at","ui","value","draft"]}。

- **规则**：；位置 测试夹具；入口 segment/table；参数形状 。

```sql
select "rowid","id","run_id","conversation_id","user_id","kind","question","options","allow_text","tool","args","context","status","answer","choice","approved","result","consumed","shown_at","created_at","answered_at","answered_by","ui","value","draft" from "asks"
```

原因：段后普通表不同。SQLite：{"rowCount":1,"rows":[{"rowid":1,"id":"<文本>","run_id":"<文本>","conversation_id":"<文本>","user_id":"<文本>","kind":"<文本>","question":"<文本>","options":"<文本>","allow_text":0,"tool":null,"args":null,"context":"<文本>","status":"<文本>","answer":"<文本>","choice":null,"approved":null,"result":null,"consumed":1,"shown_at":"<文本>","created_at":"<文本>","answered_at":"<文本>","answered_by":"<文本>","ui":"<文本>","value":"<文本>","draft":null}],"missing":[]}；PostgreSQL：{"rowCount":0,"rows":[],"missing":["rowid","id","run_id","conversation_id","user_id","kind","question","options","allow_text","tool","args","context","status","answer","choice","approved","result","consumed","shown_at","created_at","answered_at","answered_by","ui","value","draft"]}。

- **规则**：；位置 测试夹具；入口 segment/table；参数形状 。

```sql
select "id","item_id","at","kind","text","source_refs","actor","run_id" from "item_events"
```

原因：段后普通表不同。SQLite：{"rowCount":6,"rows":[{"run_id":null},{"run_id":"<文本>"},{"run_id":null}],"missing":[]}；PostgreSQL：{"rowCount":5,"rows":[{"run_id":null},{"run_id":null},{"run_id":null}],"missing":[]}。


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

原因：type-only。SQLite：{"rowCount":11,"rows":[{"mirror":0},{"mirror":0},{"mirror":0}],"missing":[]}；PostgreSQL：{"rowCount":11,"rows":[{"mirror":false},{"mirror":false},{"mirror":false}],"missing":[]}。


### PostgreSQL 执行报错例子

- **规则**：output-expression, parameters, coalesce-types；位置 omem · src/agents/profile-jobs.ts:76；入口 all/all；参数形状 string, number。

```sql
select id, kind, status, title, error, created_at, finished_at, input, output, lane, quiet from runs where kind = 'ask' and created_at > ? and not coalesce(lane in (select id from conversations where channel = 'listen'), 0) and status in ('done','failed') and quiet = 0 order by (select count(*) from feedback f where f.run_id = runs.id and f.polarity = 'negative' and f.removed_at is null and f.on_bot = 1) > 0 desc, created_at desc limit ?
```

原因：约束类别不同。SQLite："约束类别不同"；PostgreSQL："type-mismatch"。

- **规则**：output-alias, output-expression, parameters, boolean-arithmetic, unary-plus, json_extract, indexed-by, coalesce-types, scalar-minmax, cross-join-on；位置 omem · src/agents/supervisor.ts:184；入口 one/get；参数形状 string, string, string。

```sql
with recursive task as (select id,source_kind,source_id,status,created_at from long_tasks where id=?), related(id) as (
  select id from runs where lane=?
  union select r.id from task t join runs r on json_extract(r.input,'$.longTaskId')=t.id
    where r.kind='code' and json_extract(r.input,'$.longTaskId') is not null
  union select r.id from task t join runs r on r.id=t.source_id where t.source_kind='code'
  -- A study's fix delegations started while it is followed (the queue, the flow's “改”, the page): their first
  -- round has no parent to inherit the task from. Older ones count from their first round started since.
  union select r.id from task t join study_findings f indexed by study_findings_item on f.item_id=t.source_id and f.work_id is not null
    join runs r on r.id=f.work_id and r.created_at>=t.created_at where t.source_kind='study'
  union select r.id from task t join runs r on r.parent_id=t.source_id
    where t.source_kind='agentWork' and r.kind='agent' and json_extract(r.input,'$.agentWorkId')=t.source_id
  union select child.id from related cross join runs child indexed by runs_parent on child.parent_id=related.id
  union select r.id from related cross join runs r indexed by runs_continue_from on json_extract(r.input,'$.continueFrom')=+related.id
), workers as (
  select r.id,r.status,r.kind,coalesce(json_extract(r.input,'$.continueFrom'),json_extract(r.input,'$.retryOf')) root,
    (r.kind='code' and json_extract(r.input,'$.branches') is null
     or r.kind='agent' and (json_extract(r.input,'$.longTaskId') is not null
       or json_extract(r.input,'$.agentWorkId') in (select source_id from task where source_kind='agentWork'))) charged
  from related cross join runs r on r.id=related.id where r.kind in ('agent','code','review')
), study as (
      select ended_at,round_closed_at,next_round_at,updated_at from item_flows
      where item_id in (select source_id from task where source_kind='study' and status not in ('done','ended'))
    ), items as (
      select state='done' done, state not in ('done','wontdo','reverted') open, updated_at from code_tasks where work_id in (select id from workers)
      union all select status='accepted', status not in ('accepted','blocked','cancelled'), updated_at from agent_work_tasks
        where work_id in (select source_id from task where source_kind='agentWork')
    )
    select (select count(*) from workers where status in ('running','queued')) +
      exists(select 1 from study where ended_at is null and (round_closed_at is null or next_round_at is not null)) +
      (select count(*) from web_research_tasks where run_id in (select id from workers) and delivered_at is null and delivery_cancelled_at is null) active,
      (select count(*) from workers where charged) rounds,
      (select count(*) from asks where status='pending' and json_extract(context,'$.supervisorTaskId')=?) pendingQuestions,
      count(*) total, count(case when done then 1 end) done,
      count(case when open then 1 end) openItems,
      max(coalesce(max(updated_at),''),coalesce((select max((select at from run_events e where e.run_id=w.id order by seq desc limit 1)) from workers w),''),
        coalesce((select max(created_at) from code_checkpoints where work_id in (select id from workers)),''),
        coalesce((select max(updated_at) from study_findings indexed by study_findings_item where item_id in (select source_id from task where source_kind='study')),''),
        coalesce((select max(updated_at) from study_trials indexed by study_trials_item where item_id in (select source_id from task where source_kind='study')),'')) lastProgress,
      coalesce((select updated_at from study),'') flowChange
    from items
```

原因：约束类别不同。SQLite："约束类别不同"；PostgreSQL："recursive-cte"。

### 覆盖范围

| 来源模块 | 不同 SQL | 范围内调用 | 范围外调用 |
| --- | ---: | ---: | ---: |
| src/agents | 272 | 5684 | 641 |
| src/auth | 29 | 2666 | 531 |
| src/browser | 1 | 1 | 0 |
| src/channels | 39 | 360 | 15 |
| src/core | 1095 | 3754 | 3337 |
| src/designs | 2 | 374 | 0 |
| src/evals | 2 | 4 | 0 |
| src/flows | 80 | 5671 | 6 |
| src/insights | 36 | 19 | 89 |
| src/items | 61 | 1637 | 37 |
| src/learn | 8 | 11 | 0 |
| src/memory | 21 | 26 | 21 |
| src/mentions | 2 | 2 | 1 |
| src/mocks | 15 | 299 | 5 |
| src/plugins | 18 | 260 | 7 |
| src/remote | 1 | 15 | 0 |
| src/rules | 26 | 301 | 3 |
| src/search | 19 | 4 | 20 |
| src/server | 9 | 12 | 0 |
| src/situations | 7 | 4 | 23 |
| src/sources | 46 | 182 | 957 |
| src/studies | 4 | 8 | 0 |
| src/web | 2 | 2 | 0 |
| src/wiki | 36 | 306 | 44 |
| 段后表与序列 | 212 | 6374 | 1376 |
| 测试夹具 | 238 | 573 | 137 |

导入跳过的 FTS/派生表及相关视图：`ask_vectors`、`change_log`、`chunks_fts`、`code_task_run_history`、`credential_run_grants`、`memories_fts`、`mock_set_sites`、`pages_fts`、`reqs_fts`、`search_seen`、`situation_feedback`、`situation_instances`、`stored_file_refs`、`vector_log`。

### 范围与后续

普通表导入跳过 FTS 与跨表触发器派生表，关联查询列范围外。URL 应用函数、当前时间/随机函数和 SQLite 元数据另列。结构/文件管理写脚本和非基线表写入列范围外。导入失败按段单列；错误使用约束类别与 SQLSTATE，参数只展示类型，文本预览脱敏。

FTS、跨表触发器派生表待共用能力后纳入。主表保留 SQLite 原触发器；段后仅剔除默认值或同表触发器赋值使用随机/当前时间的列，逐项列出列名。同步列的默认值、维护行为和显式返回仍是后续一致性边界。无法重放的写调用使后续调用和段后状态列范围外，下一段重新恢复。事务失败后各库实际执行状态保留，回滚后继续比较。

## 写差异的含义与接入门槛

- **INSERT 返回值**：175 次影响行相同、返回 rowid 不同。SQLite UPSERT 更新/忽略分支保留连接的 last_insert_rowid，PG RETURNING 给目标行；这部分需要驱动保存连接历史。OR REPLACE 的删除再插入、PG DO UPDATE 的保留旧行、忽略冲突时消耗序列，也会改变后续分配，不能只修返回值。
- **影响行与失败事务**：两次 asks 更新是 SQLite 1 行、PG 0 行；7 次写 PG 错误均为 25P02，来自递归查询失败后事务仍执行。PG 在失败事务中 COMMIT 会回滚，SQLite 可提交此前成功语句；本版通过后继写和段后表发现状态不同，事务命令自身尚未比较命令标签，正式驱动须保留 COMMIT/ROLLBACK 标签。
- **表与序列**：段后比较 3,875 表项，3,165 一致、22 不同、688 范围外；下一值探针 3,875 项，3,110 一致、77 不同、688 范围外。比较包括主表原 rowid 和 FK 级联闭包，易变同步列按上表名单排除；一致数只描述这些列之外的内容。
- **数据库默认值**：应用生成的时间/id 直接重放录下的参数。随机 sync_key、触发器维护的 sync_updated_at 在段后表比较中排除，按序 SELECT/RETURNING 保留真实差异。写段中出现的 JSON/排序/普通值粗分类可能来自这些返回列，不能拿它们当作原三处 JSON 回归再次失败。
- **范围外**：FTS、跨表触发维护表、SQLite 文件管理、附加文件库和非基线结构脚本仍范围外。25 次段前导入失败均在 `src/auth/vault.ts:59`，属于独立 SQLite 密钥库的初始化；这份应用基线不用于该库。范围外写入之后停止当前段的比较，下一段恢复快照。
- **约束覆盖**：五批模块没有录下实际约束失败；唯一、非空、检查、外键的双库比较由 `test/sql-pg-diff-write.test.ts` 的真实故障用例覆盖，四类均匹配。另有事务中唯一冲突、回滚后继续、BLOB/命名参数/RETURNING、AUTOINCREMENT 水位和外键级联回归。

同步驱动仍只交调查，推荐 pg + synckit 与 pg-cursor；见 `sql-driver-comparison.md`。写序列/冲突/事务语义、FTS/80 个触发器、版本/种子/升级/旧 rowid 导入，以及两个 URL 应用函数完成后再接执行入口。日期 Julian 数字、宽松正规化和未覆盖修饰词另有边界；这轮没有 MySQL 实测或三平台驱动安装实测。

## 验收记录

### T8：INSERT 前缀与返回 rowid（2026-12-06）

以下输出参数使用系统临时文件，表中省略路径。

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过 |
| `npx vitest run test/sql-*.test.ts test/db-entry*.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2` | 25 文件、304 通过、0 失败、0 跳过，125.9 秒；写差分文件 19 通过，含 7 个新增双库用例 |
| `node scripts/sql-inventory.ts --check` | 通过；5,602 点，静态 4,970、动态 632；SQLite 写法基线不变 |
| `node scripts/sql-pg-check.ts --json <系统临时结果>` | PostgreSQL 16.16，5,602 点、4,544 编译通过、1,036 语义提醒，拒绝 0、PG 错误 0；690 结构安装成功，14.3 秒 |
| `node scripts/sql-pg-diff.ts test/credentials.test.ts --json <系统临时结果> --report <系统临时报告>` | 录制测试 36 通过、0 失败、1 个 Windows 专用用例在 Linux 跳过；61 段回放完成，118.3 秒。WITH INSERT 影响行 200/200、rowid 206/206；阶段统计见写操作节的复验表 |

### 第四轮完整实测

| 命令（系统临时输出路径省略） | 结果 |
| --- | --- |
| `npm run typecheck` | 通过，包含应用与网页类型检查；没有修改网页 |
| `npx vitest run test/sql-*.test.ts test/db-entry*.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2` | 25 文件、296 用例全部通过，124.2 秒；另用 JSON reporter 保存结果 |
| `node scripts/sql-inventory.ts --check` | 通过，T3 未增加 SQLite 写法基线 |
| `node scripts/sql-pg-check.ts --json <系统临时结果>` | PostgreSQL 16.16：5,602 点、4,544 编译通过（2,482 占位符、1,026 翻译、1,036 语义），拒绝 0、PG 错误 0；690 结构安装成功，14.4 秒 |
| `node scripts/sql-pg-diff-batches.ts --check-json <系统临时结果> --json <系统临时统计>`，再单独运行第 5 批的 `node scripts/sql-pg-diff.ts test/profiles.test.ts test/spaces.test.ts test/users.test.ts` | 17 文件、216 段，五批全部完成；读写和范围计数见上表。当前批脚本已收进第 5 批 |
| `npx vitest run test/replay.test.ts --config <临时录制配置> --maxWorkers=2 -t 'replays an answered question:'` | 原先失败的假 ACP 回答录制用例复验通过，1 通过、18 未选中，16.8 秒；完整 replay 文件未计入五批 |
| `npx tsc -p tsconfig.build.json` | 通过 |
| `npx vitest run test/sql-pg-diff-capture.test.ts test/sql-pg-diff-batches.test.ts --maxWorkers=2` | 录制阶段 SIGTERM 转发/子进程结束/目录清理回归通过，2 文件、4 用例通过，5.6 秒 |
| `npx vitest run test/sql-shape.test.ts test/sql-pg-check.test.ts test/sql-pg-diff-batches.test.ts --maxWorkers=2` | 时间解析器标为 STABLE 并重新生成后，3 文件、30 用例全部通过，21.4 秒 |

修复前失败包括 JSON 负数/限定列名/日期差异、驼峰 JSON 包装，以及本机命名时区 UTC 无法安装。当前用数字零偏移设置兼容函数，+09:00 会话双库验证通过。录制子进程清空开关后，原失败的假 ACP 回答定点验证也通过。

录制语句、参数、快照、CSV 和试验包仅保存在系统临时目录。结束核对：临时 PostgreSQL 进程和本轮临时目录全部清理，报告及预览使用路径和内容脱敏；仓库根目录没有录制或试验文件。
