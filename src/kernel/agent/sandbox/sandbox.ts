import { sandboxGate } from "../commands/command-mounts.ts";
import { spawnSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, dirname, join } from "node:path";

/**
 * Starting an agent for one user's own account (docs/v2/kernel/agent-accounts.md): inside bubblewrap,
 * with the user's account folder as HOME. The system and the programs are visible read-only; the
 * service's own HOME, omem's data folder and /tmp are replaced by empty ones, so the agent (and every
 * command it runs) sees neither the owner's logins nor another user's account folder. Read-only again
 * inside them: the agent's install, the Node runtime, omem's code (the stdio MCP bridge) and its
 * `bin` (the `omem` shim and the command gate). Writable: the account folder, the run's working folder
 * and the run's artifacts folder. Network-isolated runs reach the proxy through a Unix socket.
 *
 * Linux only, and only with a bubblewrap that can start (unprivileged user namespaces allowed):
 * `sandboxSupport` checks once. Everywhere else members keep borrowing the owner's backends.
 */

export { egressRelayPath, bwrapArgs, privateTmpAlias, installRoot, omemInstallDir } from "./mount-plan.ts";
import { accountMountPlan, bwrapArgs, commandPath, shownIn, under as inside } from "./mount-plan.ts";

/**
 * The clash check between a backend's own login state and the command logins plugins declare
 * (credential-registry.ts sets it when it loads). Not imported here: this module sits under the
 * test setup and every launch path, and the registry pulls in the database and the users. With no
 * registry loaded no command login is declared, so there is nothing to clash with.
 */
let backendStateCheck: ((backend: string, home: string, paths: string[]) => void) | undefined;
export function setBackendStateCheck(check: typeof backendStateCheck) { backendStateCheck = check; }

/** `paused`: the same sandbox failed several times just now and is left alone for a minute; trying again at once is no use. */
export class SandboxStartError extends Error { paused?: boolean; }

/**
 * For one run: the first sandbox that did not start is prepared again, once, on the same backend (a mount went away
 * between planning and starting). Answers what to say about it, or nothing when the error is another one or the second.
 */
export function sandboxRetry() {
  let used = false;
  return (e: unknown) => !used && e instanceof SandboxStartError && !e.paused && (used = true)
    ? `沙箱没有启动成功（${e.message.slice(0, 300)}），重新准备挂载再试一次` : "";
}

export type SandboxSupport = { ok: boolean; bwrap?: string; version?: string; reason?: string };

/** What a run for one user's own account carries on its profile (accounts.ts sets it in prepareRun). */
export type SandboxAccount = {
  guarded?: string;
  /** In a borrowed HOME, bind only shared state and create the other required directories privately. */
  borrowed?: { state: string[]; dirs: string[]; installView?: SandboxPlan["installView"] };
  backendState?: string[];
  masked?: string[];
  network?: SandboxNetwork;
  userId: string;
  /** The account backend (catalog id): codex, claude, traex, doubao-cli. */
  backend: string;
  /** The user's account folder: HOME inside the sandbox. */
  home: string;
  /** The catalog's `account.env` expanded, plus the token when the user pasted one. */
  env: Record<string, string>;
  /** Folders replaced by empty ones (omem's data folder; the service's HOME and /tmp are added at launch). */
  hide: string[];
  /** Folders visible read-only even inside the hidden ones (catalog mounts, omem's code and bin). */
  ro: string[];
};

/** The user's own account a profile runs with (set by accounts.ts withAccount), if any. */
export function accountOf(p: object | null | undefined): SandboxAccount | undefined {
  return (p as { ownAccount?: SandboxAccount } | null | undefined)?.ownAccount;
}

/** What tells sessions of different accounts apart in keys: "" for the machine's own login, `acct:<user>` otherwise. */
export function accountTag(p: object | null | undefined): string {
  const a = accountOf(p);
  return a ? `acct:${a.userId}` : "";
}

let cached: SandboxSupport | undefined;
let retrySupportAt = 0;

/** A transient failure at boot must not disable isolation for the life of the service. */
export function sandboxSupport(): SandboxSupport {
  if (!cached || !cached.ok && Date.now() >= retrySupportAt) {
    cached = detectSandbox();
    retrySupportAt = Date.now() + 60_000;
  }
  return cached;
}

export function refreshSandboxSupport() {
  cached = networkSupport = undefined;
}

/** Tests: pretend the check came out this way (undefined: check again). */
export function setSandboxSupportForTests(v: SandboxSupport | undefined) {
  cached = v;
  retrySupportAt = Infinity;
  networkSupport = undefined;
}

function onPath(name: string, env: NodeJS.ProcessEnv) {
  for (const d of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const f = join(d, name);
    try {
      accessSync(f, constants.X_OK);
      return f;
    } catch {}
  }
  return null;
}

type Exec = (file: string, args: string[]) => { status: number | null; stdout: string; stderr: string; error?: Error };
const exec: Exec = (file, args) => {
  const r = spawnSync(file, args, { encoding: "utf8", timeout: 5000, windowsHide: true });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error };
};

/** The probe bubblewrap must pass: a new user and PID namespace over a read-only root. */
export const PROBE_ARGS = ["--unshare-user", "--unshare-pid", "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--", "/bin/true"];

export function detectSandbox(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, run: Exec = exec): SandboxSupport {
  if (platform !== "linux") return { ok: false, reason: `沙箱只支持 Linux（这台是${platform === "darwin" ? "macOS" : platform === "win32" ? "Windows" : platform}）` };
  const bwrap = env.OMEM_BWRAP || onPath("bwrap", env);
  if (!bwrap) return { ok: false, reason: "没有安装 bubblewrap（bwrap）：用系统的包管理器安装，或 osdk pkg apply" };
  const v = run(bwrap, ["--version"]);
  const version = v.stdout.trim().replace(/^bubblewrap\s*/i, "") || undefined;
  const p = run(bwrap, PROBE_ARGS);
  if (p.status !== 0) {
    const why = (p.error?.message ?? p.stderr.trim()).slice(0, 200) || `退出码 ${p.status}`;
    return { ok: false, bwrap, version, reason: `bubblewrap 起不来（多半是系统没有允许非特权用户命名空间）：${why}` };
  }
  const help = run(bwrap, ["--help"]);
  if (!["--bind-fd", "--ro-bind-fd"].every(flag => (help.stdout + help.stderr).includes(flag)))
    return { ok: false, bwrap, version, reason: "bubblewrap 缺少按文件描述符挂载的能力，需要 --bind-fd 和 --ro-bind-fd" };
  return { ok: true, bwrap, version };
}

/** One filesystem operation. Its final argument is always the destination inside the sandbox. */
export type MountStep = [...operands: string[], destination: string];
type ViewSource = (paths: string[], links: { path: string; target: string }[]) => string | undefined;

export type SandboxPlan = {
  privateTmp?: string;
  dataView?: { source: string | ViewSource; path: string };
  overlay?: import("./sandbox-home.ts").HomeOverlay;
  /**
   * A read-only workspace mounted with a throwaway layer on top (over HOME's layer when there is one): a
   * backend that runs its commands in a sandbox of its own (Codex-based ones) creates mount points in the
   * workspace (.git, .codex) before every command, and fails each one where it cannot. Nothing written
   * there reaches the host or outlives the run.
   */
  workLayer?: string;
  minimalRoot?: boolean;
  commandMounts?: MountStep[];
  masked?: string[];
  network?: SandboxNetwork;
  /** Empty directories created in the sandbox with mode 0700. */
  privateDirs?: string[];
  /** Replaced by empty folders (tmpfs). */
  hide: string[];
  ro: string[];
  rw: string[];
  /** Host-assigned pool links to recreate inside the private run directory. */
  links?: { path: string; target: string }[];
  pointers?: { source: string; path: string }[];
  /** Read-only installation artifacts, only for this member command. */
  installView?: { source: string; path: string }[];
  /** Writable folders shown at another path, under a private mount (a browser profile lent for one run, lending.ts). */
  binds?: { source: string; path: string }[];
  cwd: string;
  command: string;
  args: string[];
};

export type WorkspaceMounts = Pick<SandboxPlan, "ro" | "rw" | "links" | "pointers" | "privateTmp"> & {
  /** Selected SDKs for this worktree precede the backend runtime in child commands. */
  toolBin?: string;
  /** Files that must actually be executable inside the final set of mounts, checked before any prompt. */
  requiredTools?: string[];
  /** Host-selected directories actually opened for this turn; dropped with a one-off borrowed workspace. */
  runDirs?: import("./mount-plan.ts").RunDirectories;
  /**
   * Folders Git ignores in a worktree mounted read-only (dependencies, caches, build output; a linked one by
   * where it leads): writable even inside the read-only tree, so a review can run its tests (workspaces.ts).
   */
  ignored?: string[];
  /** Card-approved mounts merged into this plan (sandbox-grants.ts), so sandbox-access.ts can name them. */
  grants?: import("./sandbox-grants.ts").AppliedGrant[];
};

export function egressRequested(config: import("../../../core/config.ts").Config, profile: object, own = false) {
  const mode = config.security.egress.mode;
  // A member's command in omem's own sandbox (sandbox-command.ts) goes out as from that member's account sandbox.
  const command = "memberCommand" in profile;
  if (own && !command) return mode === "all-sandboxed";
  return (command || !!accountOf(profile)) && mode !== "off" && (mode === "all-sandboxed" || config.agents.accountIsolation === "require");
}

export type SandboxNetwork = { socket: string; secrets?: string; callbackPort?: number; bundle?: string };
let networkSupport: SandboxSupport | undefined;
let retryNetworkAt = 0;
export function egressSupport(): SandboxSupport {
  const s = sandboxSupport();
  if (!s.ok || !s.bwrap) return s;
  if (networkSupport && (networkSupport.ok || Date.now() < retryNetworkAt)) return networkSupport;
  const probe = exec(s.bwrap, ["--unshare-net", ...PROBE_ARGS]);
  retryNetworkAt = Date.now() + 60_000;
  return networkSupport = probe.status === 0 ? s : { ok: false, reason: "出网隔离不可用：" + (probe.error?.message ?? probe.stderr.trim()).slice(0, 200) };
}

// Backend API keys and the per-run tool token are needed by the backend itself.
const backendLogin = /^(?:OPENAI|ANTHROPIC|CLAUDE|CODEX|TRAE|DOUBAO|GEMINI)_|^OMEM_TOKEN$/i;
const commandLogin = /(?:^|_)(?:TOKEN|JWT|SECRET|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_KEY|ACCESS_KEY|API_KEY)(?:_|$)|^(?:SSH_AUTH_SOCK|SSH_AGENT_PID|SSH_ASKPASS|GIT_ASKPASS|GIT_CONFIG_.+|GH_.+|GITHUB_.+|GITLAB_.+|GLAB_.+|DOCKER_AUTH_CONFIG|AWS_.+|AZURE_.+|CLOUDSDK_.+|GOOGLE_APPLICATION_CREDENTIALS|KUBECONFIG)$/i;

export const commandCredentialVariable = (key: string) => !backendLogin.test(key) && commandLogin.test(key);

export function stripCommandLogin(env: NodeJS.ProcessEnv, run: NodeJS.ProcessEnv) {
  for (const key of Object.keys(env)) if (commandCredentialVariable(key)) delete env[key];
  const gate = run.OMEM_COMMAND_GATE;
  if (sandboxGate(gate) && run.GIT_ASKPASS === join(dirname(gate), "git-askpass")) env.GIT_ASKPASS = run.GIT_ASKPASS;
}

/** Variables of the service that do not go into a user's sandbox: credentials, and paths into what is hidden. */
const SECRET = /(?:^|_)(?:API_?KEY|TOKEN|JWT|SECRET|PASSWORD|PASSWD|CREDENTIALS?|AUTH)(?:_|$)|^(?:ANTHROPIC|OPENAI|CLAUDE|CODEX|TRAE|TRAECLI|DOUBAO|GEMINI|GOOGLE|AWS|AZURE|GITHUB|GH|GITLAB|NPM|OMEM|SSH)_/i;

/** The service's own environment without what is private to it: what a repository's command may start from. */
export const publicEnv = (env: NodeJS.ProcessEnv) => Object.fromEntries(Object.entries(env).filter(([key]) => !SECRET.test(key) && !commandCredentialVariable(key)));

/**
 * The environment inside a user's sandbox. Pure. From the service's own environment: no credentials,
 * nothing pointing into a hidden folder; then what the run sets (its omem token and URL, PATH with the
 * command gate first), then HOME and the account's variables. The Node in use goes first on PATH, so
 * scripts that start with `env node` find it.
 */
export function sandboxEnv(base: NodeJS.ProcessEnv, runEnv: Record<string, string | undefined>, acct: Pick<SandboxAccount, "home" | "env">, hidden: string[], nodeBin: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (k.toUpperCase() === "PATH") continue;
    if (SECRET.test(k)) continue;
    if (v.startsWith("/") && hidden.some((h) => inside(v, h))) continue;
    out[k] = v;
  }
  for (const [k, v] of Object.entries(runEnv)) if (v !== undefined && k.toUpperCase() !== "PATH") out[k] = v;
  const path = runEnv.PATH ?? runEnv.Path ?? base.PATH ?? "";
  out.PATH = commandPath(path, { nodeBin })!;
  out.HOME = acct.home;
  for (const [k, v] of Object.entries(acct.env)) out[k] = v;
  if (sandboxGate(runEnv.OMEM_COMMAND_GATE)) stripCommandLogin(out, runEnv);
  return out;
}

/**
 * What `launch` starts instead of the command, for a run of one user's own account: bwrap with
 * the mounts worked out from where the command really lives.
 */
export function sandboxCommand(resolved: { file: string; prefix: string[] }, args: string[], runEnv: Record<string, string | undefined>, cwd: string, acct: SandboxAccount, workspace?: WorkspaceMounts, baseEnv = process.env, ...configFiles: string[]) {
  const s = sandboxSupport();
  if (!s.ok || !s.bwrap) throw new Error(`这台机器不能按账号启动 Agent：${s.reason ?? "没有 bubblewrap"}`);
  if (acct.backendState) backendStateCheck?.(acct.backend, acct.home, acct.backendState.map(rel => join(acct.home, rel)));
  const { plan, hide, nodeBin } = accountMountPlan(resolved, args, runEnv, cwd, acct, workspace);
  // Only reject a provably absent cwd. A mount point, a pool link or a private directory
  // can create the cwd (or one of its children) inside a hidden tree. Never grant it here.
  const created = [...hide, ...plan.ro, ...plan.rw, ...(plan.privateDirs ?? []),
    ...(plan.links ?? []).map(l => l.path), ...(plan.pointers ?? []).map(p => p.path)];
  if (hide.some(p => p !== "/tmp" && inside(plan.cwd, p)) && !shownIn(plan)(plan.cwd) && !created.some(p => inside(p, plan.cwd)))
    throw new SandboxStartError("成员沙箱没有挂载工作目录，请检查空间目录和工作区挂载");
  const env = sandboxEnv(baseEnv, runEnv, acct, hide, nodeBin);
  if (workspace?.toolBin) {
    const bins = workspace.toolBin.split(delimiter).filter(dir => env.PATH.split(delimiter).includes(dir));
    env.PATH = [...new Set([...(acct.guarded ? [acct.guarded] : []), ...bins, ...env.PATH.split(delimiter)])].join(delimiter);
  }
  return {
    file: s.bwrap,
    ...bwrapArgs(plan, ...configFiles),
    env,
  };
}
