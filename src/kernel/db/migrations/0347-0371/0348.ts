/**
 * 按原名找（src/context/search/rows/names.ts）：一个名字在问题里整个出现才算。几万个名字逐个去对要上百毫秒，
 * 按文字建了索引只要一两毫秒。名字不算向量，不再进“还没有向量”的那份索引，免得每次看还差多少都把它们数一遍。
 *
 * 检索行的向量留在读进程的内存里（src/context/search/rows/held.ts）。哪几行变了记进 vector_log，和片段的各个空间分开，
 * 都记在 #rows 名下；每次建索引都会把一行的各列重写一遍，真变了的才记。
 */
export const v348: readonly string[] = [
  `create index search_rows_name on search_rows(text) where part = 'name';
  drop index search_rows_pending;
  create index search_rows_pending on search_rows(kind, id) where embedding is null and live = 1 and part <> 'name';
  create trigger vector_log_row_insert after insert on search_rows when new.embedding is not null begin
    insert into vector_log(space_id, chunk_id) values ('#rows', new.id);
  end;
  create trigger vector_log_row_delete after delete on search_rows when old.embedding is not null begin
    insert into vector_log(space_id, chunk_id) values ('#rows', old.id);
  end;
  create trigger vector_log_row_update after update of embedding, kind, item, space_id, live, at on search_rows
    when (old.embedding is not null or new.embedding is not null)
      and (old.embedding is not new.embedding or old.kind is not new.kind or old.item is not new.item
        or old.space_id is not new.space_id or old.live is not new.live or old.at is not new.at) begin
    insert into vector_log(space_id, chunk_id) values ('#rows', new.id);
  end;`,
];
