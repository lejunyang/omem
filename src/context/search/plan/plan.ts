/**
 * 一次检索怎么查（docs/v2/context/retrieval-index.md 第 4 节）。每一路各排各的名次，按份数加起来：
 * 份数越大，这一路说了越算，0 或 false 是不用它。
 */
export const ROUTES = {
  fts: "材料按词", text: "页面、记忆等按词", vector: "按意思", asks: "问法", symbol: "代码符号",
  findings: "整理结果", uses: "以往用过", plugins: "插件",
} as const;
export type Route = keyof typeof ROUTES;

/**
 * 按意思找明显强于按词找，所以两种都有时，材料按词的只算半份，它仍然决定得了原名、少见的词和代码标识符。
 * 问法是别人替这页想的问题，写得不准时会把不相干的页顶上来，也算半份。
 */
export const DEFAULT_ROUTES: Record<Route, number> = { fts: 0.5, text: 1, vector: 1, asks: 0.5, symbol: 1, findings: 1, uses: 1, plugins: 1 };

/** 一层检索方式，只写和默认不同的。 */
export type PlanPatch = { routes?: Partial<Record<Route, number | boolean>> };

export function routeWeights(patch: PlanPatch["routes"] = {}): Record<Route, number> {
  const out = { ...DEFAULT_ROUTES };
  for (const [route, w] of Object.entries(patch) as [Route, number | boolean | undefined][]) if (w !== undefined && w !== true) out[route] = Number(w);
  return out;
}
