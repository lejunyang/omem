import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { sqliteTestApp } from "../../../helpers.ts";
import { all, exec, run, tx, type Db } from "../../../../src/core/db.ts";
import { SQLiteTextIndex } from "../../../../src/context/search/sqlite-text-index.ts";
import { PostgresTextIndex, postgresOrQuery } from "../../../../src/context/search/postgres/postgres-text-index.ts";
import { postgresTextTables, postgresTextSchema } from "../../../../src/context/search/postgres/postgres-text-schema.ts";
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
  expect(Buffer.from(postgresTextSchema())).toEqual(readFileSync(new URL("../../../../schema/postgres/text-index.sql", import.meta.url)));
});
it("quotes tsquery operators, apostrophes and backslashes as lexemes", () => {
  expect(postgresOrQuery(["a'b", "x\\y", "a | !b:*", "(c&d)"])).toBe("'a''b' | 'x\\\\y' | 'a | !b:*' | '(c&d)'");
});
const reason = textPostgresSkipReason();
if (reason) console.log(`跳过 PostgreSQL 全文集成测试：${reason}`);
let app: Awaited<ReturnType<typeof sqliteTestApp>>, sqlite: SQLiteTextIndex, index: PostgresTextIndex, db: Db;
let release: () => void, fixture: Promise<void>, pgDir: string;
let ids: Awaited<ReturnType<typeof seedTextFixture>>;
async function rebuild(kind: TextKind, batch = 17) {
  let after = "";
  for (;;) {
    const result = await reindexTextBatch(app, index, kind, { job: "full", after, limit: batch }, db);
    expect(result.scanned).toBeLessThanOrEqual(batch);
    if (result.done) break;
    after = result.nextCursor;
  }
}
async function members(kind: TextKind) {
  const pg = (await all<{ id: number | string }>(db, `select id from ${postgresTextTables[kind]} order by id`)).map(r => String(r.id)).sort();
  const map = { page: ["pages_fts", "page_rowids", "page_id"], memory: ["memories_fts", "memory_rowids", "memory_id"], requirement: ["reqs_fts", "req_rowids", "node_id"] };
  const sq = kind === "chunk" ? await all<{ id: number }>(app.db, "select rowid id from chunks_fts") : await all<{ id: string }>(app.db, `select r.${map[kind][2]} id from ${map[kind][0]} f join ${map[kind][1]} r on r.rowid=f.rowid`);
  expect(pg).toEqual(sq.map(r => String(r.id)).sort());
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
describe.skipIf(!!reason)("PostgreSQL TextIndex", () => {
  beforeAll(async () => {
    sequence.value = 0; app = await sqliteTestApp(); app.config.embeddings.provider = "none";
    ids = await seedTextFixture(app); sqlite = new SQLiteTextIndex(app.db);
    let ready!: () => void, fail!: (error: unknown) => void;
    const started = new Promise<void>((resolve, reject) => { ready = resolve; fail = reject; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    fixture = withTextPostgres(async (backend, database, pg) => {
      index = backend; db = database; pgDir = pg.dir;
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
  it("installs after the baseline, is idempotent, and rebuilds the four fixture memberships", async () => {
    for (const kind of kinds) { await index.create(kind); await members(kind); }
    expect(await all(db, "select indexname from pg_indexes where indexname like '%_text_gin'")).toHaveLength(4);
    expect(await all(db, "select id from chunks_text")).toHaveLength(240);
    for (const kind of kinds) for (const mapped of [false, true]) {
      expect(await index.owners(kind, "", 17, mapped)).toEqual(await sqlite.owners(kind, "", 17, mapped));
      const after = (await index.owners(kind, "", 17, mapped)).at(-1)!.id;
      expect(await index.owners(kind, after, 17, mapped)).toEqual(await sqlite.owners(kind, after, 17, mapped));
    }
  });
  it("compares 11 queries × seven profiles before truncation and reports top10/top60 overlap", async () => {
    const profiles: { kinds: readonly TextKind[]; args: Partial<TextQuery> }[] = [
      { kinds, args: {} }, { kinds, args: { spaces: ["project-a"] } },
      { kinds: ["chunk"], args: { visibility: { sourceKinds: ["note"] } } },
      { kinds: ["page"], args: {} }, { kinds: ["memory"], args: { visibility: { includeHistory: true } } },
      { kinds: ["requirement"], args: {} }, { kinds: ["chunk", "memory"], args: { spaces: ["project-b"] } },
    ];
    const overlaps = [];
    for (const query of queries) {
      const row: Record<string, unknown> = { query };
      for (const profile of profiles) for (const kind of profile.kinds) await compare(kind, { terms: queryTerms(query), limit: 60, ...profile.args });
      for (const kind of kinds) {
        const { sq, pg } = await compare(kind, { terms: queryTerms(query), limit: 60 });
        row[`${kind}Scores`] = {
          sqlite: sq.length ? [Math.min(...sq.map(r => r.score)), Math.max(...sq.map(r => r.score))] : [],
          postgres: pg.length ? [Math.min(...pg.map(r => r.score)), Math.max(...pg.map(r => r.score))] : [],
        };
        row[kind] = [10, 60].map(n => {
          const selected = sq.slice(0, n).map(r => r.id), other = new Set(pg.slice(0, n).map(r => r.id));
          return `${selected.filter(id => other.has(id)).length}/${selected.length}`;
        });
      }
      overlaps.push(row);
    }
    console.log("fixture overlap", JSON.stringify(overlaps));
  });
  it("applies every visibility field before LIMIT including history/as-of and inherited ignore", async () => {
    const update = async (sql: string, ...params: (string | number)[]) => { await run(app.db, sql, ...params); await run(db, sql, ...params); };
    await update("update sources set attention='ignore' where id=?", ids.sources[0]);
    await update("update sources set node_level='ignore',node_level_by='owner',attention='focus',attention_by='agent' where id=?", ids.sources[5]);
    await update("update sources set deleted_at='2026-02-01' where id=?", ids.sources[10]);
    await update("update memories set status='superseded',superseded_by=?,updated_at='2026-02-01' where id=?", ids.memories[1], ids.memories[0]);
    await update("update memories set created_at='2026-02-01' where id=?", ids.memories[1]);
    await update("update memories set status='retracted',valid_to='2026-02-01',updated_at='2026-02-01' where id=?", ids.memories[5]);
    await update("update memories set created_at='2026-01-01',run_id='excluded-run' where id=?", ids.memories[10]);
    await update("update pages set updated_at='2026-02-01' where id=?", "project-a/guide-0");
    await update("update req_nodes set status='deleted' where id=?", ids.requirements[0]);
    for (const kind of kinds) for (const visibility of [
      {}, { excludeSpaces: ["project-a"] }, { sourceKinds: ["note"] }, { sourceIds: ids.sources.slice(0, 20) },
      { sourceIds: [] }, { includeIgnored: true }, { includeHistory: true }, { excludeIds: ids.memories.slice(0, 20) },
      { excludeIds: [] }, { ignoreRunId: "excluded-run" }, { ignoreRunId: "" }, { asOf: "2026-01-15" },
      { asOf: "2026-03-01" }, { excludeSpaces: ["project-a"], includeHistory: true, ignoreRunId: "excluded-run" },
    ]) await compare(kind, { terms: queryTerms("退款 refundPayment 事务"), visibility, limit: 3 });
    for (const kind of kinds) {
      await compare(kind, { terms: ["退款"], spaces: [], limit: 3 });
      await compare(kind, { terms: ["退款"], spaces: ["project-a"], visibility: { excludeSpaces: ["project-a"] }, limit: 3 });
    }
    for (const kind of ["page", "memory", "requirement"] as const) {
      const excludeIds = (await index.owners(kind, "", 20, false)).map(row => row.id);
      await compare(kind, { terms: queryTerms("退款 refundPayment 事务"), visibility: { excludeIds }, limit: 3 });
    }
    // Force remaining memory creation times into the historical window.
    await update("update memories set created_at='2026-01-01' where id<>?", ids.memories[1]);
    await compare("memory", { terms: ["退款"], visibility: { asOf: "2026-01-15" }, limit: 3 });
  });
  it("replaces, removes, adds and rolls back main tables and all four indexes together", async () => {
    for (const kind of kinds) {
      const owner = (await index.owners(kind, "", 1, false))[0];
      const before = await all(db, `select id,space_id,cast(document as text) document from ${postgresTextTables[kind]} order by id`);
      const original = await all(db, `select id from ${kind === "chunk" ? "chunks" : kind === "page" ? "pages" : kind === "memory" ? "memories" : "req_nodes"} order by id`);
      await expect(() => tx(db, async () => {
        await index.remove(kind, [owner.id]);
        await index.put(kind, [{ id: owner.id, spaceId: owner.spaceId, titleTerms: ["rollback"], bodyTerms: [] }]);
        await run(db, `delete from ${kind === "chunk" ? "chunks" : kind === "page" ? "pages" : kind === "memory" ? "memories" : "req_nodes"} where id=?`, kind === "chunk" ? Number(owner.id) : owner.id);
        throw new Error("rollback");
      })).rejects.toThrow("rollback");
      expect(await all(db, `select id,space_id,cast(document as text) document from ${postgresTextTables[kind]} order by id`)).toEqual(before);
      expect(await all(db, `select id from ${kind === "chunk" ? "chunks" : kind === "page" ? "pages" : kind === "memory" ? "memories" : "req_nodes"} order by id`)).toEqual(original);
      const main = kind === "chunk" ? "chunks" : kind === "page" ? "pages" : kind === "memory" ? "memories" : "req_nodes";
      const clone = (await all<Record<string, string | number | null>>(app.db, `select * from ${main} where id=?`, kind === "chunk" ? Number(owner.id) : owner.id))[0];
      const newId = kind === "chunk" ? 9001 : `extra-${kind}`;
      clone.id = newId;
      if (kind === "page") clone.slug = String(newId);
      if (kind === "memory" || kind === "requirement") clone.status = "active";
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
  it("rebuilds after deletion and clears missing page files atomically on failure/retry", async () => {
    rmSync(join(app.libraryDir, "project-a", "wiki", "guide-0.md"));
    for (const kind of kinds) {
      let after = "";
      for (;;) {
        const batch = await reindexTextBatch(app, sqlite, kind, { job: "full", after, limit: 17 });
        if (batch.done) break; after = batch.nextCursor;
      }
      await rebuild(kind); await members(kind);
    }
    const before = await all(db, "select id,space_id,cast(document as text) document from pages_text order by id"), pages = await all(db, "select id,asks from pages order by id");
    const originalPut = index.put;
    const put = vi.spyOn(index, "put").mockImplementation(async function(kind, records) {
      await originalPut.call(index, kind, records);
      throw new Error("batch failed");
    });
    try { await expect(() => rebuild("page")).rejects.toThrow("batch failed"); } finally { put.mockRestore(); }
    expect(await all(db, "select id,space_id,cast(document as text) document from pages_text order by id")).toEqual(before);
    expect(await all(db, "select id,asks from pages order by id")).toEqual(pages);
    await rebuild("page"); await members("page");
  });
  it("prepares bounded requirement ancestors and existing-only page/memory batches", async () => {
    for (const database of [app.db, db]) {
      await run(database, "insert into req_nodes(id,space_id,parent_id,kind,title,body,acceptance,status,created_at,updated_at) values('tree-root','project-a',null,'system','订单','','','active','2026-01-01','2026-01-01')");
      await run(database, "insert into req_nodes(id,space_id,parent_id,kind,title,body,acceptance,status,created_at,updated_at) values('tree-child','project-a','tree-root','page','退款','正文','验收','active','2026-01-01','2026-01-01')");
    }
    const owners = await index.owners("requirement", "tree-", 1, false);
    expect(owners).toEqual(await sqlite.owners("requirement", "tree-", 1, false));
    expect(owners[0].title).toBe("订单 / 退款");
    for (const kind of ["page", "memory"] as const) {
      const owner = (await index.owners(kind, "", 1, false))[0];
      await index.remove(kind, [owner.id]); await sqlite.remove(kind, [owner.id]);
      expect(await index.owners(kind, "", 17, true)).toEqual(await sqlite.owners(kind, "", 17, true));
      expect(await index.owners(kind, "", 17, false)).toEqual(await sqlite.owners(kind, "", 17, false));
    }
  });
  it("uses weights, stable business-id ties and safe OR terms; documents Unicode folding", async () => {
    const records = [
      { id: "unicode-a", spaceId: "project-a", titleTerms: terms("退款 café refundPayment the"), bodyTerms: [] },
      { id: "unicode-b", spaceId: "project-a", titleTerms: [], bodyTerms: terms("退款 café refundPayment the") },
    ];
    for (const record of records) await run(db, "insert into pages(id,space_id,slug,title,summary,body,asks,hash,updated_at) values(?,?,?,'','','','[]','','2026-01-01')", record.id, record.spaceId, record.id);
    await index.put("page", records);
    expect((await index.query("page", { terms: ["the"], weights: [4, 1], limit: 10 })).map(r => r.id)).toEqual(["unicode-a", "unicode-b"]);
    expect((await index.query("page", { terms: ["the"], weights: [1, 4], limit: 10 })).map(r => r.id)).toEqual(["unicode-b", "unicode-a"]);
    expect((await index.query("page", { terms: ["the"], weights: [1, 1], limit: 10 })).map(r => r.id)).toEqual(["unicode-a", "unicode-b"]);
    expect((await index.query("page", { terms: ["the"], weights: [0, 0], limit: 10 })).map(r => [r.id, r.score])).toEqual([["unicode-a", 0], ["unicode-b", 0]]);
    expect(await index.query("page", { terms: ["the"], weights: [0.4, 0.1], limit: 10 })).toEqual(await index.query("page", { terms: ["the"], weights: [4, 1], limit: 10 }));
    expect(await index.query("page", { terms: ["cafe"], limit: 10 })).toEqual([]);
    expect(await index.query("page", { terms: ["café"], limit: 10 })).toHaveLength(2);
    for (const term of ["x'y", "x\\y", "a | !b:*", "(c&d)"]) {
      expect(await index.query("page", { terms: [term], limit: 10 })).toEqual([]);
    }
    expect(await index.query("page", { terms: ["the", "definitelyabsent"], limit: 10 })).toHaveLength(2);
    expect(await index.query("page", { terms: ["THE"], limit: 10 })).toHaveLength(2);
  });
});
