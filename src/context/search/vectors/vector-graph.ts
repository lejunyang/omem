import { createRequire } from "node:module";
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * Approximate search for large spaces (search/vectors.ts): an HNSW graph (usearch) over one space's
 * int8 rows, kept on disk and memory-mapped, so neither the rows nor the graph sit in the search
 * process's heap. The graph only proposes candidates; their rows are read back from the rows file
 * and scored exactly as the in-memory matrices score theirs, so scores from both kinds of space
 * compare and the top of each list is the one exact scanning would give whenever the graph found it.
 *
 * Files of one space, in the snapshot directory (`<h>` is the space's file key):
 *   `<h>.g<gen>.rows`  header, then the int8 codes in chunk-id order, then the ids, then the scales;
 *   `<h>.g<gen>.hnsw`  the graph, its keys being row numbers in the rows file;
 *   `<h>.graph.json`   which generation is current, written last.
 * A build (search/vector-graph-build.ts, its own process) writes a new generation; the old one is
 * removed once the new one is in use.
 *
 * usearch is an optional dependency with prebuilt binaries; without it every space is scanned in
 * memory as before.
 */

export const GRAPH_MAGIC = 0x31474d4f; // "OMG1"
export const GRAPH_HEADER = 32;
/** Graph shape, measured on a million 1024-dim rows of real material with real questions:
 *  connectivity 32 and 512 candidates looked at found 96% of the exact top 60 in about 5 ms. */
export const GRAPH_CONNECTIVITY = 32;
export const GRAPH_EXPANSION_ADD = 256;
export const GRAPH_EXPANSION_SEARCH = 512;
/** Candidates the graph is asked for before rescoring (at least). */
export const GRAPH_CANDIDATES = 200;

export type GraphMatches = { keys: BigUint64Array; distances: Float32Array };
export interface GraphIndex {
  add(keys: BigUint64Array, vectors: Int8Array, threads?: number): void;
  search(vector: Float32Array, k: number, threads: number): GraphMatches;
  save(path: string): void;
  view(path: string): void;
  size(): number;
}
type GraphLib = {
  Index: new (config: { dimensions: number; metric: unknown; quantization: unknown; connectivity: number; expansion_add?: number; expansion_search?: number }) => GraphIndex;
  MetricKind: { Cos: unknown };
  ScalarKind: { I8: unknown };
};

let lib: GraphLib | null | undefined;
/** usearch, or null when it is not installed or will not load here. Its ESM entry cannot find its
 *  binary inside pnpm's layout; the CommonJS one can. */
export function graphLib(): GraphLib | null {
  if (lib !== undefined) return lib;
  try {
    lib = createRequire(import.meta.url)("usearch") as GraphLib;
  } catch (e) {
    lib = null;
    console.warn(`[omem] 向量图索引不可用，大空间继续逐条比对：${(e as Error).message.split("\n")[0]}`);
  }
  return lib;
}

export function newGraphIndex(l: GraphLib, dims: number) {
  return new l.Index({ dimensions: dims, metric: l.MetricKind.Cos, quantization: l.ScalarKind.I8, connectivity: GRAPH_CONNECTIVITY, expansion_add: GRAPH_EXPANSION_ADD, expansion_search: GRAPH_EXPANSION_SEARCH });
}

/** Bytes of codes, padded so the ids after them stay four-byte aligned. */
export const codesBytes = (n: number, dims: number) => Math.ceil((n * dims) / 4) * 4;
export const rowsFileSize = (n: number, dims: number) => GRAPH_HEADER + codesBytes(n, dims) + n * 8;

export type GraphPointer = { gen: number; seq: number; model: string; n: number; dims: number };
export const graphFiles = (dir: string, key: string, gen: number) => ({
  rows: join(dir, `${key}.g${gen}.rows`),
  hnsw: join(dir, `${key}.g${gen}.hnsw`),
});
export const pointerFile = (dir: string, key: string) => join(dir, `${key}.graph.json`);
export const buildingFile = (dir: string, key: string) => join(dir, `${key}.graph.building`);

export function readPointer(dir: string, key: string): GraphPointer | null {
  try {
    const p = JSON.parse(readFileSync(pointerFile(dir, key), "utf8")) as GraphPointer;
    return Number.isFinite(p.gen) && Number.isFinite(p.seq) && typeof p.model === "string" ? p : null;
  } catch { return null; }
}

/** One opened generation: ids and scales in memory (eight bytes a row), codes and graph on disk. */
export class GraphRows {
  readonly n: number;
  readonly dims: number;
  readonly seq: number;
  readonly gen: number;
  readonly ids: Int32Array;
  readonly scales: Float32Array;
  private fd: number;
  private index: GraphIndex;
  private read = new Int8Array(0);

  private constructor(fd: number, index: GraphIndex, head: { n: number; dims: number; seq: number; gen: number }, ids: Int32Array, scales: Float32Array) {
    this.fd = fd;
    this.index = index;
    this.n = head.n;
    this.dims = head.dims;
    this.seq = head.seq;
    this.gen = head.gen;
    this.ids = ids;
    this.scales = scales;
  }

  /** The current generation of a space if its files are whole and belong to this model. */
  static open(dir: string, key: string, model: Buffer): GraphRows | null {
    const l = graphLib();
    const p = readPointer(dir, key);
    if (!l || !p || p.model !== model.toString("hex")) return null;
    const files = graphFiles(dir, key, p.gen);
    let fd = -1;
    try {
      fd = openSync(files.rows, "r");
      const head = Buffer.alloc(GRAPH_HEADER);
      readSync(fd, head, 0, GRAPH_HEADER, 0);
      const dims = head.readUInt32LE(4), n = head.readUInt32LE(8), seq = head.readDoubleLE(16);
      if (head.readUInt32LE(0) !== GRAPH_MAGIC || !dims || n !== p.n || dims !== p.dims || seq !== p.seq || !head.subarray(24, 32).equals(model)) throw new Error("header");
      const tail = Buffer.alloc(n * 8);
      if (readSync(fd, tail, 0, tail.byteLength, GRAPH_HEADER + codesBytes(n, dims)) !== tail.byteLength) throw new Error("short");
      const ids = new Int32Array(tail.buffer, tail.byteOffset, n);
      const scales = new Float32Array(tail.buffer, tail.byteOffset + n * 4, n);
      const index = newGraphIndex(l, dims);
      index.view(files.hnsw);
      if (index.size() !== n) throw new Error("size");
      return new GraphRows(fd, index, { n, dims, seq, gen: p.gen }, ids, scales);
    } catch {
      if (fd >= 0) closeSync(fd);
      return null;
    }
  }

  /** Row of a chunk id (rows are in id order), or -1. */
  rowOf(id: number) {
    let lo = 0, hi = this.n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const v = this.ids[mid];
      if (v === id) return mid;
      if (v < id) lo = mid + 1; else hi = mid - 1;
    }
    return -1;
  }

  /** The codes of the rows `from` to `to`, read from the file into a buffer that the next call reuses. */
  codes(from: number, to = from + 1) {
    const { dims } = this, bytes = (to - from) * dims;
    if (this.read.length < bytes) this.read = new Int8Array(bytes);
    readSync(this.fd, this.read, 0, bytes, GRAPH_HEADER + from * dims);
    return this.read;
  }

  /** Rows the graph proposes for a query, nearest first. */
  candidates(q: Float32Array, k: number) {
    const r = this.index.search(q, Math.min(k, this.n), 1);
    const out: number[] = [];
    for (let i = 0; i < r.keys.length; i++) out.push(Number(r.keys[i]));
    return out;
  }

  close() {
    try { closeSync(this.fd); } catch { /* closed */ }
  }
}

/**
 * Remove a space's generations other than `keep`, and the temporaries of builds that are not
 * running any more. A file still mapped elsewhere may refuse (Windows); the next call retries.
 */
export function removeOtherGenerations(dir: string, key: string, keep: number | null) {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  const own = new RegExp(`^${key}\\.g(\\d+)\\.(rows|hnsw)(\\.tmp)?$`);
  const building = buildRunning(dir, key);
  for (const name of names) {
    const m = own.exec(name);
    // A running build's files are newer than the one in use (generations are build start times).
    if (!m || Number(m[1]) === keep || (building && (keep === null || Number(m[1]) > keep))) continue;
    try { rmSync(join(dir, name), { force: true }); } catch { /* in use */ }
  }
}

/** Whether another process is building this space now (its pid in the marker is alive). */
export function buildRunning(dir: string, key: string) {
  const f = buildingFile(dir, key);
  if (!existsSync(f)) return false;
  const pid = Number(readFileSync(f, "utf8").trim());
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
