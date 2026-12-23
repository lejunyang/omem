-- 由 node scripts/sql-pg-migration.ts 304 生成：SQLite 迁移第 304 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 304。

-- 新列
alter table "items" add column "visibility" text not null default 'space';
alter table "items" add column "visibility_by" text;
alter table "items" add column "visibility_at" text;
alter table "memories" add column "visibility" text not null default 'space';
alter table "memories" add column "visibility_by" text;
alter table "memories" add column "visibility_at" text;
alter table "pages" add column "visibility" text not null default 'space';
alter table "pages" add column "visibility_by" text;
alter table "sources" add column "visibility_by" text;
alter table "sources" add column "visibility_at" text;

-- 索引
CREATE INDEX items_visibility on items(visibility, space_id);
CREATE INDEX memories_visibility on memories(visibility, space_id);
CREATE INDEX pages_visibility on pages(visibility, space_id);
CREATE INDEX sources_visibility on sources(visibility, space_id);
