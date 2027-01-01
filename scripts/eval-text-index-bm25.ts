/**
 * Independent BM25 comparison on public data, never a service database.
 * node scripts/eval-text-index-bm25.ts corpus.jsonl queries.jsonl --home .scratch/bm25/eval
 * PG 16 tests ts_rank and SQL; --extension-runtime adds an isolated PG 17+ installation.
 * --vector uses the existing fusion; --sql-only repeats SQL measurements on the cached corpus.
 * --extension-only repeats the winning title-one approximation in a fresh PG 17+ instance.
 * Results are checkpointed after each measured variant.
 */
const evaluationStarted = performance.now();

import { seqMap } from "../src/core/seq.ts";
import { hooks, hookedModules } from "./text-index-eval-hook.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const { App } = await import("../src/core/app.ts");
const { ensurePersonalSpace } = await import("../src/core/spaces.ts");
const { upsertSource } = await import("../src/context/sources/store.ts");
const { all, exec } = await import("../src/core/db.ts");
const { SQLiteTextIndex } = await import("../src/context/search/sqlite-text-index.ts");
const { queryTerms } = await import("../src/context/search/tokenize.ts");
const { copyTextMainTables, withTextPostgres } = await import("./text-index-pg-experiment.ts");
import type { App as AppType } from "../src/core/app.ts";
import type { TextIndexBackend, TextKind, TextQuery, TextRecord } from "../src/context/search/text-index.ts";

const argv = process.argv.slice(2), opt = (key: string, fallback: string) => { const i = argv.indexOf(key); return i < 0 ? fallback : argv[i + 1]; };
const [corpusPath, queriesPath] = argv;
if (!corpusPath || !queriesPath) throw new Error("需要 corpus.jsonl 和 queries.jsonl");
const home = opt("--home", ".scratch/bm25/eval");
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
const uriOf = new Map((await all<{ id: string; uri: string }>(app.db, "select id,uri from sources")).map(r => [r.id, r.uri]));
const dcg = (grades: number[]) => grades.reduce((sum, grade, i) => sum + (2 ** grade - 1) / Math.log2(i + 2), 0);
async function evaluate(mode: "raw" | "fusion", pool: number, vector = false) {
  budget = pool;
  let ndcg = 0, recall10 = 0, recall50 = 0, mrr = 0, elapsed = 0;
  const timings: number[] = [];
  const perQuery = [];
  for (const q of queries) {
    if (performance.now()-evaluationStarted > 90*60*1000) throw new Error("评测达到90分钟上限，停止并清理临时实例");
    const start = performance.now();
    let ranked: string[]; let candidateIds: string[] = [];
    if (mode === "raw") {
      const hits = await selected.query("chunk", { terms: queryTerms(q.text), limit: pool });
      candidateIds = hits.map(h=>h.id);
      ranked = [...new Set(hits.map(hit => uriOf.get(hit.data.source_id)!).filter(Boolean))].slice(0, 50);
    } else {
      const hits = await search(app, q.text, { userId: "owner", only: ["sources"], limit: 50, perSource: 1, routes: { fts: 0.5, vector, asks: vector, symbol: false, plugins: false }, record: false, rerank: false });
      ranked = hits.map(hit => uriOf.get(hit.sourceId!)!).filter(Boolean);
    }
    const ms = performance.now() - start; elapsed += ms; timings.push(ms);
    const relevant = Object.entries(q.rels).filter(([, grade]) => grade > 0), relevantIds = new Set(relevant.map(([id]) => id));
    const n = dcg(ranked.slice(0, 10).map(id => q.rels[id] ?? 0)) / (dcg(relevant.map(([, g]) => g).sort((a, b) => b - a).slice(0, 10)) || 1);
    const r10 = ranked.slice(0, 10).filter(id => relevantIds.has(id)).length / relevantIds.size;
    const r50 = ranked.slice(0, 50).filter(id => relevantIds.has(id)).length / relevantIds.size;
    const first = ranked.slice(0, 10).findIndex(id => relevantIds.has(id)), reciprocal = first < 0 ? 0 : 1 / (first + 1);
    ndcg += n; recall10 += r10; recall50 += r50; mrr += reciprocal;
    perQuery.push({ id: q.id, ndcg10: n, elapsedMs: ms, ranked, ...(mode === "raw" ? { candidateIds } : {}) });
    if (perQuery.length % 100 === 0) await new Promise<void>(resolve => setImmediate(resolve));
  }
  return { mode, vector, budget: pool, ndcg10: 100 * ndcg / queries.length, recall10: 100 * recall10 / queries.length, recall50: 100 * recall50 / queries.length, mrr10: 100 * mrr / queries.length, avgMs: elapsed / queries.length, p95Ms: timings.sort((a,b)=>a-b)[Math.ceil(timings.length*0.95)-1], perQuery };
}
const save = () => writeFileSync(opt("--output", join(home,"bm25-results.json")), JSON.stringify(result,null,2));
const result: Record<string, unknown> = { documents: docs.length, queries: queries.length, corpusSha256: signature, querySha256: createHash("sha256").update(readFileSync(queriesPath)).digest("hex"), sqliteBuildMs };
const { PostgresBm25TextIndex } = await import("../src/context/search/postgres/postgres-bm25-text-index.ts");
const { withPgTextsearch } = await import("./text-index-pg-bm25.ts");
const { PostgresPgTextsearchIndex } = await import("../src/context/search/postgres/postgres-pg-textsearch-index.ts");
const { terms } = await import("../src/context/search/tokenize.ts");
const records: TextRecord[] = [];
for (let after = 0;;) {
  const rows = await all<{id:number;space_id:string;title:string;path:string;text:string;stitle:string;uri:string}>(app.db,"select c.id,c.space_id,c.title,c.path,c.text,s.title stitle,s.uri from chunks c join sources s on s.id=c.source_id where c.id>? order by c.id limit 200",after);
  if (!rows.length) break;
  records.push(...rows.map(r=>({id:String(r.id),spaceId:r.space_id,titleTerms:terms(`${r.stitle} ${r.title} ${r.path} ${r.uri}`),bodyTerms:terms(r.text)})));
  after=rows.at(-1)!.id;
}
async function rebuild(backend: TextIndexBackend) {
  const start=performance.now();
  for (let i=0;i<records.length;i+=200) { await backend.put("chunk",records.slice(i,i+200)); await new Promise<void>(r=>setImmediate(r)); }
  return performance.now()-start;
}
async function size(db: typeof app.db, tables: string[]) {
  return seqMap(tables, async table=>(await all(db,"select ? name,pg_table_size(cast(? as regclass)) table_bytes,pg_indexes_size(cast(? as regclass)) index_bytes,pg_total_relation_size(cast(? as regclass)) total_bytes",table,table,table,table))[0]);
}
async function writes(backend: TextIndexBackend) {
  const count=Number(opt("--writes","1000")), result: Record<string,number>={count};
  const sample=records.slice(0,count).map((r,i)=>({...r,id:String(100000000+i)}));
  for(const operation of ["insert","update","delete"] as const) {
    const start=performance.now();
    for(let i=0;i<sample.length;i++) {
      if(operation==="delete") await backend.remove("chunk",[sample[i].id]);
      else await backend.put("chunk",[operation==="update" ? {...sample[i],bodyTerms:[...sample[i].bodyTerms,"changedtoken"]} : sample[i]]);
      if(i%100===0) await new Promise<void>(r=>setImmediate(r));
    }
    result[operation+"AvgMs"]=(performance.now()-start)/sample.length;
  }
  return result;
}
try {
  result.sqlite = await evaluate("raw", 240); save();
  console.error("SQLite raw/fusion complete");
  if (argv.includes("--vector")) {
    const { embedPending, embeddingHealth } = await import("../src/context/search/vectors/embeddings.ts");
    app.config.embeddings = { ...app.config.embeddings, provider: "local", model: opt("--model", "Xenova/bge-small-zh-v1.5"), family: "bge-zh", batch: 16, memArena: false };
    const started = performance.now(); let embedded = 0, stopReason: string | null = null;
    for (;;) {
      if (performance.now()-evaluationStarted > 35*60*1000) { stopReason="向量构建达到35分钟预算"; console.error(stopReason); break; }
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
  save();
  if (!argv.includes("--extension-only")) await withTextPostgres(async (rank, db, pg) => {
    result.pg16Version=(await pg.psql("show server_version",true)).stdout.trim();
    const copyStart=performance.now(); await copyTextMainTables(app.db,db); result.pg16CopyMs=performance.now()-copyStart;
    if (!argv.includes("--sql-only")) {
    result.rankBuildMs=await rebuild(rank); await exec(db,"analyze chunks_text");
    selected=rank; result.rank=await evaluate("raw",240); save();
    if ((result.vectorBuild as {pending:number}|undefined)?.pending===0) result.rankVector=await evaluate("fusion",240,true);
    result.rankSize=await size(db,["chunks_text"]); result.rankWrites=await writes(rank); save();
    }
    const maintained=new PostgresBm25TextIndex(db);
    await maintained.create("chunk"); result.sqlBuildMs=await rebuild(maintained);
    await exec(db,"analyze chunks_bm25; analyze chunks_bm25_terms; analyze chunks_bm25_df;");
    result.sqlSize=await size(db,["chunks_bm25","chunks_bm25_terms","chunks_bm25_df","chunks_bm25_stats"]);
    result.sql=[];
    for(const statistics of ["maintained","computed"] as const) {
      selected=new PostgresBm25TextIndex(db,statistics);
      (result.sql as unknown[]).push({statistics,...await evaluate("raw",240)}); save();
    }
    selected=maintained;
    if ((result.vectorBuild as {pending:number}|undefined)?.pending===0) result.sqlVector=await evaluate("fusion",240,true);
    result.sqlWrites=await writes(maintained);
    result.sqlStatsCheck=await all(db,"select cast(sum(s.documents) as bigint) documents,cast(sum(s.total_length) as bigint) total_length,(select count(*) from chunks_bm25) actual_documents,(select sum(title_length+body_length) from chunks_bm25) actual_length from chunks_bm25_stats s");
    result.sqlPlan=await all(db,"explain with q as (select id from chunks_bm25_terms where term in ('退款','订单')) select id from q group by id limit 240");
    save(); console.error("PG 16 ranking and SQL BM25 complete");
  });
  if (!argv.includes("--sql-only") && argv.includes("--extension-runtime")) await withPgTextsearch(opt("--extension-runtime",""), async (db,pg) => {
    result.pg17Version=(await pg.psql("show server_version",true)).stdout.trim();
    result.extensionVersion=(await all(db,"select extversion from pg_extension where extname='pg_textsearch'"))[0];
    await copyTextMainTables(app.db,db);
    const extension=new PostgresPgTextsearchIndex(db);
    const createStart=performance.now(); await extension.create("chunk"); const createMs=performance.now()-createStart;
    const loadMs=await rebuild(extension);
    await exec(db,"analyze chunks_pg_textsearch; analyze chunks; analyze sources"); selected=extension;
    result.extension=[{copies:1,loadMs,createMs,...await evaluate("raw",240),size:await size(db,["chunks_pg_textsearch"])}]; save();
    const plan=extension.queryPlan("chunk",{terms:["退款","订单"],limit:240});
    result.extensionPlan=await all(db,"explain (analyze,buffers) "+plan.sql,...plan.params);
    result.extensionWrites=await writes(extension);
    if ((result.vectorBuild as {pending:number}|undefined)?.pending===0) result.extensionVector={copies:1,...await evaluate("fusion",240,true)};
    save(); console.error("pg_textsearch complete");
  });
  result.totalMs=performance.now()-evaluationStarted; save();
  const summary=JSON.parse(JSON.stringify(result));
  for(const key of ["sqlite","sqliteVector","rank","rankVector","sqlVector","extensionVector"]) if(summary[key]) delete summary[key].perQuery;
  for(const key of ["sql","extension"]) for(const row of summary[key]??[]) delete row.perQuery;
  console.log(JSON.stringify(summary,null,2));
} finally {
  hooks.deregister(); delete experiment.textIndexExperimentQuery; delete experiment.textIndexExperimentBudget;
  const {closeReadProcess}=await import("../src/context/search/read-process.ts"); closeReadProcess(app); app.db.close();
}
