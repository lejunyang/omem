import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { exec, openDb, openSqliteFile, run, sqliteExec, sqliteFilePath, sqliteFunction, sqliteOne, walFileBytes, walFrameBytes, type Db } from "../../../src/core/db.ts";
import { healthReport } from "../../../src/kernel/base/diagnostics/health.ts";
import { sqliteCheckpoint } from "../../../src/kernel/db/sqlite-file.ts";
import { loopStats, resetLoopStats, startLoopMonitor, stopLoopMonitor } from "../../../src/kernel/base/diagnostics/loop-monitor.ts";
import { startWalCheckpoints, stopWalCheckpoints, walCheckpointStatus, walCheckpointWorkerForTests, walHealth } from "../../../src/kernel/db/wal-checkpoint.ts";
import { sqliteTestApp } from "../../helpers.ts";

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
async function until(check: () => boolean, ms = 15_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(20);
  }
}
const busy = (ms: number) => { const end = performance.now() + ms; while (performance.now() < end); };

const apps: Awaited<ReturnType<typeof sqliteTestApp>>[] = [];
const dirs: string[] = [];
const dbs: Db[] = [];
async function app() {
  const a = await sqliteTestApp();
  apps.push(a);
  return a;
}
function scratchDb() {
  const dir = mkdtempSync(join(tmpdir(), "omem-wal-"));
  dirs.push(dir);
  const db = openDb(join(dir, "omem.db"));
  dbs.push(db);
  return db;
}
afterEach(async () => {
  stopLoopMonitor();
  resetLoopStats();
  vi.restoreAllMocks();
  for (const a of apps.splice(0)) {
    await stopWalCheckpoints(a);
    if (a.db.isOpen) a.db.close();
    rmSync(a.home, { recursive: true, force: true });
  }
  for (const db of dbs.splice(0)) if (db.isOpen) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** `rounds` transactions of about 40 KB each. */
async function writeRounds(db: Db, rounds: number) {
  await exec(db, "create table if not exists filler(id integer primary key, body blob)");
  for (let i = 0; i < rounds; i++) await run(db, "insert into filler(body) values(?)", new Uint8Array(40_000).fill(i % 251));
}

it("sets the main connection's pragmas: WAL, synchronous normal, a raised automatic checkpoint, a journal size limit", async () => {
  const db = scratchDb();
  expect((await sqliteOne<{ journal_mode: string }>(db, "pragma journal_mode"))!.journal_mode).toBe("wal");
  // 1 = NORMAL
  expect((await sqliteOne<{ synchronous: number }>(db, "pragma synchronous"))!.synchronous).toBe(1);
  expect((await sqliteOne<{ wal_autocheckpoint: number }>(db, "pragma wal_autocheckpoint"))!.wal_autocheckpoint).toBe(10000);
  expect((await sqliteOne<{ journal_size_limit: number }>(db, "pragma journal_size_limit"))!.journal_size_limit).toBe(67108864);
  expect(sqliteFilePath(db)).toMatch(/omem\.db$/);
  expect(sqliteFilePath(openDb(":memory:"))).toBeNull();
});

it("the worker thread checkpoints what the main connection wrote", async () => {
  const a = await app();
  await writeRounds(a.db, 50);
  // The main connection's automatic checkpoint (10000 pages) has not run: the frames are still in the WAL.
  expect(walFileBytes(sqliteFilePath(a.db)!)).toBeGreaterThan(1_000_000);
  startWalCheckpoints(a, { intervalMs: 50 });
  await until(() => (walCheckpointStatus(a)?.last?.checkpointed ?? 0) > 0);
  const status = walCheckpointStatus(a)!;
  expect(status.running).toBe(true);
  expect(status.last).toMatchObject({ mode: "passive", busy: 0 });
  expect(status.last!.checkpointed).toBe(status.last!.log);
  expect(status.lastOkAt).not.toBeNull();
  // The next write starts the WAL over from its beginning: it does not grow past what was there.
  const before = walFileBytes(sqliteFilePath(a.db)!);
  await writeRounds(a.db, 10);
  expect(walFileBytes(sqliteFilePath(a.db)!)).toBeLessThanOrEqual(before);
});

it("starts the worker again after it dies", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const a = await app();
  startWalCheckpoints(a, { intervalMs: 50, restartMs: 10 });
  await until(() => !!walCheckpointStatus(a)?.lastOkAt);
  const first = walCheckpointWorkerForTests(a)!;
  await first.terminate();
  const killedAt = new Date().toISOString();
  await until(() => walCheckpointStatus(a)!.restarts === 1 && (walCheckpointStatus(a)!.lastOkAt ?? "") > killedAt);
  expect(walCheckpointWorkerForTests(a)).not.toBe(first);
  expect(walCheckpointStatus(a)).toMatchObject({ running: true, fallback: false, failures: 0 });
  expect(warn.mock.calls.some((c) => String(c[0]).includes("检查点线程退出了"))).toBe(true);
});

it("when the worker stays dead, the main connection's automatic checkpoint still keeps the WAL bounded", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const a = await app();
  startWalCheckpoints(a, { intervalMs: 50, restartMs: 10, maxFailures: 1 });
  await until(() => !!walCheckpointStatus(a)?.lastOkAt);
  await walCheckpointWorkerForTests(a)!.terminate();
  await until(() => walCheckpointStatus(a)!.fallback);
  await sleep(100);
  expect(walCheckpointStatus(a)).toMatchObject({ running: false, fallback: true, restarts: 0 });
  expect(walCheckpointWorkerForTests(a)).toBeNull();
  expect(warn.mock.calls.some((c) => String(c[0]).includes("不再重启"))).toBe(true);

  // A small fallback so the test stays small: 64 pages of 4 KB.
  await sqliteExec(a.db, "pragma wal_autocheckpoint = 64");
  // The WAL file keeps its largest size (the journal size limit is far above it): what matters is that it stops growing.
  const start = walFileBytes(sqliteFilePath(a.db)!);
  await writeRounds(a.db, 400); // about 16 MB, twice the WAL the migrations left
  expect(walFileBytes(sqliteFilePath(a.db)!)).toBeLessThanOrEqual(Math.max(start, 2 * 2 ** 20));
  // Frames in the WAL right now (a passive checkpoint answers how many it found): the fallback's 64 and one write.
  expect(sqliteCheckpoint(a.db, "passive").log).toBeLessThan(200);

  // Against: the same writes with no automatic checkpoint and nobody checkpointing grow the WAL with them.
  const control = scratchDb();
  await sqliteExec(control, "pragma wal_autocheckpoint = 0");
  const controlStart = walFileBytes(sqliteFilePath(control)!);
  await writeRounds(control, 400);
  expect(walFileBytes(sqliteFilePath(control)!)).toBeGreaterThan(controlStart + 12 * 2 ** 20);
  expect(sqliteCheckpoint(control, "passive").log).toBeGreaterThan(3000);
});

it("stops with the app's database and leaves no thread behind", async () => {
  const a = await app();
  startWalCheckpoints(a, { intervalMs: 50 });
  await until(() => !!walCheckpointStatus(a)?.lastOkAt);
  const worker = walCheckpointWorkerForTests(a)!;
  const exited = new Promise<number>((ok) => worker.once("exit", ok));
  a.db.close();
  // Closing on its own: exit code 0, not terminated.
  expect(await exited).toBe(0);
  expect(walCheckpointStatus(a)).toBeNull();
});

it("health reports the WAL and the checkpointer, and warns when it has not checkpointed for five minutes", async () => {
  const a = await app();
  expect((await healthReport(a)).wal).toMatchObject({ checkpointer: null, warn: null });
  startWalCheckpoints(a, { intervalMs: 50 });
  await until(() => !!walCheckpointStatus(a)?.lastOkAt);
  const report = (await healthReport(a)).wal!;
  expect(report.walBytes).toBeGreaterThanOrEqual(0);
  expect(report.checkpointer).toMatchObject({ running: true, fallback: false });
  expect(report.checkpointer!.last).toMatchObject({ busy: 0 });
  expect(report).toMatchObject({ pendingMb: 0 });
  expect(report.usedMb).toBeGreaterThanOrEqual(0);
  expect(report.warn).toBeNull();
  const later = Date.parse(walCheckpointStatus(a)!.lastOkAt!) + 6 * 60_000;
  expect(walHealth(a, later)!.warn).toContain("分钟没有成功");
});

it("a slow write names the WAL size in the stall line", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const db = scratchDb();
  await exec(db, "create table slow_rows(v integer)");
  sqliteFunction(db, "slow_value", {}, () => { busy(400); return 1; });
  startLoopMonitor({ thresholdMs: 150 });
  await sleep(250);
  await run(db, "insert into slow_rows(v) values(slow_value())");
  await sleep(250);
  const stall = loopStats().stalls[0];
  expect(stall.spans[0].name).toContain("insert into slow_rows");
  expect(stall.spans[0].detail).toMatch(/^WAL 文件 [\d.]+ MB/);
  expect(warn.mock.calls.some((c) => String(c[0]).includes("事件循环卡了") && /WAL 文件 [\d.]+ MB/.test(String(c[0])))).toBe(true);
});

it("reports how much of the WAL is in use and not yet written back, not just the file's size", async () => {
  const a = await app();
  const path = sqliteFilePath(a.db)!;
  await writeRounds(a.db, 20);
  const frame = walFrameBytes(path)!;
  expect(frame).toBe((await sqliteOne<{ page_size: number }>(a.db, "pragma page_size"))!.page_size + 24);
  // A reader holding a snapshot keeps what was written after it from being copied back.
  const reader = openSqliteFile(path);
  dbs.push(reader);
  await sqliteExec(reader, "begin");
  await sqliteOne(reader, "select count(*) n from filler");
  await writeRounds(a.db, 20);
  startWalCheckpoints(a, { intervalMs: 50 });
  await until(() => !!walCheckpointStatus(a)?.last);
  let last = walCheckpointStatus(a)!.last!;
  expect(last.usedBytes).toBe(last.log * frame);
  expect(last.pendingBytes).toBe((last.log - last.checkpointed) * frame);
  expect(last.pendingBytes).toBeGreaterThan(500_000);
  expect(walHealth(a)!.pendingMb).toBeGreaterThan(0.4);
  await sqliteExec(reader, "commit");
  await until(() => walCheckpointStatus(a)!.last!.pendingBytes === 0);
  last = walCheckpointStatus(a)!.last!;
  expect(last.usedBytes).toBeGreaterThan(0);
  expect(walHealth(a)).toMatchObject({ pendingMb: 0, warn: null });
  // The file keeps its size; the next writes start the WAL over: in use drops, the file does not.
  const file = walFileBytes(path);
  await run(a.db, "insert into filler(body) values(?)", new Uint8Array(10));
  await until(() => walCheckpointStatus(a)!.last!.usedBytes < 100_000);
  expect(walFileBytes(path)).toBe(file);
  // A slow write's stall line says the same.
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  sqliteFunction(a.db, "slow_value", {}, () => { busy(400); return 1; });
  startLoopMonitor({ thresholdMs: 150 });
  await sleep(250);
  await run(a.db, "insert into filler(body) values(slow_value())");
  await sleep(250);
  expect(loopStats().stalls[0].spans[0].detail).toMatch(/^WAL 已用 [\d.]+ MB、未写回 [\d.]+ MB（\d+ 秒前），文件 [\d.]+ MB$/);
  warn.mockRestore();
});
