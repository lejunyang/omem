import { dbTurn } from "../../../core/db.ts";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { withAgentPath } from "../../../core/tools.ts";
import { agentToolEnv } from "../../../agents/tool-cli.ts";
import { issueToolToken, revokeToolToken } from "../../../agents/tools.ts";
import { catalogProfile } from "../backends/catalog.ts";
import { commandGateDir } from "../commands/command-gate.ts";
import { hostProgram } from "../commands/program-path.ts";
import { sandboxPackageEnv } from "../credentials/downloads.ts";
import { launchRun } from "../egress/egress-run.ts";
import { launch, SandboxStartError, stop } from "../host/spawn.ts";
import { artifactInbox } from "../run/artifacts.ts";
import { ownCommandWorkspace, ownRun } from "../run/own-run.ts";
import { acquireSandboxTmp } from "./sandbox-tmp.ts";
import { defaultLoginPaths, normalizeSandbox, type OwnSandbox } from "./own-sandbox.ts";
import { egressRequested, publicEnv, type WorkspaceMounts } from "./sandbox.ts";

export type StartedCommand = Omit<ChildProcessWithoutNullStreams, "stdin">;
export type SandboxedCommand = { app: App; runId: string; userId: string; member: boolean; spaceId: string; workspace: WorkspaceMounts };

/** No AI backend. The egress rule belongs to the person running this script. */
const COMMAND = catalogProfile({ id: "repository-command", name: "仓库命令", command: "sh" });

type CommandScope = Pick<SandboxedCommand, "app" | "runId" | "userId" | "spaceId">;

async function commandAccess(scope: CommandScope, profile: AgentProfile, box: OwnSandbox, kind: "repository" | "script", observationOnly = false) {
  const { app, runId, userId, spaceId } = scope;
  const tmp = await acquireSandboxTmp(app, kind === "script" ? null : runId, userId, false);
  box.plan.privateTmp = tmp.path;
  const token = issueToolToken({ runId, spaceId, spaces: kind === "script" ? [] : [spaceId], tools: new Set(), actor: "agent", userId, commandHomeUser: userId, observationOnly,
    commandSandbox: { profile, own: box, workspace: { ...ownCommandWorkspace(box), privateTmp: tmp.path } } });
  let open = true;
  const release = () => dbTurn(async () => {
    if (!open) return;
    open = false;
    try { await revokeToolToken(token); }
    finally { tmp.release(); }
  });
  return { token, release };
}

/** A saved script has one empty workspace, no login state, no grants, and no persistent HOME or /tmp. */
export async function runSandboxedScript<T>(scope: CommandScope, script: {
  observationOnly?: boolean; command: string; file: string; cwd: string; env: NodeJS.ProcessEnv; inputs: Record<string, string>; signal?: AbortSignal;
}, collect: (child: ChildProcessWithoutNullStreams, cancel: () => void) => Promise<T>) {
  const { app, runId, userId, spaceId } = scope;
  const { command, file, cwd, env, signal } = script;
  const profile = catalogProfile({ id: "rule-script", name: "脚本", command });
  const guarded = commandGateDir(app, true)!;
  // A minimal root needs the interpreter and its libraries. Starting a shared shim by
  // real path loses the interpreter name. An explicitly guarded name still goes to the gate.
  const runtime = (script.observationOnly || egressRequested(app.config, profile, true)) &&
    !isAbsolute(command) && !existsSync(join(guarded, command))
    ? hostProgram(command, { path: withAgentPath(env).PATH, writable: [cwd], keepOut: [app.home] }) : undefined;
  if (runtime) profile.command = runtime.real;
  // This is the isolated single-command plan with an empty login declaration. The real run
  // identifies the gate request only: its scratch, artifacts and AI login are not script inputs.
  const { box, note } = await ownRun(app, profile, cwd, false, null, { userId, spaceId, kind: null, credentialState: { state: [] },
    observationOnly: script.observationOnly, scriptRoots: runtime?.roots });
  if (!box) throw new SandboxStartError(note);
  // A custom login list can relax masking for the owner's Agent. It does not grant that login to a script.
  if (app.config.agents.ownSandbox.loginPaths) {
    const standard = normalizeSandbox({ mode: "require", writable: [], hidden: defaultLoginPaths }, box.home, box.data).hidden;
    box.plan.masked = box.masked = [...new Set([...(box.masked ?? []), ...standard])];
  }
  box.guarded = guarded;
  const base = app.baseUrl ? new URL(app.baseUrl) : undefined;
  if (base && box.isolatedNetwork) base.hostname = "127.0.0.1";
  const { token, release } = await commandAccess(scope, profile, box, "script", script.observationOnly);
  try {
    const mcp = base && { url: `${base.origin}/mcp`, baseUrl: base.origin, token, stdio: { command: "", args: [] } };
    const child = await launchRun(profile, { app, ownSandbox: box, runId, signal, mcp, observationOnly: script.observationOnly }, (_account, ownSandbox) => {
      if (!ownSandbox) throw new SandboxStartError("脚本没有可用的沙箱");
      signal?.throwIfAborted();
      return launch(profile.command, [file], { cwd, ownSandbox, directOnly: true, baseEnv: env, scriptInputs: { ...script.inputs, OMEM_WORKDIR: cwd },
        env: base && { OMEM_URL: base.origin, OMEM_TOKEN: token } });
    });
    return await collect(child, () => stop(child, "immediate"));
  } finally { await release(); }
}

/**
 * A repository's own command (preparing its dependencies, its checks) for an isolated delegation
 * or an owner requiring sandboxed coding: omem's sandbox as that person's coding agent gets it (own-run.ts),
 * less what only an agent needs. The data directory is hidden as a whole, every AI login is masked, and the
 * environment starts from the service's without anything private. HOME is the delegation's own layer, so what a package
 * manager caches there reaches neither the owner nor another member. A protected command still asks the gate, and
 * runs on the person's own login. `started` gets the process as soon as there is one.
 */
export async function startSandboxed(scope: SandboxedCommand, command: string, cwd: string, env: Record<string, string>, signal: AbortSignal, started: (child: StartedCommand) => void) {
  const { app, runId, userId, spaceId } = scope;
  const profile = scope.member ? { ...COMMAND, memberCommand: true } : COMMAND;
  const gate = commandGateDir(app, true), inbox = artifactInbox(app, runId);
  const tools = scope.workspace.toolBin ? { PATH: [scope.workspace.toolBin, process.env.PATH].filter(Boolean).join(delimiter) } : undefined;
  const { box, note } = await ownRun(app, profile, cwd, false, runId, { userId, spaceId, kind: null, workspace: () => scope.workspace,
    inbox, repositoryCommand: true, env: agentToolEnv(app.home, "", "", gate, tools) });
  if (!box) throw new SandboxStartError(note);
  const base = new URL(app.baseUrl!);
  if (box.isolatedNetwork) base.hostname = "127.0.0.1";
  const { token, release } = await commandAccess(scope, profile, box, "repository");
  try {
    const mcp = { url: `${base.origin}/mcp`, baseUrl: base.origin, token, stdio: { command: "", args: [] } };
    await launchRun(profile, { app, ownSandbox: box, runId, signal, mcp }, async (_account, ownSandbox) => {
      const packages = await sandboxPackageEnv(app, token, base.origin);
      signal.throwIfAborted();
      const child = launch("sh", ["-c", command], { cwd, stdin: "ignore", ownSandbox, baseEnv: publicEnv(process.env),
        env: { ...agentToolEnv(app.home, base.origin, token, gate, tools), ...packages, GIT_TERMINAL_PROMPT: "0",
          GIT_ASKPASS: join(app.home, "bin", "sandbox", "bin", "git-askpass"), ...env, OMEM_ARTIFACTS: inbox } });
      child.once("close", release);
      child.once("error", release);
      started(child);
      return child;
    });
  } catch (error) { await release(); throw error; }
}
