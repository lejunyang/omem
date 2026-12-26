/** Single versus four writers on an owned PostgreSQL cluster and public tokenized documents. */
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { readFileSync, writeFileSync } from "node:fs";
import { PostgresDriver } from "../src/kernel/db/sql-driver/index.ts";
import { sqlDriverDb, all, one, exec } from "../src/core/db.ts";
import { PostgresBm25TextIndex } from "../src/context/search/postgres/postgres-bm25-text-index.ts";
import { withTextPostgres } from "./text-index-pg-experiment.ts";
import type { TextRecord } from "../src/context/search/text-index.ts";
import type { PgConnection } from "./sql-pg-check.ts";
if (!isMainThread) {
  const { connection,records,offset,driverDir } = workerData as { connection: PgConnection; records:TextRecord[];offset:number;driverDir:string };
  const driver=new PostgresDriver({dir:driverDir,connection,deadlineMillis:60000}),db=sqlDriverDb(driver),index=new PostgresBm25TextIndex(db);
  await exec(db,"set application_name='omem-write-bench'");await one(db,"select 1 n");parentPort!.postMessage("ready");
  parentPort!.once("message",async ()=>{
    const timings:number[]=[];
    try {
      for(let i=0;i<1000;i++) {const start=performance.now();await index.put("chunk",[{...records[i%records.length],id:String(offset+i)}]);timings.push(performance.now()-start);}
      parentPort!.postMessage({timings});
    } catch(error) {parentPort!.postMessage({error:String(error)});}
    finally {await driver.close();parentPort!.close();}
  });
} else {
  const [recordsFile,output]=process.argv.slice(2),records=JSON.parse(readFileSync(recordsFile,"utf8")) as TextRecord[];
  await withTextPostgres(async(_rank,db,pg)=>{
    const results=[];
    for(const writers of [1,4]) {
      await exec(db,"drop table if exists chunks_bm25_terms; drop table if exists chunks_bm25_df; drop table if exists chunks_bm25_stats; drop table if exists chunks_bm25;");
      await new PostgresBm25TextIndex(db).create("chunk");
      const ready:Promise<void>[]=[],done:Promise<number[]>[]=[],workers:Worker[]=[];
      for(let n=0;n<writers;n++) {
        const worker=new Worker(new URL(import.meta.url),{workerData:{connection:pg.connection,records,offset:1000000+n*1000,driverDir:process.env.OMEM_SQL_DRIVER_DIR!}});
        workers.push(worker);
        ready.push(new Promise((resolve,reject)=>{worker.on("message",m=>{if(m==="ready")resolve();});worker.on("error",reject);}));
        done.push(new Promise((resolve,reject)=>{worker.on("message",m=>{if(m?.error)reject(new Error(m.error));if(m?.timings)resolve(m.timings);});worker.on("error",reject);worker.on("exit",code=>{if(code)reject(new Error(`writer exit ${code}`));});}));
      }
      try {
        await Promise.all(ready);const start=performance.now();let previous=start,lockWaitWriterMs=0,lockSamples=0,maxWaiting=0;
        const sample=setInterval(async ()=>{
          const now=performance.now(),waiting=(await one<{n:number}>(db,"select count(*) n from pg_stat_activity where wait_event_type='Lock' and application_name='omem-write-bench'"))!.n;
          lockWaitWriterMs+=waiting*(now-previous);previous=now;lockSamples++;maxWaiting=Math.max(maxWaiting,waiting);
        },10);
        // Label only these four owned writer sessions for lock sampling.
        for(const worker of workers) worker.postMessage("go");
        let batches:number[][];
        try { batches=await Promise.all(done); } finally {clearInterval(sample);}
        const elapsedMs=performance.now()-start,timings=batches.flat().sort((a,b)=>a-b);
        const stats=(await all(db,"select sum(documents) documents,sum(total_length) total_length from chunks_bm25_stats"))[0];
        const actual=(await all(db,"select count(*) documents,sum(title_length+body_length) total_length from chunks_bm25"))[0];
        results.push({writers,documents:timings.length,elapsedMs,docsPerSecond:timings.length*1000/elapsedMs,avgMs:timings.reduce((a,b)=>a+b,0)/timings.length,p95Ms:timings[Math.ceil(timings.length*.95)-1],lockWaitWriterMs,lockSamples,maxWaiting,stats,actual});
        writeFileSync(output,JSON.stringify({results},null,2));console.error(JSON.stringify(results.at(-1)));
      } finally {await Promise.all(workers.map(worker=>worker.terminate()));}
    }
  });
}
