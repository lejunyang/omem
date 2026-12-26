import { seqMap } from "../../../core/seq.ts";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { can, isOwner } from "../../identity/permissions.ts";
import { extensions } from "../../modules/extension-points.ts";
import { effectiveDecisionPlan, patchSchema, planSource, preparePlanChange, revertPlanLayer, writePlanLayer, type Target } from "./layers.ts";
import { replayDecisionPlan } from "./replay.ts";

const text = z.string().trim().min(1);
export const planQuery = z.strictObject({ task: text, chat: text.optional(), space: text.optional() });
const scope = z.enum(["mine", "global", "chat", "space"]);
export const planEdit = planQuery.extend({ scope, ...patchSchema.shape });
export const proposePlan = planEdit.omit({ space: true }).extend({ scope: z.enum(["global", "chat"]), reason: text });
export const savePlan = planEdit.extend({ reason: text, revert: z.boolean().optional() });

type Caller = { app: App; userId: string; spaces: string[] | null };

export async function planEditor(app: App, userId: string) {
  const user = await findUser(app, userId);
  return activeUser(user) && user.kind === "person" && user.role !== "viewer" && user.role !== "observer";
}

/** 这个人能看的判断：各判什么、答了会怎样。成员看不到只有本人全局一份的，空间管理者看得到能按空间加题的。 */
export async function listDecisionPlans({ app, userId }: Pick<Caller, "app" | "userId">) {
  const owner = await isOwner(app, userId);
  return seqMap(extensions("decisionPlan").filter(s => owner || !s.globalOnly), async s => {
    const { questions, combine, scene } = await s.plan(app);
    return {
      task: s.task, label: s.label, about: s.about, outcomes: s.outcomes ?? null, mode: combine.mode,
      main: combine.mode === "choice" ? scene!.questionId : null, builtin: questions.length,
      globalOnly: !!s.globalOnly, spaceLayer: !!s.spaceLayer, perChat: !!s.chatIds || !!s.handling,
    };
  });
}

async function manageSpace({ app, userId, spaces }: Caller, task: string, space: string) {
  const source = planSource(task);
  if (!source.spaceLayer) throw new HttpError(400, `「${source.label}」不按空间分`);
  if ((spaces && !spaces.includes(space)) || !await can(app, userId, "space.manage", space)) throw new HttpError(403, "只有空间的管理者能看和改这个空间的题");
}

/** 空间这一层看的是全局加这个空间，不叠任何人自己的。 */
async function viewOf(app: App, task: string, userId: string, chatId?: string, space?: string) {
  const base = await planSource(task).plan(app);
  if (!space) return effectiveDecisionPlan(app, base, userId, chatId);
  const view = await effectiveDecisionPlan(app, base, null, undefined, space);
  return await isOwner(app, userId) ? view : { ...view, disabled: view.disabled.map(q => ({ ...q, canEnable: q.disabledIn === "space" })) };
}

export async function readDecisionPlan(caller: Caller, { task, chat, space }: z.infer<typeof planQuery>) {
  const { app, userId, spaces } = caller;
  const source = planSource(task);
  if (space) await manageSpace(caller, task, space);
  if (source.globalOnly && !await isOwner(app, userId)) throw new HttpError(403, `「${source.label}」只有本人能看`);
  const chatId = chat && await source.resolveChat(app, chat, userId, spaces);
  return { chatId, view: await viewOf(app, task, userId, chatId, space) };
}

async function targetFor(caller: Caller, { task, chat, scope, space }: z.infer<typeof planEdit>): Promise<Target> {
  const { app, userId, spaces } = caller;
  if (!await planEditor(app, userId)) throw new HttpError(403, "只有本人和成员可以改判断方案");
  if (scope === "space") {
    if (!space) throw new HttpError(400, "请指定空间 id");
    await manageSpace(caller, task, space);
    return { task, scope, scope_id: space };
  }
  if (!await isOwner(app, userId)) {
    const source = planSource(task);
    if (source.globalOnly) throw new HttpError(403, `「${source.label}」只有本人能改，成员不能改`);
    if (scope !== "mine") throw new HttpError(403, "成员只能改自己的判断方案（scope=mine）");
    return { task, scope: "member", scope_id: userId };
  }
  if (scope !== "chat") return { task, scope: "global", scope_id: "" };
  if (!chat) throw new HttpError(400, "请指定会话 id 或材料 id");
  return { task, scope: "chat", scope_id: await planSource(task).resolveChat(app, chat, userId, spaces) };
}

export async function previewDecisionPlan(caller: Caller, args: z.infer<typeof planEdit>, days?: number) {
  const target = await targetFor(caller, args);
  const { task, scope, chat, space, ...patch } = args;
  const { plan, chatPlans } = await preparePlanChange(caller.app, { ...target, patch }, caller.spaces);
  return replayDecisionPlan(caller.app, task, plan, {
    days, userId: caller.userId, chatId: scope === "chat" ? target.scope_id : undefined, enable: patch.enable, chatPlans,
  });
}

export async function saveDecisionPlan(caller: Caller, args: z.infer<typeof savePlan>, by: "user" | "agent") {
  const { app, userId } = caller;
  const target = await targetFor(caller, args);
  const { task, scope, chat, space, reason, revert, ...patch } = args;
  const view = () => viewOf(app, task, userId, chatId, scope === "space" ? space : undefined);
  const chatId = scope === "chat" ? target.scope_id : undefined;
  if (revert) {
    await revertPlanLayer(app, target, userId, reason);
    return view();
  }
  const { next, plan, chatPlans } = await preparePlanChange(app, { ...target, patch }, caller.spaces);
  const replay = await replayDecisionPlan(app, task, plan, { userId, chatId, enable: patch.enable, chatPlans });
  await writePlanLayer(app, { ...next, reason }, by, userId);
  return { ...await view(), replay };
}
