-- 由 node scripts/sql-pg-migration.ts 312 生成：SQLite 迁移第 312 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 312。

-- 新列
alter table "capture_blocks" add column "lifted_at" text;
alter table "erasures" add column "kept" jsonb not null default '[]';

-- 索引
drop index if exists "capture_blocks_ref";
CREATE INDEX capture_blocks_ref on capture_blocks(ref, space_id, user_id);
