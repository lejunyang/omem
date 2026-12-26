import { seqFilter, seqFlatMap, seqMap, seqSome } from "../../core/seq.ts";
import type { App, AppEvent } from "../../core/app.ts";
import { all, one, run, withinTx, dbTurnAtFirstQuery, dbEvent } from "../../core/db.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { isOwner } from "../../kernel/identity/permissions.ts";
import { mentionSettings } from "../../kernel/runs/mention-settings.ts";
import { accountProblem } from "../../context/items/members/member-routine.ts";
import { turnSpaceFor } from "../../core/users.ts";
import { runUser } from "../../kernel/identity/run-subjects.ts";
import { chatMessagesOf, notify } from "../../kernel/asks/notify.ts";
import { now, truncate } from "../../core/util.ts";
import { createRun, getRun, queuedInLane, registerRequeueHook, ResumeRunAt, setRunOutput, updateQueuedRun, type RunContext } from "../../kernel/agent/run/runs.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { mentionCutoff, mentionsEnabled } from "./state.ts";
import { quietReason } from "../chat/quiet.ts";
import { larkBy } from "../../kernel/runs/run-trigger.ts";
import { rulesJudging } from "../rules/store.ts";
import { sharedLadder, noteLadderHeld } from "../../kernel/runs/ladder.ts";
import { HANDLERS, messageClaims, singleReply, type Verdict } from "../../kernel/runs/handling.ts";
import { handledKey, mentionChannel, mentionChannels, type MentionChannel, type MentionChat, type MentionInfo, type MentionMessage, type Replied } from "./channel.ts";
import { triage, triageMaterial, triageSummary, triageText, type Triage, type TriageInput, reminderPoint } from "./triage.ts";
import { noteAsk, noteOwnerAnswered, ownerAnswered, settleSamples } from "./reply-learn.ts";
import { afterPreempted } from "./reply-ladder.ts";
import { mentionTitle, ownerText, pointText } from "./wording.ts";
import { ledger, mentionStop, requireMentionRun } from "./subject.ts";
import { RULE_WAIT_MS, AHEAD_WAIT_MS, INGEST_WAIT_MS, FOLLOW_WAIT_MS, HANDED_MS, type MentionWait, type MentionRunInput, type Found, type PickedMessage, spend, capNote, stillThere, laterUrgency, shortReminder, recentHandling, foundLine, replyMode, mentionInfo, askedFor, messageLines, startHandling, type MentionResult, cardLinks, mentionReplyClaims } from "./handling.ts";

export { mentionDeniedTools, type MentionRunInput, type Found, type PickedMessage, mentionUsage, replyMode, mentionInfo, startHandling, mentionTools, type MentionResult, submitMentionResult, notifyAsResult, continueProblem, continueDecided, cardLinks, mentionOf, replyToAsker } from "./handling.ts";

export type { MentionChannel, MentionChat, MentionInfo, MentionMessage } from "./channel.ts";
export { mentionCutoff };

// The card a handling's decision is put on: its answer handler is registered when the service starts, for cards left from before a restart.
import "./decide.ts";

const laneOf = async (app: App, userId: string, chatId: string, topicId: string | null) => `mention:${await isOwner(app, userId) ? "" : `${userId}:`}${chatId}#${topicId ?? ""}`;

/**
 * Messages the rules were handed too, in this process (by `<channel>:<message>`): the channel's usual
 * path brings a message here and to the rules together; a path of its own that only finds messages
 * looking for the owner (Feishu's search for @s of them) runs ahead of it.
 */
const withRules = new Map<string, number>();
function noteWithRules(channel: MentionChannel, ids: string[]) {
  const at = Date.now();
  for (const [k, t] of withRules) if (at - t > HANDED_MS) withRules.delete(k);
  for (const id of ids) withRules.set(`${channel.id}:${id}`, at);
}

/**
 * Queue the triage for messages a channel picked as looking for the owner. Call after they are stored
 * (their lines are what the run cites). Each message once; one waiting run per chat topic.
 * `ahead`: found by a path the rules do not get; the channel's read of the chat itself will call this
 * again with them, and hand them to the rules — the run waits for that (a few minutes at most).
 * `userId`: whom they look for. A member's come from what the bot heard or their own capture, never `ahead`
 * or `found`; `botless`: only their own capture saw them, so the bot cannot answer there.
 */
export async function queueMentions(app: App, userId: string, channel: MentionChannel, chat: MentionChat, messages: PickedMessage[], opts: { ahead?: boolean; found?: Found; botless?: boolean } = {}) {
  if (!moduleEnabled("mentions")) return null;
  const cutoff = await mentionCutoff(app);
  if (cutoff) messages = messages.filter(m => m.atMs >= cutoff);
  const cfg = await mentionSettings(app, userId);
  if (!opts.ahead && messages.length && await isOwner(app, userId)) {
    const ids = messages.map((m) => m.id);
    noteWithRules(channel, ids);
    if (!opts.found) {
      const keys = new Set(ids.map((id) => `${channel.id}:${id}`));
      await wakeWaitingMentions(app, "ahead", (wait) => "keys" in wait && wait.keys.some((key) => keys.has(key)));
    }
  }
  if (!cfg.enabled || (chat.kind === "p2p" && !cfg.p2p)) return null;
  if (opts.found) for (const m of messages) await messageClaims(app, { channel: channel.id, messageId: m.id, userId, entry: "mention" }).offerMention();
  const picked = await seqFilter(messages, async (m) => (await run(app.db, "insert or ignore into handled_messages(channel,message_id,rule,at) values(?,?,?,?)", await handledKey(app, channel, userId), m.id, chat.id, now())).changes > 0);
  let last = null;
  // One run per topic: a private chat, or a group's main stream, is one topic of its own.
  const byTopic = new Map<string, PickedMessage[]>();
  for (const m of picked) byTopic.set(m.topicId ?? "", [...(byTopic.get(m.topicId ?? "") ?? []), m]);
  for (const [topic, msgs] of byTopic) {
    const topicId = topic || null;
    const lane = await laneOf(app, userId, chat.id, topicId);
    const ids = msgs.map((m) => m.id);
    const latest = Math.max(...msgs.map((m) => m.atMs));
    const startAt = Math.max(Date.now() + 1_000, latest + cfg.delayMinutes * 60_000);
    const waiting = await queuedInLane(app, lane, "mention");
    if (waiting && waiting.input.channel === channel.id && await runUser(app, waiting.id) === userId) {
      const input = waiting.input as MentionRunInput;
      // 其他消息还在等认领者时，这批新消息到自己的分诊时间就能处理。
      const due = input.wait?.kind === "claim" && (await one<{ not_before: string }>(app.db, "select not_before from runs where id=?", waiting.id))!.not_before;
      await updateQueuedRun(app, waiting.id, {
        ...(due && startAt < Date.parse(due) ? { notBefore: new Date(startAt).toISOString() } : {}),
        input: { ...input, messageIds: [...new Set([...input.messageIds, ...ids])], ...(input.botless && !opts.botless ? { botless: false } : {}), ...(opts.ahead ? { ahead: true } : {}), ...(opts.found && !input.found ? { found: opts.found } : {}) },
      });
      last = await getRun(app, waiting.id);
      continue;
    }
    const who = msgs[0].sender || "有人";
    last = await createRun(app, {
      kind: "mention",
      userId,
      // The chat may be filed where a member cannot read; the run then works in their own space.
      spaceId: await turnSpaceFor(app, userId, await channel.spaceOf(app, chat.id, ids[0])),
      lane,
      notBefore: new Date(startAt).toISOString(),
      title: chat.kind === "p2p" ? `${who} 私聊找你` : `${who} 在「${chat.name}」找你`,
      trigger: { via: "mention", by: larkBy((await channel.messages(app, userId, [ids[0]]))[0]?.senderId, who), where: chat.kind === "p2p" ? "私聊" : chat.name },
      input: { channel: channel.id, chatId: chat.id, chatName: chat.name, chatKind: chat.kind, topicId, messageIds: ids, ...(opts.ahead ? { ahead: true } : {}), ...(opts.found ? { found: opts.found } : {}), ...(opts.botless ? { botless: true } : {}) } satisfies MentionRunInput,
    });
  }
  return last;
}

/**
 * What 整理 (ingest) found in a chat that wants the owner — someone asking them to do or decide
 * something, a matter stuck on them — goes the way someone looking for them goes (docs/v2/loops/mentions.md
 * “整理发现的”): the same free checks (rules first, read or answered meanwhile, taken by a watch or the
 * bot), the same triage and daily limits, the same handling that looks into it first, settles what it
 * can and puts to the owner only what is theirs, on the same card. Each message once: messages this
 * flow already has (someone @-ed the owner in them) are already being handled.
 *
 * Returns the run it went to; `already` when this flow has every message already; null when it cannot
 * go this way (no chat messages cited, the flow switched off, a private chat while those are off) — the
 * caller then tells the owner itself, so nothing is dropped. (Chats the owner is not in are the caller's
 * to refuse, as it does for items: agents/tools.ts notOwnersBusiness.)
 */
export async function handFound(app: App, f: { refs: string[]; what: string; itemId?: string; by: string }): Promise<{ run: string } | { already: string } | null> {
  const { userId } = await hostAccount(app);
  const cfg = await mentionSettings(app, userId);
  if (!await mentionsEnabled(app, userId)) return null;
  const cutoff = await mentionCutoff(app);
  const ids = await chatMessagesOf(app, f.refs);
  if (!ids.length) return null;
  for (const channel of mentionChannels()) {
    const stored = (await channel.messages(app, userId, ids)).filter(m => m.atMs >= cutoff);
    const newest = stored.at(-1);
    const chat = newest && await channel.chatOf?.(app, newest.id);
    if (!newest || !chat) continue;
    if (chat.kind === "p2p" && !cfg.p2p) return null;
    // Only the messages of that chat.
    const mine = await seqFilter(stored, async (m) => (await channel.chatOf?.(app, m.id))?.id === chat.id);
    const picked = mine.map((m) => ({ id: m.id, topicId: m.topicId, sender: m.sender, atMs: m.atMs }));
    const before = new Set((await seqFilter(picked, async (m) => one(app.db, "select 1 from handled_messages where channel = ? and message_id = ?", await handledKey(app, channel, userId), m.id))).map((m) => m.id));
    if (before.size === picked.length) return { already: `这几条消息“有人找你”已经在处理（${chat.kind === "p2p" ? "私聊" : `「${chat.name}」`}）` };
    const r = await queueMentions(app, userId, channel, chat, picked, { found: { what: truncate(f.what.trim(), 200), ...(f.itemId ? { itemId: f.itemId } : {}), by: f.by } });
    return r ? { run: r.id } : { already: "这几条消息“有人找你”已经在处理" };
  }
  return null;
}

/** A rule took the message (rules come first: this is for what no rule handles). */
/**
 * Messages this flow left to a rule whose run then failed or was cancelled (rule-return.ts) come back:
 * a run of their own, at once (the owner had their time with the message long ago), which does not
 * step aside for that rule again. The free checks still apply — read or answered meanwhile, it ends.
 */
export async function queueReturned(app: App, channel: MentionChannel, chat: Pick<MentionRunInput, "chatId" | "chatName" | "chatKind" | "topicId">, ids: string[], returned: { rule: string; why: string }) {
  const { userId } = await hostAccount(app);
  if (!await mentionsEnabled(app, userId)) return null;
  const cutoff = await mentionCutoff(app);
  const found = (await channel.messages(app, userId, ids)).filter(m => m.atMs >= cutoff);
  if (!found.length) return null;
  for (const m of found) await claimsFor(app, userId, channel, chat.chatId, m).offerMention();
  const who = [...new Set(found.map((m) => m.sender))].join("、");
  return createRun(app, {
    kind: "mention",
    userId,
    spaceId: await channel.spaceOf(app, chat.chatId, found[0].id),
    lane: await laneOf(app, userId, chat.chatId, chat.topicId),
    title: truncate(`${chat.chatKind === "p2p" ? `${who} 私聊找你` : `${who} 在「${chat.chatName}」找你`}（规则没处理完，交回这里）`, 80),
    trigger: { via: "mention", by: larkBy(found[0].senderId, who), where: chat.chatKind === "p2p" ? "私聊" : chat.chatName },
    input: { channel: channel.id, chatId: chat.chatId, chatName: chat.chatName, chatKind: chat.chatKind, topicId: chat.topicId, messageIds: found.map((m) => m.id), returned } satisfies MentionRunInput,
  });
}

function claimsFor(app: App, userId: string, channel: MentionChannel, chatId: string, m: MentionMessage) {
  return messageClaims(app, { channel: channel.id, messageId: m.id, chatId, userId, entry: "mention",
    ruleKey: channel.ruleKey(m.id), since: new Date(m.atMs).toISOString() });
}

async function ruleOn(claims: ReturnType<typeof messageClaims>) {
  // 有分发认领时按它接手，先前点火的记录仍留在原处。
  if (await claims.lease()) return null;
  const claim = await claims.rule();
  return claim?.failed ? null : claim;
}

/** The ingest run reading these lines, still to come or under way. */
/** An ingest run on these sources queued by `by` (the first look here): later ones are about later lines, not waited for. */
async function ingestPending(app: App, sourceIds: string[], by: string) {
  if (!sourceIds.length) return false;
  return !!await one(app.db,
    `select 1 from runs where kind = 'ingest' and status in ('queued','running') and created_at <= ?
      and exists (select 1 from json_each(runs.input, '$.sourceIds') j where j.value in (${sourceIds.map(() => "?").join(",")}))`,
    by, ...sourceIds);
}

async function waitReady(app: App, wait: MentionWait, ingestBy: string, runId: string) {
  if (wait.kind === "claim") {
    const pending = await pendingClaims(app, await runUser(app, runId), wait.keys);
    return pending.keys.length !== wait.keys.length || pending.until !== wait.until;
  }
  if (wait.kind === "ingest") return !await ingestPending(app, wait.sources, ingestBy);
  if (wait.kind === "ahead") return wait.keys.every((key) => withRules.has(key));
  if (wait.kind === "follow") {
    const userId = await runUser(app, runId);
    return !await seqSome(wait.keys, id => followLooking(app, userId, wait.chatId, id));
  }
  return !wait.keys.some(rulesJudging);
}

/** 同一话题沿用原来的等待运行。最早的一条到期时重读，换人或办完也能提前醒来。 */
async function pendingClaims(app: App, userId: string, ids: string[]) {
  const wait = { kind: "claim" as const, keys: [] as string[], until: Infinity };
  for (const messageId of ids) {
    const claim = await messageClaims(app, { channel: "lark", messageId, userId, entry: "mention" }).lease();
    if (claim && claim.actor !== "mention" && (claim.status === "waiting" || claim.status === "held")) {
      wait.keys.push(messageId);
      wait.until = Math.min(wait.until, claim.expiresAt);
    }
  }
  return wait;
}

async function followLooking(app: App, userId: string, chatId: string, messageId: string) {
  const claims = messageClaims(app, { channel: "lark", messageId, chatId, userId, entry: "mention" });
  return !await claims.lease() && !!(await claims.situation())?.runId;
}

async function wakeWaitingMentions(app: App, kind: MentionWait["kind"], matches: (wait: MentionWait) => boolean = () => true) {
  const at = now();
  const rows = await all<{ id: string; input: string }>(app.db, `select id, input from runs
    where kind = 'mention' and status = 'queued' and not_before > ? and json_extract(input, '$.wait.kind') = ?`, at, kind);
  for (const row of rows) {
    const { wait, ingestBy } = JSON.parse(row.input) as MentionRunInput;
    if (wait && ingestBy && matches(wait) && await waitReady(app, wait, ingestBy, row.id)) await updateQueuedRun(app, row.id, { notBefore: at });
  }
}

registerRequeueHook(async (app) => {
  if (!moduleEnabled("mentions")) return;
  const wake = async (kind: "ingest" | "rules" | "claim", key?: string) => {
    if (!app.db.isOpen) return;
    try {
      await wakeWaitingMentions(app, kind, (wait) => !key || ("keys" in wait && wait.keys.includes(key)));
    } catch (e) {
      console.warn(`[omem] 唤醒“有人找你”的运行失败：${(e as Error).message}`);
    }
  };
  const onRun = (e: AppEvent) => dbTurnAtFirstQuery(async () => {
    if (e.type !== "run" || !["done", "failed", "cancelled"].includes(e.status)) return;
    if (!await one(app.db, "select 1 from runs where id = ? and kind = 'ingest'", e.runId)) return;
    // A cancelled batch can be folded into an older one in the same transaction.
    queueMicrotask(() => dbEvent(() => wake("ingest")));
  });
  const onJudged = (key: string) => dbTurnAtFirstQuery(() => wake("rules", key));
  const onClaim = (id: string) => dbTurnAtFirstQuery(() => wake("claim", id));
  app.events.on("event", onRun);
  app.events.on("rules-judged", onJudged);
  app.events.on("reply-claim", onClaim);
  app.events.once("close", () => {
    app.events.off("event", onRun);
    app.events.off("rules-judged", onJudged);
    app.events.off("reply-claim", onClaim);
  });
  // An ingest may have ended offline; in-process rule judgments do not survive a restart.
  await wake("ingest");
  await wake("rules");
  await wake("claim");
});

/**
 * A short reminder only copies over what someone wrote to the owner, who was @-ed or written to directly and
 * so already told by Feishu: sent at once it is the same message twice. It waits `notify.firstNudgeDelayMinutes`
 * in a run of its own (its own lane: new messages of the chat still go to a triage of their own) and goes then
 * only for what the owner has not answered or reacted to meanwhile — a “还没回”.
 */
async function holdReminder(app: App, from: RunContext["run"], input: MentionRunInput, open: MentionMessage[], summary: string, what: string) {
  const minutes = app.config.notify.firstNudgeDelayMinutes;
  const { userId } = await requireMentionRun(app, from.id);
  return createRun(app, {
    kind: "mention", userId, spaceId: from.spaceId, parentId: from.id,
    lane: `${await laneOf(app, userId, input.chatId, input.topicId)}#nudge`,
    notBefore: new Date(Date.now() + minutes * 60_000).toISOString(),
    title: `${from.title} · ${minutes} 分钟后还没回再提醒`,
    input: { channel: input.channel, chatId: input.chatId, chatName: input.chatName, chatKind: input.chatKind, topicId: input.topicId, messageIds: open.map((m) => m.id), nudge: { what, summary } } satisfies MentionRunInput,
  });
}

/** The held reminder is due: what is still unanswered goes to the owner; nothing when they answered, reacted, or another path took it. */
async function nudgeIfUnanswered(app: App, userId: string, channel: MentionChannel, runId: string, input: MentionRunInput, stored: MentionMessage[]) {
  const open: MentionMessage[] = [];
  for (const m of stored) {
    const claims = claimsFor(app, userId, channel, input.chatId, m);
    if (await channel.takenElsewhere(app, userId, input.chatId, m) || (await isOwner(app, userId) && !await claims.lease() && await claims.toldOwner())) continue;
    if (await channel.ownerSeen(app, userId, m, (await mentionSettings(app, userId)).skipWhen)) continue;
    open.push(m);
  }
  if (open.length) await stillThere(app, userId, channel, open);
  if (!open.length) return { quiet: true, summary: "你已经回了、表了态，或者别的处理接手了，不再提醒" };
  const minutes = app.config.notify.firstNudgeDelayMinutes;
  await shortReminder(app, input, open, runId, { what: input.nudge!.what, note: `过了 ${minutes} 分钟你还没回` });
  return { summary: `${input.nudge!.summary}；过了 ${minutes} 分钟你还没回，发了简短提醒。` };
}

export async function runMention(ctx: RunContext) {
  const { app } = ctx;
  // A member turned it off or left the chat since it was queued: nothing is read or sent.
  const stopped = await mentionStop(app, ctx.run.id);
  if (stopped) return { quiet: true, summary: `${stopped}，不再处理` };
  const { userId } = await requireMentionRun(app, ctx.run.id);
  // The rules, and what has told the owner already, are the owner's: they say nothing about a member's side.
  const host = await isOwner(app, userId);
  const settings = await mentionSettings(app, userId);
  const { yielded, verdict: noteStage } = await ledger(app, userId);
  let input = ctx.run.input as MentionRunInput;
  const channel = mentionChannel(input.channel);
  let stored = await channel.messages(app, userId, input.messageIds);
  const ingestBy = input.ingestBy ?? now();
  // Older queued retries have only the first look's timestamp.
  const started = input.waitStartedAt ?? (input.ingestBy ? Date.parse(input.ingestBy) : undefined);
  const canWait = (ms: number) => started === undefined || Date.now() < started + ms;
  const later = (wait: MentionWait, text: string): never => {
    const waitStartedAt = started ?? Date.now();
    ctx.event("status", { text });
    const at = wait.kind === "claim" ? wait.until : waitStartedAt + { ahead: AHEAD_WAIT_MS, rules: RULE_WAIT_MS, follow: FOLLOW_WAIT_MS, ingest: INGEST_WAIT_MS }[wait.kind];
    throw new ResumeRunAt(at, {
      input: { ...input, wait, waitStartedAt, ingestBy },
      ready: () => waitReady(app, wait, ingestBy, ctx.run.id),
    });
  };
  if (singleReply(app) && channel.id === "lark") {
    const wait = await pendingClaims(app, userId, stored.map(m => m.id));
    if (wait.keys.length) {
      if (input.triagedBy || wait.keys.length === stored.length) later(wait, "等认领这几条消息的入口处理完");
      // 同一话题还混有可以分诊的消息。原运行处理这些，未决部分在同一条队列继续等。
      const pending = new Set(wait.keys);
      stored = stored.filter(m => !pending.has(m.id));
      const deferred = { ...input, messageIds: wait.keys, wait, ingestBy, waitStartedAt: started ?? Date.now() };
      input = { ...input, messageIds: stored.map(m => m.id) };
      await withinTx(app.db, async () => {
        await run(app.db, "update runs set input=? where id=?", JSON.stringify(input), ctx.run.id);
        const { lane, spaceId, title, parentId, trigger } = ctx.run;
        await createRun(app, { kind: "mention", userId, lane, spaceId, title, parentId, trigger, input: deferred, notBefore: new Date(wait.until).toISOString() });
      });
    }
  }
  if (input.nudge) return nudgeIfUnanswered(app, userId, channel, ctx.run.id, input, stored);
  // Rules first: found ahead of them, wait until the chat's own read hands them the messages;
  // while they are still judging these messages, wait for their answer.
  // Handed back by a rule whose run did not finish (rule-return.ts): the rules had their turn, no waiting or stepping aside for them.
  const returned = input.returned;
  if (returned) ctx.event("status", { text: `规则「${returned.rule}」接手过这条消息，但它的运行${returned.why}，交回这里照常处理` });
  if (!returned && input.ahead && canWait(AHEAD_WAIT_MS)) {
    const keys = stored.map((m) => `${channel.id}:${m.id}`).filter((key) => !withRules.has(key));
    if (keys.length) later({ kind: "ahead", keys }, "等群里读到这几条消息，交给规则");
  }
  if (host && !returned && canWait(RULE_WAIT_MS)) {
    const keys = stored.map((m) => channel.ruleKey(m.id)).filter(rulesJudging);
    if (keys.length) later({ kind: "rules", keys }, "规则还在判断这几条消息");
  }
  // A persistent follow of the chat is looking at these: wait for what it tells the owner.
  if (!returned && canWait(FOLLOW_WAIT_MS)) {
    const keys = (await seqFilter(stored, (m) => followLooking(app, userId, input.chatId, m.id))).map((m) => m.id);
    if (keys.length) later({ kind: "follow", chatId: input.chatId, keys }, "持续跟进还在看这几条消息");
  }
  // Still the owner's to answer: no rule took it, not read, reacted to or answered meanwhile, and nothing else took it.
  const open: MentionMessage[] = [];
  const taken: string[] = [];
  const claimsOf = (m: MentionMessage) => claimsFor(app, userId, channel, input.chatId, m);
  for (const m of stored) {
    const claims = claimsOf(m);
    const lease = await claims.lease();
    if (lease && await claims.blocked()) {
      const to = HANDLERS[lease.actor];
      taken.push(`${to}已经接手`);
      await yielded({ event: m.id, actor: "mention", to, reason: "分发时已认领", runId: ctx.run.id });
      continue;
    }
    const rule = returned || !host ? null : await ruleOn(claims);
    if (rule) {
      taken.push(`规则「${rule.rule}」${rule.waiting ? "在等着处理" : "处理了"}`);
      await yielded({ event: m.id, actor: "mention", to: `规则「${rule.rule}」`, reason: rule.waiting ? "规则在等着处理这条消息" : "规则处理了这条消息", runId: ctx.run.id });
      continue;
    }
    if (!lease && await channel.takenElsewhere(app, userId, input.chatId, m)) {
      // Who: the path before this one that took it (core/handling.ts REPLY_ORDER), or the 关注 replying in this chat.
      const holder = await claims.yieldTo();
      await yielded({ event: m.id, actor: "mention", to: holder?.label ?? "这个群的关注", reason: holder ? `${holder.label}已经接手` : "这个群的关注在管这里的回复", runId: ctx.run.id });
      continue;
    }
    const told = host && !lease && await claims.toldOwner();
    if (told) {
      taken.push(`${told.label}${told.decision === "replied" ? "已经在群里答了" : "已经告诉你了"}`);
      await yielded({ event: m.id, actor: "mention", to: told.label, reason: `${told.label}已经接手`, runId: ctx.run.id });
      continue;
    }
    if (await channel.ownerSeen(app, userId, m, settings.skipWhen)) continue;
    open.push(m);
  }
  // Recalled meanwhile (sent by mistake, taken back): nothing is left to answer, and nothing to tell.
  const recalled = open.length ? await stillThere(app, userId, channel, open) : 0;
  // The ingest run on these lines first: its items are what the triage and the handler see, not duplicates.
  if (open.length && canWait(INGEST_WAIT_MS)) {
    const sources = [...new Set(open.map((m) => m.sourceId).filter((s): s is string => !!s))];
    if (await ingestPending(app, sources, ingestBy)) later({ kind: "ingest", sources }, "等这几条消息的整理结束");
  }
  // Sample once, after waiting, so it includes messages merged into the queued run.
  await settleSamples(app);
  await noteAsk(app, userId, ctx.run.id, channel, input, open.length ? open : await seqFilter(stored, async (m) => !await claimsOf(m).blocked() && !(host && await ruleOn(claimsOf(m)))));
  if (!open.length && recalled) return { quiet: true, summary: "对方已经撤回了消息，不用提醒" };
  if (!open.length) return { quiet: true, summary: taken.length ? `${[...new Set(taken)].join("；")}，这里不再处理` : "本人已经看过或回复了，或者已经有别的处理者在管，不用提醒" };
  if (input.triagedBy && open.length !== input.messageIds.length) return { quiet: true, summary: "已有消息交给了别的处理者，原来的合并提醒不再发送" };
  // The same person in the same topic, a handling still around: the new messages go to it, no new triage.
  const earlier = await recentHandling(app, userId, input, [...new Set(open.map((m) => m.senderId).filter((s): s is string => !!s))]);
  if (earlier) {
    const prev = await getRun(app, earlier.id);
    if (earlier.status === "queued") {
      const m = prev.input.mention as MentionInfo;
      const more = mentionInfo(channel, input, open, m.reply, m.urgency, m.what, m.from);
      await updateQueuedRun(app, earlier.id, { input: { ...prev.input, task: `${prev.input.task}\n\n# 后来又发了\n\n${messageLines(app, channel, open)}`, problem: [prev.input.problem, await askedFor(app, open, userId)].filter(Boolean).join("\n"), mention: { ...m, messageIds: [...new Set([...m.messageIds, ...more.messageIds])], refs: [...new Set([...m.refs, ...more.refs])], lastMessageId: more.lastMessageId } } });
      return { quiet: true, summary: "同一个人在同一话题又发了消息，并进还没开始的那次处理（在下面的“后续任务”里）", joined: earlier.id };
    }
    // Carrying on with a matter already being handled: not a new one, today's allowance is not touched.
    const m = prev.input.mention as MentionInfo;
    const r = await startHandling(app, channel, ctx.run, input, open, { action: "handle", what: m.what, handler: String(prev.input.spec ?? "assistant"), urgency: m.urgency, canProgress: m.reply === "auto", reason: `接着 ${earlier.id}`, by: "设置" }, earlier.id);
    return { summary: "同一个人在同一话题又发了消息，交给接着处理的那次运行（在下面的“后续任务”里）", handleRun: r.id };
  }
  if (!input.triagedBy && !await spend(app, userId, "triage")) {
    await noteLadderHeld(app, userId, "triage");
    await shortReminder(app, input, open, ctx.run.id, { note: await capNote(app, userId, "triage", true) });
    for (const m of open) await noteStage({ event: m.id, actor: "mention", stage: "triage", verdict: "notify", runId: ctx.run.id });
    return { summary: await capNote(app, userId, "triage", false) };
  }
  let t: Triage, material: Record<string, string>;
  if (input.triagedBy) {
    ({ triage: t, material } = (await getRun(app, input.triagedBy)).output as { triage: Triage; material: Record<string, string> });
    await setRunOutput(app, ctx.run.id, { triage: t, material });
  } else {
    const tInput: TriageInput = { chatId: input.chatId, chatName: input.chatName, chatKind: input.chatKind, topicId: input.topicId, spaceId: ctx.run.spaceId ?? await channel.spaceOf(app, input.chatId, open[0].id), messages: open };
    material = await triageMaterial(app, userId, channel, tInput, ctx.run.id);
    // Handed over by 整理 (handFound): nobody may have @-ed the owner; what it read the owner is wanted for is part of the case.
    if (input.found) material["整理读到的（这些消息没有点名本人时，是整理判断要本人做或定的事）"] = await foundLine(app, input.found);
    t = await triage(app, userId, material, { needProgress: await replyMode(app, userId, channel, input) === "auto", signal: ctx.signal, ref: ctx.run.id, chatId: input.chatId });
    ctx.event("status", { text: triageText(t), triage: t });
    await setRunOutput(app, ctx.run.id, { triage: t, material });
    const verdict = t.unsure ? null : ({ ignore: "quiet", notify: "notify", handle: "escalate" } as const)[t.action];
    for (const m of open) await noteStage({ event: m.id, actor: "mention", stage: "triage", verdict, runId: ctx.run.id });
  }
  const claims = mentionReplyClaims(app, userId, channel.id, open.map(m => m.id));
  if (await claims.blocked()) {
    const messageIds = open.map(m => m.id);
    const wait = await pendingClaims(app, userId, messageIds);
    if (wait.keys.length) {
      if (input.triagedBy) later(wait, "等认领这几条消息的入口处理完");
      // 分诊已经做过，放在原来的延后提醒里等，后来的消息仍能单独分诊。
      await createRun(app, { kind: "mention", userId, parentId: ctx.run.id, spaceId: ctx.run.spaceId, title: ctx.run.title,
        lane: `${await laneOf(app, userId, input.chatId, input.topicId)}#nudge`, notBefore: new Date(wait.until).toISOString(),
        input: { ...input, messageIds, wait, ingestBy, triagedBy: ctx.run.id } satisfies MentionRunInput });
    }
    return { quiet: true, summary: triageSummary(t, "分诊期间别的入口接手了。"), triage: t };
  }
  if (t.action === "ignore") {
    await claims.release();
    return { quiet: true, summary: triageSummary(t), triage: t };
  }
  const shared = await sharedLadder(app, userId);
  const quick = !!settings.firstLook;
  if (t.action === "notify" && !(shared && quick)) {
    // What is wanted of the owner, in a sentence (a decision model picks, it does not write). Nothing
    // wanted of them, or a reminder the judge would rather have dropped: not a ping, the day's summary.
    const point = shared || t.what ? null : await reminderPoint(app, userId, material, ctx.signal);
    const told = { ...t, what: pointText(shared ? open.at(-1)!.text : t.what || point?.what, 60) };
    const later = t.urgency !== "urgent" && (!!t.unsure || !!point?.none);
    if (shared || point) await setRunOutput(app, ctx.run.id, { triage: told });
    if (!later && t.urgency !== "urgent") {
      const held = await holdReminder(app, ctx.run, input, open, triageSummary(told), told.what);
      return { summary: triageSummary(told, `对方是私聊或点名找你，飞书已经提醒过你，这里不再转一遍原话：${app.config.notify.firstNudgeDelayMinutes} 分钟后你还没回、也没表态，再提醒一次（看下面“后续任务”里的那次运行）。`), triage: told, nudgeRun: held.id };
    }
    await shortReminder(app, input, open, ctx.run.id, { what: told.what, urgency: t.urgency, later });
    return { summary: triageSummary(told, later ? `没有要你现在做的事，不单独推送：${app.config.notify.laterTimes.length ? "放进当天的汇总" : "只留在网页的通知里"}。` : "已发简短提醒。"), triage: told };
  }
  // A rule may have taken these while the triage was judging (the rule fires on the same message): it goes first.
  const late = returned || !host ? null : (await seqMap(open, (m) => ruleOn(claimsOf(m)))).find(Boolean);
  if (late) return { quiet: true, summary: triageSummary(t, `分诊期间规则「${late.rule}」${late.waiting ? "接下了" : "处理了"}，这里不再处理。`), triage: t };
  // No AI of theirs can take it now: they are told what was asked, and nothing is looked into.
  const problem = await accountProblem(app, userId);
  if (problem) {
    await shortReminder(app, input, open, ctx.run.id, { note: `现在没有能替你查的 AI（${problem}），只发简短提醒`, what: t.what, urgency: t.urgency });
    return { summary: triageSummary(t, `没有交出去：${problem}。`), triage: t };
  }
  // 共用阶梯的快看在预查之后扣份额。转交深查只再扣深查总数。
  const allowed = shared && quick ? true : await spend(app, userId, "handle", shared ? "deep" : undefined);
  if (allowed !== true) {
    const note = allowed === "total" ? "今天的深查次数已到上限，只发简短提醒" : await capNote(app, userId, "handle", true);
    await shortReminder(app, input, open, ctx.run.id, { note, what: t.what, urgency: t.urgency });
    for (const m of open) await noteStage({ event: m.id, actor: "mention", stage: "handle", verdict: "notify", runId: ctx.run.id });
    return { summary: triageSummary(t, `没有交出去：${allowed === "total" ? note : await capNote(app, userId, "handle", false)}。`), triage: t };
  }
  // 帮你回复 on: the fast first look tries first, and hands on to the same handling only what it cannot answer.
  if (quick) {
    const look = await (await import("./first-look.ts")).queueMentionLook(app, channel, ctx.run, input, open, t, material);
    return { summary: triageSummary(t, `先交给“帮你回复”快速看一眼：答得了就带着拟好的回复提醒你，答不了再交给${t.handler === "assistant" ? "主助手" : t.handler}，看下面“后续任务”里的那次运行。`), triage: t, lookRun: look.id };
  }
  const r = await startHandling(app, channel, ctx.run, input, open, t, null, material);
  return { summary: triageSummary(t, `已交给${t.handler === "assistant" ? "主助手" : t.handler}：它查了什么、结论是什么，看下面“后续任务”里的那次运行。`), triage: t, handleRun: r.id };
}

/** The rule that took one of a handling's messages since it was queued (rules come first, whenever they come); a member's side has none. */
export async function ruleTook(app: App, userId: string, m: Pick<MentionInfo, "channel" | "chatId" | "messageIds">) {
  if (!await isOwner(app, userId)) return null;
  const channel = mentionChannel(m.channel);
  for (const x of await channel.messages(app, userId, m.messageIds)) {
    const rule = await ruleOn(claimsFor(app, userId, channel, m.chatId, x));
    if (rule) return rule;
  }
  return null;
}

/**
 * Run a handling (jobs.ts "agent" with `mention`): within `timeoutMinutes`; what it handed in
 * (`mention_result`) becomes the reminder — the host's title around its point, its text, and buttons
 * for what is the owner's to decide — unless it said nothing; one that handed nothing in is read
 * from its answer; failing or too slow, the short reminder. A rule that took the messages meanwhile
 * goes first: the handling ends without a word (unless it already answered the asker).
 */
export async function runMentionHandling(ctx: RunContext, inner: (ctx: RunContext) => Promise<Record<string, unknown>>) {
  const { app } = ctx;
  const stopped = await mentionStop(app, ctx.run.id);
  if (stopped) return { quiet: true, summary: `${stopped}，没有再查` };
  const { userId } = await requireMentionRun(app, ctx.run.id);
  const { yielded: noteYield, verdict: noteVerdict } = await ledger(app, userId);
  const m = ctx.run.input.mention as MentionInfo;
  const channel = mentionChannel(m.channel);
  const minutes = (await mentionSettings(app, userId)).timeoutMinutes;
  const timeout = AbortSignal.timeout(minutes * 60_000);
  const notified = async () => !!await one(app.db, "select 1 from notifications where json_extract(context, '$.runId') = ?", ctx.run.id);
  const found = async () => await channel.messages(app, userId, m.messageIds);
  const record = async (verdict: Verdict) => {
    for (const event of m.messageIds) await noteVerdict({ event, actor: "mention", stage: "handle", verdict, runId: ctx.run.id });
  };
  // A choice or a request to investigate on the card is the owner's own, with a new result about the same messages.
  const requested = !!(ctx.run.input.decided || ctx.run.input.firstLookRequested);
  const claims = mentionReplyClaims(app, userId, m.channel, m.messageIds);
  if (!requested && await claims.blocked()) return { quiet: true, summary: "别的入口已经接手，没有再查" };
  // Its own (the owner's choice), or handed back by a rule whose run did not finish (rule-return.ts): it does not step aside for a rule.
  const own = requested || !!ctx.run.input.afterRule;
  const yielded = async (rule: { rule: string; waiting: boolean }, when: string) => {
    for (const id of m.messageIds) await noteYield({ event: id, actor: "mention", to: `规则「${rule.rule}」`, reason: `${when}规则${rule.waiting ? "接下了" : "处理了"}这条消息`, runId: ctx.run.id });
    ctx.event("status", { text: `${when}规则「${rule.rule}」${rule.waiting ? "接下了" : "处理了"}这条消息，这里不再提醒` });
  };
  // Every message it was asked about was recalled before it started: nothing to look into.
  const asked = await found();
  if (asked.length && await stillThere(app, userId, channel, asked) && !asked.length) return { quiet: true, summary: "对方已经撤回了消息，没有再查" };
  // A rule took the messages between the triage and now (the rules were handed them later): it handles them.
  const before = own ? null : await ruleTook(app, userId, m);
  if (before) {
    await yielded(before, "开始查之前");
    return { quiet: true, summary: `规则「${before.rule}」${before.waiting ? "接下了" : "处理了"}这条消息，没有再查` };
  }
  try {
    const out = await inner({ ...ctx, signal: AbortSignal.any([ctx.signal, timeout]) });
    const lookId = ctx.run.input.firstLookRequested;
    if (typeof lookId === "string") await (await import("./first-look.ts")).resumeDirections(app, lookId, ctx.run.id);
    const output = (await getRun(app, ctx.run.id)).output;
    // A reply drafted for the owner (reply_to_asker in draft mode), not sent yet.
    const held = output.mentionReply as { pending?: string } | undefined;
    let draft = typeof held?.pending === "string" && held.pending.trim() ? held.pending : "";
    const drop = async (why: string) => {
      if (draft) await setRunOutput(app, ctx.run.id, { mentionReply: { dropped: draft, why } });
      draft = "";
    };
    const replied = output.mentionReply as Partial<Replied> | undefined;
    const sent = replied?.via && replied.ok !== false;
    // A member turned it off or left while this looked into it: nothing of it reaches them, or the asker.
    const off = await mentionStop(app, ctx.run.id);
    if (off) {
      await drop(off);
      return { ...out, quiet: true };
    }
    // Nothing for the owner: the draft goes nowhere either.
    if (await quietReason(app, ctx.run.id)) {
      await drop("这一轮没有要告诉本人的");
      if (!sent) await claims.release();
      await record(sent ? "answered" : "quiet");
      return { ...out, quiet: true };
    }
    if (!requested && await claims.blocked()) {
      await drop("别的入口已经接手");
      return { ...out, quiet: true };
    }
    // A rule took it while this looked into it: its run tells the owner what there is to tell.
    const during = own || replied?.via || await notified() ? null : await ruleTook(app, userId, m);
    if (during) {
      await drop(`规则「${during.rule}」接手了`);
      await yielded(during, "查的时候");
      return { ...out, quiet: true };
    }
    // 草稿可能在本人先回或交给本人定时撤下，按最后留下的结果记。
    let verdict: Verdict = sent ? "answered" : "notify";
    // It told the owner itself (an Agent 档案 with its own notify): the draft comes as its own card.
    if (await notified() && draft && channel.reply) {
      // Not when the owner already answered there (the sample says so; nothing to click).
      const self = await ownerAnswered(app, userId, m);
      if (self) {
        await noteOwnerAnswered(app, ctx.run.id, self, true);
        await afterPreempted(app, userId, m.channel, m.chatKind);
        await drop("本人已经自己回了");
      }
    }
    if (await notified() && draft && channel.reply) {
      await claims.finish();
      const id = await channel.reply.draft(app, ctx.run.id, m, draft).catch((e) => void console.warn(`[omem] 有人找你的回复草稿没有发出：${(e as Error).message}`));
      if (id) {
        await setRunOutput(app, ctx.run.id, { mentionReply: { draft: id } });
        verdict = "answered";
      }
    }
    if (!await notified()) {
      const result = output.mentionResult as MentionResult | undefined;
      const answer = String(out.answer ?? "").trim();
      const text = await ownerText(app, result ? result.body : answer === "（没有输出）" ? "" : answer);
      // The next request on the same card reads this run's answer.
      if (lookId && result) out.answer = text;
      // The owner answered there themselves while this looked into it: no draft for them to click, and
      // what it found is not a ping — the day's summary, where the send-time check drops what their own
      // words already cover (reply-learn.ts ownerAnswered; the sample says they answered first).
      const self = !requested && !replied?.via ? await ownerAnswered(app, userId, m) : null;
      let rested = "";
      if (self) {
        if (draft) {
          await noteOwnerAnswered(app, ctx.run.id, self, true);
          rested = await afterPreempted(app, userId, m.channel, m.chatKind);
        }
        await drop("本人已经自己回了");
        ctx.event("status", { text: `你已经在那里自己回了（${truncate(self.text.replace(/\s+/g, " "), 40)}），${text || result?.point ? "查到的放进汇总，不附回复草稿" : "不再提醒"}` });
        for (const id of m.messageIds) await noteYield({ event: id, actor: "mention", to: "本人", reason: "本人已经自己回复", runId: ctx.run.id });
      }
      if (self && !text && !result?.point) {
        await record("quiet");
        return { ...out, quiet: true };
      }
      if (!text && !result?.point) await shortReminder(app, m, await found(), ctx.run.id, { note: "查背景的运行没有写出结论", what: m.what, urgency: m.urgency });
      else {
        const decide = result?.decide?.options.length ? result.decide : undefined;
        // What is the owner's to decide comes first: a reply drafted before they chose is not sent.
        if (decide) {
          await drop("交给本人定了");
          verdict = "owner";
        } else if (draft) verdict = "answered";
        const title = mentionTitle(m, result?.point || m.what, !!decide);
        const body = [text, replied?.via ? (replied.ok === false ? `（回复对方没有成功：${replied.problem ?? replied.where}）` : `（已替你回复对方：${replied.where}）`) : "", rested ? `（${rested}。）` : ""].filter(Boolean).join("\n\n");
        // Nothing to do or to know now waits for the day's summary; something to send or to decide never does.
        const later = (!!result?.later || !!self) && !draft && !decide && m.urgency !== "urgent";
        let ask: { id: string } | null = null;
        try {
          await claims.finish();
          ask = decide ? await (await import("./decide.ts")).askDecision(app, ctx.run.id, m, { title, body, ...decide, links: await cardLinks(app, ctx.run.id) }) : null;
          await notify(app, {
            userId,
            title, body, sourceRefs: requested ? [] : m.refs, runId: ctx.run.id, waited: true, link: ask ? `#/ui/${ask.id}` : `#/runs/${ctx.run.id}`,
            urgency: later ? laterUrgency(app) : m.urgency, agentInitiated: true,
            ...(draft ? { replyDraft: draft } : {}), ...(ask ? { askId: ask.id } : {}),
            ...(await isOwner(app, userId) ? {} : { personal: true }),
          });
        } catch (e) {
          // No reminder, no card to answer it on.
          if (ask) await (await import("../../kernel/asks/asks.ts")).cancelAsk(app, ask.id, "提醒没有发出");
          console.warn(`[omem] 有人找你的提醒没有发出：${(e as Error).message}`);
        }
      }
    }
    await record(verdict);
    return out;
  } catch (e) {
    // Cancelled by hand or by a restart (the run comes back): no reminder from here.
    if (ctx.signal.aborted && !timeout.aborted) throw e;
    const why = timeout.aborted ? `查背景超过 ${minutes} 分钟` : `查背景失败（${truncate((e as Error).message, 120)}）`;
    // Whatever it notified before failing stands; only the silence is filled.
    if (await mentionStop(app, ctx.run.id)) throw new Error(why);
    if (!await notified() && (own || !await ruleTook(app, userId, m))) {
      await shortReminder(app, m, await found(), ctx.run.id, { note: why, what: m.what, urgency: m.urgency });
      await record("notify");
    }
    throw new Error(`${why}，已发出简短提醒`);
  }
}

/** Whether a notification belongs to a handling (the channel's reminder card then carries the run, so a reply to it carries on). */
export async function isMentionRun(app: App, runId: string | null | undefined) {
  return !!runId && !!await one(app.db, "select 1 from runs where id = ? and kind = 'agent' and json_extract(input, '$.mention') is not null", runId);
}

/** Lines of these sources handed to this flow lately (the ingest run leaves their notification to it). */
export async function handedToMentions(app: App, userId: string, sourceIds: string[]): Promise<string[]> {
  if (!sourceIds.length || !await mentionsEnabled(app, userId)) return [];
  const since = new Date(Date.now() - HANDED_MS).toISOString();
  return seqFlatMap(mentionChannels(), async (c) => await c.handedLines(app, userId, sourceIds, since));
}
