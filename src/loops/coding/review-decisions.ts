import type { Ask } from "../../kernel/asks/asks.ts";
import { getRun, runUser, type Run } from "../../kernel/agent/run/runs.ts";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { decisionMakers } from "../../kernel/identity/decisions.ts";
import { extensions } from "../../kernel/modules/extension-points.ts";

/** A later round uses the first round's host marker and the same guard as the coder.
 * A module permission on one repository cannot authorize a second repository or another caller. */
async function limitedScope(app: App, code: Run, ownerId: string) {
  const root = typeof code.input.continueFrom === "string" ? await getRun(app, code.input.continueFrom) : code;
  const guards = extensions("codeTurnGuards").filter(g => g.decisionScope && root.input[g.inputKey]);
  if (!guards.length) return undefined;
  const guard = guards[0];
  const limit = guard.decisionScope?.(root.input[guard.inputKey], ownerId);
  if (guards.length !== 1 || !limit || root.kind !== "code" || await runUser(app, root.id) !== ownerId ||
    [root, code].some(r => !Array.isArray(r.input.repos) || r.input.repos.length !== 1 || r.input.repos[0] !== limit.repo))
    throw new HttpError(403, "这次交办的发起人或仓库与最初的授权不符");
  return limit;
}

/** The same person and repositories must be eligible both at delivery and when the user answers. */
export async function reviewAddress(app: App, code: Run) {
  const ownerId = await runUser(app, code.id);
  const spaces = [code.spaceId, ...[code.input.repos, code.input.readSpaces].flatMap(ids => Array.isArray(ids) ? ids : [])]
    .filter((s): s is string => typeof s === "string");
  const repos = Array.isArray(code.input.repos) && code.input.repos.length ? code.input.repos as string[] : [code.spaceId!];
  const limited = await limitedScope(app, code, ownerId);
  return { runId: code.id, decision: { action: "code.delegate" as const, ownerId, spaces: [...new Set(spaces)], repos: [...new Set(repos)], ...(limited && { limited }) } };
}

export async function requireCodeUser(app: App, code: Run, participant?: string) {
  const { decision } = await reviewAddress(app, code);
  const { ownerId } = decision;
  if (code.kind !== "code" || (participant !== undefined && participant !== ownerId) || !(await decisionMakers(app, decision)).includes(ownerId))
    throw new HttpError(403, "只有仍能访问交办范围、拥有编码权限的发起人可以决定");
  return ownerId;
}

/** Old cards may have been sent to the instance owner. Their address alone is never authority. */
export function reviewAnswerGuard(supervisorFor: (app: App, id: string) => { id: string; userId: string } | null | Promise<{ id: string; userId: string } | null>) {
  return async (app: App, ask: Ask, context: Record<string, unknown>, by: string) => {
    if (!ask.runId || context.codeRunId !== ask.runId) throw new HttpError(403, "确认卡与交办不匹配");
    const code = await getRun(app, ask.runId);
    await requireCodeUser(app, code, ask.userId);
    if (by === "supervisor" && ask.handler === "review-escalation" && context.supervisorTaskId) {
      const task = await supervisorFor(app, code.id);
      if (task && task.id === context.supervisorTaskId && task.userId === ask.userId) return;
    }
    if (by !== ask.userId) throw new HttpError(403, "只有发起这次交办的用户可以回答");
  };
}
