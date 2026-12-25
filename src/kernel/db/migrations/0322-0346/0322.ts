/**
 * 检索多出来的两路（docs/v2/context/recall.md）：
 * - `page_vectors`：一页的标题摘要和正文各段的向量，`hash` 和页面的对不上就重算。
 * - `search_uses`：一轮里搜过的话，配上那一轮回答引用、途中打开过的材料，下次问得相近时先想到它们。和检索记录一样保留三个月。
 *   已有的检索记录补进来（每轮前六次搜索；引用取回答里的，打开的取检索记录里的），向量随后在后台算。
 * 都只属于本机，不随拉取走。
 */
export const v322: readonly string[] = [
  `create table page_vectors (page_id text primary key, space_id text not null, hash text not null, sections text not null, embedding blob not null);
  create index page_vectors_space on page_vectors(space_id);
  create index pages_hash on pages(id, hash);
  create table search_uses (
    id integer primary key, run_id text not null, user_id text not null, conversation_id text, at text not null, text text not null,
    cited text not null default '[]', opened text not null default '[]', embedding blob, unique(run_id, text)
  );
  create index search_uses_at on search_uses(at);
  create index search_uses_conversation on search_uses(conversation_id);
  create index search_uses_pending on search_uses(id) where embedding is null;
  create index search_uses_embedded on search_uses(at) where embedding is not null;
  insert into search_uses(run_id, user_id, conversation_id, at, text, cited, opened)
    with cites as (
      select m.run_id, json_group_array(distinct c.source_id) ids from source_cites c join messages m on m.id = substr(c.ref, 5)
      where c.kind = 'answer' and c.ref like 'msg:%' and m.run_id is not null group by m.run_id
    ), opens as (
      select l.run_id, json_group_array(distinct substr(o.value, 5)) ids from search_log l, json_each(l.opened) o where o.value like 'src:%' group by l.run_id
    ), asked as (
      select l.run_id, l.user_id, l.query, min(l.at) at, row_number() over (partition by l.run_id order by min(l.at)) n
      from search_log l where l.purpose = 'answer' and l.query <> '' group by l.run_id, l.user_id, l.query
    )
    select a.run_id, a.user_id, coalesce(json_extract(r.input, '$.conversationId'), json_extract(r.input, '$.threadId')), a.at, a.query, coalesce(c.ids, '[]'), coalesce(o.ids, '[]')
    from asked a join runs r on r.id = a.run_id left join cites c on c.run_id = a.run_id left join opens o on o.run_id = a.run_id
    where a.n <= 6 and r.kind <> 'guest' and (c.ids is not null or o.ids is not null);`,
];
