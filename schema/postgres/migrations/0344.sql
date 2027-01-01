-- SQLite 迁移第 344 版的 PostgreSQL 升级脚本，手写：SQLite 的索引自带行号，这一版在那边什么都不改，比对不出来。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 344。

-- 索引
drop index if exists "chunks_unembedded";
CREATE INDEX chunks_unembedded on chunks(space_id, id) where embedding is null;
