-- 由 node scripts/sql-pg-migration.ts 335 生成：SQLite 迁移第 335 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 335。

-- 新列
alter table "item_changes" add column "due_guard" text;
alter table "items" add column "due_revision" text;
