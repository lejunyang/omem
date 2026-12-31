-- 由 node scripts/sql-pg-migration.ts 339 生成：SQLite 迁移第 339 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 339。

-- 新列
alter table "spaces" add column "business_parent_id" text;

-- 索引
CREATE INDEX spaces_business_parent on spaces(business_parent_id);

-- 外键
alter table "spaces" add foreign key ("business_parent_id") references "spaces" ("id") on update NO ACTION on delete NO ACTION;
