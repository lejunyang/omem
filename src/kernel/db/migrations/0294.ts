/** 聊天连续读空的次数和会自动到期的精读设置。 */
export const v294: readonly string[] = [
  `alter table sources add column reading_empty integer not null default 0;
   create index sources_reading_empty on sources(reading_empty);
   create index memories_run on memories(run_id);
   create index source_findings_run on source_findings(run_id);
   create index distill_nominations_run on distill_nominations(run_id);
   create index item_changes_run on item_changes(run_id);
   create index item_update_proposals_run on item_update_proposals(run_id);
   create table source_reading_pace (
     source_id text primary key references sources(id) on delete cascade,
     user_id text not null,
     tier text not null,
     condition text,
     reason text not null,
     expires_at text not null,
     run_id text,
     cancelled_at text
   );`,
];
