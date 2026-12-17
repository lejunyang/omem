import type { SQLInputValue } from "node:sqlite";
import type { App } from "../../../core/app.ts";
import { all, type Db, iterate } from "../../../core/db.ts";
import { readProcess } from "../read-process.ts";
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
export function scanAskVectors(db: Db, q: Float32Array, opts: AskVectorOptions): AskVectorHit[] {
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
  for (const row of rows) {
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

/** Passive recall keeps its original row order (including tie order), and hydrates questions in bounded batches. */
export function scanMemoryVectors(db: Db, q: Float32Array, sql: string, params: SQLInputValue[], threshold: number, limit: number): MemoryVectorHit[] {
  const scored: MemoryVectorHit[] = [];
  const iterator = iterate(db, sql, ...params);
  let batch: { id: string; embedding: Uint8Array | null }[] = [];
  const flush = () => {
    const asks = all<{ target_id: string; ask: string; embedding: Uint8Array }>(db,
      "select target_id,ask,embedding from ask_vectors where target_type='memory' and target_id in (select value from json_each(?)) and embedding is not null", JSON.stringify(batch.map(r => r.id)));
    const byId = new Map<string, { score: number; matchedAsk: string }>();
    for (const r of asks) {
      const score = memoryScore(r.embedding, q);
      if (!byId.has(r.target_id) || byId.get(r.target_id)!.score < score) byId.set(r.target_id, { score, matchedAsk: r.ask });
    }
    for (const r of batch) {
      const own = memoryScore(r.embedding, q), ask = byId.get(r.id);
      const hit = ask && ask.score > own ? { id: r.id, ...ask } : { id: r.id, score: own };
      if (hit.score >= threshold) scored.push(hit);
    }
    batch = [];
  };
  for (const row of iterator) {
    batch.push(row as { id: string; embedding: Uint8Array | null });
    if (batch.length === 256) flush();
  }
  if (batch.length) flush();
  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}
