import type { App } from "../../../../core/app.ts";
import { now } from "../../../../core/util.ts";
import { routeWeights } from "../../../../context/search/plan/plan.ts";
import { searchScope } from "../../../../context/search/plan/scope.ts";
import { embeddingStatus } from "../../../../context/search/vectors/embeddings.ts";
import { checkAccess, type AccessCheck } from "./access.ts";
import { judgePool, RELEVANT, type Judge, type Judgments } from "./judgments.ts";
import { layers, LOSSES, type Layers, type Loss } from "./layers.ts";
import { compare, median, scoreList, summarize, type Comparison, type Difference, type Score, type Summary } from "./metrics.ts";
import type { Line } from "../results.ts";
import { KINDS, passageText, type Kind } from "./passages.ts";
import { GROUPS, type Query, type QueryGroup } from "./queries.ts";
import { runConfig, type ConfigRun, type RetrievalConfig } from "./run.ts";

type ConfigFigures = {
  key: string; label: string; all: Summary; groups: Partial<Record<QueryGroup, Summary>>; kinds: Record<Kind, Summary>;
  /** Queries the library has no answer to: results given on average, and how many of these queries got one judged relevant. */
  none: { queries: number; results: number; answered: number } | null;
  /** Results by the route that brought them, over the first 20 of every query. */
  via: Record<string, number>; medianMs: number | null;
  /** Queries with a part of the search missing even the second time. */
  late: { id: string; parts: string[] }[];
};
export type Report = {
  world: string; at: string; /** The moment the queries were asked at, when the clock was set to one. */ asOf?: string; judged: { pooled: number; added: number; left: number; by: Record<string, number> };
  configs: ConfigFigures[]; layers: Layers | null; compared: Comparison[]; access: AccessCheck | null; warnings: string[];
  queries: (Query & { results: Record<string, { score: Score; found: { id: string; lines: string; via: string[]; grade: number | null }[] }> })[];
};

/** A judge reads this much of a candidate. */
const READ = 2000;

/** Run the configurations, have what is new judged, and work out every figure. The first configuration is what the others are compared with. */
export async function measure(app: App, o: { world: string; queries: Query[]; configs: RetrievalConfig[]; judgments: Judgments; judge?: Judge; by?: string; parallel?: number; reader?: string }): Promise<Report> {
  const { queries, judgments } = o, runs: ConfigRun[] = [];
  for (const c of o.configs) runs.push(await runConfig(app, queries, c));
  const pool = await judgePool(judgments, queries, runs, { judge: o.judge, by: o.by, parallel: o.parallel, text: (f, q) => passageText(app, f, q, READ) });
  const asked = queries.map((q, i) => ({ q, i })), answerable = asked.filter((x) => x.q.group !== "none"), nothing = asked.filter((x) => x.q.group === "none");
  const any = queries.some((q) => judgments.of(q.text).length), real = answerable.map((x) => x.q);
  const onReal = runs.map((r) => ({ ...r, answers: answerable.map((x) => r.answers[x.i]) }));
  const figures = runs.map((r): ConfigFigures => {
    const score = (list: typeof asked, kind?: Kind) => summarize(list.map(({ q, i }) => scoreList(judgments, q.text, r.answers[i].found, kind)));
    const via: Record<string, number> = {};
    for (const a of r.answers) for (const f of a.found) for (const v of f.via) via[v] = (via[v] ?? 0) + 1;
    return {
      key: r.config.key, label: r.config.label, all: score(answerable),
      groups: Object.fromEntries((Object.keys(GROUPS) as QueryGroup[]).flatMap((g) => { const list = answerable.filter((x) => x.q.group === g); return list.length ? [[g, score(list)]] : []; })),
      kinds: Object.fromEntries((Object.keys(KINDS) as Kind[]).map((k) => [k, score(answerable, k)])) as Record<Kind, Summary>,
      none: nothing.length ? { queries: nothing.length, results: nothing.reduce((n, { i }) => n + r.answers[i].found.length, 0) / nothing.length, answered: nothing.filter(({ q, i }) => r.answers[i].found.some((f) => (judgments.find(q.text, f) ?? 0) >= RELEVANT)).length } : null,
      via, medianMs: median(r.answers.map((a) => a.ms)),
      late: r.answers.flatMap((a, i) => (a.late.length ? [{ id: queries[i].id, parts: a.late }] : [])),
    };
  });
  return {
    world: o.world, at: now(), judged: { ...pool, by: Object.fromEntries(judgments.judges) }, configs: figures,
    layers: any ? await layers(app, real, onReal, judgments) : null,
    compared: onReal.slice(1).map((r) => compare(judgments, real, onReal[0], r)),
    access: o.reader === undefined ? null : await checkAccess(app, queries, o.reader),
    warnings: await warnings(app, figures, o.configs),
    queries: queries.map((q, i) => ({ ...q, results: Object.fromEntries(runs.map((r) => [r.config.key, {
      score: scoreList(judgments, q.text, r.answers[i].found),
      found: r.answers[i].found.map((f) => ({ id: f.id, lines: f.from ? `${f.from}-${f.to}` : "", via: f.via, grade: judgments.find(q.text, f) })),
    }])) })),
  };
}

async function warnings(app: App, figures: ConfigFigures[], configs: RetrievalConfig[]) {
  const vectors = await embeddingStatus(app), out: string[] = [];
  if (vectors.provider === "none") out.push("这个库没开向量，用到向量的配置实际只有全文。");
  else {
    if (vectors.pending) out.push(`还有 ${vectors.pending} 段没有向量，用到向量的配置分数偏低。`);
    for (const [i, c] of configs.entries())
      if (routeWeights(c.search?.routes).vector && searchScope({ only: c.search?.only }).materials && !figures[i].via["语义"]) out.push(`“${c.label}”没有一条结果来自向量，先查向量模型能不能用。`);
  }
  for (const f of figures) if (f.late.length) out.push(`“${f.label}”有 ${f.late.length} 题重跑一次后还是缺了一路（${[...new Set(f.late.flatMap((l) => l.parts))].join("、")}），这些题的顺序不可信。`);
  return out;
}

/** The figures as every evaluation has them (results.ts). Worked out by a program, so once will do; how sure a difference is comes from the queries. */
export function retrievalLines(r: Report): Line[] {
  const line = (key: string, label: string, group: string, unit: Line["unit"], better: Line["better"], of: (c: ConfigFigures) => number | null | undefined, differ: (c: Comparison) => Difference | null = () => null): Line => ({
    key, label, group, unit, better, setups: r.configs.map((c) => { const x = of(c); return x === null || x === undefined ? null : { mean: x, low: x, high: x, runs: 1 }; }),
    compared: r.compared.map((c) => { const d = differ(c); return d && d.n ? { diff: d.mean, verdict: d.told ? (d.mean > 0 ? "better" : "worse") : "unclear" } : null; }),
  });
  return [
    line("ndcg10", "nDCG@10", "总分", "number", "more", (c) => c.all.ndcg10, (c) => c.ndcg10), line("recall20", "召回@20", "总分", "share", "more", (c) => c.all.recall20, (c) => c.recall20),
    line("firstAt", "第一条有用的在第几（中位）", "总分", "number", "less", (c) => c.all.firstAt), line("ms", "用时（中位，毫秒）", "总分", "number", "less", (c) => c.medianMs),
    ...(Object.keys(GROUPS) as QueryGroup[]).filter((g) => g !== "none").map((g) => line(`group.${g}`, `nDCG@10：${GROUPS[g]}`, "按查询分开", "number", "more", (c) => c.groups[g]?.ndcg10)),
    ...(Object.keys(KINDS) as Kind[]).map((k) => line(`kind.${k}`, `nDCG@10：只看${KINDS[k]}`, "按结果分开", "number", "more", (c) => c.kinds[k].ndcg10)),
  ].filter((l) => l.setups.some(Boolean));
}

const num = (x: number | null) => (x === null ? "—" : x.toFixed(3)), signed = (x: number) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(3)}`;
const table = (head: string[], rows: (string | number)[][]) => [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
const verdict = (d: Difference) => (!d.n ? "没有可比的题" : `${signed(d.mean)}（${signed(d.low)} 到 ${signed(d.high)}），${d.told ? (d.mean > 0 ? "更好" : "更差") : "没分出来"}`);

/** The report to read; the JSON next to it has every query. */
export function renderReport(r: Report): string {
  const name = new Map(r.configs.map((c) => [c.key, c.label])), scored = r.configs.some((c) => c.all.queries), counts = Object.entries(GROUPS).flatMap(([g, label]) => { const n = r.queries.filter((q) => q.group === g).length; return n ? [`${label} ${n}`] : []; });
  const by = Object.entries(r.judged.by).map(([who, n]) => `${who || "未署名"} ${n} 条`).join("、"), text = new Map(r.queries.map((q) => [q.id, q.text]));
  const groups = (Object.keys(GROUPS) as QueryGroup[]).filter((g) => r.configs.some((c) => c.groups[g])), kinds = (Object.keys(KINDS) as Kind[]).filter((k) => r.configs.some((c) => c.kinds[k].queries));
  const cell = (s: Summary | undefined) => (s?.queries ? `${num(s.ndcg10)}（${s.queries}）` : "—");
  return [
    `# 检索评测：${r.world}`,
    `${r.at.slice(0, 16).replace("T", " ")} UTC${r.asOf ? `，时钟拨到 ${r.asOf.slice(0, 16).replace("T", " ")}` : ""}。${r.queries.length} 个查询：${counts.join("、")}。\n\n各配置前 20 名合起来 ${r.judged.pooled} 条，这次新判 ${r.judged.added} 条，还有 ${r.judged.left} 条没判（按不相关算）。${by ? `判分来自：${by}。` : ""}`,
    r.warnings.length ? `## 先看这几条\n\n${r.warnings.map((w) => `- ${w}`).join("\n")}` : "",
    scored ? `## 总分\n\n${table(["配置", "有答案的题", "nDCG@10", "召回@20", "第一条有用的在第几（中位）", "前 20 名里没有有用的", "前 10 名没判的", "用时（中位）"], r.configs.map((c) => [c.label, c.all.queries, num(c.all.ndcg10), num(c.all.recall20), c.all.firstAt ?? "—", c.all.none, c.all.unjudged10, `${c.medianMs} ms`]))}` : "## 总分\n\n还没有判分，只有下面不用判分的部分。",
    r.compared.length ? `## 和“${r.configs[0].label}”比\n\n差值后面括号里是 95% 区间，区间含 0 或题数太少就是没分出来。\n\n${table(["配置", "nDCG@10", "召回@20", "变好 / 变差的题", "前 10 名相同的部分", "前 10 名一模一样的题"], r.compared.map((c) => [name.get(c.b)!, verdict(c.ndcg10), verdict(c.recall20), `${c.ndcg10.better} / ${c.ndcg10.worse}`, `${Math.round(c.shared10 * 100)}%`, c.same10]))}` : "",
    scored ? `## 按查询和结果分开（nDCG@10，括号里是题数）\n\n${table(["配置", ...groups.map((g) => GROUPS[g]), ...kinds.map((k) => `只看${KINDS[k]}`)], r.configs.map((c) => [c.label, ...groups.map((g) => cell(c.groups[g])), ...kinds.map((k) => cell(c.kinds[k]))]))}` : "",
    r.configs.some((c) => c.none) ? `## 库里没有答案的\n\n${table(["配置", "题数", "平均给出几条", "其实有人判成有用的题"], r.configs.map((c) => [c.label, c.none!.queries, c.none!.results.toFixed(1), c.none!.answered]))}` : "",
    r.layers?.relevant ? layersText(r.layers, name) : "",
    `## 结果从哪一路来\n\n${table(["配置", "各路带来的条数（一条可以来自几路）"], r.configs.map((c) => [c.label, Object.entries(c.via).sort((a, b) => b[1] - a[1]).map(([v, n]) => `${v} ${n}`).join("、") || "没有结果"]))}`,
    ...r.compared.filter((c) => c.changed.length).map((c) => `## “${name.get(c.b)}”变化最大的题\n\n${c.changed.map((x) => `- ${signed(x.diff)}　${text.get(x.id)!.replace(/\s+/g, " ").slice(0, 80)}（${x.id}）`).join("\n")}`),
    r.access ? `## 权限\n\n换成“${r.access.reader}”问同一批查询，给了 ${r.access.returned} 条，不该看到的 **${r.access.leaks.length}** 条。${r.access.withheld ? `原来的人看到的结果里有 ${r.access.withheld} 条是这个人不能看的。` : "原来的人看到的结果这个人都能看，这次没有验到什么，换一个权限更小的人。"}${r.access.leaks.length ? `\n\n${r.access.leaks.slice(0, 20).map((l) => `- ${l.type} ${l.id}：${l.why}（${l.query}）`).join("\n")}` : ""}` : "",
  ].filter(Boolean).join("\n\n") + "\n";
}

function layersText(l: Layers, name: Map<string, string>) {
  const share = (n: number) => `${n}（${Math.round((n / l.relevant) * 100)}%）`, moved = l.configs.filter((c) => c.moves);
  return [
    `## 召回\n\n判成有用的一共 ${l.relevant} 处。每一路单独搜，看它的前 20 名里有多少。\n\n${table(["来源", "找回", "只有它找回", "没判的"], l.lanes.map((x) => [x.label, share(x.found), x.alone, x.unjudged]))}`,
    `## 有用的丢在哪一步\n\n${table(["配置", "留在前 20 名", ...Object.values(LOSSES)], l.configs.map((c) => [name.get(c.key)!, share(c.kept), ...(Object.keys(LOSSES) as Loss[]).map((k) => c.lost[k])]))}`,
    moved.length ? `## 重排前后\n\n${table(["配置", "有用的往前", "往后", "没动", "进了前 10", "掉出前 10"], moved.map((c) => [name.get(c.key)!, c.moves!.up, c.moves!.down, c.moves!.same, c.moves!.into10, c.moves!.outOf10]))}` : "",
  ].filter(Boolean).join("\n\n");
}
