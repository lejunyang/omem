import { setImmediate as yieldLoop } from "node:timers/promises";
import { seqFilter, seqMap, seqSome } from "../../core/seq.ts";
import { captureSpace, hostCaptureSpace, messageSourceSpaces } from "../../kernel/identity/capture-space.ts";
import { moduleConfig } from "../../kernel/modules/config.ts";
import { extensions } from "../../kernel/modules/extension-points.ts";
import { RULES_MODULE, ruleCanRun, rulesEnabled, ruleSettings } from "./module/activation.ts";
import type { App } from "../../core/app.ts";
import { all, one, dbAfter } from "../../core/db.ts";
import { HttpError, json, now, sameJson } from "../../core/util.ts";
import { readerChats } from "../../kernel/identity/chat-readers.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { audit, can } from "../../kernel/identity/permissions.ts";
import { archivedMessageCopies, heldMessage } from "../../kernel/base/message-origins.ts";
import { hiddenPrivate } from "../../kernel/identity/visibility/private.ts";
import { captureRoutingOf } from "../../kernel/channels/points.ts";
import { groupUserCount, type ChannelEvent } from "../../kernel/channels/events.ts";
import { runUser } from "../../kernel/identity/run-subjects.ts";
import { ruleScope, ruleVisible } from "./visibility.ts";
import { recordBrowserWatchResult } from "../../adapters/remote/watch/watch-results.ts";
import { answersTrigger, noteRuleVerdict, runActions } from "./actions.ts";
import { replyEntry, ruleAccount, ruleReply } from "./account.ts";
import { aiJudge, eventSummary } from "./compile.ts";
import { describe, evaluate, eventReader, type ChatBot } from "./conditions.ts";
import { meetingConfirmation } from "./listen/meeting.ts";
import { ownAppCheck, ruleContext } from "./channel-points.ts";
import { createRun, type Run } from "../../kernel/agent/run/runs.ts";
import { discussion, discussionText, engagement, followedTopic, storedSaid, unfollowTopic, type Followed } from "./context.ts";
import { claimEvent, deleteRule, endJudging, getRule, listRules, ownRuleRows, recordFiring, ruleById, startJudging } from "./store.ts";
import { ownRule, ownRuleStop } from "./members/personal.ts";
import { sightOf } from "./members/sight.ts";
import { ownWriteOf } from "./own-writes.ts";
import { CLAIM_ORDER, HANDLERS, messageClaims, noteYield } from "../../kernel/runs/handling.ts";
import { OMEM_TYPE_LABEL, ruleInputSchema, type Rule, type RuleEvent, type RuleInput } from "./types.ts";

type Candidate = { waiting: boolean; waitMs: number; ruleIds: string[] };
// 分发和执行共享同一次代码判断，特别是需要查群机器人的条件。采集和机器人各有自己的消息对象。
const checked = new WeakMap<NonNullable<ChannelEvent["message"]>, {
  code: Map<string, Decision>; roundOnly?: () => boolean | Promise<boolean>;
}>();

async function directlyAsked(app: App, e: RuleEvent) {
  if (e.sender?.guest && (e.message?.mentionsBot || e.message?.botWillAnswer)) return true;
  return messageClaims(app, { channel: "lark", messageId: e.key.replace(/^lark:/, ""), ruleKey: e.key, entry: "rule", userId: null }).addressed();
}

/** 分发只看范围和代码条件。等人回复、等下一步和模型判断都留给原来的规则运行。 */
export async function replyCandidates(app: App, e: RuleEvent, fastRules?: Rule[]) {
  const out: Partial<Record<"rule" | "situation", Candidate>> = {};
  if (e.kind !== "message" || !e.message) return out;
  const { userId } = await hostAccount(app);
  const [situations] = extensions("situationReply");
  const round = await situations?.match(app, userId, e);
  const [watch] = extensions("watchContexts");
  const followed = e.chat && await followedTopic(app, e.chat.id, e.message.topicId);
  const code = new Map<string, Decision>();
  const direct = await directlyAsked(app, e);
  const scope = chatScope(app, e);
  for (const r of fastRules ?? await listRules(app, { enabledOnly: true })) {
    if (r.trigger.event !== "message" || !ruleCanRun(r) || !await scope(r)) continue;
    if (r.temporary && r.temporary.expiresAt < e.at) continue;
    const by = r.temporary?.setBy;
    if (by && (by.userId ?? await runUser(app, by.runId)) !== userId) continue;
    const entry = replyEntry(r);
    if (entry === "situation" ? !round : direct) continue;
    if (!await seqSome(r.actions, async a => {
      if (a.type !== "context") return answersTrigger(a.type);
      const c = await watch?.getContext(app, a.context);
      if (c && await situations?.leaveToOthers(app, c, e)) return false;
      // 持续跟进为同意的成员工作时，只有开头的帮你回复仍给本人。
      return c?.userId === userId && (c.knobs.firstLook || !c.knobs.forMember || !await situations?.member(app, c.id));
    })) continue;
    if (followed?.ruleId === r.id) {
      if (e.sender?.kind === "owner" || await one(app.db, "select 1 from rule_handled where rule_id = ? and key = ?", r.id, `follow:${e.key}`)) continue;
    } else {
      if (await unhandledKey(app, r, e) === null) continue;
      const d = await judge(app, r, e, { ai: false });
      code.set(r.id, d);
      if (!d.match) continue;
    }
    const wait = r.actions.reduce((m, a) => m + (a.type === "delay" || a.type === "wait-message" ? a.minutes : 0), r.trigger.waitMinutes);
    const candidate: Candidate = out[entry] ??= { waiting: false, waitMs: 0, ruleIds: [] };
    candidate.ruleIds.push(r.id);
    candidate.waiting ||= wait > 0 || r.judge !== "code" || r.actions.some(a => a.type === "check");
    candidate.waitMs = Math.max(candidate.waitMs, wait * 60_000);
  }
  const roundOnly = !fastRules && !out.situation && round?.active ? round.received : undefined;
  if (roundOnly) out.situation = { waiting: false, waitMs: 0, ruleIds: [] };
  checked.set(e.message, { code, roundOnly });
  return out;
}

/**
 * Hand one event to every enabled rule that listens for it. Sources call this and forget it:
 * nothing here throws back at the capture or the bot.
 */
/** `only`: the rules this event is for (the fast check reaches only rules set to it, fast.ts). */
export async function dispatchRuleEvent(app: App, e: RuleEvent, only?: (r: Rule) => boolean) {
  const on = rulesEnabled();
  if (!on && e.kind !== "message") return;
  const ended = on ? await (await import("../situations/instances.ts")).endSituationSignal(app, e) : new Set<string>();
  const plan = e.message && checked.get(e.message);
  // 同群已有一回，但没有信号、接手人发言或登记标识唤醒它。本次没有处理机会。
  if (e.message && plan?.roundOnly && !await plan.roundOnly())
    await messageClaims(app, { channel: "lark", messageId: e.message.id, entry: "situation", userId: (await hostAccount(app)).userId }).skip();
  let rules: Rule[];
  try {
    const scope = chatScope(app, e);
    rules = await seqFilter(await listRules(app, { enabledOnly: true }), async (r) => ruleCanRun(r) && r.trigger.event === e.kind && meetingFromOk(r, e) && await scope(r) && (!only || only(r)));
  } catch {
    return;
  }
  if (!rules.length) return;
  if (plan) rules.sort((a, b) => CLAIM_ORDER.indexOf(replyEntry(a)) - CLAIM_ORDER.indexOf(replyEntry(b)));
  if ((e.chat || e.message) && !e.sourceSpaces) e = (await snapshotRuleEvents(app, [e]))[0];
  startJudging(e.key);
  try {
    for (const rule of rules) {
      if (rule.origin && "kind" in rule.origin && ended.has(rule.origin.contextId)) {
        await (await ruleReply(app, rule, e))?.release(rule.id);
        continue;
      }
      try {
        await consider(app, rule, e, plan?.code.get(rule.id));
      } catch (err) {
        await recordBrowserWatchResult(app, e, { status: "error", matched: null, reason: (err as Error).message }, rule.id);
        console.warn(`[omem] 规则「${rule.name}」处理失败：${(err as Error).message}`);
      }
    }
  } finally {
    await endJudging(app, e.key);
  }
}

/** A meeting rule looks at the meetings the owner joined, those started in a bot's group, or both. */
export function meetingFromOk(r: Pick<Rule, "trigger">, e: RuleEvent) {
  if (e.kind !== "meeting") return true;
  const from = r.trigger.meetingFrom ?? "joined";
  if (from === "both") return true;
  return from === "group" ? !!e.meeting?.chat : e.meeting?.ownerIn !== false;
}

// Only for the rules being matched against this one event. Dispatch checks again
// after the candidate pass, and the next message can have a different binding.
function chatScope(app: App, e: RuleEvent) {
  let home: Promise<string> | undefined;
  return (r: Rule) => inScope(app, r, e, id => home ??= hostCaptureSpace(app, "lark", id));
}

/**
 * A rule set to one space sees that space's chats, documents and the objects of its items; a document
 * rule with links, only those documents; an object rule, the kind and new states it names.
 */
async function inScope(app: App, r: Rule, e: RuleEvent, home = (id: string) => hostCaptureSpace(app, "lark", id)) {
  if (r.spaceId && e.chat && r.spaceId !== await home(e.chat.id)) return false;
  // A document with no known space reaches a space rule only when the rule names that document itself
  // (its links are checked below); otherwise space rules see only documents filed in their space.
  if (r.spaceId && e.doc && r.spaceId !== e.doc.space && (e.doc.space || !r.trigger.docs?.length)) return false;
  if (e.object) {
    // Which changes: the status (the default, and what rules before “有更新” meant), a new revision, or both.
    if (!(r.trigger.objectChanges ?? ["status"]).includes(e.object.change ?? "status")) return false;
    if (r.trigger.objectKind && r.trigger.objectKind !== e.object.kind) return false;
    if (r.trigger.objectStatuses?.length && !r.trigger.objectStatuses.includes(e.object.to)) return false;
    if (r.spaceId && !e.object.items.some((i) => i.space === r.spaceId)) return false;
  }
  if (e.omem) {
    if (!r.trigger.omemTypes?.includes(e.omem.type)) return false;
    // What a rule's own run did never wakes that rule again (rules/omem-events.ts).
    if (e.omem.ruleId === r.id) return false;
    if (r.spaceId && r.spaceId !== e.omem.space) return false;
    // A figure is for those who may see the metric.
    if (e.omem.type.startsWith("metric.") && !await can(app, (await ruleAccount(app, r)).userId, "metrics.view", e.omem.space!)) return false;
  }
  if (e.doc && r.trigger.docs?.length) return seqSome(r.trigger.docs, async (link) => await ruleContext("lark")?.matchesDoc?.(app, link, e.doc!.token) ?? false);
  return true;
}

/** Freeze the whole incoming batch before another lookup or an earlier rule can yield. */
export async function snapshotRuleEvents(app: App, events: RuleEvent[]): Promise<RuleEvent[]> {
  const origins = await messageSourceSpaces(app, "lark", events.map(e => ({ id: e.message?.id, chatId: e.chat?.id })));
  return events.map((e, i) => ({ ...e, sourceSpaces: origins[i] }));
}

/** Several events (a capture batch) in order. */
export async function dispatchRuleEvents(app: App, events: RuleEvent[]) {
  if (!events.length || !(await listRules(app, { enabledOnly: true })).some(ruleCanRun)) return;
  // The whole batch is being judged from now: later events wait their turn behind the model calls of earlier ones.
  const keys = events.map((e) => e.key);
  keys.forEach(startJudging);
  let next = 0;
  try {
    for (const e of await snapshotRuleEvents(app, events)) {
      // Keep the judging markers and frozen origins, but let queued database writers in.
      if (next && next % 16 === 0) await yieldLoop();
      next++;
      try { await dispatchRuleEvent(app, e); }
      finally { await endJudging(app, e.key); }
    }
  } finally {
    for (const key of keys.slice(next)) await endJudging(app, key);
  }
}

const ownQueue = new WeakMap<App, Promise<void>>();
/** Everything handed to people's own rules so far is done (tests: callers let it go). */
export const ownRulesDone = (app: App) => ownQueue.get(app) ?? Promise.resolve();
/**
 * The same events for people's own rules (members/personal.ts), behind the shared ones and one batch after another, so
 * nobody else's work waits on them. Each person's rules get the event as that person sees it now (members/sight.ts);
 * where they see none, nothing is kept, not even that there was one.
 */
export function dispatchOwnRules(app: App, events: RuleEvent[]): Promise<void> {
  const next = ownRulesDone(app).then(async () => dbAfter(async () => {
    if (!rulesEnabled()) return;
    for (const [i, e] of events.entries()) {
      if (i && i % 16 === 0) await yieldLoop();
      const seen = new Map<string, Promise<RuleEvent | null>>();
      for (const rule of await ownRuleRows(app, { enabledOnly: true })) {
        if (rule.trigger.event !== e.kind || !await inScope(app, rule, e) || await ownRuleStop(app, rule)) continue;
        const userId = rule.userId!;
        if (!seen.has(userId)) seen.set(userId, (await sightOf(app, userId))(e));
        try {
          const theirs = await seen.get(userId);
          if (theirs) await consider(app, rule, theirs);
        } catch (err) {
          console.warn(`[omem] 成员自己的规则 ${rule.id} 处理失败：${(err as Error).message}`);
        }
      }
    }
  })).catch((err) => console.warn(`[omem] 事件没有交给成员自己的规则：${(err as Error).message}`));
  ownQueue.set(app, next);
  return next;
}

/** An enabled rule by id, when something it started earlier comes back: a person's own one only while it may run. */
async function enabledRule(app: App, ruleId: string) {
  const rule = await ruleById(app, ruleId);
  return rule?.enabled && !(rule.userId && await ownRuleStop(app, rule)) ? rule : null;
}

/** A schedule rule's tick (scheduler kind "rule"). */
export async function fireScheduledRule(app: App, ruleId: string) {
  if (!rulesEnabled()) return;
  const rule = await enabledRule(app, ruleId);
  if (!rule || rule.trigger.event !== "schedule") return;
  const at = new Date().toISOString();
  await consider(app, rule, { key: `schedule:${at.slice(0, 16)}`, kind: "schedule", at, via: "schedule" }).catch((err) => console.warn(`[omem] 规则「${rule.name}」处理失败：${(err as Error).message}`));
}

async function unhandledKey(app: App, rule: Rule, e: RuleEvent) {
  const key = rule.trigger.once === "chat" && e.chat ? `chat:${e.chat.id}` : e.key;
  return await one(app.db, "select 1 from rule_handled where rule_id = ? and key = ?", rule.id, key) ? null : key;
}

/** A direct question stays on the guest path. Only the first matching profile is used. */
export async function selectGuestRule(app: App, e: RuleEvent) {
  if (!rulesEnabled() || !e.sender?.guest || !(e.message?.mentionsBot || e.chat?.kind === "p2p")) return;
  for (const rule of await listRules(app, { enabledOnly: true })) {
    const action = rule.actions.find(a => a.type === "guest");
    if (!action || rule.trigger.event !== "message" || !ruleCanRun(rule) || !await inScope(app, rule, e)) continue;
    if (rule.temporary && rule.temporary.expiresAt < e.at) continue;
    const key = await unhandledKey(app, rule, e);
    if (key === null) continue;
    const d = await judge(app, rule, e);
    if (!d.match || !await claimEvent(app, rule.id, key)) continue;
    const { spec } = action;
    await recordFiring(app, { ruleId: rule.id, eventKey: key, summary: eventSummary(e), judgedBy: d.by, reason: d.reason,
      results: [{ action: "guest", ok: true, detail: `交给访客档案「${spec}」` }] });
    await audit(app, (await ruleAccount(app, rule)).userId, "rule.guest", rule.id, { chatId: e.chat?.id, messageId: e.message?.id, guestSpec: spec });
    return { spec, ruleId: rule.id };
  }
}

async function consider(app: App, rule: Rule, e: RuleEvent, code?: Decision) {
  if (rule.actions.every(a => a.type === "guest")) return;
  if (rule.temporary && rule.temporary.expiresAt < e.at) return;
  // Capture may see a guest question before the bot marks it addressed.
  // 普通规则让访客提问和 @bot，持续跟进自己判断。
  // 自己的规则照样看：它不抢着答，只是不在群里回（kernel/runs/handling.ts groupReplyStop）。
  if (e.kind === "message" && !rule.userId && replyEntry(rule) === "rule" && await directlyAsked(app, e)) {
    const messageId = e.key.replace(/^lark:/, "");
    await noteYield(app, { event: messageId, actor: "rule", to: HANDLERS.direct, reason: "有人 @ 了机器人，由当场回答的那一轮处理，规则不再看" });
    return;
  }
  // A topic this rule's silent agent spoke in: new messages there go back to it.
  const followed = e.kind === "message" && e.chat ? await followedTopic(app, e.chat.id, e.message?.topicId) : null;
  if (followed?.ruleId === rule.id) return continueFollowed(app, rule, followed, e);
  const key = await unhandledKey(app, rule, e);
  if (key === null) {
    // 同一批消息按会话只触发一次，前一条可能已取走这个名额。
    if (code?.match && rule.trigger.once === "chat") await (await ruleReply(app, rule, e))?.release(rule.id);
    return;
  }
  // A document change this very rule caused: its run wrote the document back (lark_write, as the owner)
  // a moment ago, and the owner is the only one who changed it. Firing again would loop; other rules
  // still see it (own-writes.ts). Logged as a skip, not counted.
  const own = await ownWriteOf(app, rule.id, e);
  if (own) {
    if (!await claimEvent(app, rule.id, key)) return;
    const why = `由规则自己的回写引起（运行 ${own.runId} 以本人身份写了这篇），已跳过`;
    console.log(`[omem] 规则「${rule.name}」：${why}`);
    await recordFiring(app, { ruleId: rule.id, eventKey: key, summary: eventSummary(e), judgedBy: "code", reason: why, results: [{ action: "skip", ok: true, detail: why, runId: own.runId }] }, { skipped: true });
    await noteRuleVerdict(app, rule, e, "skip", own.runId);
    return;
  }
  const waits = rule.trigger.waitMinutes > 0 || rule.trigger.unless.length > 0;
  // Without a wait or an engagement check the model judges right away, as before; with them the
  // conditions narrow it down now and the model looks at the discussion when it is time to act.
  const d = await judge(app, rule, e, { ai: waits ? false : undefined, code });
  if (!d.match) {
    if (d.by !== "code") await (await ruleReply(app, rule, e))?.release(rule.id);
    // 只记录模型判断过的消息。否则每条消息都会给每条规则多添一行记录。
    if (d.by === "ai" || d.by === "code+ai") await noteRuleVerdict(app, rule, e, "miss");
    await recordBrowserWatchResult(app, e, { status: d.by === "limit" ? "skipped" : "processed", matched: d.by === "limit" ? null : false,
      reason: d.reason || "规则条件未命中" }, rule.id);
    return;
  }
  // Both the bot and the capture may bring the same message: whoever claims it first fires.
  const { userId, spaceId } = await ruleAccount(app, rule);
  if (!await claimEvent(app, rule.id, key)) return;
  if (rule.trigger.waitMinutes > 0) {
    await createRun(app, {
      kind: "rule-fire",
      userId,
      spaceId: rule.spaceId ?? (e.chat && !rule.userId ? await captureSpace(app, "lark", e.chat.id, userId) : spaceId),
      title: `规则「${rule.name}」：${rule.trigger.waitMinutes} 分钟后看有没有人回应`,
      input: { ruleId: rule.id, ruleSpaceId: rule.spaceId ?? null, key, event: e },
      notBefore: new Date(Date.now() + rule.trigger.waitMinutes * 60_000).toISOString(),
    });
    return;
  }
  if (waits) {
    await act(app, rule, e, key);
    return;
  }
  const results = await runActions(app, rule, e, d.reason);
  await recordBrowserWatchResult(app, e, { status: "processed", matched: true, reason: d.reason }, rule.id, results);
  await recordFiring(app, { ruleId: rule.id, eventKey: key, summary: eventSummary(e), judgedBy: d.by, reason: d.reason, results });
  // A one-shot wake-up is done once it has woken someone.
  if (rule.temporary?.once) await deleteRule(app, rule.id);
}

/**
 * A waiting rule's time is up (run kind rule-fire). With `later`, a delay in the rule's actions passed:
 * the actions after it run now, as they were when it fired.
 */
export async function fireAfterWait(app: App, ruleId: string, key: string, e: RuleEvent, later?: { actions: Rule["actions"]; reason?: string; discussion?: string; outputs?: import("./probes/probes.ts").StepOutput[]; items?: string[] }, waiting?: Run) {
  if (!rulesEnabled()) return { summary: "规则模块已关闭，没有执行" };
  const rule = await enabledRule(app, ruleId);
  if (!rule) {
    await recordBrowserWatchResult(app, e, { status: "no_rule", matched: null, reason: "没有规则处理" }, ruleId);
    return { summary: "规则已停用或删除，没有执行" };
  }
  await ruleAccount(app, rule, waiting);
  if (rule.userId) {
    const theirs = await (await sightOf(app, rule.userId))(e);
    if (!theirs) return { summary: "触发这条规则的内容你现在看不到了，没有执行" };
    e = theirs;
  }
  if (!later) return { summary: await act(app, rule, e, key) };
  const results = await runActions(app, rule, e, later.reason ?? "", { discussion: later.discussion, outputs: later.outputs, items: later.items }, later.actions);
  await recordBrowserWatchResult(app, e, { status: "processed", matched: true, reason: later.reason ?? "延时到了" }, rule.id, results);
  await recordFiring(app, { ruleId: rule.id, eventKey: `${key}#later`, summary: eventSummary(e), judgedBy: "code", reason: "延时到了，接着做后面的动作", results }, { skipped: true });
  return { summary: results.map((r) => `${r.action}：${r.detail}`).join("；") };
}

/**
 * Time to act on a matched event: skip when the owner is already in the discussion or someone
 * answered (as the rule asks), let the model judge with the discussion in view, then run the actions
 * with the discussion attached. Returns what happened, for the run log.
 */
async function act(app: App, rule: Rule, e: RuleEvent, key: string) {
  const said = e.message ? await discussion(app, e, { userId: rule.userId }) : [];
  const talk = discussionText(e, said, 30, app.config.timezone);
  const skip = async (why: string) => {
    await (await ruleReply(app, rule, e))?.release(rule.id);
    await recordBrowserWatchResult(app, e, { status: "skipped", matched: null, reason: why }, rule.id);
    await recordFiring(app, { ruleId: rule.id, eventKey: key, summary: eventSummary(e), judgedBy: "code", reason: why, results: [{ action: "skip", ok: true, detail: why }] }, { skipped: true });
    await noteRuleVerdict(app, rule, e, "skip");
    return `跳过：${why}`;
  };
  const g = engagement(e, said);
  if (rule.trigger.unless.includes("owner-engaged") && g.ownerEngaged) return skip("本人已经在这段讨论里");
  if (rule.trigger.unless.includes("answered") && g.answered) return skip("已经有人回复");
  let by: Decision["by"] = "code";
  let reason = rule.conditions ? describe(rule.conditions) : "";
  if (rule.judge !== "code") {
    const limit = takeAiBudget(app, budgetOf(rule));
    if (limit) return skip(limit);
    const v = await aiJudge(app, rule, e, talk);
    // 模型判为不匹配时只记结论，沿用原来的点火计数。
    if (!v?.match) {
      await (await ruleReply(app, rule, e))?.release(rule.id);
      if (v) await noteRuleVerdict(app, rule, e, "miss");
      await recordBrowserWatchResult(app, e, { status: "processed", matched: v ? false : null, reason: v?.reason ?? "模型没有给出判断" }, rule.id);
      return `模型判断不处理：${v?.reason ?? "没有给出判断"}`;
    }
    by = rule.judge;
    reason = v.reason;
  }
  const results = await runActions(app, rule, e, reason, { discussion: talk });
  await recordBrowserWatchResult(app, e, { status: "processed", matched: true, reason }, rule.id, results);
  await recordFiring(app, { ruleId: rule.id, eventKey: key, summary: eventSummary(e), judgedBy: by, reason, results });
  return results.map((r) => `${r.action}：${r.detail}`).join("；");
}

/**
 * A new message in a topic this rule's silent agent spoke in (a question it asked, an answer it
 * gave): the agent picks the topic up again, in its own session, a minute later so a burst of
 * replies arrives together. Once the owner speaks there it is the owner's, and the agent lets go.
 */
async function continueFollowed(app: App, rule: Rule, f: Followed, e: RuleEvent) {
  const key = `follow:${e.key}`;
  if (!await claimEvent(app, rule.id, key)) return;
  if (e.sender?.kind === "owner") {
    await unfollowTopic(app, f.chatId, f.topicId);
    const why = "本人接手了这个话题，Agent 不再跟进";
    await recordFiring(app, { ruleId: rule.id, eventKey: key, summary: eventSummary(e), judgedBy: "code", reason: why, results: [{ action: "skip", ok: true, detail: why }] }, { skipped: true });
    await noteRuleVerdict(app, rule, e, "skip");
    return;
  }
  const lane = `follow:${f.chatId}#${f.topicId}`;
  // One pickup at a time: a queued one reads this message too.
  if (await one(app.db, "select 1 from runs where lane = ? and status = 'queued'", lane)) return;
  const said = await discussion(app, e);
  const { followUp } = await import("./actions.ts");
  if (await (await ruleReply(app, rule, e))?.blocked()) return;
  const r = await followUp(app, rule, f, e, discussionText(e, said, 30, app.config.timezone), lane);
  if (!r.ok) await (await ruleReply(app, rule, e))?.release(rule.id);
  await recordFiring(app, { ruleId: rule.id, eventKey: key, summary: eventSummary(e), judgedBy: "code", reason: "Agent 跟进的话题有新消息", results: [r] });
  if (r.ok) await noteRuleVerdict(app, rule, e, r.action, r.runId);
}

type Decision = { match: boolean; by: "code" | "ai" | "code+ai" | "limit"; reason: string };

/** Model calls a rule may make in an hour when it judges by the model alone (or after conditions). */
const aiBudget = new Map<string, { hour: number; used: number }>();
/** All of a person's own rules share one hour's calls. */
const budgetOf = (rule: Pick<Rule, "id" | "userId">) => rule.userId ? `own:${rule.userId}` : rule.id;
function takeAiBudget(app: App, ruleId: string) {
  const { aiPerHour } = moduleConfig(app, RULES_MODULE, ruleSettings);
  const hour = Math.floor(Date.now() / 3600_000);
  const current = aiBudget.get(ruleId);
  const used = current?.hour === hour ? current.used : 0;
  if (used >= aiPerHour) return `这一小时已请模型判断 ${aiPerHour} 次`;
  aiBudget.set(ruleId, { hour, used: used + 1 });
}

export async function judge(app: App, rule: Pick<Rule, "id" | "userId" | "description" | "conditions" | "judge">, e: RuleEvent, opts: { ai?: boolean; previewUser?: string; replayBots?: Map<string, ChatBot[] | null>; code?: Decision } = {}): Promise<Decision> {
  // A schedule tick has nothing to look at: it fires (the agent it starts does the looking).
  if (e.kind === "schedule") return { match: true, by: "code", reason: "定时" };
  const useHost = !rule.userId && (!opts.previewUser || opts.previewUser === (await hostAccount(app)).userId);
  const read = eventReader(e, {
    chatBots: async (id) => {
      if (!useHost) return null;
      const channel = ruleContext("lark");
      return await (opts.replayBots ? channel?.chatBots?.(app, id, opts.replayBots) : channel?.chatBots?.(app, id)) ?? null;
    },
    isOwnApp: ownAppCheck(app, ruleContext("lark")),
  });
  if (opts.code) {
    if (!opts.code.match || rule.judge === "code" || opts.ai === false) return opts.code;
  } else if (rule.judge !== "ai") {
    // A meeting rule without conditions is about every meeting the owner joins; a document rule without
    // them, about every change of the documents it lists; an object rule, about every change of the
    // kind and states it names (inScope checked those).
    if (!rule.conditions && (e.kind === "member-added" || e.kind === "meeting" || e.kind === "doc" || e.kind === "object" || e.kind === "omem")) {
      if (rule.judge === "code") return { match: true, by: "code", reason: e.kind === "member-added" ? "有人进群" : e.kind === "meeting" ? "每场会议" : e.kind === "doc" ? "盯着的文档有变化" : e.kind === "omem" ? omemReason(e) : e.object?.change === "updated" ? `${e.object.label}有更新${e.object.note ? `：${e.object.note}` : ""}` : `${e.object?.label ?? "对象"}变成了「${e.object?.toLabel ?? ""}」` };
    } else {
      if (!rule.conditions || !(await evaluate(rule.conditions, read))) return { match: false, by: "code", reason: "" };
      if (rule.judge === "code") return { match: true, by: "code", reason: describe(rule.conditions) };
    }
  }
  if (opts.ai === false) return { match: true, by: rule.judge, reason: "（试运行没有请模型判断）" };
  const limit = takeAiBudget(app, budgetOf(rule));
  if (limit) return { match: false, by: "limit", reason: limit };
  const v = await aiJudge(app, rule as Rule, e, "", opts.previewUser);
  return v ? { match: v.match, by: rule.judge, reason: v.reason } : { match: false, by: rule.judge, reason: "模型没有给出判断" };
}

function omemReason(e: RuleEvent) {
  return `${OMEM_TYPE_LABEL[e.omem!.type]}：${e.omem!.title}${e.omem!.status ? `（${e.omem!.status}）` : ""}`;
}

// ---- trying a rule on what was captured -------------------------------------------------------

type MessageRow = { message_id: string; parent_id?: string | null; root_id?: string | null; chat_id: string; thread_id: string | null; sender_id: string | null; sender_name: string; sender_kind: string; msg_type: string; content: string; create_ms: number; mentions: string };

/** An event from a stored message (the capture keeps lark-cli's ids; `owner` is the owner's there). */
export async function eventFromRow(app: App, r: MessageRow, owner?: string | null): Promise<RuleEvent> {
  const chat = await one<{ name: string; chat_mode: string }>(app.db, "select name, chat_mode from lark_cursors where chat_id = ?", r.chat_id);
  const email = r.sender_id ? (await one<{ email: string | null }>(app.db, "select email from lark_people where cli_open_id = ?", r.sender_id))?.email ?? null : null;
  const mentions = json<{ id: string | { open_id?: string } }[]>(r.mentions, [])
    .map(m => typeof m.id === "string" ? m.id : m.id?.open_id).filter((id): id is string => !!id);
  const kind = r.sender_kind === "owner" ? "owner" : r.sender_kind === "app" ? "bot" : "user";
  const guest = kind === "user" ? await ruleContext("lark")?.capturedGuest?.(app, r.sender_id) : false;
  return {
    key: `lark:${r.message_id}`,
    kind: "message",
    at: new Date(r.create_ms).toISOString(),
    chat: { id: r.chat_id, name: chat?.name ?? r.chat_id, kind: chat?.chat_mode === "p2p" ? "p2p" : "group",
      users: chat?.chat_mode === "p2p" ? undefined : await groupUserCount(app, r.chat_id) },
    sender: { id: r.sender_id ?? undefined, name: r.sender_name, email, kind, guest },
    message: {
      id: r.message_id,
      text: r.content,
      type: r.msg_type,
      ...(mentions.length && { mentions }), ...(r.parent_id && { parentId: r.parent_id }), ...(r.root_id && { rootId: r.root_id }),
      mentionsOwner: !!owner && mentions.includes(owner),
      mentionsBot: false,
      topicId: r.thread_id,
      cardTitle: /<card title="([^"]*)"/.exec(r.content)?.[1] ?? null,
    },
    via: "test",
  };
}

/** `own`: the rule is this person's own: only group messages it could fire on now, as they see them. */
type TrialOptions = { chatId?: string; days?: number; limit?: number; ai?: boolean; own?: boolean };
const AI_SAMPLES = 5;

/**
 * The stored messages this person may read: by their copies, the spaces those are filed in and not kept 仅私下 from
 * them; one kept without a copy (a quoted parent) by its chat's copies. A chat filed nowhere has no space to go by.
 */
async function readableRows<T extends { message_id: string; chat_id: string }>(app: App, userId: string, rows: T[]) {
  const copies = await archivedMessageCopies(app, rows.map(r => r.message_id));
  const chats = new Map<string, { id: string; spaceId: string }[]>();
  const chatCopies = async (chatId: string) => {
    let found = chats.get(chatId);
    if (!found) {
      const uri = captureRoutingOf("lark")?.sourceUri?.(chatId) ?? "";
      // The live copy and its months (`<uri>@2026-01`; "A" sorts right after "@").
      chats.set(chatId, found = await all<{ id: string; spaceId: string }>(app.db,
        "select id, space_id spaceId from sources where uri = ? or (uri >= ? and uri < ?)", uri, `${uri}@`, `${uri}A`));
    }
    return found;
  };
  const of = await seqMap(rows, async r => copies.get(r.message_id) ?? await chatCopies(r.chat_id));
  const hidden = await hiddenPrivate(app, userId, "source", [...new Set(of.flat().map(c => c.id))]);
  return seqFilter(rows, async (_, i) => !of[i].length || await seqSome(of[i], async c => !hidden.has(c.id) && await can(app, userId, "sources.view", c.spaceId)));
}

async function recentRuleMessages(app: App, userId: string, allowed: Set<string> | null, rules: Pick<Rule, "spaceId">[], opts: TrialOptions) {
  const host = userId === (await hostAccount(app)).userId;
  const since = Date.now() - (opts.days ?? 3) * 86400_000;
  // Membership and its history cutoff must agree, even just after a member leaves a group.
  const chats = host ? null : await readerChats(app, userId, { fresh: true });
  const ids = opts.chatId ? [opts.chatId] : chats && [...chats.keys()];
  if (chats && (!chats.size || (opts.chatId && !chats.has(opts.chatId)))) return null;
  const homes = new Map<string, string>();
  const rows = await all<MessageRow & { parent_id: string | null }>(
    app.db,
    `select message_id, chat_id, thread_id, parent_id, sender_id, sender_name, sender_kind, msg_type, content, create_ms, mentions from lark_messages
     where create_ms > ? and sender_kind != 'system' and ${heldMessage("lark_messages")}
       ${ids ? "and chat_id in (" + ids.map(() => "?").join(",") + ")" : ""}
       ${chats ? "and not exists (select 1 from lark_chat_members c where c.chat_id=lark_messages.chat_id and c.user_id=? and c.since_ms>lark_messages.create_ms)" : ""}
     order by create_ms desc limit ?`,
    since, ...(ids ?? []), ...(chats ? [userId] : []),
    Math.min(opts.limit ?? 500, 2000),
  );
  // The host's account is not limited to its own chats; another's personal space still may be closed to it.
  const readable = host ? await readableRows(app, userId, rows) : rows;
  const samples = !allowed && rules.every(rule => !rule.spaceId) ? readable : await seqFilter(readable, async r => {
    const home = homes.get(r.chat_id) ?? await captureSpace(app, "lark", r.chat_id, userId);
    homes.set(r.chat_id, home);
    return (!allowed || allowed.has(home)) && rules.some(rule => !rule.spaceId || home === rule.spaceId);
  });
  const owner = host && samples.length ? await ruleContext("lark")?.capturedOwnerId?.().catch(() => undefined) : undefined;
  const events = new Map<MessageRow, RuleEvent>(), sight = opts.own ? await sightOf(app, userId) : null;
  for (const r of samples) {
    const e = await eventFromRow(app, r, owner), seen = sight ? await sight(e) : e;
    if (seen) events.set(r, seen);
  }
  return { samples: samples.filter(r => events.has(r)), homes, eventOf: (r: MessageRow) => events.get(r)! };
}

/**
 * Run a rule (saved or not) over recent captured messages without firing anything: which would
 * match and why. Rules that need the model are tried on a few of the condition matches only.
 */
export async function testRule(app: App, userId: string, input: RuleInput, opts: TrialOptions = {}) {
  const rule = ruleInputSchema.parse({ ...input, enabled: false });
  const allowed = await ruleScope(app, userId);
  if (!ruleVisible(rule, allowed)) throw new HttpError(403, "不能访问这条规则涉及的空间");
  if (rule.trigger.event === "meeting") {
    if (userId !== (await hostAccount(app)).userId) return { checked: 0, matches: [], note: "只有会议采集账号能查看最近的会议。" };
    return testMeetingRule(app, rule);
  }
  if (rule.trigger.event !== "message") return { checked: 0, matches: [], note: "只有“新消息”规则能拿最近的消息试" };
  const recent = await recentRuleMessages(app, userId, opts.own ? null : allowed, [rule], opts);
  if (!recent) return { checked: 0, matches: [] };
  const { samples, eventOf } = recent;
  const matches: { messageId: string; chat: string; sender: string; text: string; at: string; reason: string; by: string }[] = [];
  const allowAi = !!opts.ai && rule.judge !== "code";
  let aiTried = 0, checked = 0;
  for (const r of samples) {
    if (rule.judge === "ai" && !allowAi) break;
    const e = eventOf(r);
    const d = await judge(app, { ...rule, judge: allowAi ? rule.judge : "code", id: `test:${now()}`, ...(opts.own && { userId }) }, e, { ai: allowAi, previewUser: userId });
    checked++;
    if (allowAi && d.by !== "code") aiTried++;
    if (d.match) matches.push({ messageId: r.message_id, chat: e.chat!.name, sender: e.sender!.name, text: e.message!.text.slice(0, 200), at: e.at, reason: d.reason, by: d.by });
    if (matches.length >= 50 || aiTried >= AI_SAMPLES) break;
  }
  return {
    checked,
    matches,
    note: rule.judge === "ai" && !opts.ai ? "这条规则只交给模型判断：勾选“请模型判断”抽样试几条" : rule.judge === "code+ai" && !opts.ai ? "列出的是条件命中的消息，还要模型确认" : "",
  };
}

type ReplaySample = {
  messageId: string; chat: string; sender: string; text: string; at: string;
  oldReason: string | null; newReason: string | null; why?: string;
};

/** 两版共用一批可见消息和五个抽样名额。只比较判断结果和动作配置。 */
export async function replayRule(app: App, userId: string, oldRule: string | RuleInput, input: RuleInput, opts: TrialOptions = {}) {
  const old = typeof oldRule === "string" ? opts.own ? await ownRule(app, userId, oldRule) : await getRule(app, oldRule) : ruleInputSchema.parse({ ...oldRule, enabled: false });
  const next = ruleInputSchema.parse({ ...input, enabled: false });
  const allowed = await ruleScope(app, userId);
  if (!ruleVisible(old, allowed) || !ruleVisible(next, allowed)) throw new HttpError(403, "不能访问这条规则涉及的空间");
  const group = () => ({ total: 0, samples: [] as ReplaySample[] });
  const result = {
    checked: 0, compared: 0, oldHits: 0, newHits: 0, actionsChanged: !sameJson(old.actions, next.actions),
    oldOnly: group(), newOnly: group(), changed: group(), unjudged: group(), note: "",
  };
  if (old.trigger.event !== "message" || next.trigger.event !== "message") {
    result.note = "只有两版都是“新消息”规则时，才能拿最近的消息对比回放";
    return result;
  }

  const recent = await recentRuleMessages(app, userId, opts.own ? null : allowed, [old, next], opts);
  if (!recent) return result;
  const { samples, homes, eventOf } = recent;
  const mine = opts.own ? { userId } : {};
  result.checked = samples.length;
  const replayBots = new Map<string, ChatBot[] | null>();
  const budget = `replay:${userId}:${typeof oldRule === "string" ? oldRule : ""}`;
  let sampled = 0;
  for (const row of samples) {
    const e = eventOf(row);
    let needsModel = false;
    let why = "";
    const check = async (rule: ReturnType<typeof ruleInputSchema.parse>) => {
      if (rule.spaceId && rule.spaceId !== homes.get(row.chat_id)) return { match: false, reason: "" };
      const d = await judge(app, { ...rule, id: budget, ...mine }, e, { ai: false, previewUser: userId, replayBots });
      if (!d.match) return d;
      const { unless, waitMinutes } = rule.trigger;
      // 只读这批消息，避免实时查群把成员入群前的讨论带进判断。
      const said = unless.length || waitMinutes ? samples.filter(m =>
        m.chat_id === row.chat_id && (!waitMinutes || m.create_ms <= row.create_ms + waitMinutes * 60_000)
        && (row.thread_id ? m.thread_id === row.thread_id : m.create_ms >= row.create_ms - 30 * 60_000)
      ).slice(0, 80).reverse().map(m => opts.own ? { ...storedSaid(m), kind: eventOf(m).sender!.kind } : storedSaid(m)) : [];
      const g = engagement(e, said);
      if ((unless.includes("owner-engaged") && g.ownerEngaged) || (unless.includes("answered") && g.answered)) return { match: false, reason: "" };
      if (rule.judge === "code") return d;
      needsModel = true;
      if (!opts.ai) why = "未选择请模型判断";
      else if (sampled >= AI_SAMPLES) why = "未抽到";
      else if (takeAiBudget(app, budgetOf({ id: budget, ...mine }))) why = "回放已到每小时判断上限";
      else {
        const answer = await aiJudge(app, { ...rule, ...mine, temporary: null }, e, discussionText(e, said, 30, app.config.timezone), userId, "rule-judge-replay");
        if (answer) return answer;
        why = "模型没有给出判断";
      }
      return null;
    };
    const before = await check(old);
    const after = await check(next);
    if (needsModel) sampled++;

    let bucket;
    if (!before || !after) bucket = result.unjudged;
    else {
      result.compared++;
      if (before.match) result.oldHits++;
      if (after.match) result.newHits++;
      if (before.match !== after.match) bucket = before.match ? result.oldOnly : result.newOnly;
      else if (before.match && (result.actionsChanged || before.reason !== after.reason)) bucket = result.changed;
      else continue;
    }
    bucket.total++;
    if (bucket.samples.length < 10) bucket.samples.push({
      messageId: row.message_id, chat: e.chat!.name, sender: e.sender!.name, text: row.content.slice(0, 200), at: e.at,
      oldReason: before?.match ? before.reason : null, newReason: after?.match ? after.reason : null, ...(why && { why }),
    });
  }
  return result;
}

/** A meeting rule tried on the meetings omem saw recently (the owner joined, or started in a bot's group; no model, nothing fired). */
async function testMeetingRule(app: App, rule: Rule | ReturnType<typeof ruleInputSchema.parse>) {
  const events = await ruleContext("lark")?.recentMeetings?.(app, 30) ?? [];
  const matches: { messageId: string; chat: string; sender: string; text: string; at: string; reason: string; by: string; action?: string }[] = [];
  const action = rule.actions.find((a) => a.type === "meeting-bot");
  for (const e of events) {
    if (!meetingFromOk(rule, e)) continue;
    const d = await judge(app, { ...rule, id: `test:${now()}` }, e, { ai: false });
    if (d.match) matches.push({ messageId: e.meeting!.id, chat: `${e.meeting!.title || "（无标题会议）"}${e.meeting!.chat ? `（群「${e.meeting!.chat.name}」${e.meeting!.ownerIn === false ? "，你不在会上" : ""}）` : ""}`, sender: `${e.meeting!.participantCount === null ? "在会人数未知" : `在会 ${e.meeting!.participantCount ?? e.meeting!.participants.length} 人`}${typeof e.meeting!.invitedCount === "number" ? ` · 会邀 ${e.meeting!.invitedCount} 人` : ""}`, text: e.meeting!.participants.join("、"), at: e.at, reason: d.reason, by: d.by, ...(action ? { action: (await meetingConfirmation(action, e)).reason } : {}) });
  }
  return { checked: events.length, matches, note: events.length ? (rule.judge !== "code" ? "列出的是条件命中的会议，还要模型确认" : "") : "还没有记录到会议（启用会议规则后，omem 才开始留意你入会和机器人所在的群里发起的会议）" };
}
