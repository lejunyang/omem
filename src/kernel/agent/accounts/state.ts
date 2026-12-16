import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import type { App } from "../../../core/app.ts";
import { allProfiles, type AgentProfile } from "../../../core/config.ts";
import { one, run } from "../../../core/db.ts";
import { OWNER } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { connectionSecrets, findConnection } from "../../identity/vault.ts";
import { writeAccountEntries } from "../../../context/skills/agent-skills.ts";
import { backendAvailable } from "../backends/availability.ts";
import { sourceOf } from "../backends/capacity.ts";
import { accountCatalog, type AccountSpec, type CatalogEntry } from "../backends/catalog.ts";
import { canonical, defaultLoginPaths } from "../sandbox/own-sandbox.ts";
import { credentialMaskPlan } from "../sandbox/mount-plan.ts";
import { omemInstallDir, type SandboxAccount } from "../sandbox/sandbox.ts";
import { credentialBackendLogin, credentialInstallDirs, credentialStateLayout, credentialStateRels } from "../credentials/credentials.ts";

export type AccountEntry = CatalogEntry & { account: AccountSpec };
export type AccountPolicy = "owner" | "own" | "own-or-other";
export type Stored = {
  state: "none" | "logged-in" | "expired";
  user?: string;
  checkedAt?: string;
  error?: string;
  /** The last check failed with a link the person has to open first (checkFailure). */
  verifyUrl?: string;
  /** How they logged in: the backend's own login (`native`, also a pasted token) or a plugin's method (`<plugin>:<id>`). */
  method?: string;
  /** A plugin login's credentials stop working then (ms); refreshed 10 minutes before. */
  expiresAt?: number;
  /** When the next refresh is due (ms): kept, so a restart picks it up. */
  refreshAt?: number;
};
export type AccountState = Stored["state"] | "logging-in";

export const KV = (userId: string, backend: string) => `agent_account:${userId}:${backend}`;
export const TOKEN_PROVIDER = (backend: string) => `agent:${backend}`;
/** A plugin login method's secret for one person: `agent:<backend>:<plugin>:<id>` (hidden from 已连接的应用 like the tokens). */
export const SECRET_PROVIDER = (backend: string, method: string) => `agent:${backend}:${method}`;
export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/;

/** Every backend that can run with a user's own account here: the catalog's and the owner's profiles with `account`. */
export function accountEntries(app: App): AccountEntry[] {
  return accountCatalog(app.config.agents.profiles);
}
export function accountEntry(app: App, id: string): AccountEntry | null {
  return accountEntries(app).find((e) => e.id === id) ?? null;
}
export function requireEntry(app: App, id: string): AccountEntry {
  const e = accountEntry(app, id);
  if (!e) throw new HttpError(404, `后端 ${id} 不能按人登录`);
  return e;
}

/** The account backend a profile runs on (its source: an ACP agent and its CLI fallback are one), or null. */
export function accountEntryFor(app: App, p: AgentProfile): AccountEntry | null {
  if (p.keyRef || p.peer || p.transport === "doubao") return null;
  return accountEntry(app, sourceOf(p));
}

export function accountPolicy(app: App, backend: string): AccountPolicy {
  return app.config.agents.accounts?.[backend] ?? app.config.agents.accountsDefault;
}

/** Whether omem tells a member who has not logged in to this backend to log in (`agents.accountReminders`, on unless turned off). */
export function loginReminderOn(app: App, backend: string) {
  return app.config.agents.accountReminders?.[backend] !== false;
}

// ---------------------------------------------------------------- folders

export function accountRoot(app: Pick<App, "home">, userId: string) {
  if (!SAFE_ID.test(userId) || userId === OWNER) throw new HttpError(400, "这个用户没有账号目录");
  return join(app.home, "accounts", userId);
}
export function accountHome(app: Pick<App, "home">, userId: string) {
  return join(accountRoot(app, userId), "home");
}

/** Keep the existing sandbox and host layouts, always rooted in the browser user's identity. */
export function runBrowserProfilesRoot(app: App, userId: string, memberSandbox: boolean) {
  const home = canonical(app.home);
  if (memberSandbox && userId !== OWNER) return join(accountHome({ home }, userId), ".omem", "remote", "profiles");
  return join(home, "remote", "profiles", ...(userId === OWNER ? [] : ["@" + userId]));
}

/** Resolve member state only beneath the real account HOME, without following links in it. */
export function accountStatePaths(app: App, userId: string, rels: string[]) {
  const home = accountHome(app, userId);
  const expected = join(canonical(app.home), "accounts", userId, "home");
  const paths = rels.map(rel => join(home, rel));
  if (canonical(home) !== expected || paths.some((path, i) =>
    !path.startsWith(home + sep) || canonical(path) !== join(expected, rels[i])))
    throw new Error("账号状态目录越界或含符号链接");
  return paths;
}

/** mkdir 0700, refusing a symbolic link anywhere from the data folder down. Whether anything was made. */
export const ensurePrivateDir = (base: string, rel: string) => privateDir(base, rel);
function privateDir(base: string, rel: string) {
  let at = base;
  let made = false;
  for (const part of normalize(rel).split(/[\\/]/).filter(Boolean)) {
    if (part === "..") throw new Error(`账号目录里不能有 ..：${rel}`);
    at = join(at, part);
    if (existsSync(at) || isLink(at)) {
      if (lstatSync(at).isSymbolicLink()) throw new Error(`账号目录不能是符号链接：${at}`);
    } else {
      mkdirSync(at, { mode: 0o700 });
      made = true;
    }
    try {
      chmodSync(at, 0o700);
    } catch {}
  }
  return made;
}
/**
 * Until 2026-12-10 every declared login path was made as a folder, files too (`.acme/auth.json`), and the
 * tool then failed with EISDIR. Such an empty folder at a declared file goes; one with anything in it stays.
 */
function clearFolderAtFile(path: string) {
  try {
    if (lstatSync(path).isDirectory() && !readdirSync(path).length) rmdirSync(path);
  } catch {}
}
function isLink(p: string) {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * The user's account folder with what this backend needs made beforehand. When it is new (or a
 * backend's folder in it is), omem's guide and the skill group hubs go in too, as in the agents'
 * own skill folders (agent-skills.ts), while the owner has the takeover on.
 */
export function ensureAccountHome(app: App, userId: string, entry?: AccountEntry) {
  const home = accountHome(app, userId);
  let made = privateDir(app.home, join("accounts", userId, "home"));
  const state = credentialStateLayout(app);
  for (const d of [...(entry?.account.dirs ?? []), ...state.dirs]) made = privateDir(home, d) || made;
  for (const f of state.files) {
    if (dirname(f) !== ".") made = privateDir(home, dirname(f)) || made;
    clearFolderAtFile(join(home, f));
  }
  if (made && app.config.agentSkills.takeOver) {
    try {
      writeAccountEntries(app, [home]);
    } catch (e) {
      console.warn(`[omem] 往账号目录写技能入口失败：${(e as Error).message}`);
    }
  }
  return home;
}

const expandHome = (v: string, home: string) => v.replaceAll("{home}", home);

/** The service's own `~` and `${VAR:-default}` / `${VAR}` in a catalog path (where this machine installed something). */
export function expandPath(p: string, env: NodeJS.ProcessEnv = process.env) {
  let s = p.replace(/\$\{(\w+):-([^}]*)\}/g, (_, v: string, d: string) => env[v] || d).replace(/\$\{(\w+)\}/g, (_, v: string) => env[v] ?? "");
  if (s === "~" || s.startsWith("~/")) s = join(env.HOME || homedir(), s.slice(1));
  return s;
}

/** The backend's `account.env` for this user's folder (no token). */
export function accountEnv(app: App, userId: string, entry: AccountEntry): Record<string, string> {
  const home = accountHome(app, userId);
  return Object.fromEntries(Object.entries(entry.account.env).map(([k, v]) => [k, expandHome(v, home)]));
}

export function localAccount(app: App, userId: string, backend: string, home = accountHome(app, userId)): SandboxAccount {
  // A member has his own HOME: retain the built-in list instead of the owner's configurable list.
  const masked = credentialMaskPlan({ declared: credentialStateRels(app).map(rel => join(home, rel)),
    state: [...defaultLoginPaths.map(path => path.startsWith("~/") ? join(home, path.slice(2)) : path),
      ...(process.env.SSH_AUTH_SOCK ? [process.env.SSH_AUTH_SOCK] : [])] });
  return { userId, backend, home, masked, env: {}, hide: [app.home], ro: [join(app.home, "bin"), omemInstallDir(), ...credentialInstallDirs(app)] };
}

/** What a run (or a login) with this user's account of this backend carries (agents/sandbox.ts). */
export function accountRun(app: App, userId: string, entry: AccountEntry, nativeToken = true): SandboxAccount {
  const base = localAccount(app, userId, entry.id);
  const spec = entry.account;
  const token = nativeToken && spec.tokenEnv ? accountToken(app, userId, entry.id) : null;
  const env = accountEnv(app, userId, entry);
  if (spec.tokenEnv && token) env[spec.tokenEnv] = token;
  const home = canonical(base.home);
  const kubeconfig = (env.KUBECONFIG ?? "").split(":").filter(isAbsolute)
    .map(canonical).filter(path => path.startsWith(home + sep));
  return {
    ...base,
    backendState: spec.owns,
    masked: [...base.masked!, ...kubeconfig],
    env,
    ro: [...base.ro, ...(spec.mounts ?? []).map((m) => expandPath(m))],
  };
}

/** This user's account on each installed profile of the backend, ACP ones first (for probing and reading quota). */
export function accountProfiles(app: App, userId: string, backend: string): AgentProfile[] {
  const entry = accountEntry(app, backend);
  if (!entry) return [];
  const list = allProfiles(app.config).filter((p) => accountEntryFor(app, p)?.id === backend && (p.transport === "acp" || p.transport === "doubao-cli") && backendAvailable(p, app.home));
  return list.sort((a, b) => Number(b.transport === "acp") - Number(a.transport === "acp")).map((p) => ({ ...p, ownAccount: accountRun(app, userId, entry) }));
}

// ---------------------------------------------------------------- state

export function readStored(value: string | undefined): Stored {
  if (!value) return { state: "none" };
  try {
    return JSON.parse(value) as Stored;
  } catch {
    return { state: "none" };
  }
}
export function stored(app: App, userId: string, backend: string): Stored {
  const row = one<{ value: string }>(app.db, "select value from kv where key = ?", KV(userId, backend));
  return readStored(row?.value);
}
export function save(app: App, userId: string, backend: string, s: Stored) {
  run(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", KV(userId, backend), JSON.stringify(s));
}
/** Tests and the owner's tools: what is kept for one user and backend. */
export function accountState(app: App, userId: string, backend: string): Stored {
  return stored(app, userId, backend);
}
export const isPlugin = (method?: string) => !!method && method !== "native";

export function accountToken(app: App, userId: string, backend: string): string | null {
  const c = findConnection(app, userId, TOKEN_PROVIDER(backend));
  return c ? connectionSecrets(app, c.id)?.accessToken ?? null : null;
}

/** Logged in at the last check, the folder is still there, and a plugin login has not run out. */
export function loggedIn(app: App, userId: string, backend: string) {
  if (!SAFE_ID.test(userId) || userId === OWNER) return false;
  if (credentialBackendLogin(app, userId, backend)) return true;
  const s = stored(app, userId, backend);
  return s.state === "logged-in" && (s.expiresAt === undefined || s.expiresAt > Date.now()) && existsSync(accountHome(app, userId));
}
