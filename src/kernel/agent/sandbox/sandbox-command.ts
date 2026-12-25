import { dbTurn } from "../../../core/db.ts";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { agentToolEnv } from "../../../agents/tool-cli.ts";
import { issueToolToken, revokeToolToken } from "../../../agents/tools.ts";
import { catalogProfile } from "../backends/catalog.ts";
import { commandGateDir } from "../commands/command-gate.ts";
import { sandboxPackageEnv } from "../credentials/downloads.ts";
import { launchRun } from "../egress/egress-run.ts";
import { launch, SandboxStartError } from "../host/spawn.ts";
import { artifactInbox } from "../run/artifacts.ts";
import { backendLogins, ownCommandWorkspace, ownRun } from "../run/own-run.ts";
import { acquireSandboxTmp } from "./sandbox-tmp.ts";
import { publicEnv, type WorkspaceMounts } from "./sandbox.ts";

export type StartedCommand = Omit<ChildProcessWithoutNullStreams, "stdin">;
export type SandboxedCommand = { app: App; runId: string; userId: string; spaceId: string; workspace: WorkspaceMounts };

/** No AI backend: no state of one is mounted and no host is let through for one. Its network is the member's (egressRequested). */
const COMMAND = { ...catalogProfile({ id: "repository-command", name: "仓库命令", command: "sh" }), memberCommand: true };

/**
 * A repository's own command (preparing its dependencies, its checks) for a delegation that stays in the sandbox
 * (identity/permissions.ts delegationInSandbox): omem's sandbox as that person's coding agent gets it (own-run.ts),
 * less what only an agent needs. The data directory is hidden as a whole, every AI login is masked, and the
 * environment starts from the service's without anything private. HOME is the person's own layer, so what a package
 * manager caches there reaches neither the owner nor another member. A protected command still asks the gate, and
 * runs on the person's own login. `started` gets the process as soon as there is one.
 */
export async function startSandboxed(scope: SandboxedCommand, command: string, cwd: string, env: Record<string, string>, signal: AbortSignal, started: (child: StartedCommand) => void) {
  const { app, runId, userId, spaceId } = scope;
  const gate = commandGateDir(app, true), inbox = artifactInbox(app, runId);
  const { box, note } = await ownRun(app, COMMAND, cwd, false, runId, { userId, spaceId, kind: null, workspace: () => scope.workspace,
    inbox, logins: backendLogins(app), env: agentToolEnv(app.home, "", "", gate) });
  if (!box) throw new SandboxStartError(note);
  box.dataView = undefined;
  const base = new URL(app.baseUrl!);
  if (box.isolatedNetwork) base.hostname = "127.0.0.1";
  const tmp = await acquireSandboxTmp(app, runId, userId, false);
  box.plan.privateTmp = tmp.path;
  const token = issueToolToken({ runId, spaceId, spaces: [spaceId], tools: new Set(), actor: "agent", userId, commandHomeUser: userId,
    commandSandbox: { profile: COMMAND, own: box, workspace: { ...ownCommandWorkspace(box), privateTmp: tmp.path } } });
  let open = true;
  const release = () => dbTurn(async () => {
    if (!open) return;
    open = false;
    await revokeToolToken(token);
    tmp.release();
  });
  try {
    const mcp = { url: `${base.origin}/mcp`, baseUrl: base.origin, token, stdio: { command: "", args: [] } };
    await launchRun(COMMAND, { app, ownSandbox: box, runId, signal, mcp }, async (_account, ownSandbox) => {
      const child = launch("sh", ["-c", command], { cwd, stdin: "ignore", ownSandbox, baseEnv: publicEnv(process.env),
        env: { ...agentToolEnv(app.home, base.origin, token, gate), ...await sandboxPackageEnv(app, token, base.origin), GIT_TERMINAL_PROMPT: "0",
          GIT_ASKPASS: join(app.home, "bin", "sandbox", "bin", "git-askpass"), ...env, OMEM_ARTIFACTS: inbox } });
      child.once("close", release);
      child.once("error", release);
      started(child);
      return child;
    });
  } catch (error) { await release(); throw error; }
}
