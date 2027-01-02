import { type SkipRule, skips } from "../context-off.ts";
import type { App } from "../../../core/app.ts";
import type { Db } from "../../../core/db.ts";
import { all, dbBackend, iterate, one, run } from "../../../core/db.ts";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Nearness } from "./dot.ts";
import { type Drops, Materials, materialsById } from "./materials.ts";
import { dimsOf, unpackInto } from "./vector-codec.ts";
import { GRAPH_CANDIDATES, GraphRows, buildRunning, removeOtherGenerations } from "./vector-graph.ts";

/** Read-only search processes drop their matrices when the host clears them (model change). */
export const vectorChanges = new EventEmitter();
vectorChanges.setMaxListeners(0);
export type VectorChange = { op: "clear" };

/**
 * Where chunk vectors are searched. The default keeps one int8-quantized matrix per space in
 * memory (a quarter of float32), in the search process (read-process.ts), never on the main thread.
 *
 * Staying current: triggers on `chunks` append to `vector_log` (core/db.ts) whenever a vector
 * appears, changes, moves to another space or goes away, whoever wrote it (the host, the
 * directory-import process). Before each search the index reads the log from where it left off,
 * drops those ids from loaded spaces and reads back the ones that still have a vector. Nothing
 * is reloaded wholesale because chunks changed.
 *
 * Loading: a space is read in pages that yield. A large space also gets a snapshot file
 * (`<home>/cache/vectors`, the quantized matrix as is) written after loading, valid for the
 * embedding model it was made with and the log position it was taken at; the next process reads
 * the file and replays the log since then. A million 1024-dim vectors took 20+ seconds to read
 * from SQLite (4 GB of float32 blobs) every time the search process had been idle and exited.
 *
 * Small spaces are scanned exactly (dot.ts): a million rows take about a quarter of a second. A space with
 * at least `graph.min` rows instead gets a graph (search/vector-graph.ts), built in its own process
 * while the space is still scanned in memory; once it is there the space's rows leave memory, the
 * graph proposes candidates and they are scored the same way. Changes since the graph was built are
 * replayed from the log: changed and removed rows are masked, current rows sit in a small in-memory
 * matrix next to it, and past a share of the space a new generation is built in the background.
 *
 * For the searches that leave some passages out, a space also keeps whose each passage is (materials.ts), followed
 * from the same log.
 */
export interface VectorIndex {
  /** Bring loaded spaces up to date and load these spaces (all when omitted) without blocking. */
  prepare(app: App, spaces?: string[]): Promise<void>;
  /** Kept for engines without the log; the in-memory index reads chunk changes from `vector_log`. */
  add(app: App, rows: { id: number; spaceId: string; vec: Float32Array }[]): void;
  forget(ids: number[]): void;
  /**
   * Loaded spaces only; call `prepare` first. `entryOriginals`: sources a share entry lets this search
   * read (search.ts), whose chunks compete for the same `limit` even when their space is not searched;
   * nothing else of that space does. `skip`: what is left out before it takes a place (search/context-off.ts).
   * That may go by what a material was a while ago: the caller checks again what it gets.
   */
  search(app: App, q: Float32Array, spaces: string[] | undefined, limit: number, entryOriginals?: readonly string[], skip?: readonly SkipRule[]): { chunkId: number; score: number }[] | Promise<{ chunkId: number; score: number }[]>;
  clear(): void;
  evict(spaceIds: string[]): void;
  stats(): { spaces: number; vectors: number; bytes: number };
}

/** Rows of one space; a space is one or more segments (a snapshot is read as one, additions go to a small one after it). */
type Seg = { n: number; ids: Int32Array; codes: Int8Array; scales: Float32Array };
type SpaceMatrix = { dims: number; segs: Seg[] };
const count = (m: SpaceMatrix) => m.segs.reduce((a, g) => a + g.n, 0);
/** A space searched through its graph: rows of the graph's generation that changed since (masked), and their current form. */
type GraphSpace = { graph: GraphRows; masked: Set<number>; delta: SpaceMatrix | null };
type Entry = SpaceMatrix | GraphSpace | null;
const isGraph = (e: Entry | undefined): e is GraphSpace => !!e && "graph" in e;
const entryCount = (e: Entry) => (!e ? 0 : isGraph(e) ? e.graph.n - e.masked.size + (e.delta ? count(e.delta) : 0) : count(e));
/** Changes to a graph space past which a new generation is built. */
const GRAPH_REBUILD = (n: number) => Math.max(5000, Math.floor(n * 0.05));
/** After a build fails, the same space is not tried again for this long. */
const GRAPH_RETRY_MS = 3_600_000;
/** Graph options: the smallest space that gets one, and how a generation is built (its own process in the search process). */
export type GraphOptions = { min: number; build: (space: string, key: string, gen: number) => Promise<boolean> };

/** The best `limit` scores, kept sorted (limit is tens, rows are many). */
class Top {
  readonly items: { chunkId: number; score: number }[] = [];
  floor = -Infinity;
  private limit: number;
  constructor(limit: number) { this.limit = limit; }
  push(chunkId: number, score: number) {
    const top = this.items;
    let j = top.length;
    while (j > 0 && top[j - 1].score < score) j--;
    top.splice(j, 0, { chunkId, score });
    if (top.length > this.limit) top.pop();
    if (top.length >= this.limit) this.floor = top[top.length - 1].score;
  }
}

const PAGE = 4000;
/** Rows scored at once (dot.ts), and read at once from a graph's file. */
const TOGETHER = 64;
/** Changes to one space past which reading it again is cheaper than patching it. */
const PATCH_MAX = (n: number) => Math.max(5000, Math.floor(n * 0.2));
const LOG_PAGE = 20_000;
const MAGIC = 0x31564d4f; // "OMV1"
const HEADER = 32;


const yieldLoop = () => new Promise<void>((ok) => setImmediate(ok));
export const modelOf = async (db: Db) => (await one<{ value: string }>(db, "select value from kv where key = 'embedding_model'"))?.value ?? "";
export const logEnd = async (db: Db) => (await one<{ s: number | null }>(db, "select max(seq) s from vector_log"))?.s ?? 0;
const logFloor = async (db: Db) => Number((await one<{ value: string }>(db, "select value from kv where key = 'vector_log_floor'"))?.value ?? 0) || 0;
export const modelHash = (model: string) => createHash("sha256").update(model).digest().subarray(0, 8);

let tmpSeq = 0;

export class MemoryIndex implements VectorIndex {
  private spaces = new Map<string, Entry>();
  /** Whose the passages of a loaded space are, for the searches that leave some out. */
  private materials = new Map<string, Materials>();
  /** Log position the loaded spaces reflect; -1 before the first look. */
  private seq = -1;
  private model: string | null = null;
  private db: Db | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private snapshotDir: string | null;
  private snapshotMin: number;
  /** Spaces whose snapshot should be (re)written once the current search is answered. */
  private dirty = new Set<string>();
  private graphOpts: GraphOptions | null;
  /** Spaces waiting for a graph build, the one being built, and those built (opened at the next prepare). */
  private graphQueue: string[] = [];
  private graphBuilding: string | null = null;
  private graphBuilt = new Set<string>();
  /** Spaces another process is building; looked at again at each prepare. */
  private graphElsewhere = new Set<string>();
  private graphFailed = new Map<string, number>();
  /** Snapshot activity, for tests and diag. */
  readonly counters = { snapshotReads: 0, snapshotWrites: 0, fullLoads: 0, patched: 0, graphOpens: 0, graphBuilds: 0 };

  constructor(opts: { snapshotDir?: string; snapshotMin?: number; graph?: GraphOptions } = {}) {
    this.snapshotDir = opts.snapshotDir ?? null;
    this.snapshotMin = opts.snapshotMin ?? 20_000;
    this.graphOpts = opts.graph && this.snapshotDir ? opts.graph : null;
  }

  /** Resolves once no graph build is queued or running (tests). */
  async graphsIdle() {
    while (this.graphBuilding || this.graphQueue.length) await new Promise((ok) => setTimeout(ok, 20));
  }

  prepare(app: App, spaces?: string[]) {
    const next = this.chain.then(() => this.doPrepare(app.db, spaces));
    this.chain = next.then(() => this.writeSnapshots(app.db), () => {}).catch(() => {});
    return next;
  }

  private async doPrepare(db: Db, spaces?: string[]) {
    if (this.db !== db) this.reset(db);
    await this.catchUp(db);
    await this.openBuiltGraphs(db);
    const ids = spaces ?? (await all<{ id: string }>(db, "select id from spaces")).map((r) => r.id);
    for (const sp of ids) {
      if (!this.spaces.has(sp)) await this.load(db, sp);
      // Empty and already-loaded spaces still give IPC and cancellation a turn.
      await yieldLoop();
    }
  }

  private reset(db: Db | null) {
    for (const e of this.spaces.values()) if (isGraph(e)) e.graph.close();
    this.graphQueue = [];
    this.graphBuilt.clear();
    this.graphElsewhere.clear();
    this.spaces.clear();
    this.materials.clear();
    this.dirty.clear();
    this.seq = -1;
    this.model = null;
    this.db = db;
  }

  /** Apply the log since the last look to the loaded spaces. */
  private async catchUp(db: Db) {
    const model = await modelOf(db);
    if (this.seq < 0 || model !== this.model) {
      // First look, or the model changed (every vector was cleared and is being made again).
      for (const e of this.spaces.values()) if (isGraph(e)) e.graph.close();
      this.spaces.clear();
      this.materials.clear();
      this.model = model;
      this.seq = await logEnd(db);
      return;
    }
    const changed = new Map<string, Set<number>>();
    for (;;) {
      const rows = await all<{ seq: number; space_id: string; chunk_id: number }>(db, "select seq, space_id, chunk_id from vector_log where seq > ? order by seq limit ?", this.seq, LOG_PAGE);
      if (!rows.length) break;
      for (const r of rows) {
        if (!this.spaces.has(r.space_id)) { this.materials.delete(r.space_id); continue; }
        let set = changed.get(r.space_id);
        if (!set) changed.set(r.space_id, (set = new Set()));
        set.add(r.chunk_id);
      }
      this.seq = rows[rows.length - 1].seq;
      if (rows.length < LOG_PAGE) break;
    }
    for (const [sp, ids] of changed) {
      await this.patch(db, sp, ids);
      if (!this.spaces.has(sp) || !await this.materials.get(sp)?.follow(db, ids)) this.materials.delete(sp);
    }
  }

  /** Drop these ids from a loaded space and read back the ones that still have a vector there. */
  private async patch(db: Db, sp: string, ids: Set<number>) {
    const m = this.spaces.get(sp);
    if (m === undefined) return;
    if (isGraph(m)) return this.patchGraph(db, sp, m, ids);
    if (m && ids.size > PATCH_MAX(count(m))) {
      this.spaces.delete(sp);
      return;
    }
    const target = await readInto(db, sp, ids, m);
    // Cleared or given another library while it was read.
    if (this.db !== db) return;
    if (target !== m) this.spaces.set(sp, target);
    this.counters.patched += ids.size;
    if (!target) return;
    // It now reflects the log at least up to here (replaying later changes again changes nothing).
    snapshotSeq.set(target, Math.max(snapshotSeq.get(target) ?? 0, this.seq));
    if (count(target) >= this.snapshotMin && ids.size > Math.max(1000, count(target) * 0.05)) this.dirty.add(sp);
  }

  /** Mask the graph's rows of these ids and keep their current form beside it. */
  private async patchGraph(db: Db, sp: string, e: GraphSpace, ids: Set<number>) {
    e.delta = await readInto(db, sp, ids, e.delta);
    for (const id of ids) {
      const row = e.graph.rowOf(id);
      if (row >= 0) e.masked.add(row);
    }
    this.counters.patched += ids.size;
    if (e.masked.size + (e.delta ? count(e.delta) : 0) > GRAPH_REBUILD(e.graph.n)) this.wantGraph(sp);
  }

  /** The space's current graph generation, brought up to date, if it is whole and agrees with the database. */
  private async openGraph(db: Db, sp: string): Promise<GraphSpace | null> {
    if (!this.graphOpts) return null;
    const key = fileKey(sp);
    const graph = GraphRows.open(this.snapshotDir!, key, modelHash(this.model ?? await modelOf(db)));
    if (!graph) return null;
    // Older than the log reaches back: changes in between are unknown.
    if (graph.seq < await logFloor(db)) { graph.close(); return null; }
    const e: GraphSpace = { graph, masked: new Set(), delta: null };
    const ids = new Set((await all<{ chunk_id: number }>(db, "select chunk_id from vector_log where space_id = ? and seq > ?", sp, graph.seq)).map((r) => r.chunk_id));
    if (ids.size) await this.patchGraph(db, sp, e, ids);
    const total = (await one<{ n: number }>(db, "select count(*) n from chunks where space_id = ? and embedding is not null", sp))?.n ?? 0;
    if (entryCount(e) !== total || !await graphSampleMatches(db, sp, e)) { graph.close(); return null; }
    this.counters.graphOpens++;
    removeOtherGenerations(this.snapshotDir!, key, graph.gen);
    // Its rows now live in the graph's own file.
    void rm(this.snapshotFile(sp), { force: true }).catch(() => {});
    return e;
  }

  /** Swap in graphs built since the last prepare, for spaces that are loaded. */
  private async openBuiltGraphs(db: Db) {
    for (const sp of this.graphElsewhere) {
      if (buildRunning(this.snapshotDir!, fileKey(sp))) continue;
      this.graphElsewhere.delete(sp);
      this.graphBuilt.add(sp);
    }
    for (const sp of this.graphBuilt) {
      const old = this.spaces.get(sp);
      if (old === undefined) continue;
      const next = await this.openGraph(db, sp);
      if (!next) continue;
      if (isGraph(old)) old.graph.close();
      this.spaces.set(sp, next);
      this.dirty.delete(sp);
    }
    this.graphBuilt.clear();
  }

  /** Queue a graph build for a space (one at a time). */
  private wantGraph(sp: string) {
    if (!this.graphOpts || this.graphBuilding === sp || this.graphQueue.includes(sp) || this.graphElsewhere.has(sp)) return;
    if (Date.now() - (this.graphFailed.get(sp) ?? 0) < GRAPH_RETRY_MS) return;
    this.graphQueue.push(sp);
    this.nextGraph();
  }

  private nextGraph(): void {
    if (!this.graphOpts || this.graphBuilding) return;
    const sp = this.graphQueue.shift();
    if (sp === undefined) return;
    const key = fileKey(sp);
    if (buildRunning(this.snapshotDir!, key)) {
      this.graphElsewhere.add(sp);
      return this.nextGraph();
    }
    this.graphBuilding = sp;
    const db = this.db;
    void mkdir(this.snapshotDir!, { recursive: true })
      .then(() => this.graphOpts!.build(sp, key, Date.now()))
      .then((ok) => {
        if (this.db !== db) return;
        if (ok) { this.graphBuilt.add(sp); this.counters.graphBuilds++; } else this.graphFailed.set(sp, Date.now());
      }, (e) => {
        this.graphFailed.set(sp, Date.now());
        console.warn(`[omem] 向量图索引构建失败（${sp}）：${(e as Error).message}`);
      })
      .finally(() => { this.graphBuilding = null; this.nextGraph(); });
  }

  private async load(db: Db, sp: string) {
    if (this.graphOpts) {
      const total = (await one<{ n: number }>(db, "select count(*) n from chunks where space_id = ? and embedding is not null", sp))?.n ?? 0;
      if (total >= this.graphOpts.min) {
        const g = await this.openGraph(db, sp);
        if (g) {
          this.spaces.set(sp, g);
          return;
        }
        // Scanned in memory until its graph is there.
        this.wantGraph(sp);
      }
    }
    // Position first: whatever changes while the pages are read is replayed by the next catch-up.
    const base = await logEnd(db);
    const snap = await this.readSnapshot(db, sp);
    if (snap) {
      this.spaces.set(sp, snap.m);
      const ids = new Set((await all<{ chunk_id: number }>(db, "select chunk_id from vector_log where space_id = ? and seq > ?", sp, snap.seq)).map((r) => r.chunk_id));
      if (ids.size) await this.patch(db, sp, ids);
      // The snapshot trusts the log; a count that disagrees, or sampled rows that differ from the
      // database (a data directory whose database was replaced), mean it is not this library's.
      const total = (await one<{ n: number }>(db, "select count(*) n from chunks where space_id = ? and embedding is not null", sp))?.n ?? 0;
      const now = this.spaces.get(sp);
      if (now !== undefined && !isGraph(now) && (now ? count(now) : 0) === total && (!now || await sampleMatches(db, sp, now))) return;
      this.spaces.delete(sp);
    }
    this.counters.fullLoads++;
    const total = (await one<{ n: number }>(db, "select count(*) n from chunks where space_id = ? and embedding is not null", sp))?.n ?? 0;
    let m: SpaceMatrix | null = null;
    let cursor = 0;
    for (;;) {
      const rows = await all<{ id: number; embedding: Uint8Array }>(db, "select id, embedding from chunks where space_id = ? and embedding is not null and id > ? order by id limit ?", sp, cursor, PAGE);
      if (!rows.length) break;
      m ??= alloc(dimsOf(rows[0].embedding), Math.max(total, rows.length) + 64);
      for (const r of rows) push(m, r.id, r.embedding);
      cursor = rows[rows.length - 1].id;
      await yieldLoop();
    }
    // Cleared or reset meanwhile (model change): the next search loads it afresh.
    if (this.db !== db) return;
    this.spaces.set(sp, m);
    if (m && count(m) >= this.snapshotMin) {
      this.dirty.add(sp);
      snapshotSeq.set(m, base);
    }
  }

  private snapshotFile(sp: string) {
    return join(this.snapshotDir!, fileKey(sp) + ".vec");
  }

  private async readSnapshot(db: Db, sp: string): Promise<{ m: SpaceMatrix; seq: number } | null> {
    if (!this.snapshotDir) return null;
    const file = this.snapshotFile(sp);
    let buf: Uint8Array;
    try { buf = await readFile(file); } catch { return null; }
    const bad = async () => { await rm(file, { force: true }).catch(() => {}); return null; };
    if (buf.byteOffset % 4 !== 0) buf = new Uint8Array(buf);
    if (buf.byteLength < HEADER) return bad();
    const head = new DataView(buf.buffer, buf.byteOffset, HEADER);
    const dims = head.getUint32(4, true);
    const n = head.getUint32(8, true);
    const seq = head.getFloat64(16, true);
    if (head.getUint32(0, true) !== MAGIC || !dims || buf.byteLength !== HEADER + n * 8 + n * dims) return bad();
    if (!Buffer.from(buf.buffer, buf.byteOffset + 24, 8).equals(modelHash(this.model ?? await modelOf(db)))) return bad();
    // Older than the log reaches back: changes in between are unknown.
    if (seq < await logFloor(db)) return bad();
    const at = buf.byteOffset;
    const m: SpaceMatrix = {
      dims,
      segs: [{
        n,
        ids: new Int32Array(buf.buffer, at + HEADER, n),
        scales: new Float32Array(buf.buffer, at + HEADER + n * 4, n),
        codes: new Int8Array(buf.buffer, at + HEADER + n * 8, n * dims),
      }],
    };
    this.counters.snapshotReads++;
    snapshotSeq.set(m, seq);
    return { m, seq };
  }

  /** After a search is answered: write the spaces that were read in full or changed a lot. */
  private async writeSnapshots(db: Db) {
    if (!this.snapshotDir || !this.dirty.size) return;
    const list = [...this.dirty];
    this.dirty.clear();
    for (const sp of list) {
      const m = this.spaces.get(sp);
      if (!m || isGraph(m) || this.db !== db) continue;
      // A space read in full reflects the log up to where it started reading; a patched one, up to now.
      const seq = Math.min(snapshotSeq.get(m) ?? this.seq, this.seq);
      try {
        await mkdir(this.snapshotDir, { recursive: true });
        const file = this.snapshotFile(sp);
        // Its own name per write: two indexes of one process (tests) or an overlapping write must not share it.
        const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
        const head = Buffer.alloc(HEADER);
        head.writeUInt32LE(MAGIC, 0);
        head.writeUInt32LE(m.dims, 4);
        head.writeUInt32LE(count(m), 8);
        head.writeDoubleLE(seq, 16);
        modelHash(this.model ?? "").copy(head, 24);
        const fh = await open(tmp, "w");
        try {
          // The matrix is not touched meanwhile: the next prepare waits for this write.
          const parts = [head, ...m.segs.map((g) => g.ids.subarray(0, g.n)), ...m.segs.map((g) => g.scales.subarray(0, g.n)), ...m.segs.map((g) => g.codes.subarray(0, g.n * m.dims))];
          for (const part of parts) {
            await fh.write(new Uint8Array(part.buffer, part.byteOffset, part.byteLength));
          }
        } finally { await fh.close(); }
        await rename(tmp, file);
        snapshotSeq.set(m, this.seq);
        this.counters.snapshotWrites++;
      } catch (e) {
        console.warn(`[omem] 向量快照写入失败（${sp}）：${(e as Error).message}`);
      }
    }
  }

  /** The log covers every write; nothing to do here. */
  add() {}
  forget() {}
  evict() {}

  async search(app: App, q: Float32Array, spaces: string[] | undefined, limit: number, entryOriginals?: readonly string[], skip: readonly SkipRule[] = []) {
    const ids = spaces ?? [...this.spaces.keys()];
    const top = new Top(limit);
    for (const sp of ids) {
      const drops = skip.length && this.spaces.get(sp) ? await (await this.materialsOf(app.db, sp)).drops(app.db, skip) : undefined;
      const m = this.spaces.get(sp);
      if (!m) continue;
      if (isGraph(m)) {
        searchGraph(m, q, limit, top, drops);
        if (m.delta) scan(m.delta, q, top, drops);
      } else scan(m, q, top, drops);
    }
    if (entryOriginals?.length) await scanOriginals(app.db, entryOriginals, new Set(ids), q, top, skip);
    return top.items;
  }

  private async materialsOf(db: Db, sp: string) {
    const m = this.materials.get(sp) ?? await Materials.read(db, sp);
    if (this.db === db) this.materials.set(sp, m);
    return m;
  }

  clear() {
    vectorChanges.emit("change", { op: "clear" });
    this.reset(null);
  }

  stats() {
    let vectors = 0;
    let bytes = 0;
    for (const e of this.spaces.values()) {
      if (!e) continue;
      const m = isGraph(e) ? e.delta : e;
      if (isGraph(e)) {
        vectors += e.graph.n - e.masked.size;
        bytes += e.graph.ids.byteLength + e.graph.scales.byteLength;
      }
      for (const g of m?.segs ?? []) {
        vectors += g.n;
        bytes += g.codes.byteLength + g.ids.byteLength + g.scales.byteLength;
      }
    }
    return { spaces: this.spaces.size, vectors, bytes };
  }
}

/** Log position a matrix reflects (for its snapshot). */
const snapshotSeq = new WeakMap<SpaceMatrix, number>();

/** A space's file name stem in the snapshot directory. */
const fileKey = (sp: string) => createHash("sha256").update(sp).digest("hex").slice(0, 24);

/** Rows lying one after the other, in memory or in a graph's file. */
type Rows = { n: number; ids: Int32Array; scales: Float32Array; codes: (from: number, to: number) => Int8Array };
/** Score them into `top`, but for those that are `out`. */
function score(near: Nearness, { n, ids, scales, codes }: Rows, top: Top, out?: (row: number) => boolean) {
  for (let at = 0; at < n; at += TOGETHER) {
    let from = at, to = Math.min(n, at + TOGETHER);
    if (out) {
      while (from < to && out(from)) from++;
      while (from < to && out(to - 1)) to--;
      if (from === to) continue;
    }
    const some = codes(from, to), by = scales.subarray(from, to), most = near.atMost(some, by, 0, to - from);
    for (let i = 0; i < to - from; i++) {
      if (most[i] <= top.floor || out?.(from + i)) continue;
      const exact = near.exact(some, by, i);
      if (exact > top.floor) top.push(ids[from + i], exact);
    }
  }
}

/** Score every row of a matrix into `top`. */
function scan(m: SpaceMatrix, q: Float32Array, top: Top, drops?: Drops) {
  if (m.dims !== q.length) return;
  const near = new Nearness(q);
  for (const { n, ids, scales, codes } of m.segs)
    score(near, { n, ids, scales, codes: (from, to) => codes.subarray(from * m.dims, to * m.dims) }, top, drops && ((row) => drops(ids[row])));
}

type OriginalChunk = { id: number; space_id: string; source_id: string; at: string | null; embedding: Uint8Array };

/**
 * The chunks of these sources outside the spaces already scanned, scored like a matrix row: a share
 * entry's original joins the ranking without its space being loaded or searched. One query however
 * many originals: the ids go in as one JSON array, each looked up by source (`chunks_source`), and the
 * rows are streamed, not held. PostgreSQL reads the array with json_array_elements_text, as the text
 * path does: through the translated json_each its planner scans all chunks instead.
 */
async function scanOriginals(db: Db, originals: readonly string[], scanned: Set<string>, q: Float32Array, top: Top, skip: readonly SkipRule[]) {
  const codes = new Int8Array(q.length), out = skips(skip);
  const from = new Map((skip.length ? await materialsById(db, originals) : []).map((m) => [m.id, m]));
  const ids = JSON.stringify(originals);
  const rows = dbBackend(db) === "postgres"
    ? iterate<OriginalChunk>(db, "select id, space_id, source_id, at, embedding from chunks where source_id in (select value from json_array_elements_text(cast(? as json)) as ids(value)) and embedding is not null", ids)
    : iterate<OriginalChunk>(db, "select id, space_id, source_id, at, embedding from chunks where source_id in (select value from json_each(?)) and embedding is not null", ids);
  for await (const r of rows) {
    if (scanned.has(r.space_id) || dimsOf(r.embedding) !== q.length) continue;
    const scale = unpackInto(r.embedding, codes, 0);
    let s = 0;
    for (let k = 0; k < q.length; k++) s += codes[k] * q[k];
    s *= scale;
    if (s <= top.floor) continue;
    const m = from.get(r.source_id);
    if (!m || !out(r.at ? { ...m, at: r.at } : m)) top.push(r.id, s);
  }
}

/**
 * Candidates from the graph, read back and scored like a matrix row. It proposes what is near, whatever that is, so a
 * search that leaves some out asks it for more. Of a kind there is little of it would have to propose most of the
 * space: what there is of that is read from the file and scored row by row, which takes less time and misses none.
 */
function searchGraph({ graph: g, masked }: GraphSpace, q: Float32Array, limit: number, top: Top, drops?: Drops) {
  if (g.dims !== q.length) return;
  const near = new Nearness(q), out = (row: number) => masked.has(row) || !!drops?.(g.ids[row]);
  const kept = drops ? share(g.ids, drops) : 1, k = Math.ceil((Math.max(GRAPH_CANDIDATES, limit * 2) + Math.min(masked.size, GRAPH_CANDIDATES)) / kept);
  // A candidate costs about as much as four rows of the file.
  const rows = !drops || k * 4 < g.n * kept ? g.candidates(q, k).filter((row) => !out(row)) : [];
  if (drops && rows.length < limit) return score(near, { n: g.n, ids: g.ids, scales: g.scales, codes: (from, to) => g.codes(from, to) }, top, out);
  // In file order, so neighbouring rows share pages.
  for (const row of rows.sort((a, b) => a - b)) {
    const exact = near.exact(g.codes(row, row + 1), g.scales.subarray(row, row + 1), 0);
    if (exact > top.floor) top.push(g.ids[row], exact);
  }
}

/** About how much of a space a search keeps, by a thousand of its passages. */
function share(ids: Int32Array, drops: Drops) {
  const step = Math.ceil(ids.length / 1000);
  let asked = 0, kept = 0;
  for (let i = 0; i < ids.length; i += step, asked++) if (!drops(ids[i])) kept++;
  return kept / asked;
}

/** Put these ids' current vectors in a space in the place of the ones in `m` (made when there is none yet); at once, so a search meanwhile sees either. */
async function readInto(db: Db, sp: string, ids: Set<number>, m: SpaceMatrix | null) {
  const list = [...ids], found: { id: number; embedding: Uint8Array }[] = [];
  for (let i = 0; i < list.length; i += 500) {
    const part = list.slice(i, i + 500);
    found.push(...await all<{ id: number; embedding: Uint8Array }>(db, `select id, embedding from chunks where space_id = ? and embedding is not null and id in (${part.map(() => "?").join(",")})`, sp, ...part));
  }
  if (m) removeIds(m, ids);
  for (const r of found) {
    m ??= alloc(dimsOf(r.embedding), found.length);
    push(m, r.id, r.embedding);
  }
  return m;
}

/** A few unmasked rows of a graph's file, compared with what the database holds for them now. */
async function graphSampleMatches(db: Db, sp: string, e: GraphSpace, samples = 16) {
  const g = e.graph;
  const codes = new Int8Array(g.dims);
  let checked = 0;
  for (let k = 0; k < samples && k < g.n; k++) {
    const row = Math.floor(((k + 0.5) * g.n) / Math.min(samples, g.n));
    if (e.masked.has(row)) continue;
    const r = await one<{ embedding: Uint8Array }>(db, "select embedding from chunks where id = ? and space_id = ? and embedding is not null", g.ids[row], sp);
    if (!r || dimsOf(r.embedding) !== g.dims) return false;
    const scale = unpackInto(r.embedding, codes, 0);
    if (Math.abs(scale - g.scales[row]) > 1e-6 * Math.max(1, scale)) return false;
    const stored = g.codes(row);
    for (let d = 0; d < g.dims; d++) if (codes[d] !== stored[d]) return false;
    checked++;
  }
  return checked > 0 || g.n === 0 || e.masked.size >= g.n;
}

function seg(dims: number, cap: number): Seg {
  return { n: 0, ids: new Int32Array(cap), codes: new Int8Array(cap * dims), scales: new Float32Array(cap) };
}
function alloc(dims: number, cap: number): SpaceMatrix {
  return { dims, segs: [seg(dims, cap)] };
}

/** A row from a stored vector, packed or the older float32 form (vector-codec.ts). */
function push(m: SpaceMatrix, id: number, v: Uint8Array) {
  if (dimsOf(v) !== m.dims) return;
  let g = m.segs[m.segs.length - 1];
  if (g.n === g.ids.length) {
    // A new segment instead of growing in place: copying a gigabyte of codes to add one row would
    // hold two copies at once. When there are many, the small ones are merged.
    if (m.segs.length >= 8) compact(m);
    g = m.segs[m.segs.length - 1];
    if (g.n === g.ids.length) m.segs.push((g = seg(m.dims, Math.max(1024, Math.ceil(count(m) * 0.1)))));
  }
  g.ids[g.n] = id;
  g.scales[g.n] = unpackInto(v, g.codes, g.n * m.dims);
  g.n++;
}

/** Merge every segment after the first into one with room to spare. */
function compact(m: SpaceMatrix) {
  const rest = m.segs.slice(1);
  const n = rest.reduce((a, g) => a + g.n, 0);
  const out = seg(m.dims, Math.max(1024, n * 2));
  for (const g of rest) {
    out.ids.set(g.ids.subarray(0, g.n), out.n);
    out.scales.set(g.scales.subarray(0, g.n), out.n);
    out.codes.set(g.codes.subarray(0, g.n * m.dims), out.n * m.dims);
    out.n += g.n;
  }
  m.segs = [m.segs[0], out];
}

/** A few rows spread over the matrix, compared with what the database holds for them now. */
async function sampleMatches(db: Db, sp: string, m: SpaceMatrix, samples = 16) {
  const total = count(m);
  const codes = new Int8Array(m.dims);
  for (let k = 0; k < Math.min(samples, total); k++) {
    let at = Math.floor(((k + 0.5) * total) / Math.min(samples, total));
    const g = m.segs.find((s) => (at < s.n ? true : ((at -= s.n), false)))!;
    const row = await one<{ embedding: Uint8Array }>(db, "select embedding from chunks where id = ? and space_id = ? and embedding is not null", g.ids[at], sp);
    if (!row || dimsOf(row.embedding) !== m.dims) return false;
    const scale = unpackInto(row.embedding, codes, 0);
    if (Math.abs(scale - g.scales[at]) > 1e-6 * Math.max(1, scale)) return false;
    for (let d = 0; d < m.dims; d++) if (codes[d] !== g.codes[at * m.dims + d]) return false;
  }
  return true;
}

/** Remove rows by id in one pass, moving each segment's last row into the hole. */
function removeIds(m: SpaceMatrix, ids: Set<number>) {
  const d = m.dims;
  for (const g of m.segs) {
    let i = 0;
    while (i < g.n) {
      if (!ids.has(g.ids[i])) { i++; continue; }
      const last = g.n - 1;
      if (i !== last) {
        g.ids[i] = g.ids[last];
        g.scales[i] = g.scales[last];
        g.codes.copyWithin(i * d, last * d, last * d + d);
      }
      g.n--;
    }
  }
}

/**
 * Keep the log to its recent part (run by the host now and then). A snapshot older than what was
 * removed is not trusted (`vector_log_floor`) and its space is read in full once more.
 */
export async function pruneVectorLog(app: App, keep = 300_000) {
  const end = await logEnd(app.db);
  const cut = end - keep;
  if (cut <= await logFloor(app.db)) return 0;
  let removed = 0;
  let from = (await one<{ s: number | null }>(app.db, "select min(seq) s from vector_log"))?.s ?? cut;
  // Floor first: a reader that sees the floor never trusts a snapshot the deleted rows belonged to.
  await run(app.db, "insert into kv(key, value) values('vector_log_floor', ?) on conflict(key) do update set value = excluded.value", String(cut));
  while (from <= cut) {
    const to = Math.min(cut, from + 20_000);
    removed += Number((await run(app.db, "delete from vector_log where seq >= ? and seq <= ?", from, to)).changes);
    from = to + 1;
    await yieldLoop();
  }
  return removed;
}

let index: VectorIndex = new MemoryIndex();
export function vectorIndex() {
  return index;
}
/** Plug in another engine (ANN, external service) with the same interface. */
export function setVectorIndex(next: VectorIndex) {
  index = next;
}
