import { expect, it } from "vitest";
import { compare, fit, pairsOf, type Search } from "../../../../scripts/learn-ranking.ts";

/** Served in the order of the meaning lane; what is used is told by the reranker, and the old ones hardly are. */
function served(n: number): Search[] {
  let seed = 3;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  return Array.from({ length: n }, (_, i) => {
    const list = Array.from({ length: 12 }, (_, place) => ({ ref: `src:${i}-${place}`, score: 1 / (60 + place), rerank: next(), age: next() < 0.5 ? 1 : 300, lanes: { 语义: place }, kind: "doc", here: false }));
    const best = list.map((c, place) => ({ place, worth: c.rerank - (c.age > 100 ? 0.8 : 0) })).sort((a, b) => b.worth - a.worth)[0].place;
    return { runId: `r${i}`, shown: 8, list, grade: new Map([[best, 2]]) };
  });
}

it("learns what tells the used ones from the passed over, and says how much better its order is", () => {
  const all = served(400), w = fit(all.slice(0, 300)), said = compare(all.slice(300), w);
  expect(w.get("重排相关")).toBeGreaterThan(1);
  expect(w.get("旧")).toBeLessThan(-0.5);
  expect(said.ndcg.now).toBeGreaterThan(said.ndcg.was + 0.2);
  expect(said.ndcg.from).toBeGreaterThan(0);
  expect(said.shown.now).toBeGreaterThan(said.shown.was);
});

it("prefers a used one to those passed over above it and the next below, never to the tail nobody looked at", () => {
  const [s] = served(1);
  expect(pairsOf({ ...s, grade: new Map([[2, 2], [4, 1]]) })).toEqual([[2, 0], [2, 1], [2, 3], [4, 0], [4, 1], [4, 3], [4, 5]]);
  // One that was not shown was used though: better than all that were.
  expect(pairsOf({ ...s, shown: 3, grade: new Map([[9, 1]]) })).toEqual([[9, 0], [9, 1], [9, 2]]);
});
