-- 由 node scripts/sql-pg-migration.ts 343 生成：SQLite 迁移第 343 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 343。

-- 新列
alter table "chunks" add column "at" text;
alter table "sources" add column "chat_cut" bigint not null default 0;

-- 索引
CREATE INDEX sources_chat_cut on sources(chat_cut, kind, deleted_at, updated_at, id) where kind = 'chat';
