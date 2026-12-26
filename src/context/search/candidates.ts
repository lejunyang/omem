import type { App } from "../../core/app.ts";
import { all, run } from "../../core/db.ts";
import { json, now } from "../../core/util.ts";
import { runDataSince } from "../../kernel/base/retention.ts";

/**
 * What a search chose from (docs/v2/context/recall.md): the candidates in the order they came out, the first `shown` of
 * them given to the agent, each with its place in every lane that found it. Together with what the turn then cited and
 * opened it is what a better order can be learned from (scripts/learn-ranking.ts). Ids and numbers only, no text.
 */
export type Candidate = {
  /** As in search_log: `src:<id>`, `page:<space>/<path>`, `mem:<id>`. */
  ref: string;
  line?: number | null;
  /** Days since it last changed, at the time of the search. */
  age?: number | null;
  /** The lanes joined, with the weights of search.ts or opening.ts. */
  score: number;
  /** The reranker's relevance, where it looked. */
  rerank?: number | null;
  /** Its place in each lane that found it, from 0. */
  lanes: Record<string, number>;
};
/** `search`: the tool; `opening`: the leads a turn starts with. */
export type CandidateKind = "search" | "opening";

const KEPT = 40;
const CITED = 2, OPENED = 1;

/** The lanes' names once, then a flat row for each: ref, line, age, score, rerank, and lane, place for every lane. */
export function packCandidates(list: readonly Candidate[]): string {
  const lanes = [...new Set(list.flatMap((c) => Object.keys(c.lanes)))], no = (n: number | null | undefined, digits: number) => (n === null || n === undefined ? null : Number(n.toFixed(digits)));
  return JSON.stringify({ lanes, list: list.map((c) => [c.ref, c.line ?? null, no(c.age, 1), no(c.score, 6), no(c.rerank, 4), ...Object.entries(c.lanes).flatMap(([lane, place]) => [lanes.indexOf(lane), place])]) });
}
export function unpackCandidates(text: string): Candidate[] {
  const { lanes, list } = json<{ lanes: string[]; list: [string, number | null, number | null, number, number | null, ...number[]][] }>(text, { lanes: [], list: [] });
  return list.map(([ref, line, age, score, rerank, ...at]) => ({ ref, line, age, score, rerank, lanes: Object.fromEntries(at.flatMap((v, i) => (i % 2 ? [] : [[lanes[v], at[i + 1]]]))) }));
}

const DAY = 86_400_000;
/** Days since each changed, of materials and pages; a memory has no age here. */
async function ages(app: App, refs: readonly string[]): Promise<Map<string, number>> {
  const of = (prefix: string) => JSON.stringify(refs.flatMap((r) => (r.startsWith(prefix) ? [r.slice(prefix.length)] : []))), at = Date.now();
  return new Map([
    ...await all<{ ref: string; at: string }>(app.db, "select 'src:' || id ref, captured_at at from sources where id in (select value from json_each(?))", of("src:")),
    ...await all<{ ref: string; at: string }>(app.db, "select 'page:' || id ref, updated_at at from pages where id in (select value from json_each(?))", of("page:")),
  ].map((r) => [r.ref, Math.max(0, (at - Date.parse(r.at)) / DAY)]));
}

/** @apart A row of its own: how old each candidate is may be read a moment before. */
export async function keepCandidates(app: App, runId: string, kind: CandidateKind, shown: number, list: readonly Candidate[]) {
  const kept = list.slice(0, KEPT), age = await ages(app, kept.map((c) => c.ref));
  await run(app.db, "insert into search_candidates(run_id, at, kind, shown, list) values(?,?,?,?,?)", runId, now(), kind, Math.min(shown, kept.length),
    packCandidates(kept.map((c) => ({ ...c, age: age.get(c.ref) ?? null }))));
}

/** The turn is over: which of each search's candidates it cited or opened, as places in the list with 2 or 1. */
export async function settleCandidates(app: App, runId: string, cited: ReadonlySet<string>, opened: ReadonlySet<string>) {
  for (const r of await all<{ id: number; list: string }>(app.db, "select id, list from search_candidates where run_id = ? and used is null", runId))
    await run(app.db, "update search_candidates set used = ? where id = ?",
      JSON.stringify(unpackCandidates(r.list).flatMap(({ ref }, i) => (cited.has(ref) ? [[i, CITED]] : opened.has(ref) ? [[i, OPENED]] : []))), r.id);
}

/** Kept as long as the searches themselves (kernel/base/retention.ts). */
export const pruneCandidates = async (app: App, at = Date.now()) =>
  Number((await run(app.db, "delete from search_candidates where id in (select id from search_candidates where at < ? order by at limit 2000)", runDataSince(at))).changes);
