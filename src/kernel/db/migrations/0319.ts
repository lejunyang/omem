/**
 * 每条回复样本归谁（docs/v2/loops/mentions.md “每个人自己的”，src/loops/mentions/reply-learn.ts）：分诊、拟回复和回复档位只看这个人自己的。
 * 原有的行：关注的归那个关注的人，事项的归事项的主人，其余都是本人的。
 */
export const v319: readonly string[] = [
  `alter table reply_samples add column user_id text;
  update reply_samples set user_id = coalesce(
    (select c.user_id from listen_contexts c where c.id = reply_samples.context_id),
    (select i.user_id from items i where reply_samples.source = 'item' and i.id = reply_samples.final),
    'owner');`,
];
