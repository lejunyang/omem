import type { SQLInputValue } from "node:sqlite";
import type { App } from "../../../core/app.ts";
import { all, type Db, iterate } from "../../../core/db.ts";
import { idleMemories, idleParams, IDLE_SQL, type IdleMemory } from "../../../kernel/agent/run/idle-memories.ts";
import { backgroundRows, readProcess, type ReadJob } from "../read-process.ts";
import { classExclusion, type ClassRule } from "../../../kernel/modules/context-classes.ts";

export type AskVectorHit = { type: "page" | "memory"; id: string; score: number; matchedAsk?: string };
export type AskVectorOptions = {
  spaces?: readonly string[]; types?: string[]; ids?: string[]; includeHistory?: boolean; limit: number;
  /** Pages of a closed subclass are not scored (search/context-off.ts). */
  excludePageClasses?: readonly ClassRule[];
};
export type MemoryVectorHit = { id: string; score: number; matchedAsk?: string };

/** Memory/question blobs share the existing memory float32 format and exact dot product. */
export function memoryScore(blob: Uint8Array | null, q: Float32Array): number {
  if (!blob) return -Infinity;
  const v = new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4);
  if (v.length !== q.length) return -Infinity;
  let score = 0;
  for (let i = 0; i < v.length; i++) score += v[i] * q[i];
  return score;
}

/** Called in the read process: only question owners become new semantic candidates. */
export async function scanAskVectors(db: Db, q: Float32Array, opts: AskVectorOptions): Promise<AskVectorHit[]> {
  if (opts.spaces?.length === 0 || opts.ids?.length === 0) return [];
  const where = ["a.embedding is not null", "(a.target_type='page' or m.id is not null)"];
  const params: SQLInputValue[] = [];
  if (!opts.includeHistory) where.push("(a.target_type='page' or m.status='active')");
  if (opts.spaces) { where.push("a.space_id in (select value from json_each(?))"); params.push(JSON.stringify(opts.spaces)); }
  if (opts.types) { where.push("a.target_type in (select value from json_each(?))"); params.push(JSON.stringify(opts.types)); }
  if (opts.ids) { where.push("a.target_id in (select value from json_each(?))"); params.push(JSON.stringify(opts.ids)); }
  const closed = opts.excludePageClasses && classExclusion(opts.excludePageClasses, { kind: "p.kind", slug: "p.slug" });
  if (closed) { where.push(`(a.target_type != 'page' or (p.id is not null and ${closed.sql}))`); params.push(...closed.params); }
  const best = new Map<string, AskVectorHit>();
  const rows = iterate(db, `select a.target_type,a.target_id,a.ask,a.embedding,m.embedding body_embedding
    from ask_vectors a left join memories m on a.target_type='memory' and m.id=a.target_id${closed ? " left join pages p on a.target_type='page' and p.id=a.target_id" : ""}
    where ${where.join(" and ")}`, ...params);
  for await (const row of rows) {
    const r = row as { target_type: "page" | "memory"; target_id: string; ask: string; embedding: Uint8Array; body_embedding: Uint8Array | null };
    const key = r.target_type + ":" + r.target_id;
    const own = memoryScore(r.body_embedding, q), ask = memoryScore(r.embedding, q);
    const score = Math.max(own, ask);
    if (!best.has(key) || best.get(key)!.score < score) best.set(key, { type: r.target_type, id: r.target_id, score, ...(ask > own ? { matchedAsk: r.ask } : {}) });
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, opts.limit);
}

export function askVectorMatches(app: App, q: Float32Array, opts: AskVectorOptions) {
  return readProcess(app, "vector").request<AskVectorHit[]>({ op: "ask-vectors", vector: q, options: opts }, 30_000);
}

/**
 * Of two memories as near, the newer one and the one from this space is what a run goes on to use (docs/v2/context/recall.md):
 * an old one, and one from elsewhere, has to be nearer by this much. The rows then carry `space_id` and `created_at`.
 */
export type MemoryPreference = { spaceId: string; at: string };
const OLDER = 0.07, HALF_LIFE_DAYS = 14, ELSEWHERE = 0.05;
function farther(row: { space_id?: string; created_at?: string }, p: MemoryPreference) {
  const days = Math.max(0, Date.parse(p.at) - Date.parse(row.created_at!)) / 86_400_000;
  return OLDER * (1 - 0.5 ** (days / HALF_LIFE_DAYS)) + (row.space_id === p.spaceId ? 0 : ELSEWHERE);
}

/** Passive recall keeps its original row order (including tie order), and hydrates questions in bounded batches. */
export async function scanMemoryVectors(db: Db, job: Extract<ReadJob, { op: "memory-vectors" }>): Promise<MemoryVectorHit[]> {
  const { vector: q, sql, params, threshold, limit, exclude, passiveAt, prefer } = job;
  const scored: MemoryVectorHit[] = [];
  type Row = { id: string; embedding: Uint8Array | null; space_id?: string; created_at?: string };
  const iterator = iterate<Row>(db, sql, ...params);
  let batch: Row[] = [];
  const flush = async () => {
    const asks = await all<{ target_id: string; ask: string; embedding: Uint8Array }>(db,
      "select target_id,ask,embedding from ask_vectors where target_type='memory' and target_id in (select value from json_each(?)) and embedding is not null", JSON.stringify(batch.map(r => r.id)));
    const byId = new Map<string, { score: number; matchedAsk: string }>();
    for (const r of asks) {
      const score = memoryScore(r.embedding, q);
      if (!byId.has(r.target_id) || byId.get(r.target_id)!.score < score) byId.set(r.target_id, { score, matchedAsk: r.ask });
    }
    for (const r of batch) {
      const own = memoryScore(r.embedding, q), ask = byId.get(r.id);
      const hit = ask && ask.score > own ? { id: r.id, ...ask } : { id: r.id, score: own };
      if (prefer) hit.score -= farther(r, prefer);
      if (hit.score >= threshold) scored.push(hit);
    }
    batch = [];
  };
  for await (const row of iterator) {
    if (exclude?.has(row.id)) continue;
    batch.push(row);
    if (batch.length === 256) await flush();
  }
  if (batch.length) await flush();
  scored.sort((a, b) => b.score - a.score);
  if (!passiveAt) return scored.slice(0, limit);
  // Filter before cutting the vector pool, including when the pool goes on to reranking.
  const hits: MemoryVectorHit[] = [];
  const size = Math.max(64, limit);
  for (let i = 0; i < scored.length && hits.length < limit; i += size) {
    const candidates = scored.slice(i, i + size);
    const idle = new Set((await idleMemories(db, candidates, passiveAt)).map(r => r.id));
    hits.push(...candidates.filter(r => !idle.has(r.id)));
  }
  return hits.slice(0, limit);
}

/**
 * idleMemories off the main thread: it reads every recall of ninety days for each candidate, and held the
 * service for minutes when they were not in memory.
 */
export async function idleMemoriesAside(app: App, candidates: { id: string }[] | null, asOf: string, budgetMs?: number): Promise<IdleMemory[]> {
  if (candidates && !candidates.length) return [];
  return backgroundRows<IdleMemory>(app, "idle-memories", IDLE_SQL, idleParams(candidates, asOf), budgetMs);
}
