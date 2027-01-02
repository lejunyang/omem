import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as db from "../../../src/core/db.ts";
import { all, one, run, tx } from "../../../src/core/db.ts";
import { MemoryIndex, pruneVectorLog, vectorIndex, type GraphOptions } from "../../../src/context/search/vectors/vectors.ts";
import { buildGraph } from "../../../src/context/search/vectors/vector-graph-build.ts";
import { GraphRows } from "../../../src/context/search/vectors/vector-graph.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { testApp } from "../../helpers.ts";
import { mysqlPlan, postgresPlan, queryPlan, sqlitePlan, usesIndex } from "../../db-backends.ts";
import { createSpace } from "../../../src/core/spaces.ts";

const vec = (i: number) => {
  const v = new Float32Array(8);
  v[i % 8] = 1;
  return v;
};
/** A vector with some spread, so rankings have no ties. */
const spread = (i: number) => {
  const v = new Float32Array(32);
  for (let k = 0; k < 32; k++) v[k] = Math.sin(i * 7.31 + k * k * 1.7 + i * k * 0.013);
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
};
const blob = (v: Float32Array) => new Uint8Array(v.buffer.slice(0));

async function fill(app: Awaited<ReturnType<typeof testApp>>, spaceId: string, n: number, make = vec) {
  const src = (await upsertSource(app, { spaceId, kind: "note", uri: `v-${spaceId}`, title: "向量", text: "x" })).id;
  await run(app.db, "delete from chunks where source_id = ?", src);
  await tx(app.db, async () => {
    for (let start = 0; start < n; start += 100) {
      const batch = Array.from({ length: Math.min(n - start, 100) }, (_, offset) => start + offset);
      await run(app.db, "insert into chunks(source_id, space_id, ord, kind, line_start, line_end, text, embedding) values " +
        batch.map(() => "(?,?,?,'window',1,1,?,?)").join(","), ...batch.flatMap(i => [src, spaceId, i, `c${i}`, blob(make(i))]));
    }
  });
  return src;
}

const ids = async (app: Awaited<ReturnType<typeof testApp>>, space: string) =>
  (await all<{ id: number }>(app.db, "select id from chunks where space_id = ? order by id", space)).map((r) => r.id);

/** What a fresh index, reading everything from the database, returns. */
async function fresh(app: Awaited<ReturnType<typeof testApp>>, q: Float32Array, spaces: string[], limit = 10) {
  const idx = new MemoryIndex();
  await idx.prepare(app, spaces);
  return idx.search(app, q, spaces, limit);
}

describe("vector index loading", () => {
  it("uses a space index for counts and pages, caches empty spaces, and yields while loading", async () => {
    const app = await testApp();
    const idx = vectorIndex();
    idx.clear();
    try {
      await fill(app, "personal", 100);
      const empty = Array.from({ length: 30 }, (_, i) => `empty-${i}`);
      const at = new Date().toISOString();
      await run(app.db, "insert into spaces(id,name,kind,description,root_path,settings,created_at,updated_at) values " +
        empty.map(() => "(?,?,'topic','',null,'{}',?,?)").join(","), ...empty.flatMap(id => [id, id, at, at]));
      for (const sql of [
        "select count(*) from chunks where space_id = ? and embedding is not null",
        "select id, embedding from chunks where space_id = ? and embedding is not null and id > 0 order by id limit 4000",
      ]) {
        const plan = await queryPlan(app.db, sql, [empty[0]], ["chunks_vector_space"]);
        if (plan.sqlite !== null) expect(plan.sqlite).toMatch(/SEARCH chunks USING (COVERING )?INDEX chunks_vector_space/);
      }
      let ticks = 0;
      const pulse = () => { ticks++; if (ticks < empty.length) setImmediate(pulse); };
      setImmediate(pulse);
      await idx.prepare(app, empty);
      expect(ticks).toBeGreaterThan(1);
      const counts = vi.spyOn(db, "one"), pages = vi.spyOn(db, "all");
      try {
        await idx.prepare(app, empty);
        const loads = [...counts.mock.calls, ...pages.mock.calls].filter(([, sql]) => /from chunks/.test(sql)).length;
        expect(loads).toBe(0);
      } finally { counts.mockRestore(); pages.mockRestore(); }
      // The first vector of an empty, loaded space arrives through the log.
      const src = await fill(app, empty[0], 1, () => vec(3));
      expect(src).toBeTruthy();
      await idx.prepare(app, [empty[0]]);
      const hit = (await idx.search(app, vec(3), [empty[0]], 1))[0];
      expect(hit.chunkId).toBe((await ids(app, empty[0]))[0]);
      expect(hit.score).toBeCloseTo(1);
    } finally { idx.clear(); app.db.close(); }
  });

  it("loads a large space in pages without blocking", async () => {
    const app = await testApp();
    await fill(app, "personal", 9_500);
    const idx = vectorIndex();
    idx.clear();
    expect(await idx.search(app, vec(3), ["personal"], 5)).toEqual([]);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 0);
    await idx.prepare(app, ["personal"]);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(0); // the event loop ran between pages
    expect(idx.stats().vectors).toBe(9_500);
    const hits = await idx.search(app, vec(3), ["personal"], 5);
    expect(hits).toHaveLength(5);
    expect(hits[0].score).toBeGreaterThan(0.9);
    idx.clear();
    app.db.close();
  });

  it("logs every vector change, whoever writes it", async () => {
    const app = await testApp();
    try {
      await createSpace(app, { id: "project-a", name: "项目 A", kind: "topic" });
      await fill(app, "personal", 3);
      const [a, b, c] = await ids(app, "personal");
      const log = () => all<{ s: string; id: number }>(app.db, "select space_id s, chunk_id id from vector_log order by seq");
      expect((await log()).map((r) => r.id)).toEqual([a, b, c]);
      await run(app.db, "delete from vector_log");
      await run(app.db, "update chunks set embedding = ? where id = ?", blob(vec(5)), a);
      await run(app.db, "update chunks set space_id = 'project-a' where id = ?", b);
      await run(app.db, "delete from chunks where id = ?", c);
      await run(app.db, "update chunks set text = 'y' where id = ?", a); // not a vector change
      expect(await log()).toEqual([{ s: "personal", id: a }, { s: "personal", id: b }, { s: "project-a", id: b }, { s: "personal", id: c }]);
    } finally { app.db.close(); }
  });

  it("follows additions, changes, moves and deletions without reading a space again, same results as a fresh load", async () => {
    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "topic" });
    const idx = new MemoryIndex();
    try {
      await fill(app, "personal", 500, spread);
      await fill(app, "project-a", 200, (i) => spread(i + 1000));
      await idx.prepare(app, ["personal", "project-a"]);
      expect(idx.counters.fullLoads).toBe(2);
      const p = await ids(app, "personal");
      // Changed vector, moved chunk, deleted chunk, a new chunk, a chunk that lost its vector.
      await run(app.db, "update chunks set embedding = ? where id = ?", blob(spread(9001)), p[10]);
      await run(app.db, "update chunks set space_id = 'project-a' where id = ?", p[20]);
      await run(app.db, "delete from chunks where id = ?", p[30]);
      await run(app.db, "update chunks set embedding = null where id = ?", p[40]);
      const src = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "extra", title: "补充", text: "补充材料" });
      const extra = (await one<{ id: number }>(app.db, "select id from chunks where source_id = ?", src.id))!.id;
      await run(app.db, "update chunks set embedding = ? where id = ?", blob(spread(9002)), extra);
      await idx.prepare(app, ["personal", "project-a"]);
      expect(idx.counters.fullLoads).toBe(2);
      expect(idx.stats().vectors).toBe(700 - 2 + 1);
      for (const [q, spaces] of [[spread(9001), ["personal"]], [spread(20), ["project-a"]], [spread(9002), ["personal", "project-a"]], [spread(7), ["personal", "project-a"]]] as const) {
        expect(await idx.search(app, q, [...spaces], 10)).toEqual(await fresh(app, q, [...spaces]));
      }
      expect((await idx.search(app, spread(9001), ["personal"], 1))[0].chunkId).toBe(p[10]);
      expect((await idx.search(app, spread(20), ["project-a"], 1))[0].chunkId).toBe(p[20]);
    } finally { app.db.close(); }
  });

  it("keeps a space right when vectors change while it is being read", async () => {
    const app = await testApp();
    const idx = new MemoryIndex();
    try {
      await fill(app, "personal", 9500);
      const rows = await ids(app, "personal");
      const changed = [rows[1], rows.at(-1)!];
      for (const id of changed) await run(app.db, "update chunks set embedding = null where id = ?", id);
      const loading = idx.prepare(app, ["personal"]);
      await new Promise((ok) => setImmediate(ok));
      for (const id of changed) await run(app.db, "update chunks set embedding = ? where id = ?", blob(vec(3)), id);
      await loading;
      await idx.prepare(app, ["personal"]);
      expect(idx.stats().vectors).toBe(9500);
    } finally { app.db.close(); }
  });

  it("writes a snapshot of a large space and reads it back, replaying the log since", async () => {
    const app = await testApp();
    const dir = mkdtempSync(join(tmpdir(), "omem-vec-"));
    try {
      await run(app.db, "insert into kv(key, value) values('embedding_model', 'test:model')");
      await fill(app, "personal", 3000, spread);
      const first = new MemoryIndex({ snapshotDir: dir, snapshotMin: 1000 });
      await first.prepare(app, ["personal"]);
      await first.prepare(app, []); // the snapshot is written after the search it was loaded for
      expect(first.counters.snapshotWrites).toBe(1);
      expect(readdirSync(dir)).toHaveLength(1);
      // Changes after the snapshot: the next process replays them.
      const p = await ids(app, "personal");
      await run(app.db, "update chunks set embedding = ? where id = ?", blob(spread(5000)), p[0]);
      await run(app.db, "delete from chunks where id = ?", p[1]);
      const second = new MemoryIndex({ snapshotDir: dir, snapshotMin: 1000 });
      await second.prepare(app, ["personal"]);
      expect(second.counters).toMatchObject({ snapshotReads: 1, fullLoads: 0 });
      expect(second.stats().vectors).toBe(2999);
      for (const q of [spread(5000), spread(3), spread(1)]) expect(await second.search(app, q, ["personal"], 10)).toEqual(await fresh(app, q, ["personal"]));
      // Additions after a snapshot load go to a segment of their own.
      const src = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "extra", title: "补充", text: "补充材料" });
      const extra = (await one<{ id: number }>(app.db, "select id from chunks where source_id = ?", src.id))!.id;
      await run(app.db, "update chunks set embedding = ? where id = ?", blob(spread(6000)), extra);
      await second.prepare(app, ["personal"]);
      expect((await second.search(app, spread(6000), ["personal"], 1))[0].chunkId).toBe(extra);
      expect(await second.search(app, spread(4), ["personal"], 10)).toEqual(await fresh(app, spread(4), ["personal"]));

      // Another model, or a log pruned past the snapshot: not trusted, read in full.
      await run(app.db, "update kv set value = 'test:other' where key = 'embedding_model'");
      const third = new MemoryIndex({ snapshotDir: dir, snapshotMin: 1000 });
      await third.prepare(app, ["personal"]);
      expect(third.counters).toMatchObject({ snapshotReads: 0, fullLoads: 1 });
      await third.prepare(app, []);
      await run(app.db, "update kv set value = 'test:model' where key = 'embedding_model'");
      const again = new MemoryIndex({ snapshotDir: dir, snapshotMin: 1000 });
      await again.prepare(app, ["personal"]);
      await again.prepare(app, []);
      expect(again.counters.snapshotWrites).toBe(1);
      await run(app.db, "update chunks set embedding = ? where id = ?", blob(spread(7000)), p[2]);
      expect(await pruneVectorLog(app, 0)).toBeGreaterThan(0);
      const fourth = new MemoryIndex({ snapshotDir: dir, snapshotMin: 1000 });
      await fourth.prepare(app, ["personal"]);
      expect(fourth.counters).toMatchObject({ snapshotReads: 0, fullLoads: 1 });
      expect((await fourth.search(app, spread(7000), ["personal"], 1))[0].chunkId).toBe(p[2]);
      // A damaged file is dropped.
      await fourth.prepare(app, []);
      expect(fourth.counters.snapshotWrites).toBe(1);
      for (const f of readdirSync(dir)) writeFileSync(join(dir, f), "broken");
      const fifth = new MemoryIndex({ snapshotDir: dir, snapshotMin: 1000 });
      await fifth.prepare(app, ["personal"]);
      expect(fifth.counters.fullLoads).toBe(1);
      await fifth.prepare(app, []);
      expect(fifth.counters.snapshotWrites).toBe(1);
    } finally { app.db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("does not trust a snapshot of another database with the same counts", async () => {
    const app = await testApp();
    const dir = mkdtempSync(join(tmpdir(), "omem-vec-"));
    try {
      await fill(app, "personal", 2000, spread);
      const first = new MemoryIndex({ snapshotDir: dir, snapshotMin: 1000 });
      await first.prepare(app, ["personal"]);
      await first.prepare(app, []);
      expect(first.counters.snapshotWrites).toBe(1);
      // As if the database file were replaced: other vectors, same ids, no log of the change.
      await run(app.db, "update chunks set embedding = ? where space_id = 'personal'", blob(spread(4242)));
      await run(app.db, "delete from vector_log");
      const second = new MemoryIndex({ snapshotDir: dir, snapshotMin: 1000 });
      await second.prepare(app, ["personal"]);
      expect(second.counters).toMatchObject({ snapshotReads: 1, fullLoads: 1 });
      expect((await second.search(app, spread(4242), ["personal"], 1))[0].score).toBeCloseTo(1, 2);
      await second.prepare(app, []);
      expect(second.counters.snapshotWrites).toBe(1);
    } finally { app.db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("starts over when the embedding model changes", async () => {
    const app = await testApp();
    const idx = new MemoryIndex();
    try {
      await fill(app, "personal", 50);
      await idx.prepare(app, ["personal"]);
      expect(idx.stats().vectors).toBe(50);
      await run(app.db, "insert into kv(key, value) values('embedding_model', 'test:new') on conflict(key) do update set value = excluded.value");
      await run(app.db, "update chunks set embedding = null");
      await idx.prepare(app, ["personal"]);
      expect(idx.stats().vectors).toBe(0);
    } finally { app.db.close(); }
  });
});

describe("vectors stored packed", () => {
  it("packs to exactly what the index quantizes to, and reads both forms", async () => {
    const { pack, isPacked, dimsOf, toFloats } = await import("../../../src/context/search/vectors/vector-codec.ts");
    const v = spread(42);
    const p = pack(v);
    expect(isPacked(p)).toBe(true);
    expect(p.byteLength).toBe(8 + 32);
    expect(dimsOf(p)).toBe(32);
    expect(isPacked(blob(v))).toBe(false);
    expect(dimsOf(blob(v))).toBe(32);
    // The values come back to within the quantization step.
    const back = toFloats(p);
    for (let k = 0; k < 32; k++) expect(Math.abs(back[k] - v[k])).toBeLessThan(0.01);

    // A space holding both forms searches the same as one holding only float32 values.
    const app = await testApp();
    await createSpace(app, { id: "mixed", name: "混合" });
    await createSpace(app, { id: "floats", name: "浮点" });
    await fill(app, "floats", 300, spread);
    await fill(app, "mixed", 300, spread);
    const mixed = await ids(app, "mixed");
    for (let i = 0; i < mixed.length; i += 2) await run(app.db, "update chunks set embedding = ? where id = ?", pack(spread(i)), mixed[i]);
    const floats = await ids(app, "floats");
    const rank = (hits: { chunkId: number; score: number }[], all: number[]) => hits.map((h) => [all.indexOf(h.chunkId), Number(h.score.toFixed(6))]);
    expect(rank(await fresh(app, spread(7), ["mixed"]), mixed)).toEqual(rank(await fresh(app, spread(7), ["floats"]), floats));
  });

  it("keeps the log, search and snapshots stable when a vector is re-encoded", async () => {
    const { isPacked, pack } = await import("../../../src/context/search/vectors/vector-codec.ts");
    const app = await testApp();
    const dir = mkdtempSync(join(tmpdir(), "omem-vec-pack-"));
    try {
      await run(app.db, "insert into kv(key, value) values('embedding_model', 'test:model')");
      await fill(app, "personal", 1200, spread);
      const idx = new MemoryIndex({ snapshotDir: dir, snapshotMin: 100 });
      await idx.prepare(app, ["personal"]);
      const before = await idx.search(app, spread(3), ["personal"], 10);
      await idx.prepare(app, ["personal"]);
      expect(idx.counters.snapshotWrites).toBe(1);
      const logged = (await one<{ n: number }>(app.db, "select count(*) n from vector_log"))!.n;
      const bytes = async () => (await one<{ n: number }>(app.db, "select sum(length(embedding)) n from chunks"))!.n;
      const was = await bytes();
      await tx(app.db, async () => {
        for (const [i, id] of (await ids(app, "personal")).entries()) await run(app.db, "update chunks set embedding = ? where id = ?", pack(spread(i)), id);
      });

      const rows = await all<{ embedding: Uint8Array }>(app.db, "select embedding from chunks where embedding is not null");
      expect(rows.every((r) => isPacked(r.embedding))).toBe(true);
      expect(await bytes()).toBe(1200 * (8 + 32));
      expect(await bytes()).toBeLessThan(was / 3);
      // Not a change: nothing logged, the loaded index and a fresh one (from its snapshot) answer the same.
      expect((await one<{ n: number }>(app.db, "select count(*) n from vector_log"))!.n).toBe(logged);
      await idx.prepare(app, ["personal"]);
      expect(await idx.search(app, spread(3), ["personal"], 10)).toEqual(before);
      const again = new MemoryIndex({ snapshotDir: dir, snapshotMin: 100 });
      await again.prepare(app, ["personal"]);
      expect(again.counters).toMatchObject({ snapshotReads: 1, fullLoads: 0 });
      expect(await again.search(app, spread(3), ["personal"], 10)).toEqual(before);
      // A real change to a packed row is still logged.
      const first = (await ids(app, "personal"))[0];
      await run(app.db, "update chunks set embedding = null where id = ?", first);
      expect((await one<{ n: number }>(app.db, "select count(*) n from vector_log"))!.n).toBe(logged + 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finds the chunks waiting for a vector through their index, the latest and the oldest of a space, and sorts none", async () => {
    const app = await testApp();
    const { embedPending, setEmbedderForTests } = await import("../../../src/context/search/vectors/embeddings.ts");
    await fill(app, "personal", 300, spread);
    await createSpace(app, { id: "wt-review", name: "评审用的工作区" });
    await fill(app, "wt-review", 5, spread);
    await run(app.db, "update chunks set embedding = null where space_id = 'wt-review' or ord < 40");
    setEmbedderForTests({ id: "t", embed: async (texts) => texts.map((_, i) => spread(i)) });
    const asked = [vi.spyOn(db, "one"), vi.spyOn(db, "all")];
    try {
      await run(app.db, "insert into kv(key, value) values('embedding_model', 't') on conflict(key) do update set value = excluded.value");
      expect(await embedPending(app)).toBe(32);
      const lookups = asked.flatMap((s) => s.mock.calls as [unknown, string, ...db.SqlParams][]).filter(([, sql]) => sql.includes("chunks_unembedded"));
      for (const s of asked) s.mockRestore();
      expect(lookups).toHaveLength(3);
      for (const [, sql, ...params] of lookups) {
        const plan = await sqlitePlan(app.db, sql, ...params), mysql = await mysqlPlan(app.db, sql, params), pg = await postgresPlan(app.db, sql, params, ["chunks_unembedded"]);
        if (plan) { expect(plan.join("\n")).toMatch(/SEARCH .*INDEX chunks_unembedded \(space_id/); expect(plan.join("\n")).not.toContain("TEMP B-TREE"); }
        if (mysql) { expect(mysql.rows.map((r) => r.key)).toContain("chunks_unembedded"); expect(mysql.rows.map((r) => r.Extra).join("\n")).not.toContain("filesort"); }
        // PostgreSQL puts the few spaces in order itself, and takes the chunks in the order of their index.
        if (pg) { expect(usesIndex(pg, "chunks_unembedded"), pg).toBe(true); expect(pg.replace("Sort Key: s.id", "").match(/Sort Key: .*|Seq Scan on chunks\b/), pg).toBeNull(); }
      }
      expect(await embedPending(app)).toBe(8);
      expect(await embedPending(app)).toBe(0);
      // A review's worktree index stays without vectors.
      expect((await one<{ n: number }>(app.db, "select count(*) n from chunks where embedding is null"))!.n).toBe(5);
    } finally {
      setEmbedderForTests(null);
    }
  });
});

describe("graph spaces", () => {
  const graphDir = () => mkdtempSync(join(tmpdir(), "omem-graph-"));
  /** Builds in this process (the search process forks vector-graph-worker.ts for it). */
  const inProcess = (app: Awaited<ReturnType<typeof testApp>>, dir: string, builds: string[] = [], threads = 2): GraphOptions => ({
    min: 300,
    build: async (space, key, gen) => { builds.push(space); return !!await buildGraph(app.db, space, dir, key, gen, threads); },
  });

  it("scans a large space until its graph is built, then searches the graph with the same results and without the rows in memory", async () => {
    const app = await testApp();
    const dir = graphDir();
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "topic" });
    try {
      await run(app.db, "insert into kv(key, value) values('embedding_model', 'test:model')");
      await fill(app, "personal", 1000, spread);
      await fill(app, "project-a", 100, (i) => spread(i + 2000));
      const builds: string[] = [];
      // 逐项对比排名时固定 HNSW 插入顺序。并行建图偶尔会漏掉前十名里的候选。
      const graph = inProcess(app, dir, builds, 1);
      const idx = new MemoryIndex({ snapshotDir: dir, snapshotMin: 100_000, graph });
      const both = ["personal", "project-a"];
      await idx.prepare(app, both);
      expect(idx.counters).toMatchObject({ fullLoads: 2, graphOpens: 0 });
      for (const q of [spread(3), spread(2003)]) expect(await idx.search(app, q, both, 10)).toEqual(await fresh(app, q, both));
      await idx.graphsIdle();
      // Only the space past the threshold gets one.
      expect(builds).toEqual(["personal"]);
      await idx.prepare(app, both);
      expect(idx.counters).toMatchObject({ graphOpens: 1, graphBuilds: 1 });
      expect(readdirSync(dir).filter((f) => /\.g\d+\.(rows|hnsw)$/.test(f))).toHaveLength(2);
      // Eight bytes a row stay in memory for the graph space instead of its codes.
      expect(idx.stats()).toMatchObject({ vectors: 1100 });
      expect(idx.stats().bytes).toBeLessThan(1000 * 8 + 100 * (32 + 8) + 4096 * 40);
      for (const q of [spread(3), spread(400), spread(799), spread(2050)]) expect(await idx.search(app, q, both, 10)).toEqual(await fresh(app, q, both));

      // Changes after the build: masked in the graph, current rows beside it.
      const p = await ids(app, "personal");
      await run(app.db, "update chunks set embedding = ? where id = ?", blob(spread(9001)), p[10]);
      await run(app.db, "update chunks set space_id = 'project-a' where id = ?", p[20]);
      await run(app.db, "delete from chunks where id = ?", p[30]);
      await run(app.db, "update chunks set embedding = null where id = ?", p[40]);
      const src = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "extra", title: "补充", text: "补充材料" });
      const extra = (await one<{ id: number }>(app.db, "select id from chunks where source_id = ?", src.id))!.id;
      await run(app.db, "update chunks set embedding = ? where id = ?", blob(spread(9002)), extra);
      await idx.prepare(app, both);
      expect(idx.stats().vectors).toBe(1100 - 2 + 1);
      for (const q of [spread(9001), spread(20), spread(30), spread(40), spread(9002), spread(7)]) expect(await idx.search(app, q, both, 10)).toEqual(await fresh(app, q, both));

      // The graph proposes what is near, of any kind: it is asked for more when some are left out. Of a kind there is little of
      // it would propose next to nothing: that is found in its file. What came since is beside both.
      const talk = (await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "chat:a", title: "群", text: "x" })).id;
      await run(app.db, "update chunks set source_id = ? where id in (?, ?, ?)", talk, p[5], p[300], p[700]);
      await run(app.db, "update chunks set embedding = ? where source_id = ? and embedding is null", blob(spread(9003)), talk);
      await idx.prepare(app, both);
      const asked = vi.spyOn(GraphRows.prototype, "candidates");
      await idx.search(app, spread(5), ["personal"], 10);
      const usual = asked.mock.calls[0][1];
      asked.mockClear();
      const limited = async (kind: string, limit = 10) => {
        const skip = [{ kind }], scan = new MemoryIndex();
        await scan.prepare(app, ["personal"]);
        for (const q of [spread(5), spread(9003), spread(77)]) expect(await idx.search(app, q, ["personal"], limit, undefined, skip)).toEqual(await scan.search(app, q, ["personal"], limit, undefined, skip));
        return (await idx.search(app, spread(5), ["personal"], limit, undefined, skip)).map((h) => h.chunkId);
      };
      expect(await limited("note", 60)).toEqual(expect.arrayContaining([p[5], p[300], p[700]]));
      expect(await limited("note", 60)).toHaveLength(4);
      expect(asked).not.toHaveBeenCalled();
      expect(await limited("chat")).not.toContain(p[5]);
      expect(asked.mock.calls[0][1]).toBeGreaterThan(usual);
      asked.mockRestore();
      expect((await idx.search(app, spread(9001), ["personal"], 1))[0].chunkId).toBe(p[10]);
      expect((await idx.search(app, spread(20), ["project-a"], 1))[0].chunkId).toBe(p[20]);

      // The next search process opens the graph and replays the log since it was built.
      const next = new MemoryIndex({ snapshotDir: dir, snapshotMin: 100_000, graph });
      await next.prepare(app, both);
      expect(next.counters).toMatchObject({ graphOpens: 1, fullLoads: 1 });
      for (const q of [spread(9001), spread(5), spread(9002)]) expect(await next.search(app, q, both, 10)).toEqual(await fresh(app, q, both));
      expect(builds).toEqual(["personal"]);
      idx.clear(); next.clear();
    } finally { app.db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("does not trust a graph of another model or of another database, and builds a new one", async () => {
    const app = await testApp();
    const dir = graphDir();
    try {
      await run(app.db, "insert into kv(key, value) values('embedding_model', 'test:model')");
      await fill(app, "personal", 400, spread);
      const idx = new MemoryIndex({ snapshotDir: dir, graph: inProcess(app, dir) });
      await idx.prepare(app, ["personal"]);
      await idx.graphsIdle();
      await idx.prepare(app, ["personal"]);
      expect(idx.counters.graphOpens).toBe(1);
      idx.clear();

      await run(app.db, "update kv set value = 'test:other' where key = 'embedding_model'");
      const other = new MemoryIndex({ snapshotDir: dir, graph: inProcess(app, dir) });
      await other.prepare(app, ["personal"]);
      expect(other.counters).toMatchObject({ graphOpens: 0, fullLoads: 1 });
      await other.graphsIdle();
      await other.prepare(app, ["personal"]);
      expect(other.counters).toMatchObject({ graphOpens: 1, graphBuilds: 1 });
      // The older generation is gone once the new one is in use.
      expect(readdirSync(dir).filter((f) => /\.g\d+\.rows$/.test(f))).toHaveLength(1);
      other.clear();

      // Rows that differ from the database without the log saying so (a replaced database).
      const p = await ids(app, "personal");
      for (const id of p) await run(app.db, "update chunks set embedding = ? where id = ?", blob(spread(id + 7777)), id);
      await run(app.db, "delete from vector_log");
      const replaced = new MemoryIndex({ snapshotDir: dir, graph: inProcess(app, dir) });
      await replaced.prepare(app, ["personal"]);
      expect(replaced.counters).toMatchObject({ graphOpens: 0, fullLoads: 1 });
      expect((await replaced.search(app, spread(p[5] + 7777), ["personal"], 1))[0].chunkId).toBe(p[5]);
      await replaced.graphsIdle();
      replaced.clear();
    } finally { app.db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("leaves spaces in memory when graphs are not enabled", async () => {
    const app = await testApp();
    const dir = graphDir();
    try {
      await fill(app, "personal", 400, spread);
      const idx = new MemoryIndex({ snapshotDir: dir });
      await idx.prepare(app, ["personal"]);
      await idx.graphsIdle();
      await idx.prepare(app, ["personal"]);
      expect(idx.counters).toMatchObject({ graphOpens: 0, graphBuilds: 0 });
      expect(readdirSync(dir).some((f) => f.includes(".g"))).toBe(false);
      idx.clear();
    } finally { app.db.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
