import { RELEVANT, type Judged, type Judgments } from "./judgments.ts";
import { sameEvidence, type Found, type Kind } from "./passages.ts";
import type { Query } from "./queries.ts";
import { DEPTH, type ConfigRun } from "./run.ts";

const dcg = (grades: number[]) => grades.reduce((s, g, i) => s + (2 ** g - 1) / Math.log2(i + 2), 0);

/** What a query's judged passages amount to: strongest first, one text cut in several ways counted once. */
export function evidenceOf(judged: readonly Judged[], kind?: Kind): Judged[] {
  const out: Judged[] = [];
  for (const j of judged.filter((x) => x.grade > 0 && (!kind || x.kind === kind)).sort((a, b) => b.grade - a.grade || a.to - a.from - (b.to - b.from)))
    if (!out.some((x) => sameEvidence(x, j))) out.push(j);
  return out;
}

/** Null where nothing relevant is known for the query (only something on the same subject is not an answer to rank). `first`: the place of the first relevant result, null when there is none in the list. */
export type Score = { ndcg10: number | null; recall20: number | null; first: number | null; relevant: number; unjudged10: number; unjudged20: number };

/** One list against the judgements. A result not judged counts as irrelevant; evidence shown again adds nothing. */
export function scoreList(judgments: Judgments, query: string, found: readonly Found[], kind?: Kind): Score {
  const evidence = evidenceOf(judgments.of(query), kind), met = new Set<Judged>();
  const list = found.slice(0, DEPTH).filter((f) => !kind || f.kind === kind), grades = list.map((f) => judgments.find(query, f));
  const gains = list.map((f, i) => {
    const same = evidence.filter((e) => sameEvidence(e, f)), fresh = !same.length || same.some((e) => !met.has(e));
    for (const e of same) met.add(e);
    return fresh ? (grades[i] ?? 0) : 0;
  });
  const relevant = evidence.filter((e) => e.grade >= RELEVANT), ideal = relevant.length ? dcg(evidence.slice(0, 10).map((e) => e.grade)) : 0;
  const first = gains.findIndex((g) => g >= RELEVANT);
  return {
    ndcg10: ideal ? Math.min(1, dcg(gains.slice(0, 10)) / ideal) : null,
    recall20: relevant.length ? relevant.filter((e) => met.has(e)).length / relevant.length : null,
    first: first < 0 ? null : first + 1, relevant: relevant.length,
    unjudged10: grades.slice(0, 10).filter((g) => g === null).length, unjudged20: grades.filter((g) => g === null).length,
  };
}

export const median = (xs: readonly number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)] : null);
const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
/** `queries`: those with an answer in the library. `firstAt`: the middle place of the first relevant result over those with one; `none`: without one in the first 20. */
export type Summary = { queries: number; ndcg10: number | null; recall20: number | null; firstAt: number | null; none: number; unjudged10: number; unjudged20: number };
export function summarize(scores: readonly Score[]): Summary {
  const have = scores.filter((s) => s.relevant), firsts = have.flatMap((s) => s.first ?? []);
  return {
    queries: have.length, ndcg10: mean(have.map((s) => s.ndcg10!)), recall20: mean(have.map((s) => s.recall20!)),
    firstAt: median(firsts), none: have.length - firsts.length,
    unjudged10: scores.reduce((n, s) => n + s.unjudged10, 0), unjudged20: scores.reduce((n, s) => n + s.unjudged20, 0),
  };
}

/** The same numbers every time for the same input (mulberry32). */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type Difference = { n: number; mean: number; low: number; high: number; better: number; worse: number; /** False: the interval holds 0, or there are too few queries to tell. */ told: boolean };
/** Fewer than this and the resampled interval is too narrow to be believed. */
const FEW = 10;
/** The mean of the paired differences with its 95% interval, by resampling the queries. */
export function bootstrap(diffs: readonly number[], times = 10_000): Difference {
  const n = diffs.length, m = mean([...diffs]) ?? 0, next = random(n + 1), means = new Float64Array(n ? times : 1);
  if (n) for (let t = 0; t < times; t++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += diffs[Math.floor(next() * n)];
    means[t] = sum / n;
  }
  means.sort();
  const low = means[Math.floor((means.length - 1) * 0.025)], high = means[Math.ceil((means.length - 1) * 0.975)];
  return { n, mean: m, low, high, better: diffs.filter((d) => d > 0).length, worse: diffs.filter((d) => d < 0).length, told: n >= FEW && (low > 0 || high < 0) };
}

export type Comparison = {
  a: string; b: string; ndcg10: Difference; recall20: Difference;
  /** Without any judgement: how much of the first 10 both share, and in how many queries they are the same list. */
  shared10: number; same10: number;
  /** The queries that changed most, `b` minus `a`. */
  changed: { id: string; diff: number }[];
};
/** `b` against `a`, query by query (positive: `b` is better). */
export function compare(judgments: Judgments, queries: readonly Query[], a: ConfigRun, b: ConfigRun): Comparison {
  const pairs = queries.map((q, i) => ({ q, a: a.answers[i].found, b: b.answers[i].found }));
  const scored = pairs.map((p) => ({ id: p.q.id, a: scoreList(judgments, p.q.text, p.a), b: scoreList(judgments, p.q.text, p.b) }));
  const diffs = (of: (s: Score) => number | null) => scored.flatMap((s) => { const x = of(s.a), y = of(s.b); return x === null || y === null ? [] : [{ id: s.id, diff: y - x }]; });
  const ndcg = diffs((s) => s.ndcg10), key = (f: Found) => `${f.kind}:${f.hash}:${f.from}-${f.to}`;
  const tops = pairs.map((p) => [p.a.slice(0, 10).map(key), p.b.slice(0, 10).map(key)]);
  return {
    a: a.config.key, b: b.config.key, ndcg10: bootstrap(ndcg.map((d) => d.diff)), recall20: bootstrap(diffs((s) => s.recall20).map((d) => d.diff)),
    shared10: mean(tops.map(([x, y]) => (x.length || y.length ? x.filter((k) => y.includes(k)).length / Math.max(x.length, y.length) : 1))) ?? 1,
    same10: tops.filter(([x, y]) => x.length === y.length && x.every((k, i) => k === y[i])).length,
    changed: ndcg.filter((d) => d.diff).sort((x, y) => Math.abs(y.diff) - Math.abs(x.diff)).slice(0, 10),
  };
}
