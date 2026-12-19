/** 同一道题的各级回答共用 group_id。原先每道题只有一行，保留为采用的结论。 */
export const v293: readonly string[] = [
  `alter table decisions add column group_id text;
   alter table decisions add column tier integer;
   alter table decisions add column shadow integer not null default 0;
   alter table decisions add column adopted integer not null default 1;
   alter table decisions add column task text;
   alter table decisions add column stop_choice text;
   create index decisions_group on decisions(group_id, adopted);`,
];
