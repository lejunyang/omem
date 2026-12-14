-- 由 node scripts/sql-pg-migration.ts 284 生成：SQLite 迁移第 284 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 284。

-- 新列
alter table "page_cites" add column "entry_id" text;
