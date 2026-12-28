import { seqFilter, seqFind, seqFlatMap, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, withinTx } from "../../../core/db.ts";
import { findSpace } from "../../../core/spaces.ts";
import { accessibleSpaces, activeUser, canWrite, findUser, personalSpaceId } from "../../../core/users.ts";
import { HttpError, json } from "../../../core/util.ts";
import { readerAccessNow, readerChats } from "../../../kernel/identity/chat-readers.ts";
import { audit, can, isOwner } from "../../../kernel/identity/permissions.ts";
import { sourceReadable } from "../../../kernel/identity/visibility.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import { pluginObjectKinds } from "../../../kernel/modules/plugins/catalog/objects.ts";
import { ruleContext } from "../channel-points.ts";
import { describe, fieldsOf } from "../conditions.ts";
import { ruleGroups } from "../destinations.ts";
import { rulesEnabled } from "../module/activation.ts";
import { deleteRule, listFirings, ownRuleRows, persistRule, ruleById, type Firing } from "../store.ts";
import { FIELDS, OMEM_TYPE_LABEL, ruleInputSchema, type OmemType, type Rule, type RuleAction } from "../types.ts";
import { ruleScope, ruleVisible } from "../visibility.ts";

/**
 * A person's own rules (docs/v2/loops/own-rules.md): the same table, engine and records as the shared ones, but only
 * what they can see themselves triggers one (sight.ts), it works as them on their own quota, and what comes of it is
 * theirs alone. Nobody confirms it, so what it may do is kept to a short list, checked here for the page and the tool.
 */
const MAX_RULES = 32;
type Definition = ReturnType<typeof ruleInputSchema.parse>;
type AgentAction = Extract<RuleAction, { type: "agent" }>;

/** A captured document they may read: through its space, or as Feishu lets them. */
export const readsDoc = async (app: App, userId: string, sourceId: string) =>
  await sourceReadable(app, userId, sourceId) || !!await readerAccessNow(app, userId, sourceId);

/** What of omem's own events one may be about: their runs, reviews, items and flows, and the metrics they may see. */
export const OWN_OMEM_TYPES: readonly OmemType[] = ["run.done", "run.failed", "review.done", "code.applied", "code.discarded", "item.created", "item.status", "flow.stage", "metric.crossed", "metric.back"];
/** Fields a group message has for them. Who else is in the group is read with the host's login, so not those. */
const MESSAGE_FIELDS = /^(chat\.(id|name|kind)|sender\.(name|email|kind)|message\.)/;
/** A condition field some trigger of theirs has. */
export const ownField = (field: string) => MESSAGE_FIELDS.test(field) || /^(doc|change|object|omem)\./.test(field);

export const mayOwnRules = async (app: App, userId: string) => {
  const user = await findUser(app, userId);
  return activeUser(user) && user.kind === "person" && !await isOwner(app, userId) && await can(app, userId, "rules.own");
};
/** With models too: an agent, a 关注, a model's judgement, a rule written from one sentence. */
export const mayOwnAiRules = async (app: App, userId: string) => await mayOwnRules(app, userId) && await can(app, userId, "rules.own.ai");

/** A follow-up has a fixed action. Its trigger is evaluated in the creator's own event stream. */
export async function maySetFollowUp(app: App, userId: string, spaceId: string) {
  const space = await findSpace(app, spaceId);
  if (!space || space.kind === "worktree" || !await canWrite(app, userId, spaceId) || !await can(app, userId, "items.edit", spaceId)) return false;
  if (await isOwner(app, userId)) return true;
  if (!await can(app, userId, "rules.own.ai")) return false;
  return space.kind === "personal" ? await mayOwnRules(app, userId)
    : await can(app, userId, "rules.space.edit", spaceId) || await can(app, userId, "rules.edit");
}

/** Use the same trigger validation as a personal rule without allowing the compiler to choose its action. */
export async function checkFollowUpTrigger(app: App, userId: string, spaceId: string, start: Pick<Rule, "trigger" | "conditions">) {
  if (!await maySetFollowUp(app, userId, spaceId)) throw new HttpError(403, "没有权限在这个空间设置持续跟进");
  if (!await isOwner(app, userId)) await checkOwnRule(app, userId, ruleInputSchema.parse({
    name: "持续跟进", description: "持续跟进的开始条件", trigger: start.trigger, conditions: start.conditions, judge: "code", actions: [{ type: "notify" }],
  }));
}

const usesAi = (r: Pick<Rule, "judge" | "actions">) => r.judge !== "code" || r.actions.some((a) => ["agent", "context", "check"].includes(a.type));

/** Why this rule of someone's does nothing now, for their page and before anything it does; null when it runs. */
export async function ownRuleStop(app: App, rule: Pick<Rule, "judge" | "actions" | "origin"> & { userId?: string }): Promise<string | null> {
  const userId = rule.userId!;
  if (!rulesEnabled()) return "规则模块关着";
  if (!activeUser(await findUser(app, userId))) return "账号停用了";
  if (rule.origin && "kind" in rule.origin && rule.origin.kind === "situation") {
    const context = await extensions("watchContexts")[0]?.getContext(app, rule.origin.contextId);
    return context?.userId === userId && context.spaceId && await maySetFollowUp(app, userId, context.spaceId)
      ? null : "持续跟进的规则或空间权限已变化";
  }
  if (!await mayOwnRules(app, userId)) return "你管自己规则的权限被收回了";
  if (usesAi(rule) && !await mayOwnAiRules(app, userId)) return "这条规则要用 AI，你在自己的规则里用 AI 的权限被收回了";
  if (rule.actions.some(a => a.type === "agent" && a.runAs?.length) && !await can(app, userId, "rules.delegation.use"))
    return "这条规则需要申请使用成员账号的权限";
  const lost = await seqFind(rule.actions.flatMap((a) => (a.type === "agent" && a.space ? [a.space] : [])), async (space) => !await canWrite(app, userId, space));
  return lost ? `你不能再往空间「${(await findSpace(app, lost))?.name ?? lost}」里写了` : null;
}

/** The 关注 of their own a rule may hand something to. */
export const ownContexts = async (app: App, userId: string) =>
  (await seqFlatMap(extensions("watchContexts"), (w) => w.listContexts(app, { activeOnly: true, userId }))).filter((c) => c.kind === "place" && c.userId === userId);

async function checkAgent(app: App, userId: string, r: Definition, a: AgentAction) {
  if (a.spec !== "assistant") throw new HttpError(403, "自己的规则只能交给主助手");
  if (a.category) throw new HttpError(403, "自己的规则按触发方式选任务类别");
  if (a.runAs?.length) {
    if (!await can(app, userId, "rules.delegation.use") || a.runAs.includes(userId) || !a.task?.trim() || a.task.length > 500)
      throw new HttpError(403, "申请借用成员账号需要相应权限、明确名单和不超过 500 字的任务说明");
  }
  if (a.fullAccess || a.runAsAnyone || (a.runAsFor && !a.runAs?.length) || a.handover || a.firstLook || a.probes?.length || a.firstTo || a.allowUrgent || a.allowPrivate || a.ai)
    throw new HttpError(403, "自己的规则不能完全访问、使用名单外的身份、接手访客、先跑预查、加急、发只给某些人看的消息或指定用哪个 AI");
  if (a.reply === "silent" || a.failureTo === "chat") throw new HttpError(403, "自己的规则不能静默排查，失败也只告诉你");
  if (a.reply !== "none" && r.trigger.event !== "message") throw new HttpError(400, "只有群消息触发的规则能在群里回复，其他的只把结论给你");
  if (a.space && !await canWrite(app, userId, a.space)) throw new HttpError(403, "没有这个空间，或你不能往里面写");
}

/** The page and the tool save through here: what is not on the list is refused, whatever the page left out. */
async function checkOwnRule(app: App, userId: string, r: Definition) {
  if (usesAi(r) && !await mayOwnAiRules(app, userId)) throw new HttpError(403, "你的规则现在只能通知自己。要交给助手、交给关注或请模型判断，请实例主人给你“自己的规则里用 AI”");
  if (!["message", "doc", "object", "omem", "schedule"].includes(r.trigger.event)) throw new HttpError(403, "自己的规则不能由会议、第一次看到的群或有人进群触发");
  if (r.trigger.fast) throw new HttpError(403, "快速检查用的是实例主人的身份，自己的规则不能用");
  if (r.spaceId) throw new HttpError(400, "自己的规则不属于哪个空间：条件里可以限定空间，交给助手时可以选放到哪个空间");
  if (r.conversationId) throw new HttpError(403, "自己的规则不能指定投递会话，结果只给你");
  const unknown = r.trigger.omemTypes?.filter((t) => !OWN_OMEM_TYPES.includes(t));
  if (unknown?.length) throw new HttpError(403, `自己的规则不能由这些事触发：${unknown.join("、")}`);
  const fields = r.trigger.event === "message" && r.conditions ? fieldsOf(r.conditions).filter((f) => !MESSAGE_FIELDS.test(f)) : [];
  if (fields.length) throw new HttpError(403, `自己的规则不能用这些条件：${[...new Set(fields)].join("、")}`);
  for (const a of r.actions) {
    if (!["notify", "agent", "context", "delay", "check"].includes(a.type)) throw new HttpError(403, "自己的规则只能通知自己、交给助手、交给自己的关注、延时和请模型判断");
    if (a.type === "notify" && a.urgent) throw new HttpError(403, "自己的规则不能加急，提醒照你的通知设置来");
    if (a.type === "agent") await checkAgent(app, userId, r, a);
    if (a.type === "context") {
      if (!(await ownContexts(app, userId)).some((c) => c.id === a.context)) throw new HttpError(404, "你没有这个关注");
      if (a.adopt) throw new HttpError(403, "自己的规则不能把群收进关注");
    }
  }
  if (!ruleVisible({ ...r, origin: null }, await ruleScope(app, userId))) throw new HttpError(403, "没有这个空间，或你看不到");
  for (const link of r.trigger.docs ?? []) {
    const id = await ruleContext("lark")?.docSource?.(app, link);
    if (!id || !await readsDoc(app, userId, id)) throw new HttpError(404, `这篇文档还没收进 omem，或你没有阅读权限：${link}`);
  }
}

async function requireOwnRules(app: App, userId: string) {
  if (!await mayOwnRules(app, userId)) throw new HttpError(403, "你还不能管自己的规则，请实例主人给你“管自己的规则”");
}

/** Theirs, or none. Someone else's is no different from one that does not exist. */
export async function ownRule(app: App, userId: string, id: string): Promise<Rule> {
  const rule = await ruleById(app, id);
  if (rule?.userId !== userId) throw new HttpError(404, "没有这条规则");
  return rule;
}

/** What the page offers for one: the fields and events of each trigger, their groups and 关注, where a run may work. */
export async function ownOptions(app: App, userId: string) {
  const own = personalSpaceId(userId), chats = await readerChats(app, userId);
  const triggers = { message: MESSAGE_FIELDS, doc: /^(doc|change)\./, object: /^object\./, omem: /^omem\.(?!repo|branch|plugin|via|space)/ };
  const fields = Object.entries(FIELDS).map(([field, label]) => [field, label.replaceAll("本人", "你")] as const);
  return {
    fields: Object.fromEntries(Object.entries(triggers).map(([event, mine]) => [event, Object.fromEntries(fields.filter(([f]) => mine.test(f)))])),
    omemTypes: OWN_OMEM_TYPES.map((type) => ({ type, label: OMEM_TYPE_LABEL[type] })),
    objectKinds: pluginObjectKinds().map((k) => ({ kind: k.kind, label: k.label, statuses: k.statuses })),
    chats: (await ruleGroups(app)).filter((c) => chats.has(c.chat_id)).map((c) => ({ id: c.chat_id, name: c.name || "没有名字的群" })),
    spaces: await seqMap([own, ...await seqFilter(await accessibleSpaces(app, userId) ?? [], async (id) => id !== own && await canWrite(app, userId, id))], async (id) => ({ id, name: id === own ? "我的个人空间" : (await findSpace(app, id))?.name ?? id })),
    contexts: (await ownContexts(app, userId)).map((c) => ({ id: c.id, name: c.name })),
  };
}

/** Their rules with why each does nothing now and what it did last. Kept to read after the permission is taken back. */
export async function ownRules(app: App, userId: string) {
  const rules = await ownRuleRows(app, { userId });
  if (!rules.length) await requireOwnRules(app, userId);
  return {
    edit: await mayOwnRules(app, userId), ai: await mayOwnAiRules(app, userId), max: MAX_RULES,
    rules: await seqMap(rules, async (r) => {
      const stopped = await ownRuleStop(app, r);
      const linked = r.origin && "kind" in r.origin && r.origin.kind === "situation" ? r.origin.contextId : null;
      const c = linked && !stopped ? await extensions("watchContexts")[0]?.getContext(app, linked) : null;
      const follow = c?.kind === "situation" && c.userId === userId && c.spaceId
        ? { spaceId: c.spaceId, note: c.note ?? "", spec: c.spec, status: c.status } : undefined;
      return { ...r, ...(linked && { canEdit: !!follow, follow }), conditionText: describe(r.conditions), stopped,
        firings: linked && !follow ? [] : await listFirings(app, r.id, 5) };
    }),
  };
}

/** A follow-up also takes a slot in the creator's personal rule list. */
export async function requireRuleSlot(app: App, userId: string) {
  if ((await one<{ n: number }>(app.db, "select count(*) n from rules where user_id = ?", userId))!.n >= MAX_RULES)
    throw new HttpError(400, `每人最多 ${MAX_RULES} 条自己的规则`);
}

/** What a rule of theirs would be if saved now, checked: for saving it, and for trying it on recent messages. */
export async function ownRuleInput(app: App, userId: string, value: unknown): Promise<Definition> {
  await requireOwnRules(app, userId);
  const rule = ruleInputSchema.parse(value);
  await checkOwnRule(app, userId, rule);
  return rule;
}

export async function saveOwnRule(app: App, userId: string, id: string | undefined, value: unknown, by: "user" | "agent"): Promise<Rule> {
  const rule = await ownRuleInput(app, userId, value);
  return withinTx(app.db, async () => {
    if (id) await ownRule(app, userId, id);
    else await requireRuleSlot(app, userId);
    const saved = (await persistRule(app, { ...rule, id }, by, userId, { forUser: userId })).rule;
    await audit(app, userId, id ? "rule.own.update" : "rule.own.create", saved.id, { enabled: saved.enabled });
    return saved;
  });
}

/** Also when they may no longer keep rules: what is theirs they can always take away. */
export async function deleteOwnRule(app: App, userId: string, id: string) {
  await withinTx(app.db, async () => {
    await deleteRule(app, id, undefined, userId);
    await audit(app, userId, "rule.own.delete", id);
  });
}

/** What the owner sees of a member's own rules (设置 → 成员): how many, how often they fired and started an AI in 7 days. Never what they say. */
export async function ownRuleUsage(app: App, userId: string) {
  const rules = await ownRuleRows(app, { userId });
  const since = new Date(Date.now() - 7 * 86400_000).toISOString();
  const done = (await all<{ results: string }>(app.db, "select f.results from rules r join rule_firings f on f.rule_id = r.id where r.user_id = ? and f.at >= ?", userId, since))
    .map((f) => json<Firing["results"]>(f.results, [])).filter((results) => results.some((x) => x.action !== "skip"));
  return {
    allowed: await mayOwnRules(app, userId), ai: await mayOwnAiRules(app, userId), rules: rules.length, enabled: rules.filter((r) => r.enabled).length,
    fired: done.length, aiRuns: done.flat().filter((x) => ["agent", "context"].includes(x.action) && x.runId).length,
  };
}
