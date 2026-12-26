import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, rmSync } from "node:fs";
import { sqliteTestApp } from "../../../helpers.ts";
import { seedTextFixture, queries } from "./text-index-fixture.ts";
import { SQLiteTextIndex } from "../../../../src/context/search/sqlite-text-index.ts";
import { withPgTextsearch } from "../../../../scripts/text-index-pg-bm25.ts";
import { PostgresPgTextsearchIndex } from "../../../../src/context/search/postgres/postgres-pg-textsearch-index.ts";
import { copyTextMainTables, textPostgresSkipReason } from "../../../../scripts/text-index-pg-experiment.ts";
import { all, run, tx, type Db } from "../../../../src/core/db.ts";
import { terms, queryTerms } from "../../../../src/context/search/tokenize.ts";
import type { TextQuery } from "../../../../src/context/search/text-index.ts";

const runtime = process.env.OMEM_PG_BM25_RUNTIME;
const reason = textPostgresSkipReason() ?? (!runtime ? "设置 OMEM_PG_BM25_RUNTIME 指向隔离的扩展运行时" : undefined);
if (reason) console.log(`跳过 pg_textsearch 实验夹具：${reason}`);
describe.skipIf(!!reason)("pg_textsearch backend", () => {
  let app: Awaited<ReturnType<typeof sqliteTestApp>>, db: Db, index: PostgresPgTextsearchIndex, sqlite: SQLiteTextIndex;
  let ids: Awaited<ReturnType<typeof seedTextFixture>>, release: () => void, fixture: Promise<void>, dir: string;
  beforeAll(async () => {
    app = await sqliteTestApp(); app.config.embeddings.provider = "none";
    ids = await seedTextFixture(app); sqlite = new SQLiteTextIndex(app.db);
    let ready!: () => void, fail!: (error: unknown) => void;
    const started = new Promise<void>((resolve, reject) => { ready = resolve; fail = reject; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    fixture = withPgTextsearch(runtime!, async (database, pg) => {
      db = database; dir = pg.dir; await copyTextMainTables(app.db, db);
      index = new PostgresPgTextsearchIndex(db); await index.create("chunk");
      const owners = await index.owners("chunk", "", 500, false);
      await index.put("chunk", owners.map(r => ({ id: r.id, spaceId: r.spaceId, titleTerms: terms(r.title), bodyTerms: terms(r.body) })));
      ready(); await gate;
    }).catch(fail);
    await started;
  }, 60000);
  afterAll(async () => {
    release?.(); await fixture; app?.db.close();
    if (app) rmSync(app.home, { recursive: true, force: true });
    if (dir) expect(existsSync(dir)).toBe(false);
  }, 30000);
  async function compare(args: TextQuery) {
    const full = await index.query("chunk", { ...args, limit: 1000 }), other = await sqlite.query("chunk", { ...args, limit: 1000 });
    expect(full.map(r => r.id).sort()).toEqual(other.map(r => r.id).sort());
    const payloads = new Map(other.map(r => [r.id, r.data]));
    for (const hit of full) expect(hit.data).toEqual(payloads.get(hit.id));
    expect(await index.query("chunk", args)).toEqual(full.slice(0, args.limit));
  }
  it("keeps complete OR candidates and filters before the top-k limit", async () => {
    for (const query of queries) for (const args of [{}, { spaces: ["project-a"] }, { spaces: [] },
      { visibility: { sourceKinds: ["note"] } }, { visibility: { sourceIds: ids.sources.slice(0, 20) } },
      { visibility: { sourceIds: [] } }, { visibility: { excludeSpaces: ["project-a"] } }])
      await compare({ ...args, terms: queryTerms(query), limit: 3 });
    for (const database of [app.db, db]) {
      await run(database, "update sources set attention='ignore' where id=?", ids.sources[0]);
      await run(database, "update sources set deleted_at='2026-02-01' where id=?", ids.sources[5]);
      await run(database, "update sources set node_level='ignore',node_level_by='owner',attention='focus',attention_by='agent' where id=?", ids.sources[10]);
    }
    for (const includeIgnored of [false, true]) await compare({ terms: queryTerms("退款 refundPayment 事务"), limit: 2, visibility: { includeIgnored } });
  });
  it("updates and deletes index entries in the caller's rollback", async () => {
    const original = await all(db, "select id,space_id,content from chunks_pg_textsearch order by id"), id = String(original[0].id);
    await expect(() => tx(db, async () => {
      await index.remove("chunk", [id]);
      await index.put("chunk", [{ id, spaceId: "project-a", titleTerms: ["rollback"], bodyTerms: [] }]);
      await run(db, "delete from chunks where id=?", Number(id));
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    expect(await all(db, "select id,space_id,content from chunks_pg_textsearch order by id")).toEqual(original);
    await compare({ terms: ["退款"], limit: 240 });
  });
});
