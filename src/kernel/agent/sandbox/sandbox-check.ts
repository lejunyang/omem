import { existsSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { allProfiles } from "../../../core/config.ts";
import { one } from "../../../core/db.ts";
import { findSpace, spaceDir } from "../../../core/spaces.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { can, isOwner } from "../../identity/permissions.ts";
import { agentToolEnv, backendEnv } from "../../../agents/tool-cli.ts";
import { accountEntryFor, accountHome, accountRun, localAccount, loggedIn } from "../accounts/state.ts";
import { commandGateDir } from "../commands/command-gate.ts";
import { ownRun, sandboxExecutable } from "../run/own-run.ts";
import { addRunEvent } from "../run/runs.ts";
import { reportTrouble } from "../run/run-trouble.ts";
import { canonical, workspaceMountPlan } from "./mount-plan.ts";
import { applyGrants, type SandboxGrant } from "./sandbox-grants.ts";
import { acquireSandboxTmp } from "./sandbox-tmp.ts";
import { egressRequested, sandboxSupport, type WorkspaceMounts } from "./sandbox.ts";
import { clearSandboxFaults, probeSandbox, type SandboxTarget } from "./sandbox-recovery.ts";

/**
 * Rebuild the requesting account's ordinary space plan from current settings.
 * No tool token, backend login attempt, prompt, hit count or borrowed identity.
 * A real run checks its own plan again, including worktrees and scratch mounts.
 */
export async function checkSandboxTarget(app: App, target: SandboxTarget, runId?: string | null) {
  const { userId, spaceId, profileId } = target;
  const space = await findSpace(app, spaceId);
  const profile = allProfiles(app.config).find(p => p.id === profileId && !p.peer);
  if (!space || !profile || !activeUser(await findUser(app, userId)) || !await can(app, userId, "space.read", spaceId)) return "skipped";
  const owner = await isOwner(app, userId);
  const entry = accountEntryFor(app, profile);
  if (!owner && (!existsSync(accountHome(app, userId)) || (entry ? !await loggedIn(app, userId, entry.id) : app.config.agents.accountIsolation !== "require")))
    return "skipped";
  let tmp: Awaited<ReturnType<typeof acquireSandboxTmp>> | undefined;
  try {
    if (!sandboxSupport().ok) return "skipped";
    const cwd = canonical(space.rootPath ?? spaceDir(app, spaceId));
    // Never turn a worktree or scratch path from an old run into an ordinary writable mount.
    if (target.cwd && cwd !== canonical(target.cwd)) return "skipped";
    const sandbox = owner ? undefined : entry ? await accountRun(app, userId, entry, false) : await localAccount(app, userId, profile.id);
    const env = agentToolEnv(app.home, "", "", commandGateDir(app, true), backendEnv(profile.env));
    const ownSandbox = owner ? (await ownRun(app, profile, cwd, true, null, { userId, spaceId, kind: null, env })).box : undefined;
    if (!sandbox && !ownSandbox) return "skipped";
    if (ownSandbox?.dataView && "load" in ownSandbox.dataView) ownSandbox.dataView = await ownSandbox.dataView.load();
    const grants = sandbox && await applyGrants(app, { userId, spaceId, home: sandbox.home, masked: sandbox.masked });
    tmp = await acquireSandboxTmp(app, null, userId, false);
    const workspace: WorkspaceMounts = ownSandbox?.plan ?? { ...workspaceMountPlan({ ro: [], rw: cwd === "/tmp" ? [] : [cwd] }, grants), grants: grants?.grants };
    workspace.privateTmp = tmp.path;
    if (egressRequested(app.config, sandbox ? { ownAccount: sandbox } : profile, owner))
      (sandbox ?? ownSandbox)!.network = { socket: "/dev/null", secrets: join(app.home, "secrets") };
    await probeSandbox(sandboxExecutable(profile), { sandbox, ownSandbox, env, cwd, workspace });
    if (runId) await addRunEvent(app, runId, "status", { text: "挂载授权变更后，沙箱启动预检通过。", sandboxRecovery: "checked" });
    return "ok";
  } catch (error) {
    if (runId) {
      const text = "挂载授权变更后，沙箱预检未通过。下轮会检查能否去掉附加挂载。请在设置 → 安全 → 运行的沙箱检查授权。" + (error as Error).message.slice(0, 220);
      await addRunEvent(app, runId, "status", { text, sandboxRecovery: "failed" });
      await reportTrouble(app, runId, { area: "sandbox-check", signature: "sandbox-check:" + profileId, line: text });
    }
    return "failed";
  } finally { tmp?.release(); }
}

export async function checkGrantChange(app: App, grant: Pick<SandboxGrant, "askId" | "runId">) {
  if (!grant.askId) return "skipped";
  const row = await one<{ context: string; profile_id: string | null }>(app.db,
    "select a.context, r.profile_id from asks a left join runs r on r.id = a.run_id where a.id = ?", grant.askId);
  if (!row?.context) return "skipped";
  const { subject, spaceId, profileId = row.profile_id } = JSON.parse(row.context);
  if (!subject || !spaceId || !profileId) return "skipped";
  const target = { userId: subject, spaceId, profileId };
  clearSandboxFaults(app, target);
  return checkSandboxTarget(app, target, grant.runId);
}
