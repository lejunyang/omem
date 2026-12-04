/** Synthetic, evidence-backed lexical comparison; no model and no public-benchmark claim.
 * Run: node scripts/eval-asks.ts > .scratch/asks-synthetic.json
 */
process.removeAllListeners("warning");
const { mkdirSync, mkdtempSync, readFileSync } = await import("node:fs");
const { join } = await import("node:path");
const { App } = await import("../src/core/app.ts");
const { ensurePersonalSpace } = await import("../src/core/spaces.ts");
const { upsertSource } = await import("../src/sources/store.ts");
const { writePage, addPageAsks } = await import("../src/wiki/store.ts");
const { remember, addMemoryAsks } = await import("../src/memory/store.ts");
const { search } = await import("../src/search/search.ts");
const { closeReadProcess } = await import("../src/search/read-process.ts");
type Fixture = { id: string; type: "page" | "memory"; title: string; text: string; asks: string[]; queries: string[] };
const fixtures: Fixture[] = JSON.parse(readFileSync(new URL("./eval/asks.json", import.meta.url), "utf8"));
mkdirSync(".scratch", { recursive: true });
const app = App.open(mkdtempSync(join(".scratch", "eval-asks-")));
ensurePersonalSpace(app);
app.config.embeddings.provider = "none";
app.config.rerank.enabled = false;
const targets = new Map<string, string>();
for (const f of fixtures) {
  const source = upsertSource(app, { spaceId: "personal", kind: "note", uri: `synthetic:${f.id}`, title: f.title, text: f.text });
  const ref = `src:${source.id}#L1-L1`;
  if (f.type === "page") targets.set(f.id, writePage(app, "personal", `guides/${f.id}`, { meta: { title: f.title, summary: f.text }, body: `${f.text}\n\n[依据](${ref})` }, { commit: false }).id);
  else targets.set(f.id, remember(app, { spaceId: "personal", kind: "experience", subject: f.title, content: f.text, sourceRefs: [ref] }).id);
  // Two distractors for every topic: share query terms but provide no answer to the issue.
  writePage(app, "personal", `records/${f.id}`, { meta: { title: `${f.queries[0]}：待办记录` }, body: "此条只记录待办，没有处理结论。" }, { commit: false });
  remember(app, { spaceId: "personal", kind: "fact", subject: `${f.queries[1]}：进度登记`, content: "处理记录暂未给出结论。" });
}
const cases = fixtures.flatMap(f => [...f.queries.map(q => ({ query: q, relevant: f.id, group: "paraphrase" })), { query: f.title, relevant: f.id, group: "title" }]);
type ResultRow = typeof cases[number] & {
  rank: number; ndcg: number; reciprocalRank: number;
  hits: { id: string; score: number; matchedAsk?: string }[];
};
async function evaluate() {
  const rows: ResultRow[] = [];
  for (const q of cases) {
    const hits = await search(app, q.query, { types: ["page", "memory"], limit: 10 });
    const rank = hits.findIndex(h => h.id === targets.get(q.relevant)) + 1;
    rows.push({ ...q, rank, ndcg: rank ? 1 / Math.log2(rank + 1) : 0, reciprocalRank: rank ? 1 / rank : 0,
      hits: hits.map(h => ({ id: h.id, score: h.score, matchedAsk: h.matchedAsk })) });
  }
  return Object.fromEntries(["paraphrase", "title"].map(group => {
    const subset = rows.filter(r => r.group === group);
    const mean = (f: (r: typeof rows[number]) => number) => +(100 * subset.reduce((s, r) => s + f(r), 0) / subset.length).toFixed(2);
    return [group, { queries: subset.length, "nDCG@10": mean(r => r.ndcg), "Recall@10": mean(r => Number(r.rank > 0)), "MRR@10": mean(r => r.reciprocalRank), rows: subset }];
  }));
}
try {
  const before = await evaluate();
  for (const f of fixtures) {
    if (f.type === "page") addPageAsks(app, "personal", `guides/${f.id}`, f.asks);
    else addMemoryAsks(app, targets.get(f.id)!, f.asks);
  }
  const after = await evaluate();
  console.log(JSON.stringify({ mode: "fts; embeddings=none; rerank=false", objects: fixtures.length * 3, evidenceSources: fixtures.length, before, after }, null, 2));
} finally { closeReadProcess(app); app.db.close(); }
