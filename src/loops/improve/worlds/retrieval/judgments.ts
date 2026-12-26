import { dbTurn } from "../../../../core/db.ts";
import { seqMap } from "../../../../core/seq.ts";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { json, now } from "../../../../core/util.ts";
import { linesOf, shared, type Found, type Passage } from "./passages.ts";
import { queryKey, type Query } from "./queries.ts";
import { DEPTH, type ConfigRun } from "./run.ts";

/** 0 不相干，1 沾边，2 有用，3 就是答案（roles/eval-judge.md “判检索结果”）。 */
export type Grade = 0 | 1 | 2 | 3;
/** From here on a result counts as relevant (recall, first relevant result). */
export const RELEVANT = 2;
export type Judged = Passage & { grade: Grade; reason: string };
export type Candidate = Found & { text: string };
/** One batch of candidates of one query; null where it gave no usable grade. It throws when it could not be asked. */
export type Judge = (query: Query, candidates: Candidate[]) => Promise<({ grade: Grade; reason: string } | null)[]>;

/** A line of the file: one batch as it was judged. Plain text, so that a complete deletion finds what it quotes (context/erasure/traces.ts). */
type Line = { query: string; by: string; at: string; judged: Judged[] };
export const judgmentsFile = (evals: string, world: string) => join(evals, "retrieval", world, "judgments.jsonl");
/**
 * Past this it goes on in `judgments-2.jsonl` and so on. A complete deletion skips a file of more than 8 MB, and takes
 * a file with something of it whole: in parts nothing is skipped, and only one part has to be judged again.
 */
const PART = 4 * 1024 * 1024;
/** By number; one in the middle may be gone. */
const partsOf = (file: string) => (existsSync(dirname(file)) ? readdirSync(dirname(file)) : []).flatMap((n) => { const m = /^judgments(?:-(\d+))?\.jsonl$/.exec(n); return m ? [Number(m[1] ?? 1)] : []; }).sort((a, b) => a - b);
const partFile = (file: string, n: number) => (n === 1 ? file : join(dirname(file), `judgments-${n}.jsonl`));

export function openJudgments(file: string, size = PART) {
  const byQuery = new Map<string, Map<string, Judged>>(), judges = new Map<string, number>();
  const put = (l: Line) => {
    const of = byQuery.get(l.query) ?? byQuery.set(l.query, new Map()).get(l.query)!;
    for (const j of l.judged) of.set(`${j.kind}:${j.hash}:${j.from}-${j.to}`, j);
    judges.set(l.by, (judges.get(l.by) ?? 0) + l.judged.length);
  };
  // A line cut short by a crash is judged again.
  for (const n of partsOf(file)) for (const text of readFileSync(partFile(file, n), "utf8").split("\n")) { const l = json<Line | null>(text, null); if (l) put(l); }
  return {
    /** Who graded how many. */
    judges,
    of: (query: string): Judged[] => [...(byQuery.get(queryKey(query))?.values() ?? [])],
    find: (query: string, p: Passage): Grade | null => gradeOf(p, byQuery.get(queryKey(query))),
    add(query: string, by: string, judged: Judged[]) {
      const line: Line = { query: queryKey(query), by, at: now(), judged };
      mkdirSync(dirname(file), { recursive: true });
      const last = partsOf(file).at(-1) ?? 1, full = existsSync(partFile(file, last)) && statSync(partFile(file, last)).size >= size;
      appendFileSync(partFile(file, full ? last + 1 : last), JSON.stringify(line) + "\n");
      put(line);
    },
  };
}
export type Judgments = ReturnType<typeof openJudgments>;

/**
 * The grade of a passage: its own, or what the pieces judged before say of it when the same text is cut differently.
 * A relevant piece says so of a passage that holds most of it; an irrelevant one speaks for every line it covers. The
 * rest is unknown: null while a fifth of the passage or more has not been looked at, unless it holds an answer already.
 */
function gradeOf(p: Passage, judged?: ReadonlyMap<string, Judged>): Grade | null {
  if (!judged) return null;
  const own = judged.get(`${p.kind}:${p.hash}:${p.from}-${p.to}`);
  if (own || p.kind !== "material") return own?.grade ?? null;
  const pieces = [...judged.values()].filter((j) => (j.grade ? shared(j, p) * 3 >= linesOf(j) * 2 : shared(j, p) > 0));
  const best = pieces.reduce<Grade>((g, j) => (j.grade > g ? j.grade : g), 0);
  if (best === 3) return best;
  const seen = new Set<number>();
  for (const j of pieces) for (let l = Math.max(j.from, p.from); l <= Math.min(j.to, p.to); l++) seen.add(l);
  return seen.size * 5 > linesOf(p) * 4 ? best : null;
}

/** The first `DEPTH` results of every configuration, each passage once, in an order that says nothing of its rank. */
function pooled(runs: readonly ConfigRun[], i: number): Found[] {
  const out = new Map<string, Found>();
  for (const r of runs) for (const f of r.answers[i].found.slice(0, DEPTH)) out.set(`${f.kind}:${f.hash}:${f.from}-${f.to}`, f);
  return [...out].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, f]) => f);
}

const BATCH = 10;
/** Batches in a row without a single grade before it stops: the judge is out of quota or cannot start. */
const GIVE_UP = 5;

/** Judge what the configurations found and nobody has judged yet; without a judge, only count it. */
export async function judgePool(judgments: Judgments, queries: readonly Query[], runs: readonly ConfigRun[], o: { judge?: Judge; by?: string; text: (f: Found, query: string) => string | Promise<string>; parallel?: number }): Promise<{ pooled: number; added: number; left: number }> {
  const pools = queries.map((_, i) => pooled(runs, i));
  const open = () => pools.map((pool, i) => pool.filter((f) => judgments.find(queries[i].text, f) === null));
  let added = 0, barren = 0, why = "回答里没有能用的分数";
  const { judge } = o;
  if (judge) {
    const jobs = open().flatMap((list, i) => Array.from({ length: Math.ceil(list.length / BATCH) }, (_, n) => ({ q: queries[i], batch: list.slice(n * BATCH, (n + 1) * BATCH) })));
    const work = async () => {
      for (let job = jobs.shift(); job; job = jobs.shift()) {
        const { q, batch } = job, grades = await judge(q, await seqMap(batch, async (f) => ({ ...f, text: await o.text(f, q.text) }))).catch((e: Error) => { why = e.message; return []; });
        const judged = batch.flatMap(({ kind, hash, from, to }, n) => (grades[n] ? [{ kind, hash, from, to, ...grades[n] }] : []));
        barren = judged.length ? 0 : barren + 1;
        if (barren >= GIVE_UP) jobs.length = 0;
        if (barren >= GIVE_UP) throw new Error(`评判连续 ${GIVE_UP} 批没有给出分数，先停下（${why}）。已经判的都存了，再跑只补没判的`);
        if (!judged.length) continue;
        judgments.add(q.text, o.by ?? "", judged);
        added += judged.length;
      }
    };
    await Promise.all(Array.from({ length: o.parallel ?? 1 }, () => dbTurn(() => work())));
  }
  return { pooled: pools.reduce((n, p) => n + p.length, 0), added, left: open().reduce((n, p) => n + p.length, 0) };
}
