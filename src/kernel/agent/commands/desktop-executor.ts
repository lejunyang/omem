import { seqMap } from "../../../core/seq.ts";
import { dbTurn } from "../../../core/db.ts";
import { once } from "node:events";
import { closeSync, constants, existsSync, fstatSync, openSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { packageRoot } from "../../../setup.ts";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { OWNER } from "../../../core/users.ts";
import { runBrowserProfilesRoot } from "../accounts/accounts.ts";
import { clearStaleLock, clearStaleLocks } from "../../../adapters/remote/profiles.ts";
import { canonical, under } from "../sandbox/own-sandbox.ts";
import { launchRun, runDenials } from "../egress/egress-run.ts";
import { browserRefusalText, refusedBrowserUrl } from "../egress/egress-policy.ts";
import { addRunEvent } from "../run/runs.ts";
import { stop } from "../host/spawn.ts";
import { onToolTokenRevoked } from "../../../agents/tools.ts";
import type { ToolContext } from "../../tools/context.ts";
import { accountOf, egressRelayPath, type SandboxNetwork } from "../sandbox/sandbox.ts";

/** Where lent profiles show inside the executor (remote/lending.ts LENT_ROOT; kept here so this module loads without it). */
const LENT_ROOT = "/tmp/.omem-lent";

type Mounts = { home: string; ro: string[]; rw: string[]; file: string; env: NodeJS.ProcessEnv; masked: string[]; links: { path: string; target: string }[];
  /** Profiles lent to this run (remote/lending.ts): each one directory, writable, at its alias under the executor's private /tmp. */
  binds?: { source: string; path: string }[] };
type Start = (mounts: Mounts, network: SandboxNetwork, args: string[], pointers: { source: string; path: string }[]) => ChildProcessWithoutNullStreams;
type Call = { cwd: string; args: string[]; desktopPort?: number };
export type DesktopViewer = { signal: AbortSignal; endpoint(port: number): Promise<string>; assist(args: string[]): ReturnType<typeof spawn> };
/** `told`: when each host a call's `[omem]` line named was named, so a page that keeps asking is not named on every call. */
type Session = { ready: Promise<string>; viewer: DesktopViewer; close(): void; told: Map<string, number> };
export function desktopViewer(token: string) { return sessions.get(token)?.viewer; }
const sessions = new Map<string, Session>();
export function closeDesktopExecutor(token: string) { sessions.get(token)?.close(); }

function openDesktop(ctx: ToolContext, token: string, mounts: Mounts, start: Start, lent: { source: string; path: string }[]): Session {
  const { app, commandSandbox: scope, browserProfilesRoot } = ctx;
  const userId = ctx.userId;
  const owner = userId === OWNER;
  const profiles = runBrowserProfilesRoot(app, userId, !!accountOf(scope!.profile));
  const state = join(mounts.home, ".ai-auto-desktop");
  const writable = scope!.own?.plan.rw ?? [...scope!.workspace.rw, mounts.home];
  // Resolve only the host HOME alias, never a profile or state directory through a symlink.
  if (browserProfilesRoot !== profiles || canonical(profiles) !== profiles || canonical(state) !== state)
    throw new Error("桌面状态路径已改变");
  for (const path of [profiles, state]) mkdirSync(path, { recursive: true, mode: 0o700 });
  mounts.rw.push(profiles, state);
  // Another person's profile, approved for this run: only that directory, and only inside this sandbox's mounts.
  for (const bind of lent) {
    if (canonical(bind.source) !== bind.source || !statSync(bind.source).isDirectory()) throw new Error("借来的浏览器资料路径已改变");
    if (writable.some(root => under(bind.source, root) || under(root, bind.source))) throw new Error("借来的浏览器资料位于 Agent 可写目录");
  }
  mounts.binds = [...lent];
  if (lent.length) mounts.env.OMEM_BROWSER_LENT_ROOT = LENT_ROOT;
  for (const rel of [".config/google-chrome", ".config/chromium", ".config/microsoft-edge", ".config/BraveSoftware", ".mozilla", ".config/mozilla"])
    mounts.masked.push(join(mounts.home, rel));
  for (const dir of ["/opt/google/chrome", "/opt/microsoft/msedge", "/opt/brave.com/brave"]) {
    if (existsSync(dir) && !writable.some(root => under(dir, root) || under(root, dir))) mounts.ro.push(realpathSync(dir));
  }
  const helper = join(dirname(realpathSync(mounts.file)), "aad-browser");
  if (existsSync(helper)) {
    if (writable.some(dir => under(canonical(helper), dir))) throw new Error("桌面辅助程序位于 Agent 可写目录");
    mounts.ro.push(realpathSync(helper));
  }
  const origin = new URL(app.baseUrl!);
  origin.hostname = "127.0.0.1";
  Object.assign(mounts.env, { OMEM_BROWSER_PROFILES: profiles, OMEM_URL: origin.origin, OMEM_TOKEN: token });
  const pointers: { source: string; path: string }[] = [];
  const socketMount = (source: string | undefined, path: string) => {
    if (!source || !isAbsolute(source) || !statSync(source, { throwIfNoEntry: false })?.isSocket()) return false;
    pointers.push({ source: realpathSync(source), path });
    return true;
  };
  if (owner) {
    const display = process.env.DISPLAY ?? "";
    const number = /^:(\d+)(?:\.\d+)?$/.exec(display)?.[1];
    if (number && socketMount("/tmp/.X11-unix/X" + number, "/tmp/.X11-unix/X" + number)) {
      mounts.env.DISPLAY = display;
      const auth = process.env.XAUTHORITY || join(mounts.home, ".Xauthority");
      if (statSync(auth, { throwIfNoEntry: false })?.isFile()) {
        pointers.push({ source: realpathSync(auth), path: "/tmp/.omem-xauthority" });
        mounts.env.XAUTHORITY = "/tmp/.omem-xauthority";
      }
    }
    const runtime = process.env.XDG_RUNTIME_DIR;
    const wayland = process.env.WAYLAND_DISPLAY;
    if (runtime && wayland && socketMount(isAbsolute(wayland) ? wayland : join(runtime, wayland), "/tmp/.omem-wayland"))
      mounts.env.WAYLAND_DISPLAY = "/tmp/.omem-wayland";
    const bus = process.env.AT_SPI_BUS_ADDRESS?.match(/^unix:path=([^,;]+)$/)?.[1] ??
      (runtime && number ? join(runtime, "at-spi", "bus_" + display.slice(1)) : undefined);
    if (socketMount(bus, "/tmp/.omem-at-spi")) mounts.env.AT_SPI_BUS_ADDRESS = "unix:path=/tmp/.omem-at-spi";
  }
  const dir = mkdtempSync("/tmp/omem-aad-");
  const socket = join(dir, "control");
  const descriptors = new Set<number>();
  function pinSocket(path: string) {
    const fd = openSync(path, 0x200000 | constants.O_NOFOLLOW); // O_PATH, including Unix sockets.
    if (!fstatSync(fd).isSocket()) { closeSync(fd); throw new Error("桌面执行器套接字无效"); }
    descriptors.add(fd);
    return "/proc/self/fd/" + fd;
  }
  const controller = new AbortController();
  let child: ChildProcessWithoutNullStreams | undefined;
  let control: string | undefined;
  let closing = false;
  const unsubscribe = onToolTokenRevoked(token, close);
  function finish() {
    controller.abort();
    const sandbox = child;
    if (sandbox) stop(sandbox);
    for (const fd of descriptors) closeSync(fd);
    sessions.delete(token);
    rmSync(dir, { recursive: true, force: true });
    // A browser that did not close in time died with the sandbox and left a lock naming one of its PIDs.
    const sweep = () => setTimeout(() => { void clearStaleLocks(profiles); for (const b of lent) void clearStaleLock(b.source).catch(() => {}); }, 1000).unref();
    if (!sandbox || sandbox.exitCode !== null || sandbox.signalCode !== null) sweep();
    else sandbox.once("close", sweep);
  }
  function close() {
    if (closing) return;
    closing = true;
    unsubscribe();
    if (!control || !child || child.exitCode !== null || child.signalCode !== null) return finish();
    // Close the run's browsers as their windows would before the sandbox goes: Chromium then removes its
    // lock and writes its cookies. Killed with the sandbox, it would leave a lock naming a sandbox PID.
    let done = false;
    const end = () => { if (!done) { done = true; finish(); } };
    const req = request({ socketPath: control, method: "POST", path: "/close-browsers" });
    req.on("response", res => res.resume().on("end", end).on("error", end)).on("error", end);
    setTimeout(() => { req.destroy(); end(); }, 8000).unref();
    req.end();
  }
  const ready = dbTurn(async () => {
    controller.signal.throwIfAborted();
    const worker = realpathSync(fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./desktop-worker.ts" : "./desktop-worker.js", import.meta.url)));
    const aad = mounts.file;
    mounts.ro.push(worker, realpathSync(egressRelayPath));
    mounts.rw.push(dir);
    mounts.file = process.execPath;
    const script = canonical(join(packageRoot(), "skills/library/desktop-control/scripts/browser.mjs"));
    if (writable.some(root => under(script, root) || under(worker, root))) throw new Error("桌面执行器程序位于 Agent 可写目录");
    pointers.push({ source: script, path: "/tmp/.omem-browser.mjs" });
    const args = [worker, socket, aad];
    const mcp = { token, baseUrl: origin.origin, url: origin.origin + "/mcp", stdio: { command: "", args: [] } };
    child = await launchRun(scope!.profile, { app, ownSandbox: scope!.own, mcp, runId: ctx.runId, source: "executor", desktop: true, signal: controller.signal },
      (account, own) => start(mounts, (own?.network ?? account?.network)!, args, pointers));
    let diagnostics = "";
    child.stderr.on("data", part => diagnostics = (diagnostics + part).slice(-1000));
    const closed = once(child, "close").then(() => { close(); throw new Error("桌面执行器已结束 " + diagnostics); });
    await Promise.race([once(child.stdout, "data"), closed]);
    control = pinSocket(socket);
    return control;
  }).catch(e => { close(); throw e; });
  const endpoints = new Map<number, Promise<string>>();
  const viewer: DesktopViewer = {
    signal: controller.signal,
    endpoint(port) {
      controller.signal.throwIfAborted();
      const existing = endpoints.get(port);
      if (existing) return existing;
      const opened = ready.then(async socketPath => {
        const req = request({ socketPath, method: "POST", path: "/endpoint/" + port, signal: controller.signal });
        const response = once(req, "response"); req.end();
        const [res] = await response as [IncomingMessage]; res.resume();
        if (res.statusCode !== 200) throw new Error("桌面查看器连接失败");
        return pinSocket(join(dir, String(port)));
      }).catch(e => { endpoints.delete(port); throw e; });
      endpoints.set(port, opened);
      return opened;
    },
    assist(args) {
      controller.signal.throwIfAborted();
      const script = join(app.home, "bin/sandbox/bin/command-gate.mjs");
      return spawn(process.execPath, [script, "aad", "assist", ...args], { cwd: "/", stdio: "pipe",
        env: { OMEM_TOKEN: token, OMEM_URL: app.baseUrl, PATH: process.env.PATH } });
    }
  };
  return { ready, viewer, close, told: new Map() };
}

/** The page an aad call opens: `omem-browser open <资料> --url U` (browser.mjs) or `browser-record start --url U`. */
export function navigationUrl(args: string[]) {
  if (!(args[0] === "omem-browser" && args[1] === "open") && !(args[0] === "browser-record" && args[1] === "start")) return null;
  for (let i = 2; i < args.length; i++) {
    if (args[i] === "--url") return args[i + 1] ?? null;
    if (args[i]!.startsWith("--url=")) return args[i]!.slice("--url=".length);
  }
  return null;
}

/**
 * A member's run asks to open a page its executor's proxy is going to refuse: the reason and who can change
 * it, before Chrome starts, instead of a browser that only shows ERR_TUNNEL_CONNECTION_FAILED.
 */
export async function refusedNavigation(ctx: ToolContext, args: string[], resolve?: (host: string) => Promise<string>) {
  const raw = navigationUrl(args);
  return raw ? refusedBrowserUrl(ctx, raw, resolve) : null;
}

const line = (fd: number, text: string) => JSON.stringify([fd, Buffer.from(text).toString("base64")]) + "\n";

export async function runDesktop(ctx: ToolContext, token: string, mounts: Mounts, call: Call, start: Start,
  input: IncomingMessage, output: ServerResponse, signal: AbortSignal) {
  const lending = await import("../../../adapters/remote/lending.ts");
  const refused = await lending.refusedOpen(ctx, call.args) ?? await refusedNavigation(ctx, call.args);
  signal.throwIfAborted();
  if (refused) {
    if (ctx.runId) await addRunEvent(ctx.app, ctx.runId, "status", { text: "没有打开浏览器：" + refused, desktopRefused: navigationUrl(call.args) });
    output.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
    output.end(line(2, "[omem] " + refused + "\n") + JSON.stringify([0, 126]) + "\n");
    return;
  }
  const lent = sessions.has(token) ? [] : await lending.lentMounts(ctx.app, token);
  let session = sessions.get(token);
  if (!session) {
    session = openDesktop(ctx, token, mounts, start, lent.map(({ source, path }) => ({ source, path })));
    sessions.set(token, session);
  }
  const socketPath = await session.ready;
  signal.throwIfAborted();
  const header = Buffer.from(JSON.stringify({ args: call.args, cwd: call.cwd, port: call.desktopPort })).toString("base64");
  const started = Date.now();
  const req = request({ socketPath, method: "POST", path: "/", signal, headers: { "x-omem-call": header } });
  const response = once(req, "response");
  req.flushHeaders(); input.pipe(req);
  try {
    const [res] = await response as [IncomingMessage];
    if (res.statusCode !== 200) throw new Error("桌面执行器拒绝调用");
    output.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
    output.flushHeaders();
    // Output lines go on as they come (`aad assist` prints its one line and keeps running); only the exit code
    // (`[0, code]`, always last) is held back, so what the proxy refused meanwhile goes before it.
    let tail = "", exit = "";
    for await (const chunk of res) {
      tail += chunk;
      const cut = tail.lastIndexOf("\n") + 1;
      if (!cut) continue;
      let ready = tail.slice(0, cut);
      tail = tail.slice(cut);
      const at = ready.startsWith("[0,") ? 0 : ready.indexOf("\n[0,") + 1;
      if (at > 0 || ready.startsWith("[0,")) { exit += ready.slice(at); ready = ready.slice(0, at); }
      if (ready && !output.write(ready)) await once(output, "drain", { signal });
    }
    exit += tail;
    output.end((exit.startsWith("[0,") ? await refusedMeanwhile(ctx, session, started) : "") + exit);
  } finally { input.unpipe(req); req.destroy(); }
}

/** `[omem]` lines for the hosts the executor's proxy refused during one call (a redirect, a sign-in page, a later navigation). */
async function refusedMeanwhile(ctx: ToolContext, session: Session, since: number) {
  if (!ctx.runId) return "";
  const now = Date.now();
  const fresh = (await runDenials(ctx.app, ctx.runId, { source: "executor", since }))
    .filter(d => now - (session.told.get(d.host) ?? 0) > 5 * 60_000).slice(0, 3);
  for (const d of fresh) session.told.set(d.host, now);
  return (await seqMap(fresh, async d => line(2, "[omem] 这次调用里浏览器有请求被拒绝：" + await browserRefusalText(ctx.app, d.member, d.name, d) + "\n"))).join("");
}
