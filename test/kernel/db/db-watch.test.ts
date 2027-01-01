import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { all, dbAfter, dbRead, dbThreads, dbTurn, oneAtATime, exec, one, openDb, run, startDbThreads, stopDbThreads, type Db } from "../../../src/core/db.ts";
import { dbStats, resetDbStats, startDbWatch, takeDbWindow } from "../../../src/kernel/base/diagnostics/db-watch.ts";
import { Readers } from "../../../src/kernel/db/engine.ts";
import { threadWatch } from "../../../src/kernel/db/threads.ts";
import { currentTurn, inTurn, turnWatch } from "../../../src/kernel/db/turn.ts";

let dir: string, db: Db;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "omem-watch-"));
  db = openDb(join(dir, "omem.db"));
  startDbThreads(db); resetDbStats(); startDbWatch();
  await exec(db, "create table n(id integer primary key, v integer not null)");
  await run(db, "insert into n(id, v) values(1, 0)");
});
afterEach(async () => { resetDbStats(); threadWatch.spent = turnWatch.seen = turnWatch.again = undefined; vi.restoreAllMocks(); await stopDbThreads(db); db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
/** Counts for about as long as asked, whatever the machine. */
const slowly = async (ms: number) => { const t = performance.now(); await all(db, SLOW, 200_000); const each = performance.now() - t; return Math.max(200_000, Math.round((200_000 * ms) / each)); };
const SLOW = "with recursive c(x) as (select 1 union all select x + 1 from c where x < ?) select count(*) n from c";

it("占用期间就能看出单次等待、连续查询和排队，诊断本身不查库", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const read = vi.spyOn(dbThreads(db)!, "read");
  resetDbStats();
  vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
  startDbWatch();
  let releaseFirst!: () => void, releaseNext!: () => void;
  const first = new Promise<void>(r => { releaseFirst = r; });
  const next = new Promise<void>(r => { releaseNext = r; });
  const work = dbTurn(async () => {
    await inTurn(currentTurn()!, "select 'sensitive' from n where id = 98765", () => first);
    await dbTurn(() => inTurn(currentTurn()!, "select v from n where who = ? -- private", () => next));
  });
  const waiting = dbAfter(() => {});
  try {
    expect(dbStats().holding).toBeUndefined();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(dbStats().holding).toMatchObject({ started: 1, settled: 0, waiting: 1, latest: "select n" });
    expect(warn.mock.calls).toHaveLength(1);
    releaseFirst();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(dbStats().holding).toMatchObject({ started: 2, settled: 1, waiting: 1, latest: "select n" });
    expect(warn.mock.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(warn.mock.calls).toHaveLength(2);
    expect(JSON.stringify([dbStats().holding, warn.mock.calls])).not.toMatch(/sensitive|98765|private/);
    expect(read).not.toHaveBeenCalled();
  } finally {
    releaseFirst();
    releaseNext();
    await Promise.all([work, waiting]);
    resetDbStats();
    vi.useRealTimers();
  }
  expect(dbStats().holding).toBeUndefined();
}, 10_000);

it("a few slow queries at once do not keep the small ones waiting", async () => {
  const size = await slowly(1500), over: string[] = [];
  const slow = [1, 2, 3].map((n) => all(db, `${SLOW} -- ${n}`, size).then(() => over.push("slow")));
  await one(db, "select v from n where id = 1").then(() => over.push("small"));
  expect(over).toEqual(["small"]);
  expect(dbThreads(db)!.queued().readers.length).toBe(4);
  await Promise.all(slow);
}, 60_000);

it("whoever holds the turn goes before those who only read, and has a reader even when all are at something slow", async () => {
  const read = vi.spyOn(dbThreads(db)!, "read"), sql = "select v from n where id = 1";
  await one(db, sql);
  await dbRead(() => one(db, sql));
  await dbTurn(() => one(db, sql));
  expect(read.mock.calls.map((c) => c[3])).toEqual([false, false, true]);

  vi.useFakeTimers();
  try {
    let made = 0;
    const ends: (() => void)[] = [], order: string[] = [];
    const readers = new Readers(() => (made++, { close: async () => {} }));
    const slow = Array.from({ length: 8 }, () => readers.use(() => new Promise<void>((end) => ends.push(end))));
    await vi.advanceTimersByTimeAsync(5000);
    const reads = [1, 2].map((n) => readers.use(async () => { order.push(`read ${n}`); }));
    await vi.advanceTimersByTimeAsync(5000);
    expect([made, order]).toEqual([8, []]);
    const turn = readers.use(async () => { order.push("turn"); }, true);
    await vi.advanceTimersByTimeAsync(250);
    await Promise.all([turn, ...reads]);
    expect([made, order]).toEqual([9, ["turn", "read 1", "read 2"]]);
    for (const end of ends) end();
    await Promise.all(slow);
    await readers.close();
  } finally { vi.useRealTimers(); }
});

it("counts queries, slow ones by name, and how long writers waited for each other", async () => {
  const size = await slowly(600), told = vi.spyOn(console, "warn").mockImplementation(() => {});
  takeDbWindow(); resetDbStats();
  await Promise.all([dbTurn(async () => { await all(db, SLOW, size); await run(db, "update n set v = 1"); }), run(db, "update n set v = v + 1")]);
  const seen = dbStats();
  expect(seen).toMatchObject({ queries: 3, slow: 1, turns: 2 });
  expect(seen.slowest).toEqual([expect.objectContaining({ name: expect.stringContaining("sql with recursive"), n: 1 })]);
  expect(seen.maxTurnMs).toBeGreaterThan(200);
  expect(seen.maxTurnWaitMs).toBeGreaterThan(200);
  expect(told).not.toHaveBeenCalled();
  expect(takeDbWindow().queries).toBe(3);
  expect(dbStats().queries).toBe(0);
  // What is really long is said, once in a while.
  threadWatch.spent!({ lane: "read", sql: "select 1", line: 0, thread: 1, work: 5000 });
  threadWatch.spent!({ lane: "read", sql: "select 1", line: 0, thread: 1, work: 5000 });
  turnWatch.seen!({ waited: 0, held: 4000, last: "update n", from: "\n    at dbTurn (/opt/omem/src/kernel/db/turn.ts:1:2)\n    at tick (/opt/omem/src/context/wiki/jobs/pages.ts:30:4)\n    at Timeout._onTimeout (file:///opt/omem/dist/src/main.js:5:6)" });
  expect(told.mock.calls.map((c) => c[0])).toEqual([expect.stringMatching(/一条查询跑了 5\.0 秒.*select 1/), expect.stringMatching(/占了 4\.0 秒.*update n；起头的：tick src\/context\/wiki\/jobs\/pages\.ts:30 ← Timeout\._onTimeout src\/main\.js:5$/)]);
  // The real thing names where it was started, which is here.
  const from: (string | undefined)[] = [];
  turnWatch.seen = (t) => from.push(t.from);
  await dbTurn(() => run(db, "update n set v = 0"));
  expect(from[0]).toContain("db-watch.test.ts");
  // A timer's stack has none of our code in it: where it was set up.
  from.length = 0;
  setTimeout(oneAtATime(() => run(db, "update n set v = 1")), 1);
  await new Promise((r) => setTimeout(r, 50));
  expect(from[0]).toContain("db-watch.test.ts");
  await dbRead(() => run(db, "update n set v = 2"));
  expect(dbStats().startedOver).toEqual([{ write: "sql update n set v = 2", n: 1 }]);
}, 60_000);
