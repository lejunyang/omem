-- 由 node scripts/sql-pg-migration.ts 297 生成：SQLite 迁移第 297 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 297。

-- 新列
alter table handled_messages add column verdict text check (verdict in ('quiet','notify','answered','owner','escalate'));

-- 数据
delete from kv where key='asks_fts_cursor';

-- 索引
CREATE INDEX handled_messages_actor_at on handled_messages(actor,at);
