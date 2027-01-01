import { expect, it, vi } from "vitest";
import { join } from "node:path";
import { sqliteTestApp, testApp } from "../../helpers.ts";
import { dbBackend, one, run } from "../../../src/core/db.ts";
import { databaseTarget } from "../../../src/kernel/db/database.ts";
import { ReadProcess, SearchTimeout, closeReadProcess, readProcess, readProcessPids } from "../../../src/context/search/read-process.ts";
import { vectorIndex } from "../../../src/context/search/vectors/vectors.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { search } from "../../../src/context/search/search.ts";
import { searchLatency, searchRun } from "../../../src/context/search/trace.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { embedPending, embedQuery, resetEmbedder } from "../../../src/context/search/vectors/embeddings.ts";

it("kills a synchronous read on its deadline, keeps HTTP responsive, and restarts read-only", async () => {
  const app = await testApp();
  const reader = new ReadProcess(dbBackend(app.db) === "sqlite" ? join(app.home, "omem.db") : JSON.stringify(databaseTarget(app)));
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    await reader.request({ op: "sql", sql: "select 1", params: [] });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    const slow = reader.request({ op: "sql", sql: "with recursive x(n) as (select 1 union all select n+1 from x where n<1000) select max(a.n+b.n+c.n) slow_read from x a cross join x b cross join x c", params: [] }, 200);
    const failure = expect(slow).rejects.toMatchObject({ name: "SearchTimeout" });
    const queued = reader.request({ op: "sql", sql: "select 2", params: [] }, 20);
    await expect(queued).rejects.toMatchObject({ name: "SearchTimeout" });
    expect((await server.inject({ url: "/api/settings" })).statusCode).toBe(200);
    await failure;
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(1);
    expect(await reader.request({ op: "sql", sql: "select count(*) n from spaces", params: [] })).toEqual([{ n: 1 }]);
    await expect(reader.request({ op: "sql", sql: "delete from spaces", params: [] })).rejects.toThrow();
    expect(await one(app.db, "select count(*) n from spaces")).toMatchObject({ n: 1 });
    if (dbBackend(app.db) === "postgres") {
      // The killed read's query stops on the server too (statement_timeout), not only in the process.
      const running = async () => (await one<{ n: number }>(app.db, "select count(*) n from pg_stat_activity where state = 'active' and query like '%slow_read%' and pid <> pg_backend_pid()"))!.n;
      const until = Date.now() + 10_000;
      while (await running() > 0 && Date.now() < until) await new Promise(r => setTimeout(r, 200));
      expect(await running()).toBe(0);
    }
  } finally { reader.stop(); await server.close(); app.db.close(); }
});

it("serves HTTP search on another SQL worker and reports both processes", async () => {
  const app = await sqliteTestApp();
  const reader = readProcess(app);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const source = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "sample", title: "示例退款", text: "退款申请经审核后提交" });
    await reader.request({ op: "sql", sql: "select 1", params: [] });
    const firstPid = readProcessPids(app)[0].pid;
    const slow = reader.request({ op: "sql", sql: "with recursive x(n) as (values(0) union all select n+1 from x where n < 1000000000) select sum(n) from x", params: [] }, 15_000);
    const stopped = expect(slow).rejects.toThrow("检索进程已停止");
    try {
      const result = await server.inject("/api/search?kinds=sources&q=" + encodeURIComponent("退款申请"));
      expect(result.statusCode).toBe(200);
      expect(result.json().hits).toEqual([expect.objectContaining({ sourceId: source.id })]);
      const pids = readProcessPids(app).filter(p => p.lane === "sql").map(p => p.pid);
      expect(pids).toEqual([firstPid, expect.any(Number)]);
      expect(new Set(pids).size).toBe(2);

      const [diag, health] = await Promise.all([server.inject("/api/diag"), server.inject("/api/health")]);
      expect(diag.statusCode).toBe(200);
      const sql = diag.json().memory.searchProcess.sql;
      expect(sql.pids).toEqual(pids);
      if (process.platform === "linux") expect(sql.rssMb).toBeGreaterThan(0);
      expect(health.statusCode).toBe(200);
      const memory = health.json().memory;
      expect(memory.lanes.filter((p: { lane: string }) => p.lane === "sql").map((p: { pid: number }) => p.pid)).toEqual(pids);
      expect(memory.searchRssMb).toBe(memory.lanes.reduce((sum: number, p: { rssMb: number | null }) => sum + (p.rssMb ?? 0), 0));
    } finally {
      closeReadProcess(app);
      await stopped;
    }
    const ref = encodeURIComponent("src:" + source.id + "#L1-L1");
    expect((await server.inject("/api/search?q=" + ref)).json().objects).toBeUndefined();
    const withRef = (await server.inject("/api/search?objects=exact&q=" + ref)).json();
    expect(withRef.objects.entries).toMatchObject([{ id: source.id, from: 1, to: 1, label: "材料" }]);
    expect((await server.inject("/api/search?kinds=memory&objects=usage&q=" + ref)).json().objects).toBeUndefined();
    expect((await server.inject("/api/search?objects=exact&object_cursor=invalid&q=" + ref)).statusCode).toBe(409);
  } finally { await server.close(); app.db.close(); }
});

it("keeps the worker's vector cache in step with additions, deletion and empty spaces", async () => {
  const app = await testApp();
  const reader = readProcess(app, "vector");
  const q = new Float32Array([1, 0]);
  const job = { op: "vector" as const, query: "示例编号", spaces: ["personal"], limit: 5, config: { embeddings: app.config.embeddings }, vector: q };
  try {
    await reader.request({ op: "prepare", spaces: ["personal"] });
    expect(reader.stats.spaces).toBe(1);
    expect(await reader.request(job)).toEqual([]);
    const src = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "sample", title: "示例", text: "示例材料" });
    const row = (await one<{ id: number }>(app.db, "select id from chunks where source_id=?", src.id))!;
    await run(app.db, "update chunks set embedding=? where id=?", new Uint8Array(q.buffer), row.id);
    vectorIndex().add(app, [{ id: row.id, spaceId: "personal", vec: q }]);
    const hits = await reader.request<{ chunkId: number }[]>(job);
    expect(hits.map((h) => h.chunkId)).toEqual([row.id]);
    expect(await reader.request({ ...job, spaces: ["other"] })).toEqual([]);
    await run(app.db, "update chunks set embedding=null where id=?", row.id);
    vectorIndex().forget([row.id]);
    expect(await reader.request(job)).toEqual([]);
  } finally { closeReadProcess(app); app.db.close(); }
});

it("records bounded query context and per-stage timings on the calling run", async () => {
  const app = await testApp();
  try {
    await upsertSource(app, { spaceId: "personal", kind: "note", uri: "sample", title: "示例退款", text: "退款申请经审核后提交" });
    const r = await createRun(app, { userId: "owner", kind: "ask", title: "示例检索" });
    const hits = await searchRun.run(r.id, () => search(app, "退款", { userId: "owner", spaces: ["personal"], only: ["sources"] }));
    expect(hits.length).toBeGreaterThan(0);
    const row = (await one<{ data: string }>(app.db, "select data from run_events where run_id=? and type='search'", r.id))!;
    expect(JSON.parse(row.data)).toMatchObject({ query: "退款", spaces: 1, partial: false, stages: { fts: { status: "ok" }, "fts.sql": { status: "ok" } } });
    expect(searchLatency(app)[0]).not.toHaveProperty("query");
    expect(JSON.parse(row.data).selection).toEqual({ inspected: 1, merged: 0, capped: 0, beforeLimit: 1, returned: 1, windowFull: false });
    const hidden = await search(app, "退款", { userId: "owner", spaces: ["personal"], only: ["sources"], visible: async () => false });
    expect(hidden).toEqual([]);
    expect(searchLatency(app).at(-1)?.selection?.inspected).toBe(0);
  } finally { closeReadProcess(app); app.db.close(); }
});

it("keeps full-text hits when the independent vector channel times out", async () => {
  const app = await testApp();
  app.config.embeddings.provider = "local";
  const timeout = vi.spyOn(readProcess(app, "vector"), "request").mockRejectedValue(new SearchTimeout());
  try {
    const src = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "sample", title: "退款", text: "退款申请经审核后提交" });
    const hits = await search(app, "退款", { userId: "owner", only: ["sources"] });
    expect(hits.map((h) => h.sourceId)).toContain(src.id);
    expect(searchLatency(app).at(-1)).toMatchObject({ partial: true, stages: { vector: { status: "timeout" }, fts: { status: "ok" } } });
  } finally { timeout.mockRestore(); closeReadProcess(app); app.db.close(); }
});

it("encodes local inputs outside the host, and preserves old vectors when loading fails", async () => {
  const app = await testApp();
  app.config.embeddings.provider = "local";
  resetEmbedder();
  const rpc = vi.spyOn(readProcess(app, "embedding"), "request").mockResolvedValueOnce([]);
  const query = vi.spyOn(readProcess(app, "vector"), "request").mockResolvedValueOnce([new Float32Array([1, 0])]);
  try {
    expect(await embedQuery(app, "示例问题")).toEqual(new Float32Array([1, 0]));
    expect(rpc.mock.calls.map(([job]) => job.op === "embed" ? job.texts : null)).toEqual([[]]);
    expect(query.mock.calls.map(([job]) => job.op === "embed" ? job.texts : null)).toEqual([["示例问题"]]);
    const src = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "sample", title: "示例", text: "示例材料" });
    await run(app.db, "update chunks set embedding=? where source_id=?", new Uint8Array(new Float32Array([1, 0]).buffer), src.id);
    await run(app.db, "insert into kv(key,value) values('embedding_model','old-model')");
    resetEmbedder(); rpc.mockRejectedValue(new SearchTimeout());
    expect(await embedPending(app)).toBe(0);
    expect(await one(app.db, "select value from kv where key='embedding_model'")).toMatchObject({ value: "old-model" });
    expect(await one(app.db, "select length(embedding) n from chunks where source_id=?", src.id)).toMatchObject({ n: 8 });
  } finally { rpc.mockRestore(); query.mockRestore(); resetEmbedder(); closeReadProcess(app); app.db.close(); }
});

it("a kept process stays when idle, and leaves once it is let go", async () => {
  const app = await sqliteTestApp();
  const reader = new ReadProcess(join(app.home, "omem.db"), { idleMs: 300 });
  const ask = () => reader.request({ op: "sql", sql: "select 1", params: [] }, 15_000);
  try {
    reader.keep(true);
    await ask();
    const { pid } = reader;
    expect(pid).toEqual(expect.any(Number));
    await new Promise((r) => setTimeout(r, 1000));
    expect(reader.pid).toBe(pid);
    reader.keep(false);
    await vi.waitFor(() => expect(reader.pid).toBeNull(), { timeout: 10_000 });
  } finally { reader.stop(); app.db.close(); }
});
