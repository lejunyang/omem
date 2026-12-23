-- 由 node scripts/sql-pg-migration.ts 317 生成：SQLite 迁移第 317 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 317。

-- 新列
alter table "situation_instances" add column "guest" text;
