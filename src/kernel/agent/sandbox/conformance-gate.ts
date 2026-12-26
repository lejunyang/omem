import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { sha256 } from "../../../core/util.ts";
import { canonical, defaultLoginPaths } from "./own-sandbox.ts";
import { homeStore } from "./sandbox-home.ts";
import type { ConformanceFailure, ConformanceReport } from "./sandbox-conformance.ts";

/**
 * Whether new code may take the running service's place, as far as the sandboxes go: scripts/upgrade.ts runs the
 * conformance matrix from the pulled source, before anything is built. A check that failed in the version in use
 * too does not hold an update back; one that only the new code fails does.
 */

const file = (home: string) => join(home, "service", "sandbox-conformance.json");
type Kept = { failures: Pick<ConformanceFailure, "plan" | "id">[]; commands?: string[]; logins?: string[]; backends?: string[]; lookupOnlyNames?: string[] };
const key = (f: Pick<ConformanceFailure, "plan" | "id">) => `${f.plan}|${f.id}`;

/**
 * The running service's failures, command names and relative paths to mask (never login contents).
 * The gate must not open the live database with newer code, and loads no plugin.
 */
export function keepForGate(home: string, failures: ConformanceFailure[], commands: string[] = [], logins: string[] = [], plans: { id: string }[] = [], lookupOnlyNames: string[] = []) {
  try {
    const backends = plans.filter(p => p.id.startsWith("backend:")).map(p => sha256(p.id));
    mkdirSync(dirname(file(home)), { recursive: true, mode: 0o700 });
    writeFileSync(file(home) + ".new", JSON.stringify({ failures: failures.map(({ plan, id }) => ({ plan, id })), commands, logins, backends, lookupOnlyNames } satisfies Kept), { mode: 0o600 });
    renameSync(file(home) + ".new", file(home));
  } catch (error) { console.warn(`[omem] 兼容检查的结果没有留给下次更新对照：${(error as Error).message}`); }
}

function kept(home: string): Kept | null {
  try {
    const saved = JSON.parse(readFileSync(file(home), "utf8")) as Kept;
    if (!Array.isArray(saved?.failures)) return null;
    // Empty lists are evidence. Missing ones in older snapshots are not.
    for (const field of ["commands", "logins", "backends", "lookupOnlyNames"] as const) {
      if (Array.isArray(saved[field]) && saved[field].every(v => typeof v === "string")) continue;
      if (field === "lookupOnlyNames" && field in saved) delete saved.commands;
      delete saved[field];
    }
    return saved;
  }
  catch { return null; }
}

/** Failures the version in use does not have. A plan that could not run (busy machine, a timeout) says nothing about the code. */
export const newFailures = (failures: ConformanceFailure[], before: Set<string>) => failures.filter(f => f.id !== "plan" && !before.has(key(f)));

export type GateResult = { ok: boolean; lines: string[]; incomplete?: boolean };
type Matrix = (home: string, commands: string[]) => Promise<{ report: ConformanceReport; failures: ConformanceFailure[] }>;

async function trial(home: string, last: Kept, requireAll: boolean, matrix: Matrix | undefined, evaluate: (run: () => ReturnType<Matrix>) => Promise<GateResult>) {
  const parent = dirname(canonical(home));
  const own = mkdtempSync(join(parent, basename(home).startsWith(".") ? ".omem-gate-" : "omem-gate-"));
  try {
    const settings = existsSync(join(home, "config.json")) ? JSON.parse(readFileSync(join(home, "config.json"), "utf8")) : {};
    const agents = requireAll ? { ...settings.agents, ownSandbox: { ...settings.agents?.ownSandbox, mode: "require", includeKinds: [], excludeKinds: [] } } : settings.agents;
    writeFileSync(join(own, "config.json"), JSON.stringify({ agents, security: settings.security }), { mode: 0o600 });
    return await evaluate(() => matrix ? matrix(own, last.commands ?? []) : runMatrix(own, home, last, requireAll));
  } finally {
    rmSync(own, { recursive: true, force: true });
    rmSync(homeStore(own, canonical(homedir()), "owner").root, { recursive: true, force: true });
  }
}

/**
 * Runs the matrix twice at most: what fails once under a machine's load passes the second time. The matrix gets a
 * data directory of its own next to the real one, with the settings the sandboxes depend on.
 */
export async function gateUpgrade(home: string, matrix?: Matrix): Promise<GateResult> {
  const last = kept(home);
  if (!last) return { ok: true, lines: ["这个版本还没有留下兼容检查的结果，这次不比对"] };
  const before = new Set(last.failures.map(key));
  return trial(home, last, false, matrix, async run => {
    let { report, failures } = await run();
    if (!report.available) return { ok: true, lines: [report.reason ?? "这台机器不支持沙箱"] };
    if (newFailures(failures, before).length) ({ report, failures } = await run());
    const added = newFailures(failures, before);
    return added.length
      ? { ok: false, lines: [`新版本有 ${added.length} 项沙箱检查没有通过，现在的版本能通过：`, ...added.map(f => `· ${f.plan} · ${f.name}：${f.reason}`)] }
      : { ok: true, lines: [`${report.plans.flatMap(p => p.checks).filter(c => c.status === "ok").length} 项通过，没有新的失败`] };
  });
}

/** Unlike an upgrade, a dry run needs the whole matrix, including old failures and missing data views. */
export async function assessAll(home: string, matrix?: Matrix): Promise<GateResult> {
  if (!statSync(home, { throwIfNoEntry: false })?.isDirectory()) return { ok: false, lines: ["找不到指定的数据目录，请核对 --home。"] };
  const last = kept(home);
  return trial(home, last ?? { failures: [] }, true, matrix, async run => {
    const { report, failures } = await run();
    if (!report.available) return { ok: false, lines: [report.reason ?? "这台机器不支持沙箱"] };
    const checks = report.plans.flatMap(p => p.checks);
    const unavailable = report.plans.filter(p => p.status === "unavailable");
    const missing = ["own-rw", "own-ro"].filter(id => !report.plans.find(p => p.id === id)?.checks.some(c => c.id === "data-view" && c.status === "ok"));
    const backends = report.plans.filter(p => p.id.startsWith("backend:"));
    const unchecked = backends.filter(p => p.status === "done" && !p.checks.some(c => c.id === "backend-entry" && c.status !== "skipped"));
    const ran = new Set(backends.map(p => sha256(p.id)));
    const absent = last?.backends?.filter(id => !ran.has(id)).length ?? 0;
    const unknown = [!last?.commands && "凭据命令清单", !last?.logins && "登录遮罩清单", !last?.backends && "后端计划清单"].filter(Boolean);
    const unresolved = checks.some(c => c.id === "executor-commands" && (c.status === "skipped" ||
      [c.detail?.different, c.detail?.uncertain].some(names => Array.isArray(names) && names.length)));
    const incomplete = !!(unknown.length || unavailable.length || missing.length || !backends.length || absent || unresolved || unchecked.length);
    const lines = [
      "本人本地运行试验（require，全部类型）。现有设置未改动。",
      `${report.plans.length} 个计划，${checks.filter(c => c.status === "ok").length} 项通过，${failures.length} 项失败，${unavailable.length} 个计划不可用，${checks.filter(c => c.status === "skipped").length} 项跳过。`,
      ...(unknown.length ? [`覆盖不完整，缺少服务留存的${unknown.join("、")}。请在设置里重新检查兼容矩阵后再试。`] : []),
      ...(unresolved ? ["覆盖不完整，执行器有未核实的程序入口，请在实际运行中确认。"] : []),
      ...(!last?.logins ? ["只查命令位置，跳过启动抽查。"] : []),
      ...(!backends.length ? ["没有找到已安装的本地后端。"] : []),
      ...unchecked.map(p => `· ${p.name} 未核实启动程序是否可用。`),
      ...(absent ? [`服务上次检查的 ${absent} 个后端计划本次未覆盖。独立试验不加载插件，请在设置里复查。`] : []),
      ...missing.map(id => `${id} 无法确认资料可读且不能写回。`),
      ...unavailable.map(p => `· ${p.name} 未执行，${p.reason}`),
      ...failures.map(f => `· ${f.plan} · ${f.name}，${f.reason}`),
      ...report.plans.flatMap(p => p.checks.filter(c => c.status === "skipped" || ["declared-commands", "executor-commands"].includes(c.id) && c.status === "ok").map(c => `· ${p.name} · ${c.id}，${c.reason}`)),
      "只检验本机挂载和程序入口。模型会话、真实登录、业务读写和远端运行需另验。",
    ];
    return { ok: !failures.length && !incomplete, incomplete, lines };
  });
}

async function runMatrix(home: string, live: string, { commands, logins, lookupOnlyNames }: Kept, requireAll: boolean) {
  const [{ App }, { loadConfig }, { openDb }, { disableGitFsmonitor }, m] = await Promise.all([
    import("../../../core/app.ts"), import("../../../core/config.ts"), import("../../../core/db.ts"),
    import("../../../core/git.ts"), import("./sandbox-conformance.ts"),
  ]);
  // App.open would honor the service's database environment again when opening the connection.
  // Both the report and the fixture's account data must stay in this temporary directory.
  disableGitFsmonitor();
  const config = loadConfig(home);
  config.database = { backend: "sqlite" };
  const db = openDb(join(home, "omem.db"));
  try {
    const app = new App(home, config, db);
    // The data dir in a plan is the fixture. Keep the real one hidden too. Restore the
    // plugin masks without running plugin code or opening a real account.
    const box = app.config.agents.ownSandbox;
    box.hidden = [...box.hidden, canonical(live)];
    box.loginPaths = [...new Set([...(box.loginPaths ?? defaultLoginPaths), ...(logins ?? []).map(rel => "~/" + rel)])];
    const report = await m.runConformance(app, { force: true, deps: { assessExecutor: requireAll ? commands ?? [] : undefined, async open(a, plan, scratch, phase) {
      const opened = await m.realConformanceDeps.open(a, plan, scratch, phase, commands);
      if (plan === "lent" && "view" in opened) {
        if (!logins) opened.view.lookupOnly = true;
        const current = a.config.security.protectedCommands.map(c => c.name);
        opened.view.lookupOnlyNames = [...new Set([...current, ...(lookupOnlyNames ?? [])])];
      }
      return opened;
    }, notify: () => {} } });
    return { report, failures: m.failuresOf(report) };
  } finally { db.close(); }
}
