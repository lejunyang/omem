-- SQLite 迁移第 348 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 348。

-- 索引
drop index if exists "search_rows_pending";
CREATE INDEX search_rows_pending on search_rows(kind, id) where embedding is null and live = 1 and part <> 'name';
CREATE INDEX search_rows_name on search_rows(text) where part = 'name';
