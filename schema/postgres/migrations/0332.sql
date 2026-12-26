-- 由 node scripts/sql-pg-migration.ts 332 生成：SQLite 迁移第 332 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 332。

-- 索引
CREATE INDEX run_yield_events on run_events(run_id, type, at)
   where type in ('tool-write','summary-written','source-read','source-batch');
