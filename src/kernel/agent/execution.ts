import { usesMemberModels } from "./backends/member-spend.ts";
import { groupPick, policyScope, policyReason, type PolicyScope } from "./prompt/ai-policy.ts";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { effortsFor, probeFor, renamedModel, userProbe } from "../../loops/improve/probe.ts";
import { isAiMember, memberAccountPlan } from "./accounts/accounts.ts";
import { allProfiles, type AgentProfile } from "../../core/config.ts";
import { backendAvailable } from "./backends/availability.ts";
import { resolveModelOption } from "./backends/models.ts";
import { excluded, excludedReason } from "./backends/capacity.ts";
import { entryForProfile } from "./backends/catalog.ts";
import { backendEligibilityReason } from "./backends/backend-eligibility.ts";

/** A temporary choice, recorded with the task, never written back to a profile. */
export const executionSchema = z.object({
  profile: z.string().min(1).describe("后端 id，不是 Agent 档案名；先 list_ai_backends 核对"),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  source: z.enum(["user", "auto", "flow"]).default("auto").describe("本人明确指定用 user；助手根据任务选择用 auto；流程指定用 flow"),
  reason: z.string().min(1).max(1000).describe("本人指定的要求，或为什么这个任务适合此 AI"),
});
/** `named`: the owner said this AI's name themself, checked by the host (tools/named-ai.ts); never read from a tool's arguments. */
export type Execution = z.infer<typeof executionSchema> & { named?: true };

async function executionContext(app: App, backend: AgentProfile, e: Execution, userId: string, ownAccountOnly: boolean | "prefer" = false) {
  const candidate = { ...backend, model: e.model ?? backend.model };
  const plan = await isAiMember(app, userId) ? await memberAccountPlan(app, userId, candidate, ownAccountOnly) : null;
  // Never canonicalize a plan-qualified billing ID against a native/stale probe. The session validates the exact ID.
  const probe = usesMemberModels(backend) ? null : plan ? plan.kind === "ready" ? await probeFor(app, plan.profile, userId) : null : await userProbe(app, userId, e.profile);
  const listed = e.model && probe?.models.length ? resolveModelOption(e.model, probe.models) : { matched: true, value: e.model };
  // A model the backend has renamed since is listed under its new ID.
  const renamed = !listed.matched && e.model && probe ? await renamedModel(app, probe, e.model, probe.models) : null;
  const model = renamed ? { matched: true, value: renamed } : listed;
  return { candidate, plan, probe, model };
}

/** Only continuations may drop a model removed since the original run; other validation stays strict. */
export async function resumeExecution(app: App, execution: Execution | undefined, userId: string): Promise<{ execution?: Execution; note?: string }> {
  if (!execution?.model) return { execution };
  const backend = allProfiles(app.config).find(p => p.id === execution.profile);
  if (!backend || (await executionContext(app, backend, execution, userId)).model.matched) return { execution };
  const { model, effort: _effort, ...rest } = execution;
  return { execution: rest, note: `原指定模型 ${model} 已不在 ${execution.profile} 的检测结果中，去掉模型和思考强度指定，改用后端默认模型。` };
}

/** A member's group can still use a backend after the owner's quota runs out. */
export async function memberLoginGroupPick(app: App, id: string, userId: string, scope?: PolicyScope) {
  return groupPick(app, id, userId, scope, true, async p => {
    if (!await backendAvailable(p, app.home, app, userId)) return false;
    const plan = await memberAccountPlan(app, userId, p, false, true);
    return plan.kind === "login" || (plan.kind === "ready" && !await excluded(app, plan.profile));
  });
}

/** `userId`: whose run it is: a member logged in to the backend is checked against their own account's models. */
export async function validateExecution(app: App, choice: Execution | undefined, userId: string, recorded = false, scope: PolicyScope | null | undefined = policyScope(app, "agent"), ownerNamed = false, ownAccountOnly = false): Promise<Execution | undefined> {
  if (!choice) return undefined;
  const e: Execution = executionSchema.parse(choice);
  if (e.source === "auto" && !app.config.agents.routing.automatic) throw new HttpError(403, "已关闭助手自主选型；使用档案默认值，只有本人明确指定才能临时更换");
  if (app.config.agents.groups.some(g => g.id === e.profile)) {
    const pick = scope?.purpose === "supervise" && await isAiMember(app, userId)
      ? await memberLoginGroupPick(app, e.profile, userId, scope) : await groupPick(app, e.profile, userId, scope ?? undefined);
    if (!pick) throw new HttpError(400, "AI 组 " + e.profile + " 没有符合规则的可用后端");
    Object.assign(e, pick);
  }
  const backend = allProfiles(app.config).find((p) => p.id === e.profile);
  if (!backend) throw new HttpError(400, `后端 ${e.profile} 不可用，请先 list_ai_backends 核对`);
  const ineligible = await backendEligibilityReason(app, backend, { userId, classId: scope?.purpose });
  if (!recorded && !ineligible && !await backendAvailable(backend, app.home, app, userId)) throw new HttpError(400, `后端 ${e.profile} 不可用，请先 list_ai_backends 核对`);
  const { candidate, plan, probe, model } = await executionContext(app, backend, e, userId, ownAccountOnly || (scope?.memberOwn ? "prefer" : false));
  if (!model.matched) throw new HttpError(400, `模型 ${e.model} 不在 ${e.profile} 的检测结果中`);
  if (e.model) e.model = model.value;
  const effective = plan?.kind === "ready" ? { ...plan.profile, model: e.model ?? backend.model } : candidate;
  const reason = await policyReason(scope ?? undefined, { ...effective, model: e.model ?? effective.model, effort: e.effort ?? effective.effort });
  if (reason && !ownerNamed) throw new HttpError(400, "所选 AI 不符合规则：" + reason);
  if (ownerNamed) e.named = true;
  if (!recorded && e.source === "auto" && !ineligible && (plan?.kind === "blocked" || (plan?.kind !== "login" && await excluded(app, effective))))
    throw new HttpError(400, `${e.profile}${e.model ? ` · ${e.model}` : ""} 当前不可自动使用：${plan?.kind === "blocked" ? plan.reason : await excludedReason(app, effective) ?? "不可用"}，换一个`);
  const levels = e.model ? effortsFor(probe, e.model) : [];
  // A backend that takes the level at launch (catalog launchConfig: Codex) runs on it even when its stale model
  // catalog lists none for the model: an empty list there says nothing, only a list without the level does.
  const knownEmpty = e.model && probe?.effortsByModel && Object.hasOwn(probe.effortsByModel, e.model ?? backend.model ?? "") && !levels.length && !entryForProfile(backend)?.launchConfig?.effort;
  if (e.effort && (knownEmpty || (levels.length && !levels.includes(e.effort)))) throw new HttpError(400, `思考强度 ${e.effort} 不适用于该模型`);
  return e;
}

export function executionArgs(e?: Execution) {
  return e ? { profileId: e.profile, model: e.model, effort: e.effort } : {};
}
