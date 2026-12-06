# PostgreSQL SQL 预编译实测

检查日期：2026-12-06（UTC）；PostgreSQL 16.16。用时 21.5 秒。普通 DML 在新建临时实例中 PREPARE；运行脚本在隔离 schema 真正执行并清理。服务仍只跑 SQLite。

本轮共 5611 个清单执行点。通过 4553 个，其中 1040 个需要语义复核。“通过”只表示 PostgreSQL 能分析类型和名字。

## 总表

| 类别 | 执行点 | 文件数 |
| --- | ---: | ---: |
| 通过：只换占位符 | 2486 | 417 |
| 通过：翻译规则 | 1027 | 305 |
| 通过：语义需复核 | 1040 | 318 |
| 运行脚本实执行 | 2 | 1 |
| 历史迁移（基线替代） | 271 | 2 |
| 翻译层拒绝 | 0 | 0 |
| PostgreSQL 报错 | 0 | 0 |
| 本轮范围外 | 594 | 201 |
| SQLite 专用（单独计数） | 191 | 11 |

## 第一轮与第二轮对照

第一轮是 2026-12-05 UTC 的 5,442 个执行点。本分支改前清单已是 5,536 个，原检查器实测 PG 报错 375（DDL/事务 206、歧义 50，类型仍为 73）。清单新增来自合并后的源码；本轮改动没有增加执行点。

| 分类 | 第一轮 | 当前静态清单 | 当前去处 |
| --- | ---: | ---: | --- |
| type-mismatch | 73 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| ambiguity | 48 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| unsupported-preparation | 198 | 0 | 历史迁移由基线替代，运行脚本另实执行 |
| incomplete-sql | 26 | 0 | 26 个片段进入录制检查 |
| missing-column | 4 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| missing-table | 6 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| grouping | 2 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| distinct-order | 1 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| quoted-alias | 1 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| recursive-cte | 1 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| reserved-identifier | 2 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| update-conflict-mode | 1 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| join-without-condition | 2 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| missing-function（新暴露） | 0 | 0 | JavaScript 注册的查询形状函数，须在应用/驱动函数边界适配 |
| 翻译拒绝 | 25 | 0 | JSON 路径 8、时间 2、REPLACE 1 已补；SQLite DDL 11 与管理 3 单列历史/专用操作 |
| 编译通过 | 4265 | 4553 | 含语义待复核：899 → 1040 |
| 历史迁移 | 未单列 | 271 | 含动态历史初始化，FTS 与触发器定义仍交后续步骤 |
| 运行脚本实执行 | 未单列 | 2 | 不计为 DML 编译通过 |

“只换占位符”语法候选当前 3494 条（旧清单 3,312 条）；排除 SQLite 专用与历史迁移后 3410 条，实际编译通过 3410 条（100.0%），其中 130 条带语义提醒。

原“77.4% 可自动翻译”估计为 4,171 / 5,387。本次全部编译通过为 4553 / 5611（81.1%）；限定本轮可检查静态 DML 后为 4553 / 4553。历史迁移、运行脚本和静态片段单列，编译率仍不等同于语义兼容率。

同原固定映射筛选口径（静态 DML，排除 rowid、JSON 展开、FTS 和其他可疑方言）：当前候选 4363，本轮范围内 4263，编译通过 4263，失败 0。不带现有语义提醒的全部通过语句共 3513；提醒按规则保守标记，接入前仍需差分回归。

## 只换占位符候选的失败

| 原因 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |

动态执行点总数 632；其中 SQLite 专用 55，其余 577。静态 SQL 片段与动态完整语句可以同属一条执行链，清单不把它们去重。

SQL 片段例子：src/agents/session-cleanup.ts 的 update 把传入的 SET 片段拼入完整 UPDATE；清单同时列出静态片段和动态执行入口。第一轮把这些片段归为 incomplete-sql；第二轮转到录制的完整语句检查，覆盖与未覆盖数见上表。


## 通过：只换占位符

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| placeholders | 2486 | 417 | 保留此范围和参数映射 |


- placeholders：`src/agents/accounts.ts:226`（#0）：`select value from kv where key = ?`。

- placeholders：`src/agents/accounts.ts:317`（#2）：`select value from kv where key = ?`。

## 通过：翻译规则

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| cast-integer | 3 | 3 | 保留此范围和参数映射 |
| conflict-qualify | 5 | 4 | 保留此范围和参数映射 |
| indexed-by | 21 | 8 | 保留此范围和参数映射 |
| is-parameter | 4 | 4 | 保留此范围和参数映射 |
| limit-negative | 2 | 2 | 保留此范围和参数映射 |
| on-conflict | 205 | 131 | 保留此范围和参数映射 |
| output-alias | 219 | 113 | 保留此范围和参数映射 |
| output-expression | 309 | 157 | 保留此范围和参数映射 |
| output-star | 287 | 101 | 保留此范围和参数映射 |
| parameter-null | 4 | 3 | 保留此范围和参数映射 |


- cast-integer：`src/agents/code-chain.ts:101`（#216）：`select key from kv where key = ? and cast(value as integer) >= ?`。

- cast-integer：`src/agents/improve.ts:112`（#594）：`delete from kv where key = ? and cast(value as integer) < ?`。

- conflict-qualify：`src/agents/cloud-tools.ts:334`（#191）：`insert into cloud_tool_usage(run_id,calls,errors,last_error,at) values(?,0,1,?,?)     on conflict(run_id) do update set errors=errors+1,last_error=excluded.last_error,at=excluded.at`。

- conflict-qualify：`src/agents/cloud-tools.ts:363`（#192）：`insert into cloud_tool_usage(run_id,calls,at) values(?,1,?) on conflict(run_id)     do update set calls=calls+1,at=excluded.at`。

- indexed-by：`src/agents/credentials.ts:660`（#485）：`select * from credential_holds indexed by credential_check_due where check_day<? order by check_day limit 32`。

- indexed-by：`src/agents/outcome-review.ts:85`（#738）：`select run_id, at, chat_id, conversation_id, sweep_tries from reply_outcomes indexed by reply_outcomes_unswept where swept_at is null and at >= ? and at <= ? order by at`。

- is-parameter：`src/agents/code-ci.ts:145`（#245）：`select lineage from ci_watches where root_run_id is ? and repo = ? and branch = ? order by created_at desc limit 1`。

- is-parameter：`src/agents/review-sync.ts:145`（#1143）：`update review_findings set external=? where id=? and external is ?`。

- limit-negative：`src/agents/retry.ts:113`（#1107）：`select data from run_events where run_id = ? and type = 'tool-write' order by seq limit -1 offset ?`。

- limit-negative：`src/evals/cases.ts:656`（#3338）：`select id from eval_cases where added_by = 'assistant' and status in ('active', 'stale') and pinned = 0 and reference = '' and rubric = '[]'       order by created_at desc limit -1 offset ?`。

- on-conflict：`src/agents/accounts.ts:230`（#1）：`insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value`。

- on-conflict：`src/agents/accounts.ts:318`（#3）：`insert into kv(key,value) values(?,?) on conflict(key) do update set value=excluded.value`。

- output-alias：`src/agents/artifacts.ts:451`（#42）：`select task, count(*) n from run_artifacts where work_id = ? and task is not null group by task`。

- output-alias：`src/agents/cloud-tools.ts:85`（#178）：`select u.run_id as runId,r.title,u.calls,u.errors,u.last_error as lastError,u.at       from cloud_tool_usage u join runs r on r.id=u.run_id order by u.at desc limit 50`。

- output-expression：`src/agents/agent-work.ts:445`（#25）：`select 1 from asks where run_id = ? limit 1`。

- output-expression：`src/agents/attachments.ts:41`（#116）：`select 1 from stored_file_uploads where name=? and user_id=?`。

- output-star：`src/agents/artifacts.ts:435`（#39）：`select * from run_artifacts where id = ?`。

- output-star：`src/agents/artifacts.ts:444`（#40）：`select * from run_artifacts where work_id = ? order by created_at, id`。

- parameter-null：`src/agents/outcome-review.ts:260`（#754）：`select at from reply_outcomes where (conversation_id = ? or (? is null and chat_id = ?)) and at > ? order by at limit 1`。

- parameter-null：`src/flows/follow-evidence.ts:44`（#3472）：`select stage_id,refs from item_stage_log     where item_id=? and event='reopen' and at>=? and (? is null or stage_id=?) order by at`。

同一句可含多个规则/原因，分列条数不相加。逐条结果用 --json 导出。

## 通过：语义需复核

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| boolean-arithmetic | 19 | 15 | 保持 NULL 传播；表达式类型和聚合空集需回归 |
| char | 7 | 7 | Unicode 编码范围和非法码点需回归 |
| coalesce-types | 252 | 136 | 动态类型分支需具有共同类型；空字符串仍与 NULL 不同 |
| concat | 38 | 34 | 动态转换、二进制和 JSONB 的拼接语义需回归 |
| cross-join-on | 3 | 3 | 结果同内连接，SQLite CROSS JOIN 固定的优化顺序不保留 |
| date | 1 | 1 | UTC、精度、非法日期及数字时间输入要回归 |
| datetime | 7 | 3 | UTC、精度、非法日期及数字时间输入要回归 |
| division | 5 | 5 | SQLite 按运行时类型选择整数除法；PostgreSQL 按列类型 |
| glob | 16 | 15 | text 匹配；数字转换、方括号和 Unicode 行为需回归 |
| insert-ignore | 49 | 36 | SQLite 还忽略 NOT NULL/CHECK 违规；PostgreSQL 只忽略唯一冲突 |
| insert-replace | 29 | 22 | SQLite 删除后重插；更新的外键、触发器、rowid 和省略列默认值要回归 |
| instr | 25 | 22 | 首版只支持 text；BLOB 和动态数字转换需回归 |
| is-value | 9 | 6 | SQLite 的动态比较与 PostgreSQL 固定类型需回归 |
| json | 29 | 24 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json-arrow | 3 | 1 | text 转 jsonb，JSON 标量的动态类型和路径要回归 |
| json-each-number | 1 | 1 | 该上下文的 JSON 数组须只含整数标识 |
| json-numeric | 45 | 33 | 数值上下文要求 JSON 数字/布尔；字符串与混合类型须差分回归 |
| json-numeric-is | 7 | 5 | JSON 数字和布尔按数值比较；字符串和 JSON null 不等于数字 |
| json-parameter | 45 | 23 | 执行通道须对标记参数 JSON.stringify，保留字符串、数字与 null 类型 |
| json_array | 3 | 3 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_array_length | 3 | 3 | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_each | 176 | 93 | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_extract | 509 | 216 | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_group_array | 5 | 5 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_insert | 3 | 2 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_object | 3 | 3 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_patch | 9 | 8 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_remove | 10 | 8 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_set | 74 | 41 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_type | 13 | 12 | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| julianday | 3 | 3 | UTC、精度、非法日期及数字时间输入要回归 |
| miss_knowledge_query | 1 | 1 | Unicode 查询形状规则与应用函数逐项比较 |
| recursive-terms | 13 | 13 | 保留 UNION 去重和节点预算；无排序的预算边界需验证候选集合 |
| rowid | 73 | 43 | 现有游标需迁入原 rowid；删除重插与整数主键别名要回归 |
| scalar-minmax | 13 | 10 | 共同类型、排序规则及重复求值的表达式需回归 |
| sqlite-catalogue | 3 | 3 | 不含 FTS 影子表及 SQLite 内部表；运行时元数据范围需回归 |
| strftime | 3 | 3 | UTC、精度、非法日期及数字时间输入要回归 |
| unary-plus | 1 | 1 | PostgreSQL 无运行时类型亲和性，混合类型比较需回归 |
| unixepoch | 2 | 2 | UTC、精度、非法日期及数字时间输入要回归 |


- boolean-arithmetic：`src/agents/board-lark-read.ts:47`（#157）：`select space_id, max(uri=?) current from sources     where (uri=? or uri glob ?) and kind='chat' and deleted_at is null group by space_id`。

- boolean-arithmetic：`src/agents/replay-skills.ts:32`（#979）：`select coalesce(sum(effect = 'helped'), 0) wins, coalesce(sum(effect = 'hurt'), 0) losses,       coalesce(max(effect = 'adopt'), 0) adopted from replay_effects where target_kind = 'skill' and target_i`。

- char：`src/agents/jobs.ts:1500`（#675）：`select uri, length(text) - length(replace(text, char(10), '')) + 1 lines from sources where space_id = ? and deleted_at is null order by uri`。

- char：`src/agents/meeting-outcomes.ts:93`（#728）：`select length(text) - length(replace(text, char(10), '')) + 1 n from sources where id = ? and deleted_at is null`。

- coalesce-types：`src/agents/agent-work.ts:64`（#13）：`update runs set output=json_set(coalesce(output,'{}'),'$.agentWork',json(?))     where id in (select value from json_each(?))`。

- coalesce-types：`src/agents/agent-work.ts:115`（#14）：`select coalesce(json_extract(output,'$.turnContext.item.id'),json_extract(input,'$.itemId')) id from runs where id=?`。

- concat：`src/agents/command-learning.ts:283`（#419）：`select * from learned_command_troubles where substr(plugin, 1, length(?) + 1) = ? \|\| ':' and disabled=0 order by coalesce(last_hit_at, confirmed_at) desc limit 200`。

- concat：`src/agents/command-learning.ts:342`（#423）：`select * from learned_command_troubles where substr(plugin, 1, length(?) + 1) = ? \|\| ':' and disabled=0     and covered_at is null and proposal_id is null order by confirmed_at`。

- cross-join-on：`src/agents/progress.ts:114`（#929）：`select distinct e.run_id, json_extract(e.data,'$.text') text     from json_each(?) rounds cross join run_events e indexed by progress_code_takeovers on e.run_id=rounds.value     where e.type='status' `。

- cross-join-on：`src/core/message-origins.ts:105`（#2912）：`select count(*) n, max(m.created_at) at from json_each(?) i cross join messages m on m.id=i.value       where m.conversation_id=? and m.role='user'`。

- date：`src/search/asks-backfill.ts:23`（#4514）：`with candidates as (     select 'page:'\|\|p.id target, p.space_id spaceId, p.title, p.updated_at updatedAt,       coalesce((select sum(n) from page_reads where space_id=p.space_id and slug=p.slug and d`。

- datetime：`src/channels/lark-actions.ts:447`（#1853）：`update card_interactions set status='done', handled_at=datetime('now'), handled_by=? where id=?`。

- datetime：`src/channels/lark-actions.ts:471`（#1855）：`update card_interactions set status='done', handled_at=datetime('now'), handled_by=? where id=?`。

- division：`src/channels/listen.ts:353`（#2411）：`update situation_instances set quiet_until=case when ? is null then null else strftime('%Y-%m-%dT%H:%M:%fZ',       coalesce((select create_ms/1000.0 from lark_messages where chat_id=situation_instance`。

- division：`src/flows/blocker-facts.ts:107`（#3376）：`with scoped as (select *, (sender_id in (select value from json_each(?)) or (?='owner' and sender_kind='owner'       and not exists(select 1 from identities i where i.channel like 'lark%' and i.extern`。

- glob：`src/agents/accounts.ts:1000`（#5）：`select key,value from kv where key glob ?`。

- glob：`src/agents/board-lark-read.ts:47`（#157）：`select space_id, max(uri=?) current from sources     where (uri=? or uri glob ?) and kind='chat' and deleted_at is null group by space_id`。

- insert-ignore：`src/agents/attachments.ts:32`（#115）：`insert or ignore into stored_file_uploads(name,user_id) values(?,?)`。

- insert-ignore：`src/agents/inbox.ts:385`（#610）：`insert or ignore into kv(key,value) values(?,?)`。

- insert-replace：`src/agents/agent-skills.ts:690`（#11）：`insert or replace into kv(key, value) values(?, ?)`。

- insert-replace：`src/agents/cloud-probe.ts:100`（#168）：`insert or replace into kv(key,value) values(?,?)`。

- instr：`src/agents/behavior-changes.ts:134`（#136）：`select 1 from messages where id=? and conversation_id=? and role='user' and instr(text, ?) > 0     and json_extract(meta,'$.speaker') is null and json_extract(meta,'$.asker') is null and json_extract(`。

- instr：`src/agents/own-run.ts:162`（#795）：`select id,name from rules indexed by rules_full_access       where instr(json(actions), '"fullAccess":true') > 0 order by id`。

- is-value：`src/agents/code-chain.ts:562`（#237）：`select id, question, options from asks where status = 'pending' and created_at >= ? and json_extract(context, '$.notificationOnly') is not 1 and json_extract(context, '$.handler') is not null and (run`。

- is-value：`src/agents/code-chain.ts:565`（#238）：`select id, question, options from asks where status='pending' and kind='question' and user_id=?     and json_extract(context,'$.notificationOnly') is not 1 and coalesce(json_extract(context,'$.handler`。

- json：`src/agents/agent-work.ts:64`（#13）：`update runs set output=json_set(coalesce(output,'{}'),'$.agentWork',json(?))     where id in (select value from json_each(?))`。

- json：`src/agents/asks.ts:439`（#96）：`update asks set context=json_patch(context,json(?)) where id=?`。

- json-arrow：`src/core/message-origins.ts:67`（#2908）：`select meta -> '$.watchMaterialSpaces' saved from messages where id=?`。

- json-arrow：`src/core/message-origins.ts:78`（#2910）：`select coalesce(r.input ->> '$.messageIds[0]', r.input ->> '$.messageId') anchor     from runs r join conversations c on c.id=(r.input ->> '$.conversationId')     where r.id=? and r.kind='ask' and c.c`。

- json-each-number：`src/agents/review-sync.ts:123`（#1141）：`select f.* from review_findings f join reviews r on r.id=f.review_id     where r.code_run_id=? and f.id in (select value from json_each(?)) order by f.id`。

- json-numeric：`src/agents/asks.ts:338`（#80）：`select * from asks where run_id = ? and (kind = 'suggestion' or json_extract(context, '$.afterReply') = 1) and status = 'pending' and shown_at is null order by created_at`。

- json-numeric：`src/agents/behavior-changes.ts:622`（#146）：`delete from notifications where id=? and json_extract(context,'$.held')=1`。

- json-numeric-is：`src/agents/code-chain.ts:562`（#237）：`select id, question, options from asks where status = 'pending' and created_at >= ? and json_extract(context, '$.notificationOnly') is not 1 and json_extract(context, '$.handler') is not null and (run`。

- json-numeric-is：`src/agents/code-chain.ts:565`（#238）：`select id, question, options from asks where status='pending' and kind='question' and user_id=?     and json_extract(context,'$.notificationOnly') is not 1 and coalesce(json_extract(context,'$.handler`。

- json-parameter：`src/agents/asks.ts:138`（#67）：`update asks set context = json_remove(json_set(coalesce(context,'{}'), '$.sentAt', ?), '$.deferredUntil') where id = ?`。

- json-parameter：`src/agents/asks.ts:405`（#89）：`update asks set status = 'cancelled', answered_at = ?, context = json_set(coalesce(context, '{}'), '$.lapsed', ?, '$.lapsedAs', ?) where id = ? and status = 'pending'`。

- json_array：`src/agents/sessions.ts:297`（#1311）：`select 1 from runs r join json_each(coalesce(json_extract(r.input,'$.messageIds'),json_array(json_extract(r.input,'$.messageId')))) j       join messages u on u.id=j.value where r.id=? and u.conversat`。

- json_array：`src/core/message-origins.ts:89`（#2911）：`select c.id conversation, c.space_id space, w.space_id watchSpace,             (c.parent_id is not null or coalesce(json_array_length(c.settings, '$.links'), 0) > 0) linked,             coalesce(json_`。

- json_array_length：`src/core/message-origins.ts:89`（#2911）：`select c.id conversation, c.space_id space, w.space_id watchSpace,             (c.parent_id is not null or coalesce(json_array_length(c.settings, '$.links'), 0) > 0) linked,             coalesce(json_`。

- json_array_length：`src/flows/engine.ts:1523`（#3459）：`select id from runs where id in (select value from json_each(?)) and json_array_length(json_extract(input,'$.items')) > 1`。

- json_each：`src/agents/agent-work.ts:64`（#13）：`update runs set output=json_set(coalesce(output,'{}'),'$.agentWork',json(?))     where id in (select value from json_each(?))`。

- json_each：`src/agents/artifacts.ts:143`（#34）：`select id, entry, sha from run_artifacts where sha in (     select sha from run_artifacts where sha in (select sha from run_artifacts where id in (select value from json_each(?)))     group by sha hav`。

- json_extract：`src/agents/agent-work.ts:115`（#14）：`select coalesce(json_extract(output,'$.turnContext.item.id'),json_extract(input,'$.itemId')) id from runs where id=?`。

- json_extract：`src/agents/agent-work.ts:228`（#15）：`select output from runs where json_extract(output,'$.agentWork.workConversationId') = ? and json_extract(output,'$.agentWork.askRunId') = id order by created_at desc limit 1`。

- json_group_array：`src/agents/turn-focus.ts:22`（#1518）：`with recursive series(metric_id,dims) as (     select value, (select min(dims) from metric_points where metric_id=keys.value) from json_each(?) keys     union all select metric_id, (select min(p.dims)`。

- json_group_array：`src/core/shares.ts:318`（#3162）：`select *, (select json_group_array(json_extract(j.value, '$.label')) from json_each(shares.items) j) labels from shares where user_id = ? order by created_at desc limit ?`。

- json_insert：`src/agents/long-tasks.ts:231`（#714）：`update long_tasks set supplements=json_insert(supplements,'$[#]',json_object('at',?,'text',?)),updated_at=? where id=?`。

- json_insert：`src/agents/long-tasks.ts:288`（#719）：`update long_tasks set notes=json_insert(notes,'$[#]',json(?)), updated_at=?,       status=case when ?='done' then 'done' else status end where id=?`。

- json_object：`src/agents/long-tasks.ts:231`（#714）：`update long_tasks set supplements=json_insert(supplements,'$[#]',json_object('at',?,'text',?)),updated_at=? where id=?`。

- json_object：`src/core/notify.ts:603`（#2952）：`update notifications set context = json_set(coalesce(context, '{}'), '$.pushed', json_object('channel', ?, 'at', ?, 'messageId', ?)) where id = ?`。

- json_patch：`src/agents/asks.ts:439`（#96）：`update asks set context=json_patch(context,json(?)) where id=?`。

- json_patch：`src/agents/auto-follow.ts:46`（#118）：`update long_tasks set state=json_patch(state,?) where id=?`。

- json_remove：`src/agents/asks.ts:138`（#67）：`update asks set context = json_remove(json_set(coalesce(context,'{}'), '$.sentAt', ?), '$.deferredUntil') where id = ?`。

- json_remove：`src/agents/asks.ts:221`（#72）：`update asks set context = json_remove(context, '$.held') where id = ? and status = 'pending' and json_extract(context, '$.held') is not null`。

- json_set：`src/agents/agent-work.ts:64`（#13）：`update runs set output=json_set(coalesce(output,'{}'),'$.agentWork',json(?))     where id in (select value from json_each(?))`。

- json_set：`src/agents/asks.ts:138`（#67）：`update asks set context = json_remove(json_set(coalesce(context,'{}'), '$.sentAt', ?), '$.deferredUntil') where id = ?`。

- json_type：`src/agents/ai-policy.ts:210`（#27）：`select r.kind,     json_extract(e.data,'$.choice.class') classId,     json_extract(e.data,'$.choice.ai') pick,     coalesce(json_extract(e.data,'$.choice.picked'),json_extract(e.data,'$.choice.current`。

- json_type：`src/agents/behavior-changes.ts:551`（#140）：`select json_extract(context, ?) text, json_type(context, ?) had from asks where id = ?`。

- julianday：`src/agents/drift.ts:12`（#524）：`select (julianday(json_extract(origin,'$.finishedAt'))-julianday(json_extract(origin,'$.startedAt')))*86400000 ms     from code_tasks where work_id=? and state='done' and id!=? and (julianday(json_ext`。

- julianday：`src/agents/replay.ts:208`（#996）：`select (julianday(finished_at) - julianday(started_at)) * 86400000 ms from runs where kind = ? and status = 'done' and started_at is not null and finished_at > ?`。

- miss_knowledge_query：`src/wiki/miss-leads.ts:64`（#5510）：`with     recent as materialized (select s.*, r.space_id from search_log s indexed by search_log_at join runs r on r.id=s.run_id       join spaces p on p.id=r.space_id where s.at>=:recent and s.at<:at `。

- recursive-terms：`src/agents/front-desk.ts:100`（#557）：`with recursive tree(id) as (     values(?) union select r.id from tree join runs r       on r.parent_id=tree.id or json_extract(r.input,'$.continueFrom')=+tree.id   ) select status from tree join runs`。

- recursive-terms：`src/agents/runs.ts:189`（#1216）：`with recursive lineage(id) as (     values(?)     union     select case when r.kind='code' then coalesce(json_extract(r.input,'$.continueFrom'),r.parent_id) else r.parent_id end     from lineage l joi`。

- rowid：`src/agents/code-auto-follow.ts:59`（#199）：`select coalesce(json_extract(c.input,'$.continueFrom'),c.id) id       from runs r join runs c on c.id=case r.kind when 'code' then r.id when 'review' then json_extract(r.input,'$.codeRunId')         w`。

- rowid：`src/agents/code-auto-follow.ts:82`（#201）：`select text from messages where conversation_id=? and role='user'         and json_extract(meta,'$.agentWork')=1 order by rowid limit 1`。

- scalar-minmax：`src/agents/outcome-review.ts:432`（#775）：`update reply_tasks set title = ?, type_id = ?, topics = ?, outcome = ?, note = ?, last_at = max(last_at, ?), "by" = ?, run_id = ?, updated_at = ? where id = ?`。

- scalar-minmax：`src/agents/reply-outcomes.ts:107`（#1055）：`insert into reply_outcomes(run_id, at, channel, chat_id, conversation_id, message_id, due_at) values(?,?,?,?,?,?,?)      on conflict(run_id) do update set at = max(at, excluded.at), due_at = max(due_a`。

- sqlite-catalogue：`src/core/spaces.ts:278`（#3193）：`select name from sqlite_master where type = 'table'`。

- sqlite-catalogue：`src/sources/duplicates.ts:78`（#5002）：`select m.name from sqlite_master m join pragma_table_info(m.name) p on p.name = 'source_id' where m.type = 'table'`。

- strftime：`src/channels/listen.ts:353`（#2411）：`update situation_instances set quiet_until=case when ? is null then null else strftime('%Y-%m-%dT%H:%M:%fZ',       coalesce((select create_ms/1000.0 from lark_messages where chat_id=situation_instance`。

- strftime：`src/flows/blocker-facts.ts:107`（#3376）：`with scoped as (select *, (sender_id in (select value from json_each(?)) or (?='owner' and sender_kind='owner'       and not exists(select 1 from identities i where i.channel like 'lark%' and i.extern`。

- unary-plus：`src/agents/front-desk.ts:100`（#557）：`with recursive tree(id) as (     values(?) union select r.id from tree join runs r       on r.parent_id=tree.id or json_extract(r.input,'$.continueFrom')=+tree.id   ) select status from tree join runs`。

- unixepoch：`src/channels/listen.ts:353`（#2411）：`update situation_instances set quiet_until=case when ? is null then null else strftime('%Y-%m-%dT%H:%M:%fZ',       coalesce((select create_ms/1000.0 from lark_messages where chat_id=situation_instance`。

- unixepoch：`src/situations/chat.ts:92`（#4719）：`update situation_instances set chat_id=?,quiet_until=case when ? is null then null else strftime('%Y-%m-%dT%H:%M:%fZ',     coalesce((select create_ms/1000.0 from lark_messages where chat_id=? and send`。

同一句可含多个规则/原因，分列条数不相加。逐条结果用 --json 导出。

## 运行脚本实执行

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| 运行脚本实执行 | 2 | 1 | 在隔离 schema 执行并清理；接入时走脚本执行入口 |


- 运行脚本实执行：`src/core/db.ts:3264`（#2757）：`commit`。

- 运行脚本实执行：`src/core/db.ts:3268`（#2758）：`rollback`。

## 历史迁移（基线替代）

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| 历史迁移 | 271 | 2 | 新库安装最终基线，不重放 SQLite 历史迁移；数据种子另按应用初始化契约提供 |


- 历史迁移：`src/core/db.ts:114`（#2488）：`   create table spaces (     id text primary key,     name text not null,     kind text not null default 'topic',      -- personal \| project \| repo \| learning \| topic（界面显示“通用”）     description text no`。

- 历史迁移：`src/core/db.ts:329`（#2489）：`   alter table code_refs add column qualifier text;   alter table code_refs add column bindings text;   alter table code_refs add column to_source_id text;   alter table code_refs add column to_qname `。

## 本轮范围外

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| 全文检索 | 14 | 6 | 后续按运行阶段/能力适配检查 |
| 动态拼接 | 554 | 200 | 后续按运行阶段/能力适配检查 |
| 静态片段待录制 | 26 | 4 | 在录制的完整语句中检查，未覆盖片段列入待补清单 |


- 全文检索：`src/items/requirements.ts:149`（#4008）：`delete from reqs_fts where rowid = ?`。

- 全文检索：`src/items/requirements.ts:155`（#4011）：`insert into reqs_fts(rowid, title, body) values(?,?,?)`。

- 动态拼接：`src/agents/artifacts.ts:186`（#35）：`select coalesce(sum(size), 0) n from run_artifacts where run_id = ? and work_id is null`。

- 动态拼接：`src/agents/artifacts.ts:483`（#45）：`select id from run_artifacts where work_id = ?`。

- 静态片段待录制：`src/agents/session-cleanup.ts:102`（#1269）：`ready = 1`。

- 静态片段待录制：`src/agents/session-cleanup.ts:173`（#1273）：`app_id = ?`。

## SQLite 专用（单独计数）

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| SQLite 文件专用模块 | 190 | 10 | 保留此范围和参数映射 |
| sqlite 专用入口 | 1 | 1 | 保留此范围和参数映射 |


- SQLite 文件专用模块：`src/auth/vault.ts:59`（#1791）：`pragma journal_mode = wal; pragma busy_timeout = 5000;     create table if not exists connections (       id text primary key,       user_id text not null,       provider text not null,       account_`。

- SQLite 文件专用模块：`src/auth/vault.ts:116`（#1792）：`select * from connections where user_id = ? and provider = ?`。

- sqlite 专用入口：`src/items/provider-schema.ts:8`（#3957）：`select 1 from sqlite_master where name='item_provider_links'`。

## 检查结构与第 3 步取舍

- INTEGER→bigint，REAL/FLOAT/DOUBLE→double precision，BLOB→bytea，NUMERIC→numeric，TEXT→text；JSON 文本列保持 text。
- 随机标识默认值使用去横线的 gen_random_uuid：保留 32 位十六进制格式，接受 122 位随机熵；用途是唯一同步标识，不是密钥。
- 主键、NOT NULL、默认值、CHECK 和外键来自最终结构；SQLite 文本主键允许 NULL 与 PostgreSQL 的差别需迁移前审计。
- 普通表隐含 rowid→同名 bigint identity 加唯一索引；INTEGER PRIMARY KEY 的 rowid 读别名由翻译层改写，WITHOUT ROWID 不补列。导入保留原 rowid 并校准 identity 序列。
- 索引使用最终 sqlite_schema 定义，表达式/条件索引和视图走翻译；安装失败逐项保留，绝不补占位视图掩盖缺失。
- FTS5 虚拟表和影子表不建；80 个 AFTER 行级触发器由 triggers.sql 安装，完整来源与状态列入 deferred.json。检查不创建占位 FTS 表。

读取 233 个表的元数据，其中 FTS 4 个不建表，最终触发器 80 个由 triggers.sql 另装。正式基线结构对象 690 个，安装成功 690 个。

| 安装问题 | 对象 | 处理办法 |
| --- | --- | --- |

## 规则与兼容函数的选择

| 规则 | 匹配 | 做法 | 语义注意 |
| --- | --- | --- | --- |
| output-star | SELECT * / relation.* / RETURNING * | 按 SQLite 基线列清单展开，不含补出的 rowid；未知来源拒绝 | 固定语法映射 |
| output-expression | 未命名输出表达式 | 用原表达式文本补带引号别名，普通列按默认短列名 | 固定语法映射 |
| output-alias | 输出别名及派生列引用 | 加双引号，按查询作用域保留大小写 | 固定语法映射 |
| integer-predicate | 条件位置的裸数值常量 | 显式比较非零；保留 NULL | 仅处理确定的数值常量，不推断动态标量类型 |
| recursive-terms | 多种子/多递归边及递归 LIMIT | 种子分组、LATERAL 索引边与有预算的物化入口 | 保留 UNION 去重和节点预算；无排序的预算边界需验证候选集合 |
| update-ignore | 单列参数 UPDATE OR IGNORE | 按唯一键、NOT NULL 和 CHECK 筛掉冲突行 | 外键仍报错；条件/表达式唯一索引和多列更新需单独契约 |
| cast-integer | CAST AS INTEGER | 使用 bigint 保留 SQLite 的 64 位整数范围 | 固定语法映射 |
| typeof | typeof(x) | omem_compat.typeof(x) | 按 PostgreSQL 列类型返回 SQLite 类型名；JSON 标量已变 text 的边界须核对 |
| miss_knowledge_query | miss_knowledge_query(x) | omem_compat.miss_knowledge_query(x) | Unicode 查询形状规则与应用函数逐项比较 |
| parameters | ? / ?N / :name / @name / $name | $N，按 SQLite 槽位映射为连续位置 | 固定语法映射 |
| insert-ignore | insert or ignore | insert … on conflict do nothing | SQLite 还忽略 NOT NULL/CHECK 违规；PostgreSQL 只忽略唯一冲突 |
| insert-replace | insert or replace | 依元数据生成 on conflict … do update | SQLite 删除后重插；更新的外键、触发器、rowid 和省略列默认值要回归 |
| on-conflict | on conflict | 保留标准语法；无目标的 DO UPDATE 拒绝 | 固定语法映射 |
| conflict-qualify | DO UPDATE 中未限定的旧列 | 用目标表限定 RHS 列名 | 固定语法映射 |
| is-value | is [not] 数值/字符串 | is [not] distinct from 值 | SQLite 的动态比较与 PostgreSQL 固定类型需回归 |
| json-numeric-is | json_extract IS [NOT] 数值 | json_numeric IS [NOT] DISTINCT FROM 数值 | JSON 数字和布尔按数值比较；字符串和 JSON null 不等于数字 |
| json-numeric | JSON 标量在数值比较、算术和数值 COALESCE 中 | 边界用 json_numeric 返回 numeric | 数值上下文要求 JSON 数字/布尔；字符串与混合类型须差分回归 |
| json-parameter | JSON 构造/写入的绑定值 | 参数标记 JSON 编码并显式转 jsonb；字符串常量转 text | 执行通道须对标记参数 JSON.stringify，保留字符串、数字与 null 类型 |
| parameter-null | 裸参数 IS [NOT] NULL | 参数显式转 text 后判断 NULL | 固定语法映射 |
| unary-plus | SQLite 去亲和性的 + 标识符 | 删除一元 + | PostgreSQL 无运行时类型亲和性，混合类型比较需回归 |
| json-each-number | 整数列和 json_each.value 比较 | 在展开边界将 value 转 bigint | 该上下文的 JSON 数组须只含整数标识 |
| sqlite-catalogue | sqlite_master / pragma_table_info / pragma table_info | 兼容函数查询 PostgreSQL 当前 schema 元数据 | 不含 FTS 影子表及 SQLite 内部表；运行时元数据范围需回归 |
| join-without-on | 省略 ON/USING 的 JOIN | 按查询层级输出 CROSS JOIN | 固定语法映射 |
| keyword-alias | 表达式后的隐式日期单位别名 | 补 AS，保留原列名 | 固定语法映射 |
| scalar-minmax | min/max 两个以上参数 | CASE 保持 NULL 传播，再用 least/greatest | 共同类型、排序规则及重复求值的表达式需回归 |
| char | char(n) | chr(n) | Unicode 编码范围和非法码点需回归 |
| cross-join-on | CROSS JOIN … ON | JOIN … ON | 结果同内连接，SQLite CROSS JOIN 固定的优化顺序不保留 |
| ifnull | ifnull(a,b) | coalesce(a,b) | PostgreSQL 要求两个分支具有共同类型 |
| instr | instr(a,b) | omem_compat.instr(a,b) | 首版只支持 text；BLOB 和动态数字转换需回归 |
| group-concat | group_concat(x[,sep]) | string_agg(x::text, sep) | 无 ORDER BY 时顺序未约定，SQLite 动态转换和 DISTINCT 需核对 |
| glob | a [not] glob b | [not] omem_compat.glob(b,a) | text 匹配；数字转换、方括号和 Unicode 行为需回归 |
| nocase | x collate nocase | lower(x collate "C") | SQLite NOCASE 只折叠 ASCII；需核对排序、索引与 Unicode |
| indexed-by | indexed by name | 移除 SQLite 索引提示 | 固定语法映射 |
| is-parameter | is [not] 参数 | is [not] distinct from 参数 | 固定语法映射 |
| strftime | strftime(…) | PostgreSQL 时间表达式；支持列值、now、已知字面量与动态间隔 | UTC、精度、非法日期及数字时间输入要回归 |
| julianday | julianday(…) | PostgreSQL 时间表达式；支持列值、now、已知字面量与动态间隔 | UTC、精度、非法日期及数字时间输入要回归 |
| unixepoch | unixepoch(…) | PostgreSQL 时间表达式；支持列值、now、已知字面量与动态间隔 | UTC、精度、非法日期及数字时间输入要回归 |
| datetime | datetime(…) | PostgreSQL 时间表达式；支持列值、now、已知字面量与动态间隔 | UTC、精度、非法日期及数字时间输入要回归 |
| date | date(…) | PostgreSQL 时间表达式；支持列值、now、已知字面量与动态间隔 | UTC、精度、非法日期及数字时间输入要回归 |
| json_extract | json_extract(…) | omem_compat.json_extract(…) | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_each | json_each(…) | omem_compat.json_each(…) | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_type | json_type(…) | omem_compat.json_type(…) | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_valid | json_valid(…) | omem_compat.json_valid(…) | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_array_length | json_array_length(…) | omem_compat.json_array_length(…) | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_set | json_set(…) | jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_remove | json_remove(…) | jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_patch | json_patch(…) | jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_insert | json_insert(…) | jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_object | json_object(…) | jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_array | json_array(…) | jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_group_array | json_group_array(…) | jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_group_object | json_group_object(…) | jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json | json(…) | jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json-arrow | x -> / ->> key/path | jsonb 路径操作 | text 转 jsonb，JSON 标量的动态类型和路径要回归 |
| rowid | 隐含 rowid | 普通表补同名 identity 列；整数主键别名由翻译层改写 | 现有游标需迁入原 rowid；删除重插与整数主键别名要回归 |
| limit-negative | limit -1 | limit all | 固定语法映射 |
| boolean-arithmetic | 布尔表达式参与 + / SUM/MIN/MAX | 布尔表达式显式转 integer | 保持 NULL 传播；表达式类型和聚合空集需回归 |
| division | a / b | 保留 | SQLite 按运行时类型选择整数除法；PostgreSQL 按列类型 |
| concat | a \|\| b | 保留 | 动态转换、二进制和 JSONB 的拼接语义需回归 |
| coalesce-types | coalesce | 保留 | 动态类型分支需具有共同类型；空字符串仍与 NULL 不同 |

兼容函数见 src/core/sql-dialect/compat.sql。instr 和 glob 用函数统一匹配算法；json_path/json_scalar/json_kind 支撑 JSON 读边界，json_extract/json_each/json_type/json_valid/json_array_length 用函数处理运行时 JSON 类型和对象/数组形状。json_patch 递归实现 RFC 7396；json_mutate/json_write 处理写路径、中间对象和数组尾部。JSON 写入参数有单独编码槽位，构造/聚合和时间仍用原生表达式。函数没有试图向 PostgreSQL 引入全局动态类型。

## 后续接入

PostgreSQL 普通表基线和 80 个 AFTER 触发器已交付。触发器时间、随机键及附件文本提取使用 omem_compat.now_ms、sync_key、json_text。13 组双库契约及扩大后的派生表差分见 sql-triggers-fts-plan.md、sql-pg-diff-report.md。生成 id 对应、JSON 输出类型、TextIndex、正式初始化、启动版本校验和升级脚本继续作为接入前置项；完成后再接 stmt/exec 和驱动。

MySQL 方言工作仍预计一到两周；本次 PostgreSQL 编译率不能套用到 MySQL。时间预算先覆盖表结构决定和差分回归，再估接驱动的时间。

MySQL 另需占位符、NULL 安全比较、JSON_TABLE、写入冲突和 RETURNING 适配；条件/表达式索引先定生成列方案。同步驱动并不会解决本次暴露的类型与语义差异。动态语句应记录真实生成骨架及参数类型，按输入组合跑，而非把插值当作固定 SQL。
