import { seqMap } from "../../core/seq.ts";
import { checkItemActions } from "./steps/check-items.ts";
import { rulesEnabled } from "./module/activation.ts";
import { requireCategory, ruleOrigin } from "../../kernel/agent/ai/categories.ts";
import { policyScope } from "../../kernel/agent/prompt/ai-policy.ts";
import type { App } from "../../core/app.ts";
import { getSpace } from "../../core/spaces.ts";
import { getThread } from "../../kernel/agent/session/threads.ts";
import { all, one, run, dbEvent } from "../../core/db.ts";
import { deleteSchedule, upsertSchedule } from "../../kernel/runs/scheduler.ts";
import { HttpError, json, newId, now, stableJson } from "../../core/util.ts";
import { readAgentSpec, requireGuestSpec } from "../../kernel/agent/prompt/specs.ts";
import { validateExecution } from "../../kernel/agent/execution.ts";
import { requireTemplate } from "../../kernel/agent/answer/files.ts";
import { fieldsOf } from "./conditions.ts";
import { checkWaitRule } from "./fast.ts";
import { ruleInputSchema, type Rule, type RuleAction, type RuleInput, type Temporary } from "./types.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { findUser, OWNER, personalSpaceId } from "../../core/users.ts";
import { ruleVisible } from "./visibility.ts";
import { ownRuleStop } from "./members/personal.ts";
export { checkFollowUpTrigger, maySetFollowUp, requireRuleSlot } from "./members/personal.ts";
import { forgetRunAs, syncRunAs } from "./run-as.ts";
import { can, isOwner } from "../../kernel/identity/permissions.ts";
import { moveRuleWorkFiles } from "../../context/sources/work.ts";
import { pickedSection } from "../../context/wiki/outline/asked.ts";
import { pluginObjectKind } from "../../kernel/modules/plugins/catalog/objects.ts";
import { extend, extensions } from "../../kernel/modules/extension-points.ts";
import { getContext } from "../intake/listen.ts";
import { probeExists } from "./probes/probe-key.ts";

type Row = {
  space_id: string | null;
  conversation_id: string | null;
  id: string;
  name: string;
  description: string;
  enabled: number;
  trigger: string;
  conditions: string | null;
  judge: string;
  judge_with: string | null;
  actions: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  hits: number;
  last_fired_at: string | null;
  temporary: string | null;
  origin: string | null;
  user_id: string | null;
};

const toRule = (r: Row): Rule => ({
  id: r.id,
  origin: r.origin ? json(r.origin, null) : null,
  ...(r.user_id ? { userId: r.user_id } : {}),
  spaceId: r.space_id ?? undefined,
  conversationId: r.conversation_id ?? undefined,
  name: r.name,
  description: r.description,
  enabled: !!r.enabled,
  trigger: { waitMinutes: 0, unless: [], ...json(r.trigger, { event: "message" as const, once: "event" as const }) },
  conditions: r.conditions ? json(r.conditions, null) : null,
  judge: r.judge as Rule["judge"],
  judgeWith: r.judge_with === "general" ? "general" : "decision",
  actions: json(r.actions, []),
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  hits: r.hits,
  lastFiredAt: r.last_fired_at,
  temporary: r.temporary ? json(r.temporary, null) : null,
});

/** A document change has no chat or message: its fields, and actions that need no chat. */
function checkDocRule(r: ReturnType<typeof ruleInputSchema.parse>) {
  const doc = r.trigger.event === "doc";
  if (!doc && (r.trigger.docs?.length || r.trigger.pollMinutes)) throw new HttpError(400, "只有“文档变化”规则能列出要盯的文档");
  const fields = r.conditions ? fieldsOf(r.conditions) : [];
  if (!doc) {
    const docFields = fields.filter((f) => /^(doc|change)\./.test(f));
    if (docFields.length) throw new HttpError(400, `${[...new Set(docFields)].join("、")} 只用于“文档变化”规则`);
    return;
  }
  const bad = fields.filter((f) => !/^(doc|change)\./.test(f));
  if (bad.length) throw new HttpError(400, `文档变化规则只能用文档和变化的字段，不能用 ${[...new Set(bad)].join("、")}`);
  if (r.trigger.waitMinutes || r.trigger.unless.length) throw new HttpError(400, "文档变化规则没有群里的讨论：不能等待回应或按讨论跳过；要晚点再做用“延时”");
  const allowed = new Set(["notify", "delay", "check", "script", "probe", "context", "create-item", "start-flow"]);
  // Like a schedule: the agent may post only into the conversation the rule names (发到).
  if (r.actions.some((a) => !allowed.has(a.type) && !(a.type === "agent" && !a.ownTopic && a.reply !== "silent")))
    throw new HttpError(400, "文档变化规则没有群：只能交给 Agent（不开话题、不静默排查）、交给关注、通知本人、建事项、开始流程、延时、模型判断或执行脚本");
  if (!r.conversationId && r.actions.some((a) => a.type === "agent" && (a.reply !== "none" || a.failureTo === "chat")))
    throw new HttpError(400, "文档变化规则要回复时，先选发到哪个会话；不回复就选“只告诉我”");
}

/**
 * An object's change of state (a merge request merged) has no chat either: the object fields, a kind
 * that exists now with its own states, and the actions a document change may have.
 */
function checkObjectRule(r: ReturnType<typeof ruleInputSchema.parse>) {
  const object = r.trigger.event === "object";
  if (!object && (r.trigger.objectKind || r.trigger.objectStatuses?.length || r.trigger.objectChanges)) throw new HttpError(400, "只有“对象状态变化”规则能选对象类型、状态和变化");
  const fields = r.conditions ? fieldsOf(r.conditions) : [];
  if (!object) {
    const objectFields = fields.filter((f) => f.startsWith("object."));
    if (objectFields.length) throw new HttpError(400, `${[...new Set(objectFields)].join("、")} 只用于“对象状态变化”规则`);
    return;
  }
  const bad = fields.filter((f) => !f.startsWith("object."));
  if (bad.length) throw new HttpError(400, `对象状态变化规则只能用对象的字段，不能用 ${[...new Set(bad)].join("、")}`);
  if (r.trigger.objectStatuses?.length && !r.trigger.objectKind) throw new HttpError(400, "选了状态要先选是哪种对象");
  if (r.trigger.objectKind) {
    const def = pluginObjectKind(r.trigger.objectKind);
    if (!def) throw new HttpError(400, `没有这种对象：${r.trigger.objectKind}；装了对应的插件才有`);
    const unknown = (r.trigger.objectStatuses ?? []).filter((s) => !Object.hasOwn(def.statuses, s));
    if (unknown.length) throw new HttpError(400, `${def.label}没有这些状态：${unknown.join("、")}`);
  }
  if (r.trigger.waitMinutes || r.trigger.unless.length) throw new HttpError(400, "对象状态变化规则没有群里的讨论：不能等待回应或按讨论跳过；要晚点再做用“延时”");
  const allowed = new Set(["notify", "delay", "check", "script", "probe", "context", "create-item", "start-flow"]);
  if (r.actions.some((a) => !allowed.has(a.type) && !(a.type === "agent" && !a.ownTopic && a.reply !== "silent")))
    throw new HttpError(400, "对象状态变化规则没有群：只能交给 Agent（不开话题、不静默排查）、交给关注、通知本人、建事项、开始流程、延时、模型判断或执行脚本");
  if (!r.conversationId && r.actions.some((a) => a.type === "agent" && (a.reply !== "none" || a.failureTo === "chat")))
    throw new HttpError(400, "对象状态变化规则要回复时，先选发到哪个会话；不回复就选“只告诉我”");
}

/**
 * Something inside omem (a run ended, an item changed state…) has no chat either: the omem fields, at
 * least one kind of event, and the actions a document change may have.
 */
function checkOmemRule(r: ReturnType<typeof ruleInputSchema.parse>) {
  const omem = r.trigger.event === "omem";
  const fields = r.conditions ? fieldsOf(r.conditions) : [];
  if (!omem) {
    if (r.trigger.omemTypes?.length) throw new HttpError(400, "只有“omem 里发生的事”规则能选事件");
    const own = fields.filter((f) => f.startsWith("omem."));
    if (own.length) throw new HttpError(400, `${[...new Set(own)].join("、")} 只用于“omem 里发生的事”规则`);
    return;
  }
  if (!r.trigger.omemTypes?.length) throw new HttpError(400, "“omem 里发生的事”规则至少选一种事件");
  const bad = fields.filter((f) => !f.startsWith("omem."));
  if (bad.length) throw new HttpError(400, `“omem 里发生的事”规则只能用 omem 的字段，不能用 ${[...new Set(bad)].join("、")}`);
  if (r.trigger.waitMinutes || r.trigger.unless.length) throw new HttpError(400, "“omem 里发生的事”规则没有群里的讨论：不能等待回应或按讨论跳过；要晚点再做用“延时”");
  const allowed = new Set(["notify", "delay", "check", "script", "probe", "context", "create-item", "start-flow"]);
  if (r.actions.some((a) => !allowed.has(a.type) && !(a.type === "agent" && !a.ownTopic && a.reply !== "silent")))
    throw new HttpError(400, "“omem 里发生的事”规则没有群：只能交给 Agent（不开话题、不静默排查）、交给关注、通知本人、建事项、开始流程、延时、模型判断或执行脚本");
  if (!r.conversationId && r.actions.some((a) => a.type === "agent" && (a.reply !== "none" || a.failureTo === "chat")))
    throw new HttpError(400, "“omem 里发生的事”规则要回复时，先选发到哪个会话；不回复就选“只告诉我”");
}

/** A meeting has no chat or message; the meeting action needs a meeting. */
async function checkMeetingRule(app: App, r: ReturnType<typeof ruleInputSchema.parse>) {
  const meeting = r.trigger.event === "meeting";
  if (!meeting && r.actions.some((a) => a.type === "meeting-bot")) throw new HttpError(400, "“拉机器人入会”只用于“会议”触发的规则");
  if (!meeting) return;
  if (r.actions.some((a) => a.type !== "meeting-bot" && a.type !== "notify" && !(a.type === "agent" && !a.ownTopic && a.reply === "none")))
    throw new HttpError(400, "会议规则没有群和消息：只能拉机器人入会、通知本人，或交给 Agent（只告诉我）");
  if (r.trigger.waitMinutes || r.trigger.unless.length) throw new HttpError(400, "会议规则不能等待回应或按讨论跳过");
  const bad = r.conditions ? fieldsOf(r.conditions).filter((f) => !f.startsWith("meeting.")) : [];
  if (bad.length) throw new HttpError(400, `会议规则只能用会议的字段，不能用 ${[...new Set(bad)].join("、")}`);
  for (const a of r.actions) {
    if (a.type !== "meeting-bot") continue;
    const channel = extensions("assistantChannels").find((candidate) => candidate.id === "lark");
    if (channel) {
      const known = new Set(["main", ...channel.bindings(app).map((b) => b.id)]);
      const unknown = a.bots.filter((b) => !known.has(b));
      if (unknown.length) throw new HttpError(400, `没有这些飞书机器人：${unknown.join("、")}（main 是主机器人，其余写 lark.bots 的 id）`);
    }
    if (a.answer && !a.bots.length) throw new HttpError(400, "在会中回答问题需要至少拉一个机器人进会");
    if (a.spec && a.spec !== "assistant") readAgentSpec(app, a.spec);
    if (a.space) await getSpace(app, a.space);
  }
}

/** The shared rules. Someone's own (`user_id`, members/personal.ts) are theirs alone: `ownRuleRows` and `ruleById` read those. */
export async function listRules(app: App, opts: { enabledOnly?: boolean; spaces?: string[] | null } = {}): Promise<Rule[]> {
  return (await all<Row>(app.db, `select * from rules where user_id is null ${opts.enabledOnly ? "and enabled=1" : ""} ${opts.spaces ? "and (space_id is null or space_id in (select value from json_each(?)))" : ""} order by created_at`, ...(opts.spaces ? [JSON.stringify(opts.spaces)] : []))).map(toRule);
}

/** A person's own rules, or everyone's enabled ones (to see whose an event is for). */
export async function ownRuleRows(app: App, of: { userId: string } | { enabledOnly: true }): Promise<Rule[]> {
  return ("userId" in of ? await all<Row>(app.db, "select * from rules where user_id = ? order by created_at", of.userId)
    : await all<Row>(app.db, "select * from rules where user_id is not null and enabled = 1 order by created_at")).map(toRule);
}

/** Any rule, a person's own too: for carrying on what one started. Whoever shows it checks whose it is. */
export async function ruleById(app: App, id: string): Promise<Rule | null> {
  const row = await one<Row>(app.db, "select * from rules where id = ?", id);
  return row ? toRule(row) : null;
}

export async function findRule(app: App, id: string) {
  const rule = await ruleById(app, id);
  return rule && !rule.userId ? rule : null;
}

export async function getRule(app: App, id: string): Promise<Rule> {
  const r = await findRule(app, id);
  if (!r) throw new HttpError(404, "规则不存在");
  return r;
}

export type RuleSaveInput = RuleInput & { id?: string; temporary?: Temporary };
type SaveOptions = { /** Someone's own rule (members/personal.ts, which has checked it): theirs alone, and nobody confirms it. */ forUser?: string; reconfirm?: boolean; ownerAsked?: boolean; origin?: Rule["origin"]; allowed?: Set<string> | null;
  /** Whether the owner named this AI in the turn that saves the rule (kernel/tools/named-ai.ts). */
  namedAi?: (ai: { profile: string; model?: string }) => boolean | Promise<boolean> };

export async function saveRule(app: App, input: RuleSaveInput, by: "user" | "agent" = "user", actor?: string, opts: SaveOptions = {}): Promise<Rule> {
  return (await persistRule(app, input, by, actor, opts)).rule;
}

/** Check the stored rule before writing either its new state or its schedule. */
export async function persistRule(app: App, input: RuleSaveInput, by: "user" | "agent", actor?: string, opts: SaveOptions = {}) {
  const existing = input.id ? await ruleById(app, input.id) : null;
  if (existing && existing.userId !== opts.forUser) throw new HttpError(404, "规则不存在");
  if (existing && opts.allowed && !ruleVisible(existing, opts.allowed)) throw new HttpError(404, "没有这条规则");
  if (existing?.origin && "kind" in existing.origin && (!opts.origin || !("kind" in opts.origin) || opts.origin.contextId !== existing.origin.contextId))
    throw new HttpError(409, "这是持续跟进的规则：在规则页改它，或用 save_situation");
  const r = ruleInputSchema.parse(input);
  if (opts.allowed && !ruleVisible(r, opts.allowed)) throw new HttpError(403, "不能访问这条规则涉及的空间");
  // Saved by the owner on the rules page.
  const own = by === "user" && actor === OWNER && !input.temporary;
  if (!own && r.actions.some((a) => a.type === "script"))
    throw new HttpError(403, "带脚本的规则只能由本人在规则页保存：脚本在这台机器上执行");
  // 完全访问 is the owner's decision on the rules page; an agent saving the rule keeps what was there.
  if (!own) {
    const before = input.id ? await one<{ actions: string }>(app.db, "select actions from rules where id = ?", input.id) : undefined;
    const had = (before ? JSON.parse(before.actions) as RuleAction[] : []).filter((a) => a.type === "agent" && a.fullAccess).map((a) => (a as { spec: string }).spec);
    for (const a of r.actions) {
      if (a.type !== "agent") continue;
      if (a.fullAccess && !had.includes(a.spec)) throw new HttpError(403, "完全访问只能由本人在规则页打开：打开后这条规则的命令不进沙箱、不经审批");
      // Left out by an agent's edit: the owner's choice stays.
      if (a.fullAccess === undefined && had.includes(a.spec)) a.fullAccess = true;
    }
    // Whose identity it may use is the owner's to list (each person still agrees on a card): a member's
    // agent cannot add anyone; the owner's own agent may, in the turn the owner asked for it.
    const prior = before ? JSON.parse(before.actions) as RuleAction[] : [];
    const listed = prior.flatMap((a) => (a.type === "agent" ? a.runAs ?? [] : []));
    const anyone = prior.some((a) => a.type === "agent" && a.runAsAnyone);
    for (const a of r.actions) {
      if (a.type !== "agent") continue;
      const added = (a.runAs ?? []).some((u) => !listed.includes(u)) || (a.runAsAnyone && !anyone);
      const personal = actor && opts.forUser === actor && !a.runAsAnyone && await can(app, actor, "rules.delegation.use");
      if (added && ((!personal && actor !== OWNER) || input.temporary)) throw new HttpError(403, "以谁的身份运行只能由本人指定（规则页，或本人在对话里要求的这一轮）");
    }
    // Where a rule forwards to (and may add the bot or make a group as the owner) is the owner's pick too.
    const target = (a: Extract<RuleAction, { type: "forward" }>) => (a.to.kind === "origin" ? "origin" : a.to.chatId);
    const targets = (before ? JSON.parse(before.actions) as RuleAction[] : []).flatMap((a) => (a.type === "forward" ? [target(a)] : []));
    for (const a of r.actions) if (a.type === "forward" && !targets.includes(target(a)) && !(opts.ownerAsked && !input.temporary)) throw new HttpError(403, "转发的目标要本人亲自指定（规则页，或本人在对话里要求的这一轮）：可能要以本人身份拉机器人进群或建群");
  }
  // Inserting a notification or moving a step must not reset the owner's category.
  const priorAgents = existing?.actions.filter(a => a.type === "agent") ?? [];
  for (const a of r.actions) {
    if (a.type !== "agent") continue;
    if (!own) {
      const prior = priorAgents.find(p => p.spec === a.spec && p.task === a.task) ?? priorAgents.find(p => p.spec === a.spec);
      if (prior) priorAgents.splice(priorAgents.indexOf(prior), 1);
      if (a.category && a.category !== prior?.category) throw new HttpError(403, "只有本人能在规则页指定任务类别");
      a.category = prior?.category;
    }
    if (a.category) requireCategory(app.config.agents.policy, a.category);
  }
  // An AI the owner picked themself goes past the AI rules; one an agent wrote in does not, whatever it claims.
  const picked = existing?.actions.flatMap((a) => (a.type === "agent" && a.ai && a.aiNamed ? [stableJson([a.spec, a.ai])] : [])) ?? [];
  for (const a of r.actions) if (a.type === "agent")
    a.aiNamed = !!a.ai && (own || picked.includes(stableJson([a.spec, a.ai])) || !input.temporary && !!await opts.namedAi?.(a.ai)) || undefined;
  if (r.actions.some((a) => a.type === "forward") && r.trigger.event !== "message") throw new HttpError(400, "转发只用于“新消息”触发：要有一条消息可转发");
  for (const a of r.actions) if (a.type === "forward" && a.to.kind !== "origin" && !a.to.chatId) throw new HttpError(400, "转发要选一个目标会话");
  checkWaitRule(r);
  if (r.trigger.fast && r.trigger.event !== "message") throw new HttpError(400, "快速检查只用于新消息规则");
  if (r.actions.at(-1)?.type === "delay") throw new HttpError(400, "延时后面要有动作");
  if (r.actions.at(-1)?.type === "check") throw new HttpError(400, "模型判断后面要有动作：它决定后面的动作做不做");
  if (r.spaceId) await getSpace(app, r.spaceId);
  if (r.conversationId && (await getThread(app, r.conversationId)).userId !== "owner") throw new HttpError(403, "只能投递到本人的会话");
  // Probes are named, saved by the owner (rules/probes.ts): a rule may only name ones that exist.
  for (const n of r.actions.flatMap((a) => (a.type === "probe" ? [a.name] : a.type === "agent" ? a.probes ?? [] : [])))
    if (!await probeExists(app, n)) throw new HttpError(400, `预查库里没有「${n}」：先在预查页保存它`);
  for (const a of r.actions) {
    if (a.type === "guest") requireGuestSpec(app, a.spec);
    if (a.type === "agent") for (const field of ["template", "docTemplate"] as const)
      requireTemplate(app, a[field], field, existing?.actions.flatMap(x => x.type === "agent" ? x[field] ?? [] : []).find(id => id === a[field]));
    // One set before stays, even if the section is gone since: the rule then starts as if none were set.
    if (a.type === "agent" && a.section && !existing?.actions.some(x => x.type === "agent" && x.section === a.section))
      a.section = (await pickedSection(app, opts.forUser ?? actor ?? (await hostAccount(app)).userId, a.section, a.space ?? r.spaceId)).ref;
    if (a.type === "agent" || a.type === "watch") {
      if (a.type === "agent" && a.space) await getSpace(app, a.space);
      // The backend must exist and offer the model and effort (checked against its last detection).
      if (a.type === "agent" && a.ai) await validateExecution(app, { ...a.ai, source: "user", reason: `规则「${r.name}」指定` }, actor ?? (await hostAccount(app)).userId, false, policyScope(app, "agent", undefined, a.spec === "assistant" ? undefined : readAgentSpec(app, a.spec), ruleOrigin(r.trigger.event, a.category)), !!a.aiNamed);
      if (a.type === "agent" && a.runAs) {
        if (a.runAs.includes(OWNER)) throw new HttpError(400, "以谁的身份运行只列成员：本人的身份不用列");
        for (const u of a.runAs) if (!await findUser(app, u)) throw new HttpError(400, `没有这个成员：${u}`);
      }
    }
    if (a.type === "context") {
      const c = await getContext(app, a.context);
      if (!c || c.kind === "default") throw new HttpError(400, `没有这个关注：${a.context}（交给关注要选一个已有的关注）`);
      if (c.kind === "situation" && ((actor && actor !== c.userId) || a.adopt)) throw new HttpError(403, "只有本人的规则能交给本人的持续跟进，持续跟进不收编群");
    }
  }
  const prevTemp = input.id ? (await one<{ temporary: string | null }>(app.db, "select temporary from rules where id = ?", input.id))?.temporary : null;
  if (r.actions.some((a) => a.type === "wake") && !input.temporary && !prevTemp) throw new HttpError(400, "“唤醒”只用于 Agent 设的临时规则（wake 的 on_message）");
  // Every meeting the owner joins is a reasonable rule (the card asks first), so is every change of the
  // documents a rule lists; every message is not.
  const everyListedDoc = r.trigger.event === "doc" && !!r.trigger.docs?.length;
  if (r.judge !== "ai" && !r.conditions && !["schedule", "meeting", "member-added", "object", "omem"].includes(r.trigger.event) && !everyListedDoc)
    throw new HttpError(400, r.trigger.event === "doc" ? "文档变化规则要么列出盯哪些文档，要么写条件（或交给 AI 判断）" : "按条件判断需要条件；没有条件就选“交给 AI 判断”，或先从规则原话生成条件");
  if (r.trigger.event === "schedule" && !r.trigger.cron) throw new HttpError(400, "定时规则需要 cron，例如 0 9 * * 1-5");
  if (r.trigger.event === "schedule" && r.actions.some((a) => a.type === "invite-bot" || a.type === "capture" || a.type === "watch" || (a.type === "agent" && a.ownTopic)))
    throw new HttpError(400, "定时规则没有具体的群或消息：只能交给 Agent（不开话题）或通知本人");
  if (r.trigger.event === "schedule" && (r.trigger.waitMinutes || r.trigger.unless.length || r.actions.some((a) => a.type === "agent" && a.reply === "silent")))
    throw new HttpError(400, "定时规则没有具体的讨论：不能等待回应、不能按“本人已在处理/已有人回复”跳过，也不能静默排查");
  if (r.trigger.event === "schedule" && !r.conversationId && r.actions.some(a => a.type === "agent" && (["auto", "draft"].includes(a.reply) || a.failureTo === "chat"))) throw new HttpError(400, "定时规则要回复时，先选发到哪个会话；不回复就选“只告诉我”");
  await checkMeetingRule(app, r);
  checkDocRule(r);
  checkObjectRule(r);
  checkOmemRule(r);
  await checkItemActions(app, r);
  const at = now();
  const id = input.id ?? newId("rule");
  const prev = input.id ? await one<Row>(app.db, "select * from rules where id = ?", input.id) : undefined;
  // A member's new or stopped rule waits for the owner; so does an enabled one a member moves to another space
  // (its runs then work in that space): the owner looks at it again before it runs there.
  const moved = !!prev && (prev.space_id ?? null) !== (r.spaceId ?? null);
  const needsOwnerConfirmation = !opts.forUser && (!prev?.enabled || moved || (!!opts.reconfirm && r.enabled)) && actor !== undefined && !await isOwner(app, actor);
  if (needsOwnerConfirmation) r.enabled = false;
  await run(
    app.db,
    `insert into rules(id, name, description, enabled, trigger, conditions, judge, judge_with, actions, created_by, created_at, updated_at, temporary, space_id, conversation_id, origin, user_id) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     on conflict(id) do update set name = excluded.name, description = excluded.description, enabled = excluded.enabled, trigger = excluded.trigger,
       conditions = excluded.conditions, judge = excluded.judge, judge_with = excluded.judge_with, actions = excluded.actions, updated_at = excluded.updated_at, temporary = coalesce(excluded.temporary, rules.temporary), space_id = excluded.space_id, conversation_id = excluded.conversation_id, origin = case when json_extract(excluded.origin,'$.kind') = 'situation' then excluded.origin else coalesce(rules.origin,excluded.origin) end`,
    id,
    r.name,
    r.description,
    r.enabled ? 1 : 0,
    JSON.stringify(r.trigger),
    r.conditions ? JSON.stringify(r.conditions) : null,
    r.judge,
    r.judgeWith,
    JSON.stringify(r.actions),
    prev?.created_by ?? by,
    prev?.created_at ?? at,
    at,
    input.temporary ? JSON.stringify(input.temporary) : null,
    r.spaceId ?? null,
    r.conversationId ?? null,
    opts.origin ? JSON.stringify(opts.origin) : null,
    opts.forUser ?? null,
  );
  // What earlier firings left (reports, lists it keeps) follows the rule into its new space.
  if (prev && r.spaceId && prev.space_id !== r.spaceId) await moveRuleWorkFiles(app, id, r.spaceId);
  // A schedule rule runs from the scheduler like the built-in tasks (schedule id rule:<id>).
  if (r.trigger.event === "schedule") await upsertSchedule(app, { id: `rule:${id}`, kind: "rule", cron: r.trigger.cron!, config: { ruleId: id }, enabled: r.enabled });
  else if (prev && JSON.parse(prev.trigger).event === "schedule") await deleteSchedule(app, `rule:${id}`);
  const saved = (await ruleById(app, id))!;
  ruleChanged(app, saved);
  await syncRunAs(app, saved, existing);
  return { rule: saved, needsOwnerConfirmation };
}

/** Someone's own rule is told only to those who may open their personal space. */
const ruleChanged = (app: App, rule: Rule) => queueMicrotask(() => dbEvent(() => app.emit({ type: "changed", entity: "rule", id: rule.id, spaceId: rule.userId ? personalSpaceId(rule.userId) : rule.spaceId })));

export async function deleteRule(app: App, id: string, situationId?: string, forUser?: string) {
  const rule = await ruleById(app, id);
  if (!rule || rule.userId !== forUser) throw new HttpError(404, "规则不存在");
  if (rule.origin && "kind" in rule.origin && rule.origin.contextId !== situationId) throw new HttpError(409, "这是持续跟进的规则：在规则页删除它");
  await run(app.db, "delete from rules where id = ?", id);
  if (await one(app.db, "select 1 from schedules where id = ?", `rule:${id}`)) await deleteSchedule(app, `rule:${id}`);
  await run(app.db, "delete from rule_handled where rule_id = ?", id);
  await forgetRunAs(app, id);
  ruleChanged(app, rule);
}

/** Claim an event for a rule; false when it was handled before (by the other source, say). */
export async function claimEvent(app: App, ruleId: string, key: string) {
  return (await run(app.db, "insert or ignore into rule_handled(rule_id, key, at) values(?,?,?)", ruleId, key, now())).changes === 1;
}
/**
 * A message someone sent to the bot itself (@-mentioned it): the bot answers it directly, so
 * rules step aside — whichever path (bot or capture) brings the message to them later.
 */
const ADDRESSED = "@bot";
export async function markAddressed(app: App, key: string) {
  await claimEvent(app, ADDRESSED, key);
}
export async function addressed(app: App, key: string) {
  return !!await one(app.db, "select 1 from rule_handled where rule_id = ? and key = ?", ADDRESSED, key);
}
/** Whether any shared rule took this event (claimed it, to act now or after a wait). Someone's own rule takes it only for them. */
export async function claimedByRule(app: App, key: string) {
  if (!rulesEnabled()) return false;
  return !!await one(app.db, "select 1 from rule_handled h left join rules r on r.id=h.rule_id where h.key = ? and h.rule_id != ? and r.user_id is null and coalesce(json_extract(r.origin, '$.kind'), '') != 'situation'", key, ADDRESSED);
}
/**
 * Events the rules are judging right now, in this process (by event key; engine.ts marks them).
 * 有人找你 starts on a message only after the rules had their say on it (src/loops/mentions/mentions.ts):
 * taken by a rule, it steps aside; so a rule's model and the triage never both judge one message.
 */
const judging = new Map<string, number>();
export function startJudging(key: string) {
  judging.set(key, (judging.get(key) ?? 0) + 1);
}
export async function endJudging(app: App, key: string) {
  const n = (judging.get(key) ?? 1) - 1;
  if (n > 0) judging.set(key, n);
  else if (judging.delete(key)) await app.events.emit("rules-judged", key);
}
export function rulesJudging(key: string) {
  return judging.has(key);
}

type RuleClaim = { rule: string; ruleId: string; key: string; waiting: boolean; firingId?: number; failed?: boolean };
/**
 * The rule that took a message, for 有人找你 (src/loops/mentions/mentions.ts), which steps aside for it: one
 * that fired on it (whatever its actions; a skip because the owner or someone else was already on it
 * counts too), followed up on it in a topic its agent spoke in, or claimed it and is still at it —
 * waiting (a queued rule-fire run) or acting. A rule that did not match is not here; nor one whose
 * wait ended with the model saying no (claimed, no firing, its rule-fire run over). A rule that
 * fired but none of whose actions worked comes back marked `failed`.
 * `chatKey` (`chat:<id>`): a rule firing once per chat counts from `since` (the message's time) on.
 */
export async function ruleClaim(app: App, key: string, chatKey: string | null, since: string | null): Promise<RuleClaim | null> {
  if (!rulesEnabled()) return null;
  type Claim = Pick<RuleClaim, "rule" | "ruleId" | "key">;
  const fired = await all<Claim & { firingId: number; results: string }>(app.db,
    `select r.name as rule, r.id as ruleId, f.event_key as key, f.id as firingId, f.results from rule_firings f join rules r on r.id = f.rule_id
      where r.user_id is null and coalesce(json_extract(r.origin, '$.kind'), '') != 'situation' and (f.event_key in (?, ?) or (f.event_key = ? and f.at >= ?)) order by f.id desc limit 5`,
    key, `follow:${key}`, chatKey, since);
  // A firing none of whose actions worked did nothing with the message (`failed`): for the caller to weigh.
  const nothingDone = (results: string) => {
    const list = json<{ ok?: boolean }[]>(results, []);
    return list.length > 0 && list.every((x) => x.ok === false);
  };
  const firing = ({ rule, ruleId, key, firingId }: typeof fired[number]) => ({ rule, ruleId, key, firingId, waiting: false });
  const stands = fired.find((f) => !nothingDone(f.results));
  if (stands) return firing(stands);
  // 等待只查原消息和会话，不查 follow，也不筛 origin。现状如此，统一见后续切片。
  const pending = await one<Claim>(app.db,
    `select r.name as rule, h.rule_id as ruleId, h.key from rule_handled h join rules r on r.id = h.rule_id
      where r.enabled = 1 and r.user_id is null and (h.key = ? or (h.key = ? and h.at >= ?))
        and exists (select 1 from runs where kind = 'rule-fire' and status in ('queued','running')
                     and json_extract(input, '$.ruleId') = h.rule_id and json_extract(input, '$.key') = h.key)
      limit 1`,
    key, chatKey, since);
  if (pending) return { ...pending, waiting: true };
  return fired.length ? { ...firing(fired[0]), failed: true } : null;
}

/** 处理记录还要展示已停用的规则和持续跟进的信号规则。 */
const ruleClaims = {
  addressed, claimedByRule, ruleClaim,
  name: async (app: App, id: string) => (await one<{ name: string }>(app.db, "select name from rules where id = ?", id))?.name ?? id,
  own: async (app: App, id: string) => !!await one(app.db, "select 1 from rules where id = ? and user_id is not null", id),
  /** Why someone's own rule may do nothing more at this moment, for what it started earlier; null to go on. */
  async ownStop(app: App, id: string) {
    const rule = await ruleById(app, id);
    return !rule ? "这条规则已经删掉了" : !rule.enabled ? "这条规则停用了" : await ownRuleStop(app, rule);
  },
  async history(app: App, key: string) {
    const rows = await all<{ rule_id: string; at: string }>(app.db, "select h.rule_id, h.at from rule_handled h left join rules r on r.id = h.rule_id where h.key in (?, ?) and r.user_id is null limit 20", key, `follow:${key}`);
    return seqMap(rows, async r => ({
      ruleId: r.rule_id, at: r.at, direct: r.rule_id === ADDRESSED,
      fired: r.rule_id === ADDRESSED ? undefined : await one<{ reason: string; results: string }>(app.db,
        "select reason, results from rule_firings where rule_id = ? and event_key in (?, ?) order by id desc limit 1", r.rule_id, key, `follow:${key}`),
    }));
  },
  async claimedKeys(app: App, keys: string[]) {
    return (await all<{ key: string }>(app.db, `select distinct h.key from rule_handled h left join rules r on r.id = h.rule_id where h.key in (${keys.map(() => "?").join(",")}) and r.user_id is null`, ...keys)).map(r => r.key);
  },
};

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints { ruleClaims: typeof ruleClaims }
}
extend("rules", "ruleClaims", ruleClaims);

export async function releaseEvent(app: App, ruleId: string, key: string) {
  await run(app.db, "delete from rule_handled where rule_id = ? and key = ?", ruleId, key);
}

export type Firing = { id: number; ruleId: string; eventKey: string; at: string; summary: string; judgedBy: string; reason: string; results: { action: string; ok: boolean; detail: string; runId?: string }[] };

/** Log a firing; a skipped one (the owner was already on it, someone answered) is logged but not counted. */
export async function recordFiring(app: App, f: Omit<Firing, "id" | "at">, opts: { skipped?: boolean } = {}) {
  const at = now();
  await run(app.db, "insert into rule_firings(rule_id, event_key, at, summary, judged_by, reason, results) values(?,?,?,?,?,?,?)", f.ruleId, f.eventKey, at, f.summary, f.judgedBy, f.reason, JSON.stringify(f.results));
  if (!opts.skipped) await run(app.db, "update rules set hits = hits + 1, last_fired_at = ? where id = ?", at, f.ruleId);
}

export async function listFirings(app: App, ruleId: string, limit = 50): Promise<Firing[]> {
  return (await all<{ id: number; rule_id: string; event_key: string; at: string; summary: string; judged_by: string; reason: string; results: string }>(
    app.db,
    "select * from rule_firings where rule_id = ? order by id desc limit ?",
    ruleId,
    limit,
  )).map((r) => ({ id: r.id, ruleId: r.rule_id, eventKey: r.event_key, at: r.at, summary: r.summary, judgedBy: r.judged_by, reason: r.reason, results: json(r.results, []) }));
}

/** Enabled rules whose trigger or conditions name this chat (its id, or its name), one line each: what the owner set up for it. */
export async function rulesNaming(app: App, chatId: string, title?: string | null, limit = 5): Promise<string> {
  return (await listRules(app, { enabledOnly: true }))
    .filter((r) => {
      const c = JSON.stringify([r.trigger, r.conditions]);
      return c.includes(chatId) || (!!title && title.length >= 2 && c.includes(title));
    })
    .slice(0, limit)
    .map((r) => `「${r.name}」：${r.description.replace(/\s+/g, " ").slice(0, 300)}`)
    .join("\n");
}
