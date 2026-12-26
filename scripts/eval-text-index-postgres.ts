/**
 * Independent full-text comparison, with --postgres defaulting off.
 * node scripts/eval-text-index-postgres.ts corpus.jsonl queries.jsonl --home .scratch/text-pg-eval --postgres
 * Uses a new SQLite library and, when requested, an owned temporary PG cluster.
 * The evaluation-only module hooks feed PG candidates to the unchanged production fusion code.
 */
const evaluationStarted = performance.now();
const sweep = process.argv.includes("--rank-sweep");
const rankExperiment = sweep ? await import("./text-index-pg-ranking.ts") : undefined;
import { seqMap } from "../src/core/seq.ts";
import { hooks, hookedModules } from "./text-index-eval-hook.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const { App } = await import("../src/core/app.ts");
const { ensurePersonalSpace } = await import("../src/core/spaces.ts");
const { upsertSource } = await import("../src/context/sources/store.ts");
const { all, stmt } = await import("../src/core/db.ts");
const { SQLiteTextIndex } = await import("../src/context/search/sqlite-text-index.ts");
const { reindexTextBatch } = await import("../src/context/search/text-reindex.ts");
const { queryTerms } = await import("../src/context/search/tokenize.ts");
const { copyTextMainTables, withTextPostgres } = await import("./text-index-pg-experiment.ts");
import type { App as AppType } from "../src/core/app.ts";
import type { TextIndexBackend, TextKind, TextQuery, TextRecord } from "../src/context/search/text-index.ts";

const argv = process.argv.slice(2), opt = (key: string, fallback: string) => { const i = argv.indexOf(key); return i < 0 ? fallback : argv[i + 1]; };
const [corpusPath, queriesPath] = argv;
if (!corpusPath || !queriesPath) throw new Error("需要 corpus.jsonl 和 queries.jsonl");
const home = opt("--home", ".scratch/text-pg-eval"), usePostgres = argv.includes("--postgres");
const queryLimit = Number(opt("--limit", "400"));
const parseLines = <T>(path: string): T[] => readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
const docs = parseLines<{ id: string; text: string; title?: string }>(corpusPath);
const queries = parseLines<{ id: string; text: string; rels: Record<string, number> }>(queriesPath).slice(0, queryLimit);
const signature = createHash("sha256").update(readFileSync(corpusPath)).digest("hex");
const app = await App.open(home); await ensurePersonalSpace(app);
app.config.embeddings.provider = "none"; app.config.rerank.enabled = false;
const buildFile = join(home, "text-build.json");
let sqliteBuildMs: number;
if (!existsSync(buildFile)) {
  if ((await all<{ n: number }>(app.db, "select count(*) n from sources"))[0].n) throw new Error("评测需要独立空库或同语料的评测库");
  const started = performance.now();
  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];
    await upsertSource(app, { spaceId: "personal", kind: "doc", uri: d.id, title: d.title ?? d.text.slice(0, 40), text: d.text });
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
const experiment = globalThis as typeof globalThis & { textIndexExperimentQuery?: (_app: AppType, _stage: string, kind: TextKind, args: TextQuery) => unknown | Promise<unknown>; textIndexExperimentBudget?: () => number };
experiment.textIndexExperimentQuery = async (_app, _stage, kind, args) => await selected.query(kind, args);
experiment.textIndexExperimentBudget = () => budget;
const { search } = await import("../src/context/search/search.ts");
if (hookedModules.size !== 2) throw new Error("评测全文适配没有加载，停止评测");
if (rankExperiment && !rankExperiment.rankHooked) throw new Error("PostgreSQL 排序适配没有加载，停止评测");
const uriOf = new Map((await all<{ id: string; uri: string }>(app.db, "select id,uri from sources")).map(r => [r.id, r.uri]));
const dcg = (grades: number[]) => grades.reduce((sum, grade, i) => sum + (2 ** grade - 1) / Math.log2(i + 2), 0);
async function evaluate(mode: "raw" | "fusion", pool: number, vector = false) {
  budget = pool;
  let ndcg = 0, recall10 = 0, recall50 = 0, mrr = 0, elapsed = 0;
  const perQuery = [];
  for (const q of queries) {
    if (performance.now()-evaluationStarted > 50*60*1000) throw new Error("评测达到50分钟上限，停止并清理临时实例");
    const start = performance.now();
    let ranked: string[]; let candidateIds: string[] = [];
    if (mode === "raw") {
      const hits = await selected.query("chunk", { terms: queryTerms(q.text), limit: pool });
      candidateIds = hits.map(h=>h.id);
      ranked = [...new Set(hits.map(hit => uriOf.get(hit.data.source_id)!).filter(Boolean))].slice(0, 50);
    } else {
      const hits = await search(app, q.text, { userId: "owner", types: ["chunk"], limit: 50, perSource: 1, routes: { vector, symbol: false, plugins: false }, ftsWeight: 0.5, record: false, rerank: false });
      ranked = hits.map(hit => uriOf.get(hit.sourceId!)!).filter(Boolean);
    }
    elapsed += performance.now() - start;
    const relevant = Object.entries(q.rels).filter(([, grade]) => grade > 0), relevantIds = new Set(relevant.map(([id]) => id));
    const n = dcg(ranked.slice(0, 10).map(id => q.rels[id] ?? 0)) / (dcg(relevant.map(([, g]) => g).sort((a, b) => b - a).slice(0, 10)) || 1);
    const r10 = ranked.slice(0, 10).filter(id => relevantIds.has(id)).length / relevantIds.size;
    const r50 = ranked.slice(0, 50).filter(id => relevantIds.has(id)).length / relevantIds.size;
    const first = ranked.slice(0, 10).findIndex(id => relevantIds.has(id)), reciprocal = first < 0 ? 0 : 1 / (first + 1);
    ndcg += n; recall10 += r10; recall50 += r50; mrr += reciprocal;
    perQuery.push({ id: q.id, ndcg10: n, ranked, ...(mode === "raw" ? { candidateIds } : {}) });
    if (perQuery.length % 100 === 0) await new Promise<void>(resolve => setImmediate(resolve));
  }
  return { mode, vector, budget: pool, ndcg10: 100 * ndcg / queries.length, recall10: 100 * recall10 / queries.length, recall50: 100 * recall50 / queries.length, mrr10: 100 * mrr / queries.length, avgMs: elapsed / queries.length, perQuery };
}
const result: Record<string, unknown> = { documents: docs.length, queries: queries.length, corpusSha256: signature, querySha256: createHash("sha256").update(readFileSync(queriesPath)).digest("hex"), sqliteBuildMs };
try {
  result.sqlite = [await evaluate("raw", 240), await evaluate("fusion", 240)];
  console.error("SQLite raw/fusion complete");
  if (sweep && argv.includes("--vector")) {
    const { embedPending, embeddingHealth } = await import("../src/context/search/vectors/embeddings.ts");
    app.config.embeddings = { ...app.config.embeddings, provider: "local", model: opt("--model", "Xenova/bge-small-zh-v1.5"), family: "bge-zh", batch: 16, memArena: false };
    const started = performance.now(); let embedded = 0, stopReason: string | null = null;
    for (;;) {
      if (performance.now()-evaluationStarted > 30*60*1000) { stopReason="向量构建达到30分钟预算"; console.error(stopReason); break; }
      const n = await embedPending(app,16);
      if (!n) break;
      embedded += n;
      if (embedded % 512 === 0) console.error(`embedded ${embedded}/${docs.length}`);
      await new Promise<void>(r=>setImmediate(r));
    }
    const pending = (await all<{n:number}>(app.db,"select count(*) n from chunks where embedding is null"))[0].n;
    result.vectorBuild = { embedded,pending,ms:performance.now()-started,model:"bge-small-zh-v1.5",dtype:"q8",family:"bge-zh",error:pending ? stopReason ?? embeddingHealth(app).lastError ?? "向量模型未能返回完整结果，原因见标准错误" : null };
    if (!pending) result.sqliteVector = await evaluate("fusion",240,true);
    else { app.config.embeddings.provider="none"; console.error("向量构建未完成；保留全文测量"); }
  }
  if (usePostgres) await withTextPostgres(async (index, db, pg) => {
    const copyStart = performance.now(); await copyTextMainTables(app.db, db);
    result.postgresCopyMs = performance.now() - copyStart;
    console.error("PostgreSQL main-table copy complete");
    const start = performance.now();
    let after = "", indexed = 0;
    for (;;) {
      const batch = await reindexTextBatch(app, index, "chunk", { job: "full", after, limit: 200 }, db);
      indexed += batch.indexed;
      if (batch.done) break; after = batch.nextCursor;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    result.postgresBuildMs = performance.now() - start; result.postgresIndexed = indexed;
    console.error(`PostgreSQL indexed ${indexed} chunks`);
    result.postgresVersion = (await pg.psql("show server_version", true)).stdout.trim();
    selected = index;
    if (rankExperiment) {
      const { postgresOrQuery, PostgresTextIndex } = await import("../src/context/search/postgres/postgres-text-index.ts");
      const candidateSets = () => seqMap(queries, async q=> {
        const ids = (await all<{id:number}>(db,"select id from chunks_text where document @@ to_tsquery('simple', ?) order by id",postgresOrQuery(queryTerms(q.text)))).map(r=>r.id);
        return {id:q.id,count:ids.length,sha256:createHash("sha256").update(JSON.stringify(ids)).digest("hex")};
      });
      const baselineSets = await candidateSets();
      type Measurement = Awaited<ReturnType<typeof evaluate>> & {
        function: "ts_rank" | "ts_rank_cd"; normalization: number; storage: string;
        candidateSets: Awaited<ReturnType<typeof candidateSets>>; matchingSetsSame: boolean; top240SetsSame: boolean;
      };
      const measurements: Measurement[] = [];
      for (const variant of rankExperiment.rankVariants) {
        rankExperiment.ranking.variant=variant;
        const measured = await evaluate("raw",240);
        const sets = await candidateSets();
        const baseline = measurements[0]?.perQuery ?? measured.perQuery;
        measurements.push({...measured,...variant,storage:"simple",candidateSets:sets,matchingSetsSame:JSON.stringify(sets)===JSON.stringify(baselineSets),top240SetsSame:measured.perQuery.every((q,i)=>JSON.stringify([...q.candidateIds!].sort())===JSON.stringify([...baseline[i].candidateIds!].sort()))});
        console.error(`${variant.function}/${variant.normalization}: ${measured.ndcg10.toFixed(2)}`);
        writeFileSync(opt("--output",join(home,"text-results.json")),JSON.stringify({...result,postgres:measurements},null,2));
        await new Promise<void>(r=>setTimeout(r,250));
      }
      const best = [...measurements].sort((a,b)=>b.ndcg10-a.ndcg10).slice(0,2);
      let directIndex: TextIndexBackend | undefined;
      const rebuild = async (backend: TextIndexBackend) => {
        let cursor="";
        for (;;) {
          const batch=await reindexTextBatch(app,backend,"chunk",{job:"full",after:cursor,limit:200},db);
          if (batch.done) break; cursor=batch.nextCursor;
          await new Promise<void>(r=>setImmediate(r));
        }
      };
      const tokenAudit = opt("--token-audit", "");
      if (tokenAudit && JSON.parse(readFileSync(tokenAudit,"utf8")).needsDirect) {
        class DirectIndex extends PostgresTextIndex {
          override async put(kind: TextKind, records: TextRecord[]) {
            if (kind!=="chunk") throw new Error("直接词位仅供本轮片段评测");
            const insert=stmt(db,"insert into chunks_text(id,space_id,document) values(?,?,cast(? as tsvector)) on conflict(id) do update set space_id=excluded.space_id,document=excluded.document");
            for (const r of records) await insert.run(Number(r.id),r.spaceId,rankExperiment!.directVector(r.titleTerms,r.bodyTerms));
          }
        }
        directIndex = new DirectIndex(db); const started=performance.now();
        await rebuild(directIndex);
        result.directBuildMs=performance.now()-started; selected=directIndex;
        for (const variant of best) {
          rankExperiment.ranking.variant=variant;
          const measured=await evaluate("raw",240),sets=await candidateSets();
          measurements.push({...measured,function:variant.function,normalization:variant.normalization,storage:"direct",candidateSets:sets,matchingSetsSame:JSON.stringify(sets)===JSON.stringify(baselineSets),top240SetsSame:measured.perQuery.every((q,i)=>JSON.stringify([...q.candidateIds!].sort())===JSON.stringify([...measurements[0].perQuery[i].candidateIds!].sort()))});
          console.error(`direct ${variant.function}/${variant.normalization}: ${measured.ndcg10.toFixed(2)}`);
        }
      }
      result.postgres=measurements;
      const pending=(result.vectorBuild as {pending:number}|undefined)?.pending;
      if (pending===0) {
        const winner=[...measurements].sort((a,b)=>b.ndcg10-a.ndcg10)[0];
        const vectors=[];
        // Restore simple vectors for the baseline and a simple winner.
        if (directIndex) await rebuild(index);
        selected=index; rankExperiment.ranking.variant=rankExperiment.rankVariants[0];
        vectors.push({...await evaluate("fusion",240,true),function:"ts_rank",normalization:0,storage:"simple"});
        rankExperiment.ranking.variant=winner;
        if (winner.storage==="direct") { await rebuild(directIndex!); selected=directIndex!; }
        vectors.push({...await evaluate("fusion",240,true),function:winner.function,normalization:winner.normalization,storage:winner.storage});
        result.postgresVector=vectors;
      }
      return;
    }
    const measurements = [await evaluate("raw", 240)];
    for (const pool of [60, 120, 240]) { measurements.push(await evaluate("fusion", pool)); console.error(`PostgreSQL fusion budget ${pool} complete`); }
    result.postgres = measurements;
  });
  result.totalMs=performance.now()-evaluationStarted;
  writeFileSync(opt("--output", join(home, "text-results.json")), JSON.stringify(result, null, 2));
  const summary = JSON.parse(JSON.stringify(result));
  for (const key of ["sqlite", "postgres", "postgresVector"]) for (const row of summary[key] ?? []) { delete row.perQuery; delete row.candidateSets; }
  if (summary.sqliteVector) delete summary.sqliteVector.perQuery;
  console.log(JSON.stringify(summary, null, 2));
} finally {
  rankExperiment?.closeRankHooks();
  hooks.deregister(); delete experiment.textIndexExperimentQuery; delete experiment.textIndexExperimentBudget;
  const { closeReadProcess } = await import("../src/context/search/read-process.ts");
  closeReadProcess(app);
  app.db.close();
}
