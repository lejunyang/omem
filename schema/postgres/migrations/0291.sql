-- 由 node scripts/sql-pg-migration.ts 291 生成：SQLite 迁移第 291 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 291。

-- 新列
alter table "page_writes" add column "origin" text;
