-- 由 node scripts/sql-pg-migration.ts 338 生成：SQLite 迁移第 338 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 338。

-- 新列
alter table "distill_nominations" add column "ready_since" text;
