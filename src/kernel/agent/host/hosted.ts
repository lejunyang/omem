/**
 * Agent turns that live on through a restart of omem (docs/v2/kernel/restart-hold.md).
 *
 * A run's ACP agent is started under an agent host (agent-host.ts), a small detached process that
 * owns the agent's stdio and serves it on a socket under the data directory. omem speaks ACP through
 * it as if the agent were its own child (HostedChild). When omem stops in the middle of a turn, the
 * host keeps the agent going and holds what it says, asks and calls; the omem that comes back re-runs
 * the run's handler as after any restart, and where that handler would start the same turn again
 * (same run, same role or check, same AI and folder) it takes the host's turn back instead: the
 * agent's earlier output is replayed, the tool token it was given is honoured again, and the turn's
 * own result is awaited without a new prompt.
 *
 * The table `agent_hosts` lists the hosts of this machine. `owner` is the omem (App) that talks to
 * one now; a row owned by an omem that is gone waits to be taken back or cleaned up.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { all, one, run, dbEvent } from "../../../core/db.ts";
import { now } from "../../../core/util.ts";
import type { HostLifecycle, HostSpec } from "./agent-host.ts";
import { FRAME, frame, frameReader } from "./host-frames.ts";
import { hostAccess, type HostAccess } from "./host-access.ts";
import { omemInstallDir } from "../sandbox/sandbox.ts";
import type { egressPolicy } from "../egress/egress-policy.ts";
import type { Destination } from "../egress/egress-proxy.ts";

const hostScript = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./agent-host.ts" : "./agent-host.js", import.meta.url));

export type HostRow = {
  id: string; run_id: string; slot: string; profile_id: string; cwd: string; session_id: string;
  agent: string; caps: string; system: number; resumed: number; host_pid: number | null; agent_pid: number | null;
  socket: string; key: string; token_hash: string | null; private_tmp: string | null; owner: string;
  created_at: string; updated_at: string;
  ai: string | null;
  relay_hash: string | null;
};
/** What the host says when omem connects; `turn` only when omem comes back for one. */
export type HostHello = {
  ok: boolean; error?: string; hostPid?: number; agentPid?: number | null; proxy?: string | null;
  token?: string | null; relayToken?: string | null; stderr?: string;
  turn?: { sessionId: string | null; log: string[]; first: number; delivered: number; done: boolean } | null;
};
/** Where a host is started from inside spawn.ts launch: the process's own id, hold and omem's address. */
export type HostLaunch = { home: string; runId: string; id: string; graceMs: number; upstream?: string; token?: string; relayToken?: string; egress?: HostSpec["egress"] };

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const owners = new WeakMap<App, string>();
/** Which omem this App is: rows another one owned are from before a restart. */
export function ownerId(app: App) {
  let id = owners.get(app);
  if (!id) owners.set(app, (id = `${process.pid}:${randomBytes(6).toString("hex")}`));
  return id;
}

let graceForTests: number | null = null;
export function setHostGraceForTests(ms: number | null) { graceForTests = ms; }
export const hostGraceMs = (app: App) => graceForTests ?? Math.round(app.config.agents.restartHold.minutes * 60_000);

export const hostDir = (home: string) => join(home, "agent-hosts");

function lifecycleCommand(action: string, dir: string) {
  return { file: "/usr/bin/python3", args: ["-I", join(omemInstallDir(), "scripts/sandbox-lifecycle.py"), action, dir] };
}

/**
 * Where hosted runs keep their sandbox directories (the layer's pid link and the FUSE views). Not inside HOME:
 * a sandbox mounts HOME as an overlay from an unprivileged user namespace, and the kernel refuses a lower layer
 * with a mount under it (EINVAL), so one run's view there would stop every other sandbox from starting. When
 * the data directory is inside HOME they go to a private directory under /tmp, one per data directory.
 */
export function hostedSandboxRoot(home: string) {
  const data = real(home), user = real(homedir());
  return process.platform === "win32" || (data !== user && !data.startsWith(user + "/")) ? hostDir(home) : privateHostRoot(home);
}

const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };

/** A folder of this data directory's own under /tmp, for this account alone. Short enough for a socket's path. */
export function privateHostRoot(home: string) {
  const uid = process.getuid!();
  const base = join("/tmp", `omem-hosts-${uid}`);
  mkdirSync(base, { mode: 0o700, recursive: true });
  const st = lstatSync(base);
  if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o077)) throw new Error("托管沙箱的目录不是本账号私有的：" + base);
  const dir = join(base, sha(real(home)).slice(0, 16));
  mkdirSync(dir, { mode: 0o700, recursive: true });
  return dir;
}

/** The private directory is shared by the layer's pid link and the two optional FUSE mounts. */
export function prepareHostedSandbox(h: HostLaunch) {
  const dir = join(hostedSandboxRoot(h.home), h.id + ".sandbox");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "pid"), String(process.pid), { flag: "wx", mode: 0o600 });
  const lifecycle: HostLifecycle = { adopt: lifecycleCommand("adopt", dir), finish: lifecycleCommand("finish", dir),
    runId: h.runId, statusFile: join(hostDir(h.home), h.id + ".status") };
  return { dir, lifecycle, cancel: () => {
    // Startup failed before the host could adopt. Once it has adopted, only the host releases it.
    const command = lifecycleCommand("cancel", dir);
    spawnSync(command.file, command.args);
  } };
}

function socketPath(dir: string, id: string) {
  if (process.platform === "win32") return `\\\\.\\pipe\\omem-host-${id}`;
  const path = join(dir, `${id}.sock`);
  // A Unix socket path has to stay under about 104 bytes.
  return path.length < 100 ? path : join(tmpdir(), `omem-${id}.sock`);
}

/** Connect to the existing socket, including one fresh attempt at the end of a delayed startup. */
export async function connectHostSocket(path: string, attach: boolean, stopped: () => boolean, budgetMs = 15_000): Promise<Socket> {
  const deadline = performance.now() + budgetMs;
  let finalAttempt = false;
  for (;;) {
    if (stopped()) throw new Error("omem 正在停止");
    try {
      return await new Promise<Socket>((resolve, reject) => {
        const s = connect(path);
        s.once("connect", () => { s.off("error", reject); resolve(s); });
        s.once("error", reject);
      });
    } catch (e) {
      if (stopped() || finalAttempt || attach) throw new Error(`连不上 Agent 宿主：${(e as Error).message}`);
      // The ENOENT may have been reported before the host listened, but delivered after
      // a long synchronous step in omem. Try the current socket once even past the
      // deadline; never extend the retry loop indefinitely.
      if (performance.now() >= deadline) finalAttempt = true;
      else {
        await new Promise((r) => setTimeout(r, Math.min(100, Math.max(0, deadline - performance.now()))));
        if (performance.now() >= deadline) finalAttempt = true;
      }
    }
  }
}

const live = new Set<HostedChild>();

/**
 * The agent's process as omem sees it: stdin, stdout, stderr and exit, carried over the host's
 * socket. `stdio[3]` is the launcher's descriptor 3 when the sandbox's config goes through it.
 */
export class HostedChild extends EventEmitter {
  readonly id: string;
  pid: number | undefined;
  hostPid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable;
  stdio: unknown[];
  readonly ready: Promise<HostHello>;
  private sock?: Socket;
  private queue: Buffer[] = [];
  private exited = false;
  /** Left for the next omem (detachHostsForShutdown): nothing more is sent or reported. */
  private inert = false;
  private stopAsked = false;
  private policy?: Awaited<ReturnType<typeof egressPolicy>>;
  private policyQueue: { id: number; data: { url: string; body?: string; needsBody?: boolean } & Omit<Destination, "url" | "body"> }[] = [];

  constructor(o: { id: string; socket: string; key: string; attach: boolean; stdio?: unknown[] }) {
    super();
    this.id = o.id;
    this.stdio = o.stdio ?? [];
    this.stdin = new Writable({
      write: (chunk: Buffer, _enc, cb) => {
        if (this.inert || this.exited) return cb();
        const f = frame(FRAME.stdin, chunk);
        if (this.sock) this.sock.write(f, () => cb());
        else { this.queue.push(f); cb(); }
      },
    });
    live.add(this);
    this.ready = this.open(o.socket, o.key, o.attach);
    this.ready.catch((e: Error) => this.gone({ error: e.message }));
  }

  private async open(path: string, key: string, attach: boolean): Promise<HostHello> {
    const sock = await connectHostSocket(path, attach, () => this.inert || this.exited);
    if (this.inert) { sock.destroy(); throw new Error("omem 正在停止"); }
    sock.on("error", () => {});
    let hello: ((h: HostHello) => void) | undefined;
    const got = new Promise<HostHello>((resolve) => (hello = resolve));
    sock.on("data", frameReader((type, payload) => {
      // What still comes after the agent ended has no stream to go to: writing into an ended one throws out of the socket.
      if (this.inert || this.exited) return;
      if (type === FRAME.stdout) this.stdout.write(payload);
      else if (type === FRAME.stderr) this.stderr.write(payload);
      else if (type === FRAME.hello) hello?.(JSON.parse(payload.toString("utf8")));
      else if (type === FRAME.exit) this.gone(JSON.parse(payload.toString("utf8")));
      else if (type === FRAME.egress) { this.policyQueue.push(JSON.parse(payload.toString("utf8"))); this.answerPolicies(); }
    }));
    sock.on("close", () => { if (!this.inert) this.gone({ error: "Agent 宿主断开" }); });
    sock.write(frame(FRAME.control, JSON.stringify({ op: "hello", key, attach })));
    const h = await Promise.race([got, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Agent 宿主没有应答")), 10_000))]);
    if (!h.ok) { sock.destroy(); throw new Error(`Agent 宿主拒绝连接：${h.error ?? ""}`); }
    this.pid = h.agentPid ?? undefined;
    this.hostPid = h.hostPid;
    this.sock = sock;
    this.answerPolicies();
    for (const f of this.queue.splice(0)) sock.write(f);
    if (this.stopAsked) this.control({ op: "kill" });
    return h;
  }

  private control(m: Record<string, unknown>) {
    if (this.inert || this.exited) return;
    this.sock?.write(frame(FRAME.control, JSON.stringify(m)));
  }

  setPolicy(policy: Awaited<ReturnType<typeof egressPolicy>>) { this.policy = policy; this.answerPolicies(); }
  private answerPolicies() {
    if (!this.policy || !this.sock) return;
    for (const { id, data } of this.policyQueue.splice(0)) {
      if (data.needsBody) { this.control({ op: "egress", id, result: { allowed: this.policy.needsBody(new URL(data.url)) } }); continue; }
      const d = { ...data, url: new URL(data.url), body: data.body ? Buffer.from(data.body, "base64") : undefined };
      void this.policy.check(d).then(result => this.control({ op: "egress", id, result }), () => this.control({ op: "egress", id, result: { allowed: false, reason: "出网判定失败" } }));
    }
  }

  private gone(info: { code?: number | null; signal?: string | null; error?: string }) {
    if (this.exited || this.inert) return;
    this.exited = true;
    live.delete(this);
    this.exitCode = info.code ?? (info.signal ? null : -1);
    this.signalCode = (info.signal as NodeJS.Signals | null | undefined) ?? null;
    this.stdout.end();
    this.stderr.end();
    if (info.error && info.code === undefined && info.signal === undefined && this.listenerCount("error")) this.emit("error", new Error(info.error));
    this.emit("exit", this.exitCode, this.signalCode);
    this.sock?.end();
  }

  /** Stop the agent and its host (spawn.ts stop). */
  hostedStop() {
    if (this.exited || this.inert) return;
    this.stopAsked = true;
    this.control({ op: "kill" });
  }

  /** omem is going away on purpose: the host holds the turn for the next one. */
  detach() {
    if (this.exited || this.inert) return;
    this.control({ op: "detach" });
    this.inert = true;
    live.delete(this);
    this.sock?.end();
  }

  bind(runId: string) { this.control({ op: "bind", runId }); }
}

/** A warm session starts a new run's turn; its host follows the turn's identity. */
export async function retargetHost(app: App, child: HostedChild, slot: { runId: string; slot: string }) {
  await run(app.db, "update agent_hosts set run_id = ?, slot = ?, updated_at = ? where id = ? and owner = ?", slot.runId, slot.slot, now(), child.id, ownerId(app));
  child.bind(slot.runId);
}

/** A restart is coming (cli-main.ts serve): every hosted agent keeps its turn for the omem that comes back. */
export function detachHostsForShutdown() {
  const n = live.size;
  for (const child of [...live]) child.detach();
  return n;
}

/** Start an agent under a new host (spawn.ts launch). Returns at once; the socket connects in the background. */
export function startHosted(file: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; extra: ("pipe" | number)[]; lifecycle?: HostLifecycle }, h: HostLaunch): HostedChild {
  const dir = hostDir(h.home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const socket = socketPath(dir, h.id);
  const key = randomBytes(24).toString("base64url");
  const env = Object.fromEntries(Object.entries(o.env).filter((e): e is [string, string] => typeof e[1] === "string"));
  const spec: HostSpec = { lifecycle: o.lifecycle, file, args, cwd: o.cwd, env, socket, key, graceMs: h.graceMs, upstream: h.upstream, token: h.token, relayToken: h.relayToken, egress: h.egress, fds: o.extra.length, log: join(dir, `${h.id}.log`) };
  const specPath = join(dir, `${h.id}.json`);
  writeFileSync(specPath, JSON.stringify(spec), { mode: 0o600 });
  const launcher = spawn(process.execPath, [hostScript, "launch", specPath], { cwd: dir, stdio: ["ignore", "ignore", "ignore", ...o.extra], detached: true, windowsHide: true });
  const child = new HostedChild({ id: h.id, socket, key, attach: false, stdio: [null, null, null, ...launcher.stdio.slice(3)] });
  launcher.once("error", (e) => { if (child.listenerCount("error")) child.emit("error", e); });
  launcher.unref();
  keys.set(h.id, key);
  sockets.set(h.id, socket);
  child.once("exit", () => { keys.delete(h.id); sockets.delete(h.id); });
  return child;
}
const keys = new Map<string, string>();
const sockets = new Map<string, string>();

/**
 * New hosted turns use an HTTP(S) tool base. Stdio MCP bridges use that same base through their env.
 * The host owns the egress proxy; key relay tokens are restored when the host is claimed.
 */
export function hostPlan(app: App, profile: AgentProfile, o: { host?: { runId: string; slot: string }; ownSandbox?: unknown; mcp?: { baseUrl: string; token: string } }) {
  if (!o.host || !app.config.agents.restartHold.enabled) return null;
  if (o.mcp && !/^https?:\/\//.test(o.mcp.baseUrl)) return null;
  const launch: HostLaunch = { home: app.home, runId: o.host.runId, id: `h${Date.now().toString(36)}${randomBytes(5).toString("hex")}`, graceMs: hostGraceMs(app), upstream: o.mcp?.baseUrl, token: o.mcp?.token };
  return launch;
}

/** Record a hosted agent's session once it has one: from now on a restart leaves its turn to the next omem. */
export async function recordHost(app: App, child: HostedChild, slot: { runId: string; slot: string }, s: { profileId: string; model?: string | null; effort?: string | null; relayToken?: string; cwd: string; sessionId: string; agent: string; caps: unknown; system: boolean; resumed: boolean; token?: string; privateTmp?: string; profile?: AgentProfile }) {
  const access = await hostAccess(app, s.token, s.profile);
  const at = now();
  await run(app.db, `insert or replace into agent_hosts(id,run_id,slot,profile_id,cwd,session_id,agent,caps,system,resumed,host_pid,agent_pid,socket,key,token_hash,private_tmp,owner,created_at,updated_at)
    values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  child.id, slot.runId, slot.slot, s.profileId, s.cwd, s.sessionId, s.agent, JSON.stringify(s.caps ?? {}), s.system ? 1 : 0, s.resumed ? 1 : 0,
  child.hostPid ?? null, child.pid ?? null, sockets.get(child.id) ?? "", keys.get(child.id) ?? "", s.token ? sha(s.token) : null, s.privateTmp ?? null, ownerId(app), at, at);
  keys.delete(child.id);
  await run(app.db, "update agent_hosts set ai = ?, relay_hash = ? where id = ?", JSON.stringify({ model: s.model ?? null, effort: s.effort ?? null, access }), s.relayToken ? sha(s.relayToken) : null, child.id);
  sockets.delete(child.id);
  child.once("exit", () => dbEvent(() => forgetHost(app, child.id)));
  await protectSession(app, s.sessionId, child.hostPid);
}

/** The backend session belongs to the host while it lives: cleanup leaves it alone (session-cleanup.ts activeElsewhere). */
export async function protectSession(app: App, sessionId: string, hostPid: number | undefined) {
  if (hostPid) await run(app.db, "update session_cleanup set owner_pid = ? where session_id = ? and transport = 'acp'", hostPid, sessionId);
}

async function collectHostStatus(app: App, path: string) {
  // spawn.ts is also a standalone entry. Loading runs during module initialization would pull in config recursively.
  const { addRunEvent } = await import("../run/runs.ts");
  if (!existsSync(path)) return;
  const { runId, text } = JSON.parse(readFileSync(path, "utf8")) as { runId: string; text: string };
  await addRunEvent(app, runId, "status", { text });
  rmSync(path);
}

export async function forgetHost(app: App, id: string) {
  try {
    const status = join(hostDir(app.home), id + ".status");
    if (existsSync(status)) await collectHostStatus(app, status);
    const usage = join(hostDir(app.home), id + ".egress");
    if (existsSync(usage)) {
      const row = await one<{ run_id: string }>(app.db, "select run_id from agent_hosts where id = ?", id);
      if (row) await (await import("../egress/egress-run.ts")).summarize(app, row.run_id, JSON.parse(readFileSync(usage, "utf8")));
      rmSync(usage);
    }
    await run(app.db, "delete from agent_hosts where id = ?", id);
  } catch { return; /* a restarted omem collects the report if the database has closed */ }
  for (const ext of [".json", ".log"]) rmSync(join(hostDir(app.home), id + ext), { force: true });
}

function alive(pid: number | null) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Indexed lookup before routing: this AI already owns the running turn. */
export async function heldHost(app: App, slot: { runId: string; slot: string }) {
  const rows = await all<HostRow>(app.db, "select * from agent_hosts where run_id = ? and slot = ? and owner != ? limit 2", slot.runId, slot.slot, ownerId(app));
  return rows.length === 1 && alive(rows[0].host_pid) ? rows[0] : undefined;
}

/** Ask a host to stop its agent and exit, through its socket (never by a pid that may have been reused). */
export async function stopHost(app: App, row: HostRow) {
  await forgetHost(app, row.id);
  if (!alive(row.host_pid)) return;
  await new Promise<void>((resolve) => {
    const s = connect(row.socket);
    const done = () => { clearTimeout(timer); s.destroy(); resolve(); };
    const timer = setTimeout(done, 3000);
    s.once("error", done);
    s.once("connect", () => {
      s.write(frame(FRAME.control, JSON.stringify({ op: "hello", key: row.key, attach: true })));
      s.write(frame(FRAME.control, JSON.stringify({ op: "kill" })));
      s.end();
      s.once("close", done);
    });
  });
}

export type Attached = { child: HostedChild; row: HostRow; hello: HostHello };

/**
 * Take back the turn a host holds for this run's role or check, when it runs on the same AI in the
 * same folder. Hosts of the same slot that do not fit (another AI, two of them) are stopped: the
 * re-run does that work itself now.
 */
export async function claimHost(app: App, slot: { runId: string; slot: string }, profileId: string, cwd: string, token?: string, profile?: AgentProfile): Promise<Attached | null> {
  const rows = await all<HostRow>(app.db, "select * from agent_hosts where run_id = ? and slot = ? and owner != ?", slot.runId, slot.slot, ownerId(app));
  if (!rows.length) return null;
  const fit = rows.filter((r) => r.profile_id === profileId && r.cwd === cwd && alive(r.host_pid));
  const pick = fit.length === 1 ? fit[0] : undefined;
  for (const r of rows) if (r !== pick) await stopHost(app, r);
  if (!pick) return null;
  // A tool token cannot put an already running process in a different sandbox.
  // Never give a process with the old rights this turn's token or replay its prompt.
  try {
    const saved: HostAccess | undefined = pick.ai ? JSON.parse(pick.ai).access : undefined;
    const current = await hostAccess(app, token, profile);
    if (!!pick.token_hash !== !!token || saved?.digest !== current?.digest)
      throw new Error("旧进程的身份或沙箱权限无法与当前设置核对，已停止接回。请先检查上轮结果，再决定是否重试。");
  } catch (error) { await stopHost(app, pick); throw error; }
  if (!(await run(app.db, "update agent_hosts set owner = ?, updated_at = ? where id = ? and owner = ?", ownerId(app), now(), pick.id, pick.owner)).changes) return null;
  const child = new HostedChild({ id: pick.id, socket: pick.socket, key: pick.key, attach: true });
  let hello: HostHello;
  try { hello = await child.ready; }
  catch {
    await forgetHost(app, pick.id);
    return null;
  }
  if (!hello.turn) {
    child.hostedStop();
    await forgetHost(app, pick.id);
    return null;
  }
  const { aliasToolToken } = await import("../../../agents/tools.ts");
  // The token the agent holds acts as this turn's (tools, spaces, run), revoked with it.
  if (token) {
    if (!hello.token || pick.token_hash !== sha(hello.token) || !aliasToolToken(hello.token, token)) {
      child.hostedStop();
      await forgetHost(app, pick.id);
      throw new Error("托管进程的工具授权已变化，无法接回这一轮");
    }
    await (await import("../credentials/downloads.ts")).bindDownloads(app, hello.token);
  }
  await run(app.db, "update agent_hosts set host_pid = ?, agent_pid = ? where id = ?", hello.hostPid ?? pick.host_pid, hello.agentPid ?? pick.agent_pid, pick.id);
  child.once("exit", () => dbEvent(() => forgetHost(app, pick.id)));
  await protectSession(app, pick.session_id, hello.hostPid);
  return { child, row: pick, hello };
}

export async function configureHost(app: App, child: HostedChild, profile: AgentProfile, token: string | undefined, relayEvent: import("../ai/ai-relay-addr.ts").RelayActivity, signal?: AbortSignal, taken?: Attached, relayOptions?: import("../ai/ai-relay-addr.ts").RelayOptions) {
  const { toolContextForToken } = await import("../../../agents/tools.ts");
  const { backendHosts, egressPolicy } = await import("../egress/egress-policy.ts");
  const ctx = token && await toolContextForToken(app, token);
  if (ctx) child.setPolicy(await egressPolicy(ctx, backendHosts(profile), signal));
  const relay = taken?.hello.relayToken;
  if (relay && taken.row.relay_hash === sha(relay)) {
    const { restoreRelayClient } = await import("../ai/ai-relay-addr.ts");
    const close = restoreRelayClient(profile.id, relay, relayEvent, relayOptions);
    child.once("exit", close);
  }
}

/**
 * Hosts left by an omem that is gone: those whose run ended (or whose host died) are cleaned up; a
 * running or queued run's host waits to be taken back (and stops itself after its hold).
 */
export async function sweepAgentHosts(app: App) {
  const rows = await all<HostRow & { status: string | null }>(app.db,
    "select h.*, r.status from agent_hosts h left join runs r on r.id = h.run_id where h.owner != ?", ownerId(app));
  for (const r of rows) {
    if (!alive(r.host_pid)) await forgetHost(app, r.id);
    else if (r.status !== "queued" && r.status !== "running") await stopHost(app, r);
  }
  const dir = hostDir(app.home);
  let sandboxes: string;
  try { sandboxes = hostedSandboxRoot(app.home); } catch (e) { console.warn("清理 Agent 宿主记录失败：", (e as Error).message); sandboxes = dir; }
  const entries = (folder: string) => existsSync(folder) ? readdirSync(folder, { withFileTypes: true }).map(entry => ({ entry, folder })) : [];
  const listed = [...entries(dir), ...(sandboxes !== dir ? entries(sandboxes).filter(e => e.entry.name.endsWith(".sandbox")) : [])];
  if (!listed.length) return;
  const known = new Set((await all<{ id: string }>(app.db, "select id from agent_hosts")).map((r) => r.id));
  for (const { entry, folder } of listed) {
    const path = join(folder, entry.name);
    try {
      if (entry.isDirectory() && entry.name.endsWith(".sandbox")) {
        // A host can die before registering its session, or while omem still owns the row.
        const pid = Number(readFileSync(join(path, "pid"), "utf8"));
        if (pid > 0 && !alive(pid)) {
          const command = lifecycleCommand("sweep", path);
          const { stdout } = await promisify(execFile)(command.file, command.args);
          if (stdout.trim()) console.warn(stdout.trim());
        }
      } else if (entry.name.endsWith(".status")) {
        await collectHostStatus(app, path);
      } else {
        // Unregistered launch specs, logs and sockets expire after a day.
        const id = entry.name.replace(/\.(json|log|sock)$/, "");
        if (!known.has(id) && Date.now() - statSync(path).mtimeMs > 86400_000) rmSync(path, { force: true });
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.warn("清理 Agent 宿主记录失败：", (e as Error).message);
    }
  }
}

/** How many hosts hold a turn for this omem to take back (diagnostics, tests). */
export async function waitingHosts(app: App) {
  return (await one<{ n: number }>(app.db, "select count(*) n from agent_hosts where owner != ?", ownerId(app)))!.n;
}
