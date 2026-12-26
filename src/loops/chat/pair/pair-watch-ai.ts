import { seqFilter, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { allProfiles, type AgentProfile } from "../../../core/config.ts";
import type { AI } from "../../../kernel/agent/backends/families.ts";
import { independence } from "../../../kernel/agent/backends/families.ts";
import { codingCandidateFloor } from "../../coding/code-recovery.ts";
import { groupProfiles, groupItems, inHours, policyReason, policyScope } from "../../../kernel/agent/prompt/ai-policy.ts";
import { backendCapabilities } from "../../../kernel/agent/backends/capabilities.ts";
import { cloudAccess } from "../../../kernel/agent/backends/cloud-probe.ts";
import { backendAvailable } from "../../../kernel/agent/backends/availability.ts";
import { downReason, hasRoom, queueProfileOf, excluded, outOfQuotaUntil, dailyCapReached } from "../../../kernel/agent/backends/capacity.ts";
import { quotaPressure } from "../../../kernel/agent/accounts/quota.ts";
import { memberAccountPlan } from "../../../kernel/agent/accounts/accounts.ts";
import { memberRunOrder } from "../../../kernel/agent/accounts/member-run-ai.ts";
import { resolveRunProfile } from "../../../kernel/agent/run/runner.ts";

export async function watchAI(app: App, worker: AI | null, userId: string):
  Promise<{ profile: AgentProfile } | { skip: "no-ai" | "capacity" | "quota"; reason: string }> {
  const cfg = app.config.agents, role = "pair-watcher";
  const scope = policyScope(app, "pair-watch", role);
  const tiers = ["cheap", "standard", "strong"].map(id => groupProfiles(app, id));
  const own = allProfiles(app.config).find(p => p.id === worker?.profile);
  if (!own) return { skip: "no-ai", reason: "工作轮的 AI 已不在可选后端里" };
  const floor = codingCandidateFloor({ ...own, model: worker?.model ?? undefined, effort: worker?.effort ?? undefined }, tiers);
  let candidates: AgentProfile[];
  const named = !!(cfg.roles[role] || cfg.roleModels[role] || cfg.roleGroups[role]);
  const rules = cfg.roleGroups[role] ? groupItems(app, cfg.roleGroups[role]) : scope?.groups.flatMap(g => g.items) ?? [];
  const ruleFor = (p: AgentProfile) => rules.find(i => i.profile === p.id && (!i.model || i.model === p.model) && (!i.effort || i.effort === p.effort));
  const time = new Date().toLocaleTimeString("en-GB", { timeZone: app.config.timezone, hour: "2-digit", minute: "2-digit", hour12: false });
  if (named) candidates = cfg.roleGroups[role] ? groupProfiles(app, cfg.roleGroups[role]) : [await resolveRunProfile(app, { userId, actor: { role } })];
  else if (scope?.use.length) candidates = await seqMap(scope.members, p => resolveRunProfile(app, { userId, actor: { role }, profileId: p.profile, model: p.model, effort: p.effort }));
  else {
    candidates = [...tiers.flat(), ...allProfiles(app.config), { ...own, model: worker?.model ?? undefined, effort: worker?.effort ?? undefined }];
    if (userId !== "owner" && cfg.members.order.length) candidates = (await memberRunOrder(app, scope)).map(i => i.profile);
    candidates.sort((a, b) => Number(independence(worker, a) !== "other") - Number(independence(worker, b) !== "other"));
  }
  candidates = await seqFilter(candidates, async p => {
    const caps = await backendCapabilities(p);
    const tools = ["mcp", "shell-bridge"].includes(caps.omemAccess) || caps.where === "cloud" && !!(await cloudAccess(app, p, undefined, userId)).mode
      && ["pair_progress", "pair_look"].every(t => cfg.cloudTools.tools.some(name => name === t));
    return inHours(ruleFor(p)?.hours, time) && tools && floor(p) && !await policyReason(scope, p) && await backendAvailable(p, app.home, app, userId);
  });
  if (!candidates.length) return { skip: "no-ai", reason: "没有符合角色和 AI 规则、且确认不低于工作轮档位的 AI" };
  let skip: "no-ai" | "capacity" | "quota" = "no-ai", reason = "候选 AI 当前不可用";
  for (const candidate of candidates) {
    const use = !named && !scope?.use.length && userId !== "owner" ? (await memberRunOrder(app, scope)).find(i => i.profile.id === candidate.id && i.profile.model === candidate.model && i.profile.effort === candidate.effort)?.use : undefined;
    const account = await memberAccountPlan(app, userId, candidate, false, false, use);
    if (account.kind !== "ready") { reason = account.reason; continue; }
    const p = await queueProfileOf(app, account.profile, userId);
    const pressure = await quotaPressure(app, p);
    if (ruleFor(candidate)?.quota === "ok" && !pressure.known) { skip = "quota"; reason = "AI 规则要求额度明确充足，当前没有额度报数"; continue; }
    const quota = pressure.reason ?? await outOfQuotaUntil(app, p) ?? await dailyCapReached(app, p);
    if (quota) { skip = "quota"; reason = `额度不足或紧张：${quota}`; continue; }
    if (await excluded(app, p) || await downReason(app, p)) continue;
    if (!await hasRoom(app, p)) { skip = "capacity"; reason = "候选 AI 的并行名额已满"; continue; }
    // runRole pins this selection and checks capacity again without waiting.
    return { profile: account.profile };
  }
  return { skip, reason };
}
