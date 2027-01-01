import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { all, openDb } from "../../../../src/core/db.ts";
import { reconcileRows } from "../../../../src/context/search/rows/store.ts";
import { search } from "../../../../src/context/search/search.ts";
import { resetEmbedder, setEmbedderForTests } from "../../../../src/context/search/vectors/embeddings.ts";
import { reindexSource } from "../../../../src/context/sources/store.ts";
import { run } from "../../../../src/kernel/db/sync.ts";
import { sqliteTestApp } from "../../../helpers.ts";
import { waiting } from "../vectors/backlog.ts";
import { checkUpgraded, oldLibrary } from "./old-tables.ts";

// 另两种数据库的写在已经起好服务的地方：db-entry-postgres.test.ts 和 mysql/search-import.test.ts。
it("从旧的几张表升上来：记忆和问法接着用原来的向量，其余由第一次对账补齐，页面和需求点等着算向量", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-test-")), old = openDb(join(home, "omem.db"), { through: 345 });
  try { for (const sql of oldLibrary("x'0000803f00000000'")) run(old, sql); } finally { old.close(); }
  const app = await sqliteTestApp(home);
  try { await checkUpgraded(app); } finally { app.db.close(); rmSync(home, { recursive: true, force: true }); }
});

it("整理结果和旧问题接着用原来的向量，引用的行号由第一次对账补上，没有向量的等着算", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-test-")), ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const vector = new Uint8Array(new Float32Array([1, 0]).buffer), kept = Buffer.from(vector).toString("hex").toUpperCase(), at = ago(1);
  const old = openDb(join(home, "omem.db"), { through: 346 });
  try {
    const source = "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at,deleted_at) values(?,'personal','chat',?,?,?,?,?,?,?)";
    const note = "insert into source_findings(id,source_id,kind,topic,summary,refs,\"by\",retracted,created_at,updated_at,embedding) values(?,?,'result',?,?,?,'ingest',?,?,?,?)";
    const use = "insert into search_uses(run_id,user_id,at,text,cited,embedding) values(?,'owner',?,?,'[\"runbook\"]',?)";
    run(old, "insert into spaces(id,name,kind,created_at,updated_at) values('personal','个人','personal',?,?)", at, at);
    run(old, source, "chat", "chat", "值班群", "h1", "小王：又挂了\n小林：回滚就好了", at, at, null);
    run(old, source, "gone", "gone", "解散的群", "h2", "", at, at, at);
    run(old, source, "runbook", "runbook", "网关手册", "h3", "先看证书。", at, at, null);
    run(old, note, "f1", "chat", "网关", "回滚以后恢复", '["src:chat#L2"]', 0, at, at, vector);
    run(old, note, "f2", "chat", null, "还没有向量的一条", '["src:chat#L1"]', 0, at, at, null);
    run(old, note, "f3", "chat", null, "标成误判的一条", '["src:chat#L1"]', 1, at, at, vector);
    run(old, note, "f4", "chat", null, "太久以前的一条", '["src:chat#L1"]', 0, ago(120), ago(120), vector);
    run(old, note, "f5", "gone", null, "材料删掉了的一条", '["src:gone#L1"]', 0, at, at, vector);
    run(old, use, "r1", at, "网关连不上", vector);
    run(old, use, "r1", at, "网关重启", null);
  } finally { old.close(); }

  const app = await sqliteTestApp(home);
  try {
    app.config.embeddings.provider = "local";
    app.config.rerank.enabled = false;
    const sent: string[] = [];
    setEmbedderForTests({ id: "test:rows", embed: async (texts: string[]) => { sent.push(...texts); return texts.map(() => new Float32Array([1, 0])); } });
    for (const id of ["chat", "runbook"]) await reindexSource(app, id);
    await reconcileRows(app);
    const rows = () => all(app.db, "select item,part,kind,space_id,title,text,coalesce(place,'') place,coalesce(hex(embedding),'') vector from search_rows where kind in ('findings','uses') order by item,id");
    expect(await rows()).toEqual([
      { item: "f1", part: "note", kind: "findings", space_id: "personal", title: "网关", text: "回滚以后恢复", place: '{"source":"chat","from":2,"to":2}', vector: kept },
      { item: "f2", part: "note", kind: "findings", space_id: "personal", title: "", text: "还没有向量的一条", place: '{"source":"chat","from":1,"to":1}', vector: "" },
      { item: "r1", part: "used", kind: "uses", space_id: "", title: "", text: "网关连不上", place: "", vector: kept },
      { item: "r1", part: "used", kind: "uses", space_id: "", title: "", text: "网关重启", place: "", vector: "" },
    ]);
    expect([await reconcileRows(app), await waiting(app, "search_rows")]).toEqual([0, 2]);
    // 换个说法也找得到，只给问题算了向量。
    const hits = await search(app, "打不开", { userId: "owner", only: ["sources"] });
    expect(Object.fromEntries(hits.map(h => [h.sourceId, h.via]))).toEqual({ chat: ["整理结果"], runbook: ["以往用过"] });
    expect(sent).toEqual(["打不开"]);
  } finally { resetEmbedder(); app.db.close(); rmSync(home, { recursive: true, force: true }); }
});
