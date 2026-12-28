import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { sha256 } from "../../../core/util.ts";
import type { CommandSandbox } from "../commands/command-executor.ts";
import { launch, stop } from "../host/spawn.ts";
import { reportTrouble, troubleSignature } from "../run/run-trouble.ts";
import { addRunEvent } from "../run/runs.ts";
import { under, type OwnSandbox } from "./own-sandbox.ts";
import { accountOf, SandboxStartError, type SandboxAccount, type WorkspaceMounts } from "./sandbox.ts";
import { applyGrants, touchGrantHits, type AppliedGrant } from "./sandbox-grants.ts";

export type SandboxTarget = { userId: string; spaceId: string; profileId: string; cwd?: string };
type Prepared = Pick<SandboxTarget, "userId" | "spaceId"> & {
  command: CommandSandbox;
  minimal?: { agent: WorkspaceMounts; command: WorkspaceMounts };
};

// Only a plan built for an Agent turn is eligible. No login, executor, compatibility
// test or resumed live process may accidentally be turned into a second attempt.
const prepared = new WeakMap<WorkspaceMounts, Prepared>();
export function registerSandboxPlan(work: WorkspaceMounts, scope: Prepared) {
  prepared.set(work, scope);
}

type Probe = {
  cwd: string; workspace: WorkspaceMounts; env: NodeJS.ProcessEnv; backendPath?: string;
  sandbox?: SandboxAccount; ownSandbox?: OwnSandbox;
};

/** Build a real launch, but only check mounts and executable access. No backend or project program starts. */
export async function probeSandbox(command: string, input: Probe, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  try {
    const child = launch(command, [], { ...input, sandboxProbe: true });
    child.stdin.end();
    child.stdout.resume();
    let error = "";
    child.stderr.on("data", (bytes: Buffer) => { error = (error + bytes).slice(-800); });
    await new Promise<void>((resolve, reject) => {
      const abort = () => stop(child);
      const timeout = setTimeout(() => { error = "预检超过 5 秒"; abort(); }, 5000);
      signal?.addEventListener("abort", abort, { once: true });
      child.once("error", e => { error = e.message; });
      child.once("close", code => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
        if (code === 0) resolve();
        else reject(new Error(error.trim().replace(/^bwrap: /, "") ||
          (code === 1 && input.workspace.requiredTools?.length ? "沙箱内看不到本轮需要的工具，请重新准备交办环境" : "退出码 " + code)));
      });
    });
    signal?.throwIfAborted();
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof SandboxStartError) throw error;
    throw new SandboxStartError("沙箱预检失败：" + (error as Error).message.slice(0, 300));
  }
}

type Fault = {
  target: SandboxTarget; reason: string; count: number; minimal: boolean;
  retryAt: number; lastAt: number;
};
// Keep identities and a short error only. Probes after a turn ends rebuild the
// current scope; a run's token, scratch folder and credentials must not be reused.
const faults = new WeakMap<App, Map<string, Fault>>();
function failures(app: App) {
  let map = faults.get(app);
  if (!map) faults.set(app, map = new Map());
  return map;
}

function remember(app: App, key: string, target: SandboxTarget, reason: string, minimal: boolean) {
  const map = failures(app), before = map.get(key), now = Date.now();
  const count = before && troubleSignature(before.reason) === troubleSignature(reason) && before.minimal === minimal
    && now - before.lastAt < 600_000 ? before.count + 1 : 1;
  map.delete(key);
  map.set(key, { target, reason, minimal, count, lastAt: now, retryAt: count < 2 ? now : now + 60_000 });
  if (map.size > 128) map.delete(map.keys().next().value!);
  return count;
}

export function clearSandboxFaults(app: App, target?: SandboxTarget) {
  const map = failures(app);
  for (const [key, { target: t }] of map)
    if (!target || t.userId === target.userId && t.spaceId === target.spaceId && t.profileId === target.profileId) map.delete(key);
}

const checking = new WeakMap<App, Promise<void>>();

export async function recheckSandboxes(app: App, force = false) {
  const pending = checking.get(app);
  if (pending) {
    await pending;
    if (!force) return;
  }
  if (!failures(app).size) return;
  const pass = recheckFaults(app, force);
  checking.set(app, pass);
  try { await pass; }
  finally { if (checking.get(app) === pass) checking.delete(app); }
}

async function recheckFaults(app: App, force: boolean) {
  const map = failures(app);
  const { checkSandboxTarget } = await import("./sandbox-check.ts");
  const checked = new Map<string, string>();
  for (const [key, fault] of [...map]) {
    if (map.get(key) !== fault) continue;
    if (Date.now() - fault.lastAt > 600_000) { map.delete(key); continue; }
    if (!force && fault.count < 2) continue;
    const id = JSON.stringify(fault.target);
    const result = checked.get(id) ?? await checkSandboxTarget(app, fault.target);
    checked.set(id, result);
    if (map.get(key) === fault && result === "ok") map.delete(key);
  }
}

// Removing a read-only mount under a required writable directory could expose the
// underlying directory for writes. Refuse such a fallback, including in the executor.
function noWider(full: WorkspaceMounts, base: WorkspaceMounts) {
  return base.rw.every(path => full.rw.includes(path))
    && full.ro.every(path => base.ro.includes(path) || !base.rw.some(root => under(path, root)));
}

function minimalProbe(input: Probe, scope: Prepared): Probe | undefined {
  const base = scope.minimal;
  if (!base || !noWider(input.workspace, base.agent) || !noWider(scope.command.workspace, base.command)) return;
  const workspace = { ...base.agent, privateTmp: input.workspace.privateTmp };
  const own = input.ownSandbox;
  if (!own) return { ...input, workspace };
  if (!own.minimalPlan) return;
  // A CLI backend can add its own prompt file after preparation.
  const extra = own.plan.ro.filter(p => !input.workspace.ro.includes(p));
  const plan = { ...own.minimalPlan, privateTmp: workspace.privateTmp, ro: [...workspace.ro, ...extra] };
  return { ...input, workspace, ownSandbox: { ...own, plan, grants: [], grantRo: [], grantRw: [], writable: [] } };
}

function useMinimal(scope: Prepared, input: Probe, minimal: Probe, actual?: OwnSandbox) {
  const current = scope.command.workspace;
  scope.command.workspace = { ...scope.minimal!.command, privateTmp: current.privateTmp };
  Object.assign(input.workspace, minimal.workspace, { grants: [] });
  if (minimal.ownSandbox) {
    const reset = { grants: [], grantRo: [], grantRw: [], writable: [], minimalPlan: undefined };
    Object.assign(scope.command.own!, reset);
    Object.assign(input.ownSandbox!, reset, { plan: minimal.ownSandbox.plan });
    if (actual) Object.assign(actual, reset, { plan: minimal.ownSandbox.plan });
  }
  scope.minimal = undefined;
}

export type AgentLaunchScope = { app?: App; workspace?: WorkspaceMounts; cwd?: string; ownSandbox?: OwnSandbox; hostLaunch?: object;
  env?: NodeJS.ProcessEnv; mcp?: { env?: NodeJS.ProcessEnv; backendPath?: string }; runId?: string | null; signal?: AbortSignal };

/** Always decide before calling start(). We never retry a child, replay a prompt or change the account. */
export async function verifySandboxLaunch(profile: AgentProfile, req: AgentLaunchScope, sandbox?: SandboxAccount, ownSandbox?: OwnSandbox) {
  const { app, workspace, cwd, signal, runId } = req;
  const scope = workspace && prepared.get(workspace);
  if (!app || !scope || !workspace || !cwd || !sandbox && !ownSandbox) return;
  const target = { userId: scope.userId, spaceId: scope.spaceId, profileId: profile.id, cwd };
  const grants = ownSandbox?.grants ?? workspace.grants ?? [];
  const input: Probe = { sandbox, ownSandbox, workspace, cwd, backendPath: req.mcp?.backendPath, env: { ...profile.env, ...req.mcp?.env, ...req.env } };
  const stable = (paths: string[]) => paths.filter(p => p !== ownSandbox?.runDir && p !== ownSandbox?.artifactDir && p !== input.env.OMEM_ARTIFACTS);
  const key = sha256(JSON.stringify([target, profile.command, sandbox?.home, sandbox?.borrowed, sandbox?.ro,
    !!(sandbox?.network || ownSandbox?.network), (sandbox ?? ownSandbox)?.masked, ownSandbox?.hidden,
    grants, stable(workspace.ro), stable(workspace.rw)]));
  const before = failures(app).get(key);
  const paused = before && before.retryAt > Date.now();
  const note = async (text: string, status: string) => {
    if (runId) await addRunEvent(app, runId, "status", { text, sandboxRecovery: status });
  };
  if (paused && !before.minimal) {
    await note("相同沙箱连续启动失败，暂停重复启动，稍后自动复查。", "paused");
    throw Object.assign(new SandboxStartError(before.reason + "。已暂停重复启动，稍后自动复查。"), { paused: true });
  }
  const minimal = minimalProbe(input, scope);
  const check = async (plan: Probe, included: AppliedGrant[]) => {
    // A persistent host creates its socket only after start. The placeholder
    // must never replace the live socket in the backend's own launch options.
    const account = plan.sandbox ?? plan.ownSandbox;
    const network = req.hostLaunch && account?.network;
    const probe = network ? { ...plan, [plan.sandbox ? "sandbox" : "ownSandbox"]: {
      ...account, network: { ...network, socket: "/dev/null" },
    } } : plan;
    await probeSandbox(profile.command, probe, signal);
    if (included.length) {
      const account = (sandbox ?? ownSandbox)!;
      const active = (await applyGrants(app, { ...target, home: account.home, masked: account.masked })).grants;
      if (included.some(g => !active.some(h => h.id === g.id && h.path === g.path && h.access === g.access)))
        throw new SandboxStartError("预检期间挂载授权已变化");
    }
  };
  let reason: string;
  if (paused) reason = before.reason;
  else {
    try {
      await check(input, grants);
      failures(app).delete(key);
      if (before) await note("沙箱预检已通过，恢复原挂载。", "restored");
      await touchGrantHits(app, runId ?? null, grants.map(g => g.id));
      return;
    } catch (error) {
      if (!(error instanceof SandboxStartError)) throw error;
      reason = error.message;
    }
  }
  if (minimal) {
    try {
      await check(minimal, []);
      useMinimal(scope, input, minimal, req.ownSandbox);
      if (!paused) remember(app, key, target, reason, true);
      const text = "本轮已跳过附加挂载，基础沙箱预检通过。授权和隔离设置不变。请在设置 → 安全 → 运行的沙箱检查挂载。" + reason;
      await note(text, "minimal");
      if (runId) await reportTrouble(app, runId, { area: "sandbox-minimal", signature: "sandbox-mount:" + key, line: text });
      return;
    } catch (error) {
      if (!(error instanceof SandboxStartError)) throw error;
      reason = error.message;
    }
  }
  const count = remember(app, key, target, reason, false);
  if (count >= 2) await note("基础沙箱连续启动失败，暂停相同配置 1 分钟。可在设置 → 安全 → 运行的沙箱重新检查。", "paused");
  throw new SandboxStartError(reason);
}
