import { seqFilter, seqMap } from "../../../core/seq.ts";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { allProfiles, prepareConfigSave, saveConfig, type AgentProfile, type Config } from "../../../core/config.ts";
import { classPolicySchema, classSchema, policySchema } from "../ai/ai-policy-schema.ts";
import { HttpError, now, sha256 } from "../../../core/util.ts";
import { withinTx } from "../../../core/db.ts";
import { personalSpaceId } from "../../../core/users.ts";
import { decisionMakers } from "../../identity/decisions.ts";
import { runBeneficiary, runReadScope } from "../../identity/run-subjects.ts";
import { requireHostJob } from "../../identity/space-jobs.ts";
import { audit } from "../../identity/permissions.ts";
import type { ViewComponent } from "../../asks/ui-blocks.ts";
import { createAsk, registerAskAction, type Ask } from "../../asks/asks.ts";
import { createRun, getRun, runUser, setRunOutput, type RunContext } from "../run/runs.ts";
import { groupPick, matchesSelector, policyReason, policyScope, policyUsage, validatePolicy, type PolicyAI } from "./ai-policy.ts";
import { categoryCatalog, categoryName } from "../ai/categories.ts";
import { runClass, runClasses, type RunClass } from "../run/run-classes.ts";
import { modelFamily } from "../backends/families.ts";
import { userProbe, effortsFor } from "../../../loops/improve/probe.ts";
import { backendAvailable } from "../backends/availability.ts";
import { aiLine, modelLabel } from "../ai/model-names.ts";

export const policyText = z.string().trim().min(1).max(8000);
const refs = z.array(z.string().trim().min(1).max(300)).max(100);
const changeSchema = z.object({
  class: classSchema, addUse: refs.optional(), removeUse: refs.optional(),
  addDeny: refs.optional(), removeDeny: refs.optional(),
  order: z.enum(["fixed", "choose"]).optional(), strict: z.boolean().optional(),
}).strict();
const quotes = z.array(z.string().trim().min(1).max(8000)).max(20).default([]);
const draftSchema = z.object({
  changes: z.array(changeSchema).max(Object.keys(runClasses).length + 64),
  unmatched: quotes,
  prefer: quotes,
}).strict();
export const proposalArgs = z.object({
  text: policyText.optional().describe("主助手原样转交本人的一句话"),
  draft: draftSchema.optional().describe("只给规则起草运行，按类别增减 use 和 deny。prefer 放只表示倾向（优先、尽量、可考虑）的原话，不改规则；unmatched 放没有对应设置的原话"),
}).strict();
type Draft = z.infer<typeof draftSchema>;

// A preview is tied to the rules and group definitions it described.
const revision = (config: Config) => sha256(JSON.stringify([config.agents.policy, config.agents.groups]));
function checkRevision(config: Config, expected: unknown) {
  if (revision(config) !== expected) throw new HttpError(409, "AI 规则或分组已经改过，请重新生成预览");
}

const policyDecision = (ownerId: string) => ({ action: "settings.ai.edit", ownerId } as const);

async function checkEditor(app: App, userId: string) {
  if (!(await decisionMakers(app, policyDecision(userId))).includes(userId)) throw new HttpError(403, "起草规则需要查看和编辑 AI 设置的权限");
  return personalSpaceId(userId);
}

export async function startPolicyDraft(app: App, text: string, userId: string, parentId: string | null = null) {
  const spaceId = await checkEditor(app, userId);
  if (parentId && (await runUser(app, (await getRun(app, parentId)).id) !== userId || await runBeneficiary(app, parentId) !== userId))
    throw new HttpError(403, "只能从自己的运行起草 AI 规则");
  return createRun(app, { kind: "ai-policy-draft", title: "起草 AI 规则", userId, spaceId, parentId,
    input: { text: policyText.parse(text), spaces: [spaceId] } });
}

async function draftEditor(app: App, runId: string, caller?: string) {
  const job = await getRun(app, runId);
  const userId = await runUser(app, runId);
  const spaceId = await checkEditor(app, userId);
  // Drafts queued by earlier versions ran for the installer without recording a space.
  if (job.spaceId === null) await requireHostJob(app, job);
  if (job.kind !== "ai-policy-draft" || (caller !== undefined && caller !== userId) ||
      (job.spaceId !== null && job.spaceId !== spaceId) || !(await runReadScope(app, runId, [spaceId])).length)
    throw new HttpError(403, "这份 AI 规则草稿与发起人或空间不符");
  return { userId, spaceId, job };
}

async function answerEditor(app: App, ask: Ask) {
  if (!ask.runId || !ask.answeredBy || ask.userId !== ask.answeredBy) throw new HttpError(403, "只有发起人能处理这份 AI 规则草稿");
  return (await draftEditor(app, ask.runId, ask.answeredBy)).userId;
}

async function backendModels(app: App, p: AgentProfile, userId: string) {
  const items = app.config.agents.groups.flatMap(g => g.items).filter(i => i.profile === p.id);
  const probe = await userProbe(app, userId, p.id);
  return [...new Set([p.model, ...(p.keyModels ?? []), ...(probe?.models ?? []), ...items.map(i => i.model)].filter((m): m is string => !!m))];
}

export async function runPolicyDraft(ctx: RunContext) {
  const { app, run } = ctx;
  const { userId, spaceId } = await draftEditor(app, run.id);
  if (run.output.askId) return;
  const strong = await groupPick(app, "strong", userId, policyScope(app, run.kind));
  if (!strong) throw new HttpError(409, "强组在当前范围内没有可用的 AI，请在设置里检查强组");
  const backends = await seqMap(await seqFilter(allProfiles(app.config), p => backendAvailable(p, app.home, app, userId)), async p => ({
    id: p.id, name: p.name, models: await backendModels(app, p, userId), modelNames: (await userProbe(app, userId, p.id))?.modelNames,
  }));
  await ctx.output({ revision: revision(app.config) });
  const { runRole } = await import("../run/runner.ts");
  await draftEditor(app, run.id, userId);
  await runRole(app, {
    role: "ai-policy-writer", spaceId, userId, spaces: [spaceId], readScope: [spaceId], runId: run.id,
    requiredTools: ["propose_ai_policy"], execution: { ...strong, source: "flow", reason: "强组起草 AI 规则" },
    signal: ctx.signal, onEvent: e => ctx.event(e.type, e),
    task: [`本人原话：\n${run.input.text}`, `类别：${JSON.stringify(categoryCatalog(app.config.agents.policy))}`,
      `组：${JSON.stringify(app.config.agents.groups)}`, `可用的 AI：${JSON.stringify(backends)}`,
      `设置里另外指定的 AI：${JSON.stringify(pinnedAIs(app).map(({ label, classId, pick }) => ({ label, class: classId, ...pick })))}`,
      `当前规则：${JSON.stringify(app.config.agents.policy)}`].join("\n\n"),
  });
  if (!(await getRun(app, run.id)).output.askId) throw new Error("强组没有提交规则草稿，请换个说法重试");
}

const editRefs = (old: string[], add: string[] = [], remove: string[] = []) =>
  [...new Set([...old.filter(s => !remove.includes(s)), ...add])];

function applyDraft(config: Config, draft: Draft) {
  const policy = structuredClone(config.agents.policy);
  const changed = new Set<RunClass>();
  if (new Set(draft.changes.map(c => c.class)).size !== draft.changes.length) throw new HttpError(400, "同一类别的改动请合成一条");
  for (const c of draft.changes) {
    const old = policy.classes[c.class] ?? classPolicySchema.parse({ order: policyScope({ config }, undefined, undefined, { class: c.class })!.order });
    const next = { ...old, use: editRefs(old.use, c.addUse, c.removeUse), deny: editRefs(old.deny, c.addDeny, c.removeDeny),
      order: c.order ?? old.order, strict: c.strict ?? old.strict };
    if (JSON.stringify(next) === JSON.stringify(old)) continue;
    changed.add(c.class);
    policy.classes[c.class] = next;
  }
  const parsed = policySchema.parse(policy);
  validatePolicy({ config }, parsed);
  return { policy: parsed, changed };
}

async function preview(app: App, draft: Draft, userId: string) {
  const { policy, changed } = applyDraft(app.config, draft);
  const proposed = { config: { ...app.config, agents: { ...app.config.agents, policy } } };
  const usage = await policyUsage(app);
  const profiles = new Map(allProfiles(app.config).map(p => [p.id, p]));
  const history = usage.map(u => ({
    class: u.class, count: u.count, ai: { ...profiles.get(u.profile), id: u.profile, model: u.model, effort: u.effort },
  }));
  const groups = app.config.agents.groups.flatMap(g => g.items);
  const catalog: PolicyAI[] = [...profiles.values()];
  for (const p of profiles.values()) {
    const probe = await userProbe(app, userId, p.id);
    for (const model of await backendModels(app, p, userId)) {
      catalog.push({ ...p, model, effort: model === p.model ? p.effort : undefined });
      for (const effort of effortsFor(probe, model)) catalog.push({ ...p, model, effort });
    }
  }
  for (const i of groups) {
    const base = profiles.get(i.profile);
    if (base) catalog.push({ ...base, model: i.model ?? base.model, effort: i.effort ?? (i.model && i.model !== base.model ? undefined : base.effort) });
  }
  catalog.push(...history.map(h => h.ai));
  for (const change of draft.changes) {
    for (const ref of [...(change.addUse ?? []), ...(change.addDeny ?? [])]) {
      if (ref.startsWith("ai:") && !catalog.some(p => matchesSelector(ref, p))) throw new HttpError(400, "没有这个后端、模型和强度的组合：" + ref);
    }
  }
  const view: ViewComponent[] = [];
  for (const id of changed) {
    const before = policyScope(app, undefined, undefined, { class: id })!;
    const after = policyScope(proposed, undefined, undefined, { class: id })!;
    const rule = policy.classes[id]!;
    const affected = (await seqFilter(history, async h => h.class === id && !await policyReason(before, h.ai) && await policyReason(after, h.ai)))
      .reduce((total, h) => total + h.count, 0);
    // One sentence per setting inside the class's box: a fields block draws as half-width tiles with the value
    // under its label (lark-send.ts), which suits numbers, not a rule read as a sentence.
    const lines = [];
    if (JSON.stringify(before.use) !== JSON.stringify(after.use)) lines.push(`可选范围：${(await seqMap(rule.use, ref => refText(app, ref, userId))).join(" → ") || "不限"}`);
    if (before.order !== after.order) lines.push(`顺序：${rule.order === "fixed" ? "按上面的先后" : "由决策模型选择"}`);
    if (before.strict !== after.strict) lines.push(`范围内都用不了时：${rule.strict ? "排队等待" : "沿用普通兜底设置"}`);
    lines.push(`近 7 天有 ${affected} 次选择的 AI 将被移出范围。`);
    // A list: the web reads the text as Markdown without soft line breaks; Feishu draws it line by line either way.
    view.push({ type: "callout", tone: "info", title: categoryName(app.config.agents.policy, id), text: lines.map(line => "- " + line).join("\n") });
    for (const selector of rule.deny) {
      const single = { ...after, use: [], deny: [{ selector, rule: "" }] };
      const matches = await seqMap(await seqFilter(catalog, ai => policyReason(single, ai)), ai => aiLine({ profile: ai.id, model: ai.model, effort: selector.startsWith("ai:") ? ai.effort : undefined }));
      const labels = [...new Set(matches)];
      view.push({ type: "fold", title: `不用 ${await selectorText(app, selector, catalog, userId)}（${labels.length} 项）`, text: labels.map(label => "- " + label).join("\n") || "当前没有匹配的 AI", open: labels.length <= 3 });
    }
    const removed = (app.config.agents.policy.classes[id]?.deny ?? []).filter(s => !rule.deny.includes(s));
    if (removed.length) view.push({ type: "markdown", text: "取消排除：" + (await seqMap(removed, s => selectorText(app, s, catalog, userId))).join("、") });
  }
  // An AI fixed elsewhere in the settings (the long-task follow-up, a role's default) that the new rules would refuse.
  const blocked = await seqFilter(pinnedAIs(app), async ({ classId, ai }) => changed.has(classId)
    && !await policyReason(policyScope(app, undefined, undefined, { class: classId })!, ai)
    && await policyReason(policyScope(proposed, undefined, undefined, { class: classId })!, ai));
  if (blocked.length) view.push({ type: "callout", tone: "warning", title: "设置里指定的这些 AI 会被新规则挡住",
    text: (await seqMap(blocked, async b => `- ${b.label}：${await aiWords(app, userId, b.pick)}（${categoryName(app.config.agents.policy, b.classId)}）`)).join("\n") });
  if (!changed.size) view.push({ type: "markdown", text: "没有可保存的规则变更。" });
  if (draft.prefer.length) view.push({ type: "callout", tone: "info", title: "这些是倾向，没有写成规则",
    text: draft.prefer.map(s => "- " + s).join("\n") + "\n\n决策模型在范围内排先后时参考总体偏好。要一定做到，请说“只用”或“别用”。" });
  if (draft.unmatched.length) view.push({ type: "callout", tone: "warning", title: "这些要求没有对应的设置", text: draft.unmatched.map(s => "- " + s).join("\n") });
  return { view, changed };
}

type AiPick = { profile: string; model?: string; effort?: string };
/** AIs the owner fixed outside the rules: the long-task follow-up and the per-role defaults. */
function pinnedAIs(app: App) {
  const profiles = new Map(allProfiles(app.config).map(p => [p.id, p]));
  const pins: { label: string; classId: RunClass; pick: AiPick }[] = [];
  const supervisor = app.config.longTasks.supervisor;
  if (supervisor) pins.push({ label: "长任务跟进用的 AI", classId: "supervise", pick: supervisor });
  for (const [role, profile] of Object.entries(app.config.agents.roles)) {
    const classId = runClass(undefined, role);
    if (classId) pins.push({ label: `角色 ${role} 的默认 AI`, classId, pick: { profile, ...app.config.agents.roleModels[role]?.[profile] } });
  }
  return pins.flatMap(({ pick, ...pin }) => {
    const base = profiles.get(pick.profile);
    if (!base) return [];
    const model = pick.model ?? base.model;
    const effort = pick.effort ?? (pick.model && pick.model !== base.model ? undefined : base.effort);
    return [{ ...pin, pick, ai: { ...base, model, effort } as PolicyAI }];
  });
}

const plainName = (name: string) => name.replace(/\s*[(（](ACP|CLI|命令行)[)）]\s*$/i, "");
/** “Codex · gpt-6.2-astra · xhigh”, as the settings page says it (web/src/modules/agent/lib/ai-policy.ts aiText). */
async function aiWords(app: App, userId: string | undefined, p: AiPick, all?: { model: string; effort: string }) {
  const profile = allProfiles(app.config).find(x => x.id === p.profile);
  const parts = [profile?.name ? plainName(profile.name) : p.profile];
  if (p.model) parts.push((await userProbe(app, userId, p.profile))?.modelNames?.[p.model] ?? await modelLabel(p.model, p.profile));
  else if (all) parts.push(all.model);
  if (p.effort) parts.push(p.effort);
  else if (all && p.model) parts.push(all.effort);
  return parts.join(" · ");
}
const parseRef = (value: string): AiPick => {
  const [profile, model, effort] = value.split("·").map(x => x.trim());
  return { profile, model: model || undefined, effort: effort || undefined };
};
/** A `use` entry: a group by its name, or one AI in words. */
async function refText(app: App, ref: string, userId: string) {
  if (ref.startsWith("ai:")) return aiWords(app, userId, parseRef(ref.slice(3)));
  return app.config.agents.groups.find(g => g.id === ref)?.name ?? ref;
}

const FAMILY_NAMES: Record<string, string> = {
  google: "Gemini", anthropic: "Claude", openai: "GPT", deepseek: "DeepSeek", doubao: "豆包", qwen: "通义千问",
  zhipu: "GLM", moonshot: "Kimi", xai: "Grok", meta: "Llama", mistral: "Mistral", minimax: "MiniMax",
};
/** A deny selector the way the settings page says it (web/src/modules/agent/lib/ai-policy.ts selectorText): the owner reads the card, not the rule syntax. */
export async function selectorText(app: App, selector: string, catalog: PolicyAI[], userId?: string) {
  const at = selector.indexOf(":");
  const type = selector.slice(0, at);
  const value = selector.slice(at + 1).trim();
  if (type === "backend" || type === "login") {
    const same = catalog.filter(p => matchesSelector(selector, p));
    const best = same.find(p => !p.keyRef && !p.peer && !/-cli$/.test(p.id)) ?? same[0];
    const name = best && allProfiles(app.config).find(p => p.id === best.id)?.name;
    const said = name ? plainName(name) : best?.id || value;
    return type === "login" ? `你登录的 ${said}` : `${said}（全部模型）`;
  }
  if (type === "model") {
    const family = modelFamily({ model: value }) ?? value;
    return `${FAMILY_NAMES[family] ?? value} 系列模型`;
  }
  if (type === "ai") return aiWords(app, userId, parseRef(value), { model: "全部模型", effort: "全部强度" });
  if (type === "key") return `API key「${app.config.ai.providers.find(k => k.id === value)?.name || value}」生成的后端`;
  return selector;
}

export async function submitPolicyDraft(app: App, runId: string, caller: string, draft: Draft) {
  const { userId, job: r } = await draftEditor(app, runId, caller);
  if (r.output.askId) return String(r.output.askId);
  checkRevision(app.config, r.output.revision);
  const { view, changed } = await preview(app, draft, userId);
  const text = String(r.input.text);
  const labels = [...(changed.size ? ["确认"] : []), "改一下", "不改"];
  return withinTx(app.db, async () => {
    const ask = await createAsk(app, { runId, conversationId: null, userId, decision: policyDecision(userId),
      question: text,
      options: labels.map(label => ({ label })), allowText: false,
      ui: { view, head: { title: "AI 规则预览", tag: { text: "待确认", tone: "warning" } } },
      context: { handler: "ai-policy-proposal", text, draft, revision: r.output.revision },
    });
    await setRunOutput(app, runId, { askId: ask.id });
    return ask.id;
  });
}

registerAskAction("ai-policy-proposal", async (app, ask, ctx) => {
  const userId = await answerEditor(app, ask);
  const choice = ask.options[ask.choice ?? -1]?.label;
  if (choice === "不改") return "已保留原规则。";
  const text = policyText.parse(ctx.text);
  if (choice === "改一下") {
    await createAsk(app, { runId: ask.runId, conversationId: null, userId, decision: policyDecision(userId), allowText: false, question: "把希望采用的完整规则再写一遍。\n\n原话：" + text,
      ui: { fields: [{ id: "text", type: "textarea", label: "修改后的规则", required: true, ...(text.length <= 4000 ? { default: text } : {}) }], submitLabel: "重新预览" },
      context: { handler: "ai-policy-revise" } });
    return "已打开修改卡，提交后会生成新预览。";
  }
  if (choice !== "确认") throw new HttpError(400, "请选择如何处理这份提案");
  // Include another process's settings changes before checking the preview and applying its delta.
  const current = prepareConfigSave(app.config, app.home).candidate;
  checkRevision(current, ctx.revision);
  const { policy, changed } = applyDraft(current, draftSchema.parse(ctx.draft));
  const at = now();
  for (const id of changed) policy.classes[id]!.said.push({ text, at });
  const next = { ...current, agents: { ...current.agents, policy } };
  await saveConfig(next, app.home, candidate => validatePolicy({ config: candidate }, candidate.agents.policy));
  Object.assign(app.config, next);
  await audit(app, userId, "settings.update", "settings", { changes: { ai: ["agents.policy"] }, askId: ask.id });
  return "已保存 AI 规则和你的原话。";
});

registerAskAction("ai-policy-revise", async (app, ask) => {
  const userId = await answerEditor(app, ask);
  await startPolicyDraft(app, policyText.parse(ask.value?.text ?? ask.answer), userId, ask.runId);
  return "已提交修改后的原话，等强组生成新预览。";
});

/** Read the original confirmation receipt without duplicating its save path. */
export function policyDraftResult(ask: Ask) {
  if (ask.status === "pending") return "pending";
  if (ask.status === "cancelled") return "withdrawn";
  if (ask.result === "已保存 AI 规则和你的原话。") return "applied";
  return ask.options[ask.choice ?? -1]?.label === "改一下" ? "withdrawn" : "rejected";
}
