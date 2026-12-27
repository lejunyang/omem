import { afterEach, expect, it, vi } from "vitest";
import { all, run, tx } from "../../../src/core/db.ts";
import { loopStats, mark, resetLoopStats, startLoopMonitor, stopLoopMonitor, syncSpan, takeLoopWindow, timed } from "../../../src/kernel/base/diagnostics/loop-monitor.ts";
import { closeReadProcess, readProcess } from "../../../src/context/search/read-process.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { sqliteOnly, testApp } from "../../helpers.ts";

const busy = (ms: number) => { const end = performance.now() + ms; while (performance.now() < end); };
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

afterEach(() => { stopLoopMonitor(); resetLoopStats(); vi.restoreAllMocks(); });

it("names the synchronous step and what started before a stall", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  startLoopMonitor({ thresholdMs: 150 });
  await sleep(250);
  mark("GET /api/example");
  await syncSpan("示例同步步骤", () => busy(400));
  await sleep(250);
  const stats = loopStats();
  expect(stats.stalls.length).toBeGreaterThanOrEqual(1);
  const stall = stats.stalls[0];
  expect(stall.ms).toBeGreaterThanOrEqual(250);
  expect(stall.spans[0].name).toBe("示例同步步骤");
  expect(stall.started).toContain("GET /api/example");
  expect(stats.slowestSync[0]).toMatchObject({ name: "示例同步步骤", n: 1 });
  expect(stats.delay?.maxMs).toBeGreaterThanOrEqual(250);
  expect(warn.mock.calls.some((c) => String(c[0]).includes("事件循环卡了") && String(c[0]).includes("示例同步步骤"))).toBe(true);
  // Short steps are not kept.
  await syncSpan("很快的步骤", () => busy(5));
  expect(loopStats().slowestSync.some((s) => s.name === "很快的步骤")).toBe(false);
});

it.skipIf(sqliteOnly("只有 SQLite 同步执行的 SQL 会计入主线程阻塞"))("times SQL through the db helpers", async () => {
  const app = await testApp();
  try {
    await all(app.db, "with recursive x(n) as (values(0) union all select n+1 from x where n < 3000000) select sum(n) s from x");
    await run(app.db, "select 1");
    const slow = loopStats().slowestSync;
    expect(slow.some((s) => s.name.startsWith("sql with recursive x(n)"))).toBe(true);
    expect(slow.some((s) => s.name === "sql select 1")).toBe(false);
  } finally { app.db.close(); }
});

it("loads vectors in the search process while the main thread keeps running", async () => {
  const app = await testApp();
  const n = 40_000;
  const dims = 256;
  try {
    const src = (await upsertSource(app, { spaceId: "personal", kind: "note", uri: "bulk", title: "批量", text: "x" })).id;
    await run(app.db, "delete from chunks where source_id = ?", src);
    const insert = "insert into chunks(source_id, space_id, ord, kind, line_start, line_end, text, embedding) values " +
      Array(100).fill("(?, 'personal', ?, 'window', 1, 1, ?, ?)").join(",");
    await tx(app.db, async () => {
      for (let start = 0; start < n; start += 100) {
        const rows = Array.from({ length: 100 }, (_, offset) => {
          const i = start + offset, v = new Float32Array(dims);
          for (let k = 0; k < dims; k++) v[k] = Math.sin(i + k);
          return [src, i, `c${i}`, new Uint8Array(v.buffer)];
        });
        await run(app.db, insert, ...rows.flat());
      }
    });
    const reader = readProcess(app, "vector");
    let last = performance.now();
    let maxGap = 0;
    const timer = setInterval(() => { const now = performance.now(); maxGap = Math.max(maxGap, now - last); last = now; }, 5);
    const started = performance.now();
    await reader.request({ op: "prepare", spaces: ["personal"] }, 120_000);
    const took = performance.now() - started;
    clearInterval(timer);
    expect(reader.stats.vectors).toBe(n);
    // The load itself takes a while; the main thread's timers kept firing throughout.
    expect(took).toBeGreaterThan(50);
    expect(maxGap).toBeLessThan(150);
  } finally { closeReadProcess(app); app.db.close(); }
}, 120_000);

it("counts stalls per window under their source, and starts a new window when taken", async () => {
  // As if the thread had the processor to itself: on a busy machine the loop below is preempted, which counts as waiting.
  if ("threadCpuUsage" in process) vi.spyOn(process, "threadCpuUsage").mockImplementation(() => ({ user: performance.now() * 1000, system: 0 }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  startLoopMonitor({ thresholdMs: 150 });
  await sleep(150);
  takeLoopWindow();
  await timed("定时：示例", () => busy(350));
  await sleep(200);
  mark("GET /api/example");
  busy(350);
  await sleep(200);
  const w = takeLoopWindow();
  expect(w.stalls).toBe(2);
  expect(w.stallMs).toBeGreaterThanOrEqual(400);
  expect(w.maxMs).toBeGreaterThanOrEqual(200);
  expect(w.sources.map((s) => s.name)).toEqual(expect.arrayContaining(["定时：示例", "没有计时的同步步骤（期间开始：GET /api/example）"]));
  expect(w.p99Ms).toBeGreaterThanOrEqual(150);
  expect(takeLoopWindow()).toMatchObject({ stalls: 0, stallMs: 0, sources: [] });
});
