/** 记录沉淀提名最近一次连续符合排队条件的起点，旧提名等巡检后再计时。 */
export const v338: readonly string[] = [
  `alter table distill_nominations add column ready_since text`,
];
