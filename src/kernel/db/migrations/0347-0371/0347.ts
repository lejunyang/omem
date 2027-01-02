/**
 * 整理结果和以往的提问也凭检索行按意思找（docs/v2/context/retrieval-index.md）。现有的向量原样搬进 search_rows，不用重算；
 * 搬来的行版本是空的，引用的行号由启动后的对账补上（src/context/search/rows/store.ts）。
 * 种类多了以后，有向量的行改成先按种类、再按空间排，查一类不用走别的类。
 */
export const v347: readonly string[] = [
  `insert into search_rows(kind, item, part, space_id, at, version, title, text, embedding)
    select 'findings', f.id, 'note', s.space_id, f.created_at, '', coalesce(f.topic, ''), f.summary, f.embedding
    from source_findings f join sources s on s.id = f.source_id
    where f.embedding is not null and f.superseded_at is null and f.retracted = 0 and s.deleted_at is null order by f.created_at, f.id;
  insert into search_rows(kind, item, part, space_id, at, version, text, embedding)
    select 'uses', run_id, 'used', '', at, '', text, embedding from search_uses where embedding is not null order by at, id;
  drop index search_rows_embedded;
  create index search_rows_embedded on search_rows(kind, space_id) where embedding is not null;
  drop index source_findings_unembedded;
  drop index source_findings_embedded;
  drop index search_uses_pending;
  drop index search_uses_embedded;
  alter table source_findings drop column embedding;
  alter table search_uses drop column embedding;`,
];
