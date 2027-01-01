import { seqMap } from "../../../../src/core/seq.ts";
import { describe, expect, it, vi } from "vitest";
import { readFileSync, writeFileSync, rmSync, cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { sqliteTestApp } from "../../../helpers.ts";
import { all, exec, one, run, tx } from "../../../../src/core/db.ts";
import { createSpace, spaceDir } from "../../../../src/core/spaces.ts";
import { mergeLibrary } from "../../../../src/kernel/peers/pull.ts";
import { upsertSource, deleteSource, purgeSource, purgeSources, reindexSource } from "../../../../src/context/sources/store.ts";
import { mergeSources } from "../../../../src/context/sources/links/duplicates.ts";
import { pageBase, writePage, replacePageAsks, deletePage, movePages, syncWiki } from "../../../../src/context/wiki/store.ts";
import { remember, updateMemoryText, replaceMemoryAsks, supersede, retract, reindexMemory } from "../../../../src/context/memory/store.ts";
import { saveReqs, reindexReq } from "../../../../src/context/items/work/requirements.ts";
import { search, type SearchOptions } from "../../../../src/context/search/search.ts";
import { closeReadProcess } from "../../../../src/context/search/read-process.ts";
import { matchQuery } from "../../../../src/context/search/tokenize.ts";

const sequence = vi.hoisted(() => ({ value: 0 }));
vi.mock("../../../../src/core/util.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../src/core/util.ts")>(),
  newId: (prefix: string) => `${prefix}fixture${String(++sequence.value).padStart(6, "0")}`,
  now: () => "2026-01-02T00:00:00.000Z",
}));
// About 4 MB of JSON (mostly the four indexes' full vocabularies), kept gzipped.
const baselineFile = new URL("../../../fixtures/text-index-baseline.json.gz", import.meta.url);
const words = ["退款 refundPayment json_extract", "事务 sqlQuery sync_key", "权限 accessToken user_id", "页面 wikiPage source_id", "订单 orderTotal item_count"];
const queries = ["退款", "refundPayment", "json_extract", "sqlQuery", "refund", "refun", "订单 事务", "accessToken user_id", "wikiPage", "不存在的词 zzznone", ""];
const profiles: Omit<SearchOptions, "userId">[] = [{}, { spaces: ["project-a"] }, { types: ["chunk"], sourceKinds: ["note"] }, { types: ["page"] }, { types: ["memory"], includeHistory: true }, { types: ["requirement"] }, { spaces: ["project-b"], types: ["chunk", "memory"] }];

/** Capture FTS membership AND every token/position: contentless tables do not retain their text. */
async function indexState(app: Awaited<ReturnType<typeof sqliteTestApp>>) {
  const result: Record<string, unknown> = {};
  for (const table of ["chunks_fts", "pages_fts", "memories_fts", "reqs_fts"]) {
    result[table] = await all(app.db, `select rowid,* from ${table} order by rowid`);
    await exec(app.db, `create virtual table temp.tokens using fts5vocab(main, '${table}', instance)`);
    result[`${table}-terms`] = await all(app.db, "select * from temp.tokens order by doc,col,offset,term");
    await exec(app.db, "drop table temp.tokens");
  }
  for (const table of ["page_rowids", "memory_rowids", "req_rowids"]) result[table] = await all(app.db, `select * from ${table} order by rowid`);
  return result;
}

async function rawCandidates(app: Awaited<ReturnType<typeof sqliteTestApp>>) {
  return seqMap(queries, async query => {
    const match = matchQuery(query);
    return [query, ...await seqMap(["chunks", "pages", "memories", "reqs"] as const, async (table, i) => match ? await all(app.db,
      `select rowid id,bm25(${table}_fts,${[4,4,2,3][i]},1) score from ${table}_fts where ${table}_fts match ? order by bm25(${table}_fts,${[4,4,2,3][i]},1) limit 60`, match) : [])];
  });
}

/**
 * bm25() after deletes from a contentless_delete table differs between SQLite builds (the one bundled with
 * each Node version), though the index rows are the same: compare which rows are candidates, not their raw
 * scores. The ranked search results keep their scores.
 */
function comparable(captured: unknown) {
  return JSON.parse(JSON.stringify(captured), (key, value) => key === "raw"
    ? (value as [string, ...{ id: number }[][]][]).map(([query, ...tables]) => [query, ...tables.map(rows => rows.map(r => r.id).sort((a, b) => a - b))])
    : value);
}

async function results(app: Awaited<ReturnType<typeof sqliteTestApp>>) {
  const result = [];
  for (const query of queries) for (const options of profiles) result.push({ query, options, hits: (await search(app, query, { userId: "owner", ...options, routes: { vector: false, asks: false, symbol: false, plugins: false }, record: false })).map(h => ({ id: h.id, type: h.type, score: h.score })) });
  return result;
}

describe("SQLite text index compatibility", () => {
  it("matches the pre-extraction candidates, scores and index rows through every write lifecycle", async () => {
    sequence.value = 0;
    const app = await sqliteTestApp();
    app.config.embeddings.provider = "none";
    const captured: Record<string, unknown> = {};
    const sources: string[] = [], memories: string[] = [], requirements: string[] = [];
    const save = (ops: Parameters<typeof saveReqs>[1]) => saveReqs(app, ops, { by: "user", label: "本人" }, { canRead: () => {}, canWrite: () => {}, defaultSpace: "project-a" });
    try {
      for (const id of ["project-a", "project-b"]) await createSpace(app, { id, name: id, kind: "project" });
      for (let i = 0; i < 120; i++) {
        const spaceId = i % 2 ? "project-b" : "project-a", text = words[i % words.length];
        sources.push((await upsertSource(app, { spaceId, kind: i % 3 ? "doc" : "note", uri: `fixture-${i}`, title: `${text} ${i}`, text: `# ${text}\n${text} ${"业务正文 ".repeat(i % 7 + 1)}\n## 第二节\n${words[(i + 2) % words.length]}` })).id);
        await writePage(app, spaceId, `guide-${i}`, { meta: { title: `${text} ${i}`, summary: text, asks: [`怎样检查${text}`] }, body: `${text} ${"说明 ".repeat(i % 9 + 1)}` }, { commit: false });
        memories.push((await remember(app, { spaceId, kind: "fact", subject: `${text} ${i}`, content: `${text} ${"结论 ".repeat(i % 6 + 1)}`, asks: [`怎样核对${text}`], tags: ["标签"], createdBy: "user" })).id);
        requirements.push((await save([{ op: "add", kind: "page", title: `${text} ${i}`, body: text, acceptance: `核对${text}` }])).done[0].id);
      }
      captured.initial = { index: await indexState(app), raw: await rawCandidates(app), search: await results(app) };
      await upsertSource(app, { spaceId: "project-a", kind: "note", uri: "fixture-0", title: "更新退款 refundPayment", text: "更新内容 json_extract" });
      await reindexSource(app, sources[2]);
      await deleteSource(app, sources[4]);
      await purgeSource(app, sources[6]);
      await purgeSources(app, [sources[8], sources[10]]);
      await tx(app.db, () => mergeSources(app, sources[12], sources[14], "合并副本"));
      await writePage(app, "project-a", "guide-0", { meta: { title: "更新页面", asks: ["更新问法退款"] }, body: "更新正文 sqlQuery" }, { base: pageBase(app, "project-a", "guide-0"), commit: false });
      await replacePageAsks(app, "project-a", "guide-2", ["如何检查退款"]);
      await deletePage(app, "project-a", "guide-4");
      await movePages(app, "project-a", [{ from: "guide-6", to: "moved-guide" }]);
      rmSync(join(spaceDir(app, "project-a"), "wiki", "guide-8.md"));
      await syncWiki(app, "project-a");
      await updateMemoryText(app, memories[0], { content: "更新退款 json_extract", subject: "更新主题" });
      await replaceMemoryAsks(app, memories[2], ["如何检查退款"]);
      await supersede(app, memories[4], { content: "新版事务 sync_key" });
      await retract(app, memories[6]);
      await reindexMemory(app, memories[8]);
      await save([{ op: "edit", id: requirements[0], change: "correct", title: "更新需求退款", body: "sqlQuery" }, { op: "delete", id: requirements[2], change: "correct" }]);
      await save([{ op: "restore", id: requirements[2] }]);
      await reindexReq(app, requirements[4]);
      captured.updated = { index: await indexState(app), raw: await rawCandidates(app), search: await results(app) };
      const remote = await sqliteTestApp();
      const fetched = join(app.home, "fetched");
      try {
        await createSpace(remote, { id: "project-a", name: "project-a", kind: "project" });
        await upsertSource(remote, { spaceId: "project-a", kind: "doc", uri: "fixture-0", title: "拉取退款", text: "远端 refundPayment json_extract" });
        await remember(remote, { spaceId: "project-a", kind: "fact", subject: "拉取事务", content: "远端 sqlQuery sync_key" });
        await saveReqs(remote, [{ op: "add", kind: "page", title: "拉取需求退款", body: "refundPayment" }], { by: "user", label: "本人" }, { canRead: () => {}, canWrite: () => {}, defaultSpace: "project-a" });
        await writePage(remote, "project-a", "pulled", { meta: { title: "拉取页面退款" }, body: "远端 refundPayment" }, { commit: false });
        mkdirSync(fetched);
        await run(remote.db, "vacuum into ?", join(fetched, "omem.db"));
        cpSync(remote.libraryDir, join(fetched, "library"), { recursive: true });
        cpSync(remote.filesDir, join(fetched, "files"), { recursive: true });
        const beforePull = await indexState(app);
        const mainTables = () => seqMap(["sources", "chunks", "memories", "pages", "req_nodes"], table => all(app.db, `select * from ${table} order by id`));
        const mainBefore = await mainTables();
        await mergeLibrary(app, fetched, { dryRun: true, log: () => {} });
        expect(await indexState(app)).toEqual(beforePull);
        const { SQLiteTextIndex } = await import("../../../../src/context/search/sqlite-text-index.ts");
        const originalPut = SQLiteTextIndex.prototype.put;
        const failedPull = vi.spyOn(SQLiteTextIndex.prototype, "put").mockImplementation(async function(this: import("../../../../src/context/search/sqlite-text-index.ts").SQLiteTextIndex, kind, records) {
          await originalPut.call(this, kind, records);
          if (kind === "memory") throw new Error("pull index failed");
        });
        try { await expect(() => mergeLibrary(app, fetched, { dryRun: false, preferRemote: true, log: () => {} })).rejects.toThrow("pull index failed"); }
        finally { failedPull.mockRestore(); }
        expect(await indexState(app)).toEqual(beforePull);
        expect(await mainTables()).toEqual(mainBefore);
        await mergeLibrary(app, fetched, { dryRun: false, preferRemote: true, log: () => {} });
        captured.pulled = { index: await indexState(app), raw: await rawCandidates(app), search: await results(app) };
      } finally { remote.db.close(); rmSync(remote.home, { recursive: true, force: true }); }
      if (process.env.TEXT_INDEX_CAPTURE_BASELINE === "1") writeFileSync(baselineFile, gzipSync(JSON.stringify(captured), { level: 9 }));
      expect(comparable(captured)).toEqual(comparable(JSON.parse(gunzipSync(readFileSync(baselineFile)).toString("utf8"))));
    } finally { closeReadProcess(app); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  }, 90_000);
});

// These SQL expressions are the original seven query contracts, kept independently of the backend.
describe("TextIndex boundary", () => {
  it("returns exactly the original ranks and BM25 scores for structured query filters", async () => {
    const app = await sqliteTestApp();
    try {
      const sources: string[] = [], memoryIds: string[] = [];
      for (let i = 0; i < 40; i++) {
        sources.push((await upsertSource(app, { spaceId: "personal", kind: i % 2 ? "doc" : "note", uri: `rank-${i}`, title: "退款 refundPayment", text: `退款 ${"refundPayment ".repeat(i % 5 + 1)}` })).id);
        await writePage(app, "personal", `rank-${i}`, { meta: { title: "退款", summary: "refundPayment" }, body: `退款 ${"refundPayment ".repeat(i % 5 + 1)}` }, { commit: false });
        memoryIds.push((await remember(app, { spaceId: "personal", kind: "fact", subject: "退款", content: `退款 ${"refundPayment ".repeat(i % 5 + 1)}` })).id);
      }
      const { textIndex } = await import("../../../../src/context/search/text-index.ts");
      const { queryText } = await import("../../../../src/context/search/text-query.ts");
      const { queryTerms } = await import("../../../../src/context/search/tokenize.ts");
      const index = await textIndex(app), terms = queryTerms("退款 refundPayment");
      const match = matchQuery("退款 refundPayment")!;
      const cases: { kind: import("../../../../src/context/search/text-index.ts").TextKind; args: import("../../../../src/context/search/text-index.ts").TextQuery; sql: string; params: (string | number)[] }[] = [
        { kind: "chunk", args: { terms, spaces: ["personal"], limit: 7, visibility: { sourceKinds: ["note"], sourceIds: sources.slice(0, 20), includeIgnored: true } }, sql: "select c.id,bm25(chunks_fts,4,1) score from chunks_fts f join chunks c on c.id=f.rowid join sources s on s.id=c.source_id where chunks_fts match ? and c.space_id in (?) and s.kind in (?) and c.source_id in (select value from json_each(?)) and s.deleted_at is null order by bm25(chunks_fts,4,1) limit ?", params: [match, "personal", "note", JSON.stringify(sources.slice(0, 20)), 7] },
        { kind: "page", args: { terms, spaces: ["personal"], limit: 7 }, sql: "select p.id,bm25(pages_fts,4,1) score from pages_fts f join page_rowids r on r.rowid=f.rowid join pages p on p.id=r.page_id where pages_fts match ? and p.space_id in (?) order by bm25(pages_fts,4,1) limit ?", params: [match, "personal", 7] },
        { kind: "memory", args: { terms, spaces: ["personal"], limit: 7 }, sql: "select m.id,bm25(memories_fts,2,1) score from memories_fts f join memory_rowids r on r.rowid=f.rowid join memories m on m.id=r.memory_id where memories_fts match ? and m.space_id in (?) and m.status='active' order by bm25(memories_fts,2,1) limit ?", params: [match, "personal", 7] },
        { kind: "memory", args: { terms, spaces: ["personal"], limit: 8, visibility: { ignoreRunId: "excluded-run" } }, sql: "select m.id,bm25(memories_fts,2,1) score from memories_fts f join memory_rowids r on r.rowid=f.rowid join memories m on m.id=r.memory_id where memories_fts match ? and m.space_id in (?) and m.status='active' and coalesce(m.run_id,'') != ? order by bm25(memories_fts,2,1) limit 8", params: [match, "personal", "excluded-run"] },
        { kind: "page", args: { terms, spaces: ["personal"], limit: 4, visibility: { asOf: "2026-01-03", excludeIds: ["personal/rank-0"] } }, sql: "select p.id,bm25(pages_fts,4,1) score from pages_fts f join page_rowids r on r.rowid=f.rowid join pages p on p.id=r.page_id where pages_fts match ? and p.space_id in (select value from json_each(?)) and p.updated_at <= ? and p.id not in (select value from json_each(?)) order by bm25(pages_fts,4,1) limit 4", params: [match, '["personal"]', "2026-01-03", '["personal/rank-0"]'] },
        { kind: "memory", args: { terms, spaces: ["personal"], limit: 4, visibility: { asOf: "2026-01-03", excludeIds: memoryIds.slice(0, 3) } }, sql: "select m.id,bm25(memories_fts,2,1) score from memories_fts f join memory_rowids r on r.rowid=f.rowid join memories m on m.id=r.memory_id where memories_fts match ? and m.space_id in (select value from json_each(?)) and (m.created_at <= ? and (m.status='active' or (m.status='superseded' and coalesce((select n.created_at from memories n where n.id=m.superseded_by),m.updated_at)>?) or (m.status='retracted' and coalesce(m.valid_to,m.updated_at)>?))) and m.id not in (select value from json_each(?)) order by bm25(memories_fts,2,1) limit 4", params: [match, '["personal"]', "2026-01-03", "2026-01-03", "2026-01-03", JSON.stringify(memoryIds.slice(0, 3))] },
      ];
      await saveReqs(app, [{ op: "add", kind: "page", title: "退款", body: "refundPayment" }], { by: "user", label: "本人" }, { canRead: () => {}, canWrite: () => {}, defaultSpace: "personal" });
      cases.push({ kind: "requirement", args: { terms, spaces: ["personal"], limit: 7 }, sql: "select q.id,bm25(reqs_fts,3,1) score from reqs_fts f join req_rowids r on r.rowid=f.rowid join req_nodes q on q.id=r.node_id where reqs_fts match ? and q.status='active' and q.space_id in (?) order by bm25(reqs_fts,3,1) limit ?", params: [match, "personal", 7] });
      await run(app.db, "update memories set run_id='excluded-run' where id=?", memoryIds[0]);
      for (const c of cases) {
        const original = (await all<{ id: string | number; score: number }>(app.db, c.sql, ...c.params)).map((r, rank) => ({ id: String(r.id), score: r.score, rank }));
        const actual = await index.query(c.kind, c.args);
        expect(actual.map(({ id, score, rank }) => ({ id, score, rank }))).toEqual(original);
        expect(await queryText(app, "compatibility", c.kind, c.args)).toEqual(actual);
      }
      const { similarMemories } = await import("../../../../src/context/memory/quality.ts");
      const neighbors = await similarMemories(app, ["personal"], "退款 refundPayment ", "退款");
      expect(neighbors.length).toBeGreaterThan(0);
      expect(Object.keys(neighbors[0]).sort()).toEqual(["content", "id", "score", "space_id"]);
      expect(await index.query("chunk", { terms, spaces: [], limit: 7 })).toEqual([]);
      expect(await index.query("page", { terms: [], limit: 7 })).toEqual([]);
    } finally { closeReadProcess(app); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  }, 60_000);

  it("finds the passages in scope however many better ones lie outside it", async () => {
    const app = await sqliteTestApp();
    try {
      await createSpace(app, { id: "busy", name: "项目 A", kind: "project" });
      const text = (n: number) => `退款 ${"refundPayment ".repeat(n % 7 + 1)}`;
      for (let i = 0; i < 90; i++) await upsertSource(app, { spaceId: "busy", kind: "doc", uri: `better-${i}`, title: "退款 refundPayment", text: text(i) });
      const mine = await seqMap(Array.from({ length: 9 }), async (_, i) => (await upsertSource(app, { spaceId: "personal", kind: i % 3 ? "doc" : "note", uri: `mine-${i}`, title: "别的事", text: `${"别的 说明 ".repeat(20 + i)}${text(i)}` })).id);
      await deleteSource(app, mine[1]);
      await run(app.db, "update sources set attention = 'ignore' where id = ?", mine[2]);
      const { textIndex } = await import("../../../../src/context/search/text-index.ts");
      const { queryTerms } = await import("../../../../src/context/search/tokenize.ts");
      const terms = queryTerms("退款 refundPayment"), match = matchQuery("退款 refundPayment")!;
      // Ranked joined, as it was written before: the same passages in the same order, few or many of them wanted.
      const joined = async (where: string, limit: number, ...params: string[]) => (await all<{ id: number; score: number }>(app.db, `select c.id,bm25(chunks_fts,4,1) score from chunks_fts f join chunks c on c.id=f.rowid join sources s on s.id=c.source_id
        where chunks_fts match ? and s.deleted_at is null and coalesce(s.attention,'') != 'ignore' ${where} order by bm25(chunks_fts,4,1) limit ?`, match, ...params, limit)).map(r => ({ id: String(r.id), score: r.score }));
      const found = async (limit: number, args: object) => (await (await textIndex(app)).query("chunk", { terms, limit, ...args })).map(({ id, score }) => ({ id, score }));
      for (const limit of [1, 2, 5, 60]) {
        expect(await found(limit, { spaces: ["personal"] })).toEqual(await joined("and c.space_id = ?", limit, "personal"));
        expect(await found(limit, { spaces: ["personal"], visibility: { sourceKinds: ["note"] } })).toEqual(await joined("and c.space_id = ? and s.kind = ?", limit, "personal", "note"));
        expect(await found(limit, {})).toEqual(await joined("", limit));
      }
      expect(await found(60, { spaces: ["personal"] })).toHaveLength(7);
      // Passages with a vector and those without are in different indexes; an original a share entry opens is in none of the space's.
      await run(app.db, "update chunks set embedding = x'00' where space_id = 'personal' and id % 2 = 0");
      const opened = (await one<{ source_id: string }>(app.db, "select source_id from chunks where space_id = 'busy' order by id limit 1"))!.source_id;
      for (const limit of [2, 60]) {
        expect(await found(limit, { spaces: ["personal"] })).toEqual(await joined("and c.space_id = ?", limit, "personal"));
        expect(await found(limit, { spaces: ["personal", "busy"] })).toEqual(await joined("and c.space_id in (?, ?)", limit, "personal", "busy"));
        expect(await found(limit, { spaces: ["personal"], visibility: { entrySources: [{ originalId: opened, entryId: "entry" }] } })).toEqual(await joined("and (c.space_id = ? or c.source_id = ?)", limit, "personal", opened));
      }
      expect((await (await textIndex(app)).query("chunk", { terms, limit: 60, spaces: ["personal"] })).map(r => r.rank)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  }, 60_000);

  it("rebuilds all kinds in bounded batches while preserving mappings and token positions", async () => {
    const app = await sqliteTestApp();
    try {
      const { textIndex } = await import("../../../../src/context/search/text-index.ts");
      const index = await textIndex(app);
      await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "full", title: "退款", text: "refundPayment 退款" });
      await writePage(app, "personal", "full", { meta: { title: "退款", asks: ["怎样检查退款"] }, body: "refundPayment 退款" }, { commit: false });
      await remember(app, { spaceId: "personal", kind: "fact", subject: "退款", content: "refundPayment 退款", tags: ["标签"] });
      const req = await saveReqs(app, [{ op: "add", key: "root", kind: "system", title: "订单" }, { op: "add", key: "child", parent: "$root", kind: "page", title: "退款", body: "refundPayment" }], { by: "user", label: "本人" }, { canRead: () => {}, canWrite: () => {}, defaultSpace: "personal" });
      const before = await indexState(app);
      const tables = { chunk: "chunks_fts", page: "pages_fts", memory: "memories_fts", requirement: "reqs_fts" };
      for (const kind of ["chunk", "page", "memory", "requirement"] as const) {
        await exec(app.db, `drop table ${tables[kind]}`);
        await index.create(kind);
        expect((await index.reindex(kind, { job: "full", after: "", limit: 1 })).scanned).toBe(1);
        await index.rebuild(kind);
      }
      expect(await indexState(app)).toEqual(before);
      const child = req.keys.child;
      const parent = req.keys.root;
      await saveReqs(app, [{ op: "edit", id: parent, change: "correct", title: "新版订单" }], { by: "user", label: "本人" }, { canRead: () => {}, canWrite: () => {}, defaultSpace: "personal" });
      const edited = await indexState(app);
      await index.rebuild("requirement");
      expect(await indexState(app)).toEqual(edited);
      expect((await index.query("requirement", { terms: ["新版"], limit: 20 })).map(r => r.id)).toContain(child);
    } finally { closeReadProcess(app); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  });

  it("rolls back a failed batch and rebuilds missing page mappings after reopening", async () => {
    let app = await sqliteTestApp();
    const home = app.home;
    try {
      const { textIndex } = await import("../../../../src/context/search/text-index.ts");
      const { SQLiteTextIndex } = await import("../../../../src/context/search/sqlite-text-index.ts");
      const { App } = await import("../../../../src/core/app.ts");
      for (let i = 0; i < 3; i++) await writePage(app, "personal", `resume-${i}`, { meta: { title: "退款", asks: ["怎样检查退款"] }, body: "退款" }, { commit: false });
      rmSync(join(spaceDir(app, "personal"), "wiki", "resume-0.md"));
      await (await textIndex(app)).remove("page", ["personal/resume-2"]);
      const before = await indexState(app);
      const original = SQLiteTextIndex.prototype.put;
      const spy = vi.spyOn(SQLiteTextIndex.prototype, "put").mockImplementationOnce(async function(this: import("../../../../src/context/search/sqlite-text-index.ts").SQLiteTextIndex, kind, records) { await original.call(this, kind, records); throw new Error("batch failed"); });
      try { await expect(async () => await (await textIndex(app)).reindex("page", { job: "full", after: "", limit: 2 })).rejects.toThrow("batch failed"); }
      finally { spy.mockRestore(); }
      expect(await indexState(app)).toEqual(before);
      const result = await (await textIndex(app)).reindex("page", { job: "full", after: "", limit: 2 });
      expect(result).toEqual({ scanned: 2, indexed: 1, nextCursor: "personal/resume-1", done: false });
      app.db.close();
      app = await App.open(home);
      expect(await all(app.db, "select * from page_rowids where page_id='personal/resume-2'")).toEqual([]);
      await (await textIndex(app)).rebuild("page");
      expect(await all(app.db, "select * from page_rowids where page_id='personal/resume-0'")).toEqual([]);
      expect(await all(app.db, "select * from page_rowids where page_id='personal/resume-2'")).toHaveLength(1);
    } finally { closeReadProcess(app); app.db.close(); rmSync(home, { recursive: true, force: true }); }
  });
});
