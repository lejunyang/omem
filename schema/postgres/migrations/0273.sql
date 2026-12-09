-- 由 node scripts/sql-pg-migration.ts 273 生成：SQLite 迁移第 273 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 273。

-- 新列
alter table "uidesign_comments" add column "patch" text;
