import type { App } from "../../../core/app.ts";
import { type Db, iterate } from "../../../core/db.ts";
import { readProcess } from "../read-process.ts";
import { storedScore } from "./vector-codec.ts";

/** 一份材料里离问题最近的一片；还没有向量的给第一片。 */
export type NearPassage = { sourceId: string; chunkId: number };

/** 在读进程里。 */
export async function scanPassages(db: Db, q: Float32Array, sources: readonly string[]): Promise<NearPassage[]> {
  const best = new Map<string, { chunkId: number; score: number }>();
  for await (const c of iterate<{ id: number; source_id: string; embedding: Uint8Array | null }>(db,
    "select id, source_id, embedding from chunks where source_id in (select value from json_each(?)) order by source_id, ord", JSON.stringify(sources))) {
    const score = storedScore(q, c.embedding), had = best.get(c.source_id);
    if (!had || score > had.score) best.set(c.source_id, { chunkId: c.id, score });
  }
  return [...best].map(([sourceId, { chunkId }]) => ({ sourceId, chunkId }));
}

/** 几份材料，很快就好：不去扫向量的那个进程里排队。 */
export const nearPassages = (app: App, vector: Float32Array, sources: readonly string[]) =>
  readProcess(app).request<NearPassage[]>({ op: "near-passages", vector, sources });
