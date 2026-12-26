/**
 * BEIR-style retrieval evaluation of omem's search layer.
 *
 *   node scripts/eval-retrieval.ts <corpus.jsonl> <queries.jsonl> [--vector] [--limit N] [--home DIR]
 *     [--vector-only] [--model ID|DIR] [--fts-weight N] [--rerank [ID|DIR]] [--rerank-top N] [--rerank-tokens N]
 *
 * corpus.jsonl: {"id","text","title"?}   queries.jsonl: {"id","text","rels":{docId: grade}}
 * Reports nDCG@10, Recall@10/@50 and MRR@10 at document level (chunks are
 * folded into their source). Queries without positives are counted separately.
 * Reuse --home for the same corpus and embedding model only. --rerank reorders
 * the first --rerank-top fused hits (search/rerank.ts).
 */
import type { Document, Query } from "./eval/retrieval.ts";

process.removeAllListeners("warning");
const { existsSync, readFileSync } = await import("node:fs");
const { join } = await import("node:path");
const { App } = await import("../src/core/app.ts");
const { one } = await import("../src/core/db.ts");
const { ensurePersonalSpace } = await import("../src/core/spaces.ts");
const { upsertSource } = await import("../src/context/sources/store.ts");
const { search } = await import("../src/context/search/search.ts");
const { searchLatency } = await import("../src/context/search/trace.ts");
const { readProcessStats } = await import("../src/context/search/read-process.ts");
const { checkedCorpus, fillVectors, judgedQueries, scoreRanking, titleOf } = await import("./eval/retrieval.ts");

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const opt = (name: string, fallback: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const [corpusPath, queriesPath] = args.filter((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
const home = opt("--home", join(process.cwd(), ".scratch", "eval-home"));
const limitQ = Number(opt("--limit", "100000"));
const vectorOnly = flag("--vector-only");
const vector = flag("--vector") || vectorOnly;
const rerank = flag("--rerank");
const ftsWeight = opt("--fts-weight", "") ? Number(opt("--fts-weight", "")) : undefined;

if (!corpusPath || !queriesPath) throw new Error("需要 corpus.jsonl 和 queries.jsonl。");
if (!Number.isSafeInteger(limitQ) || limitQ < 1) throw new Error("--limit 须为正整数。");
const read = <T>(p: string): T[] => readFileSync(p, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
const input = read<Query>(queriesPath).slice(0, limitQ);
const queries = judgedQueries(input);
const docs = read<Document>(corpusPath);
if (!docs.length || new Set(docs.map((d) => d.id)).size !== docs.length) throw new Error("评测语料为空或文档 ID 重复。");
const fresh = !existsSync(join(home, "omem.db"));
const app = await App.open(home);
app.config.embeddings.provider = vector ? "local" : "none";
if (opt("--model", "")) app.config.embeddings = { ...app.config.embeddings, model: opt("--model", ""), family: undefined };
const rerankModel = opt("--rerank", "");
app.config.rerank = {
  ...app.config.rerank,
  provider: "local",
  enabled: rerank,
  timeoutMs: 120_000,
  top: Number(opt("--rerank-top", String(app.config.rerank.top))),
  maxTokens: Number(opt("--rerank-tokens", String(app.config.rerank.maxTokens))),
  ...(rerankModel && !rerankModel.startsWith("--") ? { model: rerankModel } : {}),
};

try {
  // A configured external database can already hold sources even without a local omem.db.
  if (fresh && !await one(app.db, "select 1 from sources limit 1")) {
    await ensurePersonalSpace(app);
    const t = Date.now();
    for (const d of docs) await upsertSource(app, { spaceId: "personal", kind: "doc", uri: d.id, title: titleOf(d), text: d.text });
    console.error(`indexed ${docs.length} docs in ${((Date.now() - t) / 1000).toFixed(1)}s`);
  }
  const uriOf = await checkedCorpus(app, docs);
  if (vector) {
    const t = Date.now();
    const n = await fillVectors(app);
    console.error(`embeddings ready (+${n}) in ${((Date.now() - t) / 1000).toFixed(1)}s`);
  }

  let ndcg = 0, r10 = 0, r50 = 0, mrr = 0;
  let partialQueries = 0, vectorQueries = 0, rerankedQueries = 0;
  const times: number[] = [];
  for (const q of queries) {
    const t = performance.now();
    const hits = await search(app, q.text, {
      userId: "owner", types: ["chunk"], limit: 50, perSource: 1, ftsWeight,
      routes: { fts: !vectorOnly, symbol: !vectorOnly, uses: false, findings: false, plugins: false },
    });
    times.push(performance.now() - t);
    const trace = searchLatency(app).at(-1);
    if (trace?.partial) partialQueries++;
    if (trace?.stages.vector?.rows) vectorQueries++;
    if (hits.some((h) => h.rerank !== undefined)) rerankedQueries++;
    const scores = scoreRanking(hits.flatMap((h) => uriOf.get(h.sourceId!) ?? []), q.relevant);
    ndcg += scores.ndcg;
    r10 += scores.r10;
    r50 += scores.r50;
    mrr += scores.mrr;
  }
  const n = queries.length;
  const pct = (x: number) => ((100 * x) / n).toFixed(2);
  const mode = (vectorOnly ? "vector" : vector ? "fts+vector (RRF)" : "fts") + (rerank ? ` + rerank top ${app.config.rerank.top}` : "");
  console.log(JSON.stringify({
    mode, queries: n, withoutEvidence: input.length - n, partialQueries,
    "nDCG@10": pct(ndcg), "Recall@10": pct(r10), "Recall@50": pct(r50), "MRR@10": pct(mrr),
    avgMs: (times.reduce((s, t) => s + t, 0) / n).toFixed(1),
    p95Ms: times.sort((a, b) => a - b)[Math.ceil(n * 0.95) - 1].toFixed(1),
    ...(vector ? { vectorQueries, vectorIndex: readProcessStats(app).vector } : {}),
    ...(rerank ? { rerankedQueries } : {}),
  }));
} finally {
  app.db.close();
}
