-- 由 node scripts/sql-pg-migration.ts 323 生成：SQLite 迁移第 323 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 323。

-- 新列
alter table "search_uses" add column "origin" text;

-- 数据
insert into search_uses(run_id, user_id, origin, at, text, opened)
    select run_id, user_id, origin, at, substr(words, 1, 500) as "substr(words, 1, 500)", opened from (
      select r.id "run_id", coalesce(r.user_id, 'owner') "user_id", r.created_at "at",
        case when r.kind = 'agent' then 'rule:' || omem_compat.json_extract(r.input, '$.rule.id') else 'item:' || omem_compat.json_extract(r.input, '$.itemId') end "origin",
        coalesce(omem_compat.json_extract(r.input, '$.triggers[0].publicSummary'), omem_compat.json_extract(r.input, '$.triggers[0].summary'), omem_compat.json_extract(r.input, '$.task')) "words",
        (select omem_compat.json_minify(omem_compat.json_distinct_array(coalesce(jsonb_agg(coalesce(to_jsonb( omem_compat.json_value(e.data, '$.source')),'null'::jsonb)), '[]'::jsonb))) as "json_group_array(distinct json_extract(e.data, '$.source'))" from run_events e where e.run_id = r.id and e.type = 'source-read') "opened"
      from runs r where r.status = 'done'
        and (r.kind = 'agent' and omem_compat.json_extract(r.input, '$.rule.id') is not null or r.kind = 'flow-stage' and omem_compat.json_extract(r.input, '$.itemId') is not null)
    ) x where words <> '' and opened <> '[]';

-- 索引
CREATE INDEX search_uses_origin on search_uses(origin) where origin is not null;
