import type { AgentProfile } from "../../../core/config.ts";
import { requirePluginBackend } from "../backends/catalog.ts";
import { launch, stop } from "../host/spawn.ts";
import { accountOf } from "../sandbox/sandbox.ts";
import { keyEnv } from "../ai/ai-keys.ts";
import type { AgentRequest } from "../types.ts";

export type SessionScope = Pick<AgentRequest, "app" | "workspace" | "ownSandbox" | "runId">;

/** A second process for this session needs its sandbox but no turn token or hosted Agent. */
export async function launchSessionCommand(profile: AgentProfile, args: string[], cwd: string, env: NodeJS.ProcessEnv,
  signal?: AbortSignal, scope?: SessionScope) {
  if (!scope?.ownSandbox && !(scope?.app && accountOf(profile))) return launch(profile.command, args, { cwd, env, sandbox: accountOf(profile) });
  const { app, runId, ownSandbox, workspace } = scope;
  const { launchRun } = await import("../egress/egress-run.ts");
  return launchRun(profile, { app, runId, cwd, ownSandbox, workspace, signal }, (sandbox, box) => {
    signal?.throwIfAborted();
    const { OMEM_TOKEN: _token, ...sessionEnv } = env;
    return launch(profile.command, args, { cwd, env: sessionEnv, sandbox, ownSandbox: box, workspace });
  });
}

/**
 * What an archive command says when the session has nothing left to archive: already archived (a retry
 * after a timed-out attempt that went through) or never saved (no turn ran). Codex-family CLIs say
 * "no rollout found for thread id …". The session is gone either way, so the cleanup is done.
 */
const ALREADY_GONE = /no rollout found|session not found|no such session/i;
/** Under load the CLI can take several seconds to start; a timed-out attempt may still have archived. */
const ARCHIVE_TIMEOUT_MS = 30_000;

/** Catalog/config capability, never a provider-name branch or shell command. */
export async function archiveSession(profile: AgentProfile, sessionId: string, cwd: string, env?: Record<string, string>, signal?: AbortSignal, scope?: SessionScope): Promise<void> {
  if (signal?.aborted) throw new Error("CANCELLED");
  if (!profile.archiveArgs?.length) throw new Error("未配置会话归档命令");
  if (!sessionId || sessionId.startsWith("-") || sessionId.includes("\0")) throw new Error("无法归档：无效的会话标识");
  requirePluginBackend(profile);
  const child = await launchSessionCommand(profile, [...profile.archiveArgs, sessionId], cwd, { ...profile.env, ...keyEnv(profile), ...env }, signal, scope);
  const onAbort = () => stop(child);
  signal?.addEventListener("abort", onAbort, { once: true });
  child.stdin.end();
  // Read the output only to recognise an already-gone session; never copy it (configuration, paths) into run logs.
  let out = "";
  const keep = (d: Buffer) => { out = (out + d.toString()).slice(-4000); };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { stop(child); reject(new Error("会话归档超时")); }, ARCHIVE_TIMEOUT_MS);
    child.once("error", (e) => { clearTimeout(timer); reject(e); });
    child.once("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) reject(new Error("CANCELLED"));
      else if (code === 0 || ALREADY_GONE.test(out)) resolve();
      else reject(new Error(`会话归档命令退出码 ${code}`));
    });
  });
}
