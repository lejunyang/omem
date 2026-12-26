/** Public T2 comparison of joined and native pg_textsearch query plans. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { App } from "../src/core/app.ts";
import { ensurePersonalSpace } from "../src/core/spaces.ts";
import { upsertSource } from "../src/context/sources/store.ts";
import { all, exec, type Db } from "../src/core/db.ts";
import { queryTerms, terms } from "../src/context/search/tokenize.ts";
import { copyTextMainTables } from "./text-index-pg-experiment.ts";
import { withPgTextsearch } from "./text-index-pg-bm25.ts";
import { PostgresPgTextsearchIndex } from "../src/context/search/postgres/postgres-pg-textsearch-index.ts";
import { postgresTextRead, postgresOrQuery } from "../src/context/search/postgres/postgres-text-read.ts";
import { closeReadProcess } from "../src/context/search/read-process.ts";
const [corpus, questions, runtime, home, output] = process.argv.slice(2);
const parse = <T>(file: string): T[] => readFileSync(file,"utf8").trim().split("\n").map(s=>JSON.parse(s));
const docs=parse<{id:string;text:string;title?:string}>(corpus), queries=parse<{id:string;text:string;rels:Record<string,number>}>(questions).slice(0,400);
const corpusSha256=createHash("sha256").update(readFileSync(corpus)).digest("hex");
const querySha256=createHash("sha256").update(readFileSync(questions)).digest("hex");
const app=await App.open(home); await ensurePersonalSpace(app); app.config.embeddings.provider="none";
const slowIds = new Set(["10884","6132","10252","13622","9742","14387"]);
const result: Record<string,unknown>={documents:docs.length,questions:queries.length,corpusSha256,querySha256};
try {
  if (existsSync(join(home,"corpus-ready")) && readFileSync(join(home,"corpus-ready"),"utf8") !== corpusSha256) throw new Error("评测库与输入语料不一致，请使用独立空库");
  if (!existsSync(join(home,"corpus-ready"))) {
    for (const [i,d] of docs.entries()) { await upsertSource(app,{spaceId:"personal",kind:"doc",uri:d.id,title:d.title??d.text.slice(0,40),text:d.text}); if(i%1000===0) await new Promise<void>(r=>setImmediate(r)); }
    writeFileSync(join(home,"corpus-ready"),corpusSha256);
  }
  const uriOf=new Map((await all<{id:number;uri:string}>(app.db,"select c.id,s.uri from chunks c join sources s on s.id=c.source_id")).map(r=>[r.id,r.uri]));
  const records=(await all<{id:number;space_id:string;title:string;path:string;text:string;stitle:string;uri:string}>(app.db,"select c.id,c.space_id,c.title,c.path,c.text,s.title stitle,s.uri from chunks c join sources s on s.id=c.source_id order by c.id")).map(r=>({id:String(r.id),spaceId:r.space_id,titleTerms:terms(`${r.stitle} ${r.title} ${r.path} ${r.uri}`),bodyTerms:terms(r.text)}));
  await withPgTextsearch(runtime,async(db,pg)=>{
    await copyTextMainTables(app.db,db);
    const backend=new PostgresPgTextsearchIndex(db);await backend.create("chunk");
    for(let i=0;i<records.length;i+=200) await backend.put("chunk",records.slice(i,i+200));
    await exec(db,"analyze chunks_pg_textsearch");
    const {columns,join:joins,filter}=postgresTextRead("chunk",{terms:[],limit:240});
    const query=(mode:string,q:string[])=>{
      if (mode === "backend") return backend.queryPlan("chunk",{terms:q,limit:240});
      const score="f.content <@> to_bm25query(?, 'chunks_pg_textsearch_idx')",match="f.content @@ to_tsquery('simple', ?)";
      const sql=mode.endsWith("joined") ? `select ${columns},${score} text_score from chunks_pg_textsearch f ${joins} where ${match} ${filter} order by text_score,f.id limit 240`
        : backend.queryPlan("chunk",{terms:q,limit:240}).sql;
      return {sql,params:[q.join(" "),postgresOrQuery(q)]};
    };
    const variants: Array<{mode:string;questionCount:number;avgMs:number;p95Ms:number;ndcg10:number;slowest:unknown[];plans:unknown[];perQuery:unknown[]}> = [];result.variants=variants;
    const dcg=(grades:number[])=>grades.reduce((s,g,i)=>s+(2**g-1)/Math.log2(i+2),0);
    for(const mode of process.argv.includes("--only-backend") ? ["backend"] : ["joined","analyzed_joined","backend"]) {
      if (mode !== "joined") await exec(db,"analyze chunks; analyze sources");
      const perQuery=[];const plans=[];let total=0,quality=0;
      const measuredQueries = mode === "joined" && process.argv.includes("--slow-baseline") ? queries.filter(q=>slowIds.has(q.id)) : queries;
      for(const q of measuredQueries) {
        const {sql,params}=query(mode,queryTerms(q.text)),start=performance.now();
        const hits = mode === "backend" ? (await backend.query("chunk",{terms:queryTerms(q.text),limit:240})).map(hit=>({id:hit.data.id,text_score:0-hit.score})) : await all<{id:number;text_score:number}>(db,sql,...params);const ms=performance.now()-start;total+=ms;
        const ranked=hits.map(h=>uriOf.get(h.id)!).slice(0,50), n=dcg(ranked.slice(0,10).map(id=>q.rels[id]??0))/(dcg(Object.values(q.rels).sort((a,b)=>b-a).slice(0,10))||1);quality+=n;
        perQuery.push({id:q.id,text:q.text,ms,ndcg10:n,ids:hits.map(h=>h.id)});
        if(slowIds.has(q.id)) plans.push({id:q.id,terms:queryTerms(q.text),plan:await all(db,"explain (analyze,buffers,format json) "+sql,...params)});
        await new Promise<void>(r=>setImmediate(r));
      }
      const timings=perQuery.map(q=>q.ms).sort((a,b)=>a-b);
      variants.push({mode,questionCount:measuredQueries.length,avgMs:total/measuredQueries.length,p95Ms:timings[Math.ceil(timings.length*.95)-1],ndcg10:100*quality/measuredQueries.length,slowest:[...perQuery].sort((a,b)=>b.ms-a.ms).slice(0,10),plans,perQuery});
      writeFileSync(output,JSON.stringify(result,null,2));console.error(mode,variants.at(-1)!.avgMs,variants.at(-1)!.p95Ms);
    }
    result.extension=(await all(db,"select extversion from pg_extension where extname='pg_textsearch'"))[0];
    result.version=(await pg.psql("show server_version",true)).stdout.trim();
  }, { autovacuum: false });
  writeFileSync(output,JSON.stringify(result,null,2));
} finally { closeReadProcess(app);app.db.close(); }
