/**
 * Rebuild the citation-state index with `deleted_at` last. Right after `id` it matched every
 * `id = ? and deleted_at is null` lookup, and SQLite then passed over the primary key: the folder
 * spot check read the whole space once per sampled title.
 */
export const v326: readonly string[] = [
  `drop index sources_cite_state;
  create index sources_cite_state on sources(id, hash, kind, deleted_at);`,
];
