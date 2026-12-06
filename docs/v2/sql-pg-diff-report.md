# PostgreSQL 触发器 A、B 期差分

2026-12-06；临时 PostgreSQL 16.16。只使用虚构测试数据，六批各两个 worker、批间停 3 秒。修改前后使用相同的模块测试清单，分别录制；测试运行生成的绑定值会变化，调用数按实际结果报告。

完整六批跑过以后，修正生成键按表主键配对，再复验第六批。修改后统计采用前五批及第六批的复验结果，完整六批墙钟与额外复验时间分别列出。

| 口径 | 修改前 | 修改后 |
| --- | ---: | ---: |
| 文件 / 段 | 20 / 258 | 20 / 258 |
| 子批次录制及回放秒 | 832.4 | 748.1 |
| 脚本总墙钟秒（含批间暂停） | 862.3 | 777.0 |
| 第六批额外复验秒 | — | 125.5 |
| 终态读范围内调用 | 26706 | 26867 |
| 按序全部范围内调用 | 33768 | 33919 |
| 写 DML 范围内调用 | 5954 | 5955 |

| 阶段 / 类别 | 修改前 | 修改后 | 修改后不同 SQL |
| --- | ---: | ---: | ---: |
| read / same | 25538 | 25699 | 1060 |
| read / type-only | 1165 | 1165 | 35 |
| read / known-unneeded | 3 | 3 | 1 |
| read / different | 0 | 0 | 0 |
| read / pg-error | 0 | 0 | 0 |
| read / out-of-scope | 424 | 259 | 128 |
| call / same | 31666 | 31817 | 1242 |
| call / type-only | 1162 | 1162 | 34 |
| call / known-unneeded | 136 | 803 | 45 |
| call / different | 804 | 137 | 4 |
| call / pg-error | 0 | 0 | 0 |
| call / out-of-scope | 3587 | 3432 | 1049 |
| table / same | 4907 | 5593 | 129 |
| table / type-only | 0 | 0 | 0 |
| table / known-unneeded | 21 | 243 | 25 |
| table / different | 16 | 16 | 6 |
| table / pg-error | 0 | 0 | 0 |
| table / out-of-scope | 36 | 45 | 36 |
| sequence / same | 4844 | 5574 | 135 |
| sequence / type-only | 0 | 0 | 0 |
| sequence / known-unneeded | 100 | 102 | 26 |
| sequence / different | 0 | 0 | 0 |
| sequence / pg-error | 0 | 0 | 0 |
| sequence / out-of-scope | 36 | 44 | 35 |

## 调用范围变化

触发器维护表从直接范围外清单移除；FTS、SQLite 管理及非应用表仍单列。新触发器也扩大了前序范围外写入的污染闭包，因此直接恢复数与全部范围内调用净增数不同。

| 范围外原因（按序调用） | 修改前 | 修改后 |
| --- | ---: | ---: |
| SQLite 原副本重放约束与录制不同 | 115 | 117 |
| SQLite 文件元数据 | 4 | 4 |
| run 读取返回 SQLite 历史变化数 | 1 | 1 |
| sqlite-administration | 1569 | 1595 |
| 全文检索/触发器维护表 | 438 | 217 |
| 前序范围外写入的表、触发器和外键闭包 | 328 | 339 |
| 数据库当前时间/随机值 | 7 | 7 |
| 段前快照导入失败 | 200 | 200 |
| 结构/文件管理脚本或非基线表写入 | 925 | 952 |

非应用快照的具体导入错误：段前快照导入失败：Error: no such table: agent_hosts。这些调用未进入语义比较。

## 派生表进入比较

以下统计段后表检查，写 SQL 的调用数在前表单列。导入保留既有派生状态，写重放时恢复触发器；旧范围没有检查的表标为“未比较”。

| 表 | 修改前检查 | 修改后检查 | 结果 |
| --- | ---: | ---: | --- |
| ask_vectors | 未比较 | 7 | same 6；out-of-scope 1 |
| change_log | 未比较 | 34 | known-unneeded 32；out-of-scope 2 |
| code_task_run_history | 未比较 | 161 | same 160；known-unneeded 1 |
| credential_run_grants | 未比较 | 161 | same 161 |
| mock_set_sites | 未比较 | 221 | same 219；out-of-scope 2 |
| search_seen | 未比较 | 46 | same 46 |
| situation_feedback | 未比较 | 73 | same 72；out-of-scope 1 |
| situation_instances | 未比较 | 7 | same 6；out-of-scope 1 |
| stored_file_refs | 未比较 | 177 | same 176；out-of-scope 1 |
| vector_log | 未比较 | 30 | same 29；out-of-scope 1 |

## 比较规则

| 列 | 契约 |
| --- | --- |
| sync_key | 空键补 32 位小写十六进制；同表唯一；已存键不变，显式键逐字比较 |
| sync_updated_at | UTC 毫秒格式；生成值在该次双库回放时窗内；显式或未维护值逐字比较；允许同毫秒不递增 |
| attention_at | UTC 毫秒；维护值至少旧值加 1 ms；未来旧值按精确 +1 ms；显式值逐字比较 |
| change_log.at | UTC 毫秒格式且在回放时窗内；实体、空间、操作及事件次序严格比较 |
| 派生表 id/seq/rowid | 按自然键或事件次序对应；生成值唯一且为正整数，分配序列下界与单调性另测；其他列严格比较 |

生成值保留原始摘要，同时按上述契约另列“已知且不影响”。普通列、BLOB、显式时间、输入同步键和返回列名继续严格比较。触发器派生表全部导入，导入暂时关闭触发器，重放恢复；FTS 四表继续范围外。

## 逐 SQL 差异判定

| 指纹 / 位置 / SQL | 修改前 | 修改后 | 判定与具体处理 |
| --- | --- | --- | --- |
| 7217dbdbd516 · src/sources/store.ts:201 · `insert into chunks(source_id,space_id,ord,kind,title,path,line_start,line_end,text) values(?,?,?,?,?,?,?,?,?)` | same 41；different 83 | same 41；different 83 | 差分生成 id 对应：原件重建先删片段再插；SQLite 可复用删除后的整数主键，PG 保持序列水位。录制里的后续参数继续使用 SQLite 编号，因此同一片段在两库的 id 不同。插入仍返回本库实际行号；差分按 source_id/ord 建立两库片段对应，再换算后续 id 绑定。当前保留行号差异和序列下界验收 |
| e79ce5ed0c8d · item_materials · `select "id","item_id","kind","ref","label","meta","added_by","created_at","sync_key","sync_updated_at" from "item_materials"` | same 72；out-of-scope 1；different 1（同表旧投影） | same 45；known-unneeded 27；out-of-scope 1；different 1 | 差分生成 id 对应：材料关联重插后 SQLite 复用 id、PG 分配新 id；本轮新增的同步键/时间列为两库独立生成，格式、唯一性及时间窗检查无错误，剩余差异是 id。按 item_id/kind/ref 建立关联记录对应，换算后续 id 消费；当前保留 id 差异，标签、meta、操作者和创建时间继续严格比较 |
| 9d7dbac46993 · chunks · `select "id","source_id","space_id","ord","kind","title","path","line_start","line_end","text","embedding" from "chunks"` | same 18；different 11；out-of-scope 1 | same 18；different 11；out-of-scope 1 | 差分生成 id 对应：原件重建先删片段再插；SQLite 可复用删除后的整数主键，PG 保持序列水位。录制里的后续参数继续使用 SQLite 编号，因此同一片段在两库的 id 不同。后续片段读取及段后状态沿用插入时建立的 source_id/ord 对应；主键字面差异继续报告，正文、路径、行范围和向量字节保持严格比较 |
| 1cea3dac706d · profile_proposals · `select "rowid","id","target","kind","title","body","reason","status","run_id","created_at","resolved_at","resolved_by","sync_key","sync_updated_at","expiry_notice_at" from "profile_proposals"` | same 1；known-unneeded 1（同表旧投影） | known-unneeded 1；different 1 | 已知自增水位与投影变化：同标题提案的 ON CONFLICT UPDATE 消耗 PG 候选行号，SQLite 不消耗；三条提案的 rowid 为 1/2/3 与 1/3/4。旧投影按业务不消费 rowid 单列，新投影同时含独立生成的同步列，先按完整原始投影报不同；同步列契约通过后只剩 rowid。业务按提案 id 定位，列表按 created_at 排序，保留既有不消费 rowid 的判定依据；本轮仍列完整投影差异和序列下界，提案正文及状态严格比较。依据 src/agents/proposals.ts:48、src/agents/profiles.ts:31 |
| e1b84407a341 · lark_messages · `select "rowid","message_id","chat_id","thread_id","parent_id","sender_id","sender_name","sender_kind","msg_type","content","create_ms","source_id","line","archive","resources","reactions","mentions","raw_content","sync_key","sync_updated_at","position" from "lark_messages"` | same 5；different 1（同表旧投影） | known-unneeded 4；different 1；same 1 | 消息游标行号对应：message_id 冲突更新消耗 PG 候选 rowid，后续消息分配值与 SQLite 不同；旧投影已有 rowid 差异，新投影增加同步列。同步键按 message_id 配对，隐藏 rowid 的不同仍严格报告。保留 rowid 下界与单调分配；正式迁入保留原 rowid、对齐序列，跨库差分按 message_id 换算游标。doc-links 的增量扫描及 situations 的起始水位需带游标夹具复验，不能按未消费行号忽略。依据 src/channels/lark-messages.ts:256、src/sources/doc-links.ts:34、src/situations/watch.ts:107 |
| 6177ca212172 · source_locations · `select "rowid","origin_space","uri","source_id","sync_key","sync_updated_at" from "source_locations"` | same 28；out-of-scope 1；known-unneeded 1（同表旧投影） | same 28；out-of-scope 1；different 1 | 已知定位表水位与投影变化：INSERT OR IGNORE 的冲突候选消耗 PG 序列；SQLite 的后续 rowid 可更小。旧投影按业务不消费自身 rowid 单列，新完整投影同时增加同步列；按 origin_space/uri 配对后只剩 rowid。定位与同步继续按 origin_space/uri、source_id，保留完整原始投影差异及序列契约；正式差分以自然键建立记录对应。依据 src/sources/archive.ts:189、src/core/pull-data.ts:77 |
| f375b07c9a80 · source_routes · `select "rowid","source_id","origin_space","mode","reason","rule_id","decision_hash","pending","ingest","sync_key","sync_updated_at","verdict","suggested" from "source_routes"` | same 28；out-of-scope 1；known-unneeded 1（同表旧投影） | known-unneeded 11；same 17；out-of-scope 1；different 1 | 已知路由表水位与投影变化：同 source_id 的冲突忽略或更新消耗 PG 候选 rowid；旧投影按不消费自身 rowid 单列，新完整投影增加同步列。同步键按 source_id 配对，路由普通列相同。路由及同步按 source_id 定位；保留完整原始投影差异和序列下界，模式、原因与决策字段保持严格比较。依据 src/sources/store.ts:188、src/sources/archive.ts:187、src/core/pull-data.ts:76 |
| c470976d715d · src/items/materials.ts:141 · `select * from item_materials where item_id = ? and kind = ? and ref = ?` | same 28；different 28 | same 28；known-unneeded 27；different 1 | 差分生成 id 对应：材料关联重插后 SQLite 复用 id、PG 分配新 id；本轮新增的同步键/时间列为两库独立生成，格式、唯一性及时间窗检查无错误，剩余差异是 id。按 item_id/kind/ref 建立关联记录对应，换算后续 id 消费；当前保留 id 差异，标签、meta、操作者和创建时间继续严格比较 |
| 7054f0ee171d · src/sources/store.ts:220 · `select id from chunks where source_id = ?` | same 80；different 52 | same 80；different 52 | 差分生成 id 对应：原件重建先删片段再插；SQLite 可复用删除后的整数主键，PG 保持序列水位。录制里的后续参数继续使用 SQLite 编号，因此同一片段在两库的 id 不同。后续片段读取及段后状态沿用插入时建立的 source_id/ord 对应；主键字面差异继续报告，正文、路径、行范围和向量字节保持严格比较 |
| e61a1f0fc407 · src/core/pull-data.ts:232 · `select name from sqlite_master where type = 'trigger' and name glob '*_sync_*'` | same 1；different 1 | same 1；different 1 | SQLite 副本目录边界：prepareData 的文件副本准备读取同步触发器清单；catalogue 适配只列 pg_class 的表、视图和索引，未列 pg_trigger，所以录制读到 40 个名字、PG 返回 0 个。prepareData 保持 SQLite 文件复制入口；正式 PG 初始化走基线及关闭/恢复触发器的导入。此目录调用继续单列，后续按函数标明 SQLite 专用上下文 |

## 实际触发器与写入目标

记录表示触发器的条件分支执行了目标表的写 SQL，行变化由段后状态比较验证。事务回滚前已输出的逐调用记录保留在回放结果中。

| 写 SQL 指纹 / 位置 | 实际运行的触发器 → 写表 | 调用 |
| --- | --- | ---: |
| bc32f6f5c9b7 · 夹具 | file_refs_run_events_delete → stored_file_refs | 2 |
| 0f581c1b638d · 夹具 | asks_sync_insert → asks | 1 |
| 9f895d63ed9c · src/agents/asks.ts:186 | asks_sync_insert → asks | 22 |
| 4fd9f61e27e1 · 夹具 | asks_sync_insert → asks | 1 |
| be585edfa251 · 夹具 | asks_sync_insert → asks | 1 |
| 293e4ea1284e · 夹具 | asks_sync_insert → asks | 3 |
| c43142c336c3 · src/agents/threads.ts:206 | chat_settings_sync_insert → chat_settings | 2 |
| d118ae9c640c · src/agents/code-tasks.ts:276 | code_tasks_sync_insert → code_tasks | 25 |
| 45f5177e48cc · src/items/changes.ts:258 | situation_item_change → situation_feedback | 42 |
| 15d828b7bec6 · 夹具 | situation_item_change → situation_feedback | 2 |
| fd33ec27ecf0 · src/items/store.ts:140 | item_events_sync_insert → item_events；situation_item_event → situation_feedback | 282 |
| a60dc964abb0 · src/items/materials.ts:131 | item_materials_sync_insert → item_materials | 28 |
| 040ff2b1cece · 夹具 | item_materials_sync_insert → item_materials | 1 |
| 227e49a92ddf · 夹具 | item_update_proposals_sync_insert → item_update_proposals | 2 |
| 64dd472417b6 · 夹具 | file_refs_lark_messages_insert → stored_file_refs；lark_messages_sync_insert → lark_messages；situation_human_insert → situation_instances | 5 |
| 91d3164b8f44 · 夹具 | file_refs_lark_messages_insert → stored_file_refs；lark_messages_sync_insert → lark_messages；situation_human_insert → situation_instances | 1 |
| 9e9502230ca4 · 夹具 | file_refs_lark_messages_insert → stored_file_refs；lark_messages_sync_insert → lark_messages | 3 |
| 1fd0eda7cf36 · 夹具 | file_refs_lark_messages_insert → stored_file_refs；lark_messages_sync_insert → lark_messages；situation_human_insert → situation_instances | 1 |
| ff2fb34376d1 · src/channels/lark-messages.ts:254 | file_refs_lark_messages_insert → stored_file_refs；lark_messages_sync_insert → lark_messages；situation_human_insert → situation_instances；file_refs_lark_messages_update → stored_file_refs；lark_messages_sync_update → lark_messages | 27 |
| 6fe8c0f2a22d · 夹具 | asks_memories_insert → ask_vectors；change_memory_insert → change_log | 1 |
| d16636ba2a05 · 夹具 | asks_memories_insert → ask_vectors；change_memory_insert → change_log | 1 |
| 1fdf740ba400 · src/memory/store.ts:137 | asks_memories_insert → ask_vectors；change_memory_insert → change_log | 4 |
| 3d949dcdda42 · src/memory/recall-stats.ts:25 | memory_recalls_sync_insert → memory_recalls | 1 |
| 0a68e056d6e7 · src/agents/threads.ts:408 | file_refs_messages_insert → stored_file_refs | 104 |
| 8662789a0eb3 · src/mocks/store.ts:93 | mock_revisions_trim → mock_set_revisions | 57 |
| 9187f0531932 · src/mocks/store.ts:91 | mock_sites_insert → mock_set_sites | 4 |
| 7c5c708fafd5 · 夹具 | asks_pages_insert → ask_vectors；change_page_insert → change_log | 1 |
| c2e42c3a70bb · src/wiki/store.ts:136 | asks_pages_insert → ask_vectors；change_page_insert → change_log；pages_created_at → pages | 3 |
| ee17ddd59b24 · src/agents/proposals.ts:46 | profile_proposals_sync_insert → profile_proposals；profile_proposals_sync_update → profile_proposals | 4 |
| 3cb2dce0532f · 夹具 | profile_proposals_sync_insert → profile_proposals | 2 |
| 97a34577cde1 · src/agents/review.ts:476 | review_findings_sync_insert → review_findings | 2 |
| 0ae3c23ab680 · 夹具 | review_findings_sync_insert → review_findings | 1 |
| 41d7ef23216c · src/agents/review.ts:467 | reviews_sync_insert → reviews | 11 |
| b23bca5b6b59 · 夹具 | reviews_sync_insert → reviews | 1 |
| c293b871bf19 · src/rules/store.ts:383 | rule_firings_sync_insert → rule_firings | 26 |
| a495b23c3364 · 夹具 | file_refs_run_events_insert → stored_file_refs | 1 |
| cfd8678e9b87 · 夹具 | file_refs_run_events_insert → stored_file_refs | 1 |
| 513ae2c897a9 · 夹具 | file_refs_run_events_insert → stored_file_refs | 1 |
| 13543f9dd3e7 · 夹具 | file_refs_run_events_insert → stored_file_refs | 1 |
| 4da88be3e2dd · 夹具 | file_refs_run_events_insert → stored_file_refs | 1 |
| feab9728a3f4 · 夹具 | file_refs_run_events_insert → stored_file_refs | 2 |
| fad3b4f2a51c · 夹具 | file_refs_run_events_insert → stored_file_refs | 1 |
| 8ab5a311a5dd · 夹具 | file_refs_run_events_insert → stored_file_refs | 1 |
| ca3898ebb922 · 夹具 | file_refs_run_events_insert → stored_file_refs | 12 |
| 62ddb8c9215a · 夹具 | file_refs_run_events_insert → stored_file_refs | 4 |
| 1a178c0e121d · 夹具 | file_refs_run_events_insert → stored_file_refs | 7 |
| e36bc2a1e562 · src/agents/runs.ts:354 | file_refs_run_events_insert → stored_file_refs | 28 |
| 12618c0664dd · 夹具 | search_log_seen → search_seen | 1 |
| 1851e36deaa3 · 夹具 | search_log_seen → search_seen | 136 |
| 626c3be3c3c6 · src/sources/attention.ts:412 | source_notes_sync_insert → source_notes | 1 |
| d2a67fd6c892 · src/sources/archive.ts:187 | source_routes_sync_insert → source_routes；source_routes_sync_update → source_routes | 27 |
| 215a8dd7dc76 · src/sources/store.ts:164 | change_source_insert → change_log；file_refs_sources_insert → stored_file_refs | 57 |
| c4d711174e39 · src/sources/archive.ts:189 | source_locations_sync_insert → source_locations | 2 |
| e4cf2d247cd5 · src/sources/store.ts:188 | source_routes_sync_insert → source_routes | 20 |
| 73b5d2555208 · src/agents/asks.ts:588 | asks_sync_update → asks | 3 |
| 04985e496cc3 · src/agents/asks.ts:138 | asks_sync_update → asks | 1 |
| b715e07676bc · src/agents/asks.ts:237 | asks_sync_update → asks | 1 |
| 0fe63f29e561 · src/agents/asks.ts:258 | asks_sync_update → asks | 20 |
| b77cb1337b70 · src/agents/asks.ts:558 | asks_sync_update → asks | 5 |
| 3c522180cd68 · src/agents/asks.ts:393 | asks_sync_update → asks | 7 |
| 95ceb757f969 · src/agents/code-tasks.ts:294 | code_tasks_sync_update → code_tasks；code_task_reassigned → code_task_run_history | 30 |
| e82f8f095fc0 · 夹具 | file_refs_messages_update → stored_file_refs | 1 |
| d51f733856c3 · src/channels/lark-bot.ts:623 | file_refs_messages_update → stored_file_refs | 1 |
| ad7932e9caf6 · src/mocks/store.ts:90 | mock_sites_update → mock_set_sites | 53 |
| f4dc2792fd17 · src/mocks/store.ts:112 | mock_sites_update → mock_set_sites | 1 |
| 8b2f9f2c2051 · src/agents/proposals.ts:69 | profile_proposals_sync_update → profile_proposals | 2 |
| ce542f523de1 · src/agents/proposals.ts:110 | profile_proposals_sync_update → profile_proposals | 1 |
| 11fbc7756fec · 夹具 | review_findings_sync_update → review_findings | 2 |
| 6f2dc6dc0e6c · src/sources/duplicates.ts:107 | source_notes_sync_update → source_notes | 1 |
| 795450f992ce · src/sources/duplicates.ts:119 | sources_attention_timestamp → sources | 1 |
| a8244019cef3 · src/sources/duplicates.ts:137 | change_source_update → change_log；file_refs_sources_update → stored_file_refs | 1 |
| d27ee88a3168 · src/sources/store.ts:150 | change_source_update → change_log；file_refs_sources_update → stored_file_refs | 65 |
| 6c49327c9f89 · src/channels/lark-docs.ts:634 | file_refs_sources_update → stored_file_refs | 2 |

## 验收记录

2026-12-06，以下命令均退出 0。PostgreSQL 为 16.16；测试使用假 ACP 与虚构材料。

`npm run typecheck` 通过；`npm run build` 通过。

`npx vitest run test/sql-*.test.ts test/db-entry*.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2`：28 文件、330 项通过，0 失败、0 跳过，用时 401.7 秒。247 条组内夹具包含 1 条预期的 NULL 主键差异；另验连续关注时间、再入和生成值。

`node scripts/sql-inventory.ts --check`：5,611 个执行点，静态 4,979、动态 632，连接 4，基线未增加。

`node scripts/sql-pg-check.ts --json .repo-review/tmp/sql-pg-triggers/check-final.json`：690/690 基线对象安装，80 个触发器另装，229 张普通表；PREPARE 每批 200 条、停 250 ms。4,553 点通过（占位符 2,486、翻译 1,027、语义复核 1,040），翻译拒绝 0、PG 错误 0；SQLite 专用/历史脚本 464、未覆盖 594，用时 21.5 秒。

`node scripts/sql-pg-diff-batches.ts --json .repo-review/tmp/sql-pg-triggers/after.json`：完整六批 20 文件、258 段，墙钟 777.0 秒，各批两个 worker、批间停 3 秒。首轮曾因非应用快照缺表而在同步键登记处中断；修复后完整运行成功，失败日志保留在检查产物。

`node scripts/sql-pg-diff.ts test/source-duplicates.test.ts test/progress.test.ts test/supervisor.test.ts --json .repo-review/tmp/sql-pg-triggers/after-sixth.json --report .repo-review/tmp/sql-pg-triggers/after-sixth.md`：修正主键配对后复验第六批，40 项通过、42 段，用时 125.5 秒。PG 错误、同步键对应关系错误均为 0，真实行号差异保持原数；本报告采用这一批的复验结果。

`node scripts/sql-pg-schema.ts`：五份产物重新生成逐字节一致；临时 PostgreSQL 实例及本任务临时目录已清理。JSON、命令日志和失败记录作为 T3 检查产物交付，临时路径不作为资料链接。
