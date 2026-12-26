import { execFileSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { all, one } from "../../../src/core/db.ts";
import { loopStats, MANY_QUERIES, resetLoopStats, startLoopMonitor, stopLoopMonitor, takeLoopWindow, WAITING } from "../../../src/kernel/base/diagnostics/loop-monitor.ts";
import { sqliteOnly, testApp } from "../../helpers.ts";

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

afterEach(() => { stopLoopMonitor(); resetLoopStats(); vi.restoreAllMocks(); });

it.skipIf(sqliteOnly("用同一线程上的同步 SQLite 查询制造卡顿"))("a stall made of short queries says so: how many, how long, and which one was repeated", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const app = await testApp();
  try {
    startLoopMonitor({ thresholdMs: 200 });
    await sleep(150);
    takeLoopWindow();
    const end = performance.now() + 700;
    let n = 0;
    while (performance.now() < end) { await one(app.db, "select count(*) n from sqlite_master where name = ?", "x"); n++; }
    await sleep(250);
    const stall = loopStats().stalls[0];
    expect(stall.spans).toEqual([]);
    expect(stall.parts.sqlN).toBe(n);
    expect(stall.repeated).toMatchObject({ n, name: "sql select count(*) n from sqlite_master where name = ?" });
    const line = warn.mock.calls.map(c => String(c[0])).find(l => l.includes(MANY_QUERIES))!;
    expect(line).toMatch(/合计：查询 \d+ ms（\d+ 条，其中 \d+ 条是 sql select count/);
    const w = takeLoopWindow();
    expect(w.sources[0].name).toBe(MANY_QUERIES);
    expect(w.parts.sqlN).toBe(n);
    // Counted whether or not the thread was held.
    await all(app.db, "select 1");
    await sleep(250);
    const quiet = takeLoopWindow();
    expect(quiet.stalls).toBe(0);
    expect(quiet.all.sqlN).toBe(1);
  } finally { app.db.close(); }
});

it("a stall the thread spent waiting is not blamed on what it computes", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  startLoopMonitor({ thresholdMs: 200 });
  await sleep(150);
  takeLoopWindow();
  execFileSync(process.execPath, ["-e", "setTimeout(() => {}, 600)"]);
  await sleep(250);
  const w = takeLoopWindow();
  expect(w.stalls).toBe(1);
  // Only a runtime that tells one thread's time can say this.
  if (typeof (process as { threadCpuUsage?: unknown }).threadCpuUsage !== "function") return;
  expect(w.sources[0].name).toBe(WAITING);
  expect(w.parts.cpuMs!).toBeLessThan(w.stallMs / 2);
});
