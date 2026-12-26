import { seqFilter, seqFind, seqFlatMap, seqMap, seqSome } from "../../../core/seq.ts";
import { backendAllowedClasses } from "../backends/backend-eligibility.ts";
import { usesMemberModels } from "../backends/member-spend.ts";

import type { App } from "../../../core/app.ts";
import { allProfiles, type AgentProfile } from "../../../core/config.ts";
import { all } from "../../../core/db.ts";
import { builtinGroups, type AiGroup, type Policy } from "../ai/ai-policy-schema.ts";
import { HttpError } from "../../../core/util.ts";
import { modelDisplayName } from "../ai/ai-keys.ts";
import { backendAvailable } from "../backends/availability.ts";
import { downReason, excluded, hasRoom, limitOf, pressureRank, usedOf } from "../backends/capacity.ts";
import { automaticNames, backendProgram, commonBackendAliases, defaultModelFamilies, normalizeProgram } from "../backends/backend-names.ts";
import { pairedIn } from "../../peers/peers.ts";
import { userProbe } from "../../../loops/improve/probe.ts";
import { modelFamily } from "../backends/families.ts";
import { isAiMember, memberAccountPlan, selectedMemberAccount, type MemberAccountUse } from "../accounts/member.ts";
import { quotaPressure, quotaView } from "../accounts/quota.ts";
import { accountEntryFor } from "../accounts/state.ts";
import { categoryName, resolveCategory, type TaskOrigin } from "../ai/categories.ts";
import { runClass, type BuiltinClass, type RunClass } from "../run/run-classes.ts";
import type { AgentSpec } from "./specs.ts";

type PickAI = { profile: string; model?: string; effort?: string };
export const pickOf = (p: AgentProfile): PickAI => ({ profile: p.id, model: p.model, effort: p.effort });
const parseAI = (text: string): PickAI => {
  const [profile, model, effort] = text.split("·").map(x => x.trim());
  return { profile, model, effort };
};
export type PolicyAI = Pick<AgentProfile, "id" | "model" | "effort" | "peer" | "keyRef" | "source" | "stateLayout"> & { command?: string };
// Native Agent catalogs may change only the spelling's case between login and launch.
// Billing/endpoint identifiers and member plan IDs are opaque and stay exact; no
// fuzzy name, family, version or thinking-level matching for a policy selector.
const samePolicyModel = (model: string, p: PolicyAI) => model === p.model ||
  (!!p.model && !p.keyRef && !p.peer && !usesMemberModels(p) && model.toLowerCase() === p.model.toLowerCase());
const sameAI = (ai: PickAI, p: PolicyAI) => ai.profile === p.id && (!ai.model || samePolicyModel(ai.model, p)) && (!ai.effort || ai.effort === p.effort);
export function matchesSelector(selector: string, p: PolicyAI): boolean {
  const pos = selector.indexOf(":");
  const value = selector.slice(pos + 1).trim();
  switch (selector.slice(0, pos)) {
    case "backend": {
      const program = backendProgram(p);
      const wanted = normalizeProgram(value);
      return program === wanted || program === commonBackendAliases[wanted];
    }
    // The login on this machine only: an API key's backends and another device's are other accounts.
    case "login": return !p.keyRef && !p.peer && matchesSelector("backend:" + value, p);
    case "model": {
      const family = p.model ? modelFamily({ model: p.model }) : defaultModelFamilies[backendProgram(p)];
      return family === (modelFamily({ model: value }) ?? value);
    }
    case "key": return p.keyRef === value;
    case "ai": return sameAI(parseAI(value), p);
    default: return false;
  }
}

export function inHours(hours: string | undefined, time: string) {
  if (!hours) return true;
  const [start, end] = hours.split("-");
  return start < end ? start <= time && time < end : time >= start || time < end;
}
export function groupItems(app: Pick<App, "config">, id: string): AiGroup["items"] {
  const group = app.config.agents.groups.find(g => g.id === id);
  if (group?.items.length) return group.items;
  const old = Object.hasOwn(builtinGroups, id) ? app.config.agents.tiers[id as keyof typeof builtinGroups] : undefined;
  if (old) return [old];
  if (id === "candidates") return app.config.agents.routing.candidates.map(({ when, ...p }) => ({ ...p, note: when }));
  return [];
}
function effectivePick(item: PickAI, base: AgentProfile | undefined): PickAI {
  return {
    profile: item.profile, model: item.model || base?.model,
    effort: item.effort || (!item.model || item.model === base?.model ? base?.effort : undefined)
  };
}

function itemProfiles(items: AiGroup["items"], profiles: AgentProfile[]) {
  return items.flatMap((item, index) => {
    const base = profiles.find(p => p.id === item.profile);
    if (!base) return [];
    const { model, effort } = effectivePick(item, base);
    return [{ p: { ...base, model, effort }, item, index }];
  });
}

/** The AIs a range (`use`: groups and single AIs) names, as configured, without availability filtering or ordering. */
export const usedProfiles = (app: Pick<App, "config">, use: string[]): AgentProfile[] =>
  itemProfiles(use.flatMap(ref => ref.startsWith("ai:") ? [parseAI(ref.slice(3))] : groupItems(app, ref)), allProfiles(app.config)).map(x => x.p);

/** All configured members, without availability filtering or ordering. */
export function groupProfiles(app: Pick<App, "config">, id: string): AgentProfile[] {
  return itemProfiles(groupItems(app, id), allProfiles(app.config)).map(x => x.p);
}

/**
 * A group's items in the order to try them now: usable ones first, then those that are full, out of
 * their hours, nearly spent or just broke down, then the unusable. An item marked `quota: ok` is usable
 * only while its account's quota is known and not under pressure, and then before the others. `spread`: among items equally usable,
 * the one with the most free slots goes first (ties keep the owner's order), so busy ones hand over to the others.
 */
export async function profilesFor(app: App, items: AiGroup["items"], profiles: AgentProfile[], spread = false, userId: string, preferOwn = false) {
  const member = preferOwn && await isAiMember(app, userId);
  const time = new Date().toLocaleTimeString("en-GB", { timeZone: app.config.timezone, hour: "2-digit", minute: "2-digit", hour12: false });
  const room = (p: AgentProfile) => Math.max(0, limitOf(app, p) - usedOf(app, p));
  return (await seqMap(itemProfiles(items, profiles), async ({ p: base, item, index }) => {
    // A group must be checked against the same login the member will actually use.
    const plan = member ? await memberAccountPlan(app, userId, base, "prefer") : undefined;
    const p = plan?.kind === "ready" ? plan.profile : base;
    const own = Number(member && selectedMemberAccount(p)?.use === "own" && !p.keyRef && !p.peer);
    const ample = item.quota !== "ok" || await (async () => { const q = await quotaPressure(app, p); return q.known && !q.plan; })();
    const available = ample && await backendAvailable(p, app.home, app, userId) && !await excluded(app, p);
    const rank = !available ? 4 : Math.max(await pressureRank(app, p), Number(!inHours(item.hours, time) || !await hasRoom(app, p)));
    return { p, item, available, rank, own, ample: Number(item.quota === "ok"), free: spread ? room(p) : 0, index };
  })).sort((a, b) => a.rank - b.rank || b.own - a.own || b.ample - a.ample || b.free - a.free || a.index - b.index);
}
/**
 * A role set to run on a group (`agents.roleGroups`): the group's items in the order to try them now,
 * the usable ones only; empty when the role has none or none is usable (the role's own backend then).
 */
export async function roleGroupProfiles(app: App, role: string, userId: string): Promise<AgentProfile[]> {
  const id = app.config.agents.roleGroups?.[role];
  if (!id) return [];
  const group = app.config.agents.groups.find(g => g.id === id);
  return (await profilesFor(app, groupItems(app, id), allProfiles(app.config), !!group?.spread, userId)).filter(x => x.available).map(x => x.p);
}
export async function groupPick(app: App, id: string, userId: string, scope?: PolicyScope, includeUnavailable = false, accepts?: (profile: AgentProfile) => boolean | Promise<boolean>): Promise<PickAI | undefined> {
  const { groups } = app.config.agents;
  const group = groups.find(g => g.id === id) ?? groups.find(g => g.name === id);
  const found = await seqFind(await profilesFor(app, groupItems(app, group?.id ?? id), allProfiles(app.config), !!group?.spread, userId, scope?.memberOwn), async x => (x.available || includeUnavailable) && !await policyReason(scope, x.p) && (!accepts || await accepts(x.p)));
  return found && pickOf(found.p);
}
export type PolicyScope = {
  classId: RunClass; purpose: BuiltinClass; className: string; route?: string;
  memberOwn?: boolean;
  use: string[]; strict: boolean; order: "fixed" | "choose"; deny: { selector: string; rule: string; category?: boolean }[];
  groups: AiGroup[]; said: string[]; members: PickAI[];
  /** The rule lends the owner's logins to members' runs of this class (member-run-ai.ts memberRunOrder); a list of the profile's own is not what was lent. */
  lend?: boolean;
  /** The AI the owner named for this one run: allowed whatever the rest says. */
  named?: PickAI;
};
export function policyScope(app: Pick<App, "config">, kind?: string, role?: string, spec?: Pick<AgentSpec, "ai" | "agent" | "model" | "effort" | "class">, origin?: TaskOrigin): PolicyScope | undefined {
  const config = app.config.agents;
  const resolved = resolveCategory(config.policy, kind, role, spec?.class, origin);
  if (!resolved) return;
  const { classId, className: name } = resolved;
  const rule = config.policy.classes[classId];
  // Legacy agent/model/effort is a preference resolved by resolveRunProfile; it never widens the category.
  const use = spec?.ai?.use ?? rule?.use ?? [];
  const groups = use.map(ref => {
    if (ref.startsWith("ai:")) return { id: ref, name: ref.slice(3), items: [parseAI(ref.slice(3))] };
    const g = config.groups.find(g => g.id === ref);
    return { id: ref, name: g?.name ?? ref, items: groupItems(app, ref) };
  });
  // Selection fills in the backend defaults (itemProfiles); permission matching
  // keeps the dimensions explicitly named by the rule. A backend-only selector
  // includes its models, and a model-only selector includes its effort levels.
  const members = groups.flatMap(g => g.items.map(({ profile, model, effort }) => ({ profile, model, effort })));
  return {
    ...resolved, use, groups, members,
    ...(rule?.memberOwn && !spec?.ai?.use && !["coding", "review"].includes(resolved.purpose) ? { memberOwn: true } : {}),
    // A profile that lists single AIs has already put them in order; only groups are weighed against the task.
    order: spec?.ai?.use?.length && use.every(ref => ref.startsWith("ai:")) ? "fixed" : rule?.order ?? (classId === "coding" || classId === "review" ? "fixed" : "choose"),
    strict: spec?.ai?.strict ?? rule?.strict ?? false,
    ...(rule?.lend && !spec?.ai?.use ? { lend: true } : {}),
    said: rule?.said.map(s => s.text) ?? [],
    deny: [
      ...config.policy.deny.map(selector => ({ selector, rule: "全局规则" })),
      ...(rule?.deny ?? []).map(selector => ({ selector, rule: name, category: true })),
      ...(spec?.ai?.deny ?? []).map(selector => ({ selector, rule: "Agent 档案" })),
    ],
  };
}
/**
 * `use`: whose account the run would take here, once that is known. `login:` leaves out the owner's own login,
 * so a member's login of the same backend passes; while it is not known whose it is, the backend counts as left out.
 */
export async function policyReason(scope: PolicyScope | undefined, p: PolicyAI, use: MemberAccountUse | undefined = selectedMemberAccount(p as AgentProfile)?.use): Promise<string | undefined> {
  if (!scope || scope.named && sameAI(scope.named, p)) return;
  const served = p.keyRef && p.model ? await modelDisplayName(p.model) : p.model;
  const own = scope.memberOwn && use === "own" && !p.keyRef && !p.peer;
  const blocked = scope.deny.find(d => !(own && d.category) && !(use === "own" && d.selector.startsWith("login:")) && (matchesSelector(d.selector, p) || (served !== p.model && d.selector.startsWith("model:") && matchesSelector(d.selector, { ...p, model: served }))));
  if (blocked) return blocked.rule + " 不用 " + blocked.selector;
  if (!own && scope.use.length && !scope.members.some(m => sameAI(m, p))) return scope.className + " 只用 " + scope.use.join("、");
}
/** A named choice has no account marker yet. Only a login the member can really use may pass the category. */
export async function loginPolicyReason(app: App, userId: string, scope: PolicyScope | undefined, p: AgentProfile) {
  const conflict = await policyReason(scope, p);
  if (!conflict || !scope?.memberOwn || !await isAiMember(app, userId)) return conflict;
  const plan = await memberAccountPlan(app, userId, p, "prefer");
  return plan.kind === "ready" ? policyReason(scope, plan.profile) : conflict;
}

export async function scopedProfiles(app: App, scope: PolicyScope | undefined, options: AgentProfile[], includeOther = false, userId: string) {
  if (!scope || (!scope.use.length && !scope.deny.length)) return options;
  const catalog = allProfiles(app.config);
  const spreads = (id: string) => !!app.config.agents.groups.find(g => g.id === id)?.spread;
  const ordered = await seqFlatMap(scope.groups, async g => (await profilesFor(app, g.items, catalog, spreads(g.id), userId, scope.memberOwn)).filter(x => x.available).map(x => x.p));
  const available = async (p: AgentProfile) => await backendAvailable(p, app.home, app, userId) && !await excluded(app, p);
  const needAlternative = includeOther && !scope.use.length && !await seqSome(options, async p => !await policyReason(scope, p) && await available(p));
  const rest = needAlternative ? await seqFilter(catalog, available) : [];
  const seen = new Set<string>();
  return seqFilter([...ordered, ...options, ...rest], async p => {
    if (await policyReason(scope, p)) return false;
    const key = JSON.stringify(pickOf(p));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
export function validatePolicy(app: Pick<App, "config">, policy: Policy, groups = app.config.agents.groups) {
  const ids = new Set(groups.map(g => g.id));
  const profiles = allProfiles(app.config);
  if (ids.size !== groups.length || Object.keys(builtinGroups).some(k => !ids.has(k))) throw new HttpError(400, "AI 组编号要唯一，并保留强、标准、省三组");
  const checkAI = (p: PickAI) => { if (!profiles.some(x => x.id === p.profile)) throw new HttpError(400, "不认识的后端：" + p.profile); };
  for (const g of groups) for (const p of g.items) checkAI(p);
  for (const r of Object.values(policy.classes)) for (const ref of r!.use) {
    if (ref.startsWith("ai:")) checkAI(parseAI(ref.slice(3)));
    else if (!ids.has(ref)) throw new HttpError(400, "不认识的 AI 组：" + ref);
  }
  for (const sel of [...policy.deny, ...Object.values(policy.classes).flatMap(r => r!.deny)]) {
    const [type, ...parts] = sel.split(":");
    const val = parts.join(":").trim();
    if (type === "ai" && val) { checkAI(parseAI(val)); continue; }
    if (type === "model" && (modelFamily({ model: val }) || ["anthropic", "openai", "google", "zhipu", "moonshot", "xai", "meta"].includes(val))) continue;
    if (["key", "backend", "login"].includes(type) && profiles.some(p => matchesSelector(sel, p))) continue;
    throw new HttpError(400, "不认识的排除规则：" + sel);
  }
}
/**
 * The backends as the settings page and the profile form name them in rules: the program a `backend:`
 * rule matches (`login`: and a `login:` rule too), the key a `key:` rule matches, the models known without asking the backend (its default,
 * a key's models, the last detection), and the command words it answers to besides its own aliases.
 */
export async function policyBackends(app: App, userId: string) {
  const devices = new Map(pairedIn(app.home).map(p => [p.id, p.back?.name]));
  const keys = new Map(app.config.ai.providers.map(p => [p.id, p.name || p.id]));
  return seqMap(allProfiles(app.config), async p => {
    const probe = await userProbe(app, userId, p.id);
    return {
      id: p.id, name: p.name ?? p.id, program: backendProgram(p), installed: await backendAvailable(p, app.home, app, userId),
      allowClasses: await backendAllowedClasses(p, app, userId), allowClassesDefault: p.transport === "doubao" && p.allowClasses === undefined,
      quota: await quotaView(app, p),
      ...(p.keyRef ? { key: { id: p.keyRef, name: keys.get(p.keyRef) ?? p.keyRef } } : {}),
      ...(accountEntryFor(app, p) ? { login: true } : {}),
      models: [...new Set([p.model, ...(p.keyModels ?? []), ...(probe?.models ?? [])].filter((m): m is string => !!m))],
      ...(probe?.modelNames ? { modelNames: probe.modelNames } : {}),
      names: automaticNames(p, p.peer && devices.get(p.peer.id)),
    };
  });
}
/** In the editor, keep each source separate so a move can be previewed without replaying any work.
 * Old rule runs did not record their event. Resolve it from the surviving rule, never from the task text. */
export async function policyUsage(app: App, ruleEvents?: ReadonlyMap<string, string>) {
  const rows = await all<{ kind: string; recorded: number; route: string | null; ruleId: string | null; classId: string | null; pick: string | null; label: string; count: number }>(app.db, `select r.kind,
    json_extract(e.data,'$.choice.class') classId,
    json_extract(e.data,'$.choice.ai') pick,
    coalesce(json_extract(e.data,'$.choice.picked'),json_extract(e.data,'$.choice.current')) label,
    case when json_extract(e.data,'$.choice.className') is null then 0 else 1 end recorded,
    case when json_extract(e.data,'$.choice.className') is not null then json_extract(e.data,'$.choice.route')
      when r.kind='agent' and json_extract(r.input,'$.fromPeer') is not null then 'agent:peer'
      when r.kind='agent' and json_extract(r.input,'$.rule.id') is not null then 'agent:rule'
      when r.kind='agent' and (json_extract(r.input,'$.metricCollect') is not null or json_extract(r.input,'$.lineWrapUp')=1
        or json_extract(r.input,'$.lineNextAuto')=1 or json_extract(r.input,'$.routine')=1) then 'agent:background'
      else r.kind end route,
    case when r.kind='agent' and json_extract(e.data,'$.choice.className') is null then json_extract(r.input,'$.rule.id') end ruleId,
    count(*) count
    from run_events e join runs r on r.id=e.run_id
    where e.type='status' and json_type(e.data,'$.choice')='object' and e.at>=?
    group by 1,2,3,4,5,6,7`, new Date(Date.now() - 7 * 86400000).toISOString());
  const totals = new Map<string, { class: string; route?: string; profile: string; model?: string; effort?: string; count: number }>();
  for (const row of rows) {
    const cls = row.classId ?? runClass(row.kind);
    if (!cls || (!row.pick && !row.label)) continue;
    const ai: PickAI = row.pick ? JSON.parse(row.pick) : parseAI(row.label);
    // A historical choice different from the kind's default was already pinned (e.g. a supervisor).
    const home = runClass(row.kind);
    const implicit = row.recorded || cls === home || cls === "agents" && (home === "alerts" || home === "peer");
    const route = !ruleEvents || !implicit ? undefined : row.ruleId && ruleEvents.get(row.ruleId) === "schedule" ? "agent:schedule" : row.route;
    const key = JSON.stringify([cls, route, ai.profile, ai.model, ai.effort]);
    const total = totals.get(key) ?? { class: cls, ...(route ? { route } : {}), ...ai, count: 0 };
    total.count += row.count;
    totals.set(key, total);
  }
  return [...totals.values()];
}

const WAITED_OUT = "等待 AI 超时：", NONE_FOR_MEMBER = "成员没有能用的 AI：";
/** Where the owner's run waits, a member's fails at once: with no login of theirs there is nothing to wait for. */
export const noMemberAI = (why: string) => new Error(NONE_FOR_MEMBER + why);
/** A run that failed because no AI took it, in time or at all: nothing of its work was tried. */
export const noAITook = (error: string | null | undefined) => [WAITED_OUT, NONE_FOR_MEMBER].some(p => error?.startsWith(p));

/** Only a candidate that passed all the run's checks can justify waiting for a free slot. */
export async function checkPolicyCapacity(app: App, scope: PolicyScope, candidates: AgentProfile[], userId: string, runId: string | null, started: boolean) {
  let full = false;
  for (const p of candidates) {
    if (!await backendAvailable(p, app.home, app, userId) || await excluded(app, p) || await downReason(app, p)) continue;
    if (started || await hasRoom(app, p)) return;
    full = true;
  }
  await waitForPolicy(app, scope, runId, { candidates, waitForSlot: full && scope.purpose === "routine" });
}

/** A durable wait frees the worker slot. Only routine work waiting for capacity has no deadline. */
export async function waitForPolicy(app: App, scope: PolicyScope, runId: string | null,
  { candidates, waitForSlot }: { candidates?: AgentProfile[]; waitForSlot?: boolean } = {}): Promise<never> {
  const { getRun, setRunOutput, addRunEvent, ResumeRunAt } = await import("../run/runs.ts");
  const name = categoryName(app.config.agents.policy, scope.classId);
  const text = scope.use.length ? name + "的 AI 范围内没有可用后端：" + scope.use.join("、") : name + "按当前规则没有可用的 AI";
  if (!runId) throw new Error(text);
  const { aiPolicyWaitUntil: saved, aiPolicyWaitSince: since } = (await getRun(app, runId)).output;
  const now = Date.now();
  const deadline = waitForSlot ? null : typeof saved === "number" ? saved : now + app.config.agents.queueTimeoutMinutes * 60_000;
  if (deadline !== null && now >= deadline) {
    const { reportAiTimeout } = await import("./ai-wait-notice.ts");
    const { runBeneficiary } = await import("../../identity/run-subjects.ts");
    // Not being able to say so must not hide why the run failed.
    const waitedMs = typeof since === "number" && since <= now ? now - since : undefined;
    try { await reportAiTimeout(app, scope, runId, await runBeneficiary(app, runId), now, { waitedMs, candidates }); }
    catch (e) { console.warn(`[omem] 等不到 AI 的提醒没有发出：${(e as Error).message}`); }
    throw new Error(WAITED_OUT + text);
  }
  if (saved !== deadline) {
    await setRunOutput(app, runId, { aiPolicyWaitSince: since ?? now, aiPolicyWaitUntil: deadline });
    await addRunEvent(app, runId, "status", { text: waitForSlot ? "AI 的并发名额已满，等有空位再继续" : text + "，排队等待" });
  }
  throw new ResumeRunAt(Math.min(now + 30_000, deadline ?? Infinity));
}
