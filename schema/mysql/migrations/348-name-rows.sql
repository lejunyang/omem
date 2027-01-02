-- InnoDB 的索引包含全表，没有向量的行本来就按种类取，只添按原名找用的这一条。
create index "search_rows_name" on "search_rows" ("part"(8),"text"(191));

-- 检索行的向量变了，记进 vector_log。
delimiter //

create trigger vector_log_row_insert after insert on search_rows for each row
begin
  if (new.embedding is not null) then
    insert into vector_log(space_id, chunk_id) values ('#rows', new.id);
  end if;
end//

create trigger vector_log_row_delete after delete on search_rows for each row
begin
  if (old.embedding is not null) then
    insert into vector_log(space_id, chunk_id) values ('#rows', old.id);
  end if;
end//

create trigger vector_log_row_update after update on search_rows for each row
begin
  if (not (old.embedding <=> new.embedding) or not (old.kind <=> new.kind) or not (old.item <=> new.item) or not (old.space_id <=> new.space_id) or not (old.live <=> new.live) or not (old.at <=> new.at)) and ((old.embedding is not null or new.embedding is not null) and (not (old.embedding <=> new.embedding) or not (old.kind <=> new.kind) or not (old.item <=> new.item) or not (old.space_id <=> new.space_id) or not (old.live <=> new.live) or not (old.at <=> new.at))) then
    insert into vector_log(space_id, chunk_id) values ('#rows', new.id);
  end if;
end//

delimiter ;
