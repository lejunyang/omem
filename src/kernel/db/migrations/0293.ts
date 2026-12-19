/** 回扫按回答标记帮上忙的记忆，按回答日累计每页帮上忙的次数。 */
export const v293: readonly string[] = [
  `alter table memory_recalls add column helped integer not null default 0;
   create table page_helps (
     space_id text not null, slug text not null, day text not null, n integer not null default 0,
     primary key(space_id, slug, day)
   );`,
];
