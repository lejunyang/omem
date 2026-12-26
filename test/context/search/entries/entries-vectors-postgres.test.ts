import * as queries from "../../../../src/core/db.ts";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sqliteTestApp } from "../../../helpers.ts";
import { all, one, run, type Db } from "../../../../src/core/db.ts";
import type { App } from "../../../../src/core/app.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { pack } from "../../../../src/context/search/vectors/vector-codec.ts";
import { MemoryIndex, setVectorIndex } from "../../../../src/context/search/vectors/vectors.ts";
import { resetEmbedder, setEmbedderForTests, vectorSearch } from "../../../../src/context/search/vectors/embeddings.ts";
import { copyTextMainTables, textPostgresSkipReason, withTextPostgres } from "../../../../scripts/text-index-pg-experiment.ts";

/**
 * Share-entry originals in vector search on PostgreSQL: the same top-k as SQLite, and the statement
 * that reads the originals' chunks looks them up through `chunks_source`, not by scanning all chunks.
 * The vector worker runs the same MemoryIndex.search on its PostgreSQL connection.
 */
afterEach(() => new Promise<void>(r => setImmediate(r)));

const q = new Float32Array([1, 0]);
const reason = textPostgresSkipReason();
if (reason) console.log(`跳过 PostgreSQL 向量条目测试：${reason}`);

describe.skipIf(!!reason)("PostgreSQL vector search with entry originals", () => {
  let app: Awaited<ReturnType<typeof sqliteTestApp>>, pgDb: Db, release: () => void, fixture: Promise<void>;
  let original: string, sibling: string, team: string;
  const chunkOf = async (db: Db, source: string) => (await one<{ id: number }>(db, "select id from chunks where source_id=?", source))!.id;

  beforeAll(async () => {
    app = await sqliteTestApp();
    app.config.embeddings.provider = "local";
    await createSpace(app, { id: "team-shop", name: "示例商城", kind: "project" });
    await createSpace(app, { id: "private-a", name: "小王的资料", kind: "project" });
    const put = async (spaceId: string, uri: string, text: string, vec: number[]) => {
      const s = await upsertSource(app, { spaceId, kind: "note", uri, title: uri, text });
      await run(app.db, "update chunks set embedding=? where source_id=?", pack(new Float32Array(vec)), s.id);
      return s.id;
    };
    // The original is close to the query; its neighbour in the same space is closer still and must stay out.
    original = await put("private-a", "refund-notes", "退款流程说明", [0.9, 0.1]);
    sibling = await put("private-a", "salary", "个人记录", [1, 0]);
    team = await put("team-shop", "orders", "订单说明", [0.2, 1]);
    let ready!: () => void, fail!: (error: unknown) => void;
    const started = new Promise<void>((resolve, reject) => { ready = resolve; fail = reject; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    fixture = withTextPostgres(async (_index, db, pg) => {
      await copyTextMainTables(app.db, db);
      pgDb = db;
      // Enough other chunks, over many sources, that reading every chunk would be the planner's worst choice.
      await pg.psql(`insert into spaces(id,name,created_at,updated_at) values('filler','其他资料','now','now');
        insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at)
        select 'filler-'||i, 'filler', 'note', 'u'||i, 't', 'h', 'x', 'now', 'now' from generate_series(0,19999) i;
        insert into chunks(source_id,space_id,ord,kind,line_start,line_end,text,embedding)
        select 'filler-'||(i%20000), 'filler', i, 'section', 1, 1, 'x', decode('00','hex') from generate_series(1,200000) i;
        analyze chunks;`, true);
      ready(); await gate;
    }).catch(fail);
    await started;
  }, 120000);
  afterAll(async () => { release?.(); await fixture; app?.db.close(); setVectorIndex(new MemoryIndex()); resetEmbedder(); }, 30000);

  async function top(db: Db) {
    setVectorIndex(new MemoryIndex());
    setEmbedderForTests({ id: "test", embed: async texts => texts.map(() => q) });
    return vectorSearch({ db, config: app.config } as App, "退款", ["team-shop"], 2, undefined,
      [{ originalId: original, entryId: "se-shop-1", originalSpaceId: "private-a" }]);
  }

  it("ranks the original as SQLite does, and nothing else of its space", async () => {
    const sqlite = await top(app.db);
    expect(sqlite.map(h => h.chunkId)).toEqual([await chunkOf(app.db, original), await chunkOf(app.db, team)]);
    const pg = await top(pgDb);
    expect(pg).toEqual(sqlite);
    expect(pg.map(h => h.chunkId)).not.toContain(await chunkOf(pgDb, sibling));
  });

  it("reads the originals' chunks through chunks_source, without scanning all chunks", async () => {
    const spy = vi.spyOn(queries, "iterate");
    let statements: string[];
    try {
      await top(pgDb);
      statements = spy.mock.calls.filter(([db, sql]) => db === pgDb && /from chunks where source_id/.test(sql)).map(([, sql]) => sql);
    } finally { spy.mockRestore(); }
    expect(statements).toHaveLength(1);
    // Twenty originals, as a team sharing a handful of documents would have.
    const ids = JSON.stringify([original, ...Array.from({ length: 19 }, (_, i) => `filler-${i * 7 + 1}`)]);
    const plan = (await all<{ "QUERY PLAN": string }>(pgDb, `explain ${statements[0]}`, ids)).map(r => Object.values(r)[0]).join("\n");
    expect(plan).toMatch(/chunks_source/);
    expect(plan).not.toMatch(/Seq Scan on chunks/);
  });
});
