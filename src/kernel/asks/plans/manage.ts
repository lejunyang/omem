import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { isOwner } from "../../identity/permissions.ts";
import { effectiveDecisionPlan, patchSchema, planSource, preparePlanChange, revertPlanLayer, writePlanLayer, type Target } from "./layers.ts";
import { replayDecisionPlan } from "./replay.ts";

const text = z.string().trim().min(1);
export const planQuery = z.strictObject({ task: text, chat: text.optional() });
const scope = z.enum(["mine", "global", "chat"]);
export const planEdit = planQuery.extend({ scope, ...patchSchema.shape });
export const proposePlan = planEdit.extend({ scope: z.enum(["global", "chat"]), reason: text });
export const savePlan = planEdit.extend({ reason: text, revert: z.boolean().optional() });

type Caller = { app: App; userId: string; spaces: string[] | null };

export function planEditor(app: App, userId: string) {
  const user = findUser(app, userId);
  return activeUser(user) && user.kind === "person" && user.role !== "viewer" && user.role !== "observer";
}

export function readDecisionPlan({ app, userId, spaces }: Caller, { task, chat }: z.infer<typeof planQuery>) {
  const source = planSource(task);
  if (source.globalOnly && !isOwner(app, userId)) throw new HttpError(403, `只有本人可以查看${source.label}的全局方案`);
  const chatId = chat && source.resolveChat(app, chat, userId, spaces);
  return { chatId, view: effectiveDecisionPlan(app, source.plan(app), userId, chatId) };
}

function targetFor({ app, userId, spaces }: Caller, { task, chat, scope }: z.infer<typeof planEdit>): Target {
  if (!planEditor(app, userId)) throw new HttpError(403, "只有本人和成员可以改判断方案");
  if (!isOwner(app, userId)) {
    const source = planSource(task);
    if (source.globalOnly) throw new HttpError(403, `${source.label}只供本人设置全局方案，成员不能修改`);
    if (scope !== "mine") throw new HttpError(403, "成员只能改自己的判断方案（scope=mine）");
    return { task, scope: "member", scope_id: userId };
  }
  if (scope !== "chat") return { task, scope: "global", scope_id: "" };
  if (!chat) throw new HttpError(400, "请指定会话 id 或材料 id");
  return { task, scope: "chat", scope_id: planSource(task).resolveChat(app, chat, userId, spaces) };
}

export async function previewDecisionPlan(caller: Caller, args: z.infer<typeof planEdit>, days?: number) {
  const target = targetFor(caller, args);
  const { task, scope, chat, ...patch } = args;
  const { plan, chatPlans } = preparePlanChange(caller.app, { ...target, patch }, caller.spaces);
  return replayDecisionPlan(caller.app, task, plan, {
    days, userId: caller.userId, chatId: scope === "chat" ? target.scope_id : undefined, enable: patch.enable, chatPlans,
  });
}

export async function saveDecisionPlan(caller: Caller, args: z.infer<typeof savePlan>, by: "user" | "agent") {
  const { app, userId } = caller;
  const target = targetFor(caller, args);
  const { task, scope, chat, reason, revert, ...patch } = args;
  const chatId = scope === "chat" ? target.scope_id : undefined;
  if (revert) {
    revertPlanLayer(app, target, userId, reason);
    return effectiveDecisionPlan(app, planSource(task).plan(app), userId, chatId);
  }
  const { next, plan, chatPlans } = preparePlanChange(app, { ...target, patch }, caller.spaces);
  const replay = await replayDecisionPlan(app, task, plan, { userId, chatId, enable: patch.enable, chatPlans });
  writePlanLayer(app, { ...next, reason }, by, userId);
  return { ...effectiveDecisionPlan(app, planSource(task).plan(app), userId, chatId), replay };
}
