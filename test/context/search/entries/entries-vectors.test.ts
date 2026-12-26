import * as queries from "../../../../src/core/db.ts";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testApp } from "../../../helpers.ts";
import { one, run, tx } from "../../../../src/core/db.ts";
import { configSchema } from "../../../../src/core/config.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { closeReadProcess, readProcess } from "../../../../src/context/search/read-process.ts";
import { pack } from "../../../../src/context/search/vectors/vector-codec.ts";
import { resetEmbedder, setEmbedderForTests, vectorSearch } from "../../../../src/context/search/vectors/embeddings.ts";
import { registerProcessHooks } from "../../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import { manifestSchema } from "../../../../src/kernel/modules/plugins/registry.ts";
import { done, entriesFixture, find } from "./entries-fixture.ts";

/**
 * Share-entry originals in vector search: their chunks compete for the same top-k as the searched
 * spaces, and nothing else of their space does — in process (stand-in embedder) and in the real
 * vector worker (also behind a plugin embedder, which only sees the spaces it was granted).
 */
const cleanup: (() => void)[] = [];
afterEach(async () => { cleanup.splice(0).reverse().forEach(f => f()); resetEmbedder(); await new Promise<void>(r => setImmediate(r)); });

const q = new Float32Array([1, 0]);
async function fixture() {
  const app = await testApp();
  cleanup.push(() => { closeReadProcess(app); app.db.close(); });
  await createSpace(app, { id: "team-shop", name: "示例商城", kind: "project" });
  await createSpace(app, { id: "private-a", name: "小王的资料", kind: "project" });
  const put = async (spaceId: string, uri: string, text: string, vec: number[]) => {
    const s = await upsertSource(app, { spaceId, kind: "note", uri, title: uri, text });
    await run(app.db, "update chunks set embedding=? where source_id=?", pack(new Float32Array(vec)), s.id);
    return { source: s.id, chunk: (await one<{ id: number }>(app.db, "select id from chunks where source_id=?", s.id))!.id };
  };
  // The original is close to the query; its neighbour in the same space is closer still and must stay out.
  const original = await put("private-a", "refund-notes", "退款流程说明", [0.9, 0.1]);
  const sibling = await put("private-a", "salary", "个人记录", [1, 0]);
  const team = await put("team-shop", "orders", "订单说明", [0.2, 1]);
  return { app, original, sibling, team, entries: [{ originalId: original.source, entryId: "se-shop-1", originalSpaceId: "private-a" }] };
}

it("in process: the original joins the searched spaces' top-k, its space's other chunks do not", async () => {
  const f = await fixture();
  f.app.config.embeddings.provider = "local";
  setEmbedderForTests({ id: "test", embed: async texts => texts.map(() => q) });
  expect((await vectorSearch(f.app, "退款", ["team-shop"], 5)).map(h => h.chunkId)).toEqual([f.team.chunk]);
  const opened = await vectorSearch(f.app, "退款", ["team-shop"], 5, undefined, f.entries);
  expect(opened.map(h => h.chunkId)).toEqual([f.original.chunk, f.team.chunk]);
  // Before top-k: with one slot the original wins it; the closer sibling never takes it.
  expect((await vectorSearch(f.app, "退款", ["team-shop"], 1, undefined, f.entries)).map(h => h.chunkId)).toEqual([f.original.chunk]);
  // Its space searched anyway: scored once.
  expect((await vectorSearch(f.app, "退款", ["team-shop", "private-a"], 5, undefined, f.entries)).map(h => h.chunkId)).toEqual([f.sibling.chunk, f.original.chunk, f.team.chunk]);
});

it("in the vector worker: the same, scores matching the in-process index", async () => {
  const f = await fixture();
  const job = { op: "vector" as const, query: "退款", spaces: ["team-shop"], limit: 5, config: { embeddings: f.app.config.embeddings }, vector: q };
  const reader = readProcess(f.app, "vector");
  expect((await reader.request<{ chunkId: number }[]>(job)).map(h => h.chunkId)).toEqual([f.team.chunk]);
  const opened = await reader.request<{ chunkId: number; score: number }[]>({ ...job, entryOriginals: [f.original.source] });
  expect(opened.map(h => h.chunkId)).toEqual([f.original.chunk, f.team.chunk]);
  expect((await reader.request<{ chunkId: number }[]>({ ...job, limit: 1, entryOriginals: [f.original.source] })).map(h => h.chunkId)).toEqual([f.original.chunk]);
  f.app.config.embeddings.provider = "local";
  setEmbedderForTests({ id: "test", embed: async texts => texts.map(() => q) });
  expect(await vectorSearch(f.app, "退款", ["team-shop"], 5, undefined, f.entries)).toEqual(opened);
});

it("through a plugin embedder and the worker: an original outside the plugin's grant is left out", async () => {
  const f = await fixture();
  const undo: (() => void)[] = [];
  cleanup.push(() => undo.reverse().forEach(u => u()));
  for (const [id, spaces] of [["wide", ["team-shop", "private-a"]], ["narrow", ["team-shop"]]] as const)
    registerProcessHooks(manifestSchema.parse({ id, name: "向量", spaces: spaces.map(s => ({ id: s, name: s })), permissions: { embedder: true } }), undo)
      .embedder({ id: "small", name: "示例向量", model: "m", dimensions: 2, embed: async (texts: string[]) => texts.map(() => q) });
  f.app.config.embeddings = configSchema.shape.embeddings.parse({ provider: "plugin:wide:small" });
  expect((await vectorSearch(f.app, "退款", ["team-shop"], 5, undefined, f.entries)).map(h => h.chunkId)).toEqual([f.original.chunk, f.team.chunk]);
  expect((await vectorSearch(f.app, "退款", ["team-shop"], 5)).map(h => h.chunkId)).toEqual([f.team.chunk]);
  resetEmbedder();
  f.app.config.embeddings = configSchema.shape.embeddings.parse({ provider: "plugin:narrow:small" });
  expect((await vectorSearch(f.app, "退款", ["team-shop"], 5, undefined, f.entries)).map(h => h.chunkId)).toEqual([f.team.chunk]);
});

/** Many originals in a space nobody searches, the last one closest to the query; the team space has one chunk. */
async function manyOriginals(n: number) {
  const app = await testApp();
  cleanup.push(() => { closeReadProcess(app); app.db.close(); });
  await createSpace(app, { id: "team-shop", name: "示例商城", kind: "project" });
  await createSpace(app, { id: "private-a", name: "小王的资料", kind: "project" });
  const at = new Date().toISOString();
  const chunkOf = async (source: string) => (await one<{ id: number }>(app.db, "select id from chunks where source_id=?", source))!.id;
  await tx(app.db, async () => {
    for (let start = 0; start < n; start += 100) {
      const batch = Array.from({ length: Math.min(100, n - start) }, (_, offset) => start + offset);
      await run(app.db, "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at) values " + batch.map(() => "(?,'private-a','note',?,?,?,?,?,?)").join(","),
        ...batch.flatMap(i => [`src-${i}`, `notes/${i}.md`, `笔记 ${i}`, `h${i}`, `第 ${i} 份笔记`, at, at]));
      await run(app.db, "insert into chunks(source_id,space_id,ord,kind,line_start,line_end,text,embedding) values " + batch.map(() => "(?,'private-a',0,'section',1,1,?,?)").join(","),
        ...batch.flatMap(i => [`src-${i}`, `第 ${i} 份笔记`, pack(new Float32Array(i === n - 1 ? [1, 0] : [0.1, 1]))]));
    }
  });
  const team = await upsertSource(app, { spaceId: "team-shop", kind: "note", uri: "orders", title: "orders", text: "订单说明" });
  await run(app.db, "update chunks set embedding=? where source_id=?", pack(new Float32Array([0.5, 1])), team.id);
  const entries = Array.from({ length: n }, (_, i) => ({ originalId: `src-${i}`, entryId: `se-${i}`, originalSpaceId: "private-a" }));
  return { app, entries, last: await chunkOf(`src-${n - 1}`), team: await chunkOf(team.id) };
}

/** From now on, statements this database prepares that read chunks by source, and the originals each run asks for. */
function chunkReads(app: Awaited<ReturnType<typeof testApp>>) {
  const reads = { count: 0, params: [] as string[][] };
  const iterate = queries.iterate;
  const spy = vi.spyOn(queries, "iterate").mockImplementation((db, sql, ...p) => {
    if (db === app.db && /from chunks where source_id/.test(sql)) {
      reads.count++;
      reads.params.push(JSON.parse(String(p[0])) as string[]);
    }
    return iterate(db, sql, ...p as queries.SqlParams);
  });
  cleanup.push(() => spy.mockRestore());
  return reads;
}

it("in process, past 2000 originals: one query for all of them, and the last one still reaches the top", async () => {
  const f = await manyOriginals(2500);
  f.app.config.embeddings.provider = "local";
  setEmbedderForTests({ id: "test", embed: async texts => texts.map(() => q) });
  await vectorSearch(f.app, "退款", ["team-shop"], 1);
  const reads = chunkReads(f.app);
  const top = await vectorSearch(f.app, "退款", ["team-shop"], 2, undefined, f.entries);
  expect(top.map(h => h.chunkId)).toEqual([f.last, f.team]);
  expect(reads.count).toBe(1);
});

it("in the vector worker, past 2000 originals: one query for all of them, and the last one reaches the top, as in process", async () => {
  const f = await manyOriginals(2500);
  // The worker is forked with this environment and records every statement it executes; this process
  // decided at load time not to record, so only the worker writes the file.
  const dir = mkdtempSync(join(tmpdir(), "omem-vector-sql-"));
  const record = join(dir, "calls.jsonl");
  const before = process.env.OMEM_SQL_RECORD_RESULTS;
  process.env.OMEM_SQL_RECORD_RESULTS = record;
  cleanup.push(() => {
    if (before === undefined) delete process.env.OMEM_SQL_RECORD_RESULTS; else process.env.OMEM_SQL_RECORD_RESULTS = before;
    rmSync(dir, { recursive: true, force: true });
  });
  const job = { op: "vector" as const, query: "退款", spaces: ["team-shop"], limit: 2, config: { embeddings: f.app.config.embeddings }, vector: q };
  const reader = readProcess(f.app, "vector");
  await reader.request(job);
  const reads = () => readFileSync(record, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as { kind: string; sql?: string; params?: unknown[] })
    .filter(c => c.kind === "call" && /from chunks where source_id/.test(c.sql ?? ""));
  expect(reads()).toEqual([]);
  const opened = await reader.request<{ chunkId: number; score: number }[]>({ ...job, entryOriginals: f.entries.map(e => e.originalId) });
  expect(opened.map(h => h.chunkId)).toEqual([f.last, f.team]);
  // All 2500 originals in one statement, as one parameter.
  const calls = reads();
  expect(calls).toHaveLength(1);
  expect((JSON.parse(String(calls[0].params?.[0])) as string[]).length).toBe(2500);
  f.app.config.embeddings.provider = "local";
  setEmbedderForTests({ id: "test", embed: async texts => texts.map(() => q) });
  expect(await vectorSearch(f.app, "退款", ["team-shop"], 2, undefined, f.entries)).toEqual(opened);
});

it("a source list narrows the originals before the vector query", async () => {
  const { app, original, sibling, team, share } = await entriesFixture();
  cleanup.push(() => done(app));
  await share();
  await share("shop", sibling.id);
  app.config.embeddings.provider = "local";
  setEmbedderForTests({ id: "test", embed: async texts => texts.map(() => q) });
  const { params: asked } = chunkReads(app);
  await find(app, "lin");
  expect(asked.map(a => new Set(a))).toEqual([new Set([original.id, sibling.id])]);
  asked.length = 0;
  await find(app, "lin", { sourceIds: [original.id] });
  expect(asked).toEqual([[original.id]]);
  asked.length = 0;
  await find(app, "lin", { sourceIds: [team.id] });
  expect(asked).toEqual([]);
});
