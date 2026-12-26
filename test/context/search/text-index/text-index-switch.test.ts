import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { readFileSync, rmSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { sqliteTestApp } from "../../../helpers.ts";
import { seedTextFixture } from "./text-index-fixture.ts";
import { all, one, run, tx, sqlDriverDb } from "../../../../src/core/db.ts";
import { PostgresDriver } from "../../../../src/kernel/db/sql-driver/index.ts";
import { PostgresTextSwitch } from "../../../../src/context/search/postgres/postgres-text-switch.ts";
import { postgresTextStateDdl } from "../../../../src/context/search/postgres/postgres-text-state.ts";
import { PostgresTextIndex } from "../../../../src/context/search/postgres/postgres-text-index.ts";
import { PostgresBm25TextIndex } from "../../../../src/context/search/postgres/postgres-bm25-text-index.ts";
import { reindexTextBatch, prepareTextBatch } from "../../../../src/context/search/text-reindex.ts";
import { copyTextMainTables, textPostgresSkipReason, withTextPostgres } from "../../../../scripts/text-index-pg-experiment.ts";
import { findPostgres, restartPostgres } from "../../../../scripts/sql-pg-check.ts";
import { withPgTextsearch } from "../../../../scripts/text-index-pg-bm25.ts";
import { postgresTextCapabilities, choosePostgresTextRanking } from "../../../../src/context/search/postgres/postgres-text-ranking.ts";
import { recordPostgresTextStatus, postgresTextStatus } from "../../../../src/context/search/postgres/postgres-text-status.ts";
import * as embeddings from "../../../../src/context/search/vectors/embeddings.ts";
import { preparePostgresTextIndex } from "../../../../src/context/search/postgres/postgres-text.ts";
import { judgeSqlDriver, healthLines } from "../../../../src/kernel/base/diagnostics/health.ts";
beforeEach(() => {
  vi.stubEnv("OMEM_POSTGRES_URL", ""); vi.stubEnv("OMEM_POSTGRES_PASSWORD", "fixture"); vi.stubEnv("OMEM_DATABASE_BACKEND", "");
});
afterEach(() => vi.unstubAllEnvs());
const kinds=["chunk","page","memory","requirement"] as const;
const reason=textPostgresSkipReason();
it("regenerates local PostgreSQL index state independently of the baseline",()=>{
  expect(readFileSync(new URL("../../../../schema/postgres/text-index-state.sql",import.meta.url),"utf8")).toBe(postgresTextStateDdl);
});
it("records manual fallback once and exposes it to service health",async ()=>{
  const app=await sqliteTestApp();app.config.embeddings.provider="none";app.config.database={backend:"postgres"};
  try {
    const selection=choosePostgresTextRanking({serverVersion:160016,extensionInstalled:false,extensionUsable:false,extensionVersion:null,preloaded:false},false,"pg_textsearch");
    await recordPostgresTextStatus(app,{selection});await recordPostgresTextStatus(app,{selection});
    expect(postgresTextStatus(app)?.selection.ranking).toBe("bm25");
    expect(await all(app.db,"select code,count from incidents where code='postgres-text-ranking-fallback'")).toEqual([{code:"postgres-text-ranking-fallback",count:1}]);
    expect(judgeSqlDriver(app).bad).toBe(true);expect((await healthLines(app)).join("\n")).toContain("bm25");
    app.config.database={backend:"sqlite"};expect(postgresTextStatus(app)).toBeUndefined();expect(judgeSqlDriver(app).bad).toBe(false);
  } finally {app.db.close();rmSync(app.home,{recursive:true,force:true});}
});
it.skipIf(!!reason)("keeps the old index, dual writes, resumes after server restart, and drops it only after completion",async()=>{
  const app=await sqliteTestApp();app.config.embeddings.provider="none";await seedTextFixture(app);
  try {await withTextPostgres(async(rank,db,pg)=>{
    await copyTextMainTables(app.db,db);
    for(const kind of kinds) {let after="";for(;;){const b=await reindexTextBatch(app,rank,kind,{job:"full",after,limit:100},db);if(b.done)break;after=b.nextCursor;}}
    const original=(await rank.query("chunk",{terms:["退款"],limit:1000})).map(h=>h.id);
    const index=await PostgresTextSwitch.open(app,db);
    // This fixture has just completed all four ts_rank rebuilds.
    await run(db,"insert into text_index_state(singleton,active,building,kind,cursor) values(1,'ts_rank',null,'chunk','')");
    await index.select("bm25");
    expect(await index.state()).toMatchObject({active:"ts_rank",building:"bm25",kind:"chunk",cursor:""});
    expect((await index.query("chunk",{terms:["退款"],limit:1000})).map(h=>h.id)).toEqual(original);
    await index.step(17);const saved=await index.state();expect(saved?.cursor).not.toBe("");
    const stateBefore=await all(db,"select active,building,kind,cursor from text_index_state"),targetBefore=await all(db,"select id from chunks_bm25 order by id");
    const put=vi.spyOn(PostgresBm25TextIndex.prototype,"put").mockImplementation(()=>{throw new Error("batch failure");});
    try{await expect(()=>index.step(17)).rejects.toThrow("batch failure");}finally{put.mockRestore();}
    expect(await all(db,"select active,building,kind,cursor from text_index_state")).toEqual(stateBefore);
    expect(await all(db,"select id from chunks_bm25 order by id")).toEqual(targetBefore);
    const id=original[0];await tx(db,async ()=>{await run(db,"update chunks set text='livechange' where id=?",Number(id));await index.put("chunk",[{id,spaceId:"project-a",titleTerms:[],bodyTerms:["livechange"]}]);});
    expect((await index.query("chunk",{terms:["livechange"],limit:10})).map(h=>h.id)).toContain(id);
    expect((await all(db,"select id from chunks_bm25_terms where term='livechange'")).map(r=>String(r.id))).toContain(id);
    restartPostgres(findPostgres()!,pg);
    const driver=new PostgresDriver({dir:process.env.OMEM_SQL_DRIVER_DIR!,connection:pg.connection});
    try {
      const reopenedDb=sqlDriverDb(driver),resumed=await PostgresTextSwitch.open(app,reopenedDb);await resumed.select("bm25");
      expect(await resumed.state()).toEqual(saved);await resumed.rebuild();
      expect(await resumed.state()).toMatchObject({active:"bm25",building:null});
      expect((await one(reopenedDb,"select to_regclass('chunks_text') is null gone"))?.gone).toBe(1);
      expect((await resumed.query("chunk",{terms:["livechange"],limit:10})).map(h=>h.id)).toContain(id);
      // Change the target mid-build and then cancel back to the complete active ranking.
      await resumed.select("ts_rank");await resumed.step(17);await resumed.select("bm25");
      expect(await resumed.state()).toMatchObject({active:"bm25",building:null});
      expect((await one(reopenedDb,"select to_regclass('chunks_text') is null gone"))?.gone).toBe(1);
      await resumed.select("ts_rank");await resumed.rebuild();expect((await resumed.state())?.active).toBe("ts_rank");
      expect((await one(reopenedDb,"select to_regclass('chunks_bm25_terms') is null gone"))?.gone).toBe(1);
    } finally {await driver.close();}
  });} finally {app.db.close();rmSync(app.home,{recursive:true,force:true});}
},60000);
const runtime=process.env.OMEM_PG_BM25_RUNTIME;
it.skipIf(!!reason||!runtime)("switches all three rankings and probes extension availability as an ordinary reader",async()=>{
  const app=await sqliteTestApp();app.config.embeddings.provider="none";await seedTextFixture(app);
  try {await withPgTextsearch(runtime!,async(db,pg)=>{
    await copyTextMainTables(app.db,db);
    const index=await PostgresTextSwitch.open(app,db);
    for(const ranking of ["pg_textsearch","bm25","ts_rank"] as const){
      await index.select(ranking);await index.rebuild();expect((await index.state())?.active).toBe(ranking);
      if (ranking === "pg_textsearch") expect((await one<{n:number}>(db,"select reltuples n from pg_class where oid='chunks_pg_textsearch'::regclass"))!.n).toBeGreaterThan(0);
      for(const kind of kinds) expect(await index.query(kind,{terms:["退款"],limit:5})).toHaveLength(5);
    }
    expect(await postgresTextCapabilities(db)).toMatchObject({extensionInstalled:true,extensionUsable:true,preloaded:true});
    await pg.psql(`create role fixture_reader login${pg.connection.password?` password '${pg.connection.password}'`:""}; grant usage on schema public to fixture_reader;`,true);
    const driver=new PostgresDriver({dir:process.env.OMEM_SQL_DRIVER_DIR!,connection:{...pg.connection,user:"fixture_reader"}});
    try {
      const reader=sqlDriverDb(driver);expect((await postgresTextCapabilities(reader)).extensionUsable).toBe(true);
      await pg.psql("revoke usage on schema public from public; revoke usage on schema public from fixture_reader;",true);
      expect((await postgresTextCapabilities(reader)).extensionUsable).toBe(false);
      await pg.psql("drop extension pg_textsearch; grant usage,create on schema public to fixture_reader; grant create on database postgres to fixture_reader;",true);
      expect(await postgresTextCapabilities(db)).toMatchObject({extensionInstalled:false,extensionUsable:true});
      expect(await postgresTextCapabilities(reader)).toMatchObject({extensionInstalled:false,extensionUsable:false});
      const unusedVectorProbe=vi.spyOn(embeddings,"getEmbedder").mockRejectedValue(new Error("unneeded vector probe"));
      try {
        app.config.database={backend:"postgres"};
        const prepared=await preparePostgresTextIndex(app,db);expect(prepared.selection.ranking).toBe("pg_textsearch");
        expect(unusedVectorProbe).not.toHaveBeenCalled();await prepared.ready;
        expect((await postgresTextCapabilities(db)).extensionInstalled).toBe(true);
      } finally {unusedVectorProbe.mockRestore();}
    }finally{await driver.close();}
  });} finally{app.db.close();rmSync(app.home,{recursive:true,force:true});}
},60000);

it.skipIf(!!reason)("uses the application's actual embedder availability and falls back without failing startup",async()=>{
  const app=await sqliteTestApp();app.config.embeddings.provider="local";
  app.config.database={backend:"postgres",postgres:{...app.config.database.postgres,textRanking:"pg_textsearch",connectionTimeoutMillis:5000,deadlineMillis:30000,passwordEnv:"OMEM_POSTGRES_PASSWORD"}};
  const available=vi.spyOn(embeddings,"getEmbedder").mockResolvedValue(null);
  try {await withTextPostgres(async(_rank,db)=>{
    const prepared=await preparePostgresTextIndex(app,db);expect(available).toHaveBeenCalledWith(app);
    expect(prepared.selection).toMatchObject({ranking:"bm25",fallback:{requested:"pg_textsearch"}});
    await prepared.ready;expect((await prepared.index.state())?.active).toBe("bm25");
    expect(await all(app.db,"select count(*) n from incidents where code='postgres-text-ranking-fallback'")).toEqual([{n:1}]);
    expect(postgresTextStatus(app)?.state?.active).toBe("bm25");
  });}finally{available.mockRestore();app.db.close();rmSync(app.home,{recursive:true,force:true});}
},60000);
it.skipIf(!!reason)("prints the selected ranking in setup --check and only reads PostgreSQL catalogs",async()=>{
  const app=await sqliteTestApp();app.config.embeddings.provider="none";
  try {await withTextPostgres(async(_rank,db,pg)=>{
    // The stored configuration never carries a password; the Windows cluster's random one comes from the environment.
    const {password,...connection}=pg.connection;if(password)vi.stubEnv("OMEM_POSTGRES_PASSWORD",password);
    app.config.database={backend:"postgres",postgres:{...connection,textRanking:"pg_textsearch",connectionTimeoutMillis:5000,deadlineMillis:30000,passwordEnv:"OMEM_POSTGRES_PASSWORD"}};
    const {setupDatabaseSection}=await import("../../../../src/setup.ts");
    const output=vi.spyOn(process.stderr,"write").mockImplementation(()=>true);
    // This database only holds the text-index experiment, never `setup database --init`: the check still reports the ranking, then fails on the unversioned schema.
    try {expect(await setupDatabaseSection(app.config,app.home,{check:true,app})).toBe(false);
      expect(output).toHaveBeenCalledWith(expect.stringContaining("表结构："));
      expect(output).toHaveBeenCalledWith(expect.stringContaining("全文排序：bm25"));
      expect(output).toHaveBeenCalledWith(expect.stringContaining("指定排序已回退"));
    } finally {output.mockRestore();}
    expect((await one(db,"select to_regclass('text_index_state') is not null present"))?.present).toBe(0);
    expect((await one(db,"select exists(select 1 from pg_extension where extname='pg_textsearch') present"))?.present).toBe(0);
    const {probePostgresTextRanking}=await import("../../../../src/kernel/db/sql-driver/setup.ts");
    await probePostgresTextRanking(app);expect(postgresTextStatus(app)?.selection.ranking).toBe("bm25");
    expect((await one(db,"select to_regclass('text_index_state') is not null present"))?.present).toBe(0);
    expect(await all(app.db,"select code from incidents where code='postgres-text-ranking-fallback'")).toHaveLength(1);
  });} finally {app.db.close();rmSync(app.home,{recursive:true,force:true});}
},60000);

it.skipIf(!!reason)("fully builds an unrecorded index even when all four ts_rank tables already exist",async()=>{
  const app=await sqliteTestApp();app.config.embeddings.provider="none";await seedTextFixture(app);
  try {await withTextPostgres(async(rank,db)=>{
    await copyTextMainTables(app.db,db);const index=await PostgresTextSwitch.open(app,db);await index.select("ts_rank");
    expect(await index.state()).toMatchObject({active:null,building:"ts_rank"});
    expect(await index.query("chunk",{terms:["退款"],limit:5})).toEqual([]);
    await index.rebuild();expect(await index.state()).toMatchObject({active:"ts_rank",building:null});
    expect(await rank.query("chunk",{terms:["退款"],limit:5})).toHaveLength(5);
  });} finally{app.db.close();rmSync(app.home,{recursive:true,force:true});}
},60000);
it.skipIf(!!reason)("rebuilds pages while an owner writer holds the main row without reversing lock order",async()=>{
  const app=await sqliteTestApp();app.config.embeddings.provider="none";await seedTextFixture(app);
  try {await withTextPostgres(async(rank,db,pg)=>{
    await copyTextMainTables(app.db,db);const index=await PostgresTextSwitch.open(app,db);await index.select("ts_rank");await index.rebuild();
    await index.select("bm25");while((await index.state())!.kind!=="page") await index.step();
    const record=(await prepareTextBatch(app,rank,"page",{job:"full",after:"",limit:1})).records[0];
    const parentPid=(await one<{pid:number}>(db,"select pg_backend_pid() pid"))!.pid;
    let ready!:()=>void,failed!:(e:unknown)=>void,done!:()=>void,doneFailed!:(e:unknown)=>void;
    const locked=new Promise<void>((resolve,reject)=>{ready=resolve;failed=reject;});
    const completed=new Promise<void>((resolve,reject)=>{done=resolve;doneFailed=reject;});
    void completed.catch(()=>{});
    const worker=new Worker(new URL("./text-index-page-writer.ts",import.meta.url),{workerData:{dir:process.env.OMEM_SQL_DRIVER_DIR!,connection:pg.connection,parentPid,record}});
    worker.on("message",message=>{if(message==="locked")ready();else if(message==="done")done();else if(message.error){failed(new Error(message.error));doneFailed(new Error(message.error));}});
    worker.on("error",error=>{failed(error);doneFailed(error);});
    try {await locked;await expect((()=>index.step())()).resolves.not.toThrow();await completed;await index.rebuild();expect(await index.state()).toMatchObject({active:"bm25",building:null});}
    finally {await worker.terminate();}
  });} finally{app.db.close();rmSync(app.home,{recursive:true,force:true});}
},60000);
