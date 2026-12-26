import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { canonical } from "./own-sandbox.ts";
import { homeStore } from "./sandbox-home.ts";
import type { ConformanceFailure, ConformanceReport } from "./sandbox-conformance.ts";

/**
 * Whether new code may take the running service's place, as far as the sandboxes go: scripts/upgrade.ts runs the
 * conformance matrix from the pulled source, before anything is built. A check that failed in the version in use
 * too does not hold an update back; one that only the new code fails does.
 */

const file = (home: string) => join(home, "service", "sandbox-conformance.json");
type Kept = { failures: Pick<ConformanceFailure, "plan" | "id">[]; commands: string[] };
const key = (f: Pick<ConformanceFailure, "plan" | "id">) => `${f.plan}|${f.id}`;

/**
 * The running service's failures and the names of the commands its plugins declare, beside its database: the gate
 * must not open that database with newer code, and loads no plugin.
 */
export function keepForGate(home: string, failures: ConformanceFailure[], commands: string[] = []) {
  try {
    mkdirSync(dirname(file(home)), { recursive: true, mode: 0o700 });
    writeFileSync(file(home) + ".new", JSON.stringify({ failures: failures.map(({ plan, id }) => ({ plan, id })), commands } satisfies Kept), { mode: 0o600 });
    renameSync(file(home) + ".new", file(home));
  } catch (error) { console.warn(`[omem] 兼容检查的结果没有留给下次更新对照：${(error as Error).message}`); }
}

function kept(home: string): Kept | null {
  try { return JSON.parse(readFileSync(file(home), "utf8")) as Kept; }
  catch { return null; }
}

/** Failures the version in use does not have. A plan that could not run (busy machine, a timeout) says nothing about the code. */
export const newFailures = (failures: ConformanceFailure[], before: Set<string>) => failures.filter(f => f.id !== "plan" && !before.has(key(f)));

export type GateResult = { ok: boolean; lines: string[] };

/**
 * Runs the matrix twice at most: what fails once under a machine's load passes the second time. The matrix gets a
 * data directory of its own next to the real one, with the settings the sandboxes depend on.
 */
export async function gateUpgrade(home: string, matrix?: (home: string, commands: string[]) => Promise<{ report: ConformanceReport; failures: ConformanceFailure[] }>): Promise<GateResult> {
  const last = kept(home);
  if (!last) return { ok: true, lines: ["这个版本还没有留下兼容检查的结果，这次不比对"] };
  const before = new Set(last.failures.map(key));
  const parent = dirname(canonical(home));
  const own = mkdtempSync(join(parent, basename(home).startsWith(".") ? ".omem-gate-" : "omem-gate-"));
  try {
    const settings = existsSync(join(home, "config.json")) ? JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Record<string, unknown> : {};
    writeFileSync(join(own, "config.json"), JSON.stringify({ agents: settings.agents, security: settings.security }), { mode: 0o600 });
    const run = matrix ?? runMatrix;
    let { report, failures } = await run(own, last.commands);
    if (!report.available) return { ok: true, lines: [report.reason ?? "这台机器不支持沙箱"] };
    if (newFailures(failures, before).length) ({ report, failures } = await run(own, last.commands));
    const added = newFailures(failures, before);
    return added.length
      ? { ok: false, lines: [`新版本有 ${added.length} 项沙箱检查没有通过，现在的版本能通过：`, ...added.map(f => `· ${f.plan} · ${f.name}：${f.reason}`)] }
      : { ok: true, lines: [`${report.plans.flatMap(p => p.checks).filter(c => c.status === "ok").length} 项通过，没有新的失败`] };
  } finally {
    rmSync(own, { recursive: true, force: true });
    rmSync(homeStore(own, canonical(homedir()), "owner").root, { recursive: true, force: true });
  }
}

async function runMatrix(home: string, commands: string[]) {
  const [{ App }, m] = await Promise.all([import("../../../core/app.ts"), import("./sandbox-conformance.ts")]);
  const app = await App.open(home);
  try {
    const report = await m.runConformance(app, { force: true, deps: { open: (a, plan, scratch, phase) => m.realConformanceDeps.open(a, plan, scratch, phase, commands), notify: () => {} } });
    return { report, failures: m.failuresOf(report) };
  } finally { app.db.close(); }
}
