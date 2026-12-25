-- 由 node scripts/sql-pg-migration.ts 323 生成：SQLite 迁移第 323 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 323。

-- 索引
CREATE INDEX pages_space_slug on pages(space_id, slug);
CREATE INDEX runs_restarted_pending on runs(omem_compat.json_extract(input,'$.restarted.sessionId'))
    where omem_compat.json_extract(input,'$.restarted.sessionId') is not null and omem_compat.json_extract(input,'$.restarted.used') is null;
CREATE INDEX sources_cite_state on sources(id, deleted_at, hash, kind);
