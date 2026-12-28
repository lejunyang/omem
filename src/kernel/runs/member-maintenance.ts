import type { App } from "../../core/app.ts";
import { activeUser, findUser, personalSpaceId } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { ownerAssist } from "../identity/member-assist.ts";
import { can } from "../identity/permissions.ts";
import { isToolOwner } from "../identity/tools.ts";
import { runSpaceLimit, runSubjects, runUser } from "../identity/run-subjects.ts";
import { consumerActive, contextActive } from "../modules/context-state.ts";
import { getRun } from "../agent/runs/read.ts";
import type { RunContext } from "../agent/run/runs.ts";

// A one-off personal run has no scheduler cursor. Only its named hand-in is needed.
const tasks = {
  "work-state": { label: "整理我的工作线", role: "work-state", tool: "propose_lines" },
  "quality-audit": { label: "抽检我的材料分级", role: "wiki-checker", tool: "submit_level_check" },
  "outcome-review": { label: "复核我的回答", role: "outcome-reviewer", tool: "review_reply_outcomes" },
} as const;
export type PersonalTask = keyof typeof tasks;

export async function personalTask(app: App, userId: string, kind: string) {
  if (!Object.hasOwn(tasks, kind) || isToolOwner(userId) || !ownerAssist(app, userId).routine) return null;
  const user = await findUser(app, userId), spaceId = personalSpaceId(userId);
  if (!activeUser(user) || user.kind !== "person" || user.role === "viewer" || user.role === "observer" ||
      !await can(app, userId, "schedules.run") || !await can(app, userId, "settings.assistant.view") ||
      !await can(app, userId, "space.read", spaceId)) return null;
  const allowed = kind === "work-state" ? contextActive("lines") && await can(app, userId, "items.edit", spaceId)
    : kind === "quality-audit" ? contextActive("sources") && app.config.quality.audit.enabled && app.config.quality.audit.levels > 0 &&
      await can(app, userId, "sources.view", spaceId) && await can(app, userId, "memory.write", spaceId)
    : consumerActive("outcome-review") && await can(app, userId, "conversations.view") && await can(app, userId, "runs.operate", spaceId);
  return allowed ? { ...tasks[kind as PersonalTask], kind: kind as PersonalTask, userId, spaceId } : null;
}

/** No borrowed identity, widening to another space, or continuation after a grant was withdrawn. */
export async function requirePersonalTask(app: App, runId: string, kind: PersonalTask) {
  const job = await getRun(app, runId);
  const userId = await runUser(app, runId);
  const target = await personalTask(app, userId, kind);
  const scope = await runSpaceLimit(app, runId), subjects = await runSubjects(app, runId);
  const sources = job.input.accountUses;
  if (!target || job.kind !== kind || job.input.personalTask !== userId || job.input.routine !== true ||
      !["queued", "running"].includes(job.status) || job.spaceId !== target.spaceId ||
      scope?.length !== 1 || scope[0] !== target.spaceId || subjects.identityId !== userId || subjects.beneficiaryId !== userId ||
      !Array.isArray(sources) || !sources.length || !sources.every(s => ownerAssist(app, userId).uses.includes(s)))
    throw new HttpError(403, "这次个人任务的账号、范围或权限已变化");
  return target;
}

export async function runPersonalTask(ctx: RunContext, kind: PersonalTask, task: string) {
  const { loadRole, runRole } = await import("../agent/run/runner.ts");
  const { userId, spaceId, role, tool } = await requirePersonalTask(ctx.app, ctx.run.id, kind);
  const result = await runRole(ctx.app, {
    role, userId, spaceId, spaces: [spaceId], readScope: [spaceId], task, runId: ctx.run.id, signal: ctx.signal,
    reuseSession: false, fullAccess: false, noExtraMcp: true, requiredTools: [tool],
    denyTools: loadRole(role, ctx.app).tools.filter(t => t !== tool),
    onEvent: e => ctx.event(e.type, e),
  });
  await requirePersonalTask(ctx.app, ctx.run.id, kind);
  return result;
}
