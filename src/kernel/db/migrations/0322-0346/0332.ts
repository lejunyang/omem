// SQLite 只在查询条件和索引条件一致时用这个索引，四种事件的顺序也要和 insights/yield.ts 一致。
export const v332: readonly string[] = [
  `create index run_yield_events on run_events(run_id, type, at)
   where type in ('tool-write','summary-written','source-read','source-batch');`,
];
