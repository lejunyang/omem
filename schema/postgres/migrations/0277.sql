-- 由 node scripts/sql-pg-migration.ts 277 生成：SQLite 迁移第 277 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 277。

-- 新列
alter table "preview_records" add column "direct_port" bigint;

-- 索引
CREATE INDEX preview_records_direct on preview_records(direct_port);
