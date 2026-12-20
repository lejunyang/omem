export const v297: readonly string[] = [
  `alter table handled_messages add column verdict text check (verdict in ('quiet','notify','answered','owner','escalate'));
  create index handled_messages_actor_at on handled_messages(actor,at);
  delete from kv where key='asks_fts_cursor';`,
];
