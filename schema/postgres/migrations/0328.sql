-- 由 node scripts/sql-pg-migration.ts 328 生成：SQLite 迁移第 328 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 328。

-- 新列
alter table "capture_rules" add column "everyone" bigint not null default 0;
