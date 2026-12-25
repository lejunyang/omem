-- 由 node scripts/sql-pg-migration.ts 326 生成：SQLite 迁移第 326 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 326。

-- 索引
drop index if exists "sources_cite_state";
CREATE INDEX sources_cite_state on sources(id, hash, kind, deleted_at);
