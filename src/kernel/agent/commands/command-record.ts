import { randomBytes } from "node:crypto";
import { digest, executableName } from "./operation-policy.ts";

/**
 * The last few commands of a run that omem saw end: whose login or sandbox ran them, how they ended and the
 * tail of what they printed. Two sources write here: a credential plugin's commands (credential-outcome.ts,
 * as their outcome is judged) and any other command the command gate's wrapper ran and saw fail
 * (command-trouble.ts `commandFailed`). The agent may say why one failed (report_command_trouble), and the
 * host checks that against these. In memory and bounded: a report is about a command the run has just run,
 * and a restart starts a new run.
 */
export type OutcomeReason = "denied" | "expired" | "unauthenticated" | "failed";
export type ExecutedCommand = {
  /** An opaque reference to this one result in this one run. Never a capability. */
  executionId: string;
  /** Whose login (HOME) ran it. */
  holder: string; command: string; args: string[]; key: string; cwd: string; code: number;
  /** The tail of stdout and stderr together. */
  output: string;
  /** The credential (`<plugin>:<id>`) whose command this is; null for any other command. */
  plugin: string | null;
  /** Ran inside omem's sandbox (the run's own or the command executor). */
  sandbox: boolean;
  /** What the plugin (its outcome hook or declared outcomes) said; unset for a success or a command no plugin owns. */
  reason?: OutcomeReason;
  /** The command exited zero, but the service explicitly reported an unclassified failure. */
  failedEnvelope?: boolean;
  /** The result already rules out taking a login decision from the agent. */
  loginBlocked?: boolean;
  /** A nonzero refusal may still use the existing member-to-owner fallback after its own checks. */
  sharedReadRetry?: boolean;
  /** A service refusal on a dynamic read needs this same plugin to confirm it when reported. */
  dynamicDenial?: { registration: AbortSignal; op: string; resource: string };
  at: number; remind: boolean; onBehalf: boolean; reported?: boolean;
};
const executed = new Map<string, ExecutedCommand[]>();
const EXECUTED_KEEP = 8, EXECUTED_MS = 30 * 60_000, EXECUTED_RUNS = 1000;
/** Characters of output kept per execution (what the wrapper sends is at most COMMAND_OUTPUT_LIMIT). */
const OUTPUT_KEEP = 20_000;
export const baseName = (command: string) => executableName(command.split(/[\\/]/).pop() ?? command);

type Generated = "key" | "at" | "executionId";
export function rememberExecuted(runId: string, e: Omit<ExecutedCommand, Generated>) {
  const entry: ExecutedCommand = { ...e, executionId: randomBytes(8).toString("hex"),
    args: [...e.args], key: digest(e.args), at: Date.now(), output: e.output.slice(-OUTPUT_KEEP) };
  const list = (executed.get(runId) ?? []).filter(x => Date.now() - x.at < EXECUTED_MS);
  executed.delete(runId);
  executed.set(runId, [...list, entry].slice(-EXECUTED_KEEP));
  // Oldest runs first (Map keeps insertion order, and a run moves to the end on each command).
  for (const id of executed.keys()) { if (executed.size <= EXECUTED_RUNS) break; executed.delete(id); }
  return entry;
}
/** What this run recently ran, newest first; only `command` and `args` exactly as run when given. */
export function executedCommands(runId: string, command?: string, args?: string[]) {
  const key = args && digest(args);
  return (executed.get(runId) ?? []).filter(e => Date.now() - e.at < EXECUTED_MS &&
    (command === undefined || baseName(e.command) === baseName(command)) && (key === undefined || e.key === key)).reverse();
}

/** An unregistered command only reports a success if its last failure still needs clearing. */
export function clearFailure(runId: string, command: string, args: string[]) {
  const entries = executed.get(runId);
  if (!entries) return;
  const key = digest(args), program = baseName(command);
  executed.set(runId, entries.filter(e => e.plugin || e.key !== key || baseName(e.command) !== program));
}

/**
 * Explain once per program. For further credential failures give just the reference, so a previous
 * failure (e.g. bad arguments) cannot use up the hint on the call that actually needed it.
 */
const hinted = new Map<string, Set<string>>();
export function failureHint(runId: string, entry: ExecutedCommand) {
  const program = baseName(entry.command);
  const ref = `report_command_trouble（command=${program}，execution_id=${entry.executionId}，不用抄参数）`;
  if (entry.dynamicDenial) return `用 ${ref} 报告 denied，请原插件复核这次查询。`;
  let seen = hinted.get(runId);
  if (seen?.has(program)) return entry.plugin ? `确有登录或权限问题时用 ${ref} 报告。` : undefined;
  if (!seen) {
    hinted.set(runId, seen = new Set());
    for (const id of hinted.keys()) { if (hinted.size <= EXECUTED_RUNS) break; hinted.delete(id); }
  }
  seen.add(program);
  return `这条命令失败了。仅当本次报错明确说明没登录、过期、无权、沙箱阻拦或缺程序时，用 ${ref} 报告。其他失败照常处理。` +
    (entry.plugin ? "" : `这一轮里 ${program} 再失败不再提示。`);
}
