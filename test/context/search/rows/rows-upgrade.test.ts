import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { all, BASELINE_VERSION, migrations, openDb } from "../../../../src/core/db.ts";
import { pendingRows } from "../../../../src/context/search/rows/embed.ts";
import { reconcileRows } from "../../../../src/context/search/rows/store.ts";
import { search } from "../../../../src/context/search/search.ts";
import { resetEmbedder, setEmbedderForTests } from "../../../../src/context/search/vectors/embeddings.ts";
import { v346 } from "../../../../src/kernel/db/migrations/0322-0346/0346.ts";
import { run as sqliteRun } from "../../../../src/kernel/db/sync.ts";
import { sqliteTestApp } from "../../../helpers.ts";

afterEach(resetEmbedder);

it("从旧的几张表升上来：记忆和问法接着用原来的向量，其余由第一次对账补齐，页面和需求点等着算向量", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-test-")), at = "2026-12-01T00:00:00.000Z";
  const vector = new Uint8Array(new Float32Array([1, 0]).buffer), kept = Buffer.from(vector).toString("hex").toUpperCase();
  const old = openDb(join(home, "omem.db"), { through: BASELINE_VERSION + migrations.indexOf(v346[0]) });
  try {
    const page = "insert into pages(id,space_id,slug,title,summary,kind,body,hash,updated_at,asks) values(?,'personal',?,?,?,'page',?,'h',?,?)";
    const memory = "insert into memories(id,space_id,kind,subject,content,status,created_at,updated_at,asks,tags,embedding) values(?,'personal','fact','网关',?,?,?,?,?,?,?)";
    sqliteRun(old, "insert into spaces(id,name,kind,created_at,updated_at) values('personal','个人','personal',?,?)", at, at);
    sqliteRun(old, page, "personal/people/wang", "people/wang", "小王", "管网关。", "证书过期找他。", at, '["网关归谁管"]');
    sqliteRun(old, memory, "m1", "证书过期那次是时钟不准", "active", at, at, '["时钟不准怎么办"]', '["运维"]', vector);
    sqliteRun(old, memory, "m2", "证书过期要人工换", "superseded", at, at, "[]", "[]", vector);
    sqliteRun(old, memory, "m3", "还没有向量的一条", "active", at, at, "[]", "[]", null);
    sqliteRun(old, "update ask_vectors set embedding=?", vector);
    sqliteRun(old, "insert into req_nodes(id,space_id,kind,title,body,created_at,updated_at) values('r','personal','feature','换证书','到期前提醒',?,?)", at, at);
  } finally { old.close(); }

  const app = await sqliteTestApp(home);
  try {
    app.config.embeddings.provider = "local";
    app.config.rerank.enabled = false;
    const sent: string[] = [];
    setEmbedderForTests({ id: "test:rows", embed: async (texts: string[]) => { sent.push(...texts); return texts.map(() => new Float32Array([1, 0])); } });
    const rows = () => all(app.db, "select item,part,kind,live,title,also,text,coalesce(hex(embedding),'') vector from search_rows order by item,part,id");
    expect(await reconcileRows(app)).toBe(5);
    expect(await rows()).toEqual([
      { item: "m1", part: "ask", kind: "memory", live: 1, title: "网关", also: "", text: "时钟不准怎么办", vector: kept },
      { item: "m1", part: "body", kind: "memory", live: 1, title: "网关", also: "运维", text: "证书过期那次是时钟不准", vector: kept },
      { item: "m2", part: "body", kind: "memory", live: 0, title: "网关", also: "", text: "证书过期要人工换", vector: kept },
      { item: "m3", part: "body", kind: "memory", live: 1, title: "网关", also: "", text: "还没有向量的一条", vector: "" },
      { item: "personal/people/wang", part: "ask", kind: "people", live: 1, title: "小王", also: "", text: "网关归谁管", vector: kept },
      { item: "personal/people/wang", part: "body", kind: "people", live: 1, title: "小王", also: "", text: "证书过期找他。", vector: "" },
      { item: "personal/people/wang", part: "title", kind: "people", live: 1, title: "小王", also: "people/wang", text: "管网关。", vector: "" },
      { item: "r", part: "body", kind: "requirements", live: 1, title: "换证书", also: "", text: "到期前提醒", vector: "" },
    ]);
    expect(await reconcileRows(app)).toBe(0);
    expect(await pendingRows(app)).toBe(4);
    const ids = async (q: string, only: string[]) => (await search(app, q, { userId: "owner", only })).map(h => h.id).sort();
    expect(await ids("证书过期", ["pages", "memory", "requirements"])).toEqual(["m1", "personal/people/wang", "r"]);
    expect(await ids("运维", ["memory"])).toEqual(["m1"]);
    // 换个说法也找得到，只给问题算了向量。
    const [hit] = await search(app, "表慢了", { userId: "owner", only: ["memory"] });
    expect(hit).toMatchObject({ id: "m1", via: ["记忆语义", "问法语义"] });
    expect(sent.filter(t => t.includes("时钟"))).toEqual([]);
  } finally { app.db.close(); rmSync(home, { recursive: true, force: true }); }
});
