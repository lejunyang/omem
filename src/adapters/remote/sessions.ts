import { seqFlatMap, seqSome } from "../../core/seq.ts";
import WebSocket from "ws";
import { loginProfile, type BrowserLease } from "../../kernel/agent/credentials/browser/grants.ts";
import { prepareManualLogin } from "./browser/login.ts";
import type { DesktopViewer } from "../../kernel/agent/commands/desktop-executor.ts";
import type { ChildProcess } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../core/app.ts";
import { HttpError, newId, now } from "../../core/util.ts";
import { all, dbTurn, dbLater, dbBegun, dbStart, dbEvent, dbAfter } from "../../core/db.ts";
import { capabilityAccess } from "../../kernel/identity/capabilities.ts";
import { can, isOwner } from "../../kernel/identity/permissions.ts";
import { effectiveGrant, endSessionGrants, grantsFor, recentlyEnded, type Mode } from "./grants.ts";
import { OWNER, activeUser, findUser, nameForOthers } from "../../core/users.ts";
import { canonical } from "../../kernel/agent/sandbox/own-sandbox.ts";
import { AadMcp, aadJson, assistCommand, finalJson, firstJsonLine, spawnAad, spawnAssistProgram, type AssistProgram } from "./browser/aad.ts";
import { checkGuardedUrl, guardedBrowserEnv } from "./bridge/browser-guard.ts";
import { createRecording, recordingDir, recordingSummary, updateRecording, type Recording } from "./recording/recordings.ts";
import { cachedProbe, deviceViewerArgs, probeRunning, probeVideo, readSettings, viewerArgs } from "./settings.ts";
import { alivePort, checkName, clearStaleLock, closeBrowserAt, markNew, profilesRoot, resolveName } from "./profiles.ts";
import { attachedDevices, connectDevice, isAdbAddress } from "./devices/aactl.ts";
import { requireProvider } from "./devices/access.ts";
import { acquireDevice, type DeviceRequest, type DeviceReservation } from "./devices/leases.ts";

/**
 * Remote sessions (docs/v2/adapters/remote.md): a browser page, desktop or Android device, shown and driven
 * through an assist process which omem forwards under /remote/<id>/ (http.ts). They live in memory and end
 * with omem, when closed, or after IDLE without anyone looking. Recordings are kept (recordings.ts).
 */

export type RemoteKind = "browser" | "desktop" | "device";

type Live = {
  id: string;
  kind: RemoteKind;
  title: string;
  userId: string;
  createdAt: string;
  /** Where assist listens on loopback, and the token every request to it carries. */
  assist: Awaited<ReturnType<typeof startAssist>>;
  /** What assist shows (its arguments without the picture settings), to start it again with others. */
  source: string[];
  /** Browser sessions: the `aad mcp` that opened the browser, and records and replays on it. */
  mcp?: AadMcp;
  browser?: { name: string; port: number; pageId: string; url: string | null; profile: string | null };
  /** Browser sessions others work in: everything it fetches goes through browser-guard.ts, never to this machine. */
  guarded?: boolean;
  login?: BrowserLease;
  unwatchLogin?: () => void;
  /** Desktop sessions: the one window shared, when not the whole screen; a recording watches it. */
  window?: string;
  device?: { serial: string; model: string | null; lease?: DeviceReservation; refreshLease?: () => void };
  /** An agent's page. `ended`: its run is over; the page stays only while someone watches it. */
  origin?: { runId: string; spaceId: string; detach: () => void; ended?: boolean };
  /** A browser on someone else's profile lent to the run (lending.ts): its owner sees it and may take it back. */
  lend?: { id: string; lender: string; mode: string };
  /** Closes the browser when the session ends: one taken over or left by a finished run (not opened by `mcp`). */
  release?: () => Promise<void>;
  recording?: { id: string; done?: Promise<any>; proc?: ChildProcess };
  connections: Set<{ userId: string; mode: Mode }>;
  idleSince: number;
};

const IDLE_MS = 30 * 60_000;
/** A finished run's page someone was watching: closed this long after the last viewer leaves. */
const ENDED_IDLE_MS = 5 * 60_000;
const live = new Map<string, Live>();
let sweeper: NodeJS.Timeout | null = null;

export const sessionView = (s: Live, hideEndpoint = false) => ({
  id: s.id,
  kind: s.kind,
  title: s.title,
  createdAt: s.createdAt,
  browser: s.browser ? { name: s.browser.name, url: s.browser.url, profile: s.browser.profile } : null,
  window: s.window ?? null,
  device: s.device ? { serial: hideEndpoint ? s.device.lease?.info.label ?? s.title : s.device.serial, model: s.device.model,
    provider: s.device.lease?.provider ?? null, expiresAt: s.device.lease?.info.expiresAt ?? null } : null,
  recording: s.recording?.id ?? null,
  viewers: s.connections.size,
  guarded: !!s.guarded,
  lend: s.lend ? { lender: s.lend.lender, mode: s.lend.mode } : null,
});

export async function viewerAccess(app: App, s: Live, user: string) {
  if (s.login) {
    if (user !== s.userId || !await s.login.valid() || (!s.origin && !await mayBrowse(app, user))) throw new HttpError(403, "只能查看自己的专用浏览器");
    return { mode: "operate" as Mode, grantId: null, expiresAt: null, masked: true };
  }
  if (s.device?.lease?.expired) throw new HttpError(404, "远程会话已经结束");
  if (s.device?.lease && s.userId === user) {
    if (!await s.device.lease.authorized()) throw new HttpError(403, "没有使用这个设备来源的权限");
    return { mode: "operate" as Mode, grantId: null, expiresAt: null, masked: !await isOwner(app, user) };
  }
  const managesBrowser = user === OWNER && s.kind === "browser";
  if (managesBrowser || (s.userId === user && (s.origin ? activeUser(await findUser(app, user)) : user === OWNER || (s.kind === "browser" && await mayBrowse(app, user)))))
    return { mode: "operate" as Mode, grantId: null, expiresAt: null };
  // The owner of a lent profile watches what the borrowing run does with it; the run keeps the controls.
  if (await lentBy(app, s, user)) return { mode: "view" as Mode, grantId: null, expiresAt: null };
  const grant = await effectiveGrant(app, s, user);
  if (!grant) throw new HttpError(403, "没有这个会话的有效授权");
  // A browser that can reach this machine is only shown to someone else, never handed over (browser-guard.ts).
  const mode: Mode = s.kind === "browser" && grant.mode === "operate" && !s.guarded && user !== OWNER ? "view" : grant.mode;
  return { mode, grantId: grant.id, expiresAt: grant.expiresAt };
}

/**
 * Who may open browser sessions of their own: the owner, and someone given `remote.browser` (or the
 * older `desktop.control`). Desktop sessions stay the owner's alone. Device access is independent.
 */
export async function mayBrowse(app: App, user: string) {
  return user === OWNER || await can(app, user, "remote.browser") || await can(app, user, "desktop.control");
}

export function ownsAgentBrowser(user: string) {
  return [...live.values()].some(s => s.origin && s.userId === user);
}

/** This person lent the profile this session's browser runs on (and is still an active user). */
const lentBy = async (app: App, s: Live, user: string) => !!s.lend && s.lend.lender === user && s.userId !== user && !s.origin?.ended &&
  (user === OWNER || activeUser(await findUser(app, user)));

/** The pages a lend's browser has on the 远程 page (lending.ts closes them when it ends). */
export const lentSessions = (lendId: string) => [...live.values()].filter(s => s.lend?.id === lendId).map(s => s.id);

export async function listSessions(app: App, user: string) {
  const desktop = await mayBrowse(app, user);
  const access = await capabilityAccess(app, user, null);
  const sessions = [...live.values()].filter(s => !s.device?.lease?.expired && (!s.login || s.userId === user && !s.login.signal.aborted));
  const manages = (s: Live) => s.userId === user || (user === OWNER && s.kind === "browser");
  const ownsAgentPage = access.active && ownsAgentBrowser(user);
  const lends = await seqSome(sessions, s => lentBy(app, s, user));
  const devices = access.source("remote.devices") || access.source("emulator.browser") || access.source("emulator.host");
  if (!ownsAgentPage && !lends && !desktop && !devices && !access.source("remote.view") && !access.source("remote.operate")) throw new HttpError(403, "没有远程会话权限");
  const grants = await grantsFor(app, [...live.keys()], sessions.filter(manages).map(s => s.id), user);
  const bySession = new Map<string, typeof grants>();
  for (const grant of grants) {
    const group = bySession.get(grant.sessionId);
    if (group) group.push(grant);
    else bySession.set(grant.sessionId, [grant]);
  }
  const owners = new Map((await all<{id: string; name: string}>(app.db,
    "select id,name from users where id in (select value from json_each(?))",
    JSON.stringify([...new Set(sessions.map(s => s.userId))]))).map(u => [u.id, u.name]));
  const active = await seqFlatMap(sessions, async s => {
    const mine = s.userId === user;
    const manager = manages(s);
    const assigned = bySession.get(s.id) ?? [];
    const grant = assigned.find(g => g.userId === user && access.source(`remote.${g.mode}`));
    const lent = await lentBy(app, s, user);
    const ownView = s.kind === "device" ? mine && (await isOwner(app, user) || await s.device?.lease?.authorized()) : manager && desktop;
    if (!ownView && !(mine && s.origin && access.active) && !grant && !lent) return [];
    const memberDevice = s.kind === "device" && !await isOwner(app, user);
    const connections = [...s.connections];
    const connected = new Set(connections.map(c => c.userId));
    return [{
      ...sessionView(s, memberDevice), ownerId: s.userId, ownerName: owners.get(s.userId), mine, grant: grant ?? null,
      runId: s.origin?.runId ?? null, spaceId: s.origin?.spaceId ?? null, lentOut: lent ? s.lend!.id : null,
      ...(manager && !memberDevice && !s.login ? { connections, grants: assigned.map(g => ({ ...g, connected: connected.has(g.userId) })) } : {}),
    }];
  });
  const shown = new Set(active.map(s => s.id));
  const ended = (await recentlyEnded(app, user)).filter(g => {
    if (shown.has(g.id)) return false;
    shown.add(g.id);
    return true;
  });
  return [...active, ...ended];
}

export function getSession(id: string, userId?: string): Live {
  const s = live.get(id);
  if (!s || s.device?.lease?.expired || (userId && s.userId !== userId)) throw new HttpError(404, "远程会话已经结束");
  return s;
}

/** The address the page should load: the viewer with its token. */
export const viewerPath = (s: Live) => `/remote/${s.id}/?token=${s.assist.token}&lang=zh`;

export async function startAssist(args: string[], viewer?: DesktopViewer, program: AssistProgram = "aad") {
  const proc = viewer ? viewer.assist(args) : spawnAssistProgram(program, ["assist", ...args]);
  const announced = await firstJsonLine(proc, 30_000, program).catch((e) => {
    proc.kill();
    throw e;
  });
  const port = Number(URL.parse(String(announced?.websocket))?.port);
  if (!port || !announced?.token) {
    proc.kill();
    throw new HttpError(502, `${program} assist 没有说明在哪里监听`);
  }
  const model = typeof announced.device?.model === "string" && announced.device.model ? announced.device.model : null;
  try {
    const socketPath = await viewer?.endpoint(port);
    if (proc.exitCode !== null || proc.signalCode !== null) throw new HttpError(502, `${program} assist 公告后提前退出`);
    return { proc, port, token: String(announced.token), args, viewer, program, model, socketPath };
  }
  catch (e) { proc.kill(); throw e; }
}

/** The screen going away (the browser closed, the desktop locked) ends the session; a replaced viewer does not. */
function watchAssist(app: App, s: Live) {
  const proc = s.assist.proc;
  proc.on("exit", () => {
    if (s.assist.proc === proc) dbEvent(() => closeSession(app, s.id));
  });
}

/** Let aactl end the ADB children it started before disconnecting a leased device. */
export async function stopAssist(assist: Awaited<ReturnType<typeof startAssist>>) {
  const { proc, program } = assist;
  if (program === "aad") { proc.kill(); return; }
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>(resolve => {
    const signal = setTimeout(() => proc.kill(), 2_000);
    const force = setTimeout(() => { proc.kill("SIGKILL"); done(); }, 4_000);
    const done = () => {
      clearTimeout(signal);
      clearTimeout(force);
      proc.off("exit", done);
      resolve();
    };
    proc.once("exit", done);
    proc.stdin?.on("error", () => {});
    proc.stdin?.end();
  });
}

function add(app: App, s: Omit<Live, "connections" | "idleSince" | "createdAt" | "id">) {
  const session: Live = { ...s, id: newId("rs"), createdAt: now(), connections: new Set(), idleSince: Date.now() };
  live.set(session.id, session);
  if (s.login) {
    const revoke = () => dbEvent(() => closeSession(app, session.id));
    s.login.signal.addEventListener("abort", revoke, { once: true });
    session.unwatchLogin = () => s.login?.signal.removeEventListener("abort", revoke);
    if (s.login.signal.aborted) { revoke(); throw new HttpError(409, "浏览器授权已失效"); }
  }
  watchAssist(app, session);
  sweeper ??= setInterval(() => {
    for (const x of live.values()) {
      if (x.connections.size) continue;
      const idle = Date.now() - x.idleSince;
      if (x.origin?.ended ? idle > ENDED_IDLE_MS : !x.origin && idle > IDLE_MS) dbEvent(() => closeSession(app, x.id));
    }
  }, 60_000);
  sweeper.unref();
  return session;
}

/**
 * Long-lived browser profiles under the data directory: a login made once stays. Each person has their
 * own (the owner's at the top, as before; anyone else's under `@<user>`), so no one opens another's logins.
 */
export function profileDir(app: App, name: string, userId: string) {
  checkName(name);
  return join(profilesRoot(app, userId), name);
}

/** The profile names this person has open on the 远程 page (an agent's page included, until its run ends). */
export function openProfiles(userId: string) {
  return new Set([...live.values()].filter(s => s.userId === userId && s.browser?.profile && !s.origin?.ended).map(s => s.browser!.profile!));
}

/**
 * The run that opened an agent's page is over: close its browser, unless someone is watching the page;
 * then the page stays until they leave (the sweeper). `close` closes that browser.
 */
export function releaseAgentBrowser(app: App, id: string, close: () => Promise<void>) {
  const s = live.get(id);
  // Gone already (the browser closed, or someone closed the page): its port may be another browser now.
  if (!s) return;
  s.release = close;
  if (s.origin) s.origin.ended = true;
  s.idleSince = Date.now();
  if (!s.connections.size) dbLater(() => closeSession(app, id));
}

export const browserWindowAvailable = () => process.platform !== "linux" || !!process.env.DISPLAY;

const BROWSERS = ["chrome", "edge", "brave"] as const;
const BROWSER_NAMES: Record<string, string> = { chrome: "Chrome", edge: "Edge", brave: "Brave" };

/** The profiles of the browsers installed here (their own user data), whose logins a session can start from. */
export async function browserProfiles() {
  const mcp = await new AadMcp([]).start();
  try {
    const found: { browser: string; id: string; name: string }[] = [];
    for (const browser of BROWSERS) {
      const r = await mcp.call("browser_profiles", { browser }, 15_000).catch(() => null);
      for (const p of r?.profiles ?? []) found.push({ browser, id: String(p.id), name: String(p.name ?? p.id) });
    }
    return found;
  } finally {
    await mcp.close();
  }
}

/**
 * A browser for remote use, without a window on this machine unless asked: it is seen through the viewer.
 * `copyFrom` starts it from a copy of one of this machine's own browser profiles, so its logins come along;
 * the browser using that profile must be closed first (`closeRunning` closes it).
 */
export async function openBrowser(app: App, opts: { url?: string; browser?: string; profile?: string; temporaryDays?: number; copyFrom?: { browser: string; id: string }; closeRunning?: boolean; visible?: boolean; viewer?: string[]; userId: string; forMembers?: boolean }) {
  // Someone else's browser, or one the owner opens to hand over: kept off this machine's addresses,
  // without a window on its screen and without a copy of the owner's own browser logins.
  const guarded = opts.userId !== OWNER || !!opts.forMembers;
  if (guarded && (opts.visible || opts.copyFrom)) throw new HttpError(403, "给成员用的浏览器不在这台电脑上显示窗口，也不复制本机浏览器的登录");
  if (opts.visible && !browserWindowAvailable()) throw new HttpError(409, "后台服务没有连接到 X11 桌面。请取消显示电脑窗口，或从桌面终端重启 omem 服务。");
  if (opts.url && !/^https?:\/\//.test(opts.url)) throw new HttpError(400, "网址要以 http:// 或 https:// 开头");
  if (guarded && opts.url) await checkGuardedUrl(opts.url);
  const privateName = opts.profile && loginProfile.test(opts.profile) ? opts.profile : undefined;
  if (privateName) {
    if (!guarded || !await mayBrowse(app, opts.userId) || opts.copyFrom || opts.visible || opts.closeRunning || opts.forMembers ||
        opts.temporaryDays || opts.url && !opts.url.startsWith("https://")) throw new HttpError(403, "专用浏览器只支持自己的 HTTPS 会话");
    opts = { ...opts, profile: undefined };
  }
  if (opts.profile) {
    checkName(opts.profile);
    opts = { ...opts, profile: resolveName(profilesRoot(app, opts.userId), opts.profile) };
    // Lent to someone's run for now (lending.ts): one browser at a time on a profile.
    const lent = (await import("./lending.ts")).lendOfDir(canonical(profileDir(app, opts.profile!, opts.userId)));
    if (lent) throw new HttpError(409, `这份资料正借给${await nameForOthers(app, lent.borrower)}的一次运行，那次运行结束后才能打开；也可以在远程页收回`);
  }
  if (opts.profile && !opts.closeRunning) {
    // Already open here (an agent's page too): join it rather than start a second browser on it.
    const same = [...live.values()].find(s => s.userId === opts.userId && s.kind === "browser" && s.browser?.profile === opts.profile && !s.origin?.ended);
    if (same) return same;
    const dir = profileDir(app, opts.profile, opts.userId);
    if (existsSync(dir)) {
      await clearStaleLock(dir);
      // A browser left running on it (by an earlier run, or before omem restarted): take it over.
      const port = !guarded && !opts.visible ? await alivePort(dir) : null;
      if (port) return adoptBrowser(app, { port, profile: opts.profile, url: opts.url, userId: opts.userId, viewer: opts.viewer });
    }
  }
  if (opts.profile && opts.closeRunning) {
    for (const session of [...live.values()]) {
      if (session.userId === opts.userId && session.browser?.profile === opts.profile) await closeSession(app, session.id);
    }
  }
  const mcp = await new AadMcp(["--allow-input", ...(opts.copyFrom ? ["--allow-profile-copy"] : [])], guarded ? await guardedBrowserEnv() : undefined).start();
  let login: Awaited<ReturnType<typeof prepareManualLogin>> | undefined;
  try {
    if (privateName) login = await prepareManualLogin(app, opts.userId, privateName);
    login?.lease.signal.addEventListener("abort", () => { void mcp.close(); }, { once: true });
    const args: Record<string, unknown> = { headless: !opts.visible, ...(opts.url && !login ? { url: opts.url } : {}) };
    if (opts.profile) {
      const dir = profileDir(app, opts.profile, opts.userId);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
        markNew(dir, opts.temporaryDays);
      }
      args.profile_dir = dir;
    }
    if (opts.copyFrom) {
      args.copy_profile = opts.copyFrom.id;
    }
    if (opts.closeRunning) args.close_running = true;
    // The browser asked for (the copied profile's), else the first one this machine has.
    let opened: any = null;
    let failure: Error | null = null;
    for (const browser of opts.copyFrom ? [opts.copyFrom.browser] : opts.browser ? [opts.browser] : BROWSERS) {
      try {
        opened = { browser, ...(await mcp.call("browser_open", { ...args, browser }, 90_000)) };
        break;
      } catch (e) {
        failure = e as Error;
        // Trying another browser with the same directory after a startup error
        // can both hide the actual error and leave a second stale lock.
        if (!/executable not found|not installed|no .+ executable/i.test(failure.message)) break;
      }
    }
    if (!opened && opts.copyFrom && !opts.closeRunning && /occupied by browser PID|profile is in use by a running browser/i.test(failure?.message ?? "")) {
      const pids = /PID(?:\(s\))?\s+([\d, ]+)/.exec(failure?.message ?? "")?.[1]?.trim();
      throw new HttpError(409, `${BROWSER_NAMES[opts.copyFrom.browser]} 正开着这份资料${pids ? `（PID ${pids}）` : ""}，复制不了登录。关掉它再试，或勾选“先关闭占用这份资料的浏览器”。`);
    }
    if (!opened) throw failure ?? new HttpError(502, "没能打开浏览器");
    if (login) {
      await login.install(Number(opened.port), String(opened.page_id));
      if (opts.url) await devtoolsNavigate(Number(opened.port), String(opened.page_id), opts.url);
      if (!await login.lease.valid()) throw new HttpError(409, "浏览器授权已失效");
    }
    const source = ["--browser-port", String(opened.port), "--page", String(opened.page_id)];
    const assist = await startAssist([...source, ...(opts.viewer ?? [])]);
    const s = add(app, {
      kind: "browser",
      title: opts.url ? new URL(opts.url).host : "浏览器",
      userId: opts.userId,
      assist,
      source,
      mcp,
      browser: { name: opened.browser, port: Number(opened.port), pageId: String(opened.page_id), url: opts.url ?? null, profile: privateName ?? opts.profile ?? (opts.copyFrom ? `${BROWSER_NAMES[opts.copyFrom.browser]} · ${opts.copyFrom.id}` : null) },
      ...(login && { login: login.lease, release: async () => login?.end() }),
      guarded,
    });
    mcp.proc.on("exit", () => dbEvent(() => closeSession(app, s.id)));
    return s;
  } catch (e) {
    login?.end();
    await mcp.close();
    throw e;
  }
}

/** Attach only the viewer. The process that opened the browser retains its lifetime. */
export async function attachAgentPage(app: App, opts: {
  userId: string; runId: string; spaceId: string; profile: string; pageId: string; port: number; detach: () => void; guarded?: boolean; viewer?: DesktopViewer;
  lend?: Live["lend"];
}) {
  const existing = () => [...live.values()].find(s => s.origin?.runId === opts.runId && s.userId === opts.userId &&
    s.browser?.port === opts.port && s.browser.pageId === opts.pageId);
  const reuse = (session: Live) => {
    opts.detach();
    return { session, added: false };
  };
  const registered = existing();
  if (registered) return reuse(registered);
  const source = ["--browser-port", String(opts.port), "--page", opts.pageId];
  // assist holds the page's request gate, so it starts now even with nobody watching. Started with "auto" it
  // tries every video encoder again (one that never emits a frame waits 15 s), which outlasts the wait here:
  // name the encoders the cached check found, and with no check yet offer pictures only and check once now.
  const probe = await cachedProbe(app);
  if (!probe && !probeRunning()) { void dbTurn(() => probeVideo(app)).catch(e => console.warn(`[omem] 视频编码检查失败：${(e as Error).message}`)); await dbBegun(); }
  const settings = await readSettings(app, opts.userId);
  const assist = await startAssist([...source, ...viewerArgs(probe ? settings : { ...settings, format: "tiles" }, "browser", probe)], opts.viewer);
  const concurrent = existing();
  if (concurrent) {
    assist.proc.kill();
    return reuse(concurrent);
  }
  const session = add(app, { userId: opts.userId, kind: "browser", source, assist, title: opts.profile,
    origin: { runId: opts.runId, spaceId: opts.spaceId, detach: opts.detach },
    browser: { name: "chrome", profile: opts.profile, port: opts.port, pageId: opts.pageId, url: null }, guarded: !!opts.guarded,
    login: opts.viewer?.login?.lease, ...(opts.lend ? { lend: opts.lend } : {}) });
  return { session, added: true };
}

export async function openDesktop(app: App, opts: { monitor?: number; window?: string; title?: string; viewer?: string[]; userId: string }) {
  const source = ["--desktop", ...(opts.monitor !== undefined ? ["--monitor", String(opts.monitor)] : []), ...(opts.window ? ["--window", opts.window] : [])];
  const assist = await startAssist([...source, ...(opts.viewer ?? [])]);
  return add(app, { kind: "desktop", title: opts.title || (opts.window ? "窗口" : opts.monitor !== undefined ? `显示器 ${opts.monitor + 1}` : "桌面"), userId: opts.userId, assist, source, window: opts.window });
}

// A lease can resolve to the same serial as a directly attached device. Serialize acquisition,
// startup and release so a duplicate open cannot disconnect a device another session is using.
const deviceWork = new WeakMap<App, Promise<unknown>>();
function withDeviceWork<T>(app: App, work: () => Promise<T>) {
  const next = (deviceWork.get(app) ?? Promise.resolve()).then(() => dbAfter(() => work()), () => dbAfter(() => work()));
  deviceWork.set(app, next);
  const clear = () => { if (deviceWork.get(app) === next) deviceWork.delete(app); };
  void next.then(clear, clear);
  return next;
}

// ADB transports are shared by the host. Never reuse or disconnect another person's transport.
const deviceSession = (serial: string) =>
  [...live.values()].find(s => s.device?.serial === serial || s.device?.lease?.info.adb === serial);
const inUse = () => new HttpError(409, "这台设备已有会话，请选择其他设备");

export async function listDevices(userId: string) {
  return (await attachedDevices()).flatMap(d => {
    const session = deviceSession(d.serial);
    if (session && session.userId !== userId) return [];
    return [{ serial: d.serial, model: d.model || null, state: d.state, session: session && !session.device?.lease?.expired ? session.id : null }];
  });
}

type DeviceOptions = { title?: string; viewer?: string[]; userId: string };
export function openDevice(app: App, opts: DeviceOptions & { serial: string; lease?: DeviceReservation }) {
  return withDeviceWork(app, () => startDevice(app, opts));
}

// Queue behind any acquisition still starting so its reservation is also returned before unload.
function closeProviderSessions(app: App, provider: string) {
  return withDeviceWork(app, async () => {
    for (const s of live.values()) {
      if (s.device?.lease?.provider === provider) await finishSession(app, s.id);
    }
  });
}

export function openProviderDevice(app: App, opts: DeviceOptions & DeviceRequest & { provider: string }) {
  return withDeviceWork(app, async () => {
    assistCommand("aactl");
    const existing = (key: string) => [...live.values()].find(s =>
      s.device?.lease?.provider === opts.provider && s.device.lease.info.key === key);
    const reuse = async (s: Live) => {
      if (s.userId !== opts.userId) throw inUse();
      await viewerAccess(app, s, opts.userId);
      return s;
    };
    const named = opts.key && existing(opts.key);
    if (named) {
      await requireProvider(app, opts.userId, opts.provider);
      return reuse(named);
    }
    const lease = await acquireDevice(app, opts.userId, opts.provider, { key: opts.key, minutes: opts.minutes }, key => !!existing(key), closeProviderSessions);
    const held = existing(lease.info.key);
    if (held) return reuse(held);
    try {
      const address = lease.info.adb;
      const attached = deviceSession(address);
      if (attached) { await lease.close(); return await reuse(attached); }
      // Disconnect at close only what this session connected: something else may be using a transport that was already there.
      const present = isAdbAddress(address) && (await attachedDevices()).some(d => d.serial === address && d.state === "device");
      if (isAdbAddress(address) && !present) lease.address = address;
      const serial = lease.address ? await connectDevice(lease.address) : address;
      return await startDevice(app, { ...opts, serial, lease });
    } catch (e) {
      await lease.close();
      throw e;
    }
  });
}

async function startDevice(app: App, opts: DeviceOptions & { serial: string; lease?: DeviceReservation }) {
  const { serial, lease, userId } = opts;
  const same = deviceSession(serial);
  if (same) {
    if (lease && same.device?.lease !== lease) {
      lease.address = undefined; // The existing session still needs this transport.
      await lease.close();
    }
    if (same.userId !== userId) throw inUse();
    return same;
  }
  const checkExpiry = async () => {
    if (lease?.expired) throw new HttpError(409, "设备占用已到期，请重新打开");
    if (lease && !await lease.authorized()) throw new HttpError(403, "没有使用这个设备来源的权限");
  };
  await checkExpiry();
  const source = ["--device", serial, "--until-stdin-closes"];
  const assist = await startAssist([...source, ...(opts.viewer ?? deviceViewerArgs(await readSettings(app, userId)))], undefined, "aactl");
  try { await checkExpiry(); }
  catch (e) { await stopAssist(assist); throw e; }
  const device: NonNullable<Live["device"]> = { serial, model: assist.model, lease };
  const s = add(app, { kind: "device", title: opts.title || lease?.info.label || assist.model || serial, userId, assist, source, device });
  device.refreshLease = await lease?.track(() => s.connections.size > 0, async () => {
    // Wake idle viewers immediately. Keep the serial reserved until queued teardown has finished.
    await app.events.emit("remote-access", s.id);
    await dbStart(() => closeSession(app, s.id));
  });
  return s;
}

/**
 * Show a session with other picture settings: a new assist on the same page, screen or device,
 * then the old one stops. The browser, a recording in progress and the session itself carry on; the
 * page loads the new viewer address.
 */
export async function restartViewer(app: App, id: string, userId: string, viewer: string[]) {
  const s = getSession(id, userId);
  if (s.device) return withDeviceWork(app, () => replaceViewer(app, getSession(id, userId), viewer));
  return replaceViewer(app, s, viewer);
}

async function replaceViewer(app: App, s: Live, viewer: string[]) {
  const next = await startAssist([...s.source, ...viewer], s.assist.viewer, s.assist.program);
  if (live.get(s.id) !== s || s.device?.lease?.expired) {
    // The session ended while the new viewer started.
    await stopAssist(next);
    throw new HttpError(404, "远程会话已经结束");
  }
  const old = s.assist;
  s.assist = next;
  watchAssist(app, s);
  await stopAssist(old);
  return s;
}

export async function closeSession(app: App, id: string) {
  const s = live.get(id);
  if (!s) return;
  if (s.device) return withDeviceWork(app, () => finishSession(app, id));
  await finishSession(app, id);
}

async function finishSession(app: App, id: string) {
  const s = live.get(id);
  if (!s) return;
  live.delete(id);
  s.unwatchLogin?.();
  s.origin?.detach();
  await endSessionGrants(app, id);
  await app.events.emit("remote-access", id);
  if (s.recording) await stopRecording(app, s, { quiet: true }).catch(() => {});
  if (s.device) {
    try { await stopAssist(s.assist); }
    finally { await s.device.lease?.close(); }
    return;
  }
  s.assist.proc.kill();
  // Wait for browser_close: only then is its persistent profile available to the next session.
  await s.mcp?.close();
  const port = s.browser?.port;
  if (s.release && !(port && [...live.values()].some(x => x.browser?.port === port && !x.origin?.ended))) await s.release();
}

/** A session on a browser already running on one of this person's profiles: a new tab, closed with the session. */
async function adoptBrowser(app: App, opts: { port: number; profile: string; url?: string; userId: string; viewer?: string[] }) {
  const page = await (await fetch(`http://127.0.0.1:${opts.port}/json/new?${encodeURIComponent(opts.url ?? "about:blank")}`, { method: "PUT", signal: AbortSignal.timeout(5000) })).json() as { id: string };
  const source = ["--browser-port", String(opts.port), "--page", page.id];
  const assist = await startAssist([...source, ...(opts.viewer ?? [])]);
  return add(app, {
    kind: "browser", title: opts.url ? new URL(opts.url).host : opts.profile, userId: opts.userId, assist, source,
    browser: { name: "chrome", port: opts.port, pageId: page.id, url: opts.url ?? null, profile: opts.profile },
    release: () => closeBrowserAt(opts.port),
  });
}

export async function closeAll(app: App) {
  await Promise.all([...live.keys()].map((id) => dbTurn(() => closeSession(app, id))));
  // finishSession removes the live entry before it awaits aactl and the provider's release.
  await deviceWork.get(app);
  if (sweeper) clearInterval(sweeper);
  sweeper = null;
}

type Recordable = { resourceId: string; name: string; process: string | null; windowId: string | null; pid: number | null; title: string | null };

/** What `aad record` can watch: windows and applications the accessibility tree lists. */
function recordable(): Recordable[] {
  const apps = aadJson(["apps"]);
  const resources: any[] = apps?.apps ?? apps?.resources ?? [];
  return resources
    .filter((r) => String(r.provider).startsWith("desktop."))
    .map((r) => ({ resourceId: r.resource_id, name: r.name, process: r.metadata?.process_name ?? null, windowId: r.metadata?.window_id ?? null, pid: r.metadata?.process_id ?? null, title: r.metadata?.title ?? null }));
}

/** A number in a window id, whichever way it is written (`0x1b064e`, `hwnd:1769038`, `12345`). */
const windowNumber = (id: string) => {
  const m = /0x[0-9a-f]+|\d+/i.exec(id);
  return m ? Number(m[0]) : NaN;
};

/** The recordable window that is the shared window `assist --list-screens` named. */
function recordableFor(window: { window: string; title?: string; process_id?: number }, all: Recordable[]) {
  const n = windowNumber(window.window);
  return all.find((r) => r.windowId && windowNumber(r.windowId) === n) ?? all.find((r) => r.pid === window.process_id && r.title === window.title) ?? null;
}

/** Displays and windows the desktop can be shared by, and windows a recording can watch. */
export function screens() {
  const listed = aadJson(["assist", "--list-screens"]);
  const all = recordable();
  return {
    monitors: listed.monitors ?? [],
    windows: (listed.windows ?? []).filter((w: { minimized?: boolean }) => !w.minimized),
    recordable: all.map(({ resourceId, name, process }) => ({ resourceId, name, process })),
  };
}

// ------------------------------------------------------------------------------------- recording

const workflowName = (id: string) => `omem-${id}`;

export async function startRecording(app: App, sessionId: string, opts: { goal: string; window?: string; conversationId?: string | null; userId: string }): Promise<Recording> {
  const s = getSession(sessionId, opts.userId);
  if (s.login) throw new HttpError(403, "专用浏览器不能录制");
  if (s.kind === "device") throw new HttpError(400, "设备会话暂不支持录制");
  if (s.recording) throw new HttpError(409, "这个会话正在录制");
  const id = newId("rec");
  const dir = recordingDir(app, id);
  mkdirSync(dir, { recursive: true });
  let target = "";
  if (s.kind === "browser") {
    if (!s.mcp) throw new HttpError(409, "这个浏览器由运行管理，请在运行中录制");
    // Requests are kept with cookies, tokens and passwords replaced: the recording is read by an agent.
    await s.mcp!.call("browser_record_start", { page_id: s.browser!.pageId, record: { redact_network: true, screenshots: true } });
    target = s.browser!.url ?? "";
    s.recording = { id };
  } else {
    // Sharing one window, the recording watches that window; sharing a whole screen, the program chosen.
    let window = opts.window;
    if (!window && s.window) {
      const shared = (aadJson(["assist", "--list-screens"]).windows ?? []).find((w: any) => w.window === s.window);
      window = (shared && recordableFor(shared, recordable())?.resourceId) || undefined;
      if (!window) throw new HttpError(400, "共享的窗口已经关了，或者录制看不到它");
    }
    if (!window) throw new HttpError(400, "共享整个屏幕时要选录哪个程序：录制按程序窗口记下点了哪个元素");
    const proc = spawnAad(["record", window, "--until-stdin-closes", "--save", workflowName(id), "--overwrite"]);
    const done = finalJson(proc, 3_700_000);
    // A recording that cannot start (the window closed) says so at once.
    const early = await Promise.race([done.then((v) => ({ v }), (e: Error) => ({ e })), new Promise<null>((r) => setTimeout(() => r(null), 1_500))]);
    if (early && "e" in early) throw early.e;
    target = window;
    s.recording = { id, proc, done };
  }
  return createRecording(app, { id, kind: s.kind, goal: opts.goal, target, dir, conversationId: opts.conversationId ?? null, userId: opts.userId });
}

/** Stop the session's recording and gather it into its directory; the organizing message is the caller's. */
export async function stopRecording(app: App, s: Live, opts: { quiet?: boolean } = {}): Promise<Recording> {
  if (s.kind === "device") throw new HttpError(400, "设备会话暂不支持录制");
  const rec = s.recording;
  if (!rec) throw new HttpError(409, "这个会话没有在录制");
  s.recording = undefined;
  const dir = recordingDir(app, rec.id);
  try {
    if (s.kind === "browser") {
      const stopped = await s.mcp!.call("browser_record_stop", {}, 120_000);
      if (stopped?.out && existsSync(stopped.out)) cpSync(stopped.out, dir, { recursive: true });
      const converted = aadJson(["browser-record", "steps", "--out", dir, "--save", workflowName(rec.id), "--overwrite"], 120_000);
      keepReplay(dir, converted);
    } else {
      rec.proc!.stdin!.end();
      const recorded = await rec.done!;
      keepReplay(dir, recorded);
    }
    return await updateRecording(app, rec.id, { status: "done", summary: recordingSummary(dir), finishedAt: now() });
  } catch (e) {
    if (opts.quiet) rec.proc?.kill();
    return updateRecording(app, rec.id, { status: "failed", summary: { error: (e as Error).message }, finishedAt: now() });
  }
}

/** The replayable steps next to the recording: record.json, and workflow.yaml when any were saved. */
function keepReplay(dir: string, answer: any) {
  writeFileSync(join(dir, "record.json"), JSON.stringify({ steps: answer?.steps ?? [], skipped: answer?.skipped ?? [], count: answer?.count ?? 0 }, null, 2));
  const workflow = answer?.saved?.workflow_path;
  if (workflow && existsSync(workflow)) copyFileSync(workflow, join(dir, "workflow.yaml"));
}

/** The address bar the viewer does not have: take a browser session's page somewhere. */
export async function navigate(app: App, sessionId: string, url: string, userId: string) {
  const s = getSession(sessionId);
  if ((await viewerAccess(app, s, userId)).mode !== "operate") throw new HttpError(403, "需要这个会话的操作授权");
  if (s.kind === "device") throw new HttpError(400, "设备会话没有可导航的网址");
  if (s.kind !== "browser") throw new HttpError(400, "只有浏览器会话有地址");
  if (s.login && !url.startsWith("https://")) throw new HttpError(400, "请使用 HTTPS 网址");
  if (!/^https?:\/\//.test(url)) throw new HttpError(400, "网址要以 http:// 或 https:// 开头");
  if (s.guarded) await checkGuardedUrl(url);
  await goTo(s, url);
  s.browser!.url = url;
  s.title = new URL(url).host;
  return sessionView(s);
}

/**
 * Take the session's page to `url` and wait until it has loaded. aad acts only on a complete
 * observation, and a real page has more nodes than the few this needs, so when the capture comes back
 * truncated the page goes there through the browser's own DevTools port (the one aad opened it on).
 */
async function goTo(s: Live, url: string) {
  const mcp = s.mcp;
  if (!mcp) return devtoolsNavigate(s.browser!.port, s.browser!.pageId, url, 60_000, await s.assist.viewer?.endpoint(s.browser!.port));
  const targets = await mcp.call("control_targets", {});
  const page = (targets.resources ?? []).find((r: any) => r.metadata?.page_id === s.browser!.pageId && r.metadata?.main_frame === true);
  if (!page) throw new HttpError(409, "找不到会话里的页面");
  // After a failed load Chromium keeps the requested URL on the tab but replaces the
  // document with an unobservable error page. Only navigate away from that exact page.
  if (page.metadata.url === "chrome-error://chromewebdata/") return devtoolsNavigate(s.browser!.port, s.browser!.pageId, url);
  const observed = await mcp.call("control_observe", { resource_id: page.resource_id, max_nodes: 20 });
  const doc = (observed.nodes ?? []).find((n: any) => n.role === "document");
  if (observed.truncated !== true && doc) return void (await mcp.call("control_act", { target: doc.target, action: { type: "navigate", url } }, 60_000));
  await devtoolsNavigate(s.browser!.port, s.browser!.pageId, url);
}

/** `Page.navigate` on one page over the browser's DevTools protocol, waiting for its load event. */
export async function devtoolsNavigate(port: number, pageId: string, url: string, timeoutMs = 60_000, socketPath?: string) {
  const list = socketPath ? [] : await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(10_000) })
    .then((r) => r.json() as Promise<{ id: string; webSocketDebuggerUrl?: string }[]>)
    .catch((e) => {
      throw new HttpError(502, `连不上浏览器的调试端口：${(e as Error).message}`);
    });
  const target = socketPath ? `ws+unix://${socketPath}:/devtools/page/${pageId}` : list.find((t) => t.id === pageId)?.webSocketDebuggerUrl;
  if (!target) throw new HttpError(409, "找不到会话里的页面");
  const socket = new WebSocket(target);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new HttpError(504, "页面加载超时")), timeoutMs);
      const done = (e?: Error) => (clearTimeout(timer), e ? reject(e) : resolve());
      socket.addEventListener("error", () => done(new HttpError(502, "浏览器的调试连接出错")));
      socket.addEventListener("close", () => done(new HttpError(502, "浏览器的调试连接断开了")));
      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({ id: 1, method: "Page.enable" }));
        socket.send(JSON.stringify({ id: 2, method: "Page.navigate", params: { url } }));
      });
      socket.addEventListener("message", (e) => {
        const m = JSON.parse(String(e.data));
        if (m.id === 2 && (m.error || m.result?.errorText)) done(new HttpError(502, `打不开这个网址：${m.error?.message ?? m.result.errorText}`));
        else if (m.method === "Page.loadEventFired") done();
      });
    });
  } finally {
    socket.close();
  }
}
