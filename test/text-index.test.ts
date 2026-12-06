import { describe, expect, it, vi } from "vitest";
import { readFileSync, writeFileSync, rmSync, cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { testApp } from "./helpers.ts";
import { all, exec, run, tx } from "../src/core/db.ts";
import { createSpace, spaceDir } from "../src/core/spaces.ts";
import { mergeLibrary } from "../src/core/pull.ts";
import { upsertSource, deleteSource, purgeSource, purgeSources, reindexSource } from "../src/sources/store.ts";
import { mergeSources } from "../src/sources/duplicates.ts";
import { writePage, replacePageAsks, deletePage, movePages, syncWiki } from "../src/wiki/store.ts";
import { remember, updateMemoryText, replaceMemoryAsks, supersede, retract, reindexMemory } from "../src/memory/store.ts";
import { saveReqs, reindexReq } from "../src/items/requirements.ts";
import { rebuildAsksIndexBatch } from "../src/search/asks-index.ts";
import { search, type SearchOptions } from "../src/search/search.ts";
import { closeReadProcess } from "../src/search/read-process.ts";
import { matchQuery } from "../src/search/tokenize.ts";

const sequence = vi.hoisted(() => ({ value: 0 }));
vi.mock("../src/core/util.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../src/core/util.ts")>(),
  newId: (prefix: string) => `${prefix}fixture${String(++sequence.value).padStart(6, "0")}`,
  now: () => "2026-01-02T00:00:00.000Z",
}));
const baselineFile = new URL("./fixtures/text-index-baseline.json", import.meta.url);
const words = ["退款 refundPayment json_extract", "事务 sqlQuery sync_key", "权限 accessToken user_id", "页面 wikiPage source_id", "订单 orderTotal item_count"];
const queries = ["退款", "refundPayment", "json_extract", "sqlQuery", "refund", "refun", "订单 事务", "accessToken user_id", "wikiPage", "不存在的词 zzznone", ""]; 
const profiles: SearchOptions[] = [{}, { spaces: ["project-a"] }, { types: ["chunk"], sourceKinds: ["note"] }, { types: ["page"] }, { types: ["memory"], includeHistory: true }, { types: ["requirement"] }, { spaces: ["project-b"], types: ["chunk", "memory"] }];

/** Capture FTS membership AND every token/position: contentless tables do not retain their text. */
function indexState(app: ReturnType<typeof testApp>) {
  const result: Record<string, unknown> = {};
  for (const table of ["chunks_fts", "pages_fts", "memories_fts", "reqs_fts"]) {
    result[table] = all(app.db, `select rowid,* from ${table} order by rowid`);
    exec(app.db, `create virtual table temp.tokens using fts5vocab(main, '${table}', instance)`);
    result[`${table}-terms`] = all(app.db, "select * from temp.tokens order by doc,col,offset,term");
    exec(app.db, "drop table temp.tokens");
  }
  for (const table of ["page_rowids", "memory_rowids", "req_rowids"]) result[table] = all(app.db, `select * from ${table} order by rowid`);
  return result;
}

function rawCandidates(app: ReturnType<typeof testApp>) {
  return queries.map(query => {
    const match = matchQuery(query);
    return [query, ...(["chunks", "pages", "memories", "reqs"] as const).map((table, i) => match ? all(app.db,
      `select rowid id,bm25(${table}_fts,${[4,4,2,3][i]},1) score from ${table}_fts where ${table}_fts match ? order by bm25(${table}_fts,${[4,4,2,3][i]},1) limit 60`, match) : [])];
  });
}

async function results(app: ReturnType<typeof testApp>) {
  const result = [];
  for (const query of queries) for (const options of profiles) result.push({ query, options, hits: (await search(app, query, { ...options, routes: { vector: false, symbol: false, plugins: false }, record: false })).map(h => ({ id: h.id, type: h.type, score: h.score })) });
  return result;
}

describe("SQLite text index compatibility", () => {
  it("matches the pre-extraction candidates, scores and index rows through every write lifecycle", async () => {
    sequence.value = 0;
    const app = testApp();
    app.config.embeddings.provider = "none";
    const captured: Record<string, unknown> = {};
    const sources: string[] = [], memories: string[] = [], requirements: string[] = [];
    const save = (ops: Parameters<typeof saveReqs>[1]) => saveReqs(app, ops, { by: "user", label: "本人" }, { canRead: () => {}, canWrite: () => {}, defaultSpace: "project-a" });
    try {
      for (const id of ["project-a", "project-b"]) createSpace(app, { id, name: id, kind: "project" });
      for (let i = 0; i < 120; i++) {
        const spaceId = i % 2 ? "project-b" : "project-a", text = words[i % words.length];
        sources.push(upsertSource(app, { spaceId, kind: i % 3 ? "doc" : "note", uri: `fixture-${i}`, title: `${text} ${i}`, text: `# ${text}\n${text} ${"业务正文 ".repeat(i % 7 + 1)}\n## 第二节\n${words[(i + 2) % words.length]}` }).id);
        writePage(app, spaceId, `guide-${i}`, { meta: { title: `${text} ${i}`, summary: text, asks: [`怎样检查${text}`] }, body: `${text} ${"说明 ".repeat(i % 9 + 1)}` }, { commit: false });
        memories.push(remember(app, { spaceId, kind: "fact", subject: `${text} ${i}`, content: `${text} ${"结论 ".repeat(i % 6 + 1)}`, asks: [`怎样核对${text}`], tags: ["标签"], createdBy: "user" }).id);
        requirements.push(save([{ op: "add", kind: "page", title: `${text} ${i}`, body: text, acceptance: `核对${text}` }]).done[0].id);
      }
      captured.initial = { index: indexState(app), raw: rawCandidates(app), search: await results(app) };
      upsertSource(app, { spaceId: "project-a", kind: "note", uri: "fixture-0", title: "更新退款 refundPayment", text: "更新内容 json_extract" });
      reindexSource(app, sources[2]);
      deleteSource(app, sources[4]);
      purgeSource(app, sources[6]);
      purgeSources(app, [sources[8], sources[10]]);
      tx(app.db, () => mergeSources(app, sources[12], sources[14], "合并副本"));
      writePage(app, "project-a", "guide-0", { meta: { title: "更新页面", asks: ["更新问法退款"] }, body: "更新正文 sqlQuery" }, { commit: false });
      replacePageAsks(app, "project-a", "guide-2", ["如何检查退款"]);
      deletePage(app, "project-a", "guide-4");
      movePages(app, "project-a", [{ from: "guide-6", to: "moved-guide" }]);
      rmSync(join(spaceDir(app, "project-a"), "wiki", "guide-8.md"));
      syncWiki(app, "project-a");
      updateMemoryText(app, memories[0], { content: "更新退款 json_extract", subject: "更新主题" });
      replaceMemoryAsks(app, memories[2], ["如何检查退款"]);
      supersede(app, memories[4], { content: "新版事务 sync_key" });
      retract(app, memories[6]);
      reindexMemory(app, memories[8]);
      save([{ op: "edit", id: requirements[0], change: "correct", title: "更新需求退款", body: "sqlQuery" }, { op: "delete", id: requirements[2], change: "correct" }]);
      save([{ op: "restore", id: requirements[2] }]);
      reindexReq(app, requirements[4]);
      captured.updated = { index: indexState(app), raw: rawCandidates(app), search: await results(app) };
      run(app.db, "insert or replace into kv(key,value) values('asks_fts_cursor','')");
      const batches: number[] = [];
      for (let n = 0; n < 30; n++) { const count = rebuildAsksIndexBatch(app, 17); batches.push(count); if (!count) break; }
      captured.upgraded = { batches, index: indexState(app), raw: rawCandidates(app), search: await results(app) };
      const remote = testApp();
      const fetched = join(app.home, "fetched");
      try {
        createSpace(remote, { id: "project-a", name: "project-a", kind: "project" });
        upsertSource(remote, { spaceId: "project-a", kind: "doc", uri: "fixture-0", title: "拉取退款", text: "远端 refundPayment json_extract" });
        remember(remote, { spaceId: "project-a", kind: "fact", subject: "拉取事务", content: "远端 sqlQuery sync_key" });
        saveReqs(remote, [{ op: "add", kind: "page", title: "拉取需求退款", body: "refundPayment" }], { by: "user", label: "本人" }, { canRead: () => {}, canWrite: () => {}, defaultSpace: "project-a" });
        writePage(remote, "project-a", "pulled", { meta: { title: "拉取页面退款" }, body: "远端 refundPayment" }, { commit: false });
        mkdirSync(fetched);
        run(remote.db, "vacuum into ?", join(fetched, "omem.db"));
        cpSync(remote.libraryDir, join(fetched, "library"), { recursive: true });
        cpSync(remote.filesDir, join(fetched, "files"), { recursive: true });
        mergeLibrary(app, fetched, { dryRun: false, preferRemote: true, log: () => {} });
        captured.pulled = { index: indexState(app), raw: rawCandidates(app), search: await results(app) };
      } finally { remote.db.close(); rmSync(remote.home, { recursive: true, force: true }); }
      if (process.env.TEXT_INDEX_CAPTURE_BASELINE === "1") writeFileSync(baselineFile, JSON.stringify(captured));
      expect(captured).toEqual(JSON.parse(readFileSync(baselineFile, "utf8")));
    } finally { closeReadProcess(app); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  }, 90_000);
});
