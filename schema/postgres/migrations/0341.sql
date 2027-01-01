-- 由 node scripts/sql-pg-migration.ts 341 生成：SQLite 迁移第 341 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 341。

-- 索引
CREATE INDEX sources_uri_route on sources(uri,deleted_at,captured_at,space_id);
