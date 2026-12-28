import { seqMap } from "../../core/seq.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { request } from "node:http";
import { resolve } from "node:path";
import type { App } from "../../core/app.ts";
import { all, one, run, dbStart, dbEvent } from "../../core/db.ts";
import { scanPorts } from "../base/listening.ts";
import { commandLine, killPid } from "../base/procs.ts";
import { findSpace } from "../../core/spaces.ts";
import { HttpError, now as isoNow, stripAnsi } from "../../core/util.ts";
import { codeFolders, worktreesOf } from "../../loops/coding/code.ts";
import { getRun } from "../agent/run/runs.ts";
import { extensions } from "../modules/extension-points.ts";
import { setupCommandFor, setupDone, setupKey, workDirOf } from "../../loops/coding/branch/workspaces.ts";

/**
 * Previews of a coding delegation's workspace (docs/v2/loops/coding/preview.md): the repository's preview
 * command runs in the workspace, omem finds the ports it and its children listen on, and the
 * owner's browser reaches them on the same port numbers (here, or forwarded by `omem peer open`).
 * One preview per repository at a time; it stops when nobody looks for a while, when the
 * workspace goes away, or when omem stops.
 */

/** `port`: the port people open, when the command says so (`名字@5555: 命令`): a command that starts several dev servers names its main one. */
export type PreviewCommand = { name: string; command: string; port?: number };
export type PreviewPort = { port: number; hosts: string[]; page: boolean | null; connections: number };
export type PreviewStatus = "preparing" | "starting" | "running" | "exited" | "stopped";
/**
 * Why a preview ended. Only `idle` (nobody looked) and `omem` (omem stopped) leave it to be started
 * again by opening its link; the others were meant (stopped, replaced) or would fail again.
 */
export type PreviewEnd = "idle" | "omem" | "stopped" | "replaced" | "gone" | "exited" | "failed";
const RESUMABLE: PreviewEnd[] = ["idle", "omem"];
/** An ended preview's own port keeps answering (a page that says it stopped) this long. */
export const DIRECT_LINGER_MS = 10 * 60_000;
export type PreviewView = {
  id: string;
  run: string;
  space: string;
  folder: string;
  branch: string | null;
  name: string;
  command: string;
  status: PreviewStatus;
  ports: PreviewPort[];
  startedAt: string;
  endedAt: string | null;
  exitCode: number | null;
  reason: string | null;
  /** What a known failure in the output means for this machine (file-watch limits), or null. */
  hint: string | null;
  /**
   * `/pv/<id>/` when the preview is opened by path on the preview port (`preview.port` set and the
   * command uses OMEM_PREVIEW_BASE); the dev server serves under it. `/` otherwise.
   */
  base: string;
  /** The port people open, as the preview command names it (`名字@5555: 命令`); null: omem picks the first port that answers with a page. */
  mainPort: number | null;
  /**
   * The preview's own port (`preview.ports`, server/preview-direct.ts) when it opens from `/` there: its
   * number, or why it has none (the range is used up, the port is taken). Null when that way is off or
   * the preview opens by path.
   */
  direct: { port: number | null; reason: string | null } | null;
  log: string;
};

/** `current`: what runs now (the setup command, then the preview command); `commandAt`: when the preview command started. */
type Preview = Omit<PreviewView, "log" | "hint"> & { pid: number; current: string; log: string; idleSince: number; commandAt: number; everPorts: boolean; lastScan: number; scanning: boolean; endKind: PreviewEnd | null };

/**
 * Dev servers watch files; on Linux each user has a fixed number of inotify instances and watches,
 * shared with everything else they run. A crash for that reads like the project's own error.
 */
export function previewHint(log: string): string | null {
  if (/\bEMFILE\b[^\n]*\b(watch|inotify)|\b(watch|inotify)[^\n]*\bEMFILE\b|syscall: 'watch',\s*code: 'EMFILE'|code: 'EMFILE',[^}]*syscall: 'watch'/.test(log))
    return "监听文件变化的名额用完了（EMFILE）：这台机器上同一用户的 inotify 实例数有上限（Linux 的 fs.inotify.max_user_instances，常见默认 128），被正在运行的其他程序占满时开发服务器就会崩。关掉一些程序后重试，或请管理员调大这个值；也可以让开发服务器改用轮询监听。";
  if (/\bENOSPC\b[^\n]*\bwatch|System limit for number of file watchers reached/.test(log))
    return "监听的文件数到了上限（ENOSPC）：Linux 的 fs.inotify.max_user_watches 不够，请管理员调大；也可以让开发服务器少监听一些目录或改用轮询。";
  return null;
}

const LOG_MAX = 60_000;
/** A big monorepo's dev servers can take minutes to come up; past this with no port, something is wrong. */
const STARTUP_MS = 15 * 60_000;
const KEY = "previews";
const previews = new Map<string, Preview>();
const children = new Map<string, ChildProcess>();
let timer: NodeJS.Timeout | null = null;

/** The name before the first colon is a name only if it does not look like part of a command. */
export function previewCommands(settings: Record<string, unknown>): PreviewCommand[] {
  const out: PreviewCommand[] = [];
  for (const raw of String(settings.previewCommands ?? "").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([^:：=/$'"`\s][^:：=/$'"`]*?)\s*[:：]\s*(\S.*)$/.exec(line);
    if (m) {
      // `名字@5555`: the main port, for a command that opens several.
      const at = /^(.*?\S)\s*@\s*(\d{2,5})$/.exec(m[1].trim());
      const port = at ? Number(at[2]) : 0;
      out.push(at && port >= 1 && port <= 65535 ? { name: at[1], command: m[2].trim(), port } : { name: m[1].trim(), command: m[2].trim() });
    } else out.push({ name: out.length ? `命令 ${out.length + 1}` : "预览", command: line });
  }
  return out;
}

function view(p: Preview, logChars = 8000): PreviewView {
  const { pid: _pid, current: _c, idleSince: _i, commandAt: _a, everPorts: _e, lastScan: _l, scanning: _s, endKind: _k, log, ...rest } = p;
  return { ...rest, ports: p.ports.map((x) => ({ ...x })), hint: previewHint(log), log: log.slice(-logChars) };
}

async function remember(app: App) {
  const running = [...previews.values()].filter(live).map((p) => ({ id: p.id, pid: p.pid, command: p.current, folder: p.folder }));
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", KEY, JSON.stringify(running));
}

/** Preview processes a previous omem left running (it stopped without stopping them). */
export async function stopLeftovers(app: App) {
  const raw = (await one<{ value: string }>(app.db, "select value from kv where key = ?", KEY))?.value;
  let left: { pid: number; command: string }[] = [];
  try {
    left = JSON.parse(raw ?? "[]");
  } catch {}
  for (const l of left) {
    if ([...previews.values()].some((p) => p.pid === l.pid)) continue;
    // Only if the pid still runs that command: it may have been reused by something else.
    if (l.pid > 1 && commandLine(l.pid).includes(l.command.slice(0, 60))) killPid(l.pid);
  }
  await remember(app);
  // Ones that were running when omem went away: their links start them again.
  await run(app.db, "update preview_records set ended_at = ?, end_kind = 'omem' where ended_at is null", isoNow());
  // Old ones go, unless a key link still opens them.
  const old = new Date(Date.now() - 30 * 86400_000).toISOString();
  await run(app.db, "delete from preview_keys where expires_at < ? or revoked_at < ?", old, old);
  await run(app.db, "delete from preview_records where ended_at < ? and not exists (select 1 from preview_keys k where k.preview_id = preview_records.id)", old);
}

/**
 * The run a preview is recorded under: a coding delegation's root (where its workspaces are
 * recorded), or any other run that holds workspaces of its own (`output.worktrees`, like a prototype
 * working in a leased workspace).
 */
const rootOf = async (app: App, runId: string) => {
  const r = await getRun(app, runId);
  if (r.kind === "code") return String(r.input.continueFrom ?? r.id);
  if ((await worktreesOf(app, r.id)).length) return r.id;
  throw new HttpError(400, "只有交办编码或带工作区的运行能预览");
};

/** The folders a run can preview: a delegation's worktrees or applied targets; another run's own workspaces. */
async function previewFolders(app: App, root: string): Promise<Awaited<ReturnType<typeof codeFolders>>> {
  if ((await getRun(app, root)).kind === "code") return codeFolders(app, root);
  return (await worktreesOf(app, root)).filter((w) => existsSync(w.path)).map((w) => ({ space: w.space, path: workDirOf(w), kind: "work" as const, branch: w.branch || null }));
}

const norm = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));

/** What a delegation can preview: each repository's folder and its preview commands. */
export async function previewTargets(app: App, runId: string) {
  const root = await rootOf(app, runId);
  return seqMap(await previewFolders(app, root), async (f) => {
    const space = await findSpace(app, f.space);
    return { space: f.space, spaceName: space?.name ?? f.space, folder: f.path, kind: f.kind, branch: f.branch, commands: space ? previewCommands(space.settings) : [] };
  });
}

export async function listPreviews(app: App, runId?: string): Promise<PreviewView[]> {
  const root = runId ? await rootOf(app, runId) : null;
  return [...previews.values()].filter((p) => !root || p.run === root).sort((a, b) => b.startedAt.localeCompare(a.startedAt)).map((p) => view(p, root ? 4000 : 0));
}

export function getPreview(id: string, logChars = 8000): PreviewView {
  const p = previews.get(id);
  if (!p) throw new HttpError(404, "没有这个预览（可能已经停了，或 omem 重启过）");
  return view(p, logChars);
}

async function end(app: App, p: Preview, status: PreviewStatus, reason: string | null, kind: PreviewEnd, code: number | null = null) {
  if (p.status === "exited" || p.status === "stopped") return;
  Object.assign(p, { status, reason, exitCode: code, endedAt: new Date().toISOString(), ports: [], endKind: kind });
  // The group: what the command started in the background goes too (`a & b`). Never an unknown pid (killPid refuses it too).
  if (p.pid > 1) killPid(p.pid);
  children.delete(p.id);
  await remember(app);
  if (app.db.isOpen) await run(app.db, "update preview_records set ended_at = ?, end_kind = ? where id = ?", p.endedAt, kind, p.id);
  if (app.db.isOpen) changed(app);
  // Ended ones stay listed a while, so the page can say why; then they go.
  setTimeout(() => {
    if (previews.get(p.id) === p) previews.delete(p.id);
  }, 10 * 60_000).unref();
}

/** `kind`: why, for whether its link may start it again (only `idle` and `omem` do). */
export async function stopPreview(app: App, id: string, reason = "你停掉了", kind: PreviewEnd = "stopped"): Promise<PreviewView> {
  const p = previews.get(id);
  if (!p) throw new HttpError(404, "没有这个预览");
  await end(app, p, "stopped", reason, kind);
  return view(p);
}

export async function stopAllPreviews(app: App) {
  for (const p of previews.values()) await end(app, p, "stopped", "omem 停止了", "omem");
  if (timer) clearInterval(timer);
  timer = null;
}

/** Whether previews are opened by path on the preview port at all (`preview.port`). */
export const pathPreviews = (app: App) => !!app.config.preview?.port;
/** A command that sets its dev server's base path from OMEM_PREVIEW_BASE can be opened by path. */
export const usesPreviewBase = (command: string) => /\bOMEM_PREVIEW_BASE\b/.test(command);
export const previewBasePath = (id: string) => `/pv/${id}/`;

/** `id`: start a preview that ended under this id again (its link opens it; agents/preview-access.ts). */
export async function startPreview(app: App, b: { run: string; space: string; name?: string }, id = `pv${randomBytes(6).toString("hex")}`): Promise<PreviewView> {
  const root = await rootOf(app, b.run);
  const target = (await previewTargets(app, root)).find((t) => t.space === b.space);
  if (!target) throw new HttpError(409, "这次交办在这个仓库没有工作区（可能已经收回、应用或丢弃）");
  if (!target.commands.length) throw new HttpError(400, `${target.spaceName} 还没设预览命令：在空间设置里填“预览命令”`);
  const cmd = b.name ? target.commands.find((c) => c.name === b.name) : target.commands[0];
  if (!cmd) throw new HttpError(404, `没有名为 ${b.name} 的预览命令`);
  // The project's ports are fixed: one preview per repository.
  for (const p of previews.values()) if (p.space === b.space && live(p)) await end(app, p, "stopped", "同一个仓库开了另一个预览", "replaced");
  // Dependencies first, by the same rule as coding: when this folder never ran the setup command, or its lockfiles changed.
  const repo = await findSpace(app, b.space);
  const prepared = repo ? await extensions("previewPreparation")[0]?.(app, root, b.space, target.folder) : undefined;
  const setup = repo && !prepared?.prepared ? setupCommandFor(repo, target.folder) : null;
  const setupAs = setup ? setupKey(target.folder, setup) : null;
  const now = Date.now();
  const base = pathPreviews(app) && usesPreviewBase(cmd.command) ? previewBasePath(id) : "/";
  // Started again under the same id: it keeps its own port (its links name it).
  const kept = (await previewRecord(app, id))?.direct_port ?? null;
  const p: Preview = {
    id, run: root, space: b.space, folder: target.folder, branch: target.branch, name: cmd.name, command: cmd.command,
    status: setupAs ? "preparing" : "starting", ports: [], startedAt: new Date(now).toISOString(), endedAt: null, exitCode: null, reason: null, base, mainPort: cmd.port ?? null, direct: null,
    pid: -1, current: "", log: "", idleSince: now, commandAt: now, everPorts: false, lastScan: 0, scanning: false, endKind: null,
  };
  previews.set(id, p);
  // Started again under the same id: the record is renewed (its key links stay).
  await run(app.db, "delete from preview_records where id = ?", id);
  await run(app.db, "insert into preview_records(id, run_id, space_id, name, base, started_at) values(?,?,?,?,?,?)", id, root, b.space, cmd.name, base === "/" ? "" : base, p.startedAt);
  // Not opened by path: its own port, when that way is on.
  if (base === "/" && directRange(app)) {
    p.direct = await allocateDirect(app, id, kept);
    if (p.direct.port) await run(app.db, "update preview_records set direct_port = ? where id = ?", p.direct.port, id);
  }
  changed(app);
  const go = async () => {
    Object.assign(p, { status: "starting", commandAt: Date.now() });
    await launch(app, p, cmd.command, prepared?.env, async (code) => {
      const ports = p.everPorts ? "" : "，没有开出端口（看输出）";
      await end(app, p, "exited", code === 0 ? `命令结束了${ports}` : `命令退出（${code ?? "被终止"}）${ports}`, "exited", code);
    });
  };
  if (setup && setupAs) {
    const started = Date.now();
    await launch(app, p, setup, undefined, async (code) => {
      if (p.status !== "preparing") return;
      if (code !== 0) return end(app, p, "exited", `准备命令失败（退出码 ${code ?? "被终止"}）`, "exited", code);
      setupDone(target.folder, setupAs);
      p.log = `${p.log}\n[omem] 依赖已准备，用时 ${Math.round((Date.now() - started) / 1000)} 秒\n`;
      await go();
    });
  } else await go();
  if (!timer) timer = setInterval(() => dbEvent(() => tick(app)), 2000).unref();
  return view(p);
}

const live = (p: Preview) => p.status === "preparing" || p.status === "starting" || p.status === "running";

/**
 * The environment a preview's commands run in: omem's own, minus NODE_ENV. The background service
 * runs omem with NODE_ENV=production (core/service.ts), and a dev server that inherits it builds
 * for production (hashed bundles, CDN asset hosts) instead of serving the workspace. A command that
 * wants a NODE_ENV sets it itself.
 *
 * `OMEM_PREVIEW_BASE`: the path the dev server serves under (`/pv/<id>/` when previews open by path,
 * else `/`, so the same command works both ways); `OMEM_PREVIEW_ID`; `OMEM_PREVIEW_PORT` and
 * `OMEM_PREVIEW_URL`: where the browser reaches it (for a hot-reload client that needs the port).
 */
export function previewEnv(base: NodeJS.ProcessEnv = process.env, p?: { id: string; base: string }, open?: { port?: number; url?: string }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, BROWSER: "none", OMEM_PREVIEW: "1" };
  delete env.NODE_ENV;
  if (p) Object.assign(env, { OMEM_PREVIEW_ID: p.id, OMEM_PREVIEW_BASE: p.base });
  if (p && p.base !== "/" && open?.port) env.OMEM_PREVIEW_PORT = String(open.port);
  if (p && p.base !== "/" && open?.url) env.OMEM_PREVIEW_URL = open.url.replace(/\/+$/, "") + p.base;
  return env;
}

/** Run one command of the preview in its folder (its own process group), output into its log. */
async function launch(app: App, p: Preview, command: string, tools: Record<string, string> | undefined, exited: (code: number | null) => unknown) {
  const isWin = process.platform === "win32";
  p.log = `${p.log}$ ${command}\n`.slice(-LOG_MAX);
  let child: ChildProcess;
  try {
    // Rejected before any process exists (a NUL in the command, a bad folder): the preview just ends.
    child = spawn(isWin ? (process.env.ComSpec ?? "cmd.exe") : "sh", isWin ? ["/d", "/s", "/c", `"${command}"`] : ["-c", command], {
      cwd: p.folder,
      detached: !isWin,
      windowsHide: true,
      windowsVerbatimArguments: isWin,
      stdio: ["ignore", "pipe", "pipe"],
      env: previewEnv({ ...process.env, ...tools }, p, app.config.preview),
    });
  } catch (e) {
    p.log = `${p.log}${(e as Error).message}\n`.slice(-LOG_MAX);
    Object.assign(p, { pid: -1, current: command });
    return end(app, p, "exited", "命令没能运行（看输出）", "exited", -1);
  }
  Object.assign(p, { pid: child.pid ?? -1, current: command });
  children.set(p.id, child);
  const add = (d: Buffer) => {
    p.log = (p.log + stripAnsi(d.toString())).slice(-LOG_MAX);
  };
  child.stdout?.on("data", add);
  child.stderr?.on("data", add);
  let done = false;
  child.on("error", (e) => dbEvent(async () => {
    add(Buffer.from(`\n${e.message}\n`));
    if (!done) (done = true), await end(app, p, "exited", "命令没能运行", "exited", -1);
  }));
  child.on("exit", (code) => dbEvent(async () => {
    if (!done) (done = true), await exited(code);
  }));
  await remember(app);
}

/** Whether `/` on the port answers with a web page (checked once per port). */
function isPage(host: string, port: number, path = "/") {
  return new Promise<boolean>((ok) => {
    const req = request({ host, port, path, method: "GET", headers: { accept: "text/html", host: `localhost:${port}` }, timeout: 5000 }, (res) => {
      ok(/text\/html/.test(String(res.headers["content-type"] ?? "")) || (res.statusCode ?? 0) >= 300 && (res.statusCode ?? 0) < 400);
      res.destroy();
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => ok(false));
    req.end();
  });
}

const idleMs = (app: App) => (app.config.preview?.idleMinutes ?? 30) * 60_000;

async function scan(app: App, p: Preview) {
  if (p.pid <= 1) return;
  p.scanning = true;
  try {
    const s = await scanPorts(p.pid);
    if (p.status !== "starting" && p.status !== "running") return;
    const before = new Map(p.ports.map((x) => [x.port, x]));
    p.ports = s.listening.map((l) => ({ port: l.port, hosts: l.hosts, page: before.get(l.port)?.page ?? null, connections: s.connections.get(l.port) ?? 0 }));
    if (p.ports.length) p.everPorts = true;
    if (p.ports.length && p.status === "starting") {
      Object.assign(p, { status: "running", idleSince: Date.now() });
      changed(app);
    }
    // A dev server can listen before its first build is done and answer 404 meanwhile: ask again for a while.
    for (const x of p.ports) if (x.page === null || (x.page === false && Date.now() - p.commandAt < 180_000)) x.page = await isPage(x.hosts[0], x.port, p.base);
    const now = Date.now();
    if (p.status === "starting") {
      if (now - p.commandAt > STARTUP_MS) await end(app, p, "stopped", `${STARTUP_MS / 60_000} 分钟还没有监听任何端口，停掉了`, "failed");
    } else if (p.ports.some((x) => x.connections > 0)) p.idleSince = now;
    else if (now - p.idleSince > idleMs(app)) await end(app, p, "stopped", `${Math.round(idleMs(app) / 60_000)} 分钟没人看，停掉了`, "idle");
  } catch (e) {
    p.log = (p.log + `\n[omem] 查端口失败：${(e as Error).message}\n`).slice(-LOG_MAX);
  } finally {
    p.lastScan = Date.now();
    p.scanning = false;
  }
}

async function tick(app: App) {
  const going = [...previews.values()].filter(live);
  if (!going.length && timer) {
    clearInterval(timer);
    timer = null;
    return;
  }
  for (const p of going) {
    // The workspace went back to the pool, or the change was applied or dropped.
    let here = true;
    try {
      here = (await previewFolders(app, p.run)).some((f) => norm(f.path) === norm(p.folder));
    } catch {
      here = false;
    }
    if (!here) {
      await end(app, p, "stopped", "交办的工作区已经收回", "gone");
      continue;
    }
    // Nothing listens while dependencies install. Then every 2 s while it comes up, every 15 s after.
    if (p.status === "preparing") continue;
    const every = p.status === "starting" || !p.ports.length ? 2000 : 15_000;
    if (!p.scanning && Date.now() - p.lastScan >= every) { await dbStart(() => scan(app, p)); }
  }
}

/** A forwarded connection to one of the preview's own ports, or null when it is not one. */
export function previewDial(id: string, port: number): { hosts: string[]; opened: () => void } | null {
  const p = previews.get(id);
  if (!p || (p.status !== "running" && p.status !== "starting")) return null;
  const x = p.ports.find((q) => q.port === port);
  if (!x) return null;
  return { hosts: x.hosts, opened: () => (p.idleSince = Date.now()) };
}

// ---- opened by path on the preview port (server/preview-open.ts) ---------------------------------

export type PreviewRecord = { id: string; run_id: string; space_id: string; name: string; base: string; started_at: string; ended_at: string | null; end_kind: PreviewEnd | null; direct_port: number | null };

/** What a preview id was started from: kept after it ends, so its link can start it again. */
export async function previewRecord(app: App, id: string): Promise<PreviewRecord | null> {
  const r = await one<PreviewRecord>(app.db, "select id, run_id, space_id, name, base, started_at, ended_at, end_kind, direct_port from preview_records where id = ?", id);
  return r ? { ...r, direct_port: r.direct_port == null ? null : Number(r.direct_port) } : null;
}

/** The space a preview belongs to, running or ended: who may open it is decided by this space. */
export async function previewSpace(app: App, id: string): Promise<string | null> {
  return previews.get(id)?.space ?? (await previewRecord(app, id))?.space_id ?? null;
}

/**
 * Where a request for the preview goes. `port`: one of its ports (`/pv/<id>/~<port>/…`), else the
 * main one: the port its command names (`名字@5555`; until that one listens the preview is still coming
 * up, whatever else already listens), else the first that answers with a web page, else the first.
 */
export type PreviewRoute =
  | { state: "running"; base: string; port: number; hosts: string[]; ports: number[]; main: number; opened: () => void }
  | { state: "starting"; base: string }
  | { state: "ended"; reason: string | null; resumable: boolean }
  | { state: "unknown" };

export async function previewRoute(app: App, id: string, port?: number): Promise<PreviewRoute> {
  const p = previews.get(id);
  if (p && live(p)) {
    if (p.status !== "running" || !p.ports.length) return { state: "starting", base: p.base };
    const main = p.mainPort ? p.ports.find((q) => q.port === p.mainPort) : p.ports.find((q) => q.page) ?? p.ports[0];
    // The named main port is not up yet (its first build): nothing is sent to another server meanwhile.
    if (!main) return { state: "starting", base: p.base };
    const x = (port ? p.ports.find((q) => q.port === port) : null) ?? main;
    return { state: "running", base: p.base, port: x.port, hosts: x.hosts, ports: p.ports.map((q) => q.port), main: main.port, opened: () => (p.idleSince = Date.now()) };
  }
  const r = await previewRecord(app, id);
  if (!r) return p ? { state: "ended", reason: p.reason, resumable: false } : { state: "unknown" };
  return { state: "ended", reason: p?.reason ?? null, resumable: !!r.end_kind && RESUMABLE.includes(r.end_kind) && (!!r.base || !!r.direct_port) };
}

/**
 * Start a preview that stopped for being idle (or with omem) again under the same id, when someone
 * who may see it opens its link: only while its workspace is still there, its command still exists
 * and still opens by path, and no other preview of the repository runs now (that one would be stopped).
 */
export async function resumePreview(app: App, id: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const r = await previewRecord(app, id);
  if (!r || !r.end_kind || !RESUMABLE.includes(r.end_kind)) return { ok: false, reason: "这个预览已经停了" };
  const busy = [...previews.values()].find((p) => p.space === r.space_id && live(p) && p.id !== id);
  if (busy) return { ok: false, reason: "这个仓库现在开着另一个预览（同一仓库同时只能开一个）" };
  let target: Awaited<ReturnType<typeof previewTargets>>[number] | undefined;
  try {
    target = (await previewTargets(app, r.run_id)).find((t) => t.space === r.space_id);
  } catch {
    target = undefined;
  }
  if (!target) return { ok: false, reason: "这个预览已经停了，它的工作区也已经收回" };
  const cmd = target.commands.find((c) => c.name === r.name);
  if (!cmd) return { ok: false, reason: `这个预览已经停了：预览命令“${r.name}”已经不在空间设置里` };
  const byPath = pathPreviews(app) && usesPreviewBase(cmd.command);
  if (!byPath && !(r.direct_port && directRange(app))) return { ok: false, reason: "这个预览已经停了：它的预览命令没有用 OMEM_PREVIEW_BASE，不能经链接打开" };
  try {
    await startPreview(app, { run: r.run_id, space: r.space_id, name: r.name }, id);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}

// ---- a preview's own port (`preview.ports`, server/preview-direct.ts) ----------------------------

/** The range read when the server started (null: off); the listeners follow `onPreviewsChanged`. */
const directRanges = new WeakMap<App, { from: number; to: number } | null>();
/** Ports of the range something else on this machine listens on: skipped when giving one out. */
const busyPorts = new WeakMap<App, Set<number>>();
const watchers = new Set<(app: App) => void>();

export function useDirectRange(app: App, range: { from: number; to: number } | null) {
  directRanges.set(app, range);
  busyPorts.delete(app);
}
export const directRange = (app: App) => directRanges.get(app) ?? null;

/** Called when a preview starts, comes up or ends (the direct listeners follow). */
export function onPreviewsChanged(fn: (app: App) => void): () => void {
  watchers.add(fn);
  return () => void watchers.delete(fn);
}
function changed(app: App) {
  for (const w of watchers) {
    try {
      w(app);
    } catch (e) {
      console.error(`[omem] 预览状态的监听出错：${(e as Error).message}`);
    }
  }
}

/** Something else listens on this port of the range: the preview that had it says why; the next ones skip it. */
export function noteDirectBusy(app: App, id: string, port: number, why: string) {
  let s = busyPorts.get(app);
  if (!s) busyPorts.set(app, (s = new Set()));
  s.add(port);
  const p = previews.get(id);
  if (p?.direct?.port === port) p.direct = { port, reason: `直通端口 ${port} 没能监听（${why}）：这台机器上可能有别的程序占着它` };
}
export function noteDirectListening(app: App, id: string, port: number) {
  busyPorts.get(app)?.delete(port);
  const p = previews.get(id);
  if (p?.direct?.port === port && p.direct.reason) p.direct = { port, reason: null };
}

/**
 * A port of the range for preview `id`: the one it had (started again under its id), else one no record
 * holds, else the one of the longest-ended preview no live key link opens (that one's old link stops
 * working). None left: why, and the preview runs on without one.
 */
async function allocateDirect(app: App, id: string, kept: number | null): Promise<{ port: number | null; reason: string | null }> {
  const range = directRange(app)!;
  const busy = busyPorts.get(app) ?? new Set<number>();
  if (kept && kept >= range.from && kept <= range.to) return { port: kept, reason: null };
  const held = new Set((await all<{ direct_port: number }>(app.db, "select direct_port from preview_records where direct_port between ? and ? and id <> ?", range.from, range.to, id)).map((r) => Number(r.direct_port)));
  for (let n = range.from; n <= range.to; n++) if (!held.has(n) && !busy.has(n)) return { port: n, reason: null };
  const old = (await all<{ id: string; direct_port: number }>(app.db,
    `select r.id, r.direct_port from preview_records r
      where r.direct_port between ? and ? and r.ended_at is not null and r.id <> ?
        and not exists (select 1 from preview_keys k where k.preview_id = r.id and k.revoked_at is null and k.expires_at > ?)
      order by r.ended_at limit 50`, range.from, range.to, id, isoNow()))
    .find((r) => !busy.has(Number(r.direct_port)) && !(previews.has(r.id) && live(previews.get(r.id)!)));
  if (old) {
    await run(app.db, "update preview_records set direct_port = null where id = ?", old.id);
    return { port: Number(old.direct_port), reason: null };
  }
  return { port: null, reason: `直通端口（preview.ports ${range.from}-${range.to}）都被别的预览占着（开着的，或停了但还有没过期的钥匙链接）：这个预览只能本人看。作废用不着的钥匙链接，或在设置里放宽端口范围` };
}

/**
 * A preview made before `preview.ports` was switched on has no port of its own, so no link: give it one
 * now, kept on its record (a running one's listener follows; one that ended for being idle or with omem
 * starts again when its link is opened). Its port, or null: it opens by path, ended for good, or none is left.
 */
export async function adoptDirectPort(app: App, id: string): Promise<number | null> {
  if (!directRange(app) || !app.db.isOpen) return null;
  const r = await previewRecord(app, id);
  if (!r || r.base) return null;
  if (r.direct_port) return r.direct_port;
  const p = previews.get(id);
  const running = !!p && live(p);
  if (!running && !(r.end_kind && RESUMABLE.includes(r.end_kind))) return null;
  const got = await allocateDirect(app, id, null);
  if (!got.port) return null;
  await run(app.db, "update preview_records set direct_port = ? where id = ?", got.port, id);
  if (running) p.direct = got;
  changed(app);
  return got.port;
}

/** The preview that holds this port of the range, or null. */
export async function previewByDirectPort(app: App, port: number): Promise<string | null> {
  return (await one<{ id: string }>(app.db, "select id from preview_records where direct_port = ? order by started_at desc limit 1", port))?.id ?? null;
}

/**
 * The previews whose own port should listen now: running or starting ones, ones a link starts again
 * (ended for being idle or with omem), and ones that ended a moment ago (their link says they stopped).
 */
export async function directListeners(app: App): Promise<{ id: string; port: number }[]> {
  const range = directRange(app);
  if (!range || !app.db.isOpen) return [];
  const linger = new Date(Date.now() - DIRECT_LINGER_MS).toISOString();
  return (await all<{ id: string; direct_port: number; ended_at: string | null; end_kind: PreviewEnd | null }>(app.db,
    "select id, direct_port, ended_at, end_kind from preview_records where direct_port between ? and ?", range.from, range.to))
    .filter((r) => !r.ended_at || (!!r.end_kind && RESUMABLE.includes(r.end_kind)) || r.ended_at > linger)
    .map((r) => ({ id: r.id, port: Number(r.direct_port) }));
}
