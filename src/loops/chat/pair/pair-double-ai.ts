import type { App } from "../../../core/app.ts";
import { allProfiles, type AgentProfile } from "../../../core/config.ts";
import { independence } from "../../../kernel/agent/backends/families.ts";
import { codingTierRank } from "../../coding/code-recovery.ts";
import { groupProfiles, groupItems, inHours, policyReason } from "../../../kernel/agent/prompt/ai-policy.ts";
import { backendCapabilities } from "../../../kernel/agent/backends/capabilities.ts";
import { cloudAccess } from "../../../kernel/agent/backends/cloud-probe.ts";
import { backendAvailable } from "../../../kernel/agent/backends/availability.ts";
import { downReason, hasRoom, queueProfileOf, excluded, outOfQuotaUntil, dailyCapReached } from "../../../kernel/agent/backends/capacity.ts";
import { quotaPressure } from "../../../kernel/agent/accounts/quota.ts";
import { memberAccountPlan } from "../../../kernel/agent/accounts/accounts.ts";
import { memberRunOrder } from "../../../kernel/agent/accounts/member-run-ai.ts";
import { resolveRunProfile, actorScope, type Actor } from "../../../kernel/agent/run/runner.ts";

/** The role stays the worker's; only the model changes. Never queue an optional second answer. */
export function doubleAI(app: App, worker: AgentProfile, actor: Actor, userId: string):
  { profile: AgentProfile } | { skip: "no-ai" | "capacity" | "quota"; reason: string } {
  const cfg = app.config.agents, ai = app.config.pairing.double.ai;
  const scope = actorScope(app, "spec" in actor ? { spec: { ...actor.spec, class: "pair" } } : actor, "pair-second");
  const tiers = ["cheap", "standard", "strong"].map(id => groupProfiles(app, id));
  const rank = codingTierRank(worker, tiers);
  const group = typeof ai === "string" && ai ? ai : null;
  const explicit = !!ai;
  const rules = group ? groupItems(app, group) : scope?.groups.flatMap(g => g.items) ?? [];
  const ruleFor = (p: AgentProfile) => rules.find(i => i.profile === p.id && (!i.model || i.model === p.model) && (!i.effort || i.effort === p.effort));
  const time = new Date().toLocaleTimeString("en-GB", { timeZone: app.config.timezone, hour: "2-digit", minute: "2-digit", hour12: false });
  const order = userId !== "owner" && cfg.members.order.length ? memberRunOrder(app, scope) : [];
  let candidates: AgentProfile[];
  if (typeof ai === "object") candidates = allProfiles(app.config).some(p => p.id === ai.profile)
    ? [resolveRunProfile(app, { userId, actor, profileId: ai.profile, model: ai.model, effort: ai.effort })] : [];
  else if (group) candidates = groupProfiles(app, group);
  else if (scope?.use.length) candidates = scope.members.map(p => resolveRunProfile(app, { userId, actor, profileId: p.profile, model: p.model, effort: p.effort }));
  else candidates = order.length ? order.map(i => i.profile) : tiers.flat();
  candidates = candidates.filter(p => {
    const caps = backendCapabilities(p);
    const tools = ["mcp", "shell-bridge"].includes(caps.omemAccess) || caps.where === "cloud" && !!cloudAccess(app, p, undefined, userId).mode;
    return independence({ profile: worker.id, model: worker.model }, { profile: p.id, model: p.model }) === "other"
      && (explicit || rank >= 0 && codingTierRank(p, tiers) === rank)
      && inHours(ruleFor(p)?.hours, time) && tools && !policyReason(scope, p) && backendAvailable(p, app.home, app, userId);
  });
  let skip: "no-ai" | "capacity" | "quota" = "no-ai", reason = "没有另一家可用的同档模型";
  for (const candidate of candidates) {
    const use = !explicit ? order.find(i => i.profile.id === candidate.id && i.profile.model === candidate.model && i.profile.effort === candidate.effort)?.use : undefined;
    const account = memberAccountPlan(app, userId, candidate, false, false, use);
    if (account.kind !== "ready") { reason = account.reason; continue; }
    const p = queueProfileOf(app, account.profile, userId), pressure = quotaPressure(app, p);
    if (ruleFor(candidate)?.quota === "ok" && !pressure.known) { skip = "quota"; reason = "AI 规则要求额度明确充足，当前没有额度报数"; continue; }
    const quota = pressure.reason ?? outOfQuotaUntil(app, p) ?? dailyCapReached(app, p);
    if (quota) { skip = "quota"; reason = quota; continue; }
    if (excluded(app, p) || downReason(app, p)) continue;
    if (!hasRoom(app, p)) { skip = "capacity"; reason = "第二个回答的并行名额已满"; continue; }
    return { profile: account.profile };
  }
  return { skip, reason };
}
