-- 由 node scripts/sql-pg-migration.ts 298 生成：SQLite 迁移第 298 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 298。

-- 数据
update card_interactions set status='expired'
    where status='open' and channel='lark' and (
      purpose in ('mention-reply','mention-reply-rest')
      or (purpose='ask' and omem_compat.json_extract(payload,'$.askId') in (
        select id from asks where status='pending' and omem_compat.json_extract(context,'$.legacyCard') is not null
      ))
    );
update asks set status='cancelled', answered_at=to_char(current_timestamp at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    context=omem_compat.json_mutate((context)::jsonb,('$.lapsed')::text,coalesce(to_jsonb(('旧飞书卡片已失效')::text),'null'::jsonb),'set')
    where status='pending' and omem_compat.json_extract(context,'$.legacyCard') is not null;

-- 索引
drop index if exists "pending_drafts";
CREATE INDEX pending_drafts on card_interactions(status,created_at desc,purpose);
