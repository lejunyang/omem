import { stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { all, run, one } from "../../../src/core/db.ts";
import { setPushChannel } from "../../../src/kernel/asks/notify.ts";
import { App } from "../../../src/core/app.ts";
import { backupTick, listBackups, removeBackup, runBackup, setBackup, setBackupPullerForTests } from "../../../src/kernel/peers/peer-backup.ts";
import { addPeer, invite } from "../../../src/kernel/peers/peers.ts";
import { boot } from "../../../src/main.ts";
import { readyHome, sqliteOnly } from "../../helpers.ts";
import { importText } from "../../../src/context/sources/import.ts";

/** The laptop keeps a copy of the server's data in a directory of its own, whenever the server can be reached. */
describe("backing up another device by itself", async () => {
  const homeA = mkdtempSync(join(tmpdir(), "omem-bk-server-"));
  const homeB = mkdtempSync(join(tmpdir(), "omem-bk-laptop-"));
  writeFileSync(join(homeA, "config.json"), JSON.stringify({ node: { id: "server" } }));
  writeFileSync(join(homeB, "config.json"), JSON.stringify({ node: { id: "laptop" } }));
  const a = await boot(await readyHome(homeA), { port: 0, quiet: true, background: false });
  const b = await boot(await readyHome(homeB), { port: 0, quiet: true, background: false });
  stopWorker();
  afterAll(async () => {
    await b.server.close();
    await a.server.close();
  });
  afterEach(() => setBackupPullerForTests(null));
  const A = a.app;
  const B = b.app;
  A.config.token = "owner-server";
  await importText(A, "personal", { title: "报销制度", text: "差旅报销在出差结束后 30 天内提交。", kind: "doc" });
  await addPeer(B, (await invite(A, { userId: "owner", url: A.baseUrl! })).code);
  const dir = join(mkdtempSync(join(tmpdir(), "omem-bk-copy-")), "server-data");

  it("is set per device, never into this instance's own data directory", async () => {
    await expect(() => setBackup(B, { peer: "nobody", to: dir })).rejects.toThrow(/没有名为 nobody 的设备/);
    await expect(() => setBackup(B, { peer: "server", to: B.home })).rejects.toThrow(/自己的数据目录/);
    expect(await setBackup(B, { peer: "server", to: dir, everyHours: 6 })).toMatchObject({ peer: "server", everyHours: 6, parts: ["library", "files", "repos"] });
    expect(await listBackups(B)).toEqual([expect.objectContaining({ peer: "server", running: false, paired: true })]);
  });

  it.skipIf(sqliteOnly("设备间拉取按 SQLite 文件打包、合并"))("pulls into the directory when the device answers (the real pull, in a process of its own)", async () => {
    // Left by a pull that was killed halfway, days ago, and by one that may still be running.
    const { existsSync, mkdirSync, utimesSync } = await import("node:fs");
    const stale = join(dir, ".pull-tmp", "omem-pull-stale");
    const fresh = join(dir, ".pull-tmp", "omem-pull-fresh");
    mkdirSync(stale, { recursive: true });
    mkdirSync(fresh, { recursive: true });
    writeFileSync(join(stale, "snapshot.tar"), "half of one");
    utimesSync(stale, new Date(Date.now() - 2 * 86400_000), new Date(Date.now() - 2 * 86400_000));
    const r = await runBackup(B, "server");
    expect(r, r.problem).toMatchObject({ ran: true });
    expect(r.okAt).toBeTruthy();
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    // The copy is a data directory of its own, holding the server's document.
    const copy = await App.open(dir);
    expect((await all<{ title: string }>(copy.db, "select title from sources where kind = 'doc'")).map((s) => s.title)).toContain("报销制度");
    copy.db.close();
    // Not due again for six hours: the schedule's look does nothing.
    let pulls = 0;
    setBackupPullerForTests(async () => (pulls++, { ok: true, output: "合并完成" }));
    await backupTick(B);
    expect(pulls).toBe(0);
  }, 120_000);

  it.skipIf(sqliteOnly("设备间拉取按 SQLite 文件打包、合并"))("puts aside a copy too old to bring up, and pulls a whole new one", async () => {
    const { existsSync } = await import("node:fs");
    const { openSqliteFile, sqliteExec } = await import("../../../src/core/db.ts");
    const old = openSqliteFile(join(dir, "omem.db"));
    await sqliteExec(old, "pragma user_version = 291");
    old.close();
    const r = await runBackup(B, "server");
    expect(r, r.problem).toMatchObject({ ran: true, summary: expect.stringContaining("第 291 版") });
    expect(r.problem).toBeUndefined();
    expect(existsSync(join(dir, "omem.db.v291"))).toBe(true);
    const copy = await App.open(dir);
    expect((await all<{ title: string }>(copy.db, "select title from sources where kind = 'doc'")).map((s) => s.title)).toContain("报销制度");
    copy.db.close();
    expect(await all<{ title: string }>(B.db, "select title from notifications where title like '%重新拉了一份'")).toHaveLength(1);
    // The next one is an ordinary pull again.
    expect((await runBackup(B, "server")).summary).not.toContain("291");
    expect(existsSync(join(dir, "omem.db.v291-2"))).toBe(false);
  }, 180_000);

  it("says once that the device is ahead of this omem and what the copy lacks", async () => {
    const { newerThanHere } = await import("../../../src/kernel/peers/pull.ts");
    const { SCHEMA_VERSION } = await import("../../../src/core/db.ts");
    expect(newerThanHere(SCHEMA_VERSION)).toBe("");
    const said = newerThanHere(SCHEMA_VERSION + 2);
    expect(said).toContain(`只到第 ${SCHEMA_VERSION} 版`);
    const told = async () => (await all(B.db, "select id from notifications where title like '%备份不全%'")).length;
    setBackupPullerForTests(async () => ({ ok: true, output: `${said}\n合并完成（…）` }));
    expect(await runBackup(B, "server")).toMatchObject({ ran: true, behind: said, summary: expect.stringContaining("这次没带上") });
    await runBackup(B, "server");
    expect(await told()).toBe(1);
    setBackupPullerForTests(async () => ({ ok: true, output: "合并完成（…）" }));
    expect((await runBackup(B, "server")).behind).toBeUndefined();
  });

  it("a device that is away is only noted, and tried again at the next look", async () => {
    await setBackup(B, { peer: "server", to: dir, everyHours: 1 });
    await run(B.db, "delete from kv where key = 'peer_backup:server'");
    let pulls = 0;
    setBackupPullerForTests(async () => (pulls++, { ok: true, output: "材料 新增 1\n合并完成（…）" }));
    // The server's address stops answering.
    const { readFileSync } = await import("node:fs");
    const file = join(B.home, "secrets", "peers.json");
    const saved = readFileSync(file, "utf8");
    writeFileSync(file, JSON.stringify((JSON.parse(saved) as object[]).map((p) => ({ ...p, url: "http://127.0.0.1:9", urls: ["http://127.0.0.1:9"] }))));
    await backupTick(B);
    expect(pulls).toBe(0);
    expect((await listBackups(B))[0]).toMatchObject({ away: true, problem: expect.any(String) });
    expect((await listBackups(B))[0].okAt).toBeUndefined();
    // Back in the evening: the next look pulls.
    writeFileSync(file, saved);
    await backupTick(B);
    expect(pulls).toBe(1);
    expect((await listBackups(B))[0]).toMatchObject({ summary: expect.stringContaining("材料 新增 1") });
    expect((await listBackups(B))[0].problem).toBeUndefined();
    await removeBackup(B, "server");
    expect(await listBackups(B)).toEqual([]);
  }, 60_000);

  it("runs a new backup without reporting a previous directory's success", async () => {
    await setBackup(B, { peer: "server", to: dir });
    const pulls: string[] = [];
    setBackupPullerForTests(async (_, b) => {
      pulls.push(b.to);
      return { ok: true, output: "合并完成" };
    });
    await runBackup(B, "server");
    await setBackup(B, { peer: "server", to: dir, everyHours: 3 });
    await backupTick(B);
    expect(pulls).toEqual([dir]);
    const next = join(dir, "..", "other");
    await setBackup(B, { peer: "server", to: next });
    expect((await listBackups(B))[0].okAt).toBeUndefined();
    await backupTick(B);
    expect(pulls).toEqual([dir, next]);
    await removeBackup(B, "server");
  });

  it("rejects a misspelled backup part instead of silently skipping it", async () => {
    await expect(setBackup(B, { peer: "server", to: dir, parts: ["library", "fiels"] })).rejects.toThrow(/fiels/);
  });

  it("tells the owner after three pulls in a row that failed, once, and leaves the device alone for longer each time", async () => {
    const { backupHoldOff } = await import("../../../src/kernel/peers/peer-backup.ts");
    await setBackup(B, { peer: "server", to: dir, everyHours: 1 });
    await run(B.db, "delete from kv where key = 'peer_backup:server'");
    const notices = () => all<{ title: string; body: string }>(B.db, "select title, body from notifications where title like 'server 的备份%' order by rowid");
    const before = (await notices()).length;
    // The laptop has no Feishu bot; the server has: the notice goes out from there too.
    setPushChannel(A, "lark", true);
    const sent = () => all<{ title: string; body: string }>(A.db, "select title, body from notifications where title like 'server 的备份%' order by rowid");
    let pulls = 0;
    setBackupPullerForTests(async () => (pulls++, { ok: false, output: "从设备 server 拉取…\n快照传到 300 MB / 2000 MB 后 15 分钟没再收到数据：terminated" }));
    // As if each look came after the wait the one before it asked for.
    const later = async () => {
      const s = JSON.parse((await one<{ value: string }>(B.db, "select value from kv where key = 'peer_backup:server'"))!.value);
      await run(B.db, "update kv set value = ? where key = 'peer_backup:server'", JSON.stringify({ ...s, triedAt: new Date(Date.now() - 7 * 3600_000).toISOString() }));
    };
    await backupTick(B);
    expect((await listBackups(B))[0]).toMatchObject({ fails: 1, away: false, problem: expect.stringContaining("没再收到数据") });
    // Twenty minutes have not passed: the next look does not have the device make another snapshot.
    await backupTick(B);
    expect(pulls).toBe(1);
    expect(await all(B.db, "select id from incidents where code='backup-failed'")).toHaveLength(1);
    await later();
    await backupTick(B);
    expect((await notices()).length).toBe(before);
    await later();
    await backupTick(B);
    expect((await listBackups(B))[0]).toMatchObject({ fails: 3 });
    expect((await notices()).slice(before)).toEqual([expect.objectContaining({ title: "server 的备份连续 3 次没拉下来", body: expect.stringContaining("没再收到数据") })]);
    await vi.waitFor(async () => expect(await sent()).toEqual([expect.objectContaining({ title: "server 的备份连续 3 次没拉下来（laptop 上的备份）", body: expect.stringContaining("没再收到数据") })]));
    // A device that cannot push says so, and nothing is stored there.
    setPushChannel(A, "lark", false);
    const { runPeerCommand } = await import("../../../src/kernel/peers/peer-exec.ts");
    expect(await runPeerCommand(A, "backup-alert", { from: "laptop", title: "server 的备份一直没成功" })).toEqual({ pushed: false });
    expect((await sent()).length).toBe(1);
    // Told once: the fourth failure says nothing new.
    await later();
    await backupTick(B);
    expect(pulls).toBe(4);
    expect((await notices()).length).toBe(before + 1);
    // 20 minutes, 40, 80 … six hours at most; a device that was only away is looked for at every look.
    const at = Date.parse("2026-11-14T00:00:00.000Z");
    const tried = { triedAt: new Date(at).toISOString() };
    expect(backupHoldOff({ ...tried, fails: 1 }, at + 10 * 60_000)).toBe(true);
    expect(backupHoldOff({ ...tried, fails: 1 }, at + 20 * 60_000)).toBe(false);
    expect(backupHoldOff({ ...tried, fails: 3 }, at + 60 * 60_000)).toBe(true);
    expect(backupHoldOff({ ...tried, fails: 3 }, at + 80 * 60_000)).toBe(false);
    expect(backupHoldOff({ ...tried, fails: 30 }, at + 5 * 3600_000)).toBe(true);
    expect(backupHoldOff({ ...tried, fails: 30 }, at + 6 * 3600_000)).toBe(false);
    expect(backupHoldOff({ ...tried, fails: 3, away: true }, at + 60_000)).toBe(false);
    // A pull that gets through starts the count again.
    setBackupPullerForTests(async () => ({ ok: true, output: "合并完成（…）" }));
    await later();
    await backupTick(B);
    expect((await listBackups(B))[0].fails).toBeUndefined();
    expect((await listBackups(B))[0].problem).toBeUndefined();
    await removeBackup(B, "server");
  }, 60_000);
});

describe("a backup at a time of day", () => {
  it("uses the scheduled local day across daylight saving changes", async () => {
    const { backupDue } = await import("../../../src/kernel/peers/peer-backup.ts");
    const app = { config: { timezone: "America/New_York" } } as never;
    const b = { peer: "server", to: "/x", everyHours: 12, at: "00:00", parts: [] };
    // A pull at 23:30 the previous evening does not cover the spring morning.
    expect(backupDue(app, b, { okAt: "2026-03-08T04:30:00Z" }, Date.parse("2026-03-08T12:00:00Z"))).toBe(true);
    // The fall morning's pull at 00:15 is still good after the clock goes back.
    expect(backupDue(app, b, { okAt: "2026-11-01T04:15:00Z" }, Date.parse("2026-11-01T12:00:00Z"))).toBe(false);
  });

  it("is due once the time has passed and nothing got through since; a device away then is caught up with later", async () => {
    const { backupDue } = await import("../../../src/kernel/peers/peer-backup.ts");
    const app = { config: { timezone: "Asia/Shanghai" } } as never;
    const b = { peer: "server", to: "/x", everyHours: 12, at: "00:00", parts: [] } as never;
    const at = (iso: string) => Date.parse(iso);
    // 23:50 local, last pull at 00:10 the same day: not yet.
    expect(backupDue(app, b, { okAt: "2026-11-13T16:10:00.000Z" }, at("2026-11-14T15:50:00.000Z"))).toBe(false);
    // 00:00 local the next day: due.
    expect(backupDue(app, b, { okAt: "2026-11-13T16:10:00.000Z" }, at("2026-11-14T16:00:30.000Z"))).toBe(true);
    // Still due in the evening when it never got through that day; not after it did.
    expect(backupDue(app, b, { okAt: "2026-11-13T16:10:00.000Z" }, at("2026-11-15T12:00:00.000Z"))).toBe(true);
    expect(backupDue(app, b, { okAt: "2026-11-15T12:05:00.000Z" }, at("2026-11-15T13:00:00.000Z"))).toBe(false);
    expect(backupDue(app, b, {}, at("2026-11-14T03:00:00.000Z"))).toBe(true);
    // Without a time: by the hours since the last pull.
    const hourly = { peer: "server", to: "/x", everyHours: 12, parts: [] } as never;
    expect(backupDue(app, hourly, { okAt: "2026-11-14T00:00:00.000Z" }, at("2026-11-14T11:00:00.000Z"))).toBe(false);
    expect(backupDue(app, hourly, { okAt: "2026-11-14T00:00:00.000Z" }, at("2026-11-14T12:00:00.000Z"))).toBe(true);
  });
});
