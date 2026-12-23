-- 由 node scripts/sql-pg-migration.ts 308 生成：SQLite 迁移第 308 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 308。

-- 新列
alter table "item_flows" add column "changes" jsonb;
