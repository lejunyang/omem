/**
 * Independent full-text comparison, with --postgres defaulting off.
 * node scripts/eval-text-index-postgres.ts corpus.jsonl queries.jsonl --home .scratch/text-pg-eval --postgres
 * Uses a new SQLite library and, when requested, an owned temporary PG cluster.
 * The evaluation-only module hooks feed PG candidates to the unchanged production fusion code.
 */
import { hooks, hookedModules } from "./text-index-eval-hook.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const { App } = await import("../src/core/app.ts");
const { ensurePersonalSpace } = await import("../src/core/spaces.ts");
const { upsertSource } = await import("../src/sources/store.ts");
const { all } = await import("../src/core/db.ts");
const { SQLiteTextIndex } = await import("../src/search/sqlite-text-index.ts");
const { reindexTextBatch } = await import("../src/search/text-reindex.ts");
const { queryTerms } = await import("../src/search/tokenize.ts");
const { copyTextMainTables, withTextPostgres } = await import("./text-index-pg-experiment.ts");
import type { App as AppType } from "../src/core/app.ts";
import type { TextIndexBackend, TextKind, TextQuery } from "../src/search/text-index.ts";

const argv = process.argv.slice(2), opt = (key: string, fallback: string) => { const i = argv.indexOf(key); return i < 0 ? fallback : argv[i + 1]; };
const [corpusPath, queriesPath] = argv;
if (!corpusPath || !queriesPath) throw new Error("需要 corpus.jsonl 和 queries.jsonl");
const home = opt("--home", ".scratch/text-pg-eval"), usePostgres = argv.includes("--postgres");
const queryLimit = Number(opt("--limit", "400"));
const parseLines = <T>(path: string): T[] => readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
const docs = parseLines<{ id: string; text: string; title?: string }>(corpusPath);
const queries = parseLines<{ id: string; text: string; rels: Record<string, number> }>(queriesPath).slice(0, queryLimit);
const signature = createHash("sha256").update(readFileSync(corpusPath)).digest("hex");
const app = App.open(home); ensurePersonalSpace(app);
app.config.embeddings.provider = "none"; app.config.rerank.enabled = false;
const buildFile = join(home, "text-build.json");
let sqliteBuildMs: number;
if (!existsSync(buildFile)) {
  if (all<{ n: number }>(app.db, "select count(*) n from sources")[0].n) throw new Error("评测需要独立空库或同语料的评测库");
  const started = performance.now();
  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];
    upsertSource(app, { spaceId: "personal", kind: "doc", uri: d.id, title: d.title ?? d.text.slice(0, 40), text: d.text });
    if ((i + 1) % 1000 === 0) { console.error(`SQLite indexed ${i + 1}/${docs.length}`); await new Promise<void>(r => setImmediate(r)); }
  }
  sqliteBuildMs = performance.now() - started;
  writeFileSync(buildFile, JSON.stringify({ signature, sqliteBuildMs }));
} else {
  const saved = JSON.parse(readFileSync(buildFile, "utf8"));
  if (saved.signature !== signature) throw new Error("评测库语料与输入不一致");
  sqliteBuildMs = saved.sqliteBuildMs;
}
let selected: TextIndexBackend = new SQLiteTextIndex(app.db), budget = 240;
// Kept in this script: no environment/config switch in the service or read process.
const experiment = globalThis as typeof globalThis & { textIndexExperimentQuery?: (_app: AppType, _stage: string, kind: TextKind, args: TextQuery) => unknown; textIndexExperimentBudget?: () => number };
experiment.textIndexExperimentQuery = (_app, _stage, kind, args) => selected.query(kind, args);
experiment.textIndexExperimentBudget = () => budget;
const { search } = await import("../src/search/search.ts");
if (hookedModules.size !== 2) throw new Error("评测全文适配没有加载，停止评测");
const uriOf = new Map(all<{ id: string; uri: string }>(app.db, "select id,uri from sources").map(r => [r.id, r.uri]));
const dcg = (grades: number[]) => grades.reduce((sum, grade, i) => sum + (2 ** grade - 1) / Math.log2(i + 2), 0);
async function evaluate(mode: "raw" | "fusion", pool: number) {
  budget = pool;
  let ndcg = 0, recall10 = 0, recall50 = 0, mrr = 0, elapsed = 0;
  const perQuery = [];
  for (const q of queries) {
    const start = performance.now();
    let ranked: string[];
    if (mode === "raw") {
      const hits = selected.query("chunk", { terms: queryTerms(q.text), limit: pool });
      ranked = [...new Set(hits.map(hit => uriOf.get(hit.data.source_id)!).filter(Boolean))].slice(0, 50);
    } else {
      const hits = await search(app, q.text, { types: ["chunk"], limit: 50, perSource: 1, routes: { vector: false, symbol: false, plugins: false }, record: false, rerank: false });
      ranked = hits.map(hit => uriOf.get(hit.sourceId!)!).filter(Boolean);
    }
    elapsed += performance.now() - start;
    const relevant = Object.entries(q.rels).filter(([, grade]) => grade > 0), relevantIds = new Set(relevant.map(([id]) => id));
    const n = dcg(ranked.slice(0, 10).map(id => q.rels[id] ?? 0)) / (dcg(relevant.map(([, g]) => g).sort((a, b) => b - a).slice(0, 10)) || 1);
    const r10 = ranked.slice(0, 10).filter(id => relevantIds.has(id)).length / relevantIds.size;
    const r50 = ranked.slice(0, 50).filter(id => relevantIds.has(id)).length / relevantIds.size;
    const first = ranked.slice(0, 10).findIndex(id => relevantIds.has(id)), reciprocal = first < 0 ? 0 : 1 / (first + 1);
    ndcg += n; recall10 += r10; recall50 += r50; mrr += reciprocal;
    perQuery.push({ id: q.id, ndcg10: n, ranked });
    if (perQuery.length % 100 === 0) await new Promise<void>(resolve => setImmediate(resolve));
  }
  return { mode, budget: pool, ndcg10: 100 * ndcg / queries.length, recall10: 100 * recall10 / queries.length, recall50: 100 * recall50 / queries.length, mrr10: 100 * mrr / queries.length, avgMs: elapsed / queries.length, perQuery };
}
const result: Record<string, unknown> = { documents: docs.length, queries: queries.length, corpusSha256: signature, querySha256: createHash("sha256").update(readFileSync(queriesPath)).digest("hex"), sqliteBuildMs };
try {
  result.sqlite = [await evaluate("raw", 240), await evaluate("fusion", 240)];
  console.error("SQLite raw/fusion complete");
  if (usePostgres) await withTextPostgres(async (index, db, pg) => {
    const copyStart = performance.now(); copyTextMainTables(app.db, db);
    result.postgresCopyMs = performance.now() - copyStart;
    console.error("PostgreSQL main-table copy complete");
    const start = performance.now();
    let after = "", indexed = 0;
    for (;;) {
      const batch = reindexTextBatch(app, index, "chunk", { job: "full", after, limit: 200 }, db);
      indexed += batch.indexed;
      if (batch.done) break; after = batch.nextCursor;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    result.postgresBuildMs = performance.now() - start; result.postgresIndexed = indexed;
    console.error(`PostgreSQL indexed ${indexed} chunks`);
    result.postgresVersion = (await pg.psql("show server_version", true)).stdout.trim();
    selected = index;
    const measurements = [await evaluate("raw", 240)];
    for (const pool of [60, 120, 240]) { measurements.push(await evaluate("fusion", pool)); console.error(`PostgreSQL fusion budget ${pool} complete`); }
    result.postgres = measurements;
  });
  writeFileSync(opt("--output", join(home, "text-results.json")), JSON.stringify(result, null, 2));
  const summary = JSON.parse(JSON.stringify(result));
  for (const key of ["sqlite", "postgres"]) for (const row of summary[key] ?? []) delete row.perQuery;
  console.log(JSON.stringify(summary, null, 2));
} finally {
  hooks.deregister(); delete experiment.textIndexExperimentQuery; delete experiment.textIndexExperimentBudget;
  app.db.close();
}
