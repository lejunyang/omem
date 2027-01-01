import type { App } from "../../../../core/app.ts";
import { routeWeights, type Route } from "../../../../context/search/plan/plan.ts";
import { searchScope } from "../../../../context/search/plan/scope.ts";
import { searchKinds } from "../../../../context/search/rows/kinds.ts";
import { RELEVANT, type Judged, type Judgments } from "./judgments.ts";
import { evidenceOf } from "./metrics.ts";
import { sameEvidence, type Found } from "./passages.ts";
import type { Query } from "./queries.ts";
import { DEPTH, LANES, runConfig, type ConfigRun, type RetrievalConfig } from "./run.ts";

/** One recall route: how much of the relevant evidence it finds in its own first 20, what no other route finds, and how many of its results nobody judged. */
export type LaneFigures = { key: string; label: string; found: number; alone: number; unjudged: number };
/** Where relevant evidence went that is not among a configuration's first 20. */
export const LOSSES = { merged: "并进了同一份材料的另一处", capped: "同一份材料占满了名额", reranked: "重排后掉出去", low: "召回了，排得太后", missed: "哪一路的前 20 名里都没有" } as const;
export type Loss = keyof typeof LOSSES;
/** What reranking did to relevant evidence, by its place before and after. */
export type Moves = { up: number; down: number; same: number; into10: number; outOf10: number };
export type ConfigLayers = { key: string; kept: number; lost: Record<Loss, number>; moves: Moves | null };
export type Layers = { relevant: number; lanes: LaneFigures[]; configs: ConfigLayers[] };

const place = (e: Judged, found: readonly Found[]) => found.slice(0, DEPTH).findIndex((f) => sameEvidence(e, f));
const routeOf = (lane: RetrievalConfig) => Object.entries(lane.search!.routes!).find(([, on]) => on)![0] as Route;
/** Whether a configuration uses this route at all. */
const uses = (c: RetrievalConfig, lane: RetrievalConfig) => {
  const scope = searchScope({ only: c.search?.only });
  return routeWeights(c.search?.routes)[routeOf(lane)] > 0 && lane.search!.only!.some((name) =>
    name === "sources" ? scope.materials : name === "code" ? scope.code : searchKinds().some((d) => d.kind === name && scope.rows(d).length > 0));
};

/**
 * Recall, ranking, and what is cut, each by itself. The routes are searched one at a time; a configuration is run again
 * without reranking, and without the limit per source, to see at which step a relevant passage is lost.
 */
export async function layers(app: App, queries: readonly Query[], runs: readonly ConfigRun[], judgments: Judgments): Promise<Layers> {
  const evidence = queries.map((q) => evidenceOf(judgments.of(q.text)).filter((e) => e.grade >= RELEVANT));
  const lanes: ConfigRun[] = [];
  for (const lane of LANES) if (lane.key !== "plugins" || app.config.search.retrievers.length) lanes.push(await runConfig(app, queries, lane));
  const by = evidence.map((list, i) => list.map((e) => lanes.filter((l) => place(e, l.answers[i].found) >= 0)));
  const configs: ConfigLayers[] = [];
  for (const run of runs) {
    const c = run.config, reranks = (c.rerank?.enabled ?? app.config.rerank.enabled) && c.search?.rerank !== false;
    const flat = reranks ? await runConfig(app, queries, { ...c, search: { ...c.search, rerank: false } }) : run;
    const wide = c.search?.perSource === 0 ? flat : await runConfig(app, queries, { ...c, search: { ...c.search, rerank: false, perSource: 0 } });
    const own = lanes.filter((l) => uses(c, l.config));
    const lost: Record<Loss, number> = { merged: 0, capped: 0, reranked: 0, low: 0, missed: 0 }, moves: Moves = { up: 0, down: 0, same: 0, into10: 0, outOf10: 0 };
    let kept = 0;
    evidence.forEach((list, i) => list.forEach((e, n) => {
      const found = run.answers[i].found, after = place(e, found), before = place(e, flat.answers[i].found);
      if (reranks && (after >= 0 || before >= 0)) {
        const [x, y] = [before < 0 ? DEPTH : before, after < 0 ? DEPTH : after];
        moves[y < x ? "up" : y > x ? "down" : "same"]++;
        if (x >= 10 && y < 10) moves.into10++;
        if (x < 10 && y >= 10) moves.outOf10++;
      }
      if (after >= 0) kept++;
      else lost[found.some((f) => f.copies.includes(e.hash)) ? "merged" : before >= 0 ? "reranked" : place(e, wide.answers[i].found) >= 0 ? "capped" : by[i][n].some((l) => own.includes(l)) ? "low" : "missed"]++;
    }));
    configs.push({ key: c.key, kept, lost, moves: reranks ? moves : null });
  }
  return {
    relevant: evidence.reduce((n, l) => n + l.length, 0),
    lanes: lanes.map((l) => ({
      key: l.config.key, label: l.config.label, found: by.flat().filter((ls) => ls.includes(l)).length, alone: by.flat().filter((ls) => ls.length === 1 && ls[0] === l).length,
      unjudged: queries.reduce((n, q, i) => n + l.answers[i].found.filter((f) => judgments.find(q.text, f) === null).length, 0),
    })),
    configs,
  };
}
