-- 由 node scripts/sql-pg-migration.ts 319 生成：SQLite 迁移第 319 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 319。

-- 新列
alter table "reply_samples" add column "user_id" text;

-- 数据
update reply_samples set user_id = coalesce(
    (select c.user_id from listen_contexts c where c.id = reply_samples.context_id),
    (select i.user_id from items i where reply_samples.source = 'item' and i.id = reply_samples.final),
    'owner');
