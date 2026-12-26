import { seqEach, seqFilter, seqFlatMap, seqMap } from "../../../core/seq.ts";
import { workRepos, backendEligibilityReason } from "./backend-eligibility.ts";

import { routeGroups } from "../route-groups.ts";
import { profilesFor, groupItems, policyScope, policyReason, scopedProfiles, pickOf, type PolicyScope } from "../prompt/ai-policy.ts";
import { builtinGroups, type AiGroup } from "../ai/ai-policy-schema.ts";
import { isBuiltinClass } from "../ai/categories.ts";
import { runClasses, type RunClass } from "../run/run-classes.ts";
import { modelDisplayName } from "../ai/ai-keys.ts";
import type { App } from "../../../core/app.ts";
import { allProfiles, type AgentProfile } from "../../../core/config.ts";
import { decide, decisionReady, describeDecision } from "../../asks/decision.ts";
import { truncate } from "../../../core/util.ts";
import { choosableProfiles, downReason, excluded, excludedReason, limitOf, perDayOf, usedOf, usedToday } from "./capacity.ts";
import { effortsFor, fitEffort, probeFor } from "../../../loops/improve/probe.ts";
import { isAiMember, memberAccountPlan, selectedMemberAccount } from "../accounts/accounts.ts";
import { memberAi } from "../accounts/member-ai.ts";
import { jsonIn } from "./oneshot.ts";
import { loadOf, quotaAvoid, quotaView, refreshLoads } from "../accounts/quota.ts";
import { protectedFirst, runsProtectedCommands } from "./capabilities.ts";

/**
 * Choosing the AI for a run before it starts, the same way for every kind of run: the owner's
 * candidates (settings → AI → 任务选型, each with what it suits) plus the run's own AI, judged
 * against the task, the time, each model's load and each account's plan quota.
 *
 * Who chooses, per kind of run (`routing.choose`): the decision model when one is configured (a
 * second or so, docs/v2/kernel/ai-models.md); with `always`, the general model when there is none. With no
 * candidates, or choice off, the run keeps its own AI. Whatever is chosen goes first and the run's
 * own AI and fallbacks follow it (runner.ts failoverProfiles), so a wrong pick costs no more than
 * the run would have anyway.
 */
export type ChooseScene = "conversation" | "rules" | "tasks";
export type AiPick = { profile: string; model?: string; effort?: string };
export type AiChoice = AiPick & { reason: string };
/**
 * Where an order of AIs came from: the decision model or the general model weighing the owner's
 * routing notes (总体偏好, each candidate's 适用说明), or the static order of the settings (the
 * role's other backends, the fallbacks, the candidates as listed) when there is no model to ask.
 */
export type OrderSource = "decision" | "general" | "static" | "member";
export const ORDER_LABEL: Record<OrderSource, string> = { decision: "决策模型按选型说明排的顺序", general: "通用模型按选型说明排的顺序", static: "设置里的静态顺序（没有决策模型时）", member: "设置里的成员 AI 顺序" };
/**
 * The chooser's answer: the AI to start on (null: the run's own) and the order to go on in when it
 * cannot finish — every option ranked, so moving on follows the owner's notes too, without asking again.
 */
export type ChooseResult = { pick: AiChoice | null; order: AgentProfile[]; by: OrderSource; reason: string };
/**
 * What the choice was, for the run's record (a status event with `choice`): whether choosing ran,
 * what it was offered, who chose and why, the order it ranked them in — or why it did not run at
 * all — so the owner can see whether the setting does anything.
 */
export type ChoiceRecord = {
  class?: RunClass;
  className?: string;
  route?: string;
  ai?: AiPick;
  scope?: string[];
  excluded?: string[];
  deny?: string[];
  said?: string[];
  scene: ChooseScene;
  /** chosen: another AI; kept: the chooser kept the run's own; skipped: choosing did not run; failed: the chooser failed. */
  outcome: "chosen" | "kept" | "skipped" | "failed";
  current: string;
  picked?: string;
  by?: string;
  reason: string;
  options?: string[];
  /** The options as ranked: the first is used, the others in turn when it cannot finish. */
  order?: string[];
  left?: string[];
};

const PROTECTED_FIRST = "；本次需要内部命令行，能执行的后端排在前面";

// An endpoint ID is shown as the model behind it (core/ai-keys.ts modelDisplayName).
const label = async (c: AiPick) => [c.profile, c.model && await modelDisplayName(c.model), c.effort].filter(Boolean).join(" · ");

type Candidate = { profile: string; model?: string; effort?: string; when: string };
/**
 * What the owner wrote for a candidate: settings → AI keeps one line for the backend (no model) and
 * optional lines for its models. A model's line is read together with its backend's.
 */
export function candidateWhen(list: Candidate[], c: Candidate) {
  if (!c.model) return c.when;
  const backend = list.find((x) => x.profile === c.profile && !x.model)?.when.trim();
  return backend ? `${backend}；${c.model}：${c.when}` : c.when;
}

export function routingCandidates(app: App): Candidate[] {
  return groupItems(app, "candidates").map(({ note, ...p }) => ({ ...p, when: note ?? "" }));
}

/** Legacy flow tiers do not join unrestricted runs just because a configuration was upgraded. */
async function unrestrictedGroups(app: App, scope: PolicyScope, current: AgentProfile): Promise<AiGroup[]> {
  const { groups, tiers, routing, policy } = app.config.agents;
  const configured = groups.filter(g => g.items.length);
  if (policy.classes[scope.classId] || !configured.length) return configured;
  const migrated = configured.every(g => {
    if (g.id === "candidates") return routing.candidates.length === g.items.length && g.items.every((item, i) => {
      const { when, ...ai } = routing.candidates[i];
      return item.note === when && !item.hours && item.profile === ai.profile && item.model === ai.model && item.effort === ai.effort;
    });
    const tier = Object.hasOwn(builtinGroups, g.id) ? tiers[g.id as keyof typeof builtinGroups] : undefined;
    const [item] = g.items;
    return tier && g.items.length === 1 && !item.hours && !item.note && item.profile === tier.profile && item.model === tier.model && item.effort === tier.effort;
  });
  if (!migrated) return configured;
  const candidates = configured.find(g => g.id === "candidates");
  if (!candidates) return [];
  const ai = pickOf(current);
  return [{ id: "ai:" + await label(ai), name: "角色默认 AI", items: [ai] }, candidates];
}

/** The owner's candidates as profiles, installed and not left out (limit 0, quota spent, daily cap); why the others were left out goes to `left`. */
export async function candidateProfiles(app: App, left: string[] | undefined, userId: string): Promise<(AgentProfile & { when: string })[]> {
  const r = app.config.agents.routing;
  if (!r.automatic) return [];
  const usable = new Set((await choosableProfiles(app, userId)).map((p) => p.id));
  const specs = allProfiles(app.config);
  const candidates = routingCandidates(app);
  return seqFlatMap(candidates, async (c) => {
    const p = specs.find((x) => x.id === c.profile);
    if (!p) return [];
    if (!usable.has(p.id)) {
      const why = p.transport === "doubao" ? await backendEligibilityReason(app, p, { userId }) : undefined;
      if (why) left?.push(`${await label({ profile: p.id, model: c.model || p.model, effort: c.effort || p.effort })}：${why}`);
      return [];
    }
    // An empty model or effort in the settings means the backend's own (not a model named "").
    const model = c.model || undefined;
    const wanted = c.effort || (model && model !== p.model ? undefined : p.effort);
    // Shown and recorded as it will run: a level the model lacks becomes the nearest it has (acp.ts does the same at launch).
    const probe = wanted ? await probeFor(app, p, userId) : null;
    const effort = probe && !probe.error ? fitEffort(wanted, effortsFor(probe, model ?? p.model)) : wanted;
    const out = { ...p, model: model ?? p.model, effort, when: candidateWhen(candidates, c) };
    const plan = await isAiMember(app, userId) ? await memberAccountPlan(app, userId, out) : null;
    const reason = plan && plan.kind !== "ready" ? plan.reason : await excludedReason(app, plan?.profile ?? out);
    if (!reason) return [out];
    left?.push(`${await label({ profile: out.id, model: out.model, effort: out.effort })}：${reason}`);
    return [];
  });
}

/** What the chooser knows about one option right now: load, plan quota, a recent breakdown. */
async function state(app: App, p: AgentProfile, userId: string) {
  const parts = [`正在用 ${usedOf(app, p)}/${limitOf(app, p)}`];
  const q = await quotaView(app, p);
  const load = await loadOf(app, p);
  const spent = q?.windows.some(w => w.used >= 100 && (!w.model || p.model?.toLowerCase().includes(w.model)));
  if (q?.soft && spent) parts.push("额度用完");
  if (load) parts.push([load.loadPercent !== undefined && `负载 ${load.loadPercent}%`, load.queueSize !== undefined && `排队 ${load.queueSize} 人`,
    load.outQpm !== undefined && `输出 QPM ${load.outQpm}`, load.totalQpm !== undefined && `总 QPM ${load.totalQpm}`].filter(Boolean).join("·"));
  else if (q?.soft || q?.loadReadAt) parts.push("负载未知");
  if (q?.windows.length) parts.push(`额度 ${q.windows.map((w) => `${w.name}${w.model ? `(${w.model})` : ""} 已用 ${w.used}%${w.perDayLeft !== undefined ? `、每天约 ${w.perDayLeft}%` : ""}`).join("；")}`);
  if (q?.avoid) parts.push(`快用完了：${q.avoid}`);
  const cap = perDayOf(app, p);
  if (cap !== undefined) parts.push(`今天已用 ${await usedToday(app, p)}/${cap} 次`);
  const note = p.model ? (await probeFor(app, p, userId))?.modelNotes?.[p.model] : undefined;
  if (note) parts.push(`后端对这个模型的说明：${truncate(note, 120)}`);
  const down = await downReason(app, p);
  if (down) parts.push(`刚出过故障：${truncate(down, 80)}`);
  return parts.join("，");
}

/** Keys of the options, the most likely first (ties keep their place). */
function ranked(keys: string[], probabilities: Record<string, number>, first?: string) {
  const p = (k: string) => (k === first ? Infinity : probabilities[k] ?? -1);
  return keys.map((k, i) => ({ k, i })).sort((a, b) => p(b.k) - p(a.k) || a.i - b.i).map((x) => x.k);
}

/**
 * The AI this run should use and the order to go on in, or null when choosing did not run or
 * failed (the run keeps its own AI and the static order). `current` is what the run would use
 * otherwise (its profile, role or Agent 档案 setting). Never throws. Every outcome — chosen, kept,
 * not run and why — goes to `onRecord` for the run.
 */
export async function chooseAI(
  app: App,
  o: { scope?: PolicyScope; runId?: string; scene: ChooseScene; task: string; who: string; current: AgentProfile; accepts?: (profile: AgentProfile) => boolean | Promise<boolean>; userId: string; signal?: AbortSignal; onStatus?: (text: string) => void; onRecord?: (r: ChoiceRecord) => void;
    /** The run checks things with the protected commands (capabilities.ts prefersProtectedCommands): the backends that can run them go first, in the order chosen. */
    protectedCommands?: boolean; protectedCommandWrite?: boolean },
): Promise<ChooseResult | null> {
  const r = app.config.agents.routing;
  const current = await label({ profile: o.current.id, model: o.current.model, effort: o.current.effort });
  const scope = "scope" in o ? o.scope : policyScope(app, o.scene === "conversation" ? "ask" : undefined, o.who);
  const rejected: string[] = [];
  const repositoryCount = (await workRepos(app, o.runId ?? null)).length;
  const rejectReason = async (p: AgentProfile) => {
    const why = await backendEligibilityReason(app, p, { userId: o.userId, classId: scope?.purpose, repositoryCount, protectedCommands: o.protectedCommands, protectedCommandWrite: o.protectedCommandWrite }) ?? await policyReason(scope, p)
      ?? (o.accepts && !await o.accepts(p) ? "本次任务需要 omem 工具" : undefined);
    if (why) rejected.push(await label(pickOf(p)) + "（" + why + "）");
    return why;
  };
  const record = (x: Omit<ChoiceRecord, "scene" | "current">) => o.onRecord?.({ scene: o.scene, current, ai: pickOf(o.current), ...(scope && { class: scope.classId, className: scope.className, route: scope.route, scope: scope.groups.map(g => g.name), deny: scope.deny.map(d => d.selector), said: scope.said, excluded: [...new Set(rejected)] }), ...x });
  const skip = (reason: string) => {
    record({ outcome: "skipped", reason });
    return null;
  };
  const configuredGroups = scope && !scope.use.length ? await unrestrictedGroups(app, scope, o.current) : [];
  if (scope && (scope.use.length || scope.deny.length || scope.order === "fixed" || configuredGroups.length || ["coding", "review"].includes(scope.purpose))) {
    const listedAll = [o.current, ...await candidateProfiles(app, rejected, o.userId)];
    const catalog = allProfiles(app.config);
    const member = await isAiMember(app, o.userId) ? o.userId : undefined;
    const usable = async (p: AgentProfile): Promise<AgentProfile[]> => {
      const plan = member ? await memberAccountPlan(app, member, p, scope.memberOwn ? "prefer" : false) : null;
      const candidate = plan?.kind === "ready" ? plan.profile : p;
      if (await rejectReason(candidate) || plan && plan.kind !== "ready") return [];
      return [candidate];
    };
    const candidates = await seqFlatMap(listedAll, usable);
    const choose = scope.order === "choose" && !["coding", "review"].includes(scope.purpose)
      && r.automatic && (scope.use.length > 0 || r.choose[o.scene] !== "off");
    const eligible = await seqFlatMap(scope.use.length ? scope.groups : choose ? configuredGroups : [], async g => {
      const entries = await seqFlatMap(await profilesFor(app, g.items, catalog, !!app.config.agents.groups.find(x => x.id === g.id)?.spread, o.userId, scope.memberOwn), async x => { const ps = await usable(x.p); return x.available ? ps.map(p => ({ ...x, p })) : []; });
      return entries.length ? [{ id: g.id, name: g.name, items: entries.map(x => x.item), profiles: entries.map(x => x.p) }] : [];
    });
    await refreshLoads(app, [...candidates, ...eligible.flatMap(g => g.profiles)]);
    const ranking = choose && eligible.length > 1 ? await routeGroups(app, {
      classId: scope.classId, groups: await seqMap(eligible.slice(0, 3), async g => ({ ...g, items: await seqMap(g.items, async (item, i) => ({ ...item, status: await state(app, g.profiles[i], o.userId) })) })), task: o.task, conversation: o.scene === "conversation",
      runId: o.runId, signal: o.signal, guidance: (await memberAi(app, member)).guidance,
    }) : undefined;
    const ordered = [...(ranking?.order ?? []).flatMap(id => eligible.filter(g => g.id === id)),
      ...eligible.filter(g => !ranking?.order.includes(g.id))].flatMap(g => g.profiles);
    const rest = await seqFlatMap(await scopedProfiles(app, scope, candidates, true, o.userId), usable);
    const seen = new Set<string>();
    const listed = [...ordered, ...rest];
    const order = (o.protectedCommands ? await protectedFirst(listed, app, o.userId, !o.protectedCommandWrite) : listed).filter(p => {
      const key = JSON.stringify(pickOf(p));
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (!order.length) return skip("没有符合范围的 AI");
    const moved = order[0] !== listed.find(p => order.includes(p));
    const reason = (ranking?.reason ?? (scope.use.length ? "按组的先后" : "按范围内的默认先后")) + (moved ? PROTECTED_FIRST : "");
    const pick = pickOf(order[0]);
    record({ outcome: "chosen", ai: pick, picked: await label(pick), by: ranking?.by === "decision" ? "决策模型" : "设置", reason, order: await seqMap(order, p => label(pickOf(p))) });
    return { pick: { ...pick, reason }, order, reason, by: ranking?.by ?? "static" };
  }
  if (!r.automatic) return skip("设置里关了“允许按任务自动选择 AI”");
  const mode = r.choose[o.scene];
  if (mode === "off") return skip(`这类运行（${SCENE[o.scene]}）设成了“不选”`);
  if (!routingCandidates(app).length) return skip("任务选型里没有候选");
  const useDecision = await decisionReady(app, "choose-ai");
  if (!useDecision && mode !== "always") return skip("没有配置决策模型（设置 → 后端与模型 → 决策），这类运行只在有决策模型时选");
  const same = (p: AiPick) => p.profile === o.current.id && (p.model ?? "") === (o.current.model ?? "") && (p.effort ?? "") === (o.current.effort ?? "");
  // Options the run would not get anyway are not offered: left out (limit 0, quota spent, daily cap)
  // or set aside when a slot is taken (nearly spent, just broke down), so a pick is not overruled after
  // the fact. The run's own AI is always an option; when it is nearly spent its line says so.
  const left: string[] = [];
  // A member's run: their own account where they are logged in (its quota, its models), and no
  // backend the owner keeps to own accounts that they have not logged in to (agents/accounts.ts).
  const member = await isAiMember(app, o.userId) ? o.userId : undefined;
  const guidance = (await memberAi(app, member)).guidance;
  const status = async (p: AgentProfile) => {
    const plan = member ? await memberAccountPlan(app, member, p) : null;
    if (plan && plan.kind !== "ready") return plan.reason;
    const effective = plan?.profile ?? p;
    return [selectedMemberAccount(effective)?.reason, await state(app, effective, o.userId)].filter(Boolean).join("，");
  };
  const candidates = await seqFlatMap(await candidateProfiles(app, left, o.userId), async (c) => {
    if (same({ profile: c.id, model: c.model, effort: c.effort })) return [];
    const rejectedFor = await rejectReason(c);
    if (rejectedFor) {
      left.push(`${await label(pickOf(c))}：${rejectedFor}`);
      return [];
    }
    const plan = member ? await memberAccountPlan(app, member, c) : null;
    return plan ? plan.kind === "ready" ? [plan.profile] : [] : [c];
  });
  const currentPlan = member ? await memberAccountPlan(app, member, o.current) : null;
  await refreshLoads(app, [...(currentPlan ? currentPlan.kind === "ready" ? [currentPlan.profile] : [] : [o.current]), ...candidates]);
  const others = await seqFilter(candidates, async (c) => {
    const down = await downReason(app, c);
    const why = await quotaAvoid(app, c) ?? (down ? `刚出过故障：${truncate(down, 60)}` : null);
    if (why) left.push(`${await label({ profile: c.id, model: c.model, effort: c.effort })}：${why}`);
    return !why;
  });
  if (!others.length) {
    record({ outcome: "skipped", reason: `除了原来的 ${current}，没有现在能用的候选`, ...(left.length ? { left } : {}) });
    return null;
  }
  const strip = ({ when: _, ...p }: AgentProfile & { when: string }) => p as AgentProfile;
  const opts: Record<string, { pick: AiPick | null; profile: AgentProfile; text: string }> = {};
  const currentReason = await rejectReason(o.current);
  if (currentReason) left.push(`${current}：${currentReason}`);
  else opts.keep = { pick: null, profile: o.current, text: `按原来的设置用 ${current}（${await status(o.current)}）` };
  await seqEach(others, async (c, i) => {
    opts[`c${i + 1}`] = { pick: { profile: c.id, model: c.model, effort: c.effort }, profile: strip(c), text: `${await label({ profile: c.id, model: c.model, effort: c.effort })}：${c.when}（${await status(c)}）` };
  });
  const keys = Object.keys(opts);
  const options = Object.values(opts).map((v) => truncate(v.text, 200));
  const now = new Date().toLocaleString("zh-CN", { hour12: false, timeZone: app.config.timezone, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const material = {
    任务: truncate(o.task, 4000),
    由谁做: o.who,
    现在: now,
    ...(r.guidance.trim() ? { 本人的总体偏好: r.guidance.trim() } : {}),
    ...(guidance ? { 成员的选型偏好: guidance } : {}),
  };
  const instructions = "为这个任务选用哪个 AI，并排出先后（选中的用不了时按这个顺序换）。按本人的偏好" +
    (guidance ? "、成员写的选型偏好" : "") +
    "和每个候选的适用场景对照任务和时间。同样合适时选空闲、额度宽裕、已能运行的，快用完和刚出过故障的排到后面。拿不准就按原来的设置。";
  const nameOf = async (k: string) => (opts[k].pick ? await label(opts[k].pick!) : `原来的 ${current}`);
  const done = async (ranking: string[], given: string, by: OrderSource): Promise<ChooseResult> => {
    const order = o.protectedCommands ? [...await seqFilter(ranking, k => runsProtectedCommands(opts[k].profile, app, o.userId, !o.protectedCommandWrite)), ...await seqFilter(ranking, async k => !await runsProtectedCommands(opts[k].profile, app, o.userId, !o.protectedCommandWrite))] : ranking;
    const reason = given + (order[0] !== ranking[0] ? PROTECTED_FIRST : "");
    const pick = opts[order[0]].pick;
    record({ outcome: pick ? "chosen" : "kept", ...(pick ? { ai: pick, picked: await label(pick) } : {}), by: by === "decision" ? "决策模型" : "通用模型", reason, options, order: await seqMap(order, nameOf), ...(left.length ? { left } : {}) });
    return { pick: pick ? { ...pick, reason } : null, order: order.map((k) => opts[k].profile), by, reason };
  };
  if (useDecision) {
    try {
      const d = await decide(app, material, { type: "choice", instructions, options: Object.fromEntries(Object.entries(opts).map(([k, v]) => [k, v.text])) }, { task: "choose-ai", signal: o.signal, timeoutMs: 20_000 });
      if (d && opts[d.choice]) return await done(ranked(keys, d.probabilities, d.choice), describeDecision(d, Object.fromEntries(await seqMap(Object.entries(opts), async ([k, v]) => [k, v.pick ? await label(v.pick) : "按原来的设置"]))), "decision");
      if (mode !== "always") {
        record({ outcome: "failed", by: "决策模型", reason: "决策模型没有给出选择，按原来的设置", options });
        return null;
      }
    } catch (e) {
      const why = (e as Error).message.slice(0, 160);
      if (mode !== "always") {
        record({ outcome: "failed", by: "决策模型", reason: `出错：${why}`, options });
        return null;
      }
      o.onStatus?.(`决策模型选 AI 出错（${why}），改由通用模型选`);
    }
  }
  const { askModel } = await import("./oneshot.ts");
  const prompt = [
    `${instructions}只输出 JSON：{"order": ["最先用的选项键", "其次", "…"], "reason": "一句中文理由"}，每个选项键都排进去。`,
    "",
    ...Object.entries(material).map(([k, v]) => `${k}：${v}`),
    "",
    "选项：",
    ...Object.entries(opts).map(([k, v]) => `- ${k}：${v.text}`),
  ].join("\n");
  const v = jsonIn<{ order?: unknown; choice?: string; reason?: string }>(await askModel(app, prompt, { task: "choose-ai", timeoutMs: 60_000, signal: o.signal, userId: o.userId, memberRouting: !!member }).catch(() => null));
  const given = [...(Array.isArray(v?.order) ? v!.order : []), v?.choice].filter((k): k is string => typeof k === "string" && !!opts[k]);
  if (!given.length) {
    record({ outcome: "failed", by: "通用模型", reason: "没有给出可用的选择，按原来的设置", options });
    return null;
  }
  const order = [...new Set([...given, ...keys])];
  return done(order, `通用模型：${truncate(String(v?.reason ?? ""), 120)}`, "general");
}

/**
 * The order to go on in for a run that did not go through the chooser (its AI was named, choosing
 * is off, no decision model for it) once its AI cannot take it: the decision model ranks what is left
 * by the owner's routing notes, once per kind of run and set of options for a while (not once per
 * failure), else the static order as it is. Never throws.
 */
const ORDER_TTL = 10 * 60_000;
const orders = new WeakMap<App, Map<string, { at: number; keys: string[]; reason: string }>>();
export async function fallbackOrder(
  app: App,
  o: { scope?: PolicyScope; scene: ChooseScene; who: string; from: AgentProfile; why: string; options: AgentProfile[]; userId: string; signal?: AbortSignal; now?: number },
): Promise<{ order: AgentProfile[]; by: OrderSource; reason: string }> {
  const r = app.config.agents.routing;
  const scope = "scope" in o ? o.scope : policyScope(app, o.scene === "conversation" ? "ask" : undefined, o.who);
  o = { ...o, options: await seqFilter(o.options, async p => !await policyReason(scope, p)) };
  const keep = (reason: string) => ({ order: o.options, by: "static" as const, reason });
  if (scope && (scope.order === "fixed" || scope.use.length || scope.deny.length || (await unrestrictedGroups(app, scope, o.from)).length)) return keep("按组的先后");
  if (o.options.length < 2) return keep("只剩一个可换的");
  const guidance = (await memberAi(app, o.userId)).guidance;
  const candidates = routingCandidates(app);
  if (!r.automatic || (!guidance && !r.guidance.trim() && !candidates.some((c) => c.when.trim()))) return keep("没有选型说明");
  if (!await decisionReady(app, "fallback-order")) return keep("没有配置决策模型");
  const names = await seqMap(o.options, (p) => label({ profile: p.id, model: p.model, effort: p.effort }));
  const key = JSON.stringify([o.scene, o.who, names, o.userId, guidance]);
  const now = o.now ?? Date.now();
  let cache = orders.get(app);
  if (!cache) { cache = new Map(); orders.set(app, cache); }
  const hit = cache.get(key);
  const byKeys = (ks: string[]) => ks.map((k) => o.options[Number(k.slice(1))]);
  if (hit && now - hit.at < ORDER_TTL) return { order: byKeys(hit.keys), by: "decision", reason: hit.reason };
  const when = (p: AgentProfile) => {
    const fits = (c: Candidate) => c.profile === p.id && (!c.effort || c.effort === p.effort);
    // The model's own line before the backend's.
    const c = candidates.find((c) => fits(c) && c.model === p.model) ?? candidates.find((c) => fits(c) && !c.model);
    return c ? candidateWhen(candidates, c) : "（不在候选里：档案的其他后端或兜底）";
  };
  const opts = Object.fromEntries(await seqMap(o.options, async (p, i) => [`o${i}`, `${names[i]}：${when(p)}（${await state(app, p, o.userId)}）`]));
  const material = {
    由谁做: o.who,
    原来的: await label({ profile: o.from.id, model: o.from.model, effort: o.from.effort }),
    为什么换: truncate(o.why, 300),
    现在: new Date(now).toLocaleString("zh-CN", { hour12: false, timeZone: app.config.timezone, weekday: "short", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }),
    ...(r.guidance.trim() ? { 本人的总体偏好: r.guidance.trim() } : {}),
    ...(guidance ? { 成员的选型偏好: guidance } : {}),
  };
  try {
    const d = await decide(app, material, { type: "choice", instructions: "原来的 AI 现在用不了，要换一个接手。按本人的偏好、成员的选型偏好和每项适用场景排序；同样合适时选空闲的、额度宽裕的，不选快用完和刚出过故障的。", options: opts }, { task: "fallback-order", signal: o.signal, timeoutMs: 20_000 });
    if (!d || !opts[d.choice]) return keep("决策模型没有给出顺序");
    const keys = ranked(Object.keys(opts), d.probabilities, d.choice);
    const reason = describeDecision(d, Object.fromEntries(Object.keys(opts).map((k, i) => [k, names[i]])));
    cache.set(key, { at: now, keys, reason });
    return { order: byKeys(keys), by: "decision", reason };
  } catch (e) {
    return keep(`决策模型出错：${(e as Error).message.slice(0, 120)}`);
  }
}

const SCENE: Record<ChooseScene, string> = { conversation: "和助手的对话", rules: "规则交给的 Agent", tasks: "交办和后台任务" };

/** One line for the run page: what the choice was, or why there was none. */
export function choiceText(r: ChoiceRecord): string {
  if (r.class) {
    const range = r.scope?.length ? r.scope.join("、") : "全部 AI";
    const scope = range + (r.deny?.length ? "（不用 " + r.deny.join("、") + "）" : "") + (r.said?.length ? "，依据「" + r.said.at(-1) + "」" : "");
    const next = r.order?.slice(1) ?? [];
    const detail = !r.scope?.length && !r.excluded?.length ? choiceText({ ...r, class: undefined }) :
      "用 " + (r.picked ?? r.current) + "（" + r.reason + "）" + (next.length ? "；用不了依次换 " + next.join("、") : "");
    return [(r.className ?? (isBuiltinClass(r.class) ? runClasses[r.class].name : "自定义类别")) + " · 范围：" + scope, detail,
    r.excluded?.length && "没进范围的：" + r.excluded.join("、")].filter(Boolean).join("\n");
  }
  const then = r.order && r.order.length > 1 ? `；用不了时依次换 ${r.order.slice(1).join("、")}` : "";
  if (r.outcome === "chosen") return `自动选 AI：${r.picked}（${r.reason}）${then}`;
  if (r.outcome === "kept") return `自动选 AI：按原来的设置用 ${r.current}（${r.reason}）${then}`;
  if (r.outcome === "failed") return `自动选 AI 没有选成，用原来的 ${r.current}（${r.by ? `${r.by}：` : ""}${r.reason}）`;
  return `没有自动选 AI，用 ${r.current}：${r.reason}`;
}

/** The record as a run event: a status line (shown like any other) carrying the details. */
export const choiceEvent = (r: ChoiceRecord) => ({ type: "status" as const, text: choiceText(r), choice: r });

export const aiLabel = label;
