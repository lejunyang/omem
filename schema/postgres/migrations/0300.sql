-- 由 node scripts/sql-pg-migration.ts 300 生成：SQLite 迁移第 300 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 300。

-- 索引
CREATE INDEX sources_doc_lookup on sources(space_id, uri, omem_compat.json_extract(meta,'$.token'), omem_compat.json_extract(meta,'$.documentId'), id)
    where kind='doc' and deleted_at is null;
