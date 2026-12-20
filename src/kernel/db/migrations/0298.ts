export const v298: readonly string[] = [
  `update card_interactions set status='expired'
    where status='open' and channel='lark' and (
      purpose in ('mention-reply','mention-reply-rest')
      or (purpose='ask' and json_extract(payload,'$.askId') in (
        select id from asks where status='pending' and json_extract(context,'$.legacyCard') is not null
      ))
    );
  update asks set status='cancelled', answered_at=replace(current_timestamp,' ','T') || '.000Z',
    context=json_set(context,'$.lapsed','旧飞书卡片已失效')
    where status='pending' and json_extract(context,'$.legacyCard') is not null;
  drop index if exists pending_drafts;
  create index pending_drafts on card_interactions(status,created_at desc,purpose);`,
];
