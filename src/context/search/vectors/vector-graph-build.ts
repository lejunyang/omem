import { closeSync, openSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { availableParallelism } from "node:os";
import type { Db } from "../../../core/db.ts";
import { all, one } from "../../../core/db.ts";
import { dimsOf, unpackInto } from "./vector-codec.ts";
import { GRAPH_HEADER, GRAPH_MAGIC, codesBytes, graphFiles, graphLib, newGraphIndex, pointerFile, type GraphPointer } from "./vector-graph.ts";
import { logEnd, modelHash, modelOf } from "./vectors.ts";

const PAGE = 4000;
/** Rows handed to the graph at once (it spreads one batch over its threads). */
const BATCH = 50_000;

/** Threads for a build: half the machine, at most eight, so searching and the service keep theirs. */
export const buildThreads = () => Math.max(1, Math.min(8, Math.floor(availableParallelism() / 2)));

/**
 * Write a new generation of one space's graph (search/vector-graph.ts) from what the database holds
 * now. The rows file reflects the log up to where reading started: whatever changes meanwhile is
 * replayed on top by whoever opens it. Runs in its own process (vector-graph-worker.ts) so the graph's memory, about
 * the size of the rows while building, goes back to the system when it is done.
 */
export async function buildGraph(db: Db, space: string, dir: string, key: string, gen: number, threads = buildThreads()): Promise<GraphPointer | null> {
  const l = graphLib();
  if (!l) return null;
  const model = await modelOf(db);
  const seq = await logEnd(db);
  const files = graphFiles(dir, key, gen);
  const tmpRows = files.rows + ".tmp", tmpHnsw = files.hnsw + ".tmp";
  const first = await one<{ embedding: Uint8Array }>(db, "select embedding from chunks where space_id = ? and embedding is not null order by id limit 1", space);
  if (!first) return null;
  const dims = dimsOf(first.embedding);
  const index = newGraphIndex(l, dims);
  const ids: number[] = [];
  const scales: number[] = [];
  const fd = openSync(tmpRows, "w");
  try {
    let n = 0, cursor = 0, at = GRAPH_HEADER;
    let batch = new Int8Array(BATCH * dims), inBatch = 0;
    const flush = () => {
      if (!inBatch) return;
      const keys = new BigUint64Array(inBatch);
      for (let i = 0; i < inBatch; i++) keys[i] = BigInt(n - inBatch + i);
      const codes = batch.subarray(0, inBatch * dims);
      at += writeSync(fd, codes, 0, codes.byteLength, at);
      index.add(keys, codes, threads);
      inBatch = 0;
    };
    for (;;) {
      const rows = await all<{ id: number; embedding: Uint8Array }>(db, "select id, embedding from chunks where space_id = ? and embedding is not null and id > ? order by id limit ?", space, cursor, PAGE);
      if (!rows.length) break;
      for (const r of rows) {
        cursor = r.id;
        if (dimsOf(r.embedding) !== dims) continue;
        scales.push(unpackInto(r.embedding, batch, inBatch * dims));
        ids.push(r.id);
        inBatch++; n++;
        if (inBatch === BATCH) flush();
      }
    }
    flush();
    const pad = codesBytes(n, dims) - n * dims;
    if (pad) at += writeSync(fd, new Uint8Array(pad), 0, pad, at);
    const idBytes = new Uint8Array(Int32Array.from(ids).buffer);
    at += writeSync(fd, idBytes, 0, idBytes.byteLength, at);
    const scaleBytes = new Uint8Array(Float32Array.from(scales).buffer);
    at += writeSync(fd, scaleBytes, 0, scaleBytes.byteLength, at);
    const head = Buffer.alloc(GRAPH_HEADER);
    head.writeUInt32LE(GRAPH_MAGIC, 0);
    head.writeUInt32LE(dims, 4);
    head.writeUInt32LE(n, 8);
    head.writeDoubleLE(seq, 16);
    modelHash(model).copy(head, 24);
    writeSync(fd, head, 0, GRAPH_HEADER, 0);
    closeSync(fd);
    index.save(tmpHnsw);
    renameSync(tmpRows, files.rows);
    renameSync(tmpHnsw, files.hnsw);
    const pointer: GraphPointer = { gen, seq, model: modelHash(model).toString("hex"), n, dims };
    const tmpPointer = `${pointerFile(dir, key)}.${process.pid}.tmp`;
    writeFileSync(tmpPointer, JSON.stringify(pointer));
    renameSync(tmpPointer, pointerFile(dir, key));
    return pointer;
  } catch (e) {
    try { closeSync(fd); } catch { /* closed */ }
    rmSync(tmpRows, { force: true });
    rmSync(tmpHnsw, { force: true });
    throw e;
  }
}
