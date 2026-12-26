import { seqMap } from "../../core/seq.ts";
import { recordIncident } from "../base/diagnostics/incidents.ts";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { App } from "../../core/app.ts";
import { saveConfig } from "../../core/config.ts";
import { BASELINE_VERSION, one, run } from "../../core/db.ts";
import { sqliteFileVersion } from "../db/sqlite-file.ts";
import { notifyHost, pushesToOwner } from "../asks/notify.ts";
import { findPeer, listPeers, nodeId, peerJson } from "./peers.ts";
import { HttpError, json, now, zonedParts } from "../../core/util.ts";
import { parseParts } from "./pull-transfer.ts";

/**
 * Keeping a copy of another device's data here, by itself (`backups` in the settings): every twenty
 * minutes the schedule looks at each backup that is due — is the device there (straight or through
 * another device)? — and when it answers, pulls its data into the backup's directory, the same pull as
 * `omem peer pull <device> --to <dir>` (merged in: the database, the library, attachments it lacks,
 * repositories, and the few things that otherwise stay with a device: pull-own.ts). A device that is away is simply looked for again next time, so a laptop that loses
 * its way to the device during the day catches up the evening it is back.
 *
 * New migrations need nothing here: the pull opens the copy, which brings it up to this version. Only a
 * copy older than the migrations this version still has (BASELINE_VERSION) cannot be brought up; it is
 * put aside under another name and the device is copied whole again (setAsideOld).
 *
 * The pull runs in a process of its own: merging a large database would hold this service's event
 * loop; its temporary files go under the backup directory (`.pull-tmp`). The directory is a data directory like any other: `omem --home <dir> serve --no-background`
 * opens it to look at.
 */
export { PULL_PARTS as BACKUP_PARTS } from "./pull-transfer.ts";
export type Backup = App["config"]["backups"][number];
export type BackupState = {
  /** The last pull that finished well. */
  okAt?: string;
  summary?: string;
  ms?: number;
  /** The last look: when, and what came of it. */
  triedAt?: string;
  problem?: string;
  /** The device did not answer at the last look. */
  away?: boolean;
  /** The device's database was newer than this omem at the last pull that finished: what that left out. */
  behind?: string;
  /** When the owner was last told it is not getting through. */
  toldAt?: string;
  /** Since when it has not been getting through (the first look that failed after the last good pull). */
  failingSince?: string;
  /** Pulls in a row that started (the device answered) and did not get through. */
  fails?: number;
};

const key = (peer: string) => `peer_backup:${peer}`;
async function stateOf(app: App, b: Backup): Promise<BackupState> {
  const row = await one<{ value: string }>(app.db, "select value from kv where key = ?", key(b.peer));
  const { directory, ...state } = json<BackupState & { directory?: string }>(row?.value, {});
  // A pull started before a directory change can finish afterwards. Its result belongs to the old copy.
  return directory && directory !== resolve(b.to) ? {} : state;
}
const save = (app: App, b: Backup, s: BackupState) => run(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", key(b.peer), JSON.stringify({ ...s, directory: resolve(b.to) }));

const running = new Set<string>();

/** Every backup with how it stands. */
export async function listBackups(app: App) {
  return seqMap(app.config.backups, async (b) => ({ ...b, ...await stateOf(app, b), running: running.has(b.peer), paired: !!findPeer(app, b.peer) }));
}

/** Add or change the backup of a device. */
export async function setBackup(app: App, b: { peer: string; to: string; everyHours?: number; at?: string | null; parts?: string[] }) {
  if (!findPeer(app, b.peer)) throw new HttpError(404, `没有名为 ${b.peer} 的设备：先 omem peer add 配对`);
  const to = resolve(b.to);
  if (to === resolve(app.home)) throw new HttpError(400, "备份目录不能是这台 omem 自己的数据目录：换一个目录，或用 omem peer pull 合并进来");
  const parts = parseParts(b.parts?.join(",") ?? "library,files,repos");
  if (b.at && !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.at)) throw new HttpError(400, "时间写成 HH:mm，如 00:00");
  const entry: Backup = { peer: b.peer, to, everyHours: Math.min(720, Math.max(1, Math.round(b.everyHours ?? 12))), ...(b.at ? { at: b.at } : {}), parts };
  const previous = app.config.backups.find(x => x.peer === b.peer);
  const next = structuredClone(app.config);
  next.backups = [...next.backups.filter((x) => x.peer !== b.peer), entry];
  await saveConfig(next, app.home);
  Object.assign(app.config, next);
  // Earlier versions recorded no directory with the status.
  if (!previous || resolve(previous.to) !== to) await run(app.db, "delete from kv where key = ?", key(b.peer));
  return entry;
}
export async function removeBackup(app: App, peer: string) {
  const next = structuredClone(app.config);
  next.backups = next.backups.filter((x) => x.peer !== peer);
  await saveConfig(next, app.home);
  Object.assign(app.config, next);
  return { ok: true };
}

function cliScript() {
  const here = dirname(fileURLToPath(import.meta.url));
  const js = resolve(here, "../../cli.js");
  return existsSync(js) ? js : resolve(here, "../../cli.ts");
}

type Puller = (app: App, b: Backup) => Promise<{ ok: boolean; output: string }>;
/** The pull, in a process of its own: what `omem peer pull <device> --to <dir> --only … -y` prints. */
const pullInChild: Puller = (app, b) =>
  new Promise((done) => {
    // The snapshot is unpacked next to where it goes: a large one must not fill the system's temporary
    // directory (often a smaller disk than the one chosen for the backup).
    const tmp = join(b.to, ".pull-tmp");
    mkdirSync(tmp, { recursive: true });
    // What a pull that was killed halfway left there (the service restarted, the machine went off):
    // gigabytes each, and nothing comes back for them. A day old: no pull of this backup is still at it.
    for (const name of readdirSync(tmp)) {
      if (!name.startsWith("omem-pull-")) continue;
      try {
        if (Date.now() - statSync(join(tmp, name)).mtimeMs > 86400_000) rmSync(join(tmp, name), { recursive: true, force: true });
      } catch { /* in use, or gone meanwhile */ }
    }
    const child = spawn(process.execPath, [cliScript(), "--home", app.home, "peer", "pull", b.peer, "--to", b.to, "--only", b.parts.join(","), "--prefer-remote", "--own", "-y"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp } });
    let out = "";
    const take = (d: Buffer) => (out = (out + d.toString()).slice(-4000));
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (e) => done({ ok: false, output: e.message }));
    child.on("close", (code) => done({ ok: code === 0, output: out.trim() }));
  });
let puller: Puller = pullInChild;
/** Tests: replace the child process. */
export function setBackupPullerForTests(fn: Puller | null) {
  puller = fn ?? pullInChild;
}

/** What the pull said it brought, in a line. */
const summarize = (output: string) => output.split("\n").map((l) => l.trim()).filter((l) => /新增 \d|合并完成|知识库冲突|这次没带上/.test(l)).slice(-12).map((l) => l.replace(/\s+/g, " ")).join("；").slice(0, 600);

const STALE_MS = 3 * 86400_000;

/**
 * A copy too old for this version to bring up: renamed (`omem.db.v291`, with its -wal and -shm), so the
 * pull that follows starts a new one. Attachments, the library and repositories stay and are only added
 * to. Returns what to tell, or null when the copy is usable or there is none.
 */
export function setAsideOld(dir: string): string | null {
  const file = join(dir, "omem.db");
  if (!existsSync(file)) return null;
  const version = sqliteFileVersion(file);
  if (!version || version >= BASELINE_VERSION) return null;
  let name = `omem.db.v${version}`;
  for (let n = 2; existsSync(join(dir, name)); n++) name = `omem.db.v${version}-${n}`;
  // 先挪 -wal / -shm：主文件最后改名，中途失败时原来的库还在原处。
  for (const tail of ["-wal", "-shm", ""]) if (existsSync(file + tail)) renameSync(file + tail, join(dir, name + tail));
  return `原来那份备份是第 ${version} 版，这一版已经接不上，改名成 ${name} 留着，另拉了一份完整的`;
}

/** Pull one backup now (when the device answers). */
export async function runBackup(app: App, peer: string, opts: { probeMs?: number } = {}): Promise<BackupState & { ran: boolean }> {
  const b = app.config.backups.find((x) => x.peer === peer);
  if (!b) throw new HttpError(404, `没有设置 ${peer} 的备份`);
  if (running.has(peer)) return { ...await stateOf(app, b), ran: false };
  running.add(peer);
  const started = Date.now();
  try {
    const prev = await stateOf(app, b);
    // Is it there? A quick question first: a device that is away costs nothing more.
    try {
      await peerJson(app, peer, "/api/diag", undefined, opts.probeMs ?? 15_000);
    } catch (e) {
      await recordIncident(app, { area: "sync", code: "peer-unreachable", severity: "warn", message: (e as Error).message, detail: { peer } });
      const s: BackupState = { ...prev, triedAt: now(), away: true, problem: (e as Error).message.slice(0, 200), failingSince: prev.failingSince ?? now() };
      await save(app, b, await tellIfFailing(app, b, s));
      return { ...s, ran: false };
    }
    let fresh: string | null = null, r: { ok: boolean; output: string };
    try {
      fresh = setAsideOld(b.to);
      if (fresh) console.log(`[omem] 备份 ${peer}：${fresh}`);
      r = await puller(app, b);
    } catch (e) { r = { ok: false, output: `备份库打不开或挪不开：${(e as Error).message}` }; }
    const behind = r.output.split("\n").find((l) => l.includes("这次没带上"))?.trim();
    const s: BackupState = r.ok
      ? { ...(behind ? { behind } : {}), okAt: now(), summary: [fresh, summarize(r.output) || "没有新内容"].filter(Boolean).join("；"), ms: Date.now() - started, triedAt: now() }
      : { ...prev, triedAt: now(), away: false, problem: r.output.split("\n").filter(Boolean).slice(-3).join(" / ").slice(0, 400) || "拉取没有成功", failingSince: prev.failingSince ?? now(), fails: (prev.fails ?? 0) + 1 };
    if (r.ok) console.log(`[omem] 备份 ${peer} → ${b.to}：${s.summary}（${Math.round((s.ms ?? 0) / 1000)} 秒）`);
    else {
      await recordIncident(app, { area: "sync", code: "backup-failed", severity: "error", message: s.problem!, detail: { peer } });
      console.warn(`[omem] 备份 ${peer} 没有成功：${s.problem}`);
    }
    await save(app, b, r.ok ? s : await tellIfFailing(app, b, s));
    // Said once, when it starts: every pull until this device is updated would say the same.
    if (r.ok && behind && !prev.behind) await notifyHost(app, { title: `${peer} 的备份不全：这台的 omem 该更新了`, body: `${behind}。更新并重启后，下一次备份会补上新加的表。`, link: "#/settings?tab=peers" });
    if (r.ok && fresh) await notifyHost(app, { title: `${peer} 的备份重新拉了一份`, body: `${fresh}。备份目录：${b.to}。确认新的没问题后，旧的那份可以删掉腾空间。`, link: "#/settings?tab=peers" });
    return { ...s, ran: true };
  } catch (e) {
    await recordIncident(app, { area: "sync", code: "backup-failed", severity: "error", message: String(e), detail: { peer } });
    throw e;
  } finally {
    running.delete(peer);
  }
}

/** How many pulls in a row may fail before the owner hears. */
const FAILS_TO_TELL = 3;

/**
 * The owner hears when a backup is not getting through: after three pulls in a row that started and
 * failed, or after days without one (a device that is only away says nothing until then), and then
 * every few days while it stays that way. Through this device's own notifications, and when this
 * device has no Feishu bot (a laptop keeping a copy of the server), through a paired device that has.
 */
async function tellIfFailing(app: App, b: Backup, s: BackupState): Promise<BackupState> {
  // Counted from the last good pull; for a backup that never got through, from its first failed look.
  const from = Date.parse(s.okAt ?? s.failingSince ?? "") || Date.now();
  const told = Date.parse(s.toldAt ?? "") || 0;
  const stale = Date.now() - from >= STALE_MS;
  if (!(stale || (s.fails ?? 0) >= FAILS_TO_TELL) || Date.now() - told < STALE_MS) return s;
  const title = !stale ? `${b.peer} 的备份连续 ${s.fails} 次没拉下来` : s.okAt ? `${b.peer} 的备份已经 ${Math.floor((Date.now() - Date.parse(s.okAt)) / 86400_000)} 天没更新` : `${b.peer} 的备份一直没成功`;
  const body = `${s.away ? "这几天一直连不上它" : "连得上，但拉取出错"}：${s.problem ?? ""}\n\n备份目录：${b.to}。${s.away ? "连上后会自动再拉" : "之后隔得越来越久再试（最久 6 小时一次）"}；也可以运行 omem peer backup ${b.peer} --now。`;
  await notifyHost(app, { title, body, link: "#/settings?tab=peers" });
  if (!pushesToOwner(app)) void tellElsewhere(app, b.peer, s.away === true, title, body);
  return { ...s, toldAt: now() };
}

/**
 * The same notice from a paired device that reaches the owner's phone: the device backed up first
 * (unless it is the one not answering), then the others. A device on an older version, away, or
 * without a Feishu bot is skipped. Which one sent it, or null.
 */
export async function tellElsewhere(app: App, peer: string, away: boolean, title: string, body: string) {
  const from = app.config.node.id || nodeId(app);
  const order = [...(away ? [] : [peer]), ...listPeers(app).map((p) => p.id).filter((id) => id !== peer)];
  for (const id of order) {
    try {
      const r = await peerJson<{ result?: { pushed?: boolean } }>(app, id, "/api/peer/exec", { command: "backup-alert", args: { from, title, body: body.slice(0, 1500) } }, 30_000);
      if (r.result?.pushed) {
        console.log(`[omem] 备份 ${peer} 没成功的提醒已经由 ${id} 发出`);
        return id;
      }
    } catch { /* away, an older version without the command: the next one */ }
  }
  console.warn(`[omem] 备份 ${peer} 没成功的提醒只留在了这台的通知里：配对的设备都发不出`);
  return null;
}

/**
 * After a pull that started and failed, how long the schedule leaves the device alone: each attempt
 * has it make a whole snapshot, so one look after another failing the same way is not free for it.
 * Twenty minutes, doubling, six hours at most. A device that was only away is looked for at every look.
 */
export function backupHoldOff(s: BackupState, nowMs = Date.now()) {
  if (!s.fails || s.away) return false;
  const wait = Math.min(6 * 3600_000, 20 * 60_000 * 2 ** (s.fails - 1));
  // A minute of slack: the look comes every twenty minutes, give or take.
  return nowMs - (Date.parse(s.triedAt ?? "") || 0) < wait - 60_000;
}

/**
 * Whether a backup is due. With a time of day: once the clock has passed it (in the configured
 * timezone) and no pull has got through since — so a device that is away at that time is caught up
 * with whenever it is back. Otherwise: `everyHours` after the last pull that got through.
 */
export function backupDue(app: App, b: Backup, s: BackupState, nowMs = Date.now()) {
  const ok = Date.parse(s.okAt ?? "") || 0;
  if (!b.at) return !ok || nowMs - ok >= b.everyHours * 3600_000;
  const [hour, minute] = b.at.split(":").map(Number);
  // Compare local calendar days starting at the chosen time. They can last 23 or 25 hours.
  const scheduledDay = (ms: number) => {
    const p = zonedParts(ms, app.config.timezone);
    const before = p.hour * 60 + p.minute < hour * 60 + minute;
    return Date.UTC(p.year, p.month - 1, p.day - Number(before));
  };
  return !ok || scheduledDay(ok) < scheduledDay(nowMs);
}

/** The schedule's look: every backup that is due and not running, one after another. */
export async function backupTick(app: App) {
  for (const b of app.config.backups) {
    const s = await stateOf(app, b);
    if (running.has(b.peer) || !findPeer(app, b.peer)) continue;
    if (!backupDue(app, b, s) || backupHoldOff(s)) continue;
    await runBackup(app, b.peer).catch((e) => console.warn(`[omem] 备份 ${b.peer} 出错：`, (e as Error).message));
  }
}
