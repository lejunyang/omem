-- 由 node scripts/sql-pg-migration.ts 328 生成：SQLite 迁移第 328 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 328。

-- 新列
alter table "source_findings" add column "embedding" bytea;

-- 索引
CREATE INDEX source_findings_embedded on source_findings(created_at) where embedding is not null and superseded_at is null and retracted = 0;
CREATE INDEX source_findings_unembedded on source_findings(created_at) where embedding is null and superseded_at is null and retracted = 0;
