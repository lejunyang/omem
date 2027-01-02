/**
 * 按原名找（src/context/search/rows/names.ts）：一个名字在问题里整个出现才算。几万个名字逐个去对要上百毫秒，
 * 按文字建了索引只要一两毫秒。名字不算向量，不再进“还没有向量”的那份索引，免得每次看还差多少都把它们数一遍。
 */
export const v348: readonly string[] = [
  `create index search_rows_name on search_rows(text) where part = 'name';
  drop index search_rows_pending;
  create index search_rows_pending on search_rows(kind, id) where embedding is null and live = 1 and part <> 'name';`,
];
