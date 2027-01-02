/**
 * 一次检索怎么查（docs/v2/context/retrieval-index.md 第 4 节）。每一路各排各的名次，按份数加起来：份数越大，这一路说了越算，
 * 0 或 false 是不用它。全局、空间、栏目和这一次各写一份 `PlanPatch`，只写和上一层不同的。
 */
export const ROUTES = {
  fts: "材料按词", text: "页面、记忆等按词", vector: "按意思", asks: "问法", names: "按原名", symbol: "代码符号",
  findings: "整理结果", uses: "以往用过", plugins: "插件",
} as const;
export type Route = keyof typeof ROUTES;

/**
 * 按词和按意思各算一份，材料和别的种类一样：哪一边按词少半份，哪一边就整片排到后面去。公开的问答题上按意思更准，按词算半份
 * 还能好一点；真实的问题里名字、术语和代码标识符多，算一份才找得全（docs/v2/evaluation.md）。
 * 问法是别人替这页想的问题，写得不准时会把不相干的页顶上来，也算半份。一页的正文和问法都是它的意思，两路都找到时
 * 不相加，只算分高的那一路。
 */
export const DEFAULT_ROUTES: Record<Route, number> = { fts: 1, text: 1, vector: 1, asks: 0.5, names: 1, symbol: 1, findings: 1, uses: 1, plugins: 1 };

/**
 * 一类内容怎么查：算几份，一次最多几条，只要最近多少天的。`halfLife`：份量有一半看新旧，过这么多天这一半就减半，
 * 所以再旧也还有一半；`added`：材料的新旧从收进来那天算，不看后来改没改。`routes`：只由这几路找它，不写是都找。
 */
export type KindPlan = { weight?: number; max?: number; days?: number; halfLife?: number; added?: boolean; routes?: readonly Route[] };
export type PlanPatch = {
  routes?: Partial<Record<Route, number | boolean>>;
  /**
   * 按整份排，一份材料、一页只算一次：每类东西在每种找法里各排各的，只取前这么多份，再按名次合到一起。平时按段排；
   * 每份只要一行、又同时查好几类时用它，一份长文档的很多段就挤不掉别的。
   */
  whole?: number;
  /** 按种类的名字（scope.ts）。小类写了的以小类为准，没写的用大类的。false 是不查。 */
  kinds?: Readonly<Record<string, KindPlan | false>>;
  /** 重排读几条，false 不重排。 */
  rerank?: number | false;
  /** 发起的那个空间自己的内容乘几。 */
  here?: number;
};

export function routeWeights(patch: PlanPatch["routes"] = {}): Record<Route, number> {
  const out = { ...DEFAULT_ROUTES };
  for (const [route, w] of Object.entries(patch) as [Route, number | boolean | undefined][]) if (w !== undefined && w !== true) out[route] = Number(w);
  return out;
}

/** 后面的盖前面的，逐项盖：前面说了不查的，后面写明份数才算重新查，只说最多几条的还是不查。 */
export function mergePlans(...layers: (PlanPatch | undefined)[]): PlanPatch {
  const out: PlanPatch = {};
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.routes) out.routes = { ...out.routes, ...layer.routes };
    if (layer.kinds) {
      const kinds: Record<string, KindPlan | false> = { ...out.kinds };
      for (const [name, k] of Object.entries(layer.kinds)) kinds[name] = k && { ...(kinds[name] === false ? { weight: 0 } : kinds[name]), ...k };
      out.kinds = kinds;
    }
    if (layer.whole !== undefined) out.whole = layer.whole;
    if (layer.rerank !== undefined) out.rerank = layer.rerank;
    if (layer.here !== undefined) out.here = layer.here;
  }
  return out;
}
