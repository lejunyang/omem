-- 由 node scripts/sql-pg-migration.ts 347 生成，删列那一段手写：SQLite 迁移第 347 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 347。

-- 数据
insert into search_rows(kind, item, part, space_id, at, version, title, text, embedding)
    select 'findings', f.id, 'note', s.space_id, f.created_at, '', coalesce(f.topic, ''), f.summary, f.embedding
    from source_findings f join sources s on s.id = f.source_id
    where f.embedding is not null and f.superseded_at is null and f.retracted = 0 and s.deleted_at is null order by f.created_at, f.id;
insert into search_rows(kind, item, part, space_id, at, version, text, embedding)
    select 'uses', run_id, 'used', '', at, '', text, embedding from search_uses where embedding is not null order by at, id;

-- 索引
drop index if exists "search_uses_embedded";
drop index if exists "search_uses_pending";
drop index if exists "source_findings_embedded";
drop index if exists "source_findings_unembedded";
drop index if exists "search_rows_embedded";
CREATE INDEX search_rows_embedded on search_rows(kind, space_id) where embedding is not null;

-- 删掉的列
alter table "source_findings" drop column "embedding";
alter table "search_uses" drop column "embedding";
