import { spawnSync } from "node:child_process";
import { createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { App } from "../core/app.ts";
import { resolveCommand } from "../agents/spawn.ts";
import { findProcesses, freePort, killPid, reachable } from "../core/procs.ts";
import { alive, clearIdeProcess, isRecordedServeWeb, launchDetached, readIdeProcess, writeIdeProcess, type IdeProcess } from "./ide-process.ts";
import { nameForOthers, OWNER, userForToken } from "../core/users.ts";
import { cookies, SESSION_COOKIE, sessionFor } from "../auth/sessions.ts";
import { truncate } from "../core/util.ts";
import { sameOrigin, trustedLocal } from "./origin.ts";
import { NLS_ROUTE, packFor, rewriteWorkbench, translateMessages, workbenchNls } from "./ide-locale.ts";
import { completeServer, DEFAULT_UPDATE_URL, downloadServer, latestServer, pruneServers, type ServerDownload } from "./ide-download.ts";
import { extensionDigest, findExtensionSource, installOmemExtension, listedExtensions, OMEM_EXTENSION, readJsonc, reusableExtensions, reuseExtensions, reuseSources, seedMachineSettings, typescriptTranspiler } from "./ide-setup.ts";

/**
 * Web VS Code under /ide (docs/v2/ide.md): the official `code serve-web`, started on first use on a
 * loopback port with a connection token only omem knows. omem proxies /ide (HTTP and WebSocket),
 * lets through only the owner (this machine without a configured token, or a session cookie the
 * owner got from `GET /api/ide/open`, the owner's login, or the owner's token from a forwarding
 * omem), and adds the token on the way in. It is a shell on this
 * machine, so never for members or guests. serve-web runs outside omem's process tree and outlives
 * omem's restarts (ide-process.ts); `omem service stop` stops it.
 */
export const IDE_BASE = "/ide";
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
/** The waiting page's own route under /ide: the download's progress (GET), a retry (POST). */
const DOWNLOAD_ROUTE = "/__omem/server-download";
/**
 * A plain http:// address other than localhost (the server's LAN IP) is not a secure context: the
 * browser has no `crypto.subtle`, which VS Code uses to decrypt the vsda module it signs its connection
 * with, so the page opened and then said “Unauthorized client refused”. On such a page a script
 * (PLAIN_SCRIPT, put right after the page's configuration) leaves VS Code's own decryption out (an
 * empty `serverLicense`, the key it decrypts with) and fetches the module from VSDA_ROUTE, decrypted here.
 */
const PLAIN_SCRIPT = "/__omem/plain-context.js";
const VSDA_ROUTE = "/__omem/vsda.wasm";
const plainVsda = new Map<string, Buffer>();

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

/** A local path as the web client's `folder` query takes it: forward slashes, `/c:/…` for a Windows drive. */
export function ideFolder(path: string) {
  const p = path.replace(/\\/g, "/");
  return /^[a-zA-Z]:/.test(p) ? `/${p[0].toLowerCase()}${p.slice(1)}` : p;
}

/** The local path in a workbench URL's `folder` query (ideFolder's form back), or null. */
export function folderOfIdeUrl(url: string) {
  const q = url.indexOf("?");
  const folder = q < 0 ? null : new URLSearchParams(url.slice(q + 1)).get("folder");
  if (!folder) return null;
  return /^\/[a-zA-Z]:/.test(folder) ? folder.slice(1) : folder;
}

/**
 * The workbench page with workspace trust turned off: VS Code then treats the folder as trusted
 * without asking. Only for a coding delegation's own folder (its worktree or where it was applied):
 * the trust VS Code remembers lives in the browser and goes by path, so every new worktree asked again.
 */
export function trustWorkbench(html: string) {
  return html.replace(/(&quot;|")enableWorkspaceTrust\1:true/, "$1enableWorkspaceTrust$1:false");
}

/** The workbench page with PLAIN_SCRIPT after its base-URL meta (both metas exist when it runs, before the workbench reads them). */
export function withPlainContext(html: string) {
  const tag = `<script src="${IDE_BASE}${PLAIN_SCRIPT}"></script>`;
  for (const id of ["vscode-workbench-web-base-url", "vscode-workbench-web-configuration"]) {
    const meta = new RegExp(`<meta id="${id}"[^>]*>`);
    if (meta.test(html)) return html.replace(meta, (m) => m + tag);
  }
  return html;
}

/** Runs in the browser; does nothing in a secure context (https, localhost), where VS Code decrypts by itself. */
function plainContextScript() {
  return `(() => {
  if (window.isSecureContext) return;
  const config = document.getElementById("vscode-workbench-web-configuration");
  const base = document.getElementById("vscode-workbench-web-base-url")?.getAttribute("data-settings") ?? "";
  const commit = /stable-([0-9a-f]{40})/.exec(base)?.[1];
  if (!config || !commit) return;
  try {
    const settings = JSON.parse(config.getAttribute("data-settings"));
    settings.productConfiguration = Object.assign({}, settings.productConfiguration, { serverLicense: [] });
    config.setAttribute("data-settings", JSON.stringify(settings));
  } catch (e) {
    console.warn("[omem] http 地址下没能调整网页版 VS Code 的配置", e);
    return;
  }
  const plain = ${JSON.stringify(IDE_BASE + VSDA_ROUTE)} + "?commit=" + commit;
  const original = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input && input.url;
    if (typeof url === "string" && /\\/node_modules(?:\\.asar)?\\/vsda\\/rust\\/web\\/vsda_bg\\.wasm(?:[?#]|$)/.test(url))
      return original.call(this, plain, { cache: "no-store", credentials: "same-origin" });
    return original.apply(this, arguments);
  };
})();
`;
}

/**
 * vsda's WebAssembly as VS Code decrypts it in the browser (AES-256-CBC, keys and IVs taken in turn
 * from the build's `serverLicense`), for a page without `crypto.subtle`.
 */
export function decryptVsda(serverDir: string) {
  const product = JSON.parse(readFileSync(join(serverDir, "product.json"), "utf8")) as { serverLicense?: string[] };
  const key = Buffer.from((product.serverLicense ?? []).join("\n"), "utf8");
  let data = readFileSync(join(serverDir, "node_modules", "vsda", "rust", "web", "vsda_bg.wasm"));
  const KEY = 32, IV = 16;
  for (let n = 0; n + KEY + IV < key.length; n += KEY + IV) {
    const d = createDecipheriv("aes-256-cbc", key.subarray(n + IV, n + IV + KEY), key.subarray(n, n + IV));
    data = Buffer.concat([d.update(data), d.final()]);
  }
  if (data.subarray(0, 4).toString("hex") !== "0061736d") throw new Error("解密后不是 WebAssembly");
  return data;
}

function serveVsda(app: App, req: IncomingMessage, res: import("node:http").ServerResponse) {
  const commit = new URLSearchParams((req.url ?? "").split("?")[1] ?? "").get("commit") ?? "";
  if (!/^[0-9a-f]{40}$/.test(commit)) return deny(res, 400, "commit 不对");
  let body = plainVsda.get(commit);
  if (!body) {
    try {
      body = decryptVsda(join(app.home, "ide", "cli", "serve-web", commit));
    } catch (e) {
      return deny(res, 404, `没有这个版本的 vsda：${(e as Error).message}`);
    }
    plainVsda.set(commit, body);
  }
  res.writeHead(200, { "content-type": "application/wasm", "content-length": String(body.length), "cache-control": "no-store" });
  res.end(body);
}

async function isCodeFolder(app: App, url: string) {
  const folder = folderOfIdeUrl(url);
  if (!folder) return false;
  const { codeRunsAt } = await import("../agents/code.ts");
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

const deny = (res: { writeHead: (s: number, h: Record<string, string>) => void; end: (b: string) => void }, status: number, text: string) => {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(text);
};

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

/**
 * Shown while there is no server build to run: omem's download with its progress (or, with omem's
 * download turned off, serve-web's own, which shows none), entered by itself once ready.
 */
function ideWaitingPage() {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>准备 VS Code</title>
<style>body{font:15px/1.7 system-ui;margin:24px;max-width:680px;overflow-wrap:anywhere;color-scheme:light dark}button{font:inherit;padding:6px 16px;cursor:pointer}pre{white-space:pre-wrap}progress{width:100%;height:10px}</style>
<h1 style="font-size:22px">正在准备网页版 VS Code</h1>
<p>首次使用需要下载服务端；所有项目共用，已有完整版本会直接复用，新版本以后在后台下载。准备好了会自动进入。</p>
<progress id="bar" hidden></progress>
<p id="status" role="status">正在检查……</p><pre id="error" hidden></pre><button id="retry" hidden>重新下载</button>
<script>
const route = '${IDE_BASE}${DOWNLOAD_ROUTE}';
const status = document.getElementById('status');
const error = document.getElementById('error');
const retry = document.getElementById('retry');
const bar = document.getElementById('bar');
let started = Date.now();
let timer;
let last = null;
const mb = (n) => (n / 1048576).toFixed(n >= 10485760 ? 0 : 1) + ' MB';
const waited = () => Math.floor((Date.now() - started) / 1000);
function stop(message, detail = '') {
  clearTimeout(timer);
  bar.hidden = true;
  status.textContent = message;
  error.textContent = detail;
  error.hidden = !detail;
  retry.hidden = false;
}
function show(d) {
  const version = d.version ? ' ' + d.version : '';
  if (d.state === 'checking') { bar.hidden = false; bar.removeAttribute('value'); return '正在查询最新的服务端版本……'; }
  if (d.state === 'extracting') { bar.hidden = false; bar.removeAttribute('value'); return '已下载' + version + '（' + mb(d.received) + '），正在解压……'; }
  bar.hidden = false;
  const now = Date.now();
  const speed = last && now > last.at ? (d.received - last.received) / ((now - last.at) / 1000) : 0;
  last = { at: now, received: d.received };
  const rate = speed > 0 ? '，' + mb(speed) + '/s' : '';
  if (!d.total) { bar.removeAttribute('value'); return '正在下载服务端' + version + '：已下载 ' + mb(d.received) + rate; }
  bar.max = d.total; bar.value = d.received;
  const left = speed > 0 ? '，约 ' + Math.max(1, Math.round((d.total - d.received) / speed)) + ' 秒' : '';
  return '正在下载服务端' + version + '：' + mb(d.received) + ' / ' + mb(d.total) + '（' + Math.floor(d.received * 100 / d.total) + '%' + rate + left + '）';
}
async function check() {
  if (waited() >= 1800) return stop('准备超过 30 分钟。下载可能较慢或已中断，可稍后重新检查。');
  try {
    const state = await (await fetch(route, {cache: 'no-store', signal: AbortSignal.timeout(15000)})).json();
    const d = state.download;
    if (!state.ready && d && d.purpose === 'first' && d.state === 'error') return stop('下载 VS Code 服务端失败。', d.error || '');
    if (!state.ready && d && d.purpose === 'first' && d.state !== 'ready') {
      status.textContent = show(d);
      timer = setTimeout(check, 1000);
      return;
    }
    // A build is here, or serve-web downloads one itself (no progress to show then).
    const response = await fetch(location.href, {cache: 'no-store', headers: {accept: 'text/html'}, signal: AbortSignal.timeout(30000)});
    if (response.status === 200) { location.reload(); return; }
    if (response.status !== 202) return stop('准备失败（HTTP ' + response.status + '）', await response.text());
    bar.hidden = false; bar.removeAttribute('value');
    status.textContent = '已等待 ' + waited() + ' 秒，服务端仍在准备中……';
    timer = setTimeout(check, 3000);
  } catch (e) { stop('检查连接失败，请重新检查。', e.message); }
}
retry.onclick = async () => {
  started = Date.now(); last = null; retry.hidden = true; error.hidden = true;
  status.textContent = '正在重新下载……';
  await fetch(route, {method: 'POST', cache: 'no-store'}).catch(() => {});
  check();
};
timer = setTimeout(check, 300);
</script></html>`;
}

/** The interface strings omem built for a server build and language; null (English) when it cannot. */
function safeNls(app: App, commit: string, locale: string) {
  try {
    return workbenchNls(join(app.home, "ide"), commit, locale);
  } catch {
    return null;
  }
}

async function serveNls(app: App, commit: string, locale: string, req: IncomingMessage, res: import("node:http").ServerResponse) {
  const built = safeNls(app, commit, decodeURIComponent(locale));
  if (!built) return deny(res, 404, "没有这一版的界面翻译");
  // Rebuilt when the language pack changes: asked again each time, sent again only when it did.
  const st = statSync(built.file);
  const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  const head = { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", etag, vary: "accept-encoding" };
  if (req.headers["if-none-match"] === etag) return void res.writeHead(304, head).end();
  const body = readFileSync(built.file);
  if (!acceptsGzip(req)) return void res.writeHead(200, head).end(body);
  const packed = await gzipAsync(body);
  res.writeHead(200, { ...head, "content-encoding": "gzip", "content-length": String(packed.length) });
  res.end(packed);
}

// ---- serve-web's static files: compressed once, kept for the build ---------------------------
// serve-web sends them uncompressed (workbench.js alone is over 20 MB), slow through `omem peer
// open` and a middle node. Under /ide/stable-<commit>/static/ a file never changes within a build:
// gzipped once into <home>/ide/gzip/<commit>/ and served from there, `immutable` for the browser.
const STATIC = /^\/stable-([0-9a-f]{40})\/static\/[^?#]+$/;
const PACKABLE = /^(text\/|application\/(javascript|json|xml|wasm)|image\/svg)/;
const IMMUTABLE = "public, max-age=31536000, immutable";
const gzipAsync = promisify(gzip);
const acceptsGzip = (req: IncomingMessage) => /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
const packedPath = (app: App, commit: string, url: string) => join(app.home, "ide", "gzip", commit, createHash("sha1").update(url).digest("hex"));
let prunedFor = "";

function servePacked(file: string, res: import("node:http").ServerResponse) {
  let type: string;
  let body: Buffer;
  try {
    type = (JSON.parse(readFileSync(`${file}.json`, "utf8")) as { type: string }).type;
    body = readFileSync(`${file}.gz`);
  } catch {
    return false;
  }
  res.writeHead(200, { "content-type": type, "content-encoding": "gzip", "content-length": String(body.length), "cache-control": IMMUTABLE, vary: "accept-encoding" });
  res.end(body);
  return true;
}

/** The body first, its type last: a file with a type is complete. Other builds' files go. */
function storePacked(commit: string, file: string, body: Buffer, type: string) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.gz.tmp`, body);
    renameSync(`${file}.gz.tmp`, `${file}.gz`);
    writeFileSync(`${file}.json`, JSON.stringify({ type }));
    if (prunedFor === commit) return;
    prunedFor = commit;
    const root = dirname(dirname(file));
    for (const d of readdirSync(root)) if (d !== commit) rmSync(join(root, d), { recursive: true, force: true });
  } catch { /* served uncached next time */ }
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
