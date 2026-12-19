/** 自动汇总档读空的次数单列，常规档降档仍只算原来的次数。只入库后的提示带接收人。 */
export const v296: readonly string[] = [
  `alter table sources add column reading_digest_empty integer not null default 0;
   alter table sources add column reading_store_hint text;`,
];
