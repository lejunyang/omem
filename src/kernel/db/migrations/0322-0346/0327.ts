/**
 * `search_uses` 记上来自哪里（docs/v2/context/recall.md）：群 `chat:<id>`、规则 `rule:<id>`、流程所在的事项 `item:<id>`。
 * 同一来处下次遇到相近的，开头先列出以前用过的材料。规则和流程以前的运行没有检索记录，从它们读过的材料补进来，
 * 字取触发它的那条消息，没有就取任务正文；向量随后在后台算。
 */
export const v327: readonly string[] = [
  `alter table search_uses add column origin text;
  create index search_uses_origin on search_uses(origin) where origin is not null;
  insert into search_uses(run_id, user_id, origin, at, text, opened)
    select run_id, user_id, origin, at, substr(words, 1, 500), opened from (
      select r.id run_id, coalesce(r.user_id, 'owner') user_id, r.created_at at,
        case when r.kind = 'agent' then 'rule:' || json_extract(r.input, '$.rule.id') else 'item:' || json_extract(r.input, '$.itemId') end origin,
        coalesce(json_extract(r.input, '$.triggers[0].publicSummary'), json_extract(r.input, '$.triggers[0].summary'), json_extract(r.input, '$.task')) words,
        (select json_group_array(distinct json_extract(e.data, '$.source')) from run_events e where e.run_id = r.id and e.type = 'source-read') opened
      from runs r where r.status = 'done'
        and (r.kind = 'agent' and json_extract(r.input, '$.rule.id') is not null or r.kind = 'flow-stage' and json_extract(r.input, '$.itemId') is not null)
    ) x where words <> '' and opened <> '[]';`,
];
