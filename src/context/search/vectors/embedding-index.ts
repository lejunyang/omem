import { createHash } from "node:crypto";
import type { App } from "../../../core/app.ts";
import type { Config } from "../../../core/config.ts";
import { HttpError } from "../../../core/util.ts";
import { one, run, tx } from "../../../core/db.ts";
import { searchBase } from "../api.ts";
import { vectorIndex } from "./vectors.ts";
import { encodeLeft } from "./encode-turns.ts";
import { embeddedFindings } from "./finding-vectors.ts";
import { embedders } from "../../../kernel/modules/plugins/hooks/process-hooks.ts";

export function embeddingId(config: Config) {
  const c = config.embeddings;
  if (c.provider === "none") return null;
  if (c.provider === "local") return "local:" + c.model;
  if (c.provider.startsWith("plugin:")) {
    const def = embedders.get(c.provider.slice(7))?.def;
    return def ? c.provider + ":" + JSON.stringify([def.model, def.dimensions]) : null;
  }
  return "api:" + JSON.stringify([searchBase(config, c), c.model, c.dimensions ?? null]);
}
export const storedModel = async (app: App) => (await one<{value: string}>(app.db, "select value from kv where key='embedding_model'"))?.value;
export const recordModel = (app: App, id: string) => run(app.db, "insert or replace into kv(key,value) values('embedding_model',?)", id);

const dimensionChanges = new WeakMap<App, { id: string; dimensions: number }>();

/** Validate against the current index after the request, before a query or write can use the batch. */
export async function checkIndexDimensions(app: App, id: string, dimensions: number, write: boolean) {
  if (write) await run(app.db, "insert or ignore into kv(key,value) values('embedding_dimensions',?)", String(dimensions));
  const stored = (await one<{ value: string }>(app.db, "select value from kv where key='embedding_dimensions'"))?.value;
  if (stored && Number(stored) !== dimensions) {
    dimensionChanges.set(app, { id, dimensions });
    throw new Error(`向量维度冲突：索引为 ${stored} 维，服务返回 ${dimensions} 维。请核对服务，或保存向量设置并确认重建。`);
  }
  dimensionChanges.delete(app);
}

// All counts read covering indexes. Only count a worktree vector if it will actually be cleared.
function spaceFilter(spaces?: readonly string[]) {
  return spaces?.length ? ` and space_id in (${spaces.map(() => "?").join(",")})` : "";
}
async function count(app: App, sql: string, spaces?: readonly string[]) {
  if (spaces?.length === 0) return 0;
  return (await one<{ n: number }>(app.db, "select count(*) n from " + sql, ...(spaces ?? [])))!.n;
}
export const pendingChunks = (app: App, spaces?: readonly string[]) => count(app, "chunks indexed by chunks_unembedded where embedding is null and space_id not like 'wt-%'" + spaceFilter(spaces), spaces);
export const pendingMemories = (app: App, spaces?: readonly string[]) => count(app, "memories indexed by memories_unembedded where status='active' and embedding is null" + spaceFilter(spaces), spaces);
export const pendingAsks = (app: App, spaces?: readonly string[]) =>
  count(app, "ask_vectors indexed by ask_vectors_pending where embedding is null and (target_type='page' or exists(select 1 from memories where id=ask_vectors.target_id and status='active'))" + spaceFilter(spaces), spaces);
/** Of every kind that is embedded now. They are named as embeddings.ts loads, which imports this file. */
export async function pendingVectorCount(app: App, spaces?: readonly string[]) {
  await import("./embeddings.ts");
  return (await encodeLeft(app, spaces)).reduce((n, q) => n + q.pending, 0);
}
/** Stored vectors in the knowledge library, independent of whether the provider is enabled. */
export async function embeddedVectorCounts(app: App) {
  const chunks = await count(app, "chunks indexed by chunks_vector_space where embedding is not null and space_id not like 'wt-%'");
  const memories = await count(app, "memories indexed by memories_embedded where status='active' and embedding is not null");
  const asks = await count(app, "ask_vectors indexed by ask_vectors_embedded where embedding is not null");
  const pages = await count(app, "page_vectors"), uses = await count(app, "search_uses where embedding is not null"), findings = await embeddedFindings(app);
  return { chunks, memories, asks, pages, uses, findings, total: chunks + memories + asks + pages + uses + findings };
}
export async function vectorCounts(app: App, spaces?: readonly string[]) {
  const pending = await pendingVectorCount(app, spaces);
  const scope = spaceFilter(spaces);
  const clear = await count(app, "chunks indexed by chunks_vector_space where embedding is not null")
    + await count(app, "memories indexed by memories_embedded where embedding is not null")
    + await count(app, "ask_vectors indexed by ask_vectors_embedded where embedding is not null")
    + await count(app, "page_vectors") + await count(app, "search_uses where embedding is not null") + await embeddedFindings(app);
  const rebuild = pending + await count(app, "chunks indexed by chunks_vector_space where embedding is not null and space_id not like 'wt-%'" + scope, spaces)
    + await count(app, "memories indexed by memories_embedded where status='active' and embedding is not null" + scope, spaces)
    + await count(app, "ask_vectors indexed by ask_vectors_embedded where embedding is not null and (target_type='page' or exists(select 1 from memories where id=ask_vectors.target_id and status='active'))" + scope, spaces)
    + await count(app, "page_vectors where 1=1" + scope, spaces) + await embeddedFindings(app, spaces) + (spaces ? 0 : await count(app, "search_uses where embedding is not null"));
  return { pending, clear, rebuild };
}

export async function modelChange(app: App, next: Config) {
  const to = embeddingId(next);
  if (!to) {
    if (next.embeddings.provider.startsWith("plugin:") && next.embeddings.provider !== app.config.embeddings.provider)
      throw new HttpError(400, "向量插件提供者不可用，请先启用插件并确认它已注册。");
    return null; // Disabled or temporarily unloaded: keep the index.
  }
  const from = await storedModel(app) ?? embeddingId(app.config);
  const observed = dimensionChanges.get(app);
  const newDimensions = observed?.id === to ? observed.dimensions : undefined;
  if (from === to && !newDimensions) return null;
  const token = createHash("sha256").update(JSON.stringify([from, to, newDimensions])).digest("hex");
  const entry = next.embeddings.provider.startsWith("plugin:") ? embedders.get(next.embeddings.provider.slice(7)) : null;
  return { ...await vectorCounts(app, entry?.spaces.length ? entry.spaces : undefined), token, to };
}

/** A concurrent edit can also turn vectors off or select an already matching index. */
export async function retainedIndexPreview(app: App, requested: Config, merged: Config) {
  const from = embeddingId(requested) ?? requested.embeddings.provider;
  const to = embeddingId(merged) ?? merged.embeddings.provider;
  if (from === to) return null;
  const token = createHash("sha256").update(JSON.stringify(["retain", from, to])).digest("hex");
  return { clear: 0, rebuild: 0, pending: await pendingVectorCount(app), token, to };
}

export async function replaceIndex(app: App, id: string) {
  await tx(app.db, async () => {
    await run(app.db, "update chunks set embedding=null where embedding is not null");
    await run(app.db, "update memories set embedding=null where embedding is not null");
    await run(app.db, "update ask_vectors set embedding=null where embedding is not null");
    await run(app.db, "delete from page_vectors");
    await run(app.db, "update search_uses set embedding=null where embedding is not null");
    await run(app.db, "update source_findings set embedding=null where embedding is not null");
    await run(app.db, "insert or replace into kv(key,value) values('vector_log_floor',(select coalesce(max(seq),0) from vector_log))");
    await run(app.db, "delete from vector_log");
    await run(app.db, "delete from kv where key='embedding_dimensions'");
    const observed = dimensionChanges.get(app);
    if (observed?.id === id) await run(app.db, "insert into kv(key,value) values('embedding_dimensions',?)", String(observed.dimensions));
    await recordModel(app, id);
  });
  dimensionChanges.delete(app);
  vectorIndex().clear();
}
