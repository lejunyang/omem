import type { App } from "../../../core/app.ts";
import { groupPick, policyScope } from "../prompt/ai-policy.ts";

/** The lowest effort a backend lists, by the usual names; else its first. */
function lowest(efforts: string[]) {
  const order = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
  const known = efforts.filter((e) => order.includes(e)).sort((a, b) => order.indexOf(a) - order.indexOf(b));
  return known[0] ?? efforts[0];
}

// A role and its run kind can have different names. Category assignments use run kinds.
const quickKinds = {
  "first-look": "first-look", "front-desk": "front", "tab-organizer": "tab-plan",
  "pair-scout": "pair-scout", "pair-checker": "pair-check",
} as const;

/**
 * Short replies follow the role's AI group, then its own settings. Otherwise try the cheap tier
 * at a low effort, then the default backend at its lowest effort.
 * No model is named here: what a backend offers comes from its last detection.
 */
export async function quickRoleAI(app: App, role: keyof typeof quickKinds, userId: string): Promise<{ profileId: string; model?: string; effort?: string; why: string }> {
  const { profileFor } = await import("../run/runner.ts");
  const { userProbe, effortsFor } = await import("../../../loops/improve/probe.ts");
  const a = app.config.agents;
  const scope = policyScope(app, quickKinds[role], role);
  const group = a.roleGroups[role];
  if (group) {
    const pick = await groupPick(app, group, userId, scope);
    if (pick) return { profileId: pick.profile, model: pick.model, effort: pick.effort, why: "按角色绑定的 AI 组" };
  }
  if (a.roles[role] || a.roleModels[role]) return { profileId: (await profileFor(app, role, userId)).id, why: "按设置里给角色指定的 AI" };
  const cheap = await groupPick(app, "cheap", userId, scope);
  if (cheap) {
    const efforts = effortsFor(await userProbe(app, userId, cheap.profile), cheap.model);
    const effort = efforts.includes("low") ? "low" : cheap.effort ?? (efforts.length ? lowest(efforts) : undefined);
    return { profileId: cheap.profile, ...(cheap.model ? { model: cheap.model } : {}), ...(effort ? { effort } : {}), why: "便宜档，低 effort" };
  }
  const p = await profileFor(app, role, userId);
  const efforts = effortsFor(await userProbe(app, userId, p.id), p.model);
  const effort = efforts.length ? lowest(efforts) : undefined;
  return { profileId: p.id, ...(effort ? { effort } : {}), why: "默认后端的最低 effort" };
}
