/** Page citations keep the original source id; entry identity is populated by the page indexer. */
export const v284: readonly string[] = [
  `alter table page_cites add column entry_id text;`,
];
