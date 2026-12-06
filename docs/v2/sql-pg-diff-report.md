# PostgreSQL 第五轮读写差分判定

2026-12-06，PostgreSQL 16.16。离线翻译与参考回放继续独立于服务执行路径。原报告保留的计数在下表对照；本轮按不同SQL复录、定位根因与复验。驱动和SQLite检索/触发器运行路径不在本轮接入。

## 第四轮与第五轮对照

| 口径 | 第四轮 | 第五轮 |
| --- | ---: | ---: |
| 测试文件/段 | 17/216 | 20/258 |
| 终态读调用（范围内） | 19519 | 26703 |
| 终态读：一样 | 18895 | 25535 |
| 终态读：类型表示不同 | 597 | 1165 |
| 终态读：已知且不影响 | 0 | 3 |
| 终态读：不同 | 3 | 0 |
| 终态读：PG错误 | 24 | 0 |
| 终态读：范围外 | 314 | 424 |
| 写DML：一样 | 3771 | 5747 |
| 写DML：类型表示不同 | 0 | 0 |
| 写DML：已知且不影响 | 0 | 132 |
| 写DML：不同 | 177 | 83 |
| 写DML：PG错误 | 7 | 0 |
| 写DML：范围外 | 1002 | 455 |

初次修改前复录的前四批成功，末批因假ACP socket路径过长失败；已缩短临时目录嵌套。可直接对照的四批、按表传播同一录制的恢复量和全部六批分别列出，不把失败批合进统计。原四轮逐调用绑定记录按要求已删除，292/53/6等旧总量保留作历史口径；逐SQL根因通过本轮同模块重录核对。旧46次“约束类别不同”来自PG recursive-cte/type-mismatch及其25P02后继，SQLite并未触发约束；原分类把单边执行错误也放进这一栏，不能按46次真实约束冲突解读。

## 按表传播的范围

| 样本 | 调用总数 | 范围内 | 范围外 |
| --- | ---: | ---: | ---: |
| 修改前四批 | 25591 | 21383 | 4208 |
| 修改后相同四批 | 25591 | 23129 | 2462 |
| 全部六批 | 37368 | 33781 | 3587 |

同一份最终录制中，旧整段规则会额外排除 6317 次当前范围内调用。传播含触发器目标、外键CASCADE/SET NULL/SET DEFAULT和依赖视图。SQLite侧仍执行范围外写，只有被污染的表继续列范围外。

## 清理入口的目录等价

`src/core/spaces.ts:278` 的spaceContent枚举表后筛选space_id，并跳过SPACE_BOOKKEEPING，只统计目标空间内容。deleteSpace在内容非空时拒绝删除，并不按清单逐表删数据。SQLite多的21张内部/FTS影子表没有space_id，过滤后结果相同。

PostgreSQL等价目录查询只列当前schema的普通表与分区表，随后沿用space_id和账务表过滤：

```sql
select c.relname as name from pg_class c
join pg_namespace n on n.oid=c.relnamespace
where n.nspname=current_schema() and c.relkind in ('r','p');
```

适配在catalogue/table_info边界提供此目录，全文索引由TextIndex管理。差分只允许这21张内部表的既定差异，缺普通表仍失败。

## 各比较阶段

| 阶段 | 一样 | 类型 | 已知不影响 | 不同 | PG错误 | 范围外 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| call | 31679 | 1162 | 136 | 804 | 0 | 3587 |
| table | 4907 | 0 | 21 | 16 | 0 | 36 |
| sequence | 4844 | 0 | 100 | 0 | 0 | 36 |

## 编译与根错误复验

第四轮24次读错误对应5条SQL：src/agents/supervisor.ts:161、:170、:184（三条related递归，合计22次）；src/agents/profile-jobs.ts:76（布尔/整数COALESCE，1次）；src/core/run-trigger.ts:109（wake数值AND，1次）。五条各自在下面判定表列出当前复验。

第三轮38条动态编译缺口均已收敛：UPDATE OR IGNORE 22表、类型5、递归LIMIT 4种、多递归3、整数条件2、别名1、IS NOT子查询1。逐表PREPARE与各类别原因在 sql-pg-report.md 第五轮节；新增模块首轮50条失败SQL复编译50/50通过。

## 逐条SQL判定表

每行是一条不同SQL；动态条件不同的用SQL指纹区分。复验列计最终六批的全部阶段，同一SQL可在不同参数下有几类结果。触发器依赖归为源SQLite行为，方案见 sql-triggers-fts-plan.md。

| 指纹/位置与语句 | 现象/根因 | 处理类别 | 具体处理 | 复验 |
| --- | --- | --- | --- | --- |
| 7cc8b4bb src/agents/accounts.ts:230 · `insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value` | 旧通道把冲突目标行号当返回行号，SQLite返回此前实际插入的连接历史 | 驱动边界 | 按实际插入分支维护连接历史；忽略或更新分支保持历史，复验本句不再返回冲突目标 | 一样20 |
| c1d72466 src/agents/asks.ts:142 · `select * from asks where id = ?` | asks返回的sync_key,sync_updated_at由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁asks对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样64、不同64 |
| c9a79c1c src/agents/asks.ts:158 · `select * from asks where json_extract(context, '$.notificationOnly') is not 1 and status = ? and conversation_id = ? order by created_at desc limit 50` | asks返回的sync_key,sync_updated_at由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁asks对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样5、不同5 |
| 99bb3c9c src/agents/asks.ts:158 · `select * from asks where json_extract(context, '$.notificationOnly') is not 1 order by created_at desc limit 50` | asks返回的sync_key,sync_updated_at由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁asks对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样5、不同3 |
| 9f895d63 src/agents/asks.ts:186 · `insert into asks(id,run_id,conversation_id,user_id,kind,question,options,allow_text,tool,args,context,ui,status,consumed,created_at) values(?,?,?,?,?,?,?,?,?,?,?,?,'pending',0,?)` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，asks保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样22 |
| 0fe63f29 src/agents/asks.ts:258 · `update asks set shown_at = coalesce(shown_at, ?) where id = ?` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，asks保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样20 |
| 52683744 src/agents/asks.ts:387 · `select * from asks where id = ? and status = 'pending'` | asks返回的sync_key,sync_updated_at由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁asks对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样7、不同7 |
| d272abf9 src/agents/asks.ts:282、src/agents/asks.ts:425 · `select channel from conversations where id = ?` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，conversations保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样22 |
| b77cb133 src/agents/asks.ts:558 · `update asks set status = 'answered', answer = ?, value = ?, choice = ?, approved = ?, answered_at = ?, answered_by = ?, consumed = ?, result = coalesce(?, result) where id = ? and status = 'pending'` | 前序递归错误后COMMIT回滚了asks插入，之后UPDATE找不到行 | 翻译/兼容修复 | 递归修复和真实事务标签后相同影响行；未改这两条UPDATE | 一样5 |
| 73b5d255 src/agents/asks.ts:588 · `update asks set consumed = 1 where id = ?` | 前序递归错误后COMMIT回滚了asks插入，之后UPDATE找不到行 | 翻译/兼容修复 | 递归修复和真实事务标签后相同影响行；未改这两条UPDATE | 一样3 |
| ec0b3c4e src/agents/code-tasks.ts:238 · `select * from code_tasks where work_id = ? order by seq` | code_tasks返回的sync_key,sync_updated_at由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁code_tasks对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样59、不同33 |
| f75f084a src/agents/code-tasks.ts:241、src/agents/code-tasks.ts:472 · `select * from code_tasks where work_id = ? and seq = ?` | code_tasks返回的sync_key,sync_updated_at由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁code_tasks对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样113、不同113 |
| 6e50ec1f src/agents/credential-registry.ts:143 · `insert into credential_kinds(kind,plugin,declaration) values(?,?,?) on conflict(kind) do update set declaration=excluded.declaration` | 旧通道把冲突目标行号当返回行号，SQLite返回此前实际插入的连接历史 | 驱动边界 | 按实际插入分支维护连接历史；忽略或更新分支保持历史，复验本句不再返回冲突目标 | 一样46 |
| 62ee1f96 src/agents/credential-registry.ts:146 · `insert into credential_holds(user_id,kind,sharing) values(?,?,?) on conflict(user_id,kind) do update set check_day=''` | 应用不读该次 run 的插入行号 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样45、已知且不影响1 |
| 3b192a04 src/agents/credentials.ts:688 · `insert into credential_onboarding(user_id,notified_at) values(?,?) on conflict(user_id) do nothing` | 应用不读该次 run 的插入行号 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样3、已知且不影响1 |
| f30a3f00 src/agents/credentials.ts:95 · `insert into credential_holds(user_id,kind,state,account_name,expires_at,refresh_at,check_day,checked_at,sharing,notified,last_used … .error,provision=excluded.provision,supplied_backends=excluded.supplied_backends` | 应用不读该次 run 的插入行号 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样168、已知且不影响27 |
| 10cb66df src/agents/drift.ts:12 · `select (julianday(json_extract(origin,'$.finishedAt'))-julianday(json_extract(origin,'$.startedAt')))*86400000 ms from code_tasks  … ishedAt'))-julianday(json_extract(origin,'$.startedAt')))*86400000>0 order by ms` | SQLite毫秒整数转double的儒略日与原PG numeric运算精度不同，误差约0.033ms | 翻译/兼容修复 | 按毫秒整数加儒略日偏移后转double再除；耗时120/240/360秒及毫秒边界严格回归 | 一样2 |
| c33a94a4 src/agents/home.ts:141 · `insert into kv(key, value) values(?, ?) on conflict(key) do nothing` | 应用不读该次 run 的插入行号 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样8、已知且不影响3 |
| acc688ec src/agents/long-tasks.ts:283 · `select 1 from runs where id=? and json_type(output,'$.supervisorReport') is not null` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，runs保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样18 |
| 291f5c44 src/agents/long-tasks.ts:288 · `update long_tasks set notes=json_insert(notes,'$[#]',json(?)), updated_at=?, status=case when ?='done' then 'done' else status end where id=?` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，long_tasks保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样9 |
| a86f032b src/agents/long-tasks.ts:80 · `select source_kind sourceKind, source_id sourceId, source_generation sourceGeneration, id, space_id spaceId, user_id userId, threa … ns, notes, created_at createdAt, updated_at updatedAt from long_tasks where id=?` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，long_tasks保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样682 |
| 8f371670 src/agents/person-sessions.ts:86 · `insert into conversation_sessions(conversation_id,person,session_key,agent_session,cwd,turns,state,last_used_at) values(?,?,?,?,?, … s = excluded.turns, state = excluded.state, last_used_at = excluded.last_used_at` | 旧通道把冲突目标行号当返回行号，SQLite返回此前实际插入的连接历史 | 驱动边界 | 按实际插入分支维护连接历史；忽略或更新分支保持历史，复验本句不再返回冲突目标 | 一样6 |
| 5214d1e3 src/agents/profile-jobs.ts:76 · `select id, kind, status, title, error, created_at, finished_at, input, output, lane, quiet from runs where kind = 'ask' and create … ve' and f.removed_at is null and f.on_bot = 1) > 0 desc, created_at desc limit ?` | COALESCE的IN布尔分支与整数0类型不一致 | 翻译/兼容修复 | 布尔分支转integer，保留NULL；PG回归通过 | 一样2 |
| e07d9698 src/agents/proposals.ts:46 · `insert into profile_proposals(id, target, kind, title, body, reason, status, run_id, created_at) values(?,?,?,?,?,?,'pending',?,?) … _id = excluded.run_id, created_at = excluded.created_at, expiry_notice_at = null` | 应用不读该次 run 的插入行号 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样2、已知且不影响2 |
| 752f2706 src/agents/reply-outcomes.ts:107 · `insert into reply_outcomes(run_id, at, channel, chat_id, conversation_id, message_id, due_at) values(?,?,?,?,?,?,?) on conflict(ru … ion_id, conversation_id), message_id = coalesce(excluded.message_id, message_id)` | 应用不读该次 run 的插入行号 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样24、已知且不影响2 |
| f10efe1b src/agents/review.ts:492 · `select * from reviews where code_run_id in (?) order by round, created_at` | reviews返回的sync_key,sync_updated_at由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁reviews对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样42、不同14 |
| a2296702 src/agents/review.ts:492 · `select * from reviews where code_run_id in (?,?) order by round, created_at` | reviews返回的sync_key,sync_updated_at由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁reviews对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样3、不同3 |
| 9df254ab src/agents/review.ts:494 · `select f.*, t.seq as task_seq from review_findings f left join code_tasks t on t.id = f.task_id where f.review_id in (?) order by f.id` | review_findings返回的sync_key,sync_updated_at由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁review_findings对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样16、不同2 |
| 10bc22df src/agents/review.ts:494 · `select f.*, t.seq as task_seq from review_findings f left join code_tasks t on t.id = f.task_id where f.review_id in (?,?) order by f.id` | review_findings返回的sync_key,sync_updated_at由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁review_findings对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样15、不同1 |
| 530cee62 src/agents/runs.ts:198 · `select * from runs where id = ?` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，runs保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样2132 |
| d53ea4b6 src/agents/runs.ts:319 · `update runs set output = ? where id = ?` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，runs保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样116 |
| 31cc14b1 src/agents/supervisor-report.ts:19 · `select d.id, d.title, json_extract(a.context,'$.rootId') root from asks a join designs d on d.id=json_extract(a.context,'$.designI … ? and json_extract(a.context,'$.handler')='design-confirm' order by a.created_at` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，asks保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样140 |
| 92e32684 src/agents/supervisor-report.ts:30 · `select id, run_id, question from asks where status='pending' and user_id=? and json_extract(context,'$.handler')='review-done' order by created_at` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，asks保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样158 |
| ab783476 src/agents/supervisor.ts:161 · `with recursive task as (select id,source_kind,source_id,status,created_at from long_tasks where id=?), related(id) as ( select id  … ere r.kind in ('agent','code','review','supervise') and r.started_at is not null` | related的多个种子与两个递归UNION项未分组，PG把递归引用放进了非递归项 | 翻译/兼容修复 | recursive.ts 分组种子并经单次递归引用查多边；分别复验本投影 | 一样110 |
| 8422267e src/agents/supervisor.ts:170 · `with recursive task as (select id,source_kind,source_id,status,created_at from long_tasks where id=?), related(id) as ( select id  … e(data,'$.input')='integer' and json_type(data,'$.output')='integer') group by 1` | related的多个种子与两个递归UNION项未分组，PG把递归引用放进了非递归项 | 翻译/兼容修复 | recursive.ts 分组种子并经单次递归引用查多边；分别复验本投影 | 一样44 |
| 98d87287 src/agents/supervisor.ts:184 · `with recursive task as (select id,source_kind,source_id,status,created_at from long_tasks where id=?), related(id) as ( select id  …  lastProgress, coalesce((select updated_at from study),'') flowChange from items` | 多种子、多递归边的结合方式不符合PG；JSON算术还需数值通道 | 翻译/兼容修复 | 分组种子、LATERAL边、json_numeric算术；完整复编译通过 | 一样118 |
| ac8fee17 src/agents/supervisor.ts:47 · `select state from long_tasks where id=?` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，long_tasks保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样627、范围外1 |
| a55ecd24 src/agents/supervisor.ts:52 · `update long_tasks set state=json_patch(state,?), updated_at=? where id=?` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，long_tasks保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样92 |
| bafd0f42 src/auth/capabilities.ts:83 · `select role, kind, status='active' and disabled_at is null active from users where id=?` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，users保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样4、类型表示不同1094 |
| 2a62faa0 src/auth/capabilities.ts:94 · `select capability,scope_kind,scope_id,effect from member_capability_overrides where user_id=? and revoked=0` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，member_capability_overrides保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1046 |
| 94dc09f8 src/auth/capabilities.ts:95 · `select id,kind,owner_id,parent_id,json_extract(settings,'$.mirror') is not null mirror from spaces where id=?` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，spaces保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 类型表示不同488 |
| fdf04ef5 src/auth/capabilities.ts:97 · `select space_id,role from space_members where user_id=?` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，space_members保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1002 |
| b9efdd75 src/auth/permissions.ts:118 · `select id, role, status, disabled_at from users where id = ?` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，users保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样2992 |
| 677dbb09 src/auth/permissions.ts:133 · `select json_extract(settings, '$.mirror') m from spaces where id = ?` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，spaces保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样332 |
| 5abb8673 src/auth/permissions.ts:72 · `select * from roles order by created_at` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，roles保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1046 |
| 795c9bb2 src/channels/lark-feedback.ts:36 · `insert into lark_sent(message_id, chat_id, run_id, conversation_id, purpose, bot, at) values(?,?,?,?,?,?,?) on conflict(message_id … excluded.conversation_id, lark_sent.conversation_id), purpose = excluded.purpose` | 应用不读该次 run 的插入行号 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样10、已知且不影响13 |
| 7c4912e9 src/channels/lark-messages.ts:254 · `insert into lark_messages(message_id,chat_id,thread_id,parent_id,sender_id,sender_name,sender_kind,msg_type,content,create_ms,sour … ges.raw_content), position = coalesce(excluded.position, lark_messages.position)` | 应用不读该次 run 的插入行号 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样18、已知且不影响9 |
| 62b0a879 src/channels/lark-messages.ts:292 · `insert into lark_message_lines(source_id,message_id,line) values(?,?,?) on conflict(source_id,message_id) do update set line = excluded.line` | 应用不读该次 run 的插入行号 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样18、已知且不影响9 |
| ed49df6f src/channels/listen.ts:339 · `insert into listen_contexts(id,kind,name,chats,item_id,spec,space_id,conversation_id,settings,status,expires_at,created_at,updated … luded.status, expires_at = excluded.expires_at, updated_at = excluded.updated_at` | 旧通道把冲突目标行号当返回行号，SQLite返回此前实际插入的连接历史 | 驱动边界 | 按实际插入分支维护连接历史；忽略或更新分支保持历史，复验本句不再返回冲突目标 | 一样28 |
| e61a1f0f src/core/pull-data.ts:232 · `select name from sqlite_master where type = 'trigger' and name glob '*_sync_*'` | 该句删除临时同步副本里的同步触发器；PG基线当前没有触发器 | 源SQLite行为 | SQLite文件同步专用；PG初始化设计用禁用/恢复触发器，不按名字复放 | 一样1、不同1 |
| 0bc79867 src/core/run-trigger.ts:109 · `select case when trigger_by = 'user:owner' then trigger_by else 'name:' \|\| coalesce(json_extract(trigger, '$.by.name'), trigger_by … tract(input, '$.wake'), 0)) and coalesce(user_id, 'owner') = ? group by key, via` | FIRST_HAND的AND右侧wake标志为numeric，PG只接受boolean | 翻译/兼容修复 | 整数条件边界转非零判断；保留NULL与布尔wake标记；真实回放复验 | 一样2 |
| 9803d7da src/core/spaces.ts:278 · `select name from sqlite_master where type = 'table'` | spaceContent 逐表检查 space_id；这21张 FTS/影子/内部表没有该列，不进入内容统计 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 已知且不影响6 |
| 4069618c src/core/users.ts:129 · `insert into space_members(space_id,user_id,role) values(?,?,?) on conflict(space_id,user_id) do update set role = excluded.role` | 旧通道把冲突目标行号当返回行号，SQLite返回此前实际插入的连接历史 | 驱动边界 | 按实际插入分支维护连接历史；忽略或更新分支保持历史，复验本句不再返回冲突目标 | 一样105 |
| cee5e17a src/flows/follow-findings.ts:47 · `insert into item_follow_cursors(item_id,source_id,started_at,line,source_updated_at,seen,updated_at) values(?,?,?,0,?,'',?) on conflict(item_id,source_id) do nothing` | 应用不读该次 run 的插入行号 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样26、已知且不影响1 |
| b3f03691 src/flows/signals.ts:129、src/flows/signals.ts:135 · `insert or replace into kv(key,value) values(?,?)` | 应用不读该次 run 的插入行号 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样49、已知且不影响2 |
| 7b732ffe src/flows/store.ts:101 · `insert into item_stages(item_id,stage_id,state,attempt,entered_at,done_at,"by",waiting_on,evidence,note,ask_id,since,control,updat … nce,control=excluded.control,updated_at=excluded.updated_at,round=excluded.round` | 应用不读该次 run 的插入行号 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样134、已知且不影响2 |
| cdbb7e79 src/flows/store.ts:76 · `select * from item_stage_log where item_id = ? order by id desc limit ?` | 本表sync_key是随机默认值，两库分别生成；排序id一致 | 源SQLite行为 | 设计按32位格式、唯一性与引用关系验证；字面值仍different，单列易变 | 一样37、不同37 |
| e1872418 src/items/materials.ts:131 · `insert into item_materials(item_id, kind, ref, label, meta, added_by, created_at) values(?,?,?,?,?,?,?) on conflict(item_id, kind, …  case when excluded.added_by='user' then 'user' else item_materials.added_by end` | 应用不读该次 run 的插入行号 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样27、已知且不影响1 |
| c470976d src/items/materials.ts:141 · `select * from item_materials where item_id = ? and kind = ? and ref = ?` | PG冲突消耗序列导致材料id不同，部分调用同时缺sync触发器字段 | 应用依赖待定 | src/items/materials.ts:141按自然键取回id，后续按id删除/更新；生成id用身份映射或独立业务夹具，sync字段另迁同步组 | 一样28、不同28 |
| 0155cda9 src/items/materials.ts:44 · `select * from item_materials where item_id = ? order by kind, id` | item_materials返回的sync_key,sync_updated_at由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁item_materials对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样1、不同1 |
| 5b50cef0 src/items/pending.ts:47 · `with recursive scope as (select value from json_each(?)) select a.*, i.id itemId, coalesce(json_extract(a.context,'$.deadline'),js … ired')) and 1 and 1 and 1 and 1 and 1 order by a.created_at desc, a.id limit 100` | json_each返回的sync_key,sync_updated_at由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁json_each对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样7、不同1 |
| 9d3bb6d3 src/items/store.ts:132 · `select * from item_events where item_id = ? order by id` | item_events返回的sync_key,sync_updated_at由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁item_events对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样2、不同2 |
| fd33ec27 src/items/store.ts:140 · `insert into item_events(item_id,at,kind,text,source_refs,actor,run_id) values(?,?,?,?,?,?,?)` | 25P02：同事务首错在src/agents/supervisor.ts:184；本句没有执行，item_events保留段前状态 | 驱动边界 | 修复src/agents/supervisor.ts:184的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样282 |
| 70661694 src/rules/store.ts:388 · `select * from rule_firings where rule_id = ? order by id desc limit ?` | rule_firings返回的sync_key,sync_updated_at由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁rule_firings对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样15、不同13 |
| 0ae578ae src/sources/archive.ts:107 · `select * from source_routes where source_id=?` | source_routes返回的sync_key,sync_updated_at由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁source_routes对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样58、不同54 |
| 45495c9a src/sources/archive.ts:187 · `insert into source_routes(source_id,origin_space,mode,reason,rule_id,decision_hash,pending) values(?,?,?,?,?,?,?) on conflict(sour … d=excluded.rule_id,decision_hash=excluded.decision_hash,pending=excluded.pending` | 应用不读该次 run 的插入行号 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样2、已知且不影响25 |
| c4d71117 src/sources/archive.ts:189 · `insert or ignore into source_locations(origin_space,uri,source_id) values(?,?,?)` | 应用不读该次 run 的插入行号 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样2、已知且不影响25 |
| f97edf83 src/sources/attention.ts:179 · `select space_id, deleted_at, id, kind, uri, title, updated_at, captured_at, attention, attention_by, node_level, node_level_by, ha … t(meta, '$.start'), json_extract(meta, '$.date')) date from sources where id = ?` | sources受src/sources/duplicates.ts:107的事务回滚影响；本句自身无需改写 | 驱动边界 | 修复src/sources/duplicates.ts:107后按本SQL复验；事务失败整体回滚，普通值/行数继续严格比较 | 一样270 |
| b147e8c2 src/sources/attention.ts:455 · `select * from source_notes where source_id = ? order by coalesce(line_start, 0), id` | source_notes返回的sync_key,sync_updated_at由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁source_notes对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样4、不同2 |
| 92334441 src/sources/attention.ts:463 · `select * from source_notes n where n.source_id in (select value from json_each(?)) and n.status != 'rejected' and n.stale_at is null` | source_notes返回的sync_key,sync_updated_at由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁source_notes对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样7、不同1 |
| a2e74ffc src/sources/cite-anchors.ts:132 · `select sync_key from review_findings where id = ?` | review_findings返回的sync_key由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁review_findings对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样2、不同2 |
| b49b92ef src/sources/cite-anchors.ts:142 · `select sync_key, text, source_refs from item_events where id = ?` | item_events返回的sync_key由SQLite同表触发器维护，PG当前缺这些触发器 | 源SQLite行为 | 迁item_events对应同步/关注组，保留AFTER时机；返回列仍严格比较 | 一样282、不同282 |
| 07ede656 src/sources/cite-anchors.ts:444 · `select holder, line_start, line_end, quote, quote_hash, cur_start, state from cite_anchors where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，cite_anchors保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样132 |
| c903dc41 src/sources/cite-anchors.ts:447 · `select 1 from cite_anchors where holder = ? and source_id = ? and line_start = ? and line_end = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，cite_anchors保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样2 |
| ef24a0bc src/sources/cite-anchors.ts:452 · `update cite_anchors set source_id = ?, state = ?, cur_start = ?, cur_end = ?, checked_at = ? where holder = ? and source_id = ? and line_start = ? and line_end = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，cite_anchors保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 6f2dc6dc src/sources/duplicates.ts:107 · `update source_notes set source_id = ?, line_start = ?, line_end = ?, quote = ?, quote_hash = ?, stale_at = case when ? <> 0 then ? else stale_at end where id = ?` | CASE WHEN 数字绑定在PG推成boolean，执行0/1时报类型错误 | 源SQLite行为 | duplicates.ts 显式 <>0；0/1 SQLite等价回归 | 一样1 |
| 795450f9 src/sources/duplicates.ts:119 · `update sources set attention = ?, attention_by = ? where id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，sources保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| ac35fe68 src/sources/duplicates.ts:123 · `update or ignore archive_evidence set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，archive_evidence保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| b9787997 src/sources/duplicates.ts:123 · `update or ignore archive_recheck set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，archive_recheck保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| c79cffe0 src/sources/duplicates.ts:123 · `update or ignore chat_reads set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，chat_reads保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 917ce515 src/sources/duplicates.ts:123 · `update or ignore decision_sweeps set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，decision_sweeps保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| e33b33f4 src/sources/duplicates.ts:123 · `update or ignore digest_done set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，digest_done保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 0c084571 src/sources/duplicates.ts:123 · `update or ignore item_follow_cursors set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，item_follow_cursors保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 7b312448 src/sources/duplicates.ts:123 · `update or ignore lark_doc_subscriptions set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，lark_doc_subscriptions保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 2e11b88e src/sources/duplicates.ts:123 · `update or ignore lark_kb_pending set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，lark_kb_pending保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 98df405b src/sources/duplicates.ts:123 · `update or ignore lark_meetings set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，lark_meetings保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 66e13f21 src/sources/duplicates.ts:123 · `update or ignore lark_message_lines set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，lark_message_lines保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 4ed18780 src/sources/duplicates.ts:123 · `update or ignore lark_messages set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，lark_messages保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 257762f8 src/sources/duplicates.ts:123 · `update or ignore long_tasks set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，long_tasks保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 04ef94be src/sources/duplicates.ts:123 · `update or ignore page_cites set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，page_cites保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 8c43c3ce src/sources/duplicates.ts:123 · `update or ignore source_access set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，source_access保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 7aecc50e src/sources/duplicates.ts:123 · `update or ignore source_cites set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，source_cites保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 283bb104 src/sources/duplicates.ts:123 · `update or ignore source_findings set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，source_findings保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| d478a8f9 src/sources/duplicates.ts:123 · `update or ignore source_locations set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，source_locations保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 0ea63478 src/sources/duplicates.ts:123 · `update or ignore source_moves set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，source_moves保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 1e3a2247 src/sources/duplicates.ts:123 · `update or ignore source_viewers set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，source_viewers保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| e3362e98 src/sources/duplicates.ts:123 · `update or ignore wiki_coverage_tries set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，wiki_coverage_tries保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 2a5d104d src/sources/duplicates.ts:123 · `update or ignore wiki_nodes set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，wiki_nodes保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 2f12bb0b src/sources/duplicates.ts:123 · `update or ignore work_record_changes set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，work_record_changes保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 0a668ede src/sources/duplicates.ts:124 · `delete from archive_evidence where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，archive_evidence保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 6aefb11d src/sources/duplicates.ts:124 · `delete from archive_recheck where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，archive_recheck保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 9239406f src/sources/duplicates.ts:124 · `delete from chat_reads where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，chat_reads保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| efbcb475 src/sources/duplicates.ts:124 · `delete from decision_sweeps where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，decision_sweeps保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| dab7a519 src/sources/duplicates.ts:124 · `delete from digest_done where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，digest_done保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 5aba80c5 src/sources/duplicates.ts:124 · `delete from item_follow_cursors where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，item_follow_cursors保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 0ab6fa54 src/sources/duplicates.ts:124 · `delete from lark_doc_subscriptions where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，lark_doc_subscriptions保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 70bc7c1c src/sources/duplicates.ts:124 · `delete from lark_kb_pending where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，lark_kb_pending保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 6d8d441a src/sources/duplicates.ts:124 · `delete from lark_meetings where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，lark_meetings保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 1f0748bf src/sources/duplicates.ts:124 · `delete from lark_message_lines where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，lark_message_lines保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 14787025 src/sources/duplicates.ts:124 · `delete from lark_messages where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，lark_messages保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 5b58523b src/sources/duplicates.ts:124 · `delete from long_tasks where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，long_tasks保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 411662fd src/sources/duplicates.ts:124 · `delete from page_cites where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，page_cites保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 822d7082 src/sources/duplicates.ts:124 · `delete from source_access where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，source_access保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 6e26e2b4 src/sources/duplicates.ts:124 · `delete from source_cites where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，source_cites保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| c7147607 src/sources/duplicates.ts:124 · `delete from source_findings where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，source_findings保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 10440507 src/sources/duplicates.ts:124 · `delete from source_locations where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，source_locations保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| dec64ecc src/sources/duplicates.ts:124 · `delete from source_moves where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，source_moves保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| bf245cf0 src/sources/duplicates.ts:124 · `delete from source_viewers where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，source_viewers保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 3cdef049 src/sources/duplicates.ts:124 · `delete from wiki_coverage_tries where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，wiki_coverage_tries保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| d01b58a2 src/sources/duplicates.ts:124 · `delete from wiki_nodes where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，wiki_nodes保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 51481a9f src/sources/duplicates.ts:124 · `delete from work_record_changes where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，work_record_changes保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| f45fa0f9 src/sources/duplicates.ts:127 · `update item_materials set ref = ? where kind = 'source' and ref = ? and not exists (select 1 from item_materials kept where kept.i … pt.kind = item_materials.kind and kept.ref = ? and kept.id != item_materials.id)` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，item_materials保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 7e677754 src/sources/duplicates.ts:129 · `delete from source_routes where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，source_routes保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 860d9236 src/sources/duplicates.ts:136 · `delete from chunks where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，chunks保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样66 |
| d6262294 src/sources/duplicates.ts:136 · `delete from code_refs where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，code_refs保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样66 |
| 45144e66 src/sources/duplicates.ts:136 · `delete from symbols where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，symbols保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样66 |
| a8244019 src/sources/duplicates.ts:137 · `update sources set deleted_at = ?, updated_at = ? where id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，sources保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 2dd462c3 src/sources/duplicates.ts:138 · `update source_aliases set source_id = ? where source_id = ?` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，source_aliases保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| b6709a78 src/sources/duplicates.ts:139 · `insert or replace into source_aliases(alias_id, source_id, reason, detail, created_at) values(?, ?, ?, ?, ?)` | 25P02：同事务首错在src/sources/duplicates.ts:107；本句没有执行，source_aliases保留段前状态 | 驱动边界 | 修复src/sources/duplicates.ts:107的递归/类型后复验本句；驱动抛出SQL失败，COMMIT返回ROLLBACK时报告失败 | 一样1 |
| 9505cacb src/sources/duplicates.ts:169 · `commit` | PG首错后COMMIT实际ROLLBACK；原比较只识别命令请求，未检查回答 | 驱动边界 | 比较真实COMMIT/ROLLBACK标签；修复根错误后提交相同，故障注入仍识别回滚 | 一样710 |
| 8fccf7f2 src/sources/duplicates.ts:31 · `with recursive chain(original,target,depth) as ( select alias_id,source_id,1 from source_aliases where alias_id in (select value f … s_id=c.target where c.depth<5 ) select original,target from chain order by depth` | source_aliases受src/sources/duplicates.ts:107的事务回滚影响；本句自身无需改写 | 驱动边界 | 修复src/sources/duplicates.ts:107后按本SQL复验；事务失败整体回滚，普通值/行数继续严格比较 | 一样136 |
| 821c2969 src/sources/duplicates.ts:49 · `select id, space_id, uri, title, json_extract(meta, '$.documentId') document_id, json_extract(meta, '$.token') token, json_extract …  = 'doc' and deleted_at is null and (uri like '%/docx/%' or uri like '%/wiki/%')` | sources受src/sources/duplicates.ts:107的事务回滚影响；本句自身无需改写 | 驱动边界 | 修复src/sources/duplicates.ts:107后按本SQL复验；事务失败整体回滚，普通值/行数继续严格比较 | 一样8 |
| e4cf2d24 src/sources/store.ts:188 · `insert or ignore into source_routes(source_id,origin_space,mode,reason,decision_hash) values(?,?,'manual','导入时指定空间',?)` | 应用不读该次 run 的插入行号 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样18、已知且不影响2 |
| 7217dbdb src/sources/store.ts:201 · `insert into chunks(source_id,space_id,ord,kind,title,path,line_start,line_end,text) values(?,?,?,?,?,?,?,?,?)` | 删除最高片段后SQLite复用最大值+1，PG继续序列；后继FTS参数仍是SQLite分配id | 应用依赖待定 | src/sources/store.ts 将id传给FTS；选保留分配算法/身份映射/独立执行夹具 | 一样41、不同83 |
| 7054f0ee src/sources/duplicates.ts:132、src/sources/store.ts:220 · `select id from chunks where source_id = ?` | 删除最高片段后SQLite复用id，PG序列继续单调分配 | 应用依赖待定 | src/sources/store.ts:201传FTS、:220删除旧片段；用生成id对应验证引用，或独立执行双库业务夹具 | 一样80、不同52 |
| 73b15ec9 src/sources/store.ts:271 · `select id,space_id,kind,uri,title,mime,hash,meta,captured_at,updated_at,deleted_at,attention,attention_by,node_level,node_level_by,visibility from sources where id = ?` | sources受src/sources/duplicates.ts:107的事务回滚影响；本句自身无需改写 | 驱动边界 | 修复src/sources/duplicates.ts:107后按本SQL复验；事务失败整体回滚，普通值/行数继续严格比较 | 一样126 |
| a0e03204 src/wiki/miss-leads.ts:86 · `with recent as materialized (select s.*, r.space_id from search_log s indexed by search_log_at join runs r on r.id=s.run_id join s … space_id, user_id order by bad desc, repeated desc, at desc, run_id limit :limit` | eligibleIds 只用于 SQL IN 和 Set 成员判断，不读取聚合数组顺序 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样107、已知且不影响1 |
| 75d1fe93 test/sql-pg-semantic-cases.test.ts:66 · `insert or ignore into kv(key,value) values(?,'ignored-1')` | kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 已知且不影响1 |
| bcd1e906 test/sql-pg-semantic-cases.test.ts:66 · `insert or ignore into kv(key,value) values(?,'ignored-2')` | kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 已知且不影响1 |
| c39e3b86 test/sql-pg-semantic-cases.test.ts:65 · `insert or ignore into kv(key,value) values(?,?)` | kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样10、已知且不影响2 |
| feb9d182 test/sql-pg-semantic-cases.test.ts:67 · `insert or replace into kv(key,value) values(?,'replaced-0')` | kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 已知且不影响1 |
| 8fafe8e3 test/sql-pg-semantic-cases.test.ts:67 · `insert or replace into kv(key,value) values(?,'replaced-1')` | kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 已知且不影响1 |
| 2810403f test/sql-pg-semantic-cases.test.ts:67 · `insert or replace into kv(key,value) values(?,'replaced-2')` | kv冲突夹具和应用只读取changes，不读取lastInsertRowid；影响行数与内容仍严格比较 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 已知且不影响1 |
| 3f7d798a scripts/sql-pg-diff.ts:448（段后表） · `select "id","item_id","at","kind","text","source_refs","actor","run_id" from "item_events"` | item_events受src/agents/supervisor.ts:184的事务回滚影响；本句自身无需改写 | 驱动边界 | 修复src/agents/supervisor.ts:184后按本SQL复验；事务失败整体回滚，普通值/行数继续严格比较 | 一样72、范围外1 |
| ce530e81 scripts/sql-pg-diff.ts:448（段后表） · `select "id","item_id","kind","ref","label","meta","added_by","created_at" from "item_materials"` | PG冲突消耗序列导致材料id不同，部分调用同时缺sync触发器字段 | 应用依赖待定 | src/items/materials.ts:141按自然键取回id，后续按id删除/更新；生成id用身份映射或独立业务夹具，sync字段另迁同步组 | 一样72、不同1、范围外1 |
| b9d72df7 scripts/sql-pg-diff.ts:448（段后表） · `select "id","source_id","line_start","line_end","kind","note","ref","by","run_id","created_at","quote","quote_hash","status","stale_at","reviewed_at","reviewed_by","review_note" from "source_notes"` | source_notes受src/sources/duplicates.ts:107的事务回滚影响；本句自身无需改写 | 驱动边界 | 修复src/sources/duplicates.ts:107后按本SQL复验；事务失败整体回滚，普通值/行数继续严格比较 | 一样29、范围外1 |
| 9d7dbac4 scripts/sql-pg-diff.ts:448（段后表） · `select "id","source_id","space_id","ord","kind","title","path","line_start","line_end","text","embedding" from "chunks"` | 删除最高片段后SQLite复用id，PG序列继续单调分配 | 应用依赖待定 | src/sources/store.ts:201传FTS、:220删除旧片段；用生成id对应验证引用，或独立执行双库业务夹具 | 一样18、不同11、范围外1 |
| 1d4b7ee3 scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","alias_id","source_id","reason","detail","created_at" from "source_aliases"` | source_aliases受src/sources/duplicates.ts:107的事务回滚影响；本句自身无需改写 | 驱动边界 | 修复src/sources/duplicates.ts:107后按本SQL复验；事务失败整体回滚，普通值/行数继续严格比较 | 一样1 |
| 18668a07 scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","holder","source_id","line_start","line_end","space_id","quote","quote_hash","version","snapshot","truncated","cur_start","cur_end","state","checked_at","created_at","origin" from "cite_anchors"` | cite_anchors受src/sources/duplicates.ts:107的事务回滚影响；本句自身无需改写 | 驱动边界 | 修复src/sources/duplicates.ts:107后按本SQL复验；事务失败整体回滚，普通值/行数继续严格比较 | 一样3 |
| c9dbf75e scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","id","kind","space_id","status","title","input","output","profile_id","parent_id","error","created_at","started_at" … efore","user_id","quiet","ai","roles","scope","trigger","trigger_by" from "runs"` | psql stdout逐Buffer转文本可能切断UTF-8字符；4096条中文标题跨管道块时损坏 | 翻译/兼容修复 | 检查通道设置utf8流解码；30万字节多字节文本回归和递归批量插入复验 | 一样161 |
| 529d85d3 scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","id","run_id","conversation_id","user_id","kind","question","options","allow_text","tool","args","context","status" … wn_at","created_at","answered_at","answered_by","ui","value","draft" from "asks"` | asks受src/agents/supervisor.ts:184的事务回滚影响；本句自身无需改写 | 驱动边界 | 修复src/agents/supervisor.ts:184后按本SQL复验；事务失败整体回滚，普通值/行数继续严格比较 | 一样19 |
| 7171314e scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","id","space_id","kind","uri","title","mime","hash","text","meta","captured_at","updated_at","deleted_at","attention … _by","origin_key","visibility","attention_reason","attention_run" from "sources"` | sources受src/sources/duplicates.ts:107的事务回滚影响；本句自身无需改写 | 驱动边界 | 修复src/sources/duplicates.ts:107后按本SQL复验；事务失败整体回滚，普通值/行数继续严格比较 | 一样29、范围外1 |
| 7d148f53 scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","id","space_id","slug","title","summary","kind","body","hash","updated_at","created_at","asks" from "pages"` | pages_created_at在SQLite插入后补updated_at，PG未装 | 源SQLite行为 | 迁页面时间默认逻辑；普通created_at继续严格比 | 一样1、不同2 |
| 7cd985e6 scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","id","space_id","user_id","thread_id","item_id","goal","ai","status","brief","confirmed_at","supplements","budget", … at","updated_at","source_kind","source_id","source_generation" from "long_tasks"` | long_tasks受src/agents/supervisor.ts:184的事务回滚影响；本句自身无需改写 | 驱动边界 | 修复src/agents/supervisor.ts:184后按本SQL复验；事务失败整体回滚，普通值/行数继续严格比较 | 一样92、范围外1 |
| ae22c789 scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","id","target","kind","title","body","reason","status","run_id","created_at","resolved_at","resolved_by","expiry_notice_at" from "profile_proposals"` | 按提案id定位，状态列表按created_at排序，不消费自身rowid | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样1、已知且不影响1 |
| 9f373904 scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","item_id","source_id","started_at","line","source_updated_at","seen","updated_at" from "item_follow_cursors"` | 隐含行号没有排序/翻页消费；主表用自然键定位，普通列继续比较 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样25、已知且不影响1 |
| 2a780b04 scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","item_id","stage_id","state","attempt","entered_at","done_at","by","waiting_on","evidence","note","ask_id","since","control","updated_at","round" from "item_stages"` | 隐含行号没有排序/翻页消费；主表用自然键定位，普通列继续比较 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样26、已知且不影响1 |
| 1d68bf9d scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","key","value" from "kv"` | 隐含行号没有排序/翻页消费；主表用自然键定位，普通列继续比较 | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样58、已知且不影响2 |
| 8f36098c scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","message_id","chat_id","run_id","conversation_id","purpose","bot","at" from "lark_sent"` | 按message_id关联反馈，汇总按at过滤，不消费自身rowid | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样1、已知且不影响1 |
| 02ed4524 scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","message_id","chat_id","thread_id","parent_id","sender_id","sender_name","sender_kind","msg_type","content","create … "resources","reactions","mentions","raw_content","position" from "lark_messages"` | UPSERT/IGNORE消耗PG序列后隐含rowid字面值不同 | 应用依赖待定 | src/sources/doc-links.ts:28、:34按rowid翻页；src/situations/watch.ts:107读水位；身份映射需同时验证顺序和游标，不能只删rowid | 一样5、不同1 |
| 8ff4c264 scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","origin_space","uri","source_id" from "source_locations"` | 按origin_space/uri与source_id定位，同步用自然键，不消费自身rowid | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样28、已知且不影响1、范围外1 |
| 8b4de764 scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","set_id","revision","snapshot","note","updated_by","updated_at" from "mock_set_revisions"` | mock_revisions_trim在SQLite删掉最旧4版，PG没有该触发器，50行与54行不同 | 源SQLite行为 | 迁Mock分组的保留50版不变量；普通行数继续失败，设计列出延迟清理备选 | 一样218、不同1、范围外2 |
| aefda1ff scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","source_id","message_id","line" from "lark_message_lines"` | 按source_id/message_id关联，按line排序，不消费自身rowid | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样28、已知且不影响1、范围外1 |
| 84639dba scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","source_id","origin_space","mode","reason","rule_id","decision_hash","pending","ingest","verdict","suggested" from "source_routes"` | 按source_id定位路由，同步用自然键，不消费自身rowid | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样28、已知且不影响1、范围外1 |
| 2b2700e1 scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","user_id","kind","state","account_name","expires_at","refresh_at","check_day","checked_at","sharing","notified","last_used_at","error","provision","supplied_backends" from "credential_holds"` | 凭据按user_id/kind定位，检查队列按check_day排序；不消费自身rowid | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 一样24、已知且不影响11、范围外1 |
| 02ae7c27 scripts/sql-pg-diff.ts:448（段后表） · `select "rowid","user_id","notified_at" from "credential_onboarding"` | 开通提醒只消费插入changes，以user_id去重；不消费自身rowid | 已知且不影响 | 原始摘要保留，按scripts/sql-pg-known.json的逐SQL消费证据或scripts/sql-write-contracts.ts的run消费审计单列 | 已知且不影响1 |
| c1937a1e test/sql-pg-diff-cases.test.ts · `select deleted_at is not null gone, length(text) > 0 kept from sources where id = ?` | 布尔/数值的表示不同，列与值相同 | 驱动边界 | 按值返回表把布尔投影返回0/1，JSON标量保留原类型；普通TEXT保持字符串 | 类型表示不同2 |
| 6b75f272 test/sql-pg-diff-cases.test.ts · `select detail from source_aliases where alias_id = ?` | source_aliases受src/sources/duplicates.ts:107的事务回滚影响；本句自身无需改写 | 驱动边界 | 修复src/sources/duplicates.ts:107后按本SQL复验；事务失败整体回滚，普通值/行数继续严格比较 | 一样2 |

| 判定类别 | 不同SQL |
| --- | ---: |
| 驱动边界 | 95 |
| 源SQLite行为 | 24 |
| 翻译/兼容修复 | 9 |
| 已知且不影响 | 34 |
| 应用依赖待定 | 6 |

判定表含段后表投影、原错误链后继和新增模块SQL；序列探针在阶段表和写契约中另计，不混入不同SQL数量。类别按每条SQL的主要根因计，调用阶段统计仍保留原始类别。

## 易变列与真正语义差异

| 最终不同调用/表项 | 次数 | 不同SQL |
| --- | ---: | ---: |
| 仅同步/关注易变列 | 667 | 21 |
| 普通列、行号、行数等 | 153 | 9 |

原“排序/截断选择”中的rule_firings、item_stage_log、item_materials和item_events排序列表，本轮差异来自同步键/时间。另有item_materials按自然键取单行的查询出现id差异，已在判定表单列，不能把所有材料查询都归为易变值。“JSON标量”里的 asks星号查询同样来自同步列。item_stage_log 的sync_key两边均随机默认生成；asks等表的空同步值来自PG缺维护。两者单列原因，原始返回摘要继续保留。

## 值返回约定的逐SQL对应

先列原五批的类型SQL，再列扩大模块新增的。第四轮原数是26条读、24条按序写相关；本轮相同模块重录是26条读、25条按序。旧原始参数已清理，具体列表以当前代码复验为准。

| 录制范围/阶段/位置 | SQL指纹与语句 | 对应返回约定 | 差异列 |
| --- | --- | --- | --- |
| 原五批复录 终态读 夹具 | c0f7b712 `select 0 is not null n` | 布尔投影返回0/1；NULL保持null | n |
| 原五批复录 终态读 夹具 | d0b608ae `select 1 is not null n` | 布尔投影返回0/1；NULL保持null | n |
| 原五批复录 终态读 夹具 | 3a91782a `select 2 is not null n` | 布尔投影返回0/1；NULL保持null | n |
| 扩大模块新增 终态读 夹具 | c1937a1e `select deleted_at is not null gone, length(text) > 0 kept from sources where id = ?` | 布尔投影返回0/1；NULL保持null | gone,kept |
| 原五批复录 终态读 夹具 | 2f029bf8 `select json_extract('{"n":0,"a":[1,2],"b":true}','$.n') n` | JSON标量提取按原类型：安全整数为number/超范围报错，布尔0/1；普通TEXT不猜类型 | n |
| 原五批复录 终态读 夹具 | 6a80163f `select json_extract('{"n":1,"a":[1,2],"b":true}','$.n') n` | JSON标量提取按原类型：安全整数为number/超范围报错，布尔0/1；普通TEXT不猜类型 | n |
| 原五批复录 终态读 夹具 | 1a716714 `select json_extract('{"n":2,"a":[1,2],"b":true}','$.n') n` | JSON标量提取按原类型：安全整数为number/超范围报错，布尔0/1；普通TEXT不猜类型 | n |
| 原五批复录 终态读 夹具 | 21cf4f2a `select json_extract(value,'$.n') is 0 n from kv where key='semantic0'` | 布尔投影返回0/1；NULL保持null | n |
| 原五批复录 终态读 夹具 | 8aca0317 `select json_extract(value,'$.n') is 1 n from kv where key='semantic1'` | 布尔投影返回0/1；NULL保持null | n |
| 原五批复录 终态读 夹具 | 7c258964 `select json_extract(value,'$.n') is 2 n from kv where key='semantic2'` | 布尔投影返回0/1；NULL保持null | n |
| 原五批复录 终态读 夹具 | cf09b714 `select json_extract(value,'$.n')>-1 n from kv where key='semantic0'` | 布尔投影返回0/1；NULL保持null | n |
| 原五批复录 终态读 夹具 | 0495f31f `select json_extract(value,'$.n')>0 n from kv where key='semantic1'` | 布尔投影返回0/1；NULL保持null | n |
| 原五批复录 终态读 夹具 | bfc4c489 `select json_extract(value,'$.n')>1 n from kv where key='semantic2'` | 布尔投影返回0/1；NULL保持null | n |
| 原五批复录 终态读 夹具 | 79fd6350 `select key,value,type,atom from json_each(?)` | JSON展开：数组key为整数、对象key/type为文本；value/atom按JSON标量类型，对象/数组为JSON文本 | atom,key,value |
| 原五批复录 终态读 夹具 | ec05de13 `select value from json_each('[0]')` | JSON展开：数组key为整数、对象key/type为文本；value/atom按JSON标量类型，对象/数组为JSON文本 | value |
| 原五批复录 终态读 夹具 | 34afcb3f `select value from json_each('[1]')` | JSON展开：数组key为整数、对象key/type为文本；value/atom按JSON标量类型，对象/数组为JSON文本 | value |
| 原五批复录 终态读 夹具 | d2f3d6fd `select value from json_each('[2]')` | JSON展开：数组key为整数、对象key/type为文本；value/atom按JSON标量类型，对象/数组为JSON文本 | value |
| 原五批复录 终态读 夹具 | 13be8f1a `select value->>'n' n from kv where key='semantic0'` | JSON箭头提取按标量类型返回；安全整数为number/超范围报错，布尔0/1，字符串原样 | n |
| 原五批复录 终态读 夹具 | 71e3a030 `select value->>'n' n from kv where key='semantic1'` | JSON箭头提取按标量类型返回；安全整数为number/超范围报错，布尔0/1，字符串原样 | n |
| 原五批复录 终态读 夹具 | f31792e7 `select value->>'n' n from kv where key='semantic2'` | JSON箭头提取按标量类型返回；安全整数为number/超范围报错，布尔0/1，字符串原样 | n |
| 原五批复录 终态读 src/agents/code-works.ts:155 | 13ac87e3 `select id, space_id, user_id, status, title, created_at, substr(json_extract(input, '$.task'), 1, 4000) task, json_extract(input,  … thersWork'), json_extract(output, '$.othersWork')) others from runs where id = ?` | JSON标量提取按原类型：安全整数为number/超范围报错，布尔0/1；普通TEXT不猜类型 | until |
| 扩大模块新增 终态读 src/agents/progress-runs.ts:53 | 79b66c83 `with recursive tree(id) as ( select r.id from runs r where r.id in (select value from json_each(?)) and ((coalesce(r.user_id,'owne … .round') round from tree cross join runs r on r.id=tree.id order by created,r.id` | JSON标量提取按原类型：安全整数为number/超范围报错，布尔0/1；普通TEXT不猜类型 | round |
| 扩大模块新增 终态读 src/agents/progress-runs.ts:53 | c79a7876 `with recursive tree(id) as ( select r.id from runs r where r.id in (select value from json_each(?)) and 1 union select r.id from t … .round') round from tree cross join runs r on r.id=tree.id order by created,r.id` | JSON标量提取按原类型：安全整数为number/超范围报错，布尔0/1；普通TEXT不猜类型 | round |
| 扩大模块新增 终态读 src/agents/progress-runs.ts:68 | 890b5322 `select e.run_id, json_extract(e.data,'$.input') input,json_extract(e.data,'$.output') output,json_extract(e.data,'$.cached') cache … nd json_type(data,'$.input')='integer' and json_type(data,'$.output')='integer')` | JSON标量提取按原类型：安全整数为number/超范围报错，布尔0/1；普通TEXT不猜类型 | cached,input,output |
| 扩大模块新增 终态读 src/agents/progress.ts:360 | 25da945f `with candidates as (select r.id,r.created_at, exists(select 1 from agent_work_tasks where work_id=r.id) board, (((coalesce(r.user_ … de,review from candidates where board or code or review order by created_at desc` | 布尔投影返回0/1；NULL保持null | board,code,review |
| 扩大模块新增 终态读 src/agents/progress.ts:360 | 852d2fae `with candidates as (select r.id,r.created_at, exists(select 1 from agent_work_tasks where work_id=r.id) board, (1 and (r.kind='cod … de,review from candidates where board or code or review order by created_at desc` | 布尔投影返回0/1；NULL保持null | board,code,review |
| 原五批复录 终态读 src/agents/runs.ts:290 | 973c0a7d `select *, (kind in ('code','review') and not ((coalesce(runs.user_id,'owner')=? and ((runs.space_id is null or runs.space_id in (s … ue from json_each(?))))) and quiet = 0 order by created_at desc limit ? offset ?` | 布尔投影返回0/1；NULL保持null | hide_review |
| 扩大模块新增 终态读 src/agents/supervisor-report.ts:191 | d2603b26 `select json_extract(context,'$.larkMessageId') card, json_extract(context,'$.held') held, coalesce(json_extract(context,'$.pushed.channel'),'')='bundle' listed from notifications where id=?` | 布尔投影返回0/1；NULL保持null | listed |
| 扩大模块新增 终态读 src/agents/work-board.ts:68 | 0dd051e8 `select t.id task,a.value entry,r.ai,r.profile_id,json_extract(r.input,'$.spec') agent, (select json_extract(data,'$.used') from ru … r on r.id=json_extract(a.value,'$.runId') where t.work_id=? order by t.seq,a.key` | JSON标量提取按原类型：安全整数为number/超范围报错，布尔0/1；普通TEXT不猜类型 | used |
| 原五批复录 终态读 src/auth/capabilities.ts:83 | bafd0f42 `select role, kind, status='active' and disabled_at is null active from users where id=?` | 布尔投影返回0/1；NULL保持null | active |
| 原五批复录 终态读 src/auth/capabilities.ts:95 | 1cfb776a `select id,kind,owner_id,parent_id,json_extract(settings,'$.mirror') is not null mirror from spaces` | 布尔投影返回0/1；NULL保持null | mirror |
| 原五批复录 终态读 src/auth/capabilities.ts:95 | 94dc09f8 `select id,kind,owner_id,parent_id,json_extract(settings,'$.mirror') is not null mirror from spaces where id=?` | 布尔投影返回0/1；NULL保持null | mirror |
| 扩大模块新增 终态读 src/channels/long-task-card.ts:18 | 5a8092dc `select id, status, source_kind is not null auto, json_extract(state,'$.stalled') is not null stalled from long_tasks where item_id=?` | 布尔投影返回0/1；NULL保持null | auto,stalled |
| 原五批复录 终态读 src/core/notify.ts:497 | 3b8e9f50 `select id, at, json_extract(context,'$.times') times, json_extract(context,'$.since') since, json_extract(context,'$.tone') tone f … ') = ? and json_extract(context,'$.replacedBy') is null order by at desc limit 1` | JSON标量提取按原类型：安全整数为number/超范围报错，布尔0/1；普通TEXT不猜类型 | times |
| 原五批复录 终态读 src/insights/learning-digest.ts:109 | 027701b3 `select w.space_id, w.slug, not exists (select 1 from page_writes e where e.space_id = w.space_id and e.slug = w.slug and e.at < ?) … t >= ? and w.at < ? group by w.space_id, w.slug, p.title order by max(w.at) desc` | 布尔投影返回0/1；NULL保持null | first |
| 原五批复录 按序写相关 夹具 | c0f7b712 `select 0 is not null n` | 布尔投影返回0/1；NULL保持null | n |
| 原五批复录 按序写相关 夹具 | d0b608ae `select 1 is not null n` | 布尔投影返回0/1；NULL保持null | n |
| 原五批复录 按序写相关 夹具 | 3a91782a `select 2 is not null n` | 布尔投影返回0/1；NULL保持null | n |
| 扩大模块新增 按序写相关 夹具 | c1937a1e `select deleted_at is not null gone, length(text) > 0 kept from sources where id = ?` | 布尔投影返回0/1；NULL保持null | gone,kept |
| 原五批复录 按序写相关 夹具 | 2f029bf8 `select json_extract('{"n":0,"a":[1,2],"b":true}','$.n') n` | JSON标量提取按原类型：安全整数为number/超范围报错，布尔0/1；普通TEXT不猜类型 | n |
| 原五批复录 按序写相关 夹具 | 6a80163f `select json_extract('{"n":1,"a":[1,2],"b":true}','$.n') n` | JSON标量提取按原类型：安全整数为number/超范围报错，布尔0/1；普通TEXT不猜类型 | n |
| 原五批复录 按序写相关 夹具 | 1a716714 `select json_extract('{"n":2,"a":[1,2],"b":true}','$.n') n` | JSON标量提取按原类型：安全整数为number/超范围报错，布尔0/1；普通TEXT不猜类型 | n |
| 原五批复录 按序写相关 夹具 | 21cf4f2a `select json_extract(value,'$.n') is 0 n from kv where key='semantic0'` | 布尔投影返回0/1；NULL保持null | n |
| 原五批复录 按序写相关 夹具 | 8aca0317 `select json_extract(value,'$.n') is 1 n from kv where key='semantic1'` | 布尔投影返回0/1；NULL保持null | n |
| 原五批复录 按序写相关 夹具 | 7c258964 `select json_extract(value,'$.n') is 2 n from kv where key='semantic2'` | 布尔投影返回0/1；NULL保持null | n |
| 原五批复录 按序写相关 夹具 | cf09b714 `select json_extract(value,'$.n')>-1 n from kv where key='semantic0'` | 布尔投影返回0/1；NULL保持null | n |
| 原五批复录 按序写相关 夹具 | 0495f31f `select json_extract(value,'$.n')>0 n from kv where key='semantic1'` | 布尔投影返回0/1；NULL保持null | n |
| 原五批复录 按序写相关 夹具 | bfc4c489 `select json_extract(value,'$.n')>1 n from kv where key='semantic2'` | 布尔投影返回0/1；NULL保持null | n |
| 原五批复录 按序写相关 夹具 | 79fd6350 `select key,value,type,atom from json_each(?)` | JSON展开：数组key为整数、对象key/type为文本；value/atom按JSON标量类型，对象/数组为JSON文本 | atom,key,value |
| 原五批复录 按序写相关 夹具 | ec05de13 `select value from json_each('[0]')` | JSON展开：数组key为整数、对象key/type为文本；value/atom按JSON标量类型，对象/数组为JSON文本 | value |
| 原五批复录 按序写相关 夹具 | 34afcb3f `select value from json_each('[1]')` | JSON展开：数组key为整数、对象key/type为文本；value/atom按JSON标量类型，对象/数组为JSON文本 | value |
| 原五批复录 按序写相关 夹具 | d2f3d6fd `select value from json_each('[2]')` | JSON展开：数组key为整数、对象key/type为文本；value/atom按JSON标量类型，对象/数组为JSON文本 | value |
| 原五批复录 按序写相关 夹具 | 13be8f1a `select value->>'n' n from kv where key='semantic0'` | JSON箭头提取按标量类型返回；安全整数为number/超范围报错，布尔0/1，字符串原样 | n |
| 原五批复录 按序写相关 夹具 | 71e3a030 `select value->>'n' n from kv where key='semantic1'` | JSON箭头提取按标量类型返回；安全整数为number/超范围报错，布尔0/1，字符串原样 | n |
| 原五批复录 按序写相关 夹具 | f31792e7 `select value->>'n' n from kv where key='semantic2'` | JSON箭头提取按标量类型返回；安全整数为number/超范围报错，布尔0/1，字符串原样 | n |
| 原五批复录 按序写相关 src/agents/code-works.ts:155 | 13ac87e3 `select id, space_id, user_id, status, title, created_at, substr(json_extract(input, '$.task'), 1, 4000) task, json_extract(input,  … thersWork'), json_extract(output, '$.othersWork')) others from runs where id = ?` | JSON标量提取按原类型：安全整数为number/超范围报错，布尔0/1；普通TEXT不猜类型 | until |
| 扩大模块新增 按序写相关 src/agents/progress-runs.ts:53 | 79b66c83 `with recursive tree(id) as ( select r.id from runs r where r.id in (select value from json_each(?)) and ((coalesce(r.user_id,'owne … .round') round from tree cross join runs r on r.id=tree.id order by created,r.id` | JSON标量提取按原类型：安全整数为number/超范围报错，布尔0/1；普通TEXT不猜类型 | round |
| 扩大模块新增 按序写相关 src/agents/progress-runs.ts:53 | c79a7876 `with recursive tree(id) as ( select r.id from runs r where r.id in (select value from json_each(?)) and 1 union select r.id from t … .round') round from tree cross join runs r on r.id=tree.id order by created,r.id` | JSON标量提取按原类型：安全整数为number/超范围报错，布尔0/1；普通TEXT不猜类型 | round |
| 扩大模块新增 按序写相关 src/agents/progress-runs.ts:68 | 890b5322 `select e.run_id, json_extract(e.data,'$.input') input,json_extract(e.data,'$.output') output,json_extract(e.data,'$.cached') cache … nd json_type(data,'$.input')='integer' and json_type(data,'$.output')='integer')` | JSON标量提取按原类型：安全整数为number/超范围报错，布尔0/1；普通TEXT不猜类型 | cached,input,output |
| 扩大模块新增 按序写相关 src/agents/progress.ts:360 | 25da945f `with candidates as (select r.id,r.created_at, exists(select 1 from agent_work_tasks where work_id=r.id) board, (((coalesce(r.user_ … de,review from candidates where board or code or review order by created_at desc` | 布尔投影返回0/1；NULL保持null | board,code,review |
| 扩大模块新增 按序写相关 src/agents/progress.ts:360 | 852d2fae `with candidates as (select r.id,r.created_at, exists(select 1 from agent_work_tasks where work_id=r.id) board, (1 and (r.kind='cod … de,review from candidates where board or code or review order by created_at desc` | 布尔投影返回0/1；NULL保持null | board,code,review |
| 原五批复录 按序写相关 src/agents/runs.ts:290 | 973c0a7d `select *, (kind in ('code','review') and not ((coalesce(runs.user_id,'owner')=? and ((runs.space_id is null or runs.space_id in (s … ue from json_each(?))))) and quiet = 0 order by created_at desc limit ? offset ?` | 布尔投影返回0/1；NULL保持null | hide_review |
| 扩大模块新增 按序写相关 src/agents/supervisor-report.ts:191 | d2603b26 `select json_extract(context,'$.larkMessageId') card, json_extract(context,'$.held') held, coalesce(json_extract(context,'$.pushed.channel'),'')='bundle' listed from notifications where id=?` | 布尔投影返回0/1；NULL保持null | listed |
| 扩大模块新增 按序写相关 src/agents/work-board.ts:68 | 0dd051e8 `select t.id task,a.value entry,r.ai,r.profile_id,json_extract(r.input,'$.spec') agent, (select json_extract(data,'$.used') from ru … r on r.id=json_extract(a.value,'$.runId') where t.work_id=? order by t.seq,a.key` | JSON标量提取按原类型：安全整数为number/超范围报错，布尔0/1；普通TEXT不猜类型 | used |
| 原五批复录 按序写相关 src/auth/capabilities.ts:83 | bafd0f42 `select role, kind, status='active' and disabled_at is null active from users where id=?` | 布尔投影返回0/1；NULL保持null | active |
| 原五批复录 按序写相关 src/auth/capabilities.ts:95 | 1cfb776a `select id,kind,owner_id,parent_id,json_extract(settings,'$.mirror') is not null mirror from spaces` | 布尔投影返回0/1；NULL保持null | mirror |
| 原五批复录 按序写相关 src/auth/capabilities.ts:95 | 94dc09f8 `select id,kind,owner_id,parent_id,json_extract(settings,'$.mirror') is not null mirror from spaces where id=?` | 布尔投影返回0/1；NULL保持null | mirror |
| 扩大模块新增 按序写相关 src/channels/long-task-card.ts:18 | 5a8092dc `select id, status, source_kind is not null auto, json_extract(state,'$.stalled') is not null stalled from long_tasks where item_id=?` | 布尔投影返回0/1；NULL保持null | auto,stalled |
| 原五批复录 按序写相关 src/insights/learning-digest.ts:109 | 027701b3 `select w.space_id, w.slug, not exists (select 1 from page_writes e where e.space_id = w.space_id and e.slug = w.slug and e.at < ?) … t >= ? and w.at < ? group by w.space_id, w.slug, p.title order by max(w.at) desc` | 布尔投影返回0/1；NULL保持null | first |

JSON对象key和type是文本，数组key是整数；id、parent为整数或NULL，atom/value按原JSON标量类型返回。对象/数组是JSON文本，JSON null为null。类型表示仍单列，不凭普通字符串内容转number。

## 仍依赖应用行为的选择

1. 自动id的跨库差分：src/sources/store.ts:201 把chunks新id传给FTS，item_materials的id用于删除等操作。推荐差分维护生成id的对应关系并比较引用一致性；备选独立执行同一业务夹具，成本是把模块入口接到两家驱动；保留SQLite最大值分配可让字面id相同，但多写者需要额外锁与成本。
2. SQLite一致性：推荐按设计保留三方言触发器，派生表纳入差分后再接执行路径；应用写入函数方案要覆盖全部动态写点。
3. 随机同步键：不能要求两家生成相同随机字面值，正式接入要验证格式、唯一性、跨设备自然键与RETURNING时机。当前没有按字面值相同来宣布通过。

| 生成id方案 | 代价与适用范围 |
| --- | --- |
| 推荐：回放记录id对应 | 只改离线差分；主键/外键参数和JSON引用要标明身份，逐表验证引用与排序。未知整数不能自动映射 |
| 独立执行业务夹具 | 模块入口分别接两家驱动，同一业务动作各自消费返回id；更接近真实应用，须先有驱动和初始化，改用例较多 |
| 保留SQLite最大值分配 | 每次分配走索引取最大值并加锁，REPLACE另实现删除再插；字面id更容易相同，多写者并发与锁成本较高 |

## 比较规则变化

- INSERT历史按真实插入分支更新，零行也比较；UPDATE/DELETE不额外把历史行号当本次目标。实际消费点仍严格检查，应用不读的不同独立列出。
- 序列跳号仅在两库下界和连续两次分配均满足时列“已知且不影响”；探针未关闭。
- 审计指纹只允许eligibleIds数组成员集合、十条无消费隐含rowid投影与六条仅消费changes的kv冲突夹具与21张内部目录表的既定差异；普通表缺失和普通列变化继续失败。
- 同步/关注的随机/当前时间列仍在段后比较中按第四轮原边界注明省略；按序返回不删列。只因同步字段不同的项在诊断表中单列，没有放宽成一样。
- 行数、NULL/空串、普通TEXT、输出列名和排序规则沿用第四轮。

## 最终验证

| 命令 | 结果 |
| --- | --- |
| npm run typecheck | 通过 |
| npx vitest run test/sql-*.test.ts test/db-entry*.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2 | 26文件：首次321通过、3失败、0跳过。三处逐文件复验后，最新用例结果324通过、0失败/跳过 |
| npx vitest run test/sql-source-equivalence.test.ts test/source-duplicates.test.ts --maxWorkers=2 | 2文件23通过，包含新增0/1等价用例 |
| npx vitest run test/sql-dialect.test.ts test/sql-pg-round5.test.ts test/sql-pg-check.test.ts test/sql-pg-diff-batches.test.ts test/sql-pg-diff-write.test.ts --maxWorkers=2 | 最终5文件123通过，0失败/跳过；精度、UTF-8、自然键与事务边界 |
| node scripts/sql-inventory.ts --check | 通过；最终清单见sql-pg-report.md |
| node scripts/sql-pg-schema.ts；sha256sum --check <系统临时摘要> | 四份产物逐字节相同 |
| node scripts/sql-pg-check.ts --json <系统临时结果> | 完整PG预编译错误0、拒绝0；结构690安装成功 |
| node scripts/sql-pg-diff-batches.ts --check-json <系统临时结果> --json <系统临时统计> | 六组258段；每次最多2 worker，批间暂停；821.2秒录制与回放。第五组拆成档案单文件与空间/用户两文件，合计22用例通过；Linux跳过1条Windows专用凭据用例 |
| node scripts/sql-fts-experiment.ts | 40文档/12查询；非空前十重合94/106，两个跨主题6/10 |
| npx vitest run test/sql-pg-diff-write.test.ts test/sql-pg-diff-batches.test.ts --maxWorkers=2 | 最终历史分支和消费审计：2文件28通过，0失败/跳过 |

中途并行诊断时一条真实PG测试超过20秒，诊断结束后按原超时重跑通过。最后全套相关检查的两个超时和一个旧报告文案断言逐文件复验通过，命令仍用maxWorkers=2。初次末批测试因Unix socket路径过长失败，修正临时目录嵌套后22用例通过。扩大模块首次回放的数字CASE参数错误及其58个后继已定位并补等价回归；最终统计不重复加总失败尝试。各次录制与回放总用时单独留在最终说明，低于一小时。

本轮全部录制与回放尝试的执行时间累计约58.8分钟；含批间暂停与启动收尾的墙时约60.3分钟，比一小时多约20秒。最终六组不重复加总旧尝试，按最后通过的各组统计。
