import type { Ask } from "../../agents/asks.ts";
import { getRun, runUser, type Run } from "../../agents/runs.ts";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { decisionMakers } from "../../kernel/identity/decisions.ts";

/** Check the original assignment and the current grants, including every repository in a joint review. */
export function requireCodeUser(app: App, code: Run, participant?: string) {
  const ownerId = runUser(app, code.id);
  const spaces = [code.spaceId, ...[code.input.repos, code.input.readSpaces].flatMap(ids => Array.isArray(ids) ? ids : [])]
    .filter((s): s is string => typeof s === "string");
  if (code.kind !== "code" || (participant !== undefined && participant !== ownerId) ||
    !decisionMakers(app, { action: "code.delegate", ownerId, spaces: [...new Set(spaces)] }).includes(ownerId))
    throw new HttpError(403, "只有仍能访问交办范围、拥有编码权限的发起人可以决定");
  return ownerId;
}

/** Old cards may have been sent to the instance owner. Their address alone is never authority. */
export function reviewAnswerGuard(supervisorFor: (app: App, id: string) => { id: string; userId: string } | null) {
  return (app: App, ask: Ask, context: Record<string, unknown>, by: string) => {
    if (!ask.runId || context.codeRunId !== ask.runId) throw new HttpError(403, "确认卡与交办不匹配");
    const code = getRun(app, ask.runId);
    requireCodeUser(app, code, ask.userId);
    if (by === "supervisor" && ask.handler === "review-escalation" && context.supervisorTaskId) {
      const task = supervisorFor(app, code.id);
      if (task && task.id === context.supervisorTaskId && task.userId === ask.userId) return;
    }
    if (by !== ask.userId) throw new HttpError(403, "只有发起这次交办的用户可以回答");
  };
}
