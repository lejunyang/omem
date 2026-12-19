-- 由 node scripts/sql-pg-migration.ts 286 生成：SQLite 迁移第 286 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 286。

-- 索引
drop index if exists "decision_send_samples_at";

-- 删掉的表
drop table if exists "decision_send_samples";
