export const DEMAND_DAYS = 30;
const QUERY_COVERAGE = 0.6;

/** 提名和重复页共用同一口径。查询中至少六成的词出现在主题或问法里。 */
export function matchedQueryWords(query: string[], words: Set<string>) {
  const shared = query.filter(word => words.has(word));
  if (shared.length / query.length >= QUERY_COVERAGE) return shared;
}
