-- 由 node scripts/sql-pg-migration.ts 280 生成：SQLite 迁移第 280 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 280。

-- 新列
alter table "runs" add column "beneficiary_id" text;
alter table "runs" add column "identity_id" text;
alter table "runs" add column "payer_id" text;
