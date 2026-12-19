-- 由 node scripts/sql-pg-migration.ts 292 生成：SQLite 迁移第 292 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 292。

-- 新列
alter table "profile_facts" add column "kind_code" text;
alter table "sources" add column "reading_tier" text;
alter table "sources" add column "reading_tier_by" text;

-- 索引
CREATE INDEX runs_user_finish on runs(user_id,kind,finished_at);
