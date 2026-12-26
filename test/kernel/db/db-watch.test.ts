import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { all, dbRead, dbThreads, dbTurn, oneAtATime, exec, one, openDb, run, startDbThreads, stopDbThreads, type Db } from "../../../src/core/db.ts";
import { dbStats, resetDbStats, startDbWatch, takeDbWindow } from "../../../src/kernel/base/diagnostics/db-watch.ts";
import { threadWatch } from "../../../src/kernel/db/threads.ts";
import { turnWatch } from "../../../src/kernel/db/turn.ts";

let dir: string, db: Db;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "omem-watch-"));
  db = openDb(join(dir, "omem.db"));
  startDbThreads(db); resetDbStats(); startDbWatch();
  await exec(db, "create table n(id integer primary key, v integer not null)");
  await run(db, "insert into n(id, v) values(1, 0)");
});
afterEach(async () => { threadWatch.spent = turnWatch.seen = turnWatch.again = undefined; vi.restoreAllMocks(); await stopDbThreads(db); db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
/** Counts for about as long as asked, whatever the machine. */
const slowly = async (ms: number) => { const t = performance.now(); await all(db, SLOW, 200_000); const each = performance.now() - t; return Math.max(200_000, Math.round((200_000 * ms) / each)); };
const SLOW = "with recursive c(x) as (select 1 union all select x + 1 from c where x < ?) select count(*) n from c";

it("a few slow queries at once do not keep the small ones waiting", async () => {
  const size = await slowly(1500), over: string[] = [];
  const slow = [1, 2, 3].map((n) => all(db, `${SLOW} -- ${n}`, size).then(() => over.push("slow")));
  await one(db, "select v from n where id = 1").then(() => over.push("small"));
  expect(over).toEqual(["small"]);
  expect(dbThreads(db)!.queued().readers.length).toBe(4);
  await Promise.all(slow);
}, 60_000);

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
