import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { dirname, join } from "node:path";
import type { App } from "../core/app.ts";
import { resolveCommand } from "../kernel/agent/host/spawn.ts";
import { findProcesses, freePort, killPid, reachable } from "../kernel/base/procs.ts";
import { alive, clearIdeProcess, isRecordedServeWeb, launchDetached, readIdeProcess, writeIdeProcess, type IdeProcess } from "./ide-process.ts";
import { nameForOthers, OWNER, userForToken } from "../core/users.ts";
import { cookies, SESSION_COOKIE, sessionFor } from "../kernel/identity/login/sessions.ts";
import { truncate } from "../core/util.ts";
import { sameOrigin, trustedLocal } from "../kernel/http/origin.ts";
import { NLS_ROUTE, packFor, rewriteWorkbench, translateMessages } from "./ide-locale.ts";
import { completeServer, DEFAULT_UPDATE_URL, downloadServer, latestServer, pruneServers, type ServerDownload } from "./ide-download.ts";
import {
  extensionDigest, findExtensionSource, installOmemExtension, listedExtensions, OMEM_EXTENSION, readJsonc, reusableExtensions, reuseExtensions, reuseSources,
  seedMachineSettings, typescriptTranspiler,
} from "./ide-setup.ts";
import { IDE_BASE, PLAIN_SCRIPT, VSDA_ROUTE, folderOfIdeUrl, trustWorkbench, withPlainContext, plainContextScript, serveVsda, deny } from "../adapters/remote/ide/workbench.ts";
import { DOWNLOAD_ROUTE, ideWaitingPage, safeNls, serveNls, STATIC, PACKABLE, IMMUTABLE, gzipAsync, acceptsGzip, packedPath, servePacked, storePacked } from "../adapters/remote/ide/assets.ts";

export { IDE_BASE, ideFolder, folderOfIdeUrl, trustWorkbench, withPlainContext, decryptVsda } from "../adapters/remote/ide/workbench.ts";

/**
 * Web VS Code under /ide (docs/v2/ide.md): the official `code serve-web`, started on first use on a
 * loopback port with a connection token only omem knows. omem proxies /ide (HTTP and WebSocket),
 * lets through only the owner (this machine without a configured token, or a session cookie the
 * owner got from `GET /api/ide/open`, the owner's login, or the owner's token from a forwarding
 * omem), and adds the token on the way in. It is a shell on this
 * machine, so never for members or guests. serve-web runs outside omem's process tree and outlives
 * omem's restarts (ide-process.ts); `omem service stop` stops it.
 */

const COOKIE = "omem_ide";

/** The serve-web this omem uses (started by it or by an earlier omem, ide-process.ts), and its data directory. */
let current: IdeProcess | null = null;
let currentHome = "";
let port = 0;
let token = "";
let starting: Promise<number> | null = null;
const sessions = new Set<string>();
/** omem's own HTTP server, for the address the omem extension in the web IDE connects to. */
let ownServer: Server | null = null;
/** What the last start put in (the omem extension, seeded settings, reused extensions), for the report. */
let prepared: Record<string, unknown> | null = null;
/** The server build serve-web runs, and omem's download of one (ide-download.ts), for the page and the report. */
let running: string | null = null;
let download: ServerDownload | null = null;
let downloading: Promise<void> | null = null;
let updateTimer: ReturnType<typeof setTimeout> | null = null;
/** Between two checks for a newer server build; a check happens a while after serve-web starts. */
const UPDATE_EVERY_MS = 24 * 3600_000;
const UPDATE_DELAY_MS = 60_000;

/** No server build yet: omem is downloading one and the page shows how far it is. */
export class IdeNotReady extends Error {}

/** Where omem looks for server builds; null when the owner turned it off (serve-web downloads then). */
function updateUrl(app: App) {
  const set = app.config.ide.web.updateUrl?.trim();
  return set === "off" ? null : set || DEFAULT_UPDATE_URL;
}

/**
 * The VS Code CLI to run: the configured command, else `code-tunnel` (the CLI itself, shipped beside
 * the desktop app's `code`), else `code` (the standalone CLI on a server). Null when none is there.
 */
export function ideCli(app: App) {
  const set = app.config.ide.web.command?.trim();
  for (const name of set ? [set] : ["code-tunnel", "code"]) {
    const found = resolveCommand(name);
    if (found) return { name, ...found, path: found.prefix.at(-1) ?? found.file };
  }
  return null;
}

/**
 * Start serve-web unless it runs; resolves to its port. One an earlier omem started (this omem was
 * restarted) is used again as it is, same port and token, so the windows open on it reconnect by
 * themselves; it is replaced when it is gone, does not answer, or runs another build or CLI.
 */
export function ensureIdeWeb(app: App): Promise<number> {
  if (current && currentHome === app.home && port && alive(current.pid)) return Promise.resolve(port);
  starting ??= (async () => {
    current = null;
    const dir = join(app.home, "ide");
    mkdirSync(dir, { recursive: true });
    const command = ideCli(app);
    const set = app.config.ide.web.command?.trim();
    if (!command)
      throw new Error(set ? `找不到 ${set}：在运行页“在 VS Code 中打开”旁的齿轮里改成 VS Code 命令行的完整路径` : "这台机器上找不到 VS Code 的命令行（code-tunnel、code）：装上 VS Code 或它的独立命令行，或在运行页“在 VS Code 中打开”旁的齿轮里填它的路径");
    // Run a build already here, even when a newer one is out: a newer one is fetched in the
    // background and used the next time serve-web starts. Without one omem downloads it first, so
    // the page can show the progress (serve-web's own download shows nothing for minutes).
    const cached = newestServer(dir);
    if (!cached && updateUrl(app)) {
      void fetchServer(app, "first");
      throw new IdeNotReady(download?.state === "error" ? `下载 VS Code 服务端失败：${download.error}` : "正在下载 VS Code 服务端，好了再打开");
    }
    const env = ideEnv(app);
    const envDigest = createHash("sha256").update(JSON.stringify([env.OMEM_URL ?? null, env.OMEM_TOKEN ?? null, env.OMEM_HOME ?? null])).digest("hex").slice(0, 16);
    const commit = cached?.commit ?? null;
    const kept = readIdeProcess(app.home);
    if (kept) {
      const ours = isRecordedServeWeb(kept);
      if (ours && kept.commit === commit && kept.cli === command.path && kept.env === envDigest && (await reachable(kept.port))) {
        use(app, kept);
        prepared = { at: new Date().toISOString(), kept: { pid: kept.pid, startedAt: kept.startedAt } };
        scheduleUpdate(app);
        return kept.port;
      }
      if (ours) killPid(kept.pid);
      clearIdeProcess(app.home);
    }
    reapOrphan(join(dir, "serve-web.pid"));
    reapServers(join(dir, "server"));
    const p = await freePort();
    const t = randomBytes(24).toString("hex");
    const args = ["serve-web", "--host", "127.0.0.1", "--port", String(p), "--connection-token", t, "--accept-server-license-terms", "--server-base-path", IDE_BASE, "--server-data-dir", join(dir, "server"), "--cli-data-dir", join(dir, "cli"), "--disable-telemetry"];
    // Without a commit serve-web tracks the latest release, even with a working server cached.
    if (commit) args.push("--commit-id", commit);
    prepared = await prepareIde(app).catch((e: Error) => ({ error: e.message }));
    const log = join(dir, "serve-web.log");
    let pid: number;
    try {
      pid = await launchDetached({ file: command.file, args: [...command.prefix, ...args], cwd: dir, env, log });
    } catch (e) {
      throw new Error(`没能启动网页版 VS Code（${command.name} serve-web）：${(e as Error).message}`);
    }
    // Recorded at once: a start that fails or an omem killed meanwhile leaves something the next start can stop.
    const started: IdeProcess = { pid, port: p, token: t, commit, cli: command.path, env: envDigest, startedAt: new Date().toISOString() };
    writeIdeProcess(app.home, started);
    for (let i = 0; i < 150; i++) {
      if (!alive(pid)) break;
      if (await reachable(p)) {
        use(app, started);
        scheduleUpdate(app);
        return p;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    killPid(pid);
    clearIdeProcess(app.home);
    let out = "";
    try {
      out = readFileSync(log, "utf8");
    } catch {}
    throw new Error(`没能启动网页版 VS Code（${command.name} serve-web）：${out.trim().slice(-800) || "命令不存在或没有输出"}`);
  })().finally(() => (starting = null));
  return starting;
}

function use(app: App, s: IdeProcess) {
  current = s;
  currentHome = app.home;
  port = s.port;
  token = s.token;
  running = s.commit;
}

/**
 * The environment serve-web, its server and so the extension host and terminals get: this omem's
 * address (and token, when it has one) for the omem extension to connect without setup. The web IDE
 * is the owner's shell on this machine, which can read omem's config anyway.
 */
function ideEnv(app: App): NodeJS.ProcessEnv {
  const address = ownServer?.address();
  const env: NodeJS.ProcessEnv = { ...process.env, OMEM_HOME: app.home };
  delete env.OMEM_URL;
  delete env.OMEM_TOKEN;
  if (address && typeof address === "object") env.OMEM_URL = `http://127.0.0.1:${address.port}`;
  if (app.config.token) env.OMEM_TOKEN = app.config.token;
  return env;
}

/** The newest complete cached server; interrupted downloads must not pin an unusable build. */
function newestServer(root: string) {
  const base = join(root, "cli", "serve-web");
  return (
    subdirs(base)
      .filter((c) => /^[0-9a-f]{40}$/.test(c))
      .filter((c) => completeServer(join(base, c)))
      .map((commit) => ({ commit, dir: join(base, commit), version: (readObject(join(base, commit, "product.json"))?.version as string | undefined) ?? null, at: statSync(join(base, commit)).mtimeMs }))
      .sort((a, b) => b.at - a.at)[0] ?? null
  );
}

/**
 * Download the newest server build, one download at a time: `first` while the page waits for it,
 * `update` beside the build that runs (kept; older ones go; the new one runs from the next start).
 */
function fetchServer(app: App, purpose: ServerDownload["purpose"]) {
  const url = updateUrl(app);
  if (!url) return Promise.resolve();
  downloading ??= (async () => {
    const root = join(app.home, "ide", "cli", "serve-web");
    const state: ServerDownload = { purpose, state: "checking", received: 0, total: null, startedAt: new Date().toISOString() };
    download = state;
    try {
      const build = await latestServer(url);
      Object.assign(state, { commit: build.commit, version: build.version });
      writeUpdateCheck(app, build.commit);
      if (!completeServer(join(root, build.commit))) {
        await downloadServer(root, build, (received, total, step) => Object.assign(state, { received, total, state: step }));
        pruneServers(root, [build.commit, ...(running ? [running] : [])]);
      }
      Object.assign(state, { state: "ready", finishedAt: new Date().toISOString() });
    } catch (e) {
      Object.assign(state, { state: "error", error: (e as Error).message, finishedAt: new Date().toISOString() });
      console.warn(`[omem] 网页版 VS Code：${purpose === "first" ? "下载" : "更新"}服务端失败：${(e as Error).message}`);
    }
  })().finally(() => (downloading = null));
  return downloading;
}

/** Check for a newer server build now instead of on the daily timer (tests, a diagnosis). */
export const updateIdeServer = (app: App) => fetchServer(app, "update");

const updateCheckFile = (app: App) => join(app.home, "ide", "update-check.json");
function writeUpdateCheck(app: App, latest: string) {
  try {
    writeFileSync(updateCheckFile(app), JSON.stringify({ checkedAt: new Date().toISOString(), latest }));
  } catch { /* checked again next start */ }
}

/** A while after serve-web is up, at most once a day: fetch a newer build for the next start. */
function scheduleUpdate(app: App) {
  if (updateTimer || !updateUrl(app)) return;
  const last = Date.parse(String(readObject(updateCheckFile(app))?.checkedAt ?? ""));
  const wait = Number.isNaN(last) ? UPDATE_DELAY_MS : Math.max(UPDATE_DELAY_MS, last + UPDATE_EVERY_MS - Date.now());
  updateTimer = setTimeout(() => {
    updateTimer = null;
    void fetchServer(app, "update").then(() => {
      if (current) scheduleUpdate(app);
    });
  }, wait);
  updateTimer.unref?.();
}

/** What the waiting page shows: omem's download, and whether a build is there to run. */
export function ideDownloadState(app: App) {
  return { download, ready: !!newestServer(join(app.home, "ide")), running };
}

/** Before serve-web starts: omem's extension, settings and (when asked) extensions from this machine. */
async function prepareIde(app: App) {
  const root = join(app.home, "ide");
  const serverData = join(root, "server");
  const extDir = join(serverData, "extensions");
  const web = app.config.ide.web;
  const out: Record<string, unknown> = { at: new Date().toISOString() };
  if (web.omemExtension !== false) out.omemExtension = installOmemExtension({ source: findExtensionSource(), extDir, serverData, transpile: await typescriptTranspiler() });
  const sources = reuseSources();
  if (web.reuseSettings !== false) out.seededSettings = seedMachineSettings(serverData, sources);
  if (web.reuseExtensions) out.reusedExtensions = reuseExtensions({ extDir, serverData, record: join(root, "reused-extensions.json"), sources, serverVersion: newestServer(root)?.version ?? null });
  return out;
}

/**
 * VS Code servers of this data directory still running without a serve-web above them (it was
 * killed and they were not in its process group): stopped, so they do not pile up with old settings.
 */
function reapServers(serverData: string) {
  for (const p of findProcesses(/server-main\.js/)) if (p.cmd.includes(`--server-data-dir ${serverData}`) && p.cmd.includes(`--server-base-path ${IDE_BASE}`)) killPid(p.pid);
}

/**
 * A serve-web recorded by an omem from before 2026-12-08 (`serve-web.pid`; it stopped serve-web with
 * itself, so one left over means it was killed): stopped before starting another, if the recorded
 * process still is one.
 */
function reapOrphan(file: string) {
  if (!existsSync(file)) return;
  const pid = Number(readFileSync(file, "utf8").trim());
  rmSync(file, { force: true });
  if (!pid || pid === process.pid) return;
  const cmd = process.platform === "win32"
    ? spawnSync("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: "utf8", windowsHide: true }).stdout
    : spawnSync("ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8" }).stdout;
  if (cmd?.includes("serve-web") && cmd.includes("--connection-token")) killPid(pid);
}

/** Stop the serve-web this omem uses and forget it (tests; `omem service stop` uses stopIdeProcess). */
export function stopIdeWeb() {
  // This omem started or checked it: no need to look at its command line again.
  if (current && alive(current.pid)) killPid(current.pid);
  if (currentHome) clearIdeProcess(currentHome);
  detachIdeWeb();
}

/**
 * omem is going away (a restart, a stop): serve-web keeps running for the next omem to use again;
 * only this omem's hold on it ends.
 */
export function detachIdeWeb() {
  if (updateTimer) clearTimeout(updateTimer);
  updateTimer = null;
  running = null;
  prepared = null;
  current = null;
  currentHome = "";
  port = 0;
  token = "";
  sessions.clear();
}

async function isCodeFolder(app: App, url: string) {
  const folder = folderOfIdeUrl(url);
  if (!folder) return false;
  const { codeRunsAt } = await import("../loops/coding/code.ts");
  try {
    return codeRunsAt(app, folder, null).length > 0;
  } catch {
    return false;
  }
}

/** A session for the owner's browser: the cookie that opens /ide. */
export function newIdeSession() {
  const id = randomBytes(24).toString("hex");
  sessions.add(id);
  return `${COOKIE}=${id}; Path=${IDE_BASE}; HttpOnly; SameSite=Lax`;
}

/**
 * The owner's: a session cookie, the owner's token (another omem forwarding for `omem peer open`),
 * the owner's login (logging in on, the page opened at its own address), or this machine when omem
 * trusts loopback (no token configured).
 *
 * The /ide session lives in memory: after omem restarts, or when /ide is opened directly (a bookmark,
 * VS Code reloading its window), only the login is left, so the login has to count by itself.
 */
export function ideAllowed(app: App, req: IncomingMessage) {
  const jar = cookies(req);
  // The cookie is sent along with another site's WebSocket too; its Origin gives it away.
  if (sessions.has(jar[COOKIE] ?? "")) return sameOrigin(req);
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) return userForToken(app, auth.slice(7)) === OWNER;
  const login = sessionFor(app, jar[SESSION_COOKIE]);
  if (login) return login.userId === OWNER && !login.restricted && sameOrigin(req);
  const ip = req.socket.remoteAddress ?? "";
  return !app.config.token && trustedLocal(req, ip, { refuseProxied: app.config.auth.enabled }) && !req.headers.authorization;
}

/** Headers for serve-web: its token added as the cookie it checks, omem's own cookie and auth left out. */
function upstreamHeaders(req: IncomingMessage) {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && k !== "cookie" && k !== "authorization") out[k] = v;
  const kept = (req.headers.cookie ?? "").split(";").map((c) => c.trim()).filter((c) => c && !c.startsWith(`${COOKIE}=`) && !c.startsWith(`${SESSION_COOKIE}=`) && !c.startsWith("vscode-tkn="));
  out.cookie = [...kept, `vscode-tkn=${token}`].join("; ");
  // The page tells the browser where to open its WebSocket from the host it was asked for: the
  // address the browser used (first hop's, through `omem peer open`), not serve-web's own port.
  out["x-forwarded-host"] = (req.headers["x-forwarded-host"] as string | undefined) ?? req.headers.host ?? out.host;
  out.host = `127.0.0.1:${port}`;
  return out;
}

/** An HTTP request under /ide (the raw request; its body not read yet). */
export async function proxyIde(app: App, req: IncomingMessage, res: import("node:http").ServerResponse) {
  if (!ideAllowed(app, req)) {
    const text = `网页版 VS Code 只对${nameForOthers(app, OWNER)}开放：在 omem 网页的运行页点“网页版 VS Code”打开。`;
    // The page itself, opened in a browser that is not logged in here: a way to log in first.
    if (req.method === "GET" && /text\/html/.test(String(req.headers.accept ?? "")) && app.config.auth.enabled) {
      res.writeHead(401, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return void res.end(`<!doctype html><meta charset="utf-8"><title>网页版 VS Code</title><p>${text}</p><p>还没有登录的话，先<a href="/#/login">登录 omem</a>，再回来刷新这一页。</p>`);
    }
    return deny(res, 401, text);
  }
  const sub = (req.url ?? "").slice(IDE_BASE.length).replace(/\?.*$/, "");
  // The waiting page asks how the download goes, and starts it again after a failure.
  if (sub === DOWNLOAD_ROUTE) {
    if (req.method === "POST" && download?.state === "error") void fetchServer(app, download.purpose);
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    return void res.end(JSON.stringify(ideDownloadState(app)));
  }
  if (sub === PLAIN_SCRIPT) {
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    return void res.end(plainContextScript());
  }
  if (sub === VSDA_ROUTE) return serveVsda(app, req, res);
  const own = NLS_ROUTE.exec(sub);
  if (own) return serveNls(app, own[1], own[2], req, res);
  const fixed = req.method === "GET" && acceptsGzip(req) ? STATIC.exec((req.url ?? "").slice(IDE_BASE.length)) : null;
  const packed = fixed ? packedPath(app, fixed[1], req.url!) : "";
  if (packed && servePacked(packed, res)) return;
  let p: number;
  try {
    p = await ensureIdeWeb(app);
  } catch (e) {
    if (e instanceof IdeNotReady && req.method === "GET" && /text\/html/.test(String(req.headers.accept ?? ""))) {
      res.writeHead(202, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(ideWaitingPage());
    }
    return deny(res, 503, (e as Error).message);
  }
  const headers = upstreamHeaders(req);
  // The workbench page gets its translated strings swapped (ide-locale.ts), a static file gzipped
  // here: both asked for uncompressed.
  const page = req.method === "GET" && /text\/html/.test(String(req.headers.accept ?? ""));
  if (page || packed) delete headers["accept-encoding"];
  const trusted = page && app.config.ide.web.trustCodeFolders !== false && (await isCodeFolder(app, req.url ?? ""));
  const up = request({ host: "127.0.0.1", port: p, method: req.method, path: req.url, headers }, (r) => {
    // Poll in the background: a slow first download must not keep reloading the whole page.
    if (r.statusCode === 202 && req.method === "GET" && /text\/html/.test(String(r.headers["content-type"]))) {
      r.resume();
      res.writeHead(202, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...(r.headers["set-cookie"] ? { "set-cookie": r.headers["set-cookie"] } : {}) });
      return res.end(ideWaitingPage());
    }
    if (page && r.statusCode === 200 && /text\/html/.test(String(r.headers["content-type"])) && !r.headers["content-encoding"]) {
      const chunks: Buffer[] = [];
      r.on("data", (c: Buffer) => chunks.push(c));
      r.on("end", () => {
        const html = withPlainContext(rewriteWorkbench(Buffer.concat(chunks).toString("utf8"), IDE_BASE, (commit, locale) => !!safeNls(app, commit, locale)));
        const body = Buffer.from(trusted ? trustWorkbench(html) : html, "utf8");
        const out: Record<string, string | string[] | undefined> = { ...r.headers, "content-length": String(body.length) };
        delete out["transfer-encoding"];
        res.writeHead(200, out);
        res.end(body);
      });
      r.on("error", () => res.destroy());
      return;
    }
    if (packed && r.statusCode === 200 && !r.headers["content-encoding"] && PACKABLE.test(String(r.headers["content-type"] ?? ""))) {
      const chunks: Buffer[] = [];
      r.on("data", (c: Buffer) => chunks.push(c));
      r.on("end", async () => {
        const body = await gzipAsync(Buffer.concat(chunks));
        storePacked(fixed![1], packed, body, String(r.headers["content-type"]));
        const out: Record<string, string | string[] | undefined> = { ...r.headers, "content-encoding": "gzip", "content-length": String(body.length), "cache-control": IMMUTABLE, vary: "accept-encoding" };
        delete out["transfer-encoding"];
        res.writeHead(200, out);
        res.end(body);
      });
      r.on("error", () => res.destroy());
      return;
    }
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  up.on("error", (e) => (res.headersSent ? res.destroy() : deny(res, 502, `网页版 VS Code 没有响应：${e.message}`)));
  req.pipe(up);
}

/** WebSocket upgrades under /ide go straight to serve-web, with the same check. */
export function attachIdeUpgrade(app: App, server: Server) {
  ownServer = server;
  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    if (!req.url?.startsWith(`${IDE_BASE}/`) && req.url !== IDE_BASE) return;
    if (!ideAllowed(app, req)) return void socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    ensureIdeWeb(app).then(
      (p) => {
        const upstream = connect(p, "127.0.0.1", () => {
          const headers = upstreamHeaders(req);
          const lines = Object.entries(headers).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => `${k}: ${x}`) : [`${k}: ${v}`]));
          upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
          if (head.length) upstream.write(head);
          upstream.pipe(socket);
          socket.pipe(upstream);
        });
        // Either side gone ends both: a half-open socket would keep the server from closing.
        const close = () => (upstream.destroy(), socket.destroy());
        for (const s of [upstream, socket]) s.on("error", close).on("close", close).on("end", close);
      },
      () => socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n"),
    );
  });
}

// ---- state, for diagnosing the web VS Code on a machine (peer command `ide`) --------------------
const readObject = (file: string) => (readJsonc(file) ?? null) as Record<string, any> | null;

const subdirs = (path: string) => (existsSync(path) ? readdirSync(path, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort() : []);
/** The connection token must not leave the machine in a command line or a log line. */
const redactIde = (s: string) => s.replace(/(--connection-token(?:-file)?[= ])\S+/g, "$1<已隐藏>").replace(/((?:vscode-tkn|tkn)=)[^\s;&"]+/g, "$1<已隐藏>");
function tailLines(file: string, n: number) {
  try {
    return readFileSync(file, "utf8").slice(-60_000).split(/\r?\n/).filter(Boolean).slice(-n).map((l) => redactIde(truncate(l, 400)));
  } catch {
    return [];
  }
}
const minorOf = (v: string | undefined) => Number(/^\D*(\d+)\.(\d+)/.exec(v ?? "")?.[2] ?? NaN);

/**
 * What the web VS Code on this machine is made of: the CLI, the server serve-web downloaded (version,
 * commit, terminal native modules), its data and extension directories, installed extensions and language
 * packs against the server's version, language and terminal settings, recent server logs and the
 * processes that run. Read-only; no tokens.
 */
export function ideWebReport(app: App) {
  const root = join(app.home, "ide");
  const serverDir = join(root, "server");
  const dataDir = join(serverDir, "data");
  const extDir = join(serverDir, "extensions");
  const configured = app.config.ide.web.command?.trim() || null;
  const cli = ideCli(app);
  const servers = subdirs(join(root, "cli", "serve-web")).map((commit) => {
    const dir = join(root, "cli", "serve-web", commit);
    const product = readObject(join(dir, "product.json")) ?? {};
    const pty = join(dir, "node_modules", "node-pty", "build", "Release");
    return {
      commit,
      version: (product.version as string | undefined) ?? null,
      quality: (product.quality as string | undefined) ?? null,
      binary: ["bin/code-server", "bin/code-server.cmd"].find((b) => existsSync(join(dir, b))) ?? null,
      nodePty: { installed: existsSync(join(dir, "node_modules", "node-pty")), native: existsSync(pty) ? readdirSync(pty).filter((f) => f.endsWith(".node")) : [] },
      modifiedAt: statSync(dir).mtime.toISOString(),
    };
  });
  // The one serve-web used last is the newest download.
  servers.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  const serverVersion = servers[0]?.version ?? undefined;

  const listed = readJsonc(join(extDir, "extensions.json"));
  const fromFile = Array.isArray(listed) ? listed.filter((e) => e?.identifier?.id).map((e) => `${e.identifier.id}@${e.version}`) : [];
  // Without extensions.json: the folder names, `<id>-<version>`.
  const extensions = fromFile.length ? fromFile : subdirs(extDir).map((d) => d.replace(/-(\d[\w.]*)$/, "@$1"));
  const packs = subdirs(extDir).filter((d) => /language-pack/i.test(d)).map((d) => {
    const pkg = readObject(join(extDir, d, "package.json"));
    const version = pkg?.version as string | undefined;
    return {
      extension: d,
      languages: ((pkg?.contributes?.localizations ?? []) as { languageId?: string }[]).map((l) => l.languageId).filter(Boolean),
      engine: (pkg?.engines?.vscode as string | undefined) ?? null,
      // A pack made for an older server translates the strings it knew; the newer ones come out in English or mismatched.
      minorsBehindServer: Number.isNaN(minorOf(serverVersion)) || Number.isNaN(minorOf(version)) ? null : minorOf(serverVersion) - minorOf(version),
    };
  });
  const registry = readObject(join(dataDir, "languagepacks.json")) ?? {};
  const registered = Object.entries(registry).map(([language, v]) => ({
    language,
    extensions: ((v?.extensions ?? []) as { extensionIdentifier?: { id?: string }; version?: string }[]).map((e) => `${e.extensionIdentifier?.id}@${e.version}`),
    translations: Object.keys(v?.translations ?? {}).length,
    mainFileExists: !!v?.translations?.vscode && existsSync(v.translations.vscode),
  }));

  const home = process.env.HOME || process.env.USERPROFILE || "";
  const argvFiles = [join(serverDir, "argv.json"), join(dataDir, "argv.json"), join(dataDir, "User", "argv.json"), ...(home ? [join(home, ".vscode-server", "argv.json"), join(home, ".vscode", "argv.json")] : [])];
  const argv = argvFiles.filter((f) => existsSync(f)).map((file) => ({ file, locale: (readObject(file)?.locale as string | undefined) ?? null }));
  const settings = [join(dataDir, "User", "settings.json"), join(dataDir, "Machine", "settings.json")].map((file) => {
    const all = readObject(file);
    return { file, exists: existsSync(file), parsed: !!all, relevant: Object.fromEntries(Object.entries(all ?? {}).filter(([k]) => /locale|language|terminal|shell/i.test(k))) };
  });

  const sessions = subdirs(join(dataDir, "logs")).slice(-5).reverse().map((name) => ({ name, files: readdirSync(join(dataDir, "logs", name)).sort() }));
  const latest = sessions[0]?.name;
  const logs = latest ? Object.fromEntries(["ptyhost.log", "remoteagent.log"].filter((f) => existsSync(join(dataDir, "logs", latest, f))).map((f) => [f, tailLines(join(dataDir, "logs", latest, f), 15)])) : {};

  // The recorded serve-web (it outlives omem's restarts), without its token.
  const kept = readIdeProcess(app.home);
  const recorded = kept ? { pid: kept.pid, port: kept.port, commit: kept.commit, cli: kept.cli, startedAt: kept.startedAt, alive: alive(kept.pid) } : null;

  // The interface strings omem gives the page (ide-locale.ts) for the newest server, per installed language.
  const newest = servers[0];
  const languages = [...new Set(packs.flatMap((p) => p.languages as string[]))];
  const interfaceStrings = newest
    ? languages.map((locale) => {
        const found = packFor(extDir, locale);
        const built = found ? translateMessages(join(root, "cli", "serve-web", newest.commit), found.main) : null;
        return { locale, server: newest.version, pack: found ? `${found.pack.id}@${found.pack.version}` : null, translated: built?.translated ?? null, total: built?.messages.length ?? null, result: built ? "按键翻译" : "英文（没有可用的语言包或服务端文件不全）" };
      })
    : [];

  // The omem extension and what could be reused from VS Code already on this machine (names, versions, counts; no contents).
  const source = findExtensionSource();
  const installedOmem = listedExtensions(extDir).find((e) => e.identifier.id.toLowerCase() === OMEM_EXTENSION);
  const installedDigest = installedOmem ? (readObject(join(extDir, installedOmem.relativeLocation ?? `${OMEM_EXTENSION}-${installedOmem.version}`, ".omem-source.json"))?.digest as string | undefined) : undefined;
  const sourceDigest = source ? extensionDigest(source) : null;
  const countKeys = (file: string) => {
    const o = readObject(file);
    return o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o).length : null;
  };
  const reuse = reuseSources().map((s) => {
    const userDir = dirname(s.settings);
    const keybindings = readJsonc(join(userDir, "keybindings.json"));
    return {
      kind: s.kind,
      settings: { file: s.settings, exists: existsSync(s.settings), keys: countKeys(s.settings) },
      ...(s.kind === "desktop" ? { keybindings: Array.isArray(keybindings) ? keybindings.length : null, snippets: existsSync(join(userDir, "snippets")) ? readdirSync(join(userDir, "snippets")).sort() : [] } : {}),
      extensions: { dir: s.extensions, exists: existsSync(s.extensions), list: reusableExtensions(s.extensions, newest?.version ?? null).map((x) => ({ id: `${x.id}@${x.version}`, platform: x.platform, engine: x.engine, fits: x.fits, why: x.why ?? null })) },
    };
  });
  return {
    cli: { name: cli?.name ?? null, path: cli?.path ?? null, configured },
    dirs: { root, cliData: join(root, "cli"), serverData: serverDir, userData: join(dataDir, "User"), extensions: extDir },
    servers,
    extensions,
    languagePacks: { installed: packs, registered },
    interfaceStrings,
    omemExtension: { enabled: app.config.ide.web.omemExtension !== false, source, sourceDigest, installed: installedOmem ? { version: installedOmem.version, digest: installedDigest ?? null, current: !!sourceDigest && installedDigest === sourceDigest } : null },
    reuse: {
      settings: app.config.ide.web.reuseSettings !== false,
      extensions: !!app.config.ide.web.reuseExtensions,
      seeded: readObject(join(dataDir, "Machine", ".omem-seeded.json")),
      reused: readJsonc(join(root, "reused-extensions.json")),
      sources: reuse,
    },
    lastStart: prepared,
    serverDownload: { ...ideDownloadState(app), lastCheck: readObject(join(root, "update-check.json")) },
    locale: { argv, settings, env: Object.fromEntries(["LANG", "LANGUAGE", "LC_ALL", "LC_MESSAGES"].map((k) => [k, process.env[k] ?? null])) },
    terminal: { shell: process.env.SHELL ?? process.env.ComSpec ?? null, nodePty: servers[0]?.nodePty ?? null },
    logs: { sessions, ...logs },
    running: {
      own: current && currentHome === app.home && alive(current.pid) ? { pid: current.pid, port } : null,
      recorded,
      processes: findProcesses(/serve-web|server-main\.js|bin[\\/]code-server|ptyHost/i).slice(0, 20).map((p) => ({ pid: p.pid, cmd: redactIde(truncate(p.cmd, 500)) })),
    },
  };
}
