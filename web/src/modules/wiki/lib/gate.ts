/**
 * 一页该不该单独成页（docs/v2/context/wiki-outline.md 第 4 节）在网页上的样子。
 * 服务端在 src/context/wiki/outline/gate.ts（新写的页）和 sweep.ts（已发布的页）。
 */
export type PageGate = { verdict: "keep" | "merge" | "drop"; /** 并进哪一页。 */ page?: string; reason: string; quote: string };
/** 判了不单独成页的写作运行，输出里的 `gate`。 */
export type HeldGate = PageGate & { mergeRun?: string; publishRun?: string };
export type DraftPage = { slug: string; title: string; summary: string; body: string };
/** 一批写作的汇报里没有单独成页的一条。 */
export type HeldEntry = { slug: string; title: string; runId: string; into?: { slug: string; title: string }; reason: string };

/** 看已发布的页那次运行的输出。`gates` 是已经判了的，`judged` 是这次排到的。 */
export type SweepOutput = { items?: (PageGate & { slug: string; title: string })[]; judged?: string[]; gates?: Record<string, PageGate>; left?: number };
/** 一次看不完的空间要接着看几次：`outputs` 是看完的几次，新的在前，把这一圈的合成一份清单。 */
export function sweepLap(outputs: SweepOutput[]): SweepOutput {
  const end = outputs.findIndex((o, i) => i > 0 && !o.left), lap = outputs.slice(0, end < 0 ? undefined : end).reverse();
  return { items: lap.flatMap((o) => o.items ?? []), judged: lap.flatMap((o) => o.judged ?? []), gates: Object.assign({}, ...lap.map((o) => o.gates)), left: outputs[0]?.left };
}
/** 看完之后说什么：看了几页、挑出几页，还有多少没看。 */
export function sweepText(o: SweepOutput): { title: string; hint: string } {
  const seen = Object.keys(o.gates ?? {}).length, found = o.items?.length ?? 0, missed = (o.judged?.length ?? 0) - seen;
  return {
    title: found ? `看了 ${seen} 页，其中 ${found} 页可以不单独成页` : `看了 ${seen} 页，都该单独成页`,
    hint: [missed > 0 ? `另有 ${missed} 页这次没有判出来` : "", o.left ? `还有 ${o.left} 页没看` : "", found ? "页面都没有动，要不要并、要不要删由你定" : ""].filter(Boolean).join("；"),
  };
}
