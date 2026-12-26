import { seqFind } from "../../../../src/core/seq.ts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { sqliteTestApp } from "../../../helpers.ts";
import { all, type Db } from "../../../../src/core/db.ts";
import { SQLiteTextIndex } from "../../../../src/context/search/sqlite-text-index.ts";
import { PostgresBm25TextIndex } from "../../../../src/context/search/postgres/postgres-bm25-text-index.ts";
import { PostgresPgTextsearchIndex } from "../../../../src/context/search/postgres/postgres-pg-textsearch-index.ts";
import { queryTerms, terms } from "../../../../src/context/search/tokenize.ts";
import { reindexTextBatch } from "../../../../src/context/search/text-reindex.ts";
import type { TextIndexBackend, TextKind, TextQuery } from "../../../../src/context/search/text-index.ts";
import { copyTextMainTables, textPostgresSkipReason, withTextPostgres } from "../../../../scripts/text-index-pg-experiment.ts";
import { withPgTextsearch } from "../../../../scripts/text-index-pg-bm25.ts";
import { seedTextFixture } from "../text-index/text-index-fixture.ts";

/**
 * Share-entry originals in the text index (docs/v2/restructure/proposals.md §2.5): a chunk query may
 * read the originals named in `visibility.entrySources` besides its spaces, nothing else of their
 * space, and every other filter still applies to them. PostgreSQL rankings return the same set.
 */
const app = await sqliteTestApp();
app.config.embeddings.provider = "none";
const ids = await seedTextFixture(app);
const sqlite = new SQLiteTextIndex(app.db);
afterAll(() => { app.db.close(); rmSync(app.home, { recursive: true, force: true }); });

const q = queryTerms("退款 refundPayment 事务 订单 权限");
const sourceOf = (rows: { data: unknown }[]) => new Set(rows.map(r => (r.data as { source_id: string }).source_id));
const spaceOfSource = async (id: string) => (await all<{ space_id: string }>(app.db, "select space_id from sources where id=?", id))[0].space_id;
// Original: a project-b source; the search is over project-a.
const original = (await seqFind(ids.sources, async (id, i) => await spaceOfSource(id) === "project-b" && i % 5 === 0))!;
const entrySources = [{ originalId: original, entryId: "se-entry-1" }];
// More originals than one statement takes parameters (SQLite 32766, PostgreSQL 65535), the real one last.
const many = [...Array.from({ length: 70000 }, (_, i) => ({ originalId: `s-missing-${i}`, entryId: `se-many-${i}` })), entrySources[0]];

describe("SQLite text index with entry originals", () => {
  it("adds the original's chunks to the named spaces, and nothing else of its space", async () => {
    const plain = await sqlite.query("chunk", { terms: q, spaces: ["project-a"], limit: 1000 });
    const opened = await sqlite.query("chunk", { terms: q, spaces: ["project-a"], limit: 1000, visibility: { entrySources } });
    const others = opened.filter(r => r.data.space_id === "project-b");
    expect(others.length).toBeGreaterThan(0);
    expect(sourceOf(others)).toEqual(new Set([original]));
    expect(new Set(opened.map(r => r.id))).toEqual(new Set([...plain.map(r => r.id), ...others.map(r => r.id)]));
  });

  it("an explicit empty space list reads only the originals; without originals it is empty", async () => {
    expect(await sqlite.query("chunk", { terms: q, spaces: [], limit: 100 })).toEqual([]);
    const only = await sqlite.query("chunk", { terms: q, spaces: [], limit: 100, visibility: { entrySources } });
    expect(only.length).toBeGreaterThan(0);
    expect(sourceOf(only)).toEqual(new Set([original]));
    // Pages, memories and requirements never take entry originals.
    for (const kind of ["page", "memory", "requirement"] as const) expect(await sqlite.query(kind, { terms: q, spaces: [], limit: 100, visibility: { entrySources } })).toEqual([]);
  });

  it("keeps the excluded spaces out except for the original", async () => {
    const opened = await sqlite.query("chunk", { terms: q, limit: 1000, visibility: { excludeSpaces: ["project-b"], entrySources } });
    expect(sourceOf(opened.filter(r => r.data.space_id === "project-b"))).toEqual(new Set([original]));
  });

  it("source ids and kinds still narrow the original; source ids open nothing", async () => {
    const other = (await seqFind(ids.sources, async id => await spaceOfSource(id) === "project-a"))!;
    const narrowed = await sqlite.query("chunk", { terms: q, spaces: ["project-a"], limit: 1000, visibility: { entrySources, sourceIds: [other] } });
    expect(sourceOf(narrowed)).toEqual(new Set([other]));
    const elsewhere = (await seqFind(ids.sources, async id => await spaceOfSource(id) === "project-b" && id !== original))!;
    expect(await sqlite.query("chunk", { terms: q, spaces: ["project-a"], limit: 1000, visibility: { entrySources, sourceIds: [elsewhere] } })).toEqual([]);
    const kind = (await all<{ kind: string }>(app.db, "select kind from sources where id=?", original))[0].kind;
    const otherKind = kind === "doc" ? "note" : "doc";
    expect(sourceOf(await sqlite.query("chunk", { terms: q, spaces: [], limit: 1000, visibility: { entrySources, sourceKinds: [otherKind] } }))).toEqual(new Set());
  });

  it("more originals than a statement takes parameters: one query, the last original still found", async () => {
    const opened = await sqlite.query("chunk", { terms: q, spaces: ["project-a"], limit: 1000, visibility: { entrySources: many } });
    expect(sourceOf(opened.filter(r => r.data.space_id === "project-b"))).toEqual(new Set([original]));
    expect(sourceOf(await sqlite.query("chunk", { terms: q, spaces: ["project-a"], limit: 1000, visibility: { entrySources: many, sourceIds: [original] } }))).toEqual(new Set([original]));
  });

  it("no originals: the same ranks and scores as before", async () => {
    for (const args of [{ spaces: ["project-a"] }, {}, { visibility: { excludeSpaces: ["project-a"] } }] as Partial<TextQuery>[]) {
      const before = await sqlite.query("chunk", { terms: q, limit: 30, ...args });
      expect(await sqlite.query("chunk", { terms: q, limit: 30, ...args, visibility: { ...args.visibility, entrySources: [] } })).toEqual(before);
    }
  });
});

const profiles = (): Partial<TextQuery>[] => [
  { spaces: ["project-a"], visibility: { entrySources } }, { spaces: [], visibility: { entrySources } },
  { visibility: { excludeSpaces: ["project-b"], entrySources } }, { spaces: ["project-a"], visibility: { entrySources, sourceIds: ids.sources.slice(0, 30) } },
  { spaces: ["project-a"], visibility: { entrySources: [] } }, { spaces: [] }, { spaces: ["project-a"], visibility: { entrySources: many } },
];
async function sameAsSqlite(index: TextIndexBackend, kind: TextKind, args: Partial<TextQuery>) {
  const full = { terms: q, limit: 1000, ...args } as TextQuery;
  expect((await index.query(kind, full)).map(r => r.id).sort()).toEqual((await sqlite.query(kind, full)).map(r => r.id).sort());
  const top = await index.query(kind, { ...full, limit: 3 });
  expect(top.map(r => r.id)).toEqual((await index.query(kind, full)).slice(0, 3).map(r => r.id));
}
async function rebuild(index: TextIndexBackend, db: Db, kind: TextKind) {
  let after = "";
  for (;;) {
    const r = await reindexTextBatch(app, index, kind, { job: "full", after, limit: 50 }, db);
    if (r.done) return;
    after = r.nextCursor;
  }
}

const pgReason = textPostgresSkipReason();
describe.skipIf(!!pgReason)("PostgreSQL rankings with entry originals", () => {
  let release: () => void, fixture: Promise<void>;
  let backends: [string, TextIndexBackend][] = [];
  beforeAll(async () => {
    let ready!: () => void, fail!: (error: unknown) => void;
    const started = new Promise<void>((resolve, reject) => { ready = resolve; fail = reject; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    fixture = withTextPostgres(async (index, db) => {
      await copyTextMainTables(app.db, db);
      const bm25 = new PostgresBm25TextIndex(db);
      for (const kind of ["chunk", "page"] as const) { await bm25.create(kind); await rebuild(index, db, kind); await rebuild(bm25, db, kind); }
      backends = [["ts_rank", index], ["bm25", bm25]];
      ready(); await gate;
    }).catch(fail);
    await started;
  }, 60000);
  afterAll(async () => { release?.(); await fixture; }, 30000);
  it("returns the SQLite set before LIMIT for every profile", async () => {
    for (const [, index] of backends) for (const args of profiles()) { await sameAsSqlite(index, "chunk", args); await sameAsSqlite(index, "page", args); }
  });
});

const runtime = process.env.OMEM_PG_BM25_RUNTIME;
describe.skipIf(!!pgReason || !runtime)("pg_textsearch with entry originals", () => {
  it("returns the SQLite set before LIMIT for every profile", async () => {
    await withPgTextsearch(runtime!, async db => {
      await copyTextMainTables(app.db, db);
      const index = new PostgresPgTextsearchIndex(db);
      await index.create("chunk");
      const owners = await index.owners("chunk", "", 1000, false);
      await index.put("chunk", owners.map(r => ({ id: r.id, spaceId: r.spaceId, titleTerms: terms(r.title), bodyTerms: terms(r.body) })));
      for (const args of profiles()) await sameAsSqlite(index, "chunk", args);
    });
  }, 60000);
});
