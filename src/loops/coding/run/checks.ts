import { spawn } from "node:child_process";
import { killPid } from "../../../kernel/base/procs.ts";
import type { App } from "../../../core/app.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { all } from "../../../core/db.ts";
import { git } from "../../../core/git.ts";
import { stripAnsi } from "../../../core/util.ts";
import { addRunEvent, getRun, runUser, type Run } from "../../../kernel/agent/run/runs.ts";
import type { WorktreeRef } from "../branch/worktree-index.ts";
import { workDirOf } from "../branch/workspaces.ts";
import { changeBase } from "../branch/code-branch.ts";

export function shell(command: string, cwd: string, signal: AbortSignal, timeoutMs = 20 * 60_000, env: Record<string, string> = {}): Promise<{ code: number; output: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    // Verbatim on Windows, as Node's own `shell: true`: quotes inside the command reach cmd unescaped.
    const child = spawn(isWin ? (process.env.ComSpec ?? "cmd.exe") : "sh", isWin ? ["/d", "/s", "/c", `"${command}"`] : ["-c", command], { cwd, windowsHide: true, windowsVerbatimArguments: isWin, detached: !isWin, env: { ...process.env, CI: "1", ...env } });
    let output = "";
    const add = (d: Buffer) => {
      output = (output + d.toString()).slice(-20000);
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    let timedOut = false;
    const abort = () => {
      if (!child.pid) return;
      if (isWin) killPid(child.pid);
      else try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    };
    const timer = setTimeout(() => { timedOut = true; abort(); }, timeoutMs);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    child.on("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      resolve({ code: timedOut ? -1 : code ?? -1, output: stripAnsi(output) + (timedOut ? "\n命令超时" : ""), ms: Date.now() - started });
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      resolve({ code: -1, output: String(e), ms: Date.now() - started });
    });
  });
}
/**
 * The project's checks, run by the host in the worktree after a coding round: the evidence the
 * reviewers judge instead of running the suite again. `commit`: what they ran on (the round's last
 * commit; absent for a delegation that does not commit). `base`: where the change starts (OMEM_BASE).
 */
export type Check = { command: string; code: number; output: string; ms: number; commit?: string; base?: string; at?: string };

/** Attribute service-side commands before launch, including a failed or interrupted invocation. */
export function recordHostCommand(app: App, run: Run, space: string, operation: "setup" | "check", helperRunId?: string) {
  const userId = runUser(app, run.id);
  const workId = String(run.input.continueFrom ?? run.id);
  const runId = helperRunId ?? run.id;
  const detail = { executor: "host", userId, workId, runId, ...(helperRunId && { roundId: run.id }), space, operation };
  audit(app, "host", `code.${operation}`, runId, detail);
  addRunEvent(app, runId, "status", { ...detail, text: `宿主为 ${userId} 的交办 ${workId} 在 ${space} ${operation === "setup" ? "准备依赖" : "执行仓库检查"}` });
  return userId;
}

/** One execution path for repository checks and improvement measurements, including command rules. */
export async function repositoryCommand(app: App, run: Run, wt: WorktreeRef, command: string, signal: AbortSignal, timeoutMs?: number): Promise<Check> {
  const base = wt.commits ? changeBase(wt.path, wt) : git(wt.path, ["rev-parse", "HEAD"]).stdout.trim();
  const { artifactInbox, collectInbox, takenText } = await import("../../../kernel/agent/run/artifacts.ts");
  const { commandGateDir, withGatePath } = await import("../../../kernel/agent/commands/command-gate.ts");
  const { issueToolToken, revokeToolToken } = await import("../../../agents/tools.ts");
  const userId = recordHostCommand(app, run, wt.space, "check");
  const gate = commandGateDir(app);
  const token = gate ? issueToolToken({ runId: run.id, spaceId: wt.space, spaces: [wt.space], tools: new Set(), actor: "agent", userId }) : null;
  const env = withGatePath({ ...process.env, ...(base ? { OMEM_BASE: base } : {}), OMEM_ARTIFACTS: artifactInbox(app, run.id), ...(token ? { OMEM_URL: app.baseUrl, OMEM_TOKEN: token } : {}) }, gate);
  try {
    const result = await shell(command, workDirOf(wt), signal, timeoutMs, Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined)));
    const taken = await collectInbox(app, run.id, { source: "check", by: "host", caption: `检查：${command}` });
    if (taken.made.length || taken.skipped.length) addRunEvent(app, run.id, "status", { text: takenText(taken) });
    return { command, ...result, output: result.output.slice(-8000), ...(base ? { base } : {}), commit: git(wt.path, ["rev-parse", "HEAD"]).stdout.trim(), at: new Date().toISOString() };
  } finally {
    if (token) revokeToolToken(token);
  }
}

/** The host's last check of a repository in a delegation (any round), newest first. */
export function latestCheck(app: App, rootId: string, space: string): Check | null {
  const rows = all<{ id: string }>(app.db, "select id from runs where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?) order by created_at desc limit 30", rootId, rootId);
  for (const { id } of rows) {
    const out = getRun(app, id).output as { repos?: { space: string; check: Check | null }[]; improveChecks?: { space: string; check: Check }[] };
    const improved = out.improveChecks?.filter((c) => c.space === space).at(-1)?.check;
    if (improved) return improved;
    const c = out.repos?.find((r) => r.space === space)?.check;
    if (c) return c;
  }
  return null;
}
