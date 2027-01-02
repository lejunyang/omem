import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { all, iterate, one, run, SCHEMA_VERSION, sqliteExec, tx } from "../../../../src/core/db.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { cleanupFetched, mergeLibrary, type Fetched } from "../../../../src/kernel/peers/pull.ts";
import { importDatabase } from "../../../../src/kernel/peers/pull-snapshot.ts";
import { BATCH_BYTES, rowBatches } from "../../../../src/kernel/peers/secure/batches.ts";
import { chatLines, createMappings } from "../../../../src/kernel/peers/secure/mappings.ts";
import { importArea } from "../../../../src/kernel/peers/secure/resume.ts";
import { sqliteTestApp } from "../../../helpers.ts";
import { entry, pair } from "../entries/fixtures.ts";
import { fixtureExport } from "./fixture.ts";

it("接收工作库及其回滚日志都加密，关闭连接后删除，正文按字节和行数分批", async () => {
  const app = await sqliteTestApp(), { dir, release } = importArea(app);
  const marker = "sample-private-document-contents";
  try {
    const s = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "plan.md", title: "计划", text: marker.repeat(150) });
    const received = await fixtureExport(app.home, dir, { selection: { parts: [], strip: true } });
    const { db } = received!;
    try {
      const [file] = readdirSync(dir);
      expect(file).toMatch(/\.enc$/);
      const path = join(dir, file);
      if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(await one(db, "pragma cache_size")).toEqual({ cache_size: -4096 });
      expect(await one(db, "pragma temp_store")).toEqual({ temp_store: 2 });
      expect(await one(db, "select text from sources where id=?", s.id)).toEqual({ text: marker.repeat(150) });
      await tx(db, async () => {
        await run(db, "update sources set text='' where id=?", s.id);
        for (const name of [path, path + "-journal"]) {
          const data = readFileSync(name);
          expect(data.length).toBeGreaterThan(4096);
          expect(data.includes(marker)).toBe(false);
          expect(data.includes("SQLite format 3")).toBe(false);
        }
      });
      const lengths: number[] = [];
      const sql = `with recursive n(i) as (values(1) union all select i+1 from n where i<520)
        select i,zeroblob(case when i=260 then ? when i in (261,262) then ? else 0 end) as data from n`;
      let next = 1;
      for await (const rows of rowBatches(db, sql, BATCH_BYTES + 1, BATCH_BYTES / 2)) {
        lengths.push(rows.length);
        for (const row of rows) expect(row.i).toBe(next++);
        expect(rows.length).toBeLessThanOrEqual(256);
        if (rows.length > 1) expect(rows.reduce((n, r) => n + (r.data as Uint8Array).length + 8, 0)).toBeLessThanOrEqual(BATCH_BYTES);
      }
      expect(next).toBe(521);
      expect(lengths).toContain(256);
      expect(lengths).toContain(1);
    } finally { db.close(); }
    expect(readdirSync(dir)).toEqual([]);
  } finally { release(); app.db.close(); }
});

it("后一个批次失败时，本机前面已写的表和批次一起回滚", async () => {
  const local = await sqliteTestApp(), remote = await sqliteTestApp();
  const { dir, release } = importArea(local);
  const fetched: Fetched = { dbDir: dir, libraryDir: join(dir, "library"), filesDir: join(dir, "files"), fetchedFiles: [], release };
  try {
    const task = await createRun(remote, { userId: "owner", kind: "heartbeat", title: "测试任务" });
    await tx(remote.db, async () => {
      for (let i = 0; i < 620; i++)
        await run(remote.db, "insert into run_events(run_id,seq,at,type,data) values(?,?,?,?,?)", task.id, i + 1000, new Date().toISOString(), "sample", "{}");
    });
    await sqliteExec(local.db, `create trigger stop_late before insert on run_events
      when new.seq=1600 and exists(select 1 from run_events where run_id=new.run_id and seq=1000)
      begin select raise(abort,'late batch'); end`);
    fetched.database = await fixtureExport(remote.home, dir, { selection: { parts: [], strip: true } });
    await expect(mergeLibrary(local, fetched)).rejects.toThrow("late batch");
    expect(await one(local.db, "select 1 from runs where id=?", task.id)).toBeUndefined();
    expect(await one(local.db, "select 1 from run_events where run_id=?", task.id)).toBeUndefined();
  } finally { cleanupFetched(fetched); local.db.close(); remote.db.close(); }
  expect(existsSync(dir)).toBe(false);
});

it("新条目在首批，旧条目的撤销在末批，先让出唯一的有效位置", async () => {
  const { local, remote } = await pair();
  const { dir, release } = importArea(local);
  const fetched: Fetched = { dbDir: dir, libraryDir: join(dir, "library"), filesDir: join(dir, "files"), fetchedFiles: [], release };
  try {
    const spec = { spaceId: "personal", kind: "doc" as const, uri: "test.md", title: "文档", text: "示例" };
    const mine = await upsertSource(local, spec), theirs = await upsertSource(remote, spec);
    await entry(local, "entry-local", mine.id, -10_000);
    await entry(remote, "entry-peer", theirs.id, -20_000);
    await tx(remote.db, async () => {
      for (let i = 0; i < 300; i++)
        await run(remote.db, "insert into source_entries(id,space_id,source_id,created_by,created_at,revoked_at) values(?,?,?,?,?,?)",
          "revoked-" + i, "shop", theirs.id, "owner", "2026-01-01", "2026-01-02");
    });
    fetched.database = await fixtureExport(remote.home, dir, { selection: { parts: [], strip: true } });
    const report = await mergeLibrary(local, fetched);
    expect(report.source_entries).toEqual({ added: 301, updated: 1, kept: 0 });
    expect(await all(local.db, "select id,source_id from source_entries where revoked_at is null")).toEqual([{ id: "entry-peer", source_id: mine.id }]);
    expect(await one(local.db, "select revoked_at from source_entries where id='entry-local'")).toEqual({ revoked_at: expect.any(String) });
  } finally { cleanupFetched(fetched); local.db.close(); remote.db.close(); }
});

it("预览在加密副本里合并，本机连接只读也能完成", async () => {
  const local = await sqliteTestApp(), remote = await sqliteTestApp();
  const { dir, release } = importArea(local);
  const fetched: Fetched = { dbDir: dir, libraryDir: join(dir, "library"), filesDir: join(dir, "files"), fetchedFiles: [], release };
  try {
    const task = await createRun(remote, { userId: "owner", kind: "heartbeat", title: "预览任务" });
    await run(remote.db, "insert into run_events(run_id,seq,at,type,data) values(?,?,?,?,?)",
      task.id, 1000, new Date().toISOString(), "sample", JSON.stringify({ text: "preview-only-event".repeat(40_000) }));
    fetched.database = await fixtureExport(remote.home, dir, { selection: { parts: [], strip: true, preview: true } });
    await sqliteExec(local.db, "pragma query_only = on");
    const report = await mergeLibrary(local, fetched, { dryRun: true });
    expect(report.run_events.added).toBe(1);
    expect(await one(local.db, "select 1 from runs where id=?", task.id)).toBeUndefined();
    expect(readdirSync(dir)).toEqual([expect.stringMatching(/\.enc$/)]);
    expect(readFileSync(join(dir, readdirSync(dir)[0])).includes("preview-only-event")).toBe(false);
  } finally { cleanupFetched(fetched); local.db.close(); remote.db.close(); }
});

it("取到合法批次后遇到非法表，关闭并删除临时库", async () => {
  const app = await sqliteTestApp(), { dir, release } = importArea(app);
  async function* records() {
    yield ["table", "run_events", ["run_id", "seq", "at", "type", "data"]];
    yield ["rows", [["sample", 1, "2026-01-01", "sample", "{}"]]];
    yield ["table", "kv", ["key", "value"]];
  }
  try {
    await expect(importDatabase(records(), SCHEMA_VERSION, { parts: [] }, dir)).rejects.toThrow("未授权的表");
    expect(readdirSync(dir)).toEqual([]);
  } finally { release(); app.db.close(); }
});

it("还没升级的设备多带来的几张旧表跳过，别的照收", async () => {
  const app = await sqliteTestApp(), { dir, release } = importArea(app);
  async function* records() {
    yield ["table", "ask_vectors", ["id", "target_type", "target_id", "space_id", "ask"]];
    yield ["rows", [[1, "memory", "m1", "personal", "退款走哪"]]];
    yield ["table", "page_rowids", ["rid", "id"]];
    yield ["table", "run_events", ["run_id", "seq", "at", "type", "data"]];
    yield ["rows", [["sample", 1, "2026-01-01", "sample", "{}"]]];
    yield ["end-database"];
  }
  try {
    const { db } = await importDatabase(records(), 345, { parts: [] }, dir);
    try { expect(await all(db, "select run_id, seq from run_events")).toEqual([{ run_id: "sample", seq: 1 }]); } finally { db.close(); }
  } finally { release(); app.db.close(); }
});

it("编号映射超过缓存仍能换算引用，后批里的父记录可满足前批外键", async () => {
  const local = await sqliteTestApp(), remote = await sqliteTestApp();
  const { dir, release } = importArea(local);
  const fetched: Fetched = { dbDir: dir, libraryDir: join(dir, "library"), filesDir: join(dir, "files"), fetchedFiles: [], release };
  try {
    const task = await createRun(remote, { userId: "owner", kind: "heartbeat", title: "跨批引用" });
    for (const [app, prefix] of [[local, "here"], [remote, "there"]] as const) {
      await tx(app.db, async () => {
        for (let i = 0; i < 620; i++) await run(app.db, `insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at)
          values(?,'personal','doc',?,'示例','demo','正文','2026-01-01','2026-01-01')`, `${prefix}-${i}`, `note-${i}.md`);
      });
    }
    await tx(remote.db, async () => {
      await sqliteExec(remote.db, "pragma defer_foreign_keys = on");
      for (let i = 0; i < 620; i++) {
        await run(remote.db, `insert into decision_plan_layers(id,task,scope,scope_id,patch,status,"by",by_user,reason,created_at,replaces)
          values(?,?,'global','','{}','active','user','owner','示例','2026-01-01',?)`, `plan-${i}`, `task-${i}`, i === 0 ? "plan-619" : null);
        await run(remote.db, "insert into run_events(run_id,seq,at,type,data) values(?,?,?,?,?)", task.id, 1000 + i,
          "2026-01-01", "sample", JSON.stringify({ ref: `src:there-${i}#L3` }));
      }
    });
    fetched.database = await fixtureExport(remote.home, dir, { selection: { parts: [], strip: true, own: true } });
    await mergeLibrary(local, fetched, { own: true });
    expect(await one(local.db, "select replaces from decision_plan_layers where id='plan-0'")).toEqual({ replaces: "plan-619" });
    expect(await one(local.db, `select count(*) n from run_events where run_id=?
      and json_extract(data,'$.ref')='src:here-'||(seq-1000)||'#L3'`, task.id)).toEqual({ n: 620 });
  } finally { cleanupFetched(fetched); local.db.close(); remote.db.close(); }
});

it("长聊天按引用范围取行号，跨页、引用条目和缓存淘汰都能换算", async () => {
  const app = await sqliteTestApp(), { dir, release } = importArea(app);
  try {
    const received = await fixtureExport(app.home, dir, { selection: { parts: [], strip: true } });
    const { db } = received!;
    try {
      await createMappings(db);
      const lines = chatLines(db);
      const positions = Array.from({ length: 100_000 }, (_, i) => i + 2);
      positions[4096] = 1;
      await tx(db, async () => {
        await lines.set("chat", positions);
        await lines.link("entry", "chat");
      });
      expect(await lines.range("chat", 100_000, 100_001)).toEqual([100_001, 100_001]);
      expect(await lines.range("entry", 4096, 4098)).toEqual([1, 4099]);
      expect(await lines.range("entry", 4097, 4097)).toEqual([1, 1]);
      expect(await lines.range("other", 4097, 4097)).toBeUndefined();
      expect(await lines.range("chat", 100_001, 100_002)).toBeUndefined();
    } finally { db.close(); }
  } finally { release(); app.db.close(); }
});

it("同一条改写语句循环用，正在遍历的语句不借给另一个查询", async () => {
  const app = await sqliteTestApp(), { dir, release } = importArea(app);
  try {
    const received = await fixtureExport(app.home, dir, { selection: { parts: [], strip: true } });
    const { db } = received!;
    const prepared = vi.spyOn(db, "prepare");
    try {
      const update = "update kv set value=? where key='count'";
      await tx(db, async () => {
        await run(db, "insert into kv(key,value) values('count','0')");
        for (let i = 1; i <= 5000; i++) await run(db, update, String(i));
      });
      expect(prepared.mock.calls.filter(([sql]) => sql === update)).toHaveLength(1);
      expect(await one(db, "select value from kv where key='count'")).toEqual({ value: "5000" });

      // A wide record must reach an event-loop boundary without needing
      // thousands of other rows first, so native cleanup can run.
      let yielded = false;
      setImmediate(() => { yielded = true; });
      expect(await one(db, "select length(?) as n", Buffer.alloc(BATCH_BYTES))).toEqual({ n: BATCH_BYTES });
      expect(yielded).toBe(true);

      const sql = "select ? as n union all select ? as n";
      const first = iterate(db, sql, 1, 2);
      try {
        expect((await first.next()).value).toEqual({ n: 1 });
        expect(await one(db, sql, 3, 4)).toEqual({ n: 3 });
        expect((await first.next()).value).toEqual({ n: 2 });
      } finally { await first.return(undefined); }
      expect(await all(db, sql, 5, 6)).toEqual([{ n: 5 }, { n: 6 }]);
      expect(prepared.mock.calls.filter(([text]) => text === sql)).toHaveLength(2);
    } finally { prepared.mockRestore(); db.close(); }
  } finally { release(); app.db.close(); }
});
