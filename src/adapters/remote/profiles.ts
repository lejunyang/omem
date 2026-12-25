import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { connect } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { OWNER } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";

/**
 * Long-lived browser profiles (docs/v2/adapters/remote.md "浏览器资料"): one directory each under a person's root
 * (the owner's `remote/profiles`, anyone else's `remote/profiles/@<user>`). Beside Chromium's own files:
 * - `<profile>/.omem-profile.json`: `{ createdAt, expiresAt? }`; one with `expiresAt` is temporary and is
 *   deleted once past it and not in use (sweepExpired).
 * - `<root>/.omem-aliases.json`: `{ old: new }` left by a rename, so a skill or memory that still names the
 *   old profile opens the new one (browser.mjs reads it too).
 */

export const PROFILE_NAME = /^[\p{L}\p{N}_-]{1,40}$/u;
const META = ".omem-profile.json";
const ALIASES = ".omem-aliases.json";

export function profilesRoot(app: App, userId: string) {
  return userId === OWNER ? join(app.home, "remote", "profiles") : join(app.home, "remote", "profiles", `@${userId}`);
}

export function checkName(name: string) {
  if (!PROFILE_NAME.test(name)) throw new HttpError(400, "资料名只能用文字、数字、下划线和连字符（不超过 40 个字）");
}

function readJson<T>(path: string, fallback: T): T {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return fallback; }
}

export const readAliases = (root: string) => readJson<Record<string, string>>(join(root, ALIASES), {});
function writeAliases(root: string, aliases: Record<string, string>) {
  const path = join(root, ALIASES);
  if (Object.keys(aliases).length) writeFileSync(path, JSON.stringify(aliases, null, 2));
  else rmSync(path, { force: true });
}

/** The profile a name stands for now: itself, or where a rename took it. */
export function resolveName(root: string, name: string) {
  const aliases = readAliases(root);
  let current = name;
  for (let i = 0; i < 8 && !existsSync(join(root, current)) && aliases[current]; i++) current = aliases[current]!;
  return current;
}

export type ProfileMeta = { createdAt?: string; expiresAt?: string | null };
export const readMeta = (dir: string) => readJson<ProfileMeta>(join(dir, META), {});
export function writeMeta(dir: string, meta: ProfileMeta) {
  writeFileSync(join(dir, META), JSON.stringify(meta, null, 2));
}
export const expiryIn = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

/** A new profile, kept for `days` when given. */
export function markNew(dir: string, days?: number | null) {
  writeMeta(dir, { createdAt: new Date().toISOString(), ...(days ? { expiresAt: expiryIn(days) } : {}) });
}

const listNames = (root: string) =>
  existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith("@")).map((d) => d.name) : [];

/** Every root that holds profiles: the owner's and each person's under it. */
function allRoots(owner: string) {
  if (!existsSync(owner)) return [];
  return [owner, ...readdirSync(owner, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name.startsWith("@")).map((d) => join(owner, d.name))];
}

// ---------------------------------------------------------------------------------------------
// Who holds a profile. Chromium leaves `SingletonLock` -> "<host>-<pid>" while it runs, and keeps it
// when it is killed. A run in omem's sandbox writes the PID as its own PID namespace numbers it, which
// on this machine may be any other process (a kernel thread, say).

const BROWSER = /^(chrome|chromium|chromium-browser|msedge|brave|brave-browser)$/;
const canon = (path: string) => { try { return realpathSync(path); } catch { return path; } };

/** Processes on this machine started on this directory (Linux; elsewhere none are known). */
export function holders(dir: string): number[] {
  if (process.platform !== "linux" || !existsSync("/proc")) return [];
  const want = new Set([dir, canon(dir)]);
  const found: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    let args: string[];
    try { args = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0"); } catch { continue; }
    // Chromium may rewrite its argv into one title string.
    if (args.length <= 2 && args[0]?.includes(" --")) args = args[0].split(" --").map((a, i) => (i ? "--" + a : a));
    if (args.some((a) => a.startsWith("--user-data-dir=") && want.has(canon(a.slice(16).replace(/^"|"$/g, ""))))) found.push(Number(entry));
  }
  return found;
}

/** Chromium's lock is a symbolic link to nothing: look at the link itself. */
const locked = (dir: string) => { try { return !!lstatSync(join(dir, "SingletonLock")); } catch { return false; } };

function inInitialPidNamespace() {
  try { return statSync("/proc/self/ns/pid").ino === 0xeffffffc; } catch { return false; }
}

const listening = (path: string) => new Promise<boolean>((ok) => {
  const socket = connect(path);
  const done = (v: boolean) => { socket.destroy(); ok(v); };
  socket.once("connect", () => done(true)).once("error", () => done(false));
  setTimeout(() => done(false), 1000).unref();
});

/**
 * Remove Chromium's lock files when the browser that wrote them is gone: nothing here runs on the
 * directory, the lock's PID is no browser now, and its socket answers no one (Chromium's own rule).
 * Linux only, from this machine's own PID namespace. Returns why a lock stays, or null.
 */
export async function clearStaleLock(dir: string): Promise<string | null> {
  const lock = join(dir, "SingletonLock");
  let target: string;
  try { target = readlinkSync(lock); } catch { return null; }
  if (process.platform !== "linux") return "锁由别的系统的浏览器留下";
  const m = /^(.*)-(\d+)$/.exec(target);
  if (!m || m[1] !== hostname()) return "锁是另一台机器上的浏览器留下的";
  if (!inInitialPidNamespace()) return "omem 不在本机的进程空间里，看不全进程";
  const held = holders(dir);
  if (held.length) return `浏览器进程 ${held.join(", ")} 正在用它`;
  let comm = "";
  try { comm = readFileSync(`/proc/${m[2]}/comm`, "utf8").trim(); } catch { /* gone */ }
  if (BROWSER.test(comm)) return `锁里的进程 ${m[2]} 是浏览器`;
  let socket: string | null = null;
  try { socket = readlinkSync(join(dir, "SingletonSocket")); } catch { /* none */ }
  if (socket && existsSync(socket) && await listening(socket)) return "锁的套接字还有浏览器在听";
  try { if (readlinkSync(lock) !== target) return "锁刚刚换了主人"; } catch { return null; }
  for (const f of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) rmSync(join(dir, f), { force: true });
  return null;
}

/** The debugging port of a browser running on this profile and reachable from here, or null. */
export async function alivePort(dir: string): Promise<number | null> {
  let port: number;
  try { port = Number(readFileSync(join(dir, "DevToolsActivePort"), "utf8").split("\n")[0]); } catch { return null; }
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
    return r.ok ? port : null;
  } catch { return null; }
}

/** Close the browser behind a debugging port the way its window would: Chromium removes its lock and writes cookies. */
export async function closeBrowserAt(port: number) {
  try {
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) })).json() as { webSocketDebuggerUrl: string };
    await new Promise<void>((done) => {
      const ws = new WebSocket(webSocketDebuggerUrl);
      const timer = setTimeout(() => (ws.terminate(), done()), 5000);
      ws.on("open", () => ws.send(JSON.stringify({ id: 1, method: "Browser.close" })));
      ws.on("close", () => (clearTimeout(timer), done())).on("error", () => (clearTimeout(timer), done()));
    });
  } catch { /* already gone */ }
}

// ---------------------------------------------------------------------------------------------

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  const walk = async (d: string) => {
    let entries;
    try { entries = await readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) total += (await stat(p).catch(() => null))?.size ?? 0;
    }
  };
  await walk(dir);
  return total;
}

function lastUsed(dir: string) {
  const times = ["Local State", "DevToolsActivePort", META, "."].map((f) => { try { return lstatSync(join(dir, f)).mtimeMs; } catch { return 0; } });
  const t = Math.max(...times);
  return t ? new Date(t).toISOString() : null;
}

/** Why a profile cannot be removed or renamed now, or null. `sessions`: the profile names open on the 远程 page. */
export async function profileBusy(dir: string, name: string, sessions: Set<string>) { return busy(dir, name, sessions); }
async function busy(dir: string, name: string, sessions: Set<string>) {
  if (sessions.has(name)) return "远程页上正开着它";
  if (await alivePort(dir)) return "有浏览器正开着它";
  const held = holders(dir);
  if (held.length) return `浏览器进程 ${held.join(", ")} 正在用它`;
  const stays = await clearStaleLock(dir);
  return stays && locked(dir) ? `有浏览器锁：${stays}` : null;
}

export type ProfileView = { name: string; size: number; lastUsed: string | null; createdAt: string | null; expiresAt: string | null; open: boolean; aliases: string[] };

export async function listProfiles(app: App, userId: string, sessions: Set<string>): Promise<ProfileView[]> {
  const root = profilesRoot(app, userId);
  const aliases = readAliases(root);
  return Promise.all(listNames(root).sort().map(async (name) => {
    const dir = join(root, name);
    const meta = readMeta(dir);
    return {
      name, size: await dirSize(dir), lastUsed: lastUsed(dir), createdAt: meta.createdAt ?? null, expiresAt: meta.expiresAt ?? null,
      open: sessions.has(name) || !!(await alivePort(dir)) || holders(dir).length > 0,
      aliases: Object.keys(aliases).filter((k) => aliases[k] === name),
    };
  }));
}

function existing(app: App, userId: string, name: string) {
  checkName(name);
  const root = profilesRoot(app, userId);
  const dir = join(root, name);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new HttpError(404, `没有叫 ${name} 的资料`);
  return { root, dir };
}

export async function deleteProfile(app: App, userId: string, name: string, sessions: Set<string>) {
  const { root, dir } = existing(app, userId, name);
  const why = await busy(dir, name, sessions);
  if (why) throw new HttpError(409, `${name} 删不了：${why}。先关掉它再删。`);
  rmSync(dir, { recursive: true, force: true });
  const aliases = readAliases(root);
  for (const k of Object.keys(aliases)) if (aliases[k] === name) delete aliases[k];
  writeAliases(root, aliases);
  return { ok: true };
}

/** Keep it until `days` from now (temporary), or for good (null). */
export function setExpiry(app: App, userId: string, name: string, days: number | null) {
  const { dir } = existing(app, userId, name);
  const meta = readMeta(dir);
  writeMeta(dir, { createdAt: meta.createdAt ?? new Date(statSync(dir).birthtimeMs || statSync(dir).mtimeMs).toISOString(), ...(days ? { expiresAt: expiryIn(days) } : {}) });
  return { ok: true, expiresAt: days ? readMeta(dir).expiresAt : null };
}

/** Where the old name still appears: the person's skills and agent profiles, and active memories. */
async function mentions(app: App, userId: string, name: string) {
  const files: string[] = [];
  const lib = app.libraryDir;
  const scan = (d: string, depth: number, only?: string) => {
    let entries;
    try {
      if (!lstatSync(d, { throwIfNoEntry: false })?.isDirectory()) return;
      entries = readdirSync(d, { withFileTypes: true });
    } catch { return; }
    for (const e of entries) {
      if (only !== undefined && (e.name !== only || !e.isDirectory())) continue;
      const p = join(d, e.name);
      if (e.isDirectory() && depth > 0 && !e.name.startsWith(".")) scan(p, depth - 1);
      else if (e.isFile() && /\.(md|mjs|js|ts|json|ya?ml|txt)$/.test(e.name)) {
        try { if (statSync(p).size < 1 << 20 && readFileSync(p, "utf8").includes(name)) files.push(p.slice(lib.length + 1).replaceAll("\\", "/")); } catch { /* unreadable */ }
      }
    }
  };
  for (const sub of ["_skills", "_agents"]) scan(join(lib, sub), 4);
  // Profile names are local to each person; a rename must not expose another person's skill paths.
  scan(join(lib, "_users"), 6, userId);
  const memories = await all<{ id: string; subject: string }>(app.db,
    "select id, subject from memories where status = 'active' and visibility <> 'private' and content like ? escape '\\' order by created_at desc limit 20",
    `%${name.replace(/[\\%_]/g, (c) => "\\" + c)}%`);
  return { files, memories };
}

/**
 * A new name. The old one stays as an alias, so whatever still says it (a skill, a memory, an agent's
 * habit) opens the renamed profile; the places that still say it are listed for the person to update.
 */
export async function renameProfile(app: App, userId: string, name: string, to: string, sessions: Set<string>) {
  const { root, dir } = existing(app, userId, name);
  checkName(to);
  if (to === name) return { ok: true, name, mentions: { files: [], memories: [] } };
  if (existsSync(join(root, to))) throw new HttpError(409, `已经有叫 ${to} 的资料`);
  const why = await busy(dir, name, sessions);
  if (why) throw new HttpError(409, `${name} 现在改不了名：${why}。先关掉它再改。`);
  renameSync(dir, join(root, to));
  const aliases = readAliases(root);
  delete aliases[to];
  for (const k of Object.keys(aliases)) if (aliases[k] === name) aliases[k] = to;
  aliases[name] = to;
  writeAliases(root, aliases);
  return { ok: true, name: to, mentions: await mentions(app, userId, name) };
}

/** Delete temporary profiles past their date that nothing uses. Returns what went. */
export async function sweepExpired(app: App, sessions: (userId: string) => Set<string>) {
  const removed: string[] = [];
  const nowIso = new Date().toISOString();
  const { userId: ownerId } = await hostAccount(app);
  const owner = profilesRoot(app, ownerId);
  for (const root of allRoots(owner)) {
    const userId = root === owner ? ownerId : root.slice(root.lastIndexOf("@") + 1);
    for (const name of listNames(root)) {
      const dir = join(root, name);
      const { expiresAt } = readMeta(dir);
      if (!expiresAt || expiresAt > nowIso) continue;
      if (await busy(dir, name, sessions(userId))) continue;
      try {
        await deleteProfile(app, userId, name, sessions(userId));
        removed.push(userId === ownerId ? name : `@${userId}/${name}`);
      } catch { /* in use after all */ }
    }
  }
  return removed;
}

/** Clear the locks of browsers that are gone, under every profile in `root` (after a sandbox ended). */
export async function clearStaleLocks(root: string) {
  for (const name of listNames(root)) await clearStaleLock(join(root, name)).catch(() => {});
}
