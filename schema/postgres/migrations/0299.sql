-- 由 node scripts/sql-pg-migration.ts 299 生成：SQLite 迁移第 299 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 299。

-- 索引
CREATE INDEX run_artifacts_space_run on run_artifacts(space_id, run_id, id);
CREATE INDEX sources_space_visibility on sources(space_id, deleted_at, kind, visibility, id);
CREATE INDEX stored_files_by_target on stored_file_refs(target, origin, name);
