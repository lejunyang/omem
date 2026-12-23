-- 由 node scripts/sql-pg-migration.ts 310 生成：SQLite 迁移第 310 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 310。

-- 新列
alter table "lark_message_lines" add column "redactions" text;
alter table "material_decisions" add column "detail" jsonb not null default '[]';
alter table "source_routes" add column "copy_of" text;

-- 索引
CREATE INDEX material_decisions_waiting on material_decisions(result, at);
CREATE INDEX source_routes_copy on source_routes(copy_of);
