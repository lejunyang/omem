/**
 * 一份索引（docs/v2/context/retrieval-index.md）：页面、记忆、需求点能被找到的文字合进 search_rows，取代三张全文表、
 * 它们的编号对照，和问法、页面两张向量表。问法和记忆的向量原样搬过来，不用重算；搬来的行版本是空的，
 * 启动后由后台对账补齐其余的列（src/context/search/rows/store.ts）。页面正文的向量原来没存是哪段文字，重新算。
 */
export const v346: readonly string[] = [
  `create table search_rows (
    id integer primary key,
    kind text not null,                       -- 种类，属于子类的写子类
    item text not null,                       -- 条目编号：页面、记忆、需求点的 id
    part text not null,                       -- title | body | ask | note | used | name
    space_id text not null,
    section text not null default '',
    live integer not null default 1,          -- 0：已经失效，只在含历史的检索里查
    at text not null,
    version text not null,
    title text not null default '',
    also text not null default '',            -- 只给关键词用的字：路径、标签
    text text not null,
    place text,                               -- {heading, from, to}
    embedding blob
  );
  insert into search_rows(kind, item, part, space_id, at, version, text, embedding)
    select case target_type when 'page' then 'pages' else 'memory' end, target_id, 'ask', space_id, '', '', ask, embedding
    from ask_vectors where embedding is not null;
  insert into search_rows(kind, item, part, space_id, at, version, title, text, embedding)
    select 'memory', id, 'body', space_id, created_at, '', subject, content, embedding from memories where embedding is not null;
  create index search_rows_item on search_rows(kind, item);
  create index search_rows_space on search_rows(space_id, kind);
  create index search_rows_pending on search_rows(kind, id) where embedding is null and live = 1;
  create index search_rows_embedded on search_rows(space_id) where embedding is not null;
  create virtual table rows_fts using fts5(title, body, content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 2");
  drop trigger asks_pages_insert;
  drop trigger asks_pages_update;
  drop trigger asks_pages_delete;
  drop trigger asks_memories_insert;
  drop trigger asks_memories_update;
  drop trigger asks_memories_delete;
  drop table ask_vectors;
  drop table page_vectors;
  drop table pages_fts;
  drop table memories_fts;
  drop table reqs_fts;
  drop table page_rowids;
  drop table memory_rowids;
  drop table req_rowids;
  drop index memories_unembedded;
  drop index memories_embedded;
  alter table memories drop column embedding;`,
];
