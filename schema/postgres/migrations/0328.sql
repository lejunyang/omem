-- 由 node scripts/sql-pg-migration.ts 328 生成：SQLite 迁移第 328 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 328。

-- 索引
CREATE INDEX runs_agent_work on runs(omem_compat.json_extract(input, '$.agentWorkId')) where omem_compat.json_extract(input, '$.agentWorkId') is not null;
