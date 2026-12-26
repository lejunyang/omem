/**
 * Learn a better order for search results, or for the leads a turn opens with, from what turns used of what they were given
 * (src/context/search/candidates.ts), and say whether it really is better.
 *
 *   node scripts/learn-ranking.ts <omem.db> [--kind search|opening] [--since 2026-12-26] [--out weights.json]
 *
 * The file is only read; give it a copy (a backup), not the library a service is running on. A straight weighing of what is
 * known when ranking: the place in each lane, the reranker's relevance, the age, the kind, whether it is of the space asked in.
 * Weights are fitted on the earlier three quarters of the turns and compared with the order that was served on the later quarter.
 *
 * What is shown first is opened more whatever it is, so an order learned from that leans to the one that was served, and the
 * comparison is kind to the old order. To lean less, a used one counts as better only than those above it that were passed
 * over and the next one below, not than a tail nobody looked at.
 */
import { writeFileSync } from "node:fs";
import { all, openSqliteFile, type Db } from "../src/core/db.ts";
import { unpackCandidates, type Candidate } from "../src/context/search/candidates.ts";

export type Search = { runId: string; shown: number; list: (Candidate & { kind: string; here: boolean })[]; grade: Map<number, number> };
type Vector = Map<string, number>;

/** Each about 0 to 1, so that the weights can be read against each other. */
export function featuresOf(c: Search["list"][number]): Vector {
  const out: Vector = new Map([[`种类 ${c.kind}`, 1]]);
  for (const [lane, place] of Object.entries(c.lanes)) {
    out.set(`${lane} 找到`, 1);
    out.set(`${lane} 靠前`, 1 / Math.log2(2 + place));
  }
  if (c.rerank !== null && c.rerank !== undefined) {
    out.set("重排看过", 1);
    out.set("重排相关", c.rerank);
  }
  if (c.age !== null && c.age !== undefined) out.set("旧", Math.min(1, Math.log1p(c.age) / Math.log(366)));
  if (c.here) out.set("本空间", 1);
  return out;
}

const dot = (w: Vector, x: Vector) => { let s = 0; for (const [k, v] of x) s += (w.get(k) ?? 0) * v; return s; };

/** Pairs of places [better, worse] a search teaches. */
export function pairsOf(s: Search): [number, number][] {
  const out: [number, number][] = [];
  for (const [i, g] of s.grade) {
    for (let j = 0; j < Math.min(i, s.shown); j++) if ((s.grade.get(j) ?? 0) < g) out.push([i, j]);
    if (i + 1 < s.shown && !s.grade.has(i + 1)) out.push([i, i + 1]);
  }
  return out;
}

/** Logistic regression on the pairs' differences, each search counting once however many pairs it has. */
export function fit(searches: readonly Search[], { rounds = 300, rate = 0.5, l2 = 0.002 } = {}): Vector {
  const rows = searches.flatMap((s) => {
    const x = s.list.map(featuresOf), pairs = pairsOf(s);
    return pairs.map(([a, b]) => {
      const d: Vector = new Map(x[a]);
      for (const [k, v] of x[b]) d.set(k, (d.get(k) ?? 0) - v);
      return { d: [...d].filter(([, v]) => v !== 0), n: 1 / pairs.length };
    });
  });
  const w: Vector = new Map(), seen: Vector = new Map(), total = rows.reduce((t, r) => t + r.n, 0) || 1;
  // Adagrad on the whole set: few features, and the same answer every time.
  for (let i = 0; i < rounds; i++) {
    const g: Vector = new Map();
    for (const { d, n } of rows) {
      let s = 0;
      for (const [k, v] of d) s += (w.get(k) ?? 0) * v;
      const miss = n / (1 + Math.exp(s)) / total;
      for (const [k, v] of d) g.set(k, (g.get(k) ?? 0) - miss * v);
    }
    for (const [k, v] of g) {
      const at = v + l2 * (w.get(k) ?? 0), was = (seen.get(k) ?? 0) + at * at;
      seen.set(k, was);
      w.set(k, (w.get(k) ?? 0) - (rate * at) / (Math.sqrt(was) + 1e-9));
    }
  }
  return w;
}

/** nDCG@10 and the reciprocal place of the first used one, of an order given as places in the list; and how many of the used ones it shows. */
function measure(s: Search, order: readonly number[]) {
  const gain = (g: number) => 2 ** g - 1, cut = (list: readonly number[]) => list.slice(0, 10).reduce((t, g, i) => t + gain(g) / Math.log2(i + 2), 0);
  const got = order.map((i) => s.grade.get(i) ?? 0), first = got.findIndex((g) => g > 0);
  return { ndcg: cut(got) / cut([...s.grade.values()].sort((a, b) => b - a)), first: first < 0 ? 0 : 1 / (first + 1), shown: got.slice(0, s.shown).filter((g) => g > 0).length / s.grade.size };
}
export type Measures = ReturnType<typeof measure>;

/** Mean of each measure for the order served and the one learned, and the range the difference lies in 95 times of 100 (turns drawn again). */
export function compare(searches: readonly Search[], w: Vector) {
  const rows = searches.map((s) => {
    const score = s.list.map((c) => dot(w, featuresOf(c))), places = s.list.map((_, i) => i);
    return { run: s.runId, was: measure(s, places), now: measure(s, places.toSorted((a, b) => score[b] - score[a] || a - b)) };
  });
  const runs = new Map<string, typeof rows>();
  for (const r of rows) runs.set(r.run, [...(runs.get(r.run) ?? []), r]);
  const ids = [...runs.keys()], mean = (list: typeof rows, f: (r: (typeof rows)[number]) => number) => list.reduce((t, r) => t + f(r), 0) / (list.length || 1);
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  return Object.fromEntries((["ndcg", "first", "shown"] as const).map((k) => {
    const diffs = Array.from({ length: 500 }, () => mean(ids.flatMap(() => runs.get(ids[Math.floor(next() * ids.length)])!), (r) => r.now[k] - r.was[k])).sort((a, b) => a - b);
    return [k, { was: mean(rows, (r) => r.was[k]), now: mean(rows, (r) => r.now[k]), from: diffs[12] ?? 0, to: diffs[487] ?? 0 }];
  })) as Record<keyof Measures, { was: number; now: number; from: number; to: number }>;
}

export async function readSearches(db: Db, kind: string, since: string): Promise<Search[]> {
  const kinds = new Map((await all<{ id: string; kind: string; space: string }>(db, "select id, kind, space_id space from sources")).map((r) => [`src:${r.id}`, r]));
  return (await all<{ run_id: string; shown: number; list: string; used: string; space: string | null }>(db,
    `select c.run_id, c.shown, c.list, c.used, r.space_id space from search_candidates c join runs r on r.id = c.run_id
     where c.kind = ? and c.at >= ? and c.used is not null and c.used <> '[]' order by c.at`, kind, since)).map((r) => ({
    runId: r.run_id, shown: r.shown, grade: new Map(JSON.parse(r.used) as [number, number][]),
    list: unpackCandidates(r.list).map((c) => {
      const s = kinds.get(c.ref);
      return { ...c, kind: s?.kind ?? (c.ref.startsWith("page:") ? "页面" : c.ref.startsWith("mem:") ? "记忆" : "已删"), here: (s?.space ?? /^page:([^/]+)/.exec(c.ref)?.[1]) === r.space };
    }),
  }));
}

if (process.argv[1]?.replaceAll("\\", "/").endsWith("scripts/learn-ranking.ts")) {
  const args = process.argv.slice(2), opt = (name: string, fallback: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const db = openSqliteFile(args[0], { readOnly: true }), searches = await readSearches(db, opt("--kind", "search"), opt("--since", ""));
  const runs = [...new Set(searches.map((s) => s.runId))], early = new Set(runs.slice(0, Math.floor(runs.length * 0.75)));
  const learn = searches.filter((s) => early.has(s.runId)), test = searches.filter((s) => !early.has(s.runId));
  console.log(`有结果的 ${searches.length} 次，来自 ${runs.length} 轮；学 ${learn.length} 次，量 ${test.length} 次。`);
  if (test.length < 200) console.log("量的不到 200 次，差多少说不准：再攒一阵。");
  const w = fit(learn), said = compare(test, w), pct = (x: number) => (100 * x).toFixed(1);
  for (const [k, name] of [["ndcg", "nDCG@10"], ["first", "第一条用上的排第几（倒数）"], ["shown", "用上的有多少在给出的里面"]] as const)
    console.log(`${name}：现在 ${pct(said[k].was)}，学的 ${pct(said[k].now)}，差 ${pct(said[k].now - said[k].was)}（${pct(said[k].from)} 到 ${pct(said[k].to)}）`);
  for (const [k, v] of [...w].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))) console.log(`  ${v.toFixed(2).padStart(6)}  ${k}`);
  if (args.includes("--out")) writeFileSync(opt("--out", ""), JSON.stringify(Object.fromEntries(w), null, 2));
  db.close();
}
