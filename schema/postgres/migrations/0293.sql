-- 由 node scripts/sql-pg-migration.ts 293 生成：SQLite 迁移第 293 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 293。

-- 新列
alter table "decisions" add column "group_id" text;
alter table "decisions" add column "tier" bigint;
alter table "decisions" add column "shadow" bigint not null default 0;
alter table "decisions" add column "adopted" bigint not null default 1;
alter table "decisions" add column "task" text;
alter table "decisions" add column "stop_choice" text;

-- 索引
CREATE INDEX decisions_group on decisions(group_id, adopted);
