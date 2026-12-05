# PostgreSQL SQL 预编译实测

检查日期：2026-12-05（UTC）；PostgreSQL 16.16 on x86_64-conda-linux-gnu, compiled by x86_64-conda-linux-gnu-cc (conda-forge gcc 15.3.0-7) 15.3.0, 64-bit。用时 14.8 秒。只对新建临时实例做 PREPARE；没有执行应用 DML，也没有接入运行时。

本轮共 5442 个清单执行点。通过 4265 个，其中 899 个需要语义复核。“通过”只表示 PostgreSQL 能分析类型和名字。

## 总表

| 类别 | 执行点 | 文件数 |
| --- | ---: | ---: |
| 通过：只换占位符 | 3138 | 426 |
| 通过：翻译规则 | 228 | 139 |
| 通过：语义需复核 | 899 | 303 |
| 翻译层拒绝 | 25 | 8 |
| PostgreSQL 报错 | 365 | 79 |
| 本轮范围外 | 596 | 199 |
| SQLite 专用（单独计数） | 191 | 11 |

“只换占位符”语法候选当前 3350 条（旧清单 3,312 条）；排除 SQLite 专用后 3267 条，实际编译通过 3245 条（99.3%），其中 108 条带语义提醒。

原“77.4% 可自动翻译”估计为 4,171 / 5,387。本次全部编译通过为 4265 / 5442（78.4%）；限定本轮可检查静态语句后为 4265 / 4655。这些口径有迁移、范围和版本差异，不等同于语义兼容率。

同原固定映射筛选口径（静态 DML，排除 rowid、JSON 展开、FTS 和其他可疑方言）：当前候选 4214，本轮范围内 4122，编译通过 4008，失败 114。不带现有语义提醒的全部通过语句共 3366；提醒按规则保守标记，接入前仍需差分回归。

## 只换占位符候选的失败

| 原因 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| ambiguity | 5 | 4 | 明确命名、查询作用域和绑定参数的类型；JSON 写入的多态参数需调用者类型契约 |
| distinct-order | 1 | 1 | 改源语句：先按排序取代表行，再去重；PostgreSQL 要求 DISTINCT 的排序列在输出中 |
| grouping | 2 | 2 | 改源语句：补 GROUP BY 或把取任意行改成明确的排序/聚合 |
| missing-column | 1 | 1 | SELECT 别名在 WHERE/HAVING 中不可见的改源语句，用子查询或复用表达式；历史列先核对结构版本 |
| reserved-identifier | 1 | 1 | 加带引号的标识符规则，或在源语句把别名改为普通名称 |
| type-mismatch | 11 | 9 | 先定列类型与参数类型；JSON 数值和布尔算术按用途改源语句，避免全局隐式转换 |
| update-conflict-mode | 1 | 1 | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |

动态执行点总数 624；其中 SQLite 专用 55，其余 569。静态 SQL 片段与动态完整语句可以同属一条执行链，清单不把它们去重。

SQL 片段例子：src/agents/session-cleanup.ts 的 update 把传入的 SET 片段拼入完整 UPDATE；清单同时列出静态片段和动态执行入口。这些片段的 PREPARE 失败归 incomplete-sql，后续应完善生成骨架检查。


## 通过：只换占位符

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| placeholders | 3138 | 426 | 保留此范围和参数映射 |


- placeholders：`src/agents/accounts.ts:224`（#0）：`select value from kv where key = ?`。

- placeholders：`src/agents/accounts.ts:314`（#2）：`select value from kv where key = ?`。

## 通过：翻译规则

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| conflict-qualify | 5 | 4 | 保留此范围和参数映射 |
| indexed-by | 21 | 8 | 保留此范围和参数映射 |
| is-parameter | 4 | 4 | 保留此范围和参数映射 |
| limit-negative | 2 | 2 | 保留此范围和参数映射 |
| on-conflict | 201 | 129 | 保留此范围和参数映射 |


- conflict-qualify：`src/agents/cloud-tools.ts:196`（#174）：`insert into cloud_tool_usage(run_id,calls,errors,last_error,at) values(?,0,1,?,?)     on conflict(run_id) do update set errors=errors+1,last_error=excluded.last_error,at=excluded.at`。

- conflict-qualify：`src/agents/cloud-tools.ts:215`（#175）：`insert into cloud_tool_usage(run_id,calls,at) values(?,1,?) on conflict(run_id)     do update set calls=calls+1,at=excluded.at`。

- indexed-by：`src/agents/credentials.ts:660`（#466）：`select * from credential_holds indexed by credential_check_due where check_day<? order by check_day limit 32`。

- indexed-by：`src/agents/outcome-review.ts:85`（#708）：`select run_id, at, chat_id, conversation_id, sweep_tries from reply_outcomes indexed by reply_outcomes_unswept where swept_at is null and at >= ? and at <= ? order by at`。

- is-parameter：`src/agents/code-ci.ts:145`（#228）：`select lineage from ci_watches where root_run_id is ? and repo = ? and branch = ? order by created_at desc limit 1`。

- is-parameter：`src/agents/review-sync.ts:145`（#1088）：`update review_findings set external=? where id=? and external is ?`。

- limit-negative：`src/agents/retry.ts:113`（#1052）：`select data from run_events where run_id = ? and type = 'tool-write' order by seq limit -1 offset ?`。

- limit-negative：`src/evals/cases.ts:656`（#3261）：`select id from eval_cases where added_by = 'assistant' and status in ('active', 'stale') and pinned = 0 and reference = '' and rubric = '[]'       order by created_at desc limit -1 offset ?`。

- on-conflict：`src/agents/accounts.ts:228`（#1）：`insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value`。

- on-conflict：`src/agents/accounts.ts:315`（#3）：`insert into kv(key,value) values(?,?) on conflict(key) do update set value=excluded.value`。

同一句可含多个规则/原因，分列条数不相加。逐条结果用 --json 导出。

## 通过：语义需复核

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| boolean-arithmetic | 1 | 1 | SQLite 布尔值是整数，PostgreSQL 是 boolean |
| char | 7 | 7 | Unicode 编码范围和非法码点需回归 |
| coalesce-types | 206 | 124 | 动态类型分支需具有共同类型；空字符串仍与 NULL 不同 |
| concat | 29 | 26 | 动态转换、二进制和 JSONB 的拼接语义需回归 |
| cross-join-on | 3 | 3 | 结果同内连接，SQLite CROSS JOIN 固定的优化顺序不保留 |
| datetime | 7 | 3 | UTC、精度、非法日期及数字时间输入要回归 |
| division | 3 | 3 | SQLite 按运行时类型选择整数除法；PostgreSQL 按列类型 |
| glob | 15 | 14 | text 匹配；数字转换、方括号和 Unicode 行为需回归 |
| group-concat | 1 | 1 | 无 ORDER BY 时顺序未约定，SQLite 动态转换和 DISTINCT 需核对 |
| insert-ignore | 49 | 36 | SQLite 还忽略 NOT NULL/CHECK 违规；PostgreSQL 只忽略唯一冲突 |
| insert-replace | 28 | 21 | SQLite 删除后重插；更新的外键、触发器、rowid 和省略列默认值要回归 |
| instr | 25 | 22 | 首版只支持 text；BLOB 和动态数字转换需回归 |
| is-value | 2 | 1 | SQLite 的动态比较与 PostgreSQL 固定类型需回归 |
| json | 24 | 20 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json-arrow | 2 | 1 | text 转 jsonb，JSON 标量的动态类型和路径要回归 |
| json_array | 2 | 2 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_array_length | 3 | 3 | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_each | 158 | 85 | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_extract | 445 | 202 | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_group_array | 4 | 4 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_patch | 8 | 7 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_remove | 7 | 6 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_set | 29 | 24 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_type | 12 | 11 | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| julianday | 2 | 2 | UTC、精度、非法日期及数字时间输入要回归 |
| rowid | 64 | 40 | 现有游标需迁入原 rowid；删除重插与整数主键别名要回归 |
| scalar-minmax | 13 | 10 | SQLite 任一 NULL 返回 NULL；PostgreSQL 忽略 NULL，接入前必须恢复 NULL 传播 |
| strftime | 2 | 2 | UTC、精度、非法日期及数字时间输入要回归 |


- boolean-arithmetic：`src/auth/permissions.ts:109`（#1689）：`select (select count(*) from users where role = ?) + (select count(*) from space_members where role = ?) n`。

- char：`src/agents/jobs.ts:1467`（#645）：`select uri, length(text) - length(replace(text, char(10), '')) + 1 lines from sources where space_id = ? and deleted_at is null order by uri`。

- char：`src/agents/meeting-outcomes.ts:93`（#698）：`select length(text) - length(replace(text, char(10), '')) + 1 n from sources where id = ? and deleted_at is null`。

- coalesce-types：`src/agents/agent-work.ts:64`（#13）：`update runs set output=json_set(coalesce(output,'{}'),'$.agentWork',json(?))     where id in (select value from json_each(?))`。

- coalesce-types：`src/agents/agent-work.ts:115`（#14）：`select coalesce(json_extract(output,'$.turnContext.item.id'),json_extract(input,'$.itemId')) id from runs where id=?`。

- concat：`src/agents/command-learning.ts:283`（#400）：`select * from learned_command_troubles where substr(plugin, 1, length(?) + 1) = ? \|\| ':' and disabled=0 order by coalesce(last_hit_at, confirmed_at) desc limit 200`。

- concat：`src/agents/command-learning.ts:342`（#404）：`select * from learned_command_troubles where substr(plugin, 1, length(?) + 1) = ? \|\| ':' and disabled=0     and covered_at is null and proposal_id is null order by confirmed_at`。

- cross-join-on：`src/agents/progress.ts:114`（#874）：`select distinct e.run_id, json_extract(e.data,'$.text') text     from json_each(?) rounds cross join run_events e indexed by progress_code_takeovers on e.run_id=rounds.value     where e.type='status' `。

- cross-join-on：`src/core/message-origins.ts:105`（#2835）：`select count(*) n, max(m.created_at) at from json_each(?) i cross join messages m on m.id=i.value       where m.conversation_id=? and m.role='user'`。

- datetime：`src/channels/lark-actions.ts:447`（#1792）：`update card_interactions set status='done', handled_at=datetime('now'), handled_by=? where id=?`。

- datetime：`src/channels/lark-actions.ts:471`（#1794）：`update card_interactions set status='done', handled_at=datetime('now'), handled_by=? where id=?`。

- division：`src/flows/blocker-facts.ts:107`（#3299）：`with scoped as (select *, (sender_id in (select value from json_each(?)) or (?='owner' and sender_kind='owner'       and not exists(select 1 from identities i where i.channel like 'lark%' and i.extern`。

- division：`src/items/work-http.ts:189`（#4003）：`select cast((create_ms - ?) / 86400000 as integer) d, count(*) n from lark_messages where chat_id = ? and create_ms >= ? group by d`。

- glob：`src/agents/accounts.ts:993`（#5）：`select key,value from kv where key glob ?`。

- glob：`src/agents/inbox.ts:383`（#583）：`select key,value from kv where key glob 'recovered-reply:*' order by key`。

- group-concat：`src/agents/jobs.ts:1554`（#649）：`select c.page_id, group_concat(distinct s.uri) uris from page_cites c join sources s on s.id = c.source_id      join pages p on p.id = c.page_id where p.space_id = ? and (s.hash != c.hash or s.deleted`。

- insert-ignore：`src/agents/attachments.ts:32`（#115）：`insert or ignore into stored_file_uploads(name,user_id) values(?,?)`。

- insert-ignore：`src/agents/inbox.ts:377`（#582）：`insert or ignore into kv(key,value) values(?,?)`。

- insert-replace：`src/agents/agent-skills.ts:690`（#11）：`insert or replace into kv(key, value) values(?, ?)`。

- insert-replace：`src/agents/cloud-probe.ts:66`（#167）：`insert or replace into kv(key,value) values(?,?)`。

- instr：`src/agents/behavior-changes.ts:134`（#135）：`select 1 from messages where id=? and conversation_id=? and role='user' and instr(text, ?) > 0     and json_extract(meta,'$.speaker') is null and json_extract(meta,'$.asker') is null and json_extract(`。

- instr：`src/agents/own-run.ts:162`（#765）：`select id,name from rules indexed by rules_full_access       where instr(json(actions), '"fullAccess":true') > 0 order by id`。

- is-value：`src/agents/runs.ts:526`（#1172）：`select id, kind, started_at from runs where status = 'running' and json_extract(input,'$.boardDevice.mode') is not 'remote'`。

- is-value：`src/agents/runs.ts:559`（#1179）：`update runs set status = 'queued', started_at = null where status = 'running' and json_extract(input,'$.boardDevice.mode') is not 'remote'`。

- json：`src/agents/agent-work.ts:64`（#13）：`update runs set output=json_set(coalesce(output,'{}'),'$.agentWork',json(?))     where id in (select value from json_each(?))`。

- json：`src/agents/asks.ts:439`（#96）：`update asks set context=json_patch(context,json(?)) where id=?`。

- json-arrow：`src/core/message-origins.ts:67`（#2831）：`select meta -> '$.watchMaterialSpaces' saved from messages where id=?`。

- json-arrow：`src/core/message-origins.ts:78`（#2833）：`select coalesce(r.input ->> '$.messageIds[0]', r.input ->> '$.messageId') anchor     from runs r join conversations c on c.id=(r.input ->> '$.conversationId')     where r.id=? and r.kind='ask' and c.c`。

- json_array：`src/core/message-origins.ts:89`（#2834）：`select c.id conversation, c.space_id space, w.space_id watchSpace,             (c.parent_id is not null or coalesce(json_array_length(c.settings, '$.links'), 0) > 0) linked,             coalesce(json_`。

- json_array：`src/flows/blocker-facts.ts:107`（#3299）：`with scoped as (select *, (sender_id in (select value from json_each(?)) or (?='owner' and sender_kind='owner'       and not exists(select 1 from identities i where i.channel like 'lark%' and i.extern`。

- json_array_length：`src/core/message-origins.ts:89`（#2834）：`select c.id conversation, c.space_id space, w.space_id watchSpace,             (c.parent_id is not null or coalesce(json_array_length(c.settings, '$.links'), 0) > 0) linked,             coalesce(json_`。

- json_array_length：`src/flows/engine.ts:1523`（#3382）：`select id from runs where id in (select value from json_each(?)) and json_array_length(json_extract(input,'$.items')) > 1`。

- json_each：`src/agents/agent-work.ts:64`（#13）：`update runs set output=json_set(coalesce(output,'{}'),'$.agentWork',json(?))     where id in (select value from json_each(?))`。

- json_each：`src/agents/artifacts.ts:143`（#34）：`select id, entry, sha from run_artifacts where sha in (     select sha from run_artifacts where sha in (select sha from run_artifacts where id in (select value from json_each(?)))     group by sha hav`。

- json_extract：`src/agents/agent-work.ts:115`（#14）：`select coalesce(json_extract(output,'$.turnContext.item.id'),json_extract(input,'$.itemId')) id from runs where id=?`。

- json_extract：`src/agents/agent-work.ts:216`（#15）：`select output from runs where json_extract(output,'$.agentWork.workConversationId') = ? and json_extract(output,'$.agentWork.askRunId') = id order by created_at desc limit 1`。

- json_group_array：`src/agents/turn-focus.ts:22`（#1461）：`with recursive series(metric_id,dims) as (     select value, (select min(dims) from metric_points where metric_id=keys.value) from json_each(?) keys     union all select metric_id, (select min(p.dims)`。

- json_group_array：`src/core/shares.ts:318`（#3085）：`select *, (select json_group_array(json_extract(j.value, '$.label')) from json_each(shares.items) j) labels from shares where user_id = ? order by created_at desc limit ?`。

- json_patch：`src/agents/asks.ts:439`（#96）：`update asks set context=json_patch(context,json(?)) where id=?`。

- json_patch：`src/agents/auto-follow.ts:46`（#118）：`update long_tasks set state=json_patch(state,?) where id=?`。

- json_remove：`src/agents/asks.ts:221`（#72）：`update asks set context = json_remove(context, '$.held') where id = ? and status = 'pending' and json_extract(context, '$.held') is not null`。

- json_remove：`src/agents/asks.ts:247`（#77）：`update asks set context=json_remove(context,'$.supervisorTaskId','$.notificationOnly')     where status='pending' and json_extract(context,'$.supervisorTaskId')=? returning id`。

- json_set：`src/agents/agent-work.ts:64`（#13）：`update runs set output=json_set(coalesce(output,'{}'),'$.agentWork',json(?))     where id in (select value from json_each(?))`。

- json_set：`src/agents/code-chain.ts:75`（#198）：`update runs set output=json_set(coalesce(output,'{}'),'$.codeChain',json(?)) where id=?`。

- json_type：`src/agents/ai-policy.ts:206`（#27）：`select r.kind,     json_extract(e.data,'$.choice.class') classId,     json_extract(e.data,'$.choice.ai') pick,     coalesce(json_extract(e.data,'$.choice.picked'),json_extract(e.data,'$.choice.current`。

- json_type：`src/agents/behavior-changes.ts:551`（#139）：`select json_extract(context, ?) text, json_type(context, ?) had from asks where id = ?`。

- julianday：`src/agents/replay.ts:208`（#941）：`select (julianday(finished_at) - julianday(started_at)) * 86400000 ms from runs where kind = ? and status = 'done' and started_at is not null and finished_at > ?`。

- julianday：`src/core/health.ts:168`（#2760）：`select kind, (julianday(started_at) - julianday(max(created_at, coalesce(not_before, created_at)))) * 86400 wait from runs       where started_at >= ? and started_at < ?`。

- rowid：`src/agents/code-auto-follow.ts:59`（#182）：`select coalesce(json_extract(c.input,'$.continueFrom'),c.id) id       from runs r join runs c on c.id=case r.kind when 'code' then r.id when 'review' then json_extract(r.input,'$.codeRunId')         w`。

- rowid：`src/agents/code-ci.ts:51`（#225）：`select * from ci_watches where root_run_id = ? or (root_run_id is null and run_id = ?) order by created_at, rowid`。

- scalar-minmax：`src/agents/outcome-review.ts:432`（#745）：`update reply_tasks set title = ?, type_id = ?, topics = ?, outcome = ?, note = ?, last_at = max(last_at, ?), "by" = ?, run_id = ?, updated_at = ? where id = ?`。

- scalar-minmax：`src/agents/reply-outcomes.ts:107`（#1000）：`insert into reply_outcomes(run_id, at, channel, chat_id, conversation_id, message_id, due_at) values(?,?,?,?,?,?,?)      on conflict(run_id) do update set at = max(at, excluded.at), due_at = max(due_a`。

- strftime：`src/core/db.ts:653`（#2445）：`   update runs set status = 'cancelled', finished_at = coalesce(finished_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) where kind = 'agent-followup' and status in ('queued', 'running');   `。

- strftime：`src/flows/blocker-facts.ts:107`（#3299）：`with scoped as (select *, (sender_id in (select value from json_each(?)) or (?='owner' and sender_kind='owner'       and not exists(select 1 from identities i where i.channel like 'lark%' and i.extern`。

同一句可含多个规则/原因，分列条数不相加。逐条结果用 --json 导出。

## 翻译层拒绝

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| json-path | 8 | 3 | 补路径/参数类型契约和兼容函数；动态标量按用途决定，需差分回归 |
| replace-key | 1 | 1 | 先决定主键/唯一键和删除重插语义，再改翻译或源冲突写法 |
| sqlite-administration | 3 | 2 | 历史 DDL/文件管理保持单列，第 3 步导出正式基线 |
| sqlite-ddl | 11 | 1 | 历史 DDL/文件管理保持单列，第 3 步导出正式基线 |
| time-modifier | 2 | 2 | 加格式/修饰符规则及 UTC、精度回归 |


- json-path：`src/agents/long-tasks.ts:231`（#684）：`update long_tasks set supplements=json_insert(supplements,'$[#]',json_object('at',?,'text',?)),updated_at=? where id=?`。JSON 写路径只覆盖静态对象键和非负数组下标

- json-path：`src/agents/long-tasks.ts:288`（#689）：`update long_tasks set notes=json_insert(notes,'$[#]',json(?)), updated_at=?,       status=case when ?='done' then 'done' else status end where id=?`。JSON 写路径只覆盖静态对象键和非负数组下标

- replace-key：`src/agents/credential-confirm.ts:112`（#443）：`insert or replace into credential_run_grants       select ?,?,?,?,? where exists(select 1 from runs where id=? and status in ('running','queued'))`。REPLACE 需要显式列清单和唯一确定的主键/唯一键

- sqlite-administration：`src/core/db.ts:3150`（#2673）：`pragma journal_mode = wal; pragma foreign_keys = on; pragma busy_timeout = 5000;`。SQLite 文件/目录管理语句不翻译

- sqlite-administration：`src/core/db.ts:3151`（#2674）：`pragma user_version`。SQLite 文件/目录管理语句不翻译

- sqlite-ddl：`src/core/db.ts:612`（#2442）：`   create table memory_recalls (     id integer primary key autoincrement,     memory_id text not null,     run_id text,     agent_profile text,     agent_spec text,     used integer not null default `。历史 SQLite DDL 需由第 3 步正式表结构替代

- sqlite-ddl：`src/core/db.ts:658`（#2446）：`   create table rules (     id text primary key,     name text not null,     description text not null,     enabled integer not null default 0,     trigger text not null,     conditions text,     judg`。历史 SQLite DDL 需由第 3 步正式表结构替代

- time-modifier：`src/channels/listen.ts:353`（#2350）：`update situation_instances set quiet_until=case when ? is null then null else strftime('%Y-%m-%dT%H:%M:%fZ',       coalesce((select create_ms/1000.0 from lark_messages where chat_id=situation_instance`。strftime 的时间修饰符尚未覆盖：动态

- time-modifier：`src/situations/chat.ts:92`（#4640）：`update situation_instances set chat_id=?,quiet_until=case when ? is null then null else strftime('%Y-%m-%dT%H:%M:%fZ',     coalesce((select create_ms/1000.0 from lark_messages where chat_id=? and send`。strftime 的时间修饰符尚未覆盖：动态

同一句可含多个规则/原因，分列条数不相加。逐条结果用 --json 导出。

## PostgreSQL 报错

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| ambiguity | 48 | 26 | 明确命名、查询作用域和绑定参数的类型；JSON 写入的多态参数需调用者类型契约 |
| distinct-order | 1 | 1 | 改源语句：先按排序取代表行，再去重；PostgreSQL 要求 DISTINCT 的排序列在输出中 |
| grouping | 2 | 2 | 改源语句：补 GROUP BY 或把取任意行改成明确的排序/聚合 |
| incomplete-sql | 26 | 4 | 清单转发点只是 SET/WHERE 等静态片段；在动态生成完整语句后检查，不应修改这段有效的源片段 |
| join-without-condition | 2 | 1 | 加翻译规则：SQLite 省略 ON 的 JOIN 按 CROSS JOIN 输出；需按查询层级定位 |
| missing-column | 4 | 4 | SELECT 别名在 WHERE/HAVING 中不可见的改源语句，用子查询或复用表达式；历史列先核对结构版本 |
| missing-table | 6 | 4 | 核对最终结构与历史迁移顺序；缺失视图先修视图，临时表按运行阶段提供 |
| quoted-alias | 1 | 1 | 改源语句：字符串形式的列别名改用双引号标识符；词法层不改字符串字面量 |
| recursive-cte | 1 | 1 | 改源语句：把多个递归 UNION 分支收成一个递归项，保持去重和终止条件；之后核对 SQLite 的 + 去亲和性写法 |
| reserved-identifier | 2 | 1 | 加带引号的标识符规则，或在源语句把别名改为普通名称 |
| type-mismatch | 73 | 49 | 先定列类型与参数类型；JSON 数值和布尔算术按用途改源语句，避免全局隐式转换 |
| unsupported-preparation | 198 | 2 | PREPARE 只支持 DML；DDL/事务由独立脚本转换入口检查，不能按 DML 预编译 |
| update-conflict-mode | 1 | 1 | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |


- ambiguity：`src/agents/asks.ts:138`（#67）：`update asks set context = json_remove(json_set(coalesce(context,'{}'), '$.sentAt', ?), '$.deferredUntil') where id = ?`。PostgreSQL：`could not determine polymorphic type because input has type unknown`（42804）

- ambiguity：`src/agents/asks.ts:405`（#89）：`update asks set status = 'cancelled', answered_at = ?, context = json_set(coalesce(context, '{}'), '$.lapsed', ?, '$.lapsedAs', ?) where id = ? and status = 'pending'`。PostgreSQL：`could not determine polymorphic type because input has type unknown`（42804）

- distinct-order：`src/flows/delivery.ts:18`（#3336）：`select distinct run_id from item_events where item_id=? and kind='git-push' and at>? and at<=? order by id desc limit 8`。PostgreSQL：`for SELECT DISTINCT, ORDER BY expressions must appear in select list`（42P10）

- grouping：`src/agents/ui-pages.ts:27`（#1469）：`select user_id, max(version) version from ui_pages where id = ?`。PostgreSQL：`column "ui_pages.user_id" must appear in the GROUP BY clause or be used in an aggregate function`（42803）

- grouping：`src/insights/learning-digest.ts:109`（#3626）：`select w.space_id, w.slug, not exists (select 1 from page_writes e where e.space_id = w.space_id and e.slug = w.slug and e.at < ?) first, p.title        from page_writes w left join pages p on p.id = `。PostgreSQL：`column "p.title" must appear in the GROUP BY clause or be used in an aggregate function`（42803）

- incomplete-sql：`src/agents/session-cleanup.ts:97`（#1213）：`ready = 1`。PostgreSQL：`syntax error at or near "ready"`（42601）

- incomplete-sql：`src/agents/session-cleanup.ts:169`（#1217）：`app_id = ?`。PostgreSQL：`syntax error at or near "app_id"`（42601）

- join-without-condition：`src/agents/sessions.ts:296`（#1255）：`select 1 from runs r join json_each(coalesce(json_extract(r.input,'$.messageIds'),json_array(json_extract(r.input,'$.messageId')))) j       join messages u on u.id=j.value where r.id=? and u.conversat`。PostgreSQL：`syntax error at or near "where"`（42601）

- join-without-condition：`src/agents/sessions.ts:303`（#1256）：`select u.id,u.role,u.text,u.created_at createdAt,u.meta rawMeta,a.id replyId     from json_each(?) replies join messages a on a.id=replies.value join runs f on f.id=a.run_id     join json_each(a.meta,`。PostgreSQL：`syntax error at or near "where"`（42601）

- missing-column：`src/agents/code-check-state.ts:16`（#223）：`select json_extract(output, '$.repositoryCheckEvidence') as evidence from runs     where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?) and evidence is not null order by rowid`。PostgreSQL：`column "evidence" does not exist`（42703）

- missing-column：`src/agents/drift.ts:12`（#501）：`select (julianday(json_extract(origin,'$.finishedAt'))-julianday(json_extract(origin,'$.startedAt')))*86400000 ms     from code_tasks where work_id=? and state='done' and id!=? and ms>0 order by ms`。PostgreSQL：`column "ms" does not exist`（42703）

- missing-table：`src/core/db.ts:3154`（#2675）：`select 1 from sqlite_schema where type='table' and name='stored_file_refs'`。PostgreSQL：`relation "sqlite_schema" does not exist`（42P01）

- missing-table：`src/core/db.ts:3160`（#2676）：`select 1 from sqlite_schema where type='table' and name='owner_choices'`。PostgreSQL：`relation "sqlite_schema" does not exist`（42P01）

- quoted-alias：`src/plugins/notifier.ts:46`（#4250）：`select json_extract(context,'$.expiresAt') at, json_extract(context,'$.operationGrant.expiresAt') as 'grant' from asks where id=?`。PostgreSQL：`syntax error at or near "'grant'"`（42601）

- recursive-cte：`src/agents/front-desk.ts:99`（#534）：`with recursive tree(id) as (     values(?) union select r.id from tree join runs r on r.parent_id=tree.id     union select r.id from tree cross join runs r indexed by runs_continue_from on json_extrac`。PostgreSQL：`recursive reference to query "tree" must not appear within its non-recursive term`（42P19）

- reserved-identifier：`src/wiki/corrections.ts:27`（#5207）：`select wrong, right from page_corrections where space_id = ? order by at desc, rowid desc limit 20`。PostgreSQL：`syntax error at or near "from"`（42601）

- reserved-identifier：`src/wiki/corrections.ts:42`（#5209）：`insert into page_corrections(id,space_id,slug,wrong,right,"by",at,pipeline,updated_at) values(?,?,?,?,?,?,?,?,?)`。PostgreSQL：`syntax error at or near "right"`（42601）

- type-mismatch：`src/agents/asks.ts:338`（#80）：`select * from asks where run_id = ? and (kind = 'suggestion' or json_extract(context, '$.afterReply') = 1) and status = 'pending' and shown_at is null order by created_at`。PostgreSQL：`operator does not exist: text = integer`（42883）

- type-mismatch：`src/agents/behavior-changes.ts:622`（#145）：`delete from notifications where id=? and json_extract(context,'$.held')=1`。PostgreSQL：`operator does not exist: text = integer`（42883）

- unsupported-preparation：`src/core/db.ts:328`（#2428）：`   alter table code_refs add column qualifier text;   alter table code_refs add column bindings text;   alter table code_refs add column to_source_id text;   alter table code_refs add column to_qname `。PostgreSQL：`syntax error at or near "alter"`（42601）

- unsupported-preparation：`src/core/db.ts:341`（#2429）：`   alter table conversations add column status text not null default 'active';   alter table conversations add column parent_id text;   alter table conversations add column summary text not null defau`。PostgreSQL：`syntax error at or near "alter"`（42601）

- update-conflict-mode：`src/sources/duplicates.ts:123`（#4866）：`update or ignore item_materials set ref = ? where kind = 'source' and ref = ?`。PostgreSQL：`syntax error at or near "or"`（42601）

## 本轮范围外

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| 全文检索 | 16 | 7 | 后续按运行阶段/能力适配检查 |
| 动态拼接 | 569 | 198 | 后续按运行阶段/能力适配检查 |
| 触发器 | 11 | 1 | 后续按运行阶段/能力适配检查 |


- 全文检索：`src/core/db.ts:113`（#2427）：`   create table spaces (     id text primary key,     name text not null,     kind text not null default 'topic',      -- personal \| project \| repo \| learning \| topic（界面显示“通用”）     description text no`。

- 全文检索：`src/core/db.ts:1112`（#2480）：`create table req_nodes (     id text primary key,     space_id text not null,     parent_id text,     kind text not null,     seq integer not null default 0,     title text not null,     body text not`。

- 动态拼接：`src/agents/artifacts.ts:186`（#35）：`select coalesce(sum(size), 0) n from run_artifacts where run_id = ? and work_id is null`。

- 动态拼接：`src/agents/artifacts.ts:483`（#45）：`select id from run_artifacts where work_id = ?`。

- 触发器：`src/core/db.ts:1244`（#2486）：`alter table code_tasks add column sync_key text not null default '';    alter table code_tasks add column sync_updated_at text not null default '';    update code_tasks set sync_key = lower(hex(random`。

- 触发器：`src/core/db.ts:1374`（#2491）：`create table peer_shares (      user_id text not null,      space_id text not null,      mode text not null default 'query',        -- query \| sync      kinds text not null default '["wiki","memory","`。

## SQLite 专用（单独计数）

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| SQLite 文件专用模块 | 190 | 10 | 保留此范围和参数映射 |
| sqlite 专用入口 | 1 | 1 | 保留此范围和参数映射 |


- SQLite 文件专用模块：`src/auth/vault.ts:59`（#1730）：`pragma journal_mode = wal; pragma busy_timeout = 5000;     create table if not exists connections (       id text primary key,       user_id text not null,       provider text not null,       account_`。

- SQLite 文件专用模块：`src/auth/vault.ts:116`（#1731）：`select * from connections where user_id = ? and provider = ?`。

- sqlite 专用入口：`src/items/provider-schema.ts:8`（#3880）：`select 1 from sqlite_master where name='item_provider_links'`。

## 检查结构与第 3 步取舍

- INTEGER→bigint，REAL/FLOAT/DOUBLE→double precision，BLOB→bytea，NUMERIC→numeric，TEXT→text；JSON 文本列保持 text。
- 随机 16 字节的十六进制默认值检查时用去横线的 gen_random_uuid；格式相同、随机位数 122/128 不同，正式迁移需决定。
- 主键、NOT NULL、默认值、CHECK 和外键来自最终结构；SQLite 文本主键允许 NULL 与 PostgreSQL 的差别需迁移前审计。
- 普通表隐含 rowid→同名 bigint identity；INTEGER PRIMARY KEY 的 rowid 读别名由翻译层改写，WITHOUT ROWID 不补列。
- 索引使用最终 sqlite_schema 定义，表达式/条件索引和视图走翻译；安装失败逐项保留，绝不补占位视图掩盖缺失。
- 虚拟表只建列名占位（含 rowid），影子表不建；触发器不装。所有引用虚拟表的执行点归全文检索。

读取 228 个表（虚拟占位 4 个），最终触发器 80 个。结构对象 676 个，安装成功 675 个。

| 安装问题 | 对象 | 处理办法 |
| --- | --- | --- |
| operator does not exist: text = integer LINE 2: ...nd omem_compat.json_extract(control,'$.reported') is distinc...                                                              ^ HINT:  No operator matches the given name and argument types. You might need to add explicit type casts. LOCATION:  op_error, parse_oper.c:647 | index：flow_runner_deadlines | 先定列类型与参数类型；JSON 数值和布尔算术按用途改源语句，避免全局隐式转换 |

JSONB 对照实验：将有 '{}' / '[]' 默认值的 130 个 text 列改为 jsonb（只覆盖这些明确 JSON 列）。原 text 结构通过 4265，jsonb 通过 4218；新增通过 0，减少通过 47，结构安装错误 2。其他无默认值的 JSON 列仍需第 3 步清点。兼容读函数提供 text/jsonb 边界重载；这份对照保持翻译器不变，用于揭示类型边界，不能外推到完整 JSONB 适配后的收益。

| JSONB 对照中减少通过的原因 | 条数 | 处理办法 |
| --- | ---: | --- |
| invalid-cast | 1 | 默认值/常量无法转目标类型；先决定正式列类型再改源值 |
| missing-function | 6 | 有固定契约的加兼容函数/翻译规则；动态类型和多态参数先明确类型 |
| type-mismatch | 40 | 先定列类型与参数类型；JSON 数值和布尔算术按用途改源语句，避免全局隐式转换 |

| JSONB 结构安装问题 | 对象 |
| --- | --- |
| operator does not exist: text = integer | index：flow_runner_deadlines |
| function omem_compat.instr(jsonb, unknown) does not exist | index：spaces_with_skills |

## 规则与兼容函数的选择

| 规则 | 匹配 | 做法 | 语义注意 |
| --- | --- | --- | --- |
| parameters | ? / ?N / :name / @name / $name | $N，按 SQLite 槽位映射为连续位置 | 固定语法映射 |
| insert-ignore | insert or ignore | insert … on conflict do nothing | SQLite 还忽略 NOT NULL/CHECK 违规；PostgreSQL 只忽略唯一冲突 |
| insert-replace | insert or replace | 依元数据生成 on conflict … do update | SQLite 删除后重插；更新的外键、触发器、rowid 和省略列默认值要回归 |
| on-conflict | on conflict | 保留标准语法；无目标的 DO UPDATE 拒绝 | 固定语法映射 |
| conflict-qualify | DO UPDATE 中未限定的旧列 | 用目标表限定 RHS 列名 | 固定语法映射 |
| is-value | is [not] 数值/字符串 | is [not] distinct from 值 | SQLite 的动态比较与 PostgreSQL 固定类型需回归 |
| scalar-minmax | min/max 两个以上参数 | least/greatest | SQLite 任一 NULL 返回 NULL；PostgreSQL 忽略 NULL，接入前必须恢复 NULL 传播 |
| char | char(n) | chr(n) | Unicode 编码范围和非法码点需回归 |
| cross-join-on | CROSS JOIN … ON | JOIN … ON | 结果同内连接，SQLite CROSS JOIN 固定的优化顺序不保留 |
| ifnull | ifnull(a,b) | coalesce(a,b) | PostgreSQL 要求两个分支具有共同类型 |
| instr | instr(a,b) | omem_compat.instr(a,b) | 首版只支持 text；BLOB 和动态数字转换需回归 |
| group-concat | group_concat(x[,sep]) | string_agg(x::text, sep) | 无 ORDER BY 时顺序未约定，SQLite 动态转换和 DISTINCT 需核对 |
| glob | a [not] glob b | [not] omem_compat.glob(b,a) | text 匹配；数字转换、方括号和 Unicode 行为需回归 |
| nocase | x collate nocase | lower(x collate "C") | SQLite NOCASE 只折叠 ASCII；需核对排序、索引与 Unicode |
| indexed-by | indexed by name | 移除 SQLite 索引提示 | 固定语法映射 |
| is-parameter | is [not] 参数 | is [not] distinct from 参数 | 固定语法映射 |
| strftime | strftime(…) | PostgreSQL 时间表达式；只支持列值、now 和已知字面量修饰符 | UTC、精度、非法日期及数字时间输入要回归 |
| julianday | julianday(…) | PostgreSQL 时间表达式；只支持列值、now 和已知字面量修饰符 | UTC、精度、非法日期及数字时间输入要回归 |
| unixepoch | unixepoch(…) | PostgreSQL 时间表达式；只支持列值、now 和已知字面量修饰符 | UTC、精度、非法日期及数字时间输入要回归 |
| datetime | datetime(…) | PostgreSQL 时间表达式；只支持列值、now 和已知字面量修饰符 | UTC、精度、非法日期及数字时间输入要回归 |
| date | date(…) | PostgreSQL 时间表达式；只支持列值、now 和已知字面量修饰符 | UTC、精度、非法日期及数字时间输入要回归 |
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
| boolean-arithmetic | 布尔表达式参与 + / SUM | 保留，交给 PostgreSQL 诊断 | SQLite 布尔值是整数，PostgreSQL 是 boolean |
| division | a / b | 保留 | SQLite 按运行时类型选择整数除法；PostgreSQL 按列类型 |
| concat | a \|\| b | 保留 | 动态转换、二进制和 JSONB 的拼接语义需回归 |
| coalesce-types | coalesce | 保留 | 动态类型分支需具有共同类型；空字符串仍与 NULL 不同 |

兼容函数见 src/core/sql-dialect/compat.sql。instr 和 glob 用函数统一匹配算法；json_path/json_scalar/json_kind 支撑 JSON 读边界，json_extract/json_each/json_type/json_valid/json_array_length 用函数处理运行时 JSON 类型和对象/数组形状。json_patch 递归实现 RFC 7396，json_insert 保留已有路径。其他 JSON 写入、构造、聚合和时间用原生表达式。函数没有试图向 PostgreSQL 引入全局动态类型。

## 下一轮

先定 bigint、JSON text/jsonb、rowid 迁入、唯一键和视图的正式结构，再处理类型报错与需要改源语句的聚合/布尔算术。兼容函数首版的动态标量、嵌套 JSON 写入、JSON 子类型、GLOB 和时间输入须做 SQLite/PostgreSQL 同数据差分回归。之后才能把翻译点接进 stmt 和 exec。

MySQL 方言工作仍预计一到两周；本次 PostgreSQL 编译率不能套用到 MySQL。时间预算先覆盖表结构决定和差分回归，再估接驱动的时间。

MySQL 另需占位符、NULL 安全比较、JSON_TABLE、写入冲突和 RETURNING 适配；条件/表达式索引先定生成列方案。同步驱动并不会解决本次暴露的类型与语义差异。动态语句应记录真实生成骨架及参数类型，按输入组合跑，而非把插值当作固定 SQL。
