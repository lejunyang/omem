-- 由 node scripts/sql-pg-migration.ts 302 生成：SQLite 迁移第 302 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 302。

-- 新列
alter table "item_people" add column "steward" bigint not null default 0;
