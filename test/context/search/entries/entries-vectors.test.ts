import { afterEach, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { run } from "../../../../src/core/db.ts";
import { configSchema } from "../../../../src/core/config.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { closeReadProcess, readProcess } from "../../../../src/context/search/read-process.ts";
import { pack } from "../../../../src/context/search/vectors/vector-codec.ts";
import { resetEmbedder, setEmbedderForTests, vectorSearch } from "../../../../src/context/search/vectors/embeddings.ts";
import { registerProcessHooks } from "../../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import { manifestSchema } from "../../../../src/kernel/modules/plugins/registry.ts";

/**
 * Share-entry originals in vector search: their chunks compete for the same top-k as the searched
 * spaces, and nothing else of their space does — in process (stand-in embedder) and in the real
 * vector worker (also behind a plugin embedder, which only sees the spaces it was granted).
 */
const cleanup: (() => void)[] = [];
afterEach(async () => { cleanup.splice(0).reverse().forEach(f => f()); resetEmbedder(); await new Promise<void>(r => setImmediate(r)); });

const q = new Float32Array([1, 0]);
function fixture() {
  const app = testApp();
  cleanup.push(() => { closeReadProcess(app); app.db.close(); });
  createSpace(app, { id: "team-shop", name: "示例商城", kind: "project" });
  createSpace(app, { id: "private-a", name: "小王的资料", kind: "project" });
  const put = (spaceId: string, uri: string, text: string, vec: number[]) => {
    const s = upsertSource(app, { spaceId, kind: "note", uri, title: uri, text });
    run(app.db, "update chunks set embedding=? where source_id=?", pack(new Float32Array(vec)), s.id);
    return { source: s.id, chunk: (app.db.prepare("select id from chunks where source_id=?").get(s.id) as { id: number }).id };
  };
  // The original is close to the query; its neighbour in the same space is closer still and must stay out.
  const original = put("private-a", "refund-notes", "退款流程说明", [0.9, 0.1]);
  const sibling = put("private-a", "salary", "个人记录", [1, 0]);
  const team = put("team-shop", "orders", "订单说明", [0.2, 1]);
  return { app, original, sibling, team, entries: [{ originalId: original.source, entryId: "se-shop-1", originalSpaceId: "private-a" }] };
}

it("in process: the original joins the searched spaces' top-k, its space's other chunks do not", async () => {
  const f = fixture();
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
  const f = fixture();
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
  const f = fixture();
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
