-- 由 node scripts/sql-pg-migration.ts 336 生成：SQLite 迁移第 336 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 336。

-- 新列
alter table "item_changes" add column "commitment" text;
alter table "item_changes" add column "commitment_check" text;

-- 索引
CREATE INDEX item_changes_recheck on item_changes(commitment_check,item_id);
