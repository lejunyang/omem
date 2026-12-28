import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { findSpace } from "../../core/spaces.ts";
import type { App } from "../../core/app.ts";
import { all, withinTx } from "../../core/db.ts";
import { personalSpaceId, userName } from "../../core/users.ts";
import { can, requirePerm } from "../../kernel/identity/permissions.ts";
import { isToolOwner } from "../../kernel/identity/tools.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { HttpError, newId, now, sha256, sameJson, stableJson } from "../../core/util.ts";
import { cancelAsk, createAsk, registerAskAction } from "../../kernel/asks/asks.ts";
import { getContext, removeContext, saveContext, type ContextInput, type ListenContext, type ListenKnobs } from "../intake/listen.ts";
import { DEFAULT_ACTIVE, DEFAULT_PER_DAY, DEFAULT_WINDOW_MINUTES } from "./limits.ts";
import { checkFollowUpTrigger, deleteRule, maySetFollowUp, requireRuleSlot, ruleById, saveRule } from "../rules/store.ts";
import { currentChatIn } from "../rules/conditions.ts";
import { ruleInputSchema, type Rule } from "../rules/types.ts";
import { consented, forgetRunAs, ruleGrant, syncSituationMember } from "../rules/run-as.ts";

const REPLY_LABEL = { none: "不发", shadow: "只记不发", draft: "先给你看", auto: "直接发" } as const;
/** What a 持续跟进 rule does, in one sentence for the owner (cards, the rules page). */
export const FOLLOW_WHAT = "命中后开一次跟进：建一件事项，处理者在一段时间内自己复查，结束时写小结。";

export { maySetFollowUp };
export const situationRuleId = (id: string) => `situation:${id}`;
/** The trigger, conditions and judging of a 持续跟进 rule: what the owner may set directly on the rules page. */
export type StartRule = Pick<Rule, "trigger" | "conditions" | "judge" | "judgeWith">;
export type SituationInput = Pick<ContextInput, "id" | "name" | "note" | "recognize" | "spec" | "spaceId" | "knobs" | "status" | "expiresAt"> & {
  /** Set the start rule directly (the rules page). Marked as set by hand unless `fromSentence`. */
  rule?: Partial<StartRule>;
  /** `rule` is what “生成条件” gave for `recognize`, unchanged: it keeps following the sentence. */
  fromSentence?: boolean;
  /** Compile `recognize` again even though the owner set the conditions by hand. */
  regenerate?: boolean;
};
type SituationOrigin = { kind: "situation"; contextId: string; name: string; manual?: boolean };
const originOf = (r: Rule | null) => (r?.origin && "kind" in r.origin ? r.origin as SituationOrigin : null);
const startOf = (r: StartRule): StartRule => ({ trigger: r.trigger, conditions: r.conditions ?? null, judge: r.judge, judgeWith: r.judgeWith });
const sameStart = (a: StartRule, b: StartRule) => sameJson(startOf(a), startOf(b));
const START_EVENTS = ["message", "doc", "object", "omem"];
/** A start rule as the rule schema reads it, fixed to fire on each event without waiting or skipping. */
function parseStart(rule: Partial<StartRule>): StartRule {
  const r = ruleInputSchema.safeParse({ name: "持续跟进", description: "持续跟进", actions: [{ type: "notify", urgent: false }], ...rule });
  if (!r.success) throw new HttpError(400, `条件不完整：${r.error.issues.map(i => `${i.path.join(".")}：${i.message}`).join("；")}`);
  return startOf({ ...r.data, trigger: { ...r.data.trigger, once: "event", waitMinutes: 0, unless: [] } });
}

export async function findSituation(app: App, userId: string, id: string) {
  const c = await getContext(app, id);
  return c?.kind === "situation" && c.userId === userId && await can(app, userId, "space.read", c.spaceId ?? personalSpaceId(userId)) ? c : null;
}
export async function requireSituation(app: App, userId: string, id: string) {
  const c = await findSituation(app, userId, id);
  if (!c) throw new HttpError(404, "没有这条持续跟进的规则");
  return c;
}

async function validate(app: App, userId: string, proposed: SituationInput) {
  const before = proposed.id ? await requireSituation(app, userId, proposed.id) : null;
  const name = (proposed.name ?? before?.name ?? "").trim();
  const note = (proposed.note ?? before?.note ?? "").trim();
  const recognize = (proposed.recognize ?? before?.recognize ?? "").trim();
  const spaceId = (proposed.spaceId === undefined ? before?.spaceId : proposed.spaceId) ?? personalSpaceId(userId);
  const space = await findSpace(app, spaceId);
  if (!space || space.kind === "worktree") throw new HttpError(400, "持续跟进需要一个可写的空间");
  if (!await maySetFollowUp(app, userId, spaceId)) throw new HttpError(403, "不能在这个空间里设置持续跟进");
  if (!isToolOwner(userId)) {
    if (before?.spaceId && before.spaceId !== spaceId) throw new HttpError(403, "跨空间请新建跟进模板");
    const knobs = { ...before?.knobs, ...proposed.knobs };
    if ((proposed.spec ?? before?.spec ?? "assistant") !== "assistant" || knobs.guest || knobs.firstLook || knobs.teamFirstLook ||
        knobs.claimChat || knobs.reply === "auto" || knobs.probes?.length)
      throw new HttpError(403, "成员的跟进由自己的助手处理，群消息须先确认。不能接管群会话、运行预查或指定访客档案");
    if (knobs.escalations?.length) await requirePerm(app, userId, "lark.send");
    if (knobs.forMember) {
      await requirePerm(app, userId, "rules.delegation.use");
      if (knobs.forMember === userId) throw new HttpError(400, "为自己做时不用指定代办账号");
    }
  }
  if (!name || name.length > 80 || !note || note.length > 2000 || recognize.length > 1000) throw new HttpError(400, "请填写名字（80 字以内）和说明（2000 字以内）；一句话描述不超过 1000 字");
  if (proposed.expiresAt && !Number.isFinite(Date.parse(proposed.expiresAt))) throw new HttpError(400, "停用时间不正确");
  return { before, name, note, recognize, spaceId };
}

/**
 * Save a 持续跟进 rule: the follow-up's settings (a `listen_contexts` row, kind situation) and the rule
 * that starts one (`situation:<id>`). The start rule is set directly (the rules page) or compiled from
 * the one-sentence description; once the owner set it by hand, a new sentence leaves it alone unless
 * `regenerate`. The host, not the compiler, picks the action. Everything is staged before either row is written.
 */
export async function saveSituation(app: App, userId: string, input: SituationInput, opts: { currentChat?: string | null; confirmation?: { runId: string; conversationId: string } } = {}) {
  if (!moduleEnabled("situations")) throw new HttpError(409, "持续跟进模块已关闭");
  const { before, name, note, recognize, spaceId } = await validate(app, userId, input);
  const id = before?.id ?? newId("ctx");
  const ruleId = situationRuleId(id);
  const oldRule = await ruleById(app, ruleId);
  const wasManual = !!originOf(oldRule)?.manual;
  const given = input.rule ? parseStart(input.rule) : null;
  let compiled: StartRule;
  let manual = wasManual;
  /** A new sentence that did not change the conditions because the owner set them by hand. */
  let kept = false;
  if (given && !(oldRule && sameStart(given, oldRule) && !input.fromSentence)) {
    compiled = given;
    manual = !input.fromSentence;
  } else if (oldRule && !input.regenerate && (before?.recognize === recognize || wasManual || given || !recognize)) {
    compiled = startOf(oldRule);
    kept = wasManual && before?.recognize !== recognize;
  } else {
    if (!recognize) throw new HttpError(400, "写一句话描述什么时候开始跟进，或直接设好触发和条件");
    const { draftRule, draftFollowUp } = await import("../rules/compile.ts");
    const r = isToolOwner(userId) ? await draftRule(app, userId, recognize, undefined, id)
      : await draftFollowUp(app, userId, recognize, id, spaceId);
    if (!r.rule) throw new HttpError(422, r.error ?? "没能从这句话生成开始跟进的条件");
    const parsed = ruleInputSchema.parse(r.rule);
    compiled = startOf({ ...parsed, conditions: currentChatIn(parsed.conditions, opts.currentChat ?? null) });
    manual = false;
  }
  if (!START_EVENTS.includes(compiled.trigger.event)) throw new HttpError(422, "持续跟进要由新消息、文档变化、对象变化或 omem 里的事开始");
  if (compiled.judge !== "code" && !recognize) throw new HttpError(400, "交给 AI 判断时，先写一句话描述什么时候开始跟进：模型按这句话判断");
  await checkFollowUpTrigger(app, userId, spaceId, compiled);
  const { rule: _rule, fromSentence: _from, regenerate: _regen, ...fields } = input;
  const desired: ContextInput = { ...fields, id, kind: "situation", name, note, recognize, spaceId,
    status: input.status ?? before?.status ?? "active", ...(input.expiresAt ? { expiresAt: new Date(input.expiresAt).toISOString() } : {}) };
  const reply = desired.knobs?.reply;
  const previousReply = before?.knobs.reply ?? "none";
  const replyLine = `在这一次的群里：${reply !== undefined && reply !== previousReply ? `${REPLY_LABEL[previousReply]} → ` : ""}${REPLY_LABEL[reply ?? previousReply]}`;
  const limitsLine = limitsChange(before?.knobs, desired.knobs);
  // A setting cleared back to its default is an undefined knob, which the confirmation's JSON would drop.
  const cleared = Object.entries(desired.knobs ?? {}).filter(([, v]) => v === undefined).map(([k]) => k);
  const contacts = desired.knobs?.escalations ?? before?.knobs.escalations;
  const contactSteps = contacts?.map(e => {
    const steps = e.steps.map(s => s.kind === "command" ? `发给群机器人「${s.text}」`
      : `${s.kind === "mention" ? "提醒" : "邀请"}${s.people.join("、")}`);
    return `${e.scene}（${e.role}）每步等 ${e.waitMinutes} 分钟，${steps.join(" → ")}`;
  });
  const approver = await situationApprover(app, userId, spaceId, !!contacts?.length);
  const confirm = !!opts.confirmation || approver !== userId;
  const c = await withinTx(app.db, async () => {
    if (before && revision(await requireSituation(app, userId, id)) !== revision(before)) throw new HttpError(409, "这条规则刚被改过，请重读再保存");
    if (before && confirm) return before;
    if (!before && !isToolOwner(userId)) await requireRuleSlot(app, userId);
    return persist(app, userId, confirm ? { ...desired, status: "paused", knobs: { ...desired.knobs, reply: "none" } } : desired, compiled, manual);
  });
  for (const { id: askId } of await all<{ id: string }>(app.db, `select id from asks where status='pending' and json_extract(context,'$.handler')='situation-enable' and json_extract(context,'$.contextId')=?`, id)) await cancelAsk(app, askId);
  if (!confirm || (!before && isToolOwner(userId))) await syncSituationMember(app, ruleId, c.knobs.forMember ?? null, c.note);
  const confirmation = confirm ? await createAsk(app, {
    runId: opts.confirmation?.runId ?? null, conversationId: approver === userId ? opts.confirmation?.conversationId ?? null : null,
    userId: approver, question: [
      ...(approver === userId ? [] : [`${await userName(app, userId)} 申请在「${(await findSpace(app, spaceId))?.name ?? spaceId}」配置持续跟进，使用申请人自己的账号。`]),
      ...(contactSteps?.length ? [`机器人按以下名单和方式升级，限本次跟进绑定的群。\n${contactSteps.join("\n")}`] : []),
      before ? `应用持续跟进「${name}」的改动吗？` : `启用持续跟进「${name}」吗？`, FOLLOW_WHAT, replyLine, ...(limitsLine ? [limitsLine] : []), `说明：${note}`, ...(recognize ? [`什么时候开始：${recognize}`] : []), ...(before ? [`原说明：${before.note}`] : [])].join("\n\n"),
    options: before ? [{ label: "应用改动" }, { label: "保留原版" }] : [{ label: "启用" }, { label: "先不启用" }], allowText: false,
    context: { handler: "situation-enable", contextId: id, revision: revision(c), ...(before ? { change: desired, ...(cleared.length ? { cleared } : {}), compiled: startOf(compiled), manual } : { reply }), afterReply: true, spaceId },
  }) : null;
  return { context: c, proposed: { name, note, recognize }, previousNote: before?.note ?? null, replyLine, limitsLine, confirmation, conditionsKept: kept };
}

const LIMITS = [["maxActive", "同时进行上限", " 回", DEFAULT_ACTIVE], ["maxPerDay", "每天最多新开", " 回", DEFAULT_PER_DAY], ["windowMinutes", "每一回窗口", " 分钟", DEFAULT_WINDOW_MINUTES], ["quietDays", "群里静默几天自动结束", " 天", undefined]] as const;

/** “同时进行上限：3 回 → 5 回” for the limits this save names; undefined is back to the default. */
function limitsChange(before: ListenKnobs | undefined, knobs: Partial<ListenKnobs> | undefined) {
  const show = (v: number | undefined, unit: string, base: number | undefined) => (v ?? base) === undefined ? "不设" : `${v ?? base}${unit}`;
  const named = LIMITS.filter(([key]) => knobs && key in knobs);
  if (!named.length) return null;
  return named.map(([key, label, unit, base]) => `${label}：${before ? `${show(before[key], unit, base)} → ` : ""}${show(knobs![key], unit, base)}`).join("；");
}

async function situationApprover(app: App, userId: string, spaceId: string, contacts: boolean) {
  return isToolOwner(userId) || (!contacts && spaceId === personalSpaceId(userId)) ? userId : (await hostAccount(app)).userId;
}

async function persist(app: App, userId: string, desired: ContextInput, compiled: StartRule, manual: boolean) {
  await checkFollowUpTrigger(app, userId, desired.spaceId ?? personalSpaceId(userId), compiled);
  const c = await saveContext(app, { ...desired, userId });
  await saveRule(app, { ...compiled, id: situationRuleId(c.id), temporary: undefined, name: c.name.slice(0, 60), description: c.recognize || c.name,
    // Ownership and execution space belong to the follow-up, not the event's group.
    spaceId: undefined, conversationId: undefined, enabled: activeSituation(c), actions: [{ type: "context", context: c.id }],
    trigger: { ...compiled.trigger, once: "event", waitMinutes: 0, unless: [] },
  }, "user", userId, { forUser: isToolOwner(userId) ? undefined : userId, origin: { kind: "situation", contextId: c.id, name: c.name, ...(manual ? { manual: true } : {}) } });
  return c;
}

/**
 * The rules page saving a 持续跟进 rule as a rule (PUT /api/rules/situation:<id>, the list's switch):
 * the name is its name, on / off is its status, the description is its one sentence, and the trigger,
 * conditions and judging are its start rule. Actions, space and destination stay the host's.
 */
export async function saveSituationAsRule(app: App, userId: string, contextId: string, body: Record<string, unknown>) {
  const c = await requireSituation(app, userId, contextId);
  const rule = await ruleById(app, situationRuleId(c.id));
  const text = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : undefined);
  const description = text("description");
  const start = body.trigger !== undefined || body.conditions !== undefined || body.judge !== undefined || body.judgeWith !== undefined;
  const { confirmation } = await saveSituation(app, userId, {
    id: c.id, ...(text("name") ? { name: text("name") } : {}),
    ...(typeof body.enabled === "boolean" ? { status: body.enabled ? "active" : "paused", ...(body.enabled && c.expiresAt && c.expiresAt <= now() ? { expiresAt: null } : {}) } : {}),
    // The list sends the description back as it got it: only a changed one is a new sentence.
    ...(description !== undefined && description !== rule?.description ? { recognize: description } : {}),
    ...(start ? { rule: { trigger: body.trigger ?? rule?.trigger, conditions: body.conditions === undefined ? rule?.conditions ?? null : body.conditions, judge: body.judge ?? rule?.judge, judgeWith: body.judgeWith ?? rule?.judgeWith } as Partial<StartRule> } : {}),
  });
  const saved = (await ruleById(app, situationRuleId(c.id)))!;
  return confirmation ? { ...saved, pendingApproval: true } : saved;
}

/**
 * The member a 持续跟进's rounds work for (knobs.forMember), once they agreed; null otherwise, and then
 * the rounds work for the owner as before. sessions.ts switches each round to them (rules/acting.ts).
 */
export async function situationMember(app: App, contextId: string): Promise<string | null> {
  if (!moduleEnabled("situations")) return null;
  const member = (await getContext(app, contextId))?.knobs.forMember;
  return member && await consented(app, situationRuleId(contextId), member) ? member : null;
}

export async function situationGrant(app: App, userId: string, id: string) {
  const member = await situationMember(app, id);
  if (!member) return;
  const rule = await ruleById(app, situationRuleId(id));
  if (!rule?.enabled || (rule.userId ?? (await hostAccount(app)).userId) !== userId) return;
  return ruleGrant(app, rule, member, async () => {
    const c = await findSituation(app, userId, id);
    return !!c && activeSituation(c) && c.knobs.forMember === member && !!(await ruleById(app, rule.id))?.enabled;
  });
}

// Key order independent: knobs and spec read back from the database may list their keys in another order.
const revision = (c: ListenContext) => sha256(stableJson([c.name, c.note, c.recognize, c.spaceId, c.spec, c.status, c.knobs, c.expiresAt]));
// Confirmations asked before the revision ignored key order.
const legacyRevision = (c: ListenContext) => sha256(JSON.stringify([c.name, c.note, c.recognize, c.spaceId, c.spec, c.status, c.knobs, c.expiresAt]));
export type SituationRule = ListenContext;
export const situationContext = (app: App, id: string): Promise<SituationRule | null> => getContext(app, id);
export const activeSituation = (c: ListenContext) => c.status === "active" && (!c.expiresAt || c.expiresAt > now());

registerAskAction("situation-enable", async (app, ask, ctx) => {
  const template = await getContext(app, String(ctx.contextId));
  const contacts = (ctx.change as ContextInput | undefined)?.knobs?.escalations ?? template?.knobs.escalations;
  if (!template || ask.answeredBy !== ask.userId || ask.userId !== await situationApprover(app, template.userId, template.spaceId ?? personalSpaceId(template.userId), !!contacts?.length))
    throw new HttpError(403, "只有指定审批人可以启用持续跟进的规则");
  const userId = template.userId;
  const c = await requireSituation(app, userId, template.id);
  if (revision(c) !== ctx.revision && legacyRevision(c) !== ctx.revision) throw new HttpError(409, "这条规则已经修改，请核对后再启用");
  if (ask.choice === 1) return ctx.change ? "持续跟进保留原版。" : "持续跟进保持停用。";
  if (ask.choice !== 0) throw new HttpError(400, "请选择是否启用");
  if (ctx.change) {
    const change = ctx.change as ContextInput;
    const desired: ContextInput = Array.isArray(ctx.cleared) ? { ...change, knobs: { ...change.knobs, ...Object.fromEntries((ctx.cleared as string[]).map((k) => [k, undefined])) } } : change;
    await validate(app, userId, desired);
    const saved = await persist(app, userId, desired, ctx.compiled as StartRule, !!ctx.manual);
    await syncSituationMember(app, situationRuleId(saved.id), saved.knobs.forMember ?? null, saved.note);
    return `持续跟进「${desired.name}」已更新。`;
  }
  const rule = await ruleById(app, situationRuleId(c.id));
  if (!rule?.origin) throw new HttpError(409, "这条持续跟进的规则不见了，请重新保存");
  const reply = ctx.reply === "draft" || ctx.reply === "auto" || ctx.reply === "shadow" ? ctx.reply : undefined;
  await withinTx(app.db, async () => {
    await saveContext(app, { id: c.id, kind: "situation", status: "active", ...(reply && { knobs: { reply } }), ...(c.expiresAt && c.expiresAt <= now() ? { expiresAt: null } : {}) });
    await validate(app, userId, { id: c.id, ...(reply && { knobs: { reply } }) });
    await checkFollowUpTrigger(app, userId, c.spaceId ?? personalSpaceId(userId), rule);
    await saveRule(app, { ...rule, temporary: undefined, enabled: true }, "user", userId, { forUser: rule.userId, origin: rule.origin });
  });
  await syncSituationMember(app, rule.id, c.knobs.forMember ?? null, c.note);
  return `持续跟进「${c.name}」已启用。`;
});

export async function deleteSituation(app: App, userId: string, id: string) {
  const c = await requireSituation(app, userId, id);
  if (!await maySetFollowUp(app, userId, c.spaceId ?? personalSpaceId(userId))) throw new HttpError(403, "没有权限删除这个空间的持续跟进");
  const { finishSituation, listSituations } = await import("./instances.ts");
  await withinTx(app.db, async () => {
    for (const i of await listSituations(app, userId, { contextId: c.id, status: "active" })) await finishSituation(app, userId, i.id);
    const rule = await ruleById(app, situationRuleId(id));
    if (rule) await deleteRule(app, rule.id, id, rule.userId);
    await removeContext(app, id);
  });
  await forgetRunAs(app, situationRuleId(id));
  for (const { id: askId } of await all<{ id: string }>(app.db, `select id from asks where status='pending' and json_extract(context,'$.handler')='situation-enable' and json_extract(context,'$.contextId')=?`, id)) await cancelAsk(app, askId);
}
