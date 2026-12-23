-- 由 node scripts/sql-pg-migration.ts 304 生成：SQLite 迁移第 304 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 304。

-- 新列
alter table "items" add column "tier" text;
alter table "items" add column "tier_by" text;
alter table "items" add column "tier_at" text;
