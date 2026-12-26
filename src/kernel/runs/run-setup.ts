import { seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { incidentVisibility, recordIncident } from "../base/diagnostics/incidents.ts";
import { hostAccount } from "../identity/space-jobs.ts";

/**
 * Runs that failed before their agent started, for a reason in omem's own setup: a role that must hold a
 * tool the run was not given, a kind of task no configured AI may take. Retrying does not help and the
 * agent never ran to say so; the run just shows as failed among hundreds (a batch kind failed every time
 * for days so). Each is kept as an incident, and judged with the service state every minute
 * (core/health.ts): the owner is told once, and again when it is still happening the next day.
 */
export type SetupFault = "missing-tools" | "no-backend" | "sandbox";

export class RunSetupError extends Error {
  fault: SetupFault;
  constructor(fault: SetupFault, message: string) {
    super(message);
    this.name = "RunSetupError";
    this.fault = fault;
  }
}

const CODES: Record<SetupFault, string> = { "missing-tools": "setup-missing-tools", "no-backend": "setup-no-backend", sandbox: "setup-sandbox" };
/** A missing tool is certain to repeat; no AI able to take a run may be a passing state, so it has to recur. */
export const NO_BACKEND_BAD = 3;
const DAY = 86400_000;

/** The separator of the fingerprint's parts: unit separator, which role and kind names never contain (a NUL cannot be stored in PostgreSQL text). */
const FAULT_PART = "\u001f";

/** Keep the fault and hand the error back, to throw. The same role, kind of run and reason are one fault. */
export async function runSetupFault(app: App, fault: SetupFault, message: string, at: { runId?: string | null; role: string; kind: string }): Promise<RunSetupError> {
  const signature = message.replace(/\b[a-z]{1,4}0[0-9a-z]{12,}\b/g, "<id>").replace(/\d+/g, "#").slice(0, 200);
  await recordIncident(app, { area: "run", code: CODES[fault], severity: "error", message, runId: at.runId ?? null,
    fingerprint: `${at.role}${FAULT_PART}${at.kind}${FAULT_PART}${signature}`, detail: { role: at.role, kind: at.kind } });
  return new RunSetupError(fault, message);
}

export type SetupFaultGroup = { fault: SetupFault; role: string; kind: string; message: string; n: number; last: string; runId: string | null; title: string | null };

/** The last day's faults, the same ones together, the latest first. */
export async function recentSetupFaults(app: App, now = Date.now()): Promise<SetupFaultGroup[]> {
  const scope = await incidentVisibility(app, (await hostAccount(app)).userId);
  const rows = await all<{ code: string; fingerprint: string; message: string; detail: string | null; n: number; last: string; run_id: string | null }>(app.db,
    `select code, fingerprint, max(message) message, max(detail) detail, sum(count) n, max(last_at) last, max(run_id) run_id
     from incidents where area = 'run' and code in ('setup-missing-tools', 'setup-no-backend', 'setup-sandbox') and last_at >= ? and ${scope.sql}
     group by code, fingerprint order by max(last_at) desc`, new Date(now - DAY).toISOString(), ...scope.params);
  return seqMap(rows, async (r) => {
    const detail = JSON.parse(r.detail ?? "{}") as { role?: string; kind?: string };
    return {
      fault: r.code === CODES.sandbox ? "sandbox" as const : r.code === CODES["missing-tools"] ? "missing-tools" as const : "no-backend" as const,
      role: detail.role ?? "", kind: detail.kind ?? "", message: r.message, n: r.n, last: r.last, runId: r.run_id,
      title: r.run_id ? (await one<{ title: string | null }>(app.db, "select title from runs where id = ?", r.run_id))?.title ?? null : null,
    };
  });
}

export function setupFaultIsBad(g: SetupFaultGroup) {
  return g.fault !== "no-backend" || g.n >= NO_BACKEND_BAD;
}

/** What the owner reads: which task, how often, what it said and whose problem it is. */
export function setupFaultLines(groups: SetupFaultGroup[]): string[] {
  const bad = groups.filter(setupFaultIsBad);
  return [
    ...bad.slice(0, 3).map((g) => `${g.title ? `「${g.title}」` : g.kind || "运行"}${g.role ? `（角色 ${g.role}）` : ""}最近一天有 ${g.n} 次还没开始就失败：${g.message.slice(0, 200)}`),
    bad.length > 3 ? `另有 ${bad.length - 3} 类。` : "",
    bad.some((g) => g.fault === "missing-tools") ? "缺少必需工具是 omem 自己的配置或代码问题：这类任务每次都会这样失败，重试没有用，要改角色的工具清单或代码。" : "",
    bad.some((g) => g.fault === "sandbox") ? "沙箱没有启动。请检查工作目录、挂载和本机隔离能力。相同配置连续预检失败后会自动复查，也可到设置 → 安全 → 运行的沙箱重新检测。" : "",
    bad.some((g) => g.fault === "no-backend") ? "没有能接的 AI：给这个角色换一个能用的 AI，或在 Agent 页放宽这类任务的 AI 规则。" : "",
  ].filter(Boolean);
}
