-- 由 node scripts/sql-pg-migration.ts 326 生成：SQLite 迁移第 326 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 326。

-- 新列
alter table "rules" add column "user_id" text;

-- 数据
insert into rules(id, name, description, enabled, trigger, conditions, judge, judge_with, actions, created_by, created_at, updated_at, user_id)
    select omem_compat.json_extract(r.jvalue, '$.id') as "json_extract(r.value, '$.id')", substr(omem_compat.json_extract(r.jvalue, '$.name'), 1, 60) as "substr(json_extract(r.value, '$.name'), 1, 60)",
      case omem_compat.json_extract(r.jvalue, '$.event') when 'run.done' then '我的运行完成时提醒我' else '我的运行失败时提醒我' end as "case json_extract(r.value, '$.event') when 'run.done' then '我的运行完成时提醒我' else '我的运行失败时提醒我' end",
      case when coalesce(omem_compat.json_numeric(r.jvalue, '$.enabled'), 0) = 0 then 0 else 1 end as "case when coalesce(json_extract(r.value, '$.enabled'), 0) = 0 then 0 else 1 end",
      ('{"event":"omem","omemTypes":["' || omem_compat.json_extract(r.jvalue, '$.event') || '"],"once":"event","waitMinutes":0,"unless":[]}')::jsonb as "'{""event"":""omem"",""omemTypes"":[""' || json_extract(r.value, '$.event') || '""],""once"":""event"",""waitMinutes"":0,""unless"":[]}'",
      ('{"field":"omem.kind","op":"in","value":' || coalesce(nullif(omem_compat.json_extract(r.jvalue, '$.kinds'), '[]'), '["ask","agent","code"]') || '}')::jsonb as "'{""field"":""omem.kind"",""op"":""in"",""value"":' || coalesce(nullif(json_extract(r.value, '$.kinds'), '[]'), '[""ask"",""agent"",""code""]') || '}'",
      'code' as "'code'", 'decision' as "'decision'", '[{"type":"notify","urgent":false,"quiet":true}]' as "'[{""type"":""notify"",""urgent"":false,""quiet"":true}]'", 'user' as "'user'",
      u.created_at, u.created_at, u.id
    from users u join kv k on k.key = 'personal_run_rules:' || u.id, omem_compat.json_each_j(omem_compat.json_extract(k.value, '$.rules')) r;
delete from kv where key like 'personal_run_rules:%';

-- 索引
CREATE INDEX rules_by_user on rules(user_id, created_at);
