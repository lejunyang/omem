/** 群类型、手动固定的精读档位和按天统计精读次数用的索引。 */
export const v292: readonly string[] = [
  `alter table profile_facts add column kind_code text;
   alter table sources add column reading_tier text;
   alter table sources add column reading_tier_by text;
   create index runs_user_finish on runs(user_id,kind,finished_at);`,
];
