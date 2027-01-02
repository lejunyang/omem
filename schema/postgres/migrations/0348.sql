-- SQLite 迁移第 348 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 348。

-- 索引
drop index if exists "search_rows_pending";
CREATE INDEX search_rows_pending on search_rows(kind, id) where embedding is null and live = 1 and part <> 'name';
CREATE INDEX search_rows_name on search_rows(text) where part = 'name';

-- 检索行的向量变了，记进 vector_log
-- vector_log_row_delete
create function omem_compat.vector_log_row_delete() returns trigger language plpgsql as $$
begin
  if old.embedding is not null then
  insert into vector_log(space_id, chunk_id) values ('#rows', old.id);
  end if;
  return null;
end $$;

-- vector_log_row_insert
create function omem_compat.vector_log_row_insert() returns trigger language plpgsql as $$
begin
  if new.embedding is not null then
  insert into vector_log(space_id, chunk_id) values ('#rows', new.id);
  end if;
  return null;
end $$;

-- vector_log_row_update
create function omem_compat.vector_log_row_update() returns trigger language plpgsql as $$
begin
  if (old.embedding is not null or new.embedding is not null)
      and (old.embedding, old.kind, old.item, old.space_id, old.live, old.at) is distinct from (new.embedding, new.kind, new.item, new.space_id, new.live, new.at) then
  insert into vector_log(space_id, chunk_id) values ('#rows', new.id);
  end if;
  return null;
end $$;

create trigger vector_log_row_delete after delete on search_rows for each row execute function omem_compat.vector_log_row_delete();
create trigger vector_log_row_insert after insert on search_rows for each row execute function omem_compat.vector_log_row_insert();
create trigger vector_log_row_update after update of embedding, kind, item, space_id, live, at on search_rows for each row execute function omem_compat.vector_log_row_update();
