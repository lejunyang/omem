import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { sqliteTestApp } from "../../../helpers.ts";
import { all, exec, run, tx, type Db } from "../../../../src/core/db.ts";
import { SQLiteTextIndex } from "../../../../src/context/search/sqlite-text-index.ts";
import { PostgresBm25TextIndex } from "../../../../src/context/search/postgres/postgres-bm25-text-index.ts";
import { bm25Tables, bm25Schema, bm25Shard, BM25_SHARDS, BM25_TERM_CHARS } from "../../../../src/context/search/postgres/postgres-bm25-schema.ts";
import { reindexTextBatch } from "../../../../src/context/search/text-reindex.ts";
import { queryTerms, terms } from "../../../../src/context/search/tokenize.ts";
import type { TextKind, TextQuery } from "../../../../src/context/search/text-index.ts";
import { copyTextMainTables, textPostgresSkipReason, withTextPostgres } from "../../../../scripts/text-index-pg-experiment.ts";
import { queries, seedTextFixture } from "./text-index-fixture.ts";

const sequence = vi.hoisted(() => ({ value: 0 }));
vi.mock("../../../../src/core/util.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../src/core/util.ts")>(),
  newId: (prefix: string) => `${prefix}fixture${String(++sequence.value).padStart(6, "0")}`,
  now: () => "2026-01-02T00:00:00.000Z",
}));
const kinds = ["chunk", "row"] as const;
it("regenerates the independent PostgreSQL DDL byte for byte", () => {
  expect(Buffer.from(bm25Schema())).toEqual(readFileSync(new URL("../../../../schema/postgres/text-index-bm25.sql", import.meta.url)));
});
const reason = textPostgresSkipReason();
if (reason) console.log(`跳过 PostgreSQL 全文集成测试：${reason}`);
let app: Awaited<ReturnType<typeof sqliteTestApp>>, sqlite: SQLiteTextIndex, index: PostgresBm25TextIndex, db: Db;
let release: () => void, fixture: Promise<void>, pgDir: string;
let ids: Awaited<ReturnType<typeof seedTextFixture>>;
async function rebuild(kind: TextKind, batch = 17) {
  let after = "";
  for (;;) {
    const result = await reindexTextBatch(db, index, kind, { after, limit: batch });
    expect(result.scanned).toBeLessThanOrEqual(batch);
    if (result.done) break;
    after = result.nextCursor;
  }
}
async function members(kind: TextKind) {
  const pg = (await all<{ id: number | string }>(db, `select id from ${bm25Tables[kind]} order by id`)).map(r => String(r.id)).sort();
  const sq = await all<{ id: number }>(app.db, `select rowid id from ${kind === "chunk" ? "chunks_fts" : "rows_fts"}`);
  expect(pg).toEqual(sq.map(r => String(r.id)).sort());
}
/** The counts kept next to the words are what counting the words again gives. */
async function counted() {
  const df = new Map<string, number>(), stats = Array.from({ length: BM25_SHARDS }, (_, shard) => ({ shard, documents: 0, total_length: 0 }));
  for (const { id, term } of await all<{ id: number; term: string }>(db, "select id,term from rows_bm25_terms")) {
    const key = `${bm25Shard(String(id))} ${term}`;
    df.set(key, (df.get(key) ?? 0) + 1);
  }
  for (const { id, words } of await all<{ id: number; words: number }>(db, "select id,title_length+body_length words from rows_bm25")) {
    const shard = stats[bm25Shard(String(id))];
    shard.documents++; shard.total_length += words;
  }
  expect(new Map((await all<{ key: string; documents: number }>(db, "select shard||' '||term key,documents from rows_bm25_df")).map(r => [r.key, r.documents]))).toEqual(df);
  expect(await all(db, "select shard,documents,total_length from rows_bm25_stats order by shard")).toEqual(stats);
}
async function compare(kind: TextKind, args: TextQuery) {
  const sq = await sqlite.query(kind, { ...args, limit: 1000 }), pg = await index.query(kind, { ...args, limit: 1000 });
  expect(pg.map(r => r.id).sort()).toEqual(sq.map(r => r.id).sort());
  const count = args.limit;
  expect((await index.query(kind, args)).map(r => r.id)).toEqual(pg.slice(0, count).map(r => r.id));
  // Payloads must match too; algorithms only differ in rank/score.
  const byId = new Map(sq.map(r => [r.id, r.data]));
  for (const r of pg) expect(r.data).toEqual(byId.get(r.id));
  return { sq, pg };
}
describe.skipIf(!!reason).each(["maintained", "computed"] as const)("PostgreSQL BM25 %s", statistics => {
  beforeAll(async () => {
    sequence.value = 0; app = await sqliteTestApp(); app.config.embeddings.provider = "none";
    ids = await seedTextFixture(app); sqlite = new SQLiteTextIndex(app.db);
    let ready!: () => void, fail!: (error: unknown) => void;
    const started = new Promise<void>((resolve, reject) => { ready = resolve; fail = reject; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    fixture = withTextPostgres(async (_backend, database, pg) => {
      db = database; index = new PostgresBm25TextIndex(db, statistics); pgDir = pg.dir;
      for (const kind of kinds) await index.create(kind);
      await copyTextMainTables(app.db, db);
      for (const kind of kinds) await rebuild(kind);
      ready(); await gate;
    }).catch(fail);
    await started;
  }, 60000);
  afterAll(async () => {
    release?.(); await fixture;
    app?.db.close(); if (app) rmSync(app.home, { recursive: true, force: true });
    expect(existsSync(pgDir)).toBe(false);
  }, 30000);
  it("installs after the baseline, is idempotent, and rebuilds both fixture memberships", async () => {
    for (const kind of kinds) { await index.create(kind); await members(kind); }
    expect(await all(db, "select indexname from pg_indexes where indexname like '%_bm25_terms_id'")).toHaveLength(2);
    expect(await all(db, "select id from chunks_bm25")).toHaveLength(240);
    // 120 pages of a summary, a section and a question; 120 memories with a question each; 120 requirements.
    expect(await all(db, "select id from rows_bm25")).toHaveLength(720);
    for (const kind of kinds) {
      expect(await index.owners(kind, "", 17)).toEqual(await sqlite.owners(kind, "", 17));
      const after = (await index.owners(kind, "", 17)).at(-1)!.id;
      expect(await index.owners(kind, after, 17)).toEqual(await sqlite.owners(kind, after, 17));
    }
  });
  it("indexes a row of many words across the PostgreSQL parameter limit and restores its statistics", async () => {
    // Keep the contentless-delete oracle's tombstone statistics out of the main fixture.
    const oracleApp = await sqliteTestApp(), oracle = new SQLiteTextIndex(oracleApp.db);
    await exec(db, "create schema large_row; create table large_row.search_rows (like public.search_rows including all); set search_path=large_row,public;");
    const large = new PostgresBm25TextIndex(db, statistics); await large.create("row");
    const put = async (id: number, bodyTerms: string[]) => {
      for (const [database, backend] of [[oracleApp.db, oracle], [db, large]] as const) {
        await run(database, "insert into search_rows(id,kind,item,part,space_id,at,version,text) values(?,'pages',?,'body','personal','2026-01-01','',?)", id, `personal/${id}`, bodyTerms.join(" "));
        await backend.put("row", [{ id: String(id), spaceId: "personal", titleTerms: [], bodyTerms }]);
      }
    };
    try {
      for (let i = 0; i < 5; i++) await put(i + 1, ["other" + String.fromCharCode(97 + i)]);
      const before = await all(db, "select shard,documents,total_length from rows_bm25_stats order by shard");
      const words = Array.from({ length: 17000 }, (_, i) => "word" + [Math.floor(i / 676), Math.floor(i / 26) % 26, i % 26].map(n => String.fromCharCode(97 + n)).join(""));
      await put(6, words);
      const args = { terms: [words.at(-1)!], limit: 1 };
      const pg = await large.query("row", args), sq = await oracle.query("row", args);
      expect(pg.map(r => r.id)).toEqual(["6"]);
      expect(pg[0].data).toEqual(sq[0].data);
      expect(pg[0].score).toBeCloseTo(-sq[0].score, 9);
      expect(await all(db, "select count(*) n from rows_bm25_terms where id=6")).toEqual([{ n: 17000 }]);
      await large.remove("row", ["6"]);
      expect(await all(db, "select shard,documents,total_length from rows_bm25_stats order by shard")).toEqual(before);
    } finally {
      await exec(db, "set search_path=public; drop schema large_row cascade;");
      oracleApp.db.close(); rmSync(oracleApp.home, { recursive: true, force: true });
    }
  }, 30000);
  it("indexes a word longer than a btree row holds and finds it again by the same word", async () => {
    await exec(db, "create schema long_word; create table long_word.search_rows (like public.search_rows including all); set search_path=long_word,public;");
    const index = new PostgresBm25TextIndex(db, statistics); await index.create("row");
    try {
      // A run of letters and digits the tokenizer keeps whole (6,400 hex characters, which do not compress), past PostgreSQL's ~2.7 KB index row.
      const long = Array.from({ length: 100 }, (_, i) => createHash("sha256").update(String(i)).digest("hex")).join("");
      await run(db, "insert into search_rows(id,kind,item,part,space_id,at,version,text) values(1,'pages','personal/long','body','personal','2026-01-01','',?)", long);
      await expect((() => index.put("row", [{ id: "1", spaceId: "personal", titleTerms: [], bodyTerms: terms(long) }]))()).resolves.not.toThrow();
      expect((await all<{ n: number }>(db, "select max(length(term)) n from rows_bm25_terms"))[0].n).toBeLessThanOrEqual(BM25_TERM_CHARS);
      expect((await index.query("row", { terms: queryTerms(long), limit: 5 })).map(r => r.id)).toEqual(["1"]);
      expect(await index.query("row", { terms: queryTerms("unrelated"), limit: 5 })).toEqual([]);
    } finally { await exec(db, "set search_path=public; drop schema long_word cascade;"); }
  });
  it("compares 11 queries × seven profiles before truncation and reports top10/top60 overlap", async () => {
    const profiles: { kinds: readonly TextKind[]; args: Partial<TextQuery> }[] = [
      { kinds, args: {} }, { kinds, args: { spaces: ["project-a"] } },
      { kinds: ["chunk"], args: { visibility: { sourceKinds: ["note"] } } },
      { kinds: ["row"], args: { visibility: { rowKinds: ["pages"] } } }, { kinds: ["row"], args: { visibility: { rowKinds: ["memory"], history: true } } },
      { kinds: ["row"], args: { visibility: { rowKinds: ["requirements"] } } }, { kinds, args: { spaces: ["project-b"] } },
    ];
    for (const query of queries) {
      for (const profile of profiles) for (const kind of profile.kinds) await compare(kind, { terms: queryTerms(query), limit: 60, ...profile.args });
    }
    // Exact FTS5 formula on pre-tokenized fixture terms, including frequent-term IDF floors.
    for (const kind of kinds) for (const query of ["退款", "refundPayment", "订单 事务", "accessToken user_id"]) {
      const { sq, pg } = await compare(kind, { terms: queryTerms(query), limit: 1000 });
      const byId = new Map(sq.map(r => [r.id, r.score]));
      for (const hit of pg) expect(hit.score).toBeCloseTo(-byId.get(hit.id)!, 9);
    }
  });
  it("applies every visibility field before LIMIT including history and inherited ignore", async () => {
    const update = async (sql: string, ...params: (string | number)[]) => { await run(app.db, sql, ...params); await run(db, sql, ...params); };
    await update("update sources set attention='ignore' where id=?", ids.sources[0]);
    await update("update sources set node_level='ignore',node_level_by='owner',attention='focus',attention_by='agent' where id=?", ids.sources[5]);
    await update("update sources set deleted_at='2026-02-01' where id=?", ids.sources[10]);
    await update("update search_rows set live=0 where item in (?,?)", ids.memories[0], ids.memories[5]);
    await update("update search_rows set kind='people' where item=?", "project-a/guide-0");
    for (const visibility of [
      {}, { excludeSpaces: ["project-a"] }, { sourceKinds: ["note"] }, { sourceIds: ids.sources.slice(0, 20) },
      { sourceIds: [] }, { includeIgnored: true }, { excludeSpaces: ["project-a"], includeIgnored: true },
    ]) await compare("chunk", { terms: queryTerms("退款 refundPayment 事务"), visibility, limit: 3 });
    const pages = { sql: "select id from pages where space_id = ?", params: ["project-b"] };
    for (const visibility of [
      {}, { excludeSpaces: ["project-a"] }, { history: true }, { rowKinds: ["pages"] }, { rowKinds: ["pages", "people"] }, { rowKinds: [] },
      { rowParts: ["ask"] }, { rowParts: [] }, { among: pages }, { among: pages, rowParts: ["title"] },
      { excludeSpaces: ["project-a"], rowKinds: ["memory"], rowParts: ["ask"], history: true },
    ]) await compare("row", { terms: queryTerms("退款 refundPayment 事务"), visibility, limit: 3 });
    for (const kind of kinds) {
      await compare(kind, { terms: ["退款"], spaces: [], limit: 3 });
      await compare(kind, { terms: ["退款"], spaces: ["project-a"], visibility: { excludeSpaces: ["project-a"] }, limit: 3 });
    }
  });
  it("replaces, removes, adds and rolls back main tables and both indexes together", async () => {
    for (const kind of kinds) {
      const main = kind === "chunk" ? "chunks" : "search_rows";
      const owner = (await index.owners(kind, "", 1))[0];
      const t = bm25Tables[kind];
      const statisticsBefore = [await all(db, `select term,shard,documents from ${t}_df order by term,shard`), await all(db, `select shard,documents,total_length from ${t}_stats order by shard`), await all(db, `select term,id,title_tf,body_tf from ${t}_terms order by term,id`)];
      const before = await all(db, `select id,space_id,title_length,body_length from ${bm25Tables[kind]} order by id`);
      const original = await all(db, `select id from ${main} order by id`);
      await expect(() => tx(db, async () => {
        await index.remove(kind, [owner.id]);
        await index.put(kind, [{ id: owner.id, spaceId: owner.spaceId, titleTerms: ["rollback"], bodyTerms: [] }]);
        await run(db, `delete from ${main} where id=?`, Number(owner.id));
        throw new Error("rollback");
      })).rejects.toThrow("rollback");
      expect(await all(db, `select id,space_id,title_length,body_length from ${bm25Tables[kind]} order by id`)).toEqual(before);
      expect([await all(db, `select term,shard,documents from ${t}_df order by term,shard`), await all(db, `select shard,documents,total_length from ${t}_stats order by shard`), await all(db, `select term,id,title_tf,body_tf from ${t}_terms order by term,id`)]).toEqual(statisticsBefore);
      expect(await all(db, `select id from ${main} order by id`)).toEqual(original);
      const clone = (await all<Record<string, string | number | null>>(app.db, `select * from ${main} where id=?`, Number(owner.id)))[0];
      const newId = 9001;
      clone.id = newId;
      const columns = Object.keys(clone);
      const added = { id: String(newId), spaceId: owner.spaceId, titleTerms: ["addedrecord"], bodyTerms: ["退款"] };
      for (const [database, backend] of [[app.db, sqlite], [db, index]] as const) await tx(database, async () => {
        await run(database, `insert into ${main}(${columns.join(",")}) values(${columns.map(() => "?").join(",")})`, ...columns.map(c => clone[c]));
        await backend.put(kind, [added]);
      });
      await members(kind); await compare(kind, { terms: ["addedrecord"], limit: 10 });
      for (const [database, backend] of [[app.db, sqlite], [db, index]] as const) await tx(database, async () => {
        await backend.remove(kind, [String(newId)]);
        await run(database, `delete from ${main} where id=?`, newId);
      });
      await members(kind);
      const record = { id: owner.id, spaceId: owner.spaceId, titleTerms: ["replacement"], bodyTerms: ["退款"] };
      await index.put(kind, [record]); await sqlite.put(kind, [record]); await members(kind);
      await compare(kind, { terms: ["replacement"], limit: 10 });
      await index.remove(kind, [owner.id]); await sqlite.remove(kind, [owner.id]); await members(kind);
      await index.put(kind, [record]); await sqlite.put(kind, [record]); await members(kind);
    }
  });
  it("keeps the counts right when one call replaces, adds and repeats more records than are written together", async () => {
    const rows = await all<{ id: number; space_id: string }>(db, "select id,space_id from rows_bm25 order by id limit 250");
    const records = rows.map((r, i) => ({ id: String(r.id), spaceId: r.space_id, titleTerms: ["退款", "Refund"], bodyTerms: ["退款", `part${i % 7}`] }));
    await counted();
    await index.remove("row", records.slice(0, 120).map(r => r.id));
    await counted();
    await index.put("row", [{ ...records[0], bodyTerms: ["earlier"] }, ...records]);
    await counted();
    expect(await index.query("row", { terms: ["earlier"], limit: 5 })).toEqual([]);
    expect(await index.query("row", { terms: ["part6"], limit: 100, visibility: { history: true } })).toHaveLength(35);
    await index.remove("row", [...records.map(r => r.id), "999999"]);
    await counted();
    expect(await index.query("row", { terms: ["part6"], limit: 100, visibility: { history: true } })).toEqual([]);
    await rebuild("row"); await members("row");
  });
  it("leaves out the rows words do not look through when rebuilding, and keeps the old batch when one fails", async () => {
    for (const database of [app.db, db]) await run(database, "update search_rows set part='note' where item='project-a/guide-0' and part='title'");
    for (const kind of kinds) {
      let after = "";
      for (;;) {
        const batch = await reindexTextBatch(app.db, sqlite, kind, { after, limit: 17 });
        if (batch.done) break; after = batch.nextCursor;
      }
      await rebuild(kind); await members(kind);
    }
    expect((await sqlite.query("row", { terms: ["退款"], limit: 1000, visibility: { rowParts: ["note"] } }))).toEqual([]);
    const before = await all(db, "select id,space_id,title_length,body_length from rows_bm25 order by id"), rows = await all(db, "select id,part from search_rows order by id");
    const originalPut = index.put;
    const put = vi.spyOn(index, "put").mockImplementation(async function(kind, records) {
      await originalPut.call(index, kind, records);
      throw new Error("batch failed");
    });
    try { await expect(() => rebuild("row")).rejects.toThrow("batch failed"); } finally { put.mockRestore(); }
    expect(await all(db, "select id,space_id,title_length,body_length from rows_bm25 order by id")).toEqual(before);
    expect(await all(db, "select id,part from search_rows order by id")).toEqual(rows);
    await rebuild("row"); await members("row");
  });
  it("uses weights, ties in the order written and safe OR terms; documents Unicode folding", async () => {
    const records = [
      { id: "9101", spaceId: "project-a", titleTerms: terms("退款 café refundPayment the"), bodyTerms: [] },
      { id: "9102", spaceId: "project-a", titleTerms: [], bodyTerms: terms("退款 café refundPayment the") },
    ];
    for (const record of records) await run(db, "insert into search_rows(id,kind,item,part,space_id,at,version,text) values(?,'pages',?,'body',?,'2026-01-01','','')", Number(record.id), `project-a/${record.id}`, record.spaceId);
    await index.put("row", records);
    expect((await index.query("row", { terms: ["the"], weights: [4, 1], limit: 10 })).map(r => r.id)).toEqual(["9101", "9102"]);
    expect((await index.query("row", { terms: ["the"], weights: [1, 4], limit: 10 })).map(r => r.id)).toEqual(["9102", "9101"]);
    expect((await index.query("row", { terms: ["the"], weights: [1, 1], limit: 10 })).map(r => r.id)).toEqual(["9101", "9102"]);
    expect((await index.query("row", { terms: ["the"], weights: [0, 0], limit: 10 })).map(r => [r.id, r.score])).toEqual([["9101", 0], ["9102", 0]]);
    expect((await index.query("row", { terms: ["the"], weights: [0.4, 0.1], limit: 10 })).map(r => r.id)).toEqual(["9101", "9102"]);
    expect(await index.query("row", { terms: ["cafe"], limit: 10 })).toEqual([]);
    expect(await index.query("row", { terms: ["café"], limit: 10 })).toHaveLength(2);
    for (const term of ["x'y", "x\\y", "a | !b:*", "(c&d)"]) {
      expect(await index.query("row", { terms: [term], limit: 10 })).toEqual([]);
    }
    expect(await index.query("row", { terms: ["the", "definitelyabsent"], limit: 10 })).toHaveLength(2);
    expect(await index.query("row", { terms: ["THE"], limit: 10 })).toHaveLength(2);
  });
});
