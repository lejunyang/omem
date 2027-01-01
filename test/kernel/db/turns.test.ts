import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { all, apart, dbAfter, dbEvent, dbLater, dbRead, exec, inTx, iterate, one, openDb, run, setKv, startDbThreads, stopDbThreads, tx, dbBegun, dbStart, dbTurn, withinTx, type Db } from "../../../src/core/db.ts";
import { turnsIdle, turnWatch } from "../../../src/kernel/db/turn.ts";
import { isDbBusy } from "../../../src/kernel/db/busy.ts";
import { openSqliteFile } from "../../../src/kernel/db/sync.ts";

const later = (ms = 1) => new Promise<void>((r) => setTimeout(r, ms));

describe.each([["on threads", true], ["where it is asked", false]])("queries %s", (_, threads) => {
  let dir: string, db: Db;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "omem-turn-"));
    db = openDb(join(dir, "omem.db"));
    expect(threads ? startDbThreads(db) : false).toBe(threads);
    await exec(db, "create table n(id integer primary key, v integer not null, who text)");
    await run(db, "insert into n(id, v) values(1, 0)");
  });
  afterEach(async () => { await later(5); expect(turnsIdle()).toBe(true); await stopDbThreads(db); db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const value = async () => (await one<{ v: number }>(db, "select v from n where id = 1"))!.v;
  it("写入超大行号后，后续修改只执行一次并保留精确行号", async () => {
    const large = 2n ** 53n + 1n;
    await dbTurn(async () => {
      const inserted = await run(db, "insert into n(id, v) values(?, 0)", large);
      expect(inserted).toEqual({ changes: 1, lastInsertRowid: large });
      // UPDATE 和 DELETE 也会带回这条连接上最后插入的行号。
      const changed = await run(db, "update n set v = v + 1 where id = 1");
      expect(changed).toEqual({ changes: 1, lastInsertRowid: large });
      expect(await run(db, "delete from n where id = 0")).toEqual({ changes: 0, lastInsertRowid: large });
      expect(await value()).toBe(1);
      expect(await run(db, "insert into n(id, v) values(2, 0)")).toEqual({ changes: 1, lastInsertRowid: 2 });
    });
  });
  const add = async () => { const v = await value(); await run(db, "update n set v = ? where id = 1", v + 1); };

  it("answers as the driver does: rows, one row, none, changes, errors with their codes", async () => {
    expect(await all(db, "select id, v from n")).toEqual([{ id: 1, v: 0 }]);
    expect(await one(db, "select id from n where id = ?", 9)).toBeUndefined();
    expect((await run(db, "insert into n(id, v) values(2, 5)")).changes).toBe(1);
    expect(await one(db, "insert into n(id, v) values(3, 7) returning v")).toEqual({ v: 7 });
    expect(await setKv(db, "k", "1", false)).toBe(true);
    expect(await setKv(db, "k", "2", false)).toBe(false);
    const e = await run(db, "insert into n(id, v) values(1, 1)").catch((e: unknown) => e) as Error & { errcode: number; code: string };
    expect(e).toBeInstanceOf(Error);
    expect(e.errcode & 0xff).toBe(19);
    if (threads) expect(e.stack).toContain("turns.test.ts");
    await expect(all(db, "select nothing")).rejects.toThrow("nothing");
    // Node 26 binds undefined as NULL. An integer outside SQLite's range is invalid on both drivers.
    await expect(one(db, "select ? v", 2n ** 70n)).rejects.toMatchObject({ code: "ERR_INVALID_ARG_VALUE" });
  });

  it("without a turn two can read the same and one is lost; with it none is", async () => {
    await Promise.all(Array.from({ length: 20 }, () => dbTurn(add)));
    expect(await value()).toBe(20);
    // A write by itself does not slip into another's turn either.
    const slow = dbTurn(async () => { const v = await value(); await all(db, "select 1"); await run(db, "update n set v = ? where id = 1", v + 1); });
    const other = run(db, "update n set v = v + 100 where id = 1");
    await Promise.all([slow, other]);
    expect(await value()).toBe(121);
  });

  it("what comes round by itself later waits until the turn that set it up is through with its queries; what is started there does not", async () => {
    const said: string[] = [];
    let after!: Promise<void>;
    await dbTurn(async () => {
      queueMicrotask(() => { after = dbAfter(async () => { await value(); said.push("comes round"); }); });
      dbEvent(async () => { await value(); said.push("event"); });
      dbLater(async () => { await value(); said.push("part of it"); });
      await value();
      said.push("goes on");
      await add();
      said.push("done");
    });
    await after;
    expect(said).toEqual(["part of it", "goes on", "done", "event", "comes round"]);
  });

  it("keeps its turn while a query is under way that had to wait for something it started", async () => {
    const said: string[] = [];
    await Promise.all([dbTurn(async () => {
      dbLater(value);
      // Long enough for others to get in, were it not counted as being at the database.
      await all(db, "with recursive c(x) as (select 1 union all select x + 1 from c where x < 300000) select count(*) from c");
      said.push("read");
      await run(db, "update n set v = 1 where id = 1");
      said.push("written");
    }), dbTurn(async () => { await value(); said.push("other"); })]);
    expect(said).toEqual(["read", "written", "other"]);
  });

  it("whatever is mixed in it, nobody else gets between the queries of a turn that waits for nothing else", async () => {
    let seed = 7, adds = 0;
    const roll = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const log: number[] = [], queues: Promise<unknown>[] = [];
    /** One thing after another, as code does: reads, adds, parts started and left, parts side by side, transactions. */
    const work = async (who: number, depth: number): Promise<void> => {
      for (let i = 1 + roll(4); i--;) {
        const what = roll(depth ? 7 : 3);
        if (what === 0) { await value(); log.push(who); }
        else if (what <= 2) { adds++; await add(); log.push(who); }
        else if (what === 3) dbLater(() => work(who, depth - 1));
        else if (what === 4) await Promise.all([1, 2, 3].map(() => dbTurn(() => work(who, depth - 1))));
        else if (what === 5) await withinTx(db, () => work(who, 0));
        else queues.push(dbAfter(() => work(-who - roll(1000) * 1000, 1)));
      }
    };
    await Promise.all(Array.from({ length: 60 }, (_, i) => dbTurn(() => work(i + 1, 3))));
    for (let n = 0; n < queues.length; n = queues.length) await Promise.all(queues);
    for (let quiet = 0; quiet < 5; quiet = turnsIdle() ? quiet + 1 : 0) await later(0);
    // Each comes once, in one piece, and no addition is lost.
    const pieces = log.filter((who, i) => who !== log[i - 1]);
    expect(pieces).toHaveLength(new Set(pieces).size);
    expect(await value()).toBe(adds);
    expect(log.length).toBeGreaterThan(200);
  }, 60_000);

  it("what only reads waits for nobody, and starts over in a turn when it comes to a write", async () => {
    const said: string[] = [], left: Promise<unknown>[] = [];
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    await Promise.all([value(), value(), value()]); // the threads that read are up
    // Somebody is at a run of writes; whoever only reads is through before that is over.
    const writer = dbTurn(async () => { await add(); go(); for (let i = 0; i < 20; i++) await add(); said.push("writer"); });
    await gate;
    expect(await dbRead(async () => { await value(); await value(); said.push("reader"); return "seen"; })).toBe("seen");
    await writer;
    if (threads) expect(said).toEqual(["reader", "writer"]);
    // Twenty that add one after having looked: each starts over and holds, whether it says so, swallows it or uses a transaction.
    let tries = 0;
    await Promise.all(Array.from({ length: 21 }, (_, i) => dbRead(async () => {
      tries++;
      const v = await value();
      if (i % 3 === 0) await run(db, "update n set v = ? where id = 1", v + 1);
      else if (i % 3 === 1) await run(db, "update n set v = ? where id = 1", v + 1).catch(() => {});
      else await tx(db, () => run(db, "update n set v = ? where id = 1", v + 1));
    })));
    expect(await value()).toBe(42);
    expect(tries).toBe(42);
    // What it starts with a turn of its own writes, then and later, and does not make it start over.
    tries = 0;
    await dbRead(async () => { tries++; left.push(dbTurn(async () => { await add(); await later(5); await add(); }), (async () => { await later(5); await run(db, "update n set v = v + 10 where id = 1"); })()); await value(); });
    await Promise.all(left);
    expect(tries).toBe(1);
    expect(await value()).toBe(54);
    await expect(dbRead(async () => { await value(); throw new Error("no such page"); })).rejects.toThrow("no such page");
    // In a turn already it is part of that.
    expect(await dbTurn(() => dbRead(async () => { await add(); return value(); }))).toBe(55);
  });

  it("an event nobody waits for says what went wrong and is over", async () => {
    const failed: unknown[] = [], was = turnWatch.failed;
    turnWatch.failed = (e) => failed.push((e as Error).message);
    try {
      dbEvent(async () => { await run(db, "insert into n(id, v) values(1, 1)"); });
      await expect(dbAfter(async () => { await value(); throw new Error("known to who asked"); })).rejects.toThrow("known to who asked");
      expect(failed).toEqual([expect.stringContaining("UNIQUE")]);
    } finally { turnWatch.failed = was; }
  });

  it("lets others in while it waits for something else, and holds again from its next query on", async () => {
    const said: string[] = [];
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const first = dbTurn(async () => { await value(); said.push("first reads"); await gate; await value(); said.push("first again"); await add(); });
    const second = dbTurn(async () => { await value(); said.push("second"); await add(); go(); });
    await Promise.all([first, second]);
    expect(said).toEqual(["first reads", "second", "first again"]);
    expect(await value()).toBe(2);
  });

  it("two that wait for each other both end", async () => {
    let a!: () => void, b!: () => void;
    const pa = new Promise<void>((r) => (a = r)), pb = new Promise<void>((r) => (b = r));
    await Promise.all([
      dbTurn(async () => { await add(); a(); await pb; await add(); }),
      dbTurn(async () => { await add(); b(); await pa; await add(); }),
    ]);
    expect(await value()).toBe(4);
  });

  it("takes the turns inside one one after the other, and goes on after what it started has begun", async () => {
    await dbTurn(() => Promise.all(Array.from({ length: 10 }, () => dbTurn(add))));
    expect(await value()).toBe(10);
    let end!: Promise<void>;
    const saw = await dbTurn(async () => {
      end = dbTurn(async () => { await add(); await add(); await later(5); await add(); });
      return await value();
    });
    // Its first stretch is over before the starter's next query; the rest comes when it comes.
    expect(saw).toBe(12);
    await end;
    expect(await value()).toBe(13);
  });

  it("what was started and left running does not get in between later on", async () => {
    const said: string[] = [], left: Promise<void>[] = [];
    let goOn!: () => void;
    const started = new Promise<void>((go) => { goOn = go; });
    await dbTurn(async () => {
      for (const who of ["a", "b", "c"]) left.push(dbTurn(async () => { await value(); said.push(who); await started; for (let i = 0; i < 3; i++) { await add(); said.push(who); await later(1); } }));
      await value();
      said.push("goes on");
      goOn();
      await later(10);
      // Back with a run of queries of its own: the ones it left running wait until it is through.
      for (let i = 0; i < 30; i++) { await add(); said.push("mine"); }
    });
    await Promise.all(left);
    expect(said.slice(0, 4)).toEqual(["a", "b", "c", "goes on"]);
    expect(said.lastIndexOf("mine") - said.indexOf("mine")).toBe(29);
    expect(await value()).toBe(39);
  });

  it("goes on by itself when who started it is done", async () => {
    let end!: Promise<unknown>;
    await dbTurn(async () => { end = Promise.all([dbTurn(async () => { await add(); await later(3); await add(); }), dbTurn(async () => { await add(); await later(1); await add(); })]); });
    await Promise.all([end, dbTurn(add), dbTurn(add)]);
    expect(await value()).toBe(6);
  });

  it("what was started has done its first stretch before one goes on, in a turn or outside any", async () => {
    let done = false;
    const start = async () => { void dbTurn(async () => { await add(); await add(); await later(150); await add(); done = true; }); await dbBegun(); return value(); };
    expect(await start()).toBe(2);
    expect(done).toBe(false);
    expect(await dbTurn(start)).toBe(4);
    // One that fails or ends at once has nothing more to wait for, and without any there is nothing.
    void dbTurn(() => { throw new Error("at once"); }).catch(() => {}); await dbBegun();
    void dbTurn(() => {}); await dbBegun(); await dbBegun();
    // What fails in it is the caller's, what fails later is written down.
    await expect(dbStart(async () => { await value(); throw new Error("first"); })).rejects.toThrow("first");
    const told: unknown[] = [], failed = turnWatch.failed;
    turnWatch.failed = (e) => told.push((e as Error).message);
    await dbStart(async () => { await later(5); throw new Error("later"); });
    await later(20);
    turnWatch.failed = failed;
    expect(told).toEqual(["later"]);
    // Behind somebody else's turn it is still the first stretch that is waited for.
    void dbTurn(async () => { await add(); await all(db, "select 1"); await add(); });
    expect(await start()).toBe(8);
    await later(400);
    expect(await value()).toBe(11);
  });

  it("a timer or an event that was set up in a turn comes after it, also between its read and its write", async () => {
    let end!: Promise<unknown>, fired = false;
    await dbTurn(async () => {
      const v = await value();
      end = new Promise((r) => setTimeout(() => { fired = true; r(dbAfter(add)); }));
      // Until it has come round: at once where every query is a thread's, never where they are asked here.
      for (let i = 0; i < 5000 && !fired; i++) await value();
      expect(fired).toBe(threads);
      await run(db, "update n set v = ? where id = 1", v + 1);
    });
    await end;
    expect(await value()).toBe(2);
  });

  it("what a turn set up is on its own once that is over, dbTurn or not", async () => {
    let over!: () => void, end!: Promise<unknown>;
    const done = new Promise<void>((r) => { over = r; });
    await dbTurn(async () => { await add(); end = done.then(() => dbTurn(add)); await add(); });
    over();
    void apart(() => dbTurn(add));
    await end;
    await dbTurn(() => {});
    expect(await value()).toBe(4);
  });

  it("a transaction is all or nothing, and nobody else's queries come into it", async () => {
    await expect(tx(db, async () => { await add(); expect(inTx(db)).toBe(true); throw new Error("no"); })).rejects.toThrow("no");
    expect(inTx(db)).toBe(false);
    expect(await value()).toBe(0);
    let outside!: Promise<number>;
    await tx(db, async () => {
      await add();
      outside = apart(value);
      expect(await value()).toBe(1);
      await withinTx(db, add);
      await expect(tx(db, async () => { await add(); throw new Error("part"); })).rejects.toThrow("part");
      expect(await value()).toBe(2);
    });
    // Seen before or after, never half.
    expect([0, 2]).toContain(await outside);
    expect(await value()).toBe(2);
    await Promise.all(Array.from({ length: 10 }, () => tx(db, add)));
    expect(await value()).toBe(12);
  });

  it("a transaction that waits for something else keeps the others out and does not lock up with them", async () => {
    const said: string[] = [], was = turnWatch.idleInTx;
    turnWatch.idleInTx = (last) => { said.push(last); };
    try {
      const slow = tx(db, async () => {
        const v = await value();
        await later(30);
        await dbTurn(async () => { await later(30); await run(db, "update n set v = ? where id = 1", v + 1); });
      });
      await later(10);
      // A write by itself, one in a turn and another transaction: all of them come after it.
      await Promise.all([slow, run(db, "update n set v = v + 10 where id = 1"), dbTurn(add), tx(db, add)]);
      expect(await value()).toBe(13);
      expect(new Set(said)).toEqual(new Set(["select v from n where id = 1"]));
    } finally { turnWatch.idleInTx = was; }
  });

  it("a write that fails does not take its neighbours with it", async () => {
    const r = await Promise.allSettled([run(db, "insert into n(id, v) values(5, 1)"), run(db, "insert into n(id, v) values(1, 1)"), run(db, "insert into n(id, v) values(6, 1)")]);
    expect(r.map((x) => x.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect((await all(db, "select id from n order by id")).map((x) => x.id)).toEqual([1, 5, 6]);
  });

  it("reads row by row, and stops half-way without leaving anything open", async () => {
    await tx(db, async () => { for (let i = 10; i < 5010; i++) await run(db, "insert into n(id, v) values(?, ?)", i, i); });
    let sum = 0, n = 0;
    for await (const r of iterate<{ v: number }>(db, "select v from n where id >= 10")) { sum += r.v; n++; }
    expect([n, sum]).toEqual([5000, (10 + 5009) * 2500]);
    for await (const r of iterate<{ v: number }>(db, "select v from n order by id")) if (r.v === 12) break;
    await expect((async () => { for await (const _ of iterate(db, "select broken from n")) void _; })()).rejects.toThrow("broken");
    expect((await all(db, "select id from n")).length).toBe(5001);
  });

  it("says that the database was busy so that it can be tried again", async () => {
    const other = openSqliteFile(join(dir, "omem.db"), { timeout: 0 });
    other.exec("begin immediate");
    if (!threads) db.exec("pragma busy_timeout = 0");
    const wait = dbTurn(add).then(() => null, (e: unknown) => e);
    if (threads) { await later(50); other.exec("rollback"); expect(await wait).toBeNull(); }
    else { expect(isDbBusy(await wait)).toBe(true); other.exec("rollback"); }
    other.close();
  });
});
