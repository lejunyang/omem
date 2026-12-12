import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { sqliteTestApp } from "../../../helpers.ts";
import { all, exec, run, tx, type Db } from "../../../../src/core/db.ts";
import { SQLiteTextIndex } from "../../../../src/context/search/sqlite-text-index.ts";
import { PostgresBm25TextIndex } from "../../../../src/context/search/postgres/postgres-bm25-text-index.ts";
import { bm25Tables, bm25Schema, BM25_TERM_CHARS } from "../../../../src/context/search/postgres/postgres-bm25-schema.ts";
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
const kinds = ["chunk", "page", "memory", "requirement"] as const;
it("regenerates the independent PostgreSQL DDL byte for byte", () => {
  expect(Buffer.from(bm25Schema())).toEqual(readFileSync(new URL("../../../../schema/postgres/text-index-bm25.sql", import.meta.url)));
});
const reason = textPostgresSkipReason();
if (reason) console.log(`跳过 PostgreSQL 全文集成测试：${reason}`);
let app: ReturnType<typeof sqliteTestApp>, sqlite: SQLiteTextIndex, index: PostgresBm25TextIndex, db: Db;
let release: () => void, fixture: Promise<void>, pgDir: string;
let ids: ReturnType<typeof seedTextFixture>;
function rebuild(kind: TextKind, batch = 17) {
  let after = "";
  for (;;) {
    const result = reindexTextBatch(app, index, kind, { job: "full", after, limit: batch }, db);
    expect(result.scanned).toBeLessThanOrEqual(batch);
    if (result.done) break;
    after = result.nextCursor;
  }
}
function members(kind: TextKind) {
  const pg = all<{ id: number | string }>(db, `select id from ${bm25Tables[kind]} order by id`).map(r => String(r.id)).sort();
  const map = { page: ["pages_fts", "page_rowids", "page_id"], memory: ["memories_fts", "memory_rowids", "memory_id"], requirement: ["reqs_fts", "req_rowids", "node_id"] };
  const sq = kind === "chunk" ? all<{ id: number }>(app.db, "select rowid id from chunks_fts") : all<{ id: string }>(app.db, `select r.${map[kind][2]} id from ${map[kind][0]} f join ${map[kind][1]} r on r.rowid=f.rowid`);
  expect(pg).toEqual(sq.map(r => String(r.id)).sort());
}
function compare(kind: TextKind, args: TextQuery) {
  const sq = sqlite.query(kind, { ...args, limit: 1000 }), pg = index.query(kind, { ...args, limit: 1000 });
  expect(pg.map(r => r.id).sort()).toEqual(sq.map(r => r.id).sort());
  const count = args.limit;
  expect(index.query(kind, args).map(r => r.id)).toEqual(pg.slice(0, count).map(r => r.id));
  // Payloads must match too; algorithms only differ in rank/score.
  const byId = new Map(sq.map(r => [r.id, r.data]));
  for (const r of pg) expect(r.data).toEqual(byId.get(r.id));
  return { sq, pg };
}
describe.skipIf(!!reason).each(["maintained", "computed"] as const)("PostgreSQL BM25 %s", statistics => {
  beforeAll(async () => {
    sequence.value = 0; app = sqliteTestApp(); app.config.embeddings.provider = "none";
    ids = seedTextFixture(app); sqlite = new SQLiteTextIndex(app.db);
    let ready!: () => void, fail!: (error: unknown) => void;
    const started = new Promise<void>((resolve, reject) => { ready = resolve; fail = reject; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    fixture = withTextPostgres(async (_backend, database, pg) => {
      db = database; index = new PostgresBm25TextIndex(db, statistics); pgDir = pg.dir;
      for (const kind of kinds) index.create(kind);
      copyTextMainTables(app.db, db);
      for (const kind of kinds) rebuild(kind);
      ready(); await gate;
    }).catch(fail);
    await started;
  }, 60000);
  afterAll(async () => {
    release?.(); await fixture;
    app?.db.close(); if (app) rmSync(app.home, { recursive: true, force: true });
    expect(existsSync(pgDir)).toBe(false);
  }, 30000);
  it("installs after the baseline, is idempotent, and rebuilds the four fixture memberships", () => {
    for (const kind of kinds) { index.create(kind); members(kind); }
    expect(all(db, "select indexname from pg_indexes where indexname like '%_bm25_terms_id'")).toHaveLength(4);
    expect(all(db, "select id from chunks_bm25")).toHaveLength(240);
    for (const kind of kinds) for (const mapped of [false, true]) {
      expect(index.owners(kind, "", 17, mapped)).toEqual(sqlite.owners(kind, "", 17, mapped));
      const after = index.owners(kind, "", 17, mapped).at(-1)!.id;
      expect(index.owners(kind, after, 17, mapped)).toEqual(sqlite.owners(kind, after, 17, mapped));
    }
  });
  it("indexes a large page across the PostgreSQL parameter limit and restores its statistics", () => {
    // Keep the contentless-delete oracle's tombstone statistics out of the main fixture.
    const oracleApp = sqliteTestApp(), oracle = new SQLiteTextIndex(oracleApp.db);
    exec(db, "create schema large_page; create table large_page.pages (like public.pages including all); set search_path=large_page,public;");
    const large = new PostgresBm25TextIndex(db, statistics); large.create("page");
    const put = (id: string, bodyTerms: string[]) => {
      for (const [database, backend] of [[oracleApp.db, oracle], [db, large]] as const) {
        run(database, "insert into pages(id,space_id,slug,title,summary,body,asks,hash,updated_at) values(?,'personal',?,'','',?,'[]','','2026-01-01')", id, id, bodyTerms.join(" "));
        backend.put("page", [{ id, spaceId: "personal", titleTerms: [], bodyTerms }]);
      }
    };
    try {
      for (let i = 0; i < 5; i++) put("small-" + i, ["other" + String.fromCharCode(97 + i)]);
      const before = all(db, "select shard,documents,total_length from pages_bm25_stats order by shard");
      const words = Array.from({ length: 17000 }, (_, i) => "word" + [Math.floor(i / 676), Math.floor(i / 26) % 26, i % 26].map(n => String.fromCharCode(97 + n)).join(""));
      put("large-page", words);
      const args = { terms: [words.at(-1)!], limit: 1 };
      const pg = large.query("page", args), sq = oracle.query("page", args);
      expect(pg.map(r => r.id)).toEqual(["large-page"]);
      expect(pg[0].data).toEqual(sq[0].data);
      expect(pg[0].score).toBeCloseTo(-sq[0].score, 9);
      expect(all(db, "select count(*) n from pages_bm25_terms where id='large-page'")).toEqual([{ n: 17000 }]);
      large.remove("page", ["large-page"]);
      expect(all(db, "select shard,documents,total_length from pages_bm25_stats order by shard")).toEqual(before);
    } finally {
      exec(db, "set search_path=public; drop schema large_page cascade;");
      oracleApp.db.close(); rmSync(oracleApp.home, { recursive: true, force: true });
    }
  }, 30000);
  it("indexes a word longer than a btree row holds and finds it again by the same word", () => {
    exec(db, "create schema long_word; create table long_word.pages (like public.pages including all); set search_path=long_word,public;");
    const index = new PostgresBm25TextIndex(db, statistics); index.create("page");
    try {
      // A run of letters and digits the tokenizer keeps whole (6,400 hex characters, which do not compress), past PostgreSQL's ~2.7 KB index row.
      const long = Array.from({ length: 100 }, (_, i) => createHash("sha256").update(String(i)).digest("hex")).join("");
      run(db, "insert into pages(id,space_id,slug,title,summary,body,asks,hash,updated_at) values('long','personal','long','','',?,'[]','','2026-01-01')", long);
      expect(() => index.put("page", [{ id: "long", spaceId: "personal", titleTerms: [], bodyTerms: terms(long) }])).not.toThrow();
      expect(all<{ n: number }>(db, "select max(length(term)) n from pages_bm25_terms")[0].n).toBeLessThanOrEqual(BM25_TERM_CHARS);
      expect(index.query("page", { terms: queryTerms(long), limit: 5 }).map(r => r.id)).toEqual(["long"]);
      expect(index.query("page", { terms: queryTerms("unrelated"), limit: 5 })).toEqual([]);
    } finally { exec(db, "set search_path=public; drop schema long_word cascade;"); }
  });
  it("compares 11 queries × seven profiles before truncation and reports top10/top60 overlap", () => {
    const profiles: { kinds: readonly TextKind[]; args: Partial<TextQuery> }[] = [
      { kinds, args: {} }, { kinds, args: { spaces: ["project-a"] } },
      { kinds: ["chunk"], args: { visibility: { sourceKinds: ["note"] } } },
      { kinds: ["page"], args: {} }, { kinds: ["memory"], args: { visibility: { includeHistory: true } } },
      { kinds: ["requirement"], args: {} }, { kinds: ["chunk", "memory"], args: { spaces: ["project-b"] } },
    ];
    for (const query of queries) {
      for (const profile of profiles) for (const kind of profile.kinds) compare(kind, { terms: queryTerms(query), limit: 60, ...profile.args });
    }
    // Exact FTS5 formula on pre-tokenized fixture terms, including frequent-term IDF floors.
    for (const kind of kinds) for (const query of ["退款", "refundPayment", "订单 事务", "accessToken user_id"]) {
      const { sq, pg } = compare(kind, { terms: queryTerms(query), limit: 1000 });
      const byId = new Map(sq.map(r => [r.id, r.score]));
      for (const hit of pg) expect(hit.score).toBeCloseTo(-byId.get(hit.id)!, 9);
    }
  });
  it("applies every visibility field before LIMIT including history/as-of and inherited ignore", () => {
    const update = (sql: string, ...params: (string | number)[]) => { run(app.db, sql, ...params); run(db, sql, ...params); };
    update("update sources set attention='ignore' where id=?", ids.sources[0]);
    update("update sources set node_level='ignore',node_level_by='owner',attention='focus',attention_by='agent' where id=?", ids.sources[5]);
    update("update sources set deleted_at='2026-02-01' where id=?", ids.sources[10]);
    update("update memories set status='superseded',superseded_by=?,updated_at='2026-02-01' where id=?", ids.memories[1], ids.memories[0]);
    update("update memories set created_at='2026-02-01' where id=?", ids.memories[1]);
    update("update memories set status='retracted',valid_to='2026-02-01',updated_at='2026-02-01' where id=?", ids.memories[5]);
    update("update memories set created_at='2026-01-01',run_id='excluded-run' where id=?", ids.memories[10]);
    update("update pages set updated_at='2026-02-01' where id=?", "project-a/guide-0");
    update("update req_nodes set status='deleted' where id=?", ids.requirements[0]);
    for (const kind of kinds) for (const visibility of [
      {}, { excludeSpaces: ["project-a"] }, { sourceKinds: ["note"] }, { sourceIds: ids.sources.slice(0, 20) },
      { sourceIds: [] }, { includeIgnored: true }, { includeHistory: true }, { excludeIds: ids.memories.slice(0, 20) },
      { excludeIds: [] }, { ignoreRunId: "excluded-run" }, { ignoreRunId: "" }, { asOf: "2026-01-15" },
      { asOf: "2026-03-01" }, { excludeSpaces: ["project-a"], includeHistory: true, ignoreRunId: "excluded-run" },
    ]) compare(kind, { terms: queryTerms("退款 refundPayment 事务"), visibility, limit: 3 });
    for (const kind of kinds) {
      compare(kind, { terms: ["退款"], spaces: [], limit: 3 });
      compare(kind, { terms: ["退款"], spaces: ["project-a"], visibility: { excludeSpaces: ["project-a"] }, limit: 3 });
    }
    for (const kind of ["page", "memory", "requirement"] as const) {
      const excludeIds = index.owners(kind, "", 20, false).map(row => row.id);
      compare(kind, { terms: queryTerms("退款 refundPayment 事务"), visibility: { excludeIds }, limit: 3 });
    }
    // Force remaining memory creation times into the historical window.
    update("update memories set created_at='2026-01-01' where id<>?", ids.memories[1]);
    compare("memory", { terms: ["退款"], visibility: { asOf: "2026-01-15" }, limit: 3 });
  });
  it("replaces, removes, adds and rolls back main tables and all four indexes together", () => {
    for (const kind of kinds) {
      const owner = index.owners(kind, "", 1, false)[0];
      const t = bm25Tables[kind];
      const statisticsBefore = [all(db, `select term,shard,documents from ${t}_df order by term,shard`), all(db, `select shard,documents,total_length from ${t}_stats order by shard`), all(db, `select term,id,title_tf,body_tf from ${t}_terms order by term,id`)];
      const before = all(db, `select id,space_id,title_length,body_length from ${bm25Tables[kind]} order by id`);
      const original = all(db, `select id from ${kind === "chunk" ? "chunks" : kind === "page" ? "pages" : kind === "memory" ? "memories" : "req_nodes"} order by id`);
      expect(() => tx(db, () => {
        index.remove(kind, [owner.id]);
        index.put(kind, [{ id: owner.id, spaceId: owner.spaceId, titleTerms: ["rollback"], bodyTerms: [] }]);
        run(db, `delete from ${kind === "chunk" ? "chunks" : kind === "page" ? "pages" : kind === "memory" ? "memories" : "req_nodes"} where id=?`, kind === "chunk" ? Number(owner.id) : owner.id);
        throw new Error("rollback");
      })).toThrow("rollback");
      expect(all(db, `select id,space_id,title_length,body_length from ${bm25Tables[kind]} order by id`)).toEqual(before);
      expect([all(db, `select term,shard,documents from ${t}_df order by term,shard`), all(db, `select shard,documents,total_length from ${t}_stats order by shard`), all(db, `select term,id,title_tf,body_tf from ${t}_terms order by term,id`)]).toEqual(statisticsBefore);
      expect(all(db, `select id from ${kind === "chunk" ? "chunks" : kind === "page" ? "pages" : kind === "memory" ? "memories" : "req_nodes"} order by id`)).toEqual(original);
      const main = kind === "chunk" ? "chunks" : kind === "page" ? "pages" : kind === "memory" ? "memories" : "req_nodes";
      const clone = all<Record<string, string | number | null>>(app.db, `select * from ${main} where id=?`, kind === "chunk" ? Number(owner.id) : owner.id)[0];
      const newId = kind === "chunk" ? 9001 : `extra-${kind}`;
      clone.id = newId;
      if (kind === "page") clone.slug = String(newId);
      if (kind === "memory" || kind === "requirement") clone.status = "active";
      const columns = Object.keys(clone);
      const added = { id: String(newId), spaceId: owner.spaceId, titleTerms: ["addedrecord"], bodyTerms: ["退款"] };
      for (const [database, backend] of [[app.db, sqlite], [db, index]] as const) tx(database, () => {
        run(database, `insert into ${main}(${columns.join(",")}) values(${columns.map(() => "?").join(",")})`, ...columns.map(c => clone[c]));
        backend.put(kind, [added]);
      });
      members(kind); compare(kind, { terms: ["addedrecord"], limit: 10 });
      for (const [database, backend] of [[app.db, sqlite], [db, index]] as const) tx(database, () => {
        backend.remove(kind, [String(newId)]);
        run(database, `delete from ${main} where id=?`, newId);
      });
      members(kind);
      const record = { id: owner.id, spaceId: owner.spaceId, titleTerms: ["replacement"], bodyTerms: ["退款"] };
      index.put(kind, [record]); sqlite.put(kind, [record]); members(kind);
      compare(kind, { terms: ["replacement"], limit: 10 });
      index.remove(kind, [owner.id]); sqlite.remove(kind, [owner.id]); members(kind);
      index.put(kind, [record]); sqlite.put(kind, [record]); members(kind);
    }
  });
  it("rebuilds after deletion and clears missing page files atomically on failure/retry", () => {
    rmSync(join(app.libraryDir, "project-a", "wiki", "guide-0.md"));
    for (const kind of kinds) {
      let after = "";
      for (;;) {
        const batch = reindexTextBatch(app, sqlite, kind, { job: "full", after, limit: 17 });
        if (batch.done) break; after = batch.nextCursor;
      }
      rebuild(kind); members(kind);
    }
    const before = all(db, "select id,space_id,title_length,body_length from pages_bm25 order by id"), pages = all(db, "select id,asks from pages order by id");
    const originalPut = index.put;
    const put = vi.spyOn(index, "put").mockImplementation(function(kind, records) {
      originalPut.call(index, kind, records);
      throw new Error("batch failed");
    });
    try { expect(() => rebuild("page")).toThrow("batch failed"); } finally { put.mockRestore(); }
    expect(all(db, "select id,space_id,title_length,body_length from pages_bm25 order by id")).toEqual(before);
    expect(all(db, "select id,asks from pages order by id")).toEqual(pages);
    rebuild("page"); members("page");
  });
  it("prepares bounded requirement ancestors and existing-only page/memory batches", () => {
    for (const database of [app.db, db]) {
      run(database, "insert into req_nodes(id,space_id,parent_id,kind,title,body,acceptance,status,created_at,updated_at) values('tree-root','project-a',null,'system','订单','','','active','2026-01-01','2026-01-01')");
      run(database, "insert into req_nodes(id,space_id,parent_id,kind,title,body,acceptance,status,created_at,updated_at) values('tree-child','project-a','tree-root','page','退款','正文','验收','active','2026-01-01','2026-01-01')");
    }
    const owners = index.owners("requirement", "tree-", 1, false);
    expect(owners).toEqual(sqlite.owners("requirement", "tree-", 1, false));
    expect(owners[0].title).toBe("订单 / 退款");
    for (const kind of ["page", "memory"] as const) {
      const owner = index.owners(kind, "", 1, false)[0];
      index.remove(kind, [owner.id]); sqlite.remove(kind, [owner.id]);
      expect(index.owners(kind, "", 17, true)).toEqual(sqlite.owners(kind, "", 17, true));
      expect(index.owners(kind, "", 17, false)).toEqual(sqlite.owners(kind, "", 17, false));
    }
  });
  it("uses weights, stable business-id ties and safe OR terms; documents Unicode folding", () => {
    const records = [
      { id: "unicode-a", spaceId: "project-a", titleTerms: terms("退款 café refundPayment the"), bodyTerms: [] },
      { id: "unicode-b", spaceId: "project-a", titleTerms: [], bodyTerms: terms("退款 café refundPayment the") },
    ];
    for (const record of records) run(db, "insert into pages(id,space_id,slug,title,summary,body,asks,hash,updated_at) values(?,?,?,'','','','[]','','2026-01-01')", record.id, record.spaceId, record.id);
    index.put("page", records);
    expect(index.query("page", { terms: ["the"], weights: [4, 1], limit: 10 }).map(r => r.id)).toEqual(["unicode-a", "unicode-b"]);
    expect(index.query("page", { terms: ["the"], weights: [1, 4], limit: 10 }).map(r => r.id)).toEqual(["unicode-b", "unicode-a"]);
    expect(index.query("page", { terms: ["the"], weights: [1, 1], limit: 10 }).map(r => r.id)).toEqual(["unicode-a", "unicode-b"]);
    expect(index.query("page", { terms: ["the"], weights: [0, 0], limit: 10 }).map(r => [r.id, r.score])).toEqual([["unicode-a", 0], ["unicode-b", 0]]);
    expect(index.query("page", { terms: ["the"], weights: [0.4, 0.1], limit: 10 }).map(r => r.id)).toEqual(["unicode-a", "unicode-b"]);
    expect(index.query("page", { terms: ["cafe"], limit: 10 })).toEqual([]);
    expect(index.query("page", { terms: ["café"], limit: 10 })).toHaveLength(2);
    for (const term of ["x'y", "x\\y", "a | !b:*", "(c&d)"]) {
      expect(index.query("page", { terms: [term], limit: 10 })).toEqual([]);
    }
    expect(index.query("page", { terms: ["the", "definitelyabsent"], limit: 10 })).toHaveLength(2);
    expect(index.query("page", { terms: ["THE"], limit: 10 })).toHaveLength(2);
  });
});
