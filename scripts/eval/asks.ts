import { readFileSync } from "node:fs";
import type { App } from "../../src/core/app.ts";
import { upsertSource } from "../../src/context/sources/store.ts";
import { writePage, addPageAsks } from "../../src/context/wiki/store.ts";
import { remember, addMemoryAsks } from "../../src/context/memory/store.ts";
import { search } from "../../src/context/search/search.ts";

type Fixture = { id: string; type: "page" | "memory"; title: string; text: string; asks: string[]; queries: string[] };
const fixtures: Fixture[] = JSON.parse(readFileSync(new URL("./asks.json", import.meta.url), "utf8"));

/** Run the same lexical comparison in the CLI and the automated regression. */
export async function evaluateAsks(app: App) {
  app.config.embeddings.provider = "none";
  app.config.rerank.enabled = false;
  const targets = new Map<string, string>();
  for (const f of fixtures) {
    const source = await upsertSource(app, { spaceId: "personal", kind: "note", uri: `synthetic:${f.id}`, title: f.title, text: f.text });
    const ref = `src:${source.id}#L1-L1`;
    if (f.type === "page") targets.set(f.id, (await writePage(app, "personal", `guides/${f.id}`, { meta: { title: f.title, summary: f.text }, body: `${f.text}\n\n[依据](${ref})` }, { commit: false })).id);
    else targets.set(f.id, (await remember(app, { spaceId: "personal", kind: "experience", subject: f.title, content: f.text, sourceRefs: [ref] })).id);
    // Two distractors for every topic: share query terms but provide no answer to the issue.
    await writePage(app, "personal", `records/${f.id}`, { meta: { title: `${f.queries[0]}：待办记录` }, body: "此条只记录待办，没有处理结论。" }, { commit: false });
    await remember(app, { spaceId: "personal", kind: "fact", subject: `${f.queries[1]}：进度登记`, content: "处理记录暂未给出结论。" });
  }
  const cases = fixtures.flatMap(f => [...f.queries.map(q => ({ query: q, relevant: f.id, group: "paraphrase" })), { query: f.title, relevant: f.id, group: "title" }]);
  type ResultRow = typeof cases[number] & {
    rank: number; ndcg: number; reciprocalRank: number;
    hits: { id: string; score: number; matchedAsk?: string }[];
  };
  async function evaluate() {
    const rows: ResultRow[] = [];
    for (const q of cases) {
      const hits = await search(app, q.query, { userId: "owner", types: ["page", "memory"], limit: 10 });
      const rank = hits.findIndex(h => h.id === targets.get(q.relevant)) + 1;
      rows.push({ ...q, rank, ndcg: rank ? 1 / Math.log2(rank + 1) : 0, reciprocalRank: rank ? 1 / rank : 0,
        hits: hits.map(h => ({ id: h.id, score: h.score, matchedAsk: h.matchedAsk })) });
    }
    return Object.fromEntries(["paraphrase", "title"].map(group => {
      const subset = rows.filter(r => r.group === group);
      const mean = (f: (r: typeof rows[number]) => number) => +(100 * subset.reduce((s, r) => s + f(r), 0) / subset.length).toFixed(2);
      return [group, { queries: subset.length, "nDCG@10": mean(r => r.ndcg), "Recall@10": mean(r => Number(r.rank > 0)), "MRR@10": mean(r => r.reciprocalRank), rows: subset }] as const;
    }));
  }
  const before = await evaluate();
  for (const f of fixtures) {
    if (f.type === "page") await addPageAsks(app, "personal", `guides/${f.id}`, f.asks);
    else await addMemoryAsks(app, targets.get(f.id)!, f.asks);
  }
  const after = await evaluate();
  return { mode: "fts; embeddings=none; rerank=false", objects: fixtures.length * 3, evidenceSources: fixtures.length, before, after };
}
