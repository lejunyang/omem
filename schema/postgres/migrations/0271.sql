-- 由 node scripts/sql-pg-migration.ts 271 生成：SQLite 迁移第 271 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 271。

-- 新列
alter table "uidesign_protos" add column "stage" text;
alter table "uidesign_protos" add column "stages" text;
alter table "uidesign_protos" add column "promote" text;
alter table "uidesign_protos" add column "promote_run_id" text;

-- 索引
CREATE INDEX uidesign_protos_promote on uidesign_protos(promote_run_id);
