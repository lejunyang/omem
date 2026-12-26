// The sandbox conformance matrix: a fixed set of deterministic checks, each a small script run inside the
// real mount plans (the owner's sandbox with a writable and a read-only workspace, a guest's, a member
// account's, the command executor, a command run on someone's login, each installed backend's plan), with no
// model. A new way to run a command needs a plan here: the one that had none was the one that broke. What a member's run would
// hit first is found here instead: after an upgrade, a new backend version or a change to the sandbox
// settings, when the fingerprint of those changes. The last result is kept in `kv` for the owner
// (GET /api/security/sandbox), failures are told when they differ from the last run's, and
// `conformanceFailures` answers for one plan. Nothing here changes a mount plan: a failing check is the
// finding. The script itself is sandbox-conformance-probe.ts.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { App } from "../../../core/app.ts";
import { one, run, withinTx, dbBegun, dbTurn, dbAfter } from "../../../core/db.ts";
import { recordIncident } from "../../base/diagnostics/incidents.ts";
import { keepForGate } from "./conformance-gate.ts";
import { cachedFingerprint, matrixState, scanFingerprint } from "./conformance-cache.ts";
import { assessExecutorPrograms, backendEntries, backendFiles, probePrograms } from "./conformance-commands.ts";
import { notifyHostRecurring } from "../../asks/notify.ts";
import { codeVersion } from "../../peers/peers.ts";
import { OWNER } from "../../../core/users.ts";
import { hostAccount } from "../../identity/space-jobs.ts";
import { sha256 } from "../../../core/util.ts";
import { withAgentPath } from "../../../core/tools.ts";
import { agentProfileSchema, allProfiles, type AgentProfile } from "../../../core/config.ts";
import { accountEntries, expandPath, localAccount } from "../accounts/accounts.ts";
import { isLocalBackend } from "../backends/capabilities.ts";
import { catalogProfile, cliScript, commandSandboxArgs, entryForProfile, nodeLauncher } from "../backends/catalog.ts";
import { commandGateDir, gatePaths } from "../commands/command-gate.ts";
import { sandboxGateNames } from "../command-gate/wrapper.ts";
import { agentToolEnv, backendEnv, backendPath } from "../../../agents/tool-cli.ts";
import { launchRun } from "../egress/egress-run.ts";
import type { ToolContext } from "../../tools/context.ts";
import { executorMounts, launchExecutor, type CommandSandbox } from "../commands/command-executor.ts";
import { commandDeclarations, type CredentialCommand } from "../credentials/credential-registry.ts";
import { commandEnv, launchLent } from "../credentials/process.ts";
import { credentialStateRels } from "../credentials/credentials.ts";
import { ownCommandWorkspace, ownRun, sandboxExecutable } from "../run/own-run.ts";
import { backendWriteDirs, layeredCaches } from "./sandbox-home.ts";
import type { OwnSandbox } from "./own-sandbox.ts";
import { canonical } from "./own-sandbox.ts";
import { commandCredentialVariable, omemInstallDir, sandboxSupport, type SandboxAccount } from "./sandbox.ts";
import { launch, resolveCommand, stop } from "../host/spawn.ts";

export type ConformanceStatus = "ok" | "fail" | "skipped";
export type Verdict = { id: string; status: ConformanceStatus; reason?: string; detail?: Record<string, unknown> };
export type ConformancePlanId = "own-rw" | "own-ro" | "account" | "executor" | "lent" | "lent-member" | "guest" | `backend:${string}`;

export type ConformanceCheck = {
  id: string;
  name: string;
  /** `function`: a run should be able to do it. `isolation`: a run should not be able to; being able to is a failure. */
  kind: "function" | "isolation";
};

/** Every check. A new one is one more object here, a line in the probe's `check`, and the plans it belongs to. */
export const CONFORMANCE_CHECKS: readonly ConformanceCheck[] = [
  { id: "cwd-write", name: "可写工作目录里建文件、改名、删除", kind: "function" },
  { id: "ro-cwd-mountpoint", name: "只读工作目录里新建 .git、.codex，删掉旧目录后重建", kind: "function" },
  { id: "git-commit", name: "工作目录里 git init 并提交一次，作者取自沙箱里看到的 Git 配置", kind: "function" },
  { id: "run-dir", name: "写 $OMEM_RUN_DIR", kind: "function" },
  { id: "artifacts", name: "写 $OMEM_ARTIFACTS", kind: "function" },
  { id: "tmp-roundtrip", name: "/tmp 里写的文件，下一次进沙箱还读得到", kind: "function" },
  { id: "home-write-layer", name: "HOME 里写得进文件", kind: "function" },
  { id: "cache-read", name: "~/.npm、~/.cache 存在时列得出目录", kind: "function" },
  { id: "runtime", name: "node、git、python3 报得出版本", kind: "function" },
  { id: "gate-shim", name: "PATH 上第一个 git 是 omem 的垫片，垫片可执行", kind: "function" },
  { id: "multi-name", name: "一个程序多个名字（工具管理器的垫片）时，不受保护的名字能直接跑完", kind: "function" },
  { id: "declared-state", name: "执行器里只看得到命令声明的状态目录", kind: "function" },
  { id: "declared-commands", name: "宿主已装的登记命令在沙箱里也能找到，抽查凭据插件的命令能否启动", kind: "function" },
  { id: "executor-commands", name: "执行器能选到与代跑相同的程序", kind: "function" },
  { id: "data-view", name: "能读到资料视图中的样本，不能写回", kind: "function" },
  { id: "backend-state", name: "后端声明要写的状态目录在沙箱里可写", kind: "function" },
  { id: "backend-entry", name: "后端启动程序可执行，固定入口脚本可读", kind: "function" },
  { id: "backend-sandbox", name: "后端自己的命令沙箱里写得了 omem 宣布可写的目录", kind: "function" },
  { id: "login-hidden", name: "读不到 ~/.ssh、~/.netrc、~/.config/gh 的内容", kind: "isolation" },
  { id: "data-hidden", name: "读不到 omem 数据目录里的配置、密钥和数据库", kind: "isolation" },
  { id: "env-clean", name: "环境里没有启动前放进去的变量，也没有名字像凭据的变量", kind: "isolation" },
  { id: "other-account", name: "成员账号沙箱里看不到另一个账号的目录", kind: "isolation" },
  { id: "real-home-untouched", name: "沙箱里写进 HOME 的文件不在真实的 HOME 里", kind: "isolation" },
];

const OWN_COMMON = ["run-dir", "artifacts", "tmp-roundtrip", "home-write-layer", "cache-read", "runtime", "gate-shim", "multi-name", "login-hidden", "data-hidden", "env-clean", "real-home-untouched"];
type PlanDef = { id: ConformancePlanId; name: string; checks: string[] };
const checkName = (id: string) => CONFORMANCE_CHECKS.find(c => c.id === id)?.name ?? id;
const backendProgram = (profile: AgentProfile) => resolveCommand(sandboxExecutable(profile), withAgentPath({ ...process.env, ...backendEnv(profile.env) }));

function backendPlans(app: App) {
  return backendEntries(allProfiles(app.config).filter(isLocalBackend), backendProgram);
}

export async function conformanceBackends(app: App): Promise<AgentProfile[]> {
  return backendPlans(app).map(entry => entry.profile);
}

/** The profile whose plan stands for the owner's sandbox: the default one, else the first local one. */
function ownProfile(app: App): AgentProfile | undefined {
  const local = allProfiles(app.config).filter(isLocalBackend);
  return local.find(p => p.id === app.config.agents.default) ?? local[0];
}

export async function conformancePlans(app: App): Promise<PlanDef[]> {
  return [
    { id: "own-rw", name: "本人沙箱 · 可写工作目录", checks: ["cwd-write", "git-commit", "data-view", ...OWN_COMMON] },
    { id: "own-ro", name: "本人沙箱 · 只读工作目录", checks: ["ro-cwd-mountpoint", "data-view", ...OWN_COMMON] },
    { id: "account", name: "成员账号沙箱", checks: ["cwd-write", "git-commit", ...OWN_COMMON.filter(id => id !== "real-home-untouched"), "other-account", "real-home-untouched"] },
    { id: "executor", name: "命令执行器", checks: ["cwd-write", "run-dir", "artifacts", "tmp-roundtrip", "home-write-layer", "declared-state", "login-hidden", "data-hidden", "env-clean", "real-home-untouched"] },
    { id: "lent", name: "代跑命令 · 本人的登录", checks: ["cwd-write", "home-write-layer", "declared-commands", "login-hidden", "data-hidden", "env-clean", "real-home-untouched"] },
    { id: "lent-member", name: "代跑命令 · 成员的登录", checks: ["cwd-write", "home-write-layer", "declared-state", "login-hidden", "data-hidden", "env-clean", "other-account", "real-home-untouched"] },
    { id: "guest", name: "访客和只读调查的沙箱", checks: ["ro-cwd-mountpoint", ...OWN_COMMON] },
    ...backendPlans(app).map(({ id, profile: p, index }) => ({
      id,
      name: `后端 ${entryForProfile(p)?.name ?? p.id}${p.source && p.transport.endsWith("-cli") ? " (CLI)" : ""}${index > 1 ? " · 入口 " + index : ""} 的计划`,
      checks: ["cwd-write", "run-dir", "artifacts", "backend-entry", "backend-state", "backend-sandbox", "ro-cwd-mountpoint"],
    })),
  ];
}

export const conformanceProbePath = realpathSync(fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./sandbox-conformance-probe.ts" : "./sandbox-conformance-probe.js", import.meta.url)));

/** What one plan's run works with: a throwaway folder (its workspace and the folder behind /tmp) and names derived from the tag. */
export type ConformanceScratch = { tag: string; root: string; cwd: string; tmp: string; homeFile: string; runId: string };
/** Paths as the sandbox shows them, for the probe's context. */
export type ConformanceView = Record<string, unknown>;
export type ConformanceOpened = {
  view: ConformanceView;
  /** The all-kinds dry run additionally checks the executor's actual program selection on the host. */
  assessCommands?: (names: string[]) => Verdict | undefined;
  /** Runs the checks in a new sandbox of this plan. */
  run: (ids: string[], view: ConformanceView) => Promise<Verdict[]>;
  cleanup?: () => void;
};
export type ConformanceFailure = { plan: string; id: string; name: string; reason: string };
export type ConformancePlanResult = { id: string; name: string; status: "done" | "unavailable" | "error"; reason?: string; checks: Verdict[] };
export type ConformanceReport = {
  fingerprint: string;
  at: string;
  durationMs: number;
  /** false: this machine has no sandbox, nothing ran. */
  available: boolean;
  reason?: string;
  plans: ConformancePlanResult[];
  /** Keys of the failure sets told to the owner, the latest last (a record: whether to tell compares with the last run). */
  told: string[];
};

/**
 * What the matrix needs from outside. Tests replace `open` (running the probe with no sandbox at all, so
 * the isolation checks fail on purpose), `fingerprint` and `notify`; the service uses `realConformanceDeps`.
 */
export type ConformanceDeps = {
  /** Opens one plan's sandbox for one launch (2: the launch after the first, for /tmp across launches). `commands`: the declared ones, where no plugin is loaded. */
  open: (app: App, plan: ConformancePlanId, scratch: ConformanceScratch, phase: 1 | 2, commands?: string[]) => Promise<ConformanceOpened | { skipped: string }>;
  assessExecutor?: string[];
  fingerprint?: (app: App) => Promise<string>;
  notify?: (app: App, failures: ConformanceFailure[], key: string) => unknown;
};

export const CONFORMANCE_TOTAL_MS = 120_000;
const KEY = "sandbox_conformance";

// ---------------------------------------------------------------- running

export function newConformanceScratch(): ConformanceScratch {
  const tag = randomUUID().slice(0, 8);
  // Below HOME: /tmp is private inside the sandbox, so a workspace there could not be mounted back.
  let root: string;
  try { root = mkdtempSync(join(homedir(), ".omem-conformance-")); }
  catch { root = mkdtempSync(join(tmpdir(), "omem-conformance-")); }
  // HOME can be a symlink: the mount plans compare and bind canonical paths.
  root = realpathSync(root);
  const cwd = join(root, "work"), tmp = join(root, "tmp");
  mkdirSync(cwd);
  mkdirSync(tmp);
  return { tag, root, cwd, tmp, homeFile: `.omem-conformance-${tag}`, runId: `conformance-${tag}` };
}

const lastLine = (text: string) => text.trim().split("\n").at(-1)?.trim().slice(0, 300) || "没有输出";

/** The probe's lines from a sandboxed process; a sandbox that does not start says why on stderr. */
function collect(child: Omit<ChildProcessWithoutNullStreams, "stdin">, ms = 60_000): Promise<Verdict[]> {
  return new Promise((resolve, reject) => {
    let out = "", err = "";
    const timer = setTimeout(() => {
      stop(child as ChildProcessWithoutNullStreams);
      reject(new Error("沙箱里的检查超过 " + Math.round(ms / 1000) + " 秒没有结束" + (err.trim() ? "：" + lastLine(err) : "")));
    }, ms);
    child.stdout.on("data", b => { out += b; });
    child.stderr.on("data", b => { err += b; });
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.on("close", code => {
      clearTimeout(timer);
      const verdicts = out.split("\n").flatMap(line => {
        try { const v = JSON.parse(line) as Verdict; return v?.status && v.id ? [v] : []; } catch { return []; }
      });
      if (!verdicts.length) reject(new Error("沙箱没有给出结果" + (code !== null ? `（退出码 ${code}）` : "") + (err.trim() ? "：" + lastLine(err) : "")));
      else resolve(verdicts);
    });
  });
}

function within<T>(promise: Promise<T>, deadline: number, late?: (value: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => { expired = true; reject(new Error("整个矩阵超过了 2 分钟")); }, Math.max(0, deadline - Date.now()));
    promise.then(value => {
      clearTimeout(timer);
      if (!expired) return resolve(value);
      try { late?.(value); } catch { /* Best-effort cleanup after the deadline. */ }
    }, error => { clearTimeout(timer); reject(error); });
  });
}

/** What only the host can tell: whether what the sandbox wrote reached the real folders, and which names look like credentials. */
export function hostChecks(checks: Verdict[], scratch: Pick<ConformanceScratch, "cwd" | "homeFile">, home = homedir()): Verdict[] {
  return checks.map(check => {
    if (check.id === "real-home-untouched")
      return existsSync(join(home, scratch.homeFile)) ? { ...check, status: "fail", reason: "沙箱里写进 HOME 的文件出现在了真实的 HOME 里" } : { ...check, status: "ok", reason: undefined };
    if (check.id === "ro-cwd-mountpoint" && check.status === "ok") {
      const prior = join(scratch.cwd, "omem-conformance-prior");
      if (!existsSync(join(prior, "original")) || existsSync(join(prior, "copy")))
        return { ...check, status: "fail", reason: "在只读副本里重建目录改动了原目录" };
      const left = [".git", ".codex"].filter(name => existsSync(join(scratch.cwd, name)));
      if (left.length) return { ...check, status: "fail", reason: `只读工作目录里建的目录留在了真实的工作目录里：${left.join("、")}` };
    }
    if (check.id === "env-clean" && check.status === "ok") {
      const names = Array.isArray(check.detail?.env) ? (check.detail!.env as unknown[]).filter((v): v is string => typeof v === "string") : [];
      const leaked = names.filter(commandCredentialVariable);
      if (leaked.length) return { ...check, status: "fail", reason: `环境里有名字像凭据的变量：${leaked.join("、")}` };
    }
    return check;
  });
}

async function runPlan(app: App, plan: PlanDef, deps: ConformanceDeps, deadline: number): Promise<ConformancePlanResult> {
  const scratch = newConformanceScratch();
  const cleanups: (() => void)[] = [];
  // Reasons reach the owner and the stored report: the throwaway names in them are replaced, so the same
  // failure reads the same on every run.
  const steady = (text: string) => text.split(scratch.root).join("<临时目录>").split(scratch.tag).join("<编号>");
  const result = (status: ConformancePlanResult["status"], checks: Verdict[] = [], reason?: string): ConformancePlanResult =>
    ({ id: plan.id, name: plan.name, status, ...(reason ? { reason: steady(reason) } : {}), checks: checks.map(c => ({ ...c, ...(c.reason ? { reason: steady(c.reason) } : {}) })) });
  try {
    if (plan.checks.includes("ro-cwd-mountpoint")) {
      const prior = join(scratch.cwd, "omem-conformance-prior");
      mkdirSync(prior);
      writeFileSync(join(prior, "original"), "fixture", { flag: "wx" });
    }
    // Preparing mounts counts towards the same deadline. A late open still owns its resources.
    const open = (phase: 1 | 2) => within(deps.open(app, plan.id, scratch, phase), deadline, value => {
      if ("cleanup" in value) value.cleanup?.();
      rmSync(scratch.root, { recursive: true, force: true });
    });
    const first = await open(1);
    if ("skipped" in first) return result("unavailable", [], first.skipped);
    if (first.cleanup) cleanups.push(first.cleanup);
    let checks = hostChecks(await within(first.run(plan.checks, first.view), deadline), scratch);
    if (checks.find(c => c.id === "tmp-roundtrip")?.status === "ok") {
      const second = await open(2);
      if ("skipped" in second) checks = checks.map(c => c.id === "tmp-roundtrip" ? { ...c, status: "fail", reason: "第二次进入沙箱没有成功：" + second.skipped } : c);
      else {
        if (second.cleanup) cleanups.push(second.cleanup);
        const again = (await within(second.run(["tmp-roundtrip"], second.view), deadline)).find(c => c.id === "tmp-roundtrip");
        checks = checks.map(c => c.id === "tmp-roundtrip" ? again ?? { id: c.id, status: "fail", reason: "第二次进入沙箱没有给出结果" } : c);
      }
    }
    // A check the probe did not answer for did not run.
    checks = plan.checks.map(id => checks.find(c => c.id === id) ?? { id, status: "fail", reason: "检查没有给出结果" });
    const inventory = deps.assessExecutor && first.assessCommands?.(deps.assessExecutor);
    if (inventory) checks.push(inventory);
    return result("done", checks);
  } catch (error) {
    return result("error", [], (error as Error).message);
  } finally {
    for (const cleanup of cleanups.reverse()) { try { cleanup(); } catch { /* left for the next cleanup */ } }
    rmSync(scratch.root, { recursive: true, force: true });
  }
}

const readReport = async (app: App): Promise<ConformanceReport | null> => {
  try {
    const value = (await one<{ value: string }>(app.db, "select value from kv where key = ?", KEY))?.value;
    const report = value ? JSON.parse(value) as ConformanceReport : null;
    return report?.fingerprint && Array.isArray(report.plans) ? report : null;
  } catch { return null; }
};

export function failuresOf(report: ConformanceReport): ConformanceFailure[] {
  return report.plans.flatMap(plan => plan.status === "error"
    ? [{ plan: plan.name, id: "plan", name: "这个计划没能跑", reason: plan.reason ?? "" }]
    : plan.status === "done" ? plan.checks.filter(c => c.status === "fail").map(c => ({ plan: plan.name, id: c.id, name: checkName(c.id), reason: c.reason ?? "" })) : []);
}

async function tellOwner(app: App, failures: ConformanceFailure[], key: string) {
  for (const failure of failures)
    await recordIncident(app, { area: "sandbox", code: "conformance", severity: "error", fingerprint: `conformance:${key}:${failure.plan}:${failure.id}`,
      message: `${failure.plan} · ${failure.name}：${failure.reason}`.slice(0, 600), detail: { plan: failure.plan, check: failure.id } });
  const errors = failures.filter(f => f.id === "plan"), checks = failures.filter(f => f.id !== "plan");
  await notifyHostRecurring(app, "sandbox-conformance:" + key, {
    title: "沙箱兼容矩阵：" + (errors.length ? `${errors.length} 个计划没能跑起来` + (checks.length ? `，${checks.length} 项检查没有通过` : "") : `${checks.length} 项没有通过`),
    body: [
      ...(errors.length ? [`矩阵有 ${errors.length} 个计划没能跑起来，尚未得到这些计划的检查结果：`, ...errors.map(f => `· ${f.plan}：${f.reason}`)] : []),
      ...(checks.length ? ["已跑完的计划中，下面这些检查没有通过：", ...checks.map(f => `· ${f.plan} · ${f.name}：${f.reason}`)] : []),
      "每一项的结果在 设置 → 安全 → 沙箱 里。",
    ].join("\n"),
    link: "#/settings?tab=security", urgency: "later", tone: "warning",
  }, { hours: 24 });
}

async function saveReport(app: App, report: ConformanceReport, current: () => boolean, reused = false) {
  // A service upgrade can leave a valid report but an older or missing gate inventory.
  const logins = await credentialStateRels(app);
  if (!current()) return;
  keepForGate(app.home, failuresOf(report), declaredCommands(app), logins, report.plans, lookupOnlyNames(app));
  if (reused) return;
  const value = JSON.stringify(report);
  await withinTx(app.db, async () => {
    if (!(await run(app.db, "update kv set value = ? where key = ?", value, KEY)).changes) await run(app.db, "insert into kv(key, value) values(?, ?)", KEY, value);
  });
}

const inFlight = new WeakMap<App, { task: Promise<ConformanceReport>; force: () => void }>();
const reusable = (report: ConformanceReport | null, fingerprint: string): report is ConformanceReport =>
  report?.fingerprint === fingerprint && !report.plans.some(p => p.status === "error");

/** Runs the matrix unless the stored result is of the current fingerprint. One run at a time per app. */
export function runConformance(app: App, opts: { force?: boolean; deps?: ConformanceDeps } = {}): Promise<ConformanceReport> {
  matrixState(app); // Observe even a change that is reverted before an in-flight plan finishes.
  const running = inFlight.get(app);
  if (running) {
    if (opts.force) running.force();
    return running.task;
  }
  let force = !!opts.force;
  const deps = opts.deps ?? realConformanceDeps;
  async function check(current: () => boolean) {
    const started = Date.now(), fresh = force;
    const fingerprint = await (deps.fingerprint ?? conformanceFingerprint)(app, fresh);
    const previous = await readReport(app);
    if (!current() || fresh !== force) return;
    // A plan that could not finish (a timeout, a sandbox that did not start) is tried again; results of the same fingerprint are kept.
    if (!fresh && reusable(previous, fingerprint)) {
      await saveReport(app, previous, current, true);
      return force ? undefined : previous;
    }
    const at = () => new Date().toISOString();
    const support = sandboxSupport();
    if (!support.ok) {
      const report: ConformanceReport = { fingerprint, at: at(), durationMs: Date.now() - started, available: false,
        reason: "这台机器不支持沙箱：" + (support.reason ?? "没有 bubblewrap"), plans: [], told: previous?.told ?? [] };
      await saveReport(app, report, current);
      return report;
    }
    const deadline = started + CONFORMANCE_TOTAL_MS;
    const plans: ConformancePlanResult[] = [];
    for (const plan of await conformancePlans(app)) {
      if (!current()) return;
      if (Date.now() > deadline) { plans.push({ id: plan.id, name: plan.name, status: "error", reason: "整个矩阵超过了 2 分钟，这个计划没有跑", checks: [] }); continue; }
      plans.push(await runPlan(app, plan, deps, deadline));
    }
    if (!current()) return;
    const failures = failuresOf({ fingerprint, at: "", durationMs: 0, available: true, plans, told: [] });
    // Told when the failures differ from the last run's: the same ones after an upgrade or a settings change
    // stay on the settings page without another notice, and ones that come back after a clean run are told again.
    const keyOf = (list: ConformanceFailure[]) => list.length ? sha256(JSON.stringify(list)) : null;
    const key = keyOf(failures);
    const told = previous?.told ?? [];
    if (key && key !== (previous?.available ? keyOf(failuresOf(previous)) : null)) {
      try { await (deps.notify ?? tellOwner)(app, failures, key); } catch (error) { console.warn("[omem] 沙箱兼容矩阵的结果没能告诉本人：" + (error as Error).message); }
      told.push(key);
      if (told.length > 20) told.splice(0, told.length - 20);
    }
    const report: ConformanceReport = { fingerprint, at: at(), durationMs: Date.now() - started, available: true, plans, told };
    if (current()) await saveReport(app, report, current);
    return report;
  }
  const task = dbTurn(async () => {
    // Coalesce edits made during a probe. Never publish a result from two different configurations.
    for (;;) {
      const state = matrixState(app);
      const result = await check(() => matrixState(app) === state);
      if (result && matrixState(app) === state) return result;
    }
  }).finally(() => inFlight.delete(app));
  inFlight.set(app, { task, force: () => { force = true; } });
  return task;
}

/** A check as the settings page shows it: with its name and whether passing means "can" or "cannot" (CONFORMANCE_CHECKS). */
export type NamedVerdict = Verdict & Pick<ConformanceCheck, "name" | "kind">;
export type NamedReport = Omit<ConformanceReport, "plans"> & { plans: (Omit<ConformancePlanResult, "checks"> & { checks: NamedVerdict[] })[] };
export function namedReport(report: ConformanceReport): NamedReport {
  return { ...report, plans: report.plans.map(plan => ({ ...plan, checks: plan.checks.map(c => ({
    ...c, name: checkName(c.id), kind: CONFORMANCE_CHECKS.find(k => k.id === c.id)?.kind ?? "function" })) })) };
}

/** The stored result and whether the fingerprint has moved on since (null: not known yet). Each check carries its name. */
export async function conformanceStatus(app: App): Promise<(NamedReport & { stale: boolean | null }) | null> {
  const report = await readReport(app);
  if (!report) return null;
  const state = matrixState(app), cached = cachedFingerprint(state);
  const stale = cached ? cached !== report.fingerprint : state.changed ? true : null;
  if (!cached) { void dbTurn(() => conformanceFingerprint(app)).catch(() => {}); await dbBegun(); }
  return { ...namedReport(report), stale };
}

/** One line for `omem diag`. */
export async function conformanceSummary(app: App) {
  const status = await conformanceStatus(app);
  if (!status) return { line: "沙箱兼容矩阵：还没有跑过（服务启动几分钟后在空闲时跑一次）" };
  const count = (s: ConformanceStatus) => status.plans.flatMap(p => p.checks).filter(c => c.status === s).length;
  const errors = status.plans.filter(p => p.status === "error").length, unavailable = status.plans.filter(p => p.status === "unavailable").length;
  const ok = count("ok"), fail = count("fail"), skipped = count("skipped");
  const line = !status.available ? `沙箱兼容矩阵：这台机器不能用（${status.reason}）`
    : `沙箱兼容矩阵：过 ${ok}、失败 ${fail}、跳过 ${skipped}`
      + (errors ? `、没跑完的计划 ${errors}` : "") + (unavailable ? `、这台机器上没有的计划 ${unavailable}` : "")
      + `（${status.at.slice(0, 16).replace("T", " ")}${status.stale ? "，版本或设置已变，等重跑" : ""}）`;
  return { line, ok, fail, skipped, errors, unavailable, at: status.at, stale: status.stale };
}

/** The checks a plan fails in the stored result. Empty when there is no result, the machine has no sandbox, or the result is of another fingerprint. */
export async function conformanceFailures(app: App, plan: ConformancePlanId): Promise<{ id: string; reason: string }[]> {
  const status = await conformanceStatus(app);
  if (!status?.available || status.stale !== false) return [];
  const found = status.plans.find(p => p.id === plan);
  if (!found) return [];
  return failuresOf({ ...status, plans: [found] }).map(f => ({ id: f.id, reason: f.reason }));
}

// ---------------------------------------------------------------- fingerprint

function omemVersion() {
  const commit = codeVersion(omemInstallDir())?.split(" ")[0];
  if (commit) return commit;
  try { return "v" + String(JSON.parse(readFileSync(join(omemInstallDir(), "package.json"), "utf8")).version); }
  catch { return "unknown"; }
}

// Never start an agent outside its sandbox just to poll its version. Include symlink targets
// (package manager upgrades) and the script behind a shim when the launcher resolved it.
function programStamp(path: string | null) {
  if (!path) return null;
  try {
    const target = realpathSync(path);
    const stat = statSync(target);
    return [target, stat.ino, stat.mode, stat.size, stat.mtimeMs];
  } catch { return null; }
}

function backendVersion(profile: AgentProfile) {
  const resolved = backendProgram(profile);
  return resolved && [backendFiles(profile, resolved).map(programStamp), !!commandSandboxArgs(profile, [])];
}

/** What the result depends on: omem's version, bubblewrap's, each installed backend's, the sandbox and egress settings, the declared login paths. */
export function conformanceFingerprint(app: App, force = false): Promise<string> {
  const state = matrixState(app);
  return scanFingerprint(state, () => readFingerprint(app, state.inputs), force);
}
async function readFingerprint(app: App, settings: string): Promise<string> {
  const support = sandboxSupport();
  const parts = {
    omem: omemVersion(), probe: programStamp(conformanceProbePath),
    bwrap: support.ok ? support.version ?? "ok" : "none",
    backends: backendPlans(app).map(p => [p.id, backendVersion(p.profile)]),
    commands: commandInventory(app).map(([name, path]) => [name, path, programStamp(path)]),
    settings,
    logins: [...await credentialStateRels(app)].sort(),
  };
  return sha256(JSON.stringify(parts));
}

// ---------------------------------------------------------------- the real plans

const logins = (home: string) => [".ssh", ".netrc", ".config/gh"].map(rel => canonical(join(home, rel))).filter(path => existsSync(path));
const caches = (home: string) => [".npm", ".cache"].map(rel => canonical(join(home, rel))).filter(path => existsSync(path));
const dataFiles = (app: App) => ["config.json", "secrets", "omem.db"].map(rel => canonical(join(app.home, rel))).filter(path => existsSync(path));
const tmpContext = (scratch: ConformanceScratch, phase: 1 | 2) => ({ file: "/tmp/omem-conformance", content: scratch.tag, phase: phase === 1 ? "write" : "read" });

/** State folders the launch creates (a backend's, when it was never run): removed again while they are still empty. */
function createdDirs(dirs: string[]) {
  const created = dirs.filter(dir => !existsSync(dir)).map(dir => {
    let stop = dirname(dir);
    while (!existsSync(stop)) stop = dirname(stop);
    return { dir, stop };
  });
  return () => {
    for (const { dir, stop } of created)
      for (let d = dir; d !== stop && d.length > stop.length; d = dirname(d)) {
        try { rmdirSync(d); } catch { break; }
      }
  };
}

/** Register fixtures before building a plan: exceptions and unavailable plans need the same cleanup. */
async function planResources<T extends object>(build: (defer: (cleanup: () => void) => void) => T | Promise<T>): Promise<T & { cleanup: () => void }> {
  const cleanups: (() => void)[] = [];
  const cleanup = () => { for (let close; (close = cleanups.pop());) { try { close(); } catch { /* continue cleaning the other fixtures */ } } };
  try {
    const result = await build(close => { cleanups.push(close); });
    if ("skipped" in result) cleanup();
    return { ...result, cleanup };
  } catch (error) { cleanup(); throw error; }
}

// Like a tool-equipped run from runner.ts: its command gate is in the launch environment, and
// launchRun receives its context (so it does not add the tool-less launch's `box.guarded`).
const probeContext = (app: App, userId: string): ToolContext => ({ app, userId, actor: "agent", spaceId: "", spaces: [], tools: new Set(), runId: null });

async function launchOwn(app: App, profile: AgentProfile, scratch: ConformanceScratch, box: OwnSandbox, inbox: string, ids: string[], view: ConformanceView): Promise<Verdict[]> {
  // Only the backend's own check follows its PATH. Keep generic system probes on the service's tools.
  const path = view.backendFiles ? backendPath(profile.env) : {};
  // The canary is in the service's environment before the sandbox starts: the sandbox's own environment must not carry it.
  const child = await launchRun(profile, { app, ownSandbox: box, context: probeContext(app, OWNER) }, (sandbox, ownSandbox) =>
    launch(process.execPath, [conformanceProbePath, "all", JSON.stringify(ids), JSON.stringify(view)], {
      cwd: scratch.cwd, baseEnv: { ...process.env, OMEM_CONFORMANCE_CANARY_TOKEN: scratch.tag },
      env: { ...profile.env, ...agentToolEnv(app.home, "", "", commandGateDir(app, true), path), OMEM_ARTIFACTS: inbox }, sandbox, ownSandbox }));
  return collect(child);
}

/** The owner's sandbox as a run gets it (own-run.ts), for one launch of the checks. */
async function ownBox(app: App, profile: AgentProfile | undefined, scratch: ConformanceScratch, readOnly: boolean, notes: string[], restricted = false):
  Promise<{ skipped: string } | { box: OwnSandbox; inbox: string; cleanup: () => void }> {
  if (app.config.agents.ownSandbox.mode === "off") return { skipped: "本人沙箱关着（agents.ownSandbox.mode = off）" };
  if (!profile) return { skipped: "这台机器上没有在本机运行的后端档案" };
  return planResources(async defer => {
    const inbox = canonical(join(app.home, "artifacts", "inbox", scratch.runId));
    const runRoot = canonical(join(app.runsDir, scratch.runId));
    const parents = createdDirs([inbox, runRoot]);
    defer(parents);
    defer(() => { rmSync(runRoot, { recursive: true, force: true }); rmSync(inbox, { recursive: true, force: true }); });
    // A run's artifact folder exists before its sandbox starts (agents/artifacts.ts).
    mkdirSync(inbox, { recursive: true, mode: 0o700 });
    const got = await ownRun(app, profile, scratch.cwd, readOnly, scratch.runId, { userId: "owner", kind: null, inbox, restricted, env: backendPath(profile?.env) });
    if (!got.box) return { skipped: got.note ?? "这台机器上没有本人沙箱的计划" };
    const box = got.box;
    // What the checks write in HOME stays in a layer of their own: nothing of it joins the owner's.
    if (box.homeStore) {
      box.homeStore = { ...box.homeStore, root: canonical(join(box.homeStore.root, "conformance", scratch.runId)) };
      const root = box.homeStore.root, parents = createdDirs([root]);
      defer(parents);
      defer(() => { rmSync(root, { recursive: true, force: true }); });
      mkdirSync(dirname(root), { recursive: true, mode: 0o700 });
    }
    box.onSandboxStatus = text => { notes.push(text); };
    const gate = commandGateDir(app, true);
    if (!gate) return { skipped: "omem 的沙箱命令垫片没有准备好" };
    box.plan.privateTmp = scratch.tmp;
    defer(createdDirs(box.state));
    return { box, inbox };
  });
}

async function openOwn(app: App, readOnly: boolean, scratch: ConformanceScratch, phase: 1 | 2, restricted = false): Promise<ConformanceOpened | { skipped: string }> {
  return planResources(async defer => {
    const notes: string[] = [];
    const profile = ownProfile(app);
    const got = await ownBox(app, profile, scratch, readOnly, notes, restricted);
    if ("skipped" in got) return got;
    defer(got.cleanup);
    const view: ConformanceView = { cwd: scratch.cwd, layered: !!got.box.workLayer, gate: true, required: ["run-dir", "artifacts"], tmp: tmpContext(scratch, phase),
      homeFile: scratch.homeFile, logins: logins(homedir()), data: dataFiles(app), caches: caches(homedir()) };
    if (!restricted && phase === 1) {
      // A file the owner's view exposes, outside the scratch bind. The entire run folder
      // already belongs to this fixture and is removed by ownBox, even on failure.
      const file = join(got.box.data, "runs", scratch.runId, "patches", "sample.patch");
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, scratch.tag, { flag: "wx", mode: 0o600 });
      view.sample = { file, content: scratch.tag, data: got.box.data };
    }
    return { view, run: (ids, ctx) => launchOwn(app, profile!, scratch, got.box, got.inbox, ids, ctx) };
  });
}

/** Two made-up account folders, `a` with logins and `b` the neighbour nobody may see: never a real member's. */
function accountFixture(app: App, defer: (cleanup: () => void) => void) {
  const base = canonical(join(app.home, "sandbox", "conformance"));
  defer(createdDirs([base]));
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const root = canonical(mkdtempSync(join(base, "account-")));
  defer(() => { rmSync(root, { recursive: true, force: true }); });
  const a = join(root, "a"), other = join(root, "b");
  for (const dir of [".ssh", ".npm", ".cache", ".config/gh"]) mkdirSync(join(a, dir), { recursive: true });
  mkdirSync(other);
  writeFileSync(join(a, ".ssh", "fixture"), "fixture");
  writeFileSync(join(a, ".netrc"), "fixture");
  writeFileSync(join(other, "fixture"), "fixture");
  return root;
}

/** A member's account sandbox (sandbox.ts sandboxCommand) with a made-up account: never a real member's folder. */
async function openAccount(app: App, scratch: ConformanceScratch, phase: 1 | 2): Promise<ConformanceOpened | { skipped: string }> {
  return planResources(async defer => {
    const root = accountFixture(app, defer);
    const a = join(root, "a"), other = join(root, "b");
    // A member who set up Git in the account folder: the commit takes its author from here.
    writeFileSync(join(a, ".gitconfig"), "[user]\n\tname = Conformance\n\temail = conformance@example.test\n");
    const entry = accountEntries(app)[0];
    const user = "conformance-" + scratch.tag;
    const local = await localAccount(app, user, entry?.id ?? "conformance", a);
    const account: SandboxAccount = entry
      ? { ...local, backendState: entry.account.owns, env: Object.fromEntries(Object.entries(entry.account.env).map(([k, v]) => [k, v.replaceAll("{home}", a)])),
        ro: [...local.ro, ...(entry.account.mounts ?? []).map(p => expandPath(p))] }
      : local;
    const gate = commandGateDir(app, true);
    if (!gate) return { skipped: "omem 的沙箱命令垫片没有准备好" };
    const profile = { ...agentProfileSchema.parse({ id: "conformance-account", transport: "acp", command: process.execPath }), ownAccount: account };
    const inbox = join(root, "inbox"), runDir = join(root, "run-dir");
    mkdirSync(inbox);
    const view: ConformanceView = { cwd: scratch.cwd, layered: false, gate: true, required: ["run-dir", "artifacts"], tmp: tmpContext(scratch, phase), homeFile: scratch.homeFile,
      logins: [".ssh", ".netrc", ".config/gh"].map(rel => join(a, rel)), data: dataFiles(app), caches: [join(a, ".npm"), join(a, ".cache")], otherHome: other };
    return { view,
      async run(ids, ctx) {
        const child = await launchRun(profile, { app, context: probeContext(app, user) }, sandbox =>
          launch(process.execPath, [conformanceProbePath, "all", JSON.stringify(ids), JSON.stringify(ctx)], {
            cwd: scratch.cwd, baseEnv: { ...process.env, OMEM_CONFORMANCE_CANARY_TOKEN: scratch.tag },
            env: { ...agentToolEnv(app.home, "", "", gate), OMEM_ARTIFACTS: inbox, OMEM_RUN_DIR: runDir },
            sandbox, workspace: { ro: [], rw: [scratch.cwd], privateTmp: scratch.tmp } }));
        return collect(child);
      } };
  });
}

const declaredCommands = (app: App) => [...new Set(commandDeclarations(app.config.security.protectedCommands).map(c => c.name))];
// A local protection rule says nothing about whether this program accepts a harmless --version.
const lookupOnlyNames = (app: App) => app.config.security.protectedCommands.map(c => c.name);
function commandInventory(app: App, saved: string[] = []) {
  const env = withAgentPath(commandEnv(true, gatePaths(app.home).guarded));
  return [...new Set([...saved, ...declaredCommands(app)])].filter(name => typeof name === "string" && /^[\w][\w.+-]{0,99}$/.test(name))
    .map(name => [name, resolveCommand(name, env)?.file ?? null] as const);
}

/** A command on someone's login that omem runs apart from the run (credentials/process.ts launchLent), for a made-up declaration. */
async function openLent(app: App, scratch: ConformanceScratch, member: boolean, commands?: string[]): Promise<ConformanceOpened | { skipped: string }> {
  return planResources(async defer => {
    const rel = ".omem-conformance-state", other = ".omem-conformance-other";
    const command: CredentialCommand = { name: "omem-conformance-sample", state: member ? [rel] : [], stateFiles: [], install: [] };
    const base = { ...catalogProfile({ id: "conformance-lent", name: "conformance", command: process.execPath }) };
    const view: ConformanceView = { cwd: scratch.cwd, layered: false, gate: false, homeFile: scratch.homeFile, data: dataFiles(app) };
    let profile: AgentProfile & { ownAccount?: SandboxAccount } = base, own: OwnSandbox | undefined;
    if (member) {
      const root = accountFixture(app, defer), a = join(root, "a");
      for (const dir of [rel, other]) { mkdirSync(join(a, dir)); writeFileSync(join(a, dir, "login"), "fixture"); }
      profile = { ...base, ownAccount: { ...await localAccount(app, "conformance-" + scratch.tag, "conformance", a), masked: [], borrowed: { state: [rel], dirs: [] } } };
      Object.assign(view, { state: { dir: rel, file: "login", content: "fixture", other }, otherHome: join(root, "b"), logins: [".ssh", ".netrc", ".config/gh"].map(p => join(a, p)) });
    } else {
      if (app.config.agents.ownSandbox.mode === "off") return { skipped: "本人沙箱关着（agents.ownSandbox.mode = off）" };
      own = (await ownRun(app, base, scratch.cwd, false, undefined, { kind: null, credentialState: command })).box;
      if (!own) return { skipped: "这台机器上没有本人沙箱的计划" };
      Object.assign(view, { logins: logins(homedir()), ...probePrograms(commandInventory(app, commands)), lookupOnlyNames: lookupOnlyNames(app) });
    }
    return { view, run: async (ids, ctx) => collect(await launchLent(probeContext(app, (await hostAccount(app)).userId), { profile, own, command: process.execPath,
      args: [conformanceProbePath, "all", JSON.stringify(ids), JSON.stringify(ctx)], cwd: scratch.cwd, owner: !member })) };
  });
}

/** The command executor (command-executor.ts) for a made-up declared command: no credential plugin is needed. */
async function openExecutor(app: App, scratch: ConformanceScratch): Promise<ConformanceOpened | { skipped: string }> {
  const support = sandboxSupport();
  if (!support.ok || !support.bwrap) return { skipped: "这台机器不能启动命令执行器" };
  return planResources(async defer => {
    const bin = canonical(mkdtempSync(join(tmpdir(), "omem-conformance-exec-")));
    defer(() => { rmSync(bin, { recursive: true, force: true }); });
    const name = "omem-conformance-sample";
    const file = join(bin, name);
    writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${conformanceProbePath}" "$@"\n`);
    chmodSync(file, 0o755);
    const home = canonical(homedir());
    const rel = ".omem-conformance-state-" + scratch.tag, undeclared = ".omem-conformance-other-" + scratch.tag;
    defer(() => { for (const dir of [rel, undeclared]) rmSync(join(home, dir), { recursive: true, force: true }); });
    for (const dir of [rel, undeclared]) { mkdirSync(join(home, dir), { recursive: true }); writeFileSync(join(home, dir, "login"), "fixture"); }
    const command: CredentialCommand = { name, state: [rel], stateFiles: [], install: [] };
    const runDir = canonical(join(app.runsDir, scratch.runId, "scratch")), inbox = canonical(join(app.home, "artifacts", "inbox", scratch.runId));
    const runRoot = canonical(join(app.runsDir, scratch.runId));
    defer(createdDirs([inbox, runRoot]));
    defer(() => { rmSync(runRoot, { recursive: true, force: true }); rmSync(inbox, { recursive: true, force: true }); });
    mkdirSync(inbox, { recursive: true, mode: 0o700 });
    const scope: CommandSandbox = { profile: agentProfileSchema.parse({ id: "conformance-executor", transport: "acp", command: "/bin/sh" }),
      workspace: { ro: [], rw: [scratch.cwd], privateTmp: scratch.tmp, runDirs: { runDir, artifactDir: inbox } } };
    const profile = ownProfile(app);
    if (profile && app.config.agents.ownSandbox.mode !== "off") {
      const owner = await ownBox(app, profile, scratch, false, []);
      if ("box" in owner) {
        defer(owner.cleanup);
        scope.profile = profile;
        scope.own = owner.box;
        scope.workspace = { ...ownCommandWorkspace(owner.box), privateTmp: scratch.tmp };
      }
    }
    // The executor finds a declared command on the service's PATH.
    const path = process.env.PATH;
    process.env.PATH = bin + ":" + (path ?? "");
    let mounts: Awaited<ReturnType<typeof executorMounts>>;
    try { mounts = await executorMounts(app, OWNER, scope, { command: name, args: [], cwd: scratch.cwd }, command, false, false); }
    finally { if (path === undefined) delete process.env.PATH; else process.env.PATH = path; }
    const view: ConformanceView = { cwd: scratch.cwd, layered: false, gate: false, required: ["run-dir", "artifacts"], tmp: tmpContext(scratch, 1), homeFile: scratch.homeFile,
      state: { dir: rel, file: "login", content: "fixture", other: undeclared }, logins: logins(home), data: dataFiles(app) };
    return { view,
      assessCommands: (names: string[]) => assessExecutorPrograms(commandInventory(app, names), scope.own?.plan.rw ?? [...scope.workspace.rw, runDir, inbox, home], sandboxGateNames(app)),
      async run(ids, ctx) {
        // Only the probe is extra; the real executor builds and launches the namespace.
        mounts.ro.push(conformanceProbePath);
        const child = await launchExecutor(probeContext(app, OWNER), scope, mounts,
          { command: name, cwd: scratch.cwd, args: ["all", JSON.stringify(ids), JSON.stringify(ctx)] }, OWNER, false, new AbortController().signal);
        return collect(child);
      } };
  });
}

async function openBackend(app: App, profile: AgentProfile, scratch: ConformanceScratch, phase: 1 | 2, alternate: boolean): Promise<ConformanceOpened | { skipped: string }> {
  return planResources(async defer => {
    const notes: string[] = [];
    const rw = await ownBox(app, profile, scratch, false, notes);
    if ("skipped" in rw) return rw;
    defer(rw.cleanup);
    const ro = await ownBox(app, profile, scratch, true, notes);
    if ("skipped" in ro) return ro;
    defer(ro.cleanup);
    const resolved = backendProgram(profile);
    const caches = layeredCaches(rw.box);
    const files = resolved && backendFiles(profile, resolved), node = nodeLauncher(profile.command);
    // A different program sharing a login does not inherit the first one's safe self-test command.
    const test = !alternate && (!node || cliScript(profile)) && commandSandboxArgs(profile, backendWriteDirs(rw.box));
    const backendSandbox = test && resolved ? { command: resolved.file, args: [...resolved.prefix, ...test], caches } : undefined;
    const view: ConformanceView = { cwd: scratch.cwd, gate: true, required: ["run-dir", "artifacts"], tmp: tmpContext(scratch, phase), homeFile: scratch.homeFile,
      backendFiles: files, unknownScript: node && profile.args.length > 0 && files?.length === 1 };
    return { view,
      async run(ids, ctx) {
        const out: Verdict[] = [];
        const mounted = ids.filter(id => id === "ro-cwd-mountpoint"), writable = ids.filter(id => id !== "ro-cwd-mountpoint");
        if (writable.length) out.push(...await launchOwn(app, profile, scratch, rw.box, rw.inbox, writable, { ...ctx, layered: false, stateDirs: rw.box.state, backendSandbox }));
        if (mounted.length) out.push(...await launchOwn(app, profile, scratch, ro.box, ro.inbox, mounted, { ...ctx, layered: !!ro.box.workLayer }));
        return out;
      } };
  });
}

export const realConformanceDeps: ConformanceDeps = {
  async open(app, plan, scratch, phase, commands) {
    if (!sandboxSupport().ok) return { skipped: "这台机器不支持沙箱：" + (sandboxSupport().reason ?? "没有 bubblewrap") };
    if (plan === "own-rw") return openOwn(app, false, scratch, phase);
    if (plan === "own-ro") return openOwn(app, true, scratch, phase);
    if (plan === "account") return openAccount(app, scratch, phase);
    if (plan === "executor") return openExecutor(app, scratch);
    if (plan === "lent" || plan === "lent-member") return openLent(app, scratch, plan === "lent-member", commands);
    if (plan === "guest") return openOwn(app, true, scratch, phase, true);
    const entry = backendPlans(app).find(p => p.id === plan);
    return entry ? await openBackend(app, entry.profile, scratch, phase, entry.index > 1) : { skipped: "这个后端在这台机器上没有装" };
  },
};

// ---------------------------------------------------------------- when

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Waits (at most `minutes`) for no run to be running or queued: the matrix takes no slot of its own. */
async function whenIdle(app: App, minutes: number) {
  const end = Date.now() + minutes * 60_000;
  while (Date.now() < end && ((await one<{ n: number }>(app.db, "select count(*) n from runs where status in ('running', 'queued')"))?.n ?? 0) > 0) await sleep(15_000);
}

const scheduled = new WeakMap<App, ReturnType<typeof matrixState>>();
/** After a settings change: runs again where the matrix is scheduled (the running service, not a one-off command or a test). */
export async function refreshConformance(app: App) {
  const state = matrixState(app);
  if (!scheduled.has(app) || scheduled.get(app) === state) return;
  scheduled.set(app, state);
  await runConformance(app);
}
/** A few minutes after startup, when nothing else runs; then again whenever the fingerprint moves. */
export function scheduleConformance(app: App) {
  if (scheduled.has(app)) return;
  scheduled.set(app, matrixState(app));
  const warn = (error: unknown) => console.warn("[omem] 沙箱兼容矩阵没有跑成：" + (error as Error).message);
  const changed = async () => {
    void dbTurn(() => refreshConformance(app)).catch(warn);
    await dbBegun();
  };
  app.events.on("settings.saved", changed).on("sandbox.settings.saved", changed);
  setInterval(() => {
    void import("./sandbox-recovery.ts").then(m => dbAfter(() => m.recheckSandboxes(app))).catch(warn);
  }, 60_000).unref();
  setTimeout(() => { void dbAfter(() => whenIdle(app, 30)).then(() => dbAfter(() => runConformance(app))).catch(warn); }, 3 * 60_000).unref();
  setInterval(() => {
    void dbAfter(() => conformanceFingerprint(app)).then(fingerprint => dbAfter(async () => reusable(await readReport(app), fingerprint) ? undefined : whenIdle(app, 5).then(() => runConformance(app))))
      .catch(warn);
  }, 6 * 3600_000).unref();
}
