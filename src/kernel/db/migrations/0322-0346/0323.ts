/** Narrow lookups for Wiki citation state and unconsumed restart marks. */
export const v323: readonly string[] = [
  `create index sources_cite_state on sources(id, deleted_at, hash, kind);
  create index pages_space_slug on pages(space_id, slug);
  create index runs_restarted_pending on runs(json_extract(input,'$.restarted.sessionId'))
    where json_extract(input,'$.restarted.sessionId') is not null and json_extract(input,'$.restarted.used') is null;`,
];
