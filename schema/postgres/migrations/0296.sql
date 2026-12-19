-- 由 node scripts/sql-pg-migration.ts 296 生成：SQLite 迁移第 296 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 296。

-- 新列
alter table "sources" add column "reading_digest_empty" bigint not null default 0;
alter table "sources" add column "reading_store_hint" text;
