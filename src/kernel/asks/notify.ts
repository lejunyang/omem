import { seqFilter, seqMap } from "../../core/seq.ts";
import { extensions } from "../modules/extension-points.ts";
import "./channel-points.ts";
import { emitTelemetry } from "../modules/plugins/telemetry/telemetry.ts";
import { telemetryRunScope } from "../modules/plugins/telemetry/telemetry-context.ts";
import type { App } from "../../core/app.ts";
import { plainAgentMarkup } from "../base/agent-markup.ts";
import { all, one, run, withinTx, dbBegun, dbTurn, dbAfter } from "../../core/db.ts";
import { addItemEvent, getItem, itemEvents } from "../../context/items/store.ts";
import { validateItemRefs } from "../../context/items/work/evidence.ts";
import { canWrite, findUser, OWNER } from "../../core/users.ts";
import { hostAccount } from "../identity/space-jobs.ts";
import { countsDaily, dailyFull, dailyNote } from "./daily/limit.ts";
import { itemPushMuted } from "../../context/items/item-push.ts";
import { HttpError, json, localStamp, newId, now, truncate, webLink, zonedParts } from "../../core/util.ts";


/**
 * normal: respect quiet hours and read state; urgent: pushes even at night; silent: in-app only, at
 * any hour (bookkeeping the owner has nothing to do about; `deliver` keeps it from every channel);
 * later: nothing the person has to do now (a finished background job, a report, a change to know
 * of) — in-app at once, and pushed together with the others of its kind at the next of the set
 * times of day (`notify.laterTimes`, releaseLater), so a day of them is a few messages, not dozens.
 */
export type NotifyUrgency = "normal" | "urgent" | "silent" | "later";

export type NotifyTone = "warning" | "done";

/**
 * What a notification about an item asks of the owner (docs/v2/context/item-maintenance.md “事项通知”): the
 * agent hands in facts and its judgement, the host decides whether to ping and how the card reads.
 * `decide`: only the owner can choose (a sign-off, an approval) — pushed, with the choices as buttons;
 * `act`: only the owner can do it (be there, answer in person, use a permission only they have) — pushed;
 * `result`: the assistant finished something for them — the day's summary, not a ping of its own;
 * `fyi`: only for them to know — not pushed at all: the web list and the item's timeline.
 */
export type NotifyNeed = "decide" | "act" | "result" | "fyi";
/** Only the host supplies the checked group, account and recipient IDs. */
export type NoticeSend = {
  chat: string; name: string; bot: string; text: string; mentions: { name: string; id: string }[];
  invite?: { user: string; name: string; mode: "self" | "tracking" | "ask"; external: boolean };
};
export type NotifyOption = { label: string; plan?: import("./actions/plan.ts").CardPlan; then?: string; send?: NoticeSend };
export const NOTIFY_NEEDS: NotifyNeed[] = ["decide", "act", "result", "fyi"];
/** The owner's answer from a card's feedback list (notice-actions.ts). The last two settle the item, the others are lessons. */
export type NoticeFeedback = "useful" | "known" | "mute" | "wrong" | "done" | "drop";

/** `later` when the owner has set times of day for such news, else in-app only (it would otherwise go out at once). */
export const laterOrSilent = (app: App): NotifyUrgency => (app.config.notify.laterTimes.length ? "later" : "silent");

/**
 * Channel delivery policy, registered per channel. Returning false keeps the
 * notification in the in-app list but skips the push (e.g. the owner already
 * read the triggering Feishu message, or it is night for a non-urgent nudge).
 */
export type ChannelGate = (n: Notification) => Promise<boolean> | boolean;
const gates = new Map<string, ChannelGate>();
export function registerNotificationGate(channel: string, gate: ChannelGate) {
  gates.set(channel, gate);
}
export async function channelAllows(channel: string, n: Notification) {
  const g = gates.get(channel);
  return g ? g(n) : true;
}

export async function inQuietHours(app: App, at = new Date(), userId?: string) {
  const h = zonedParts(at, app.config.timezone).hour;
  const own = userId ? (await findUser(app, userId))?.settings.assist : undefined;
  const quietStart = own?.quietStart ?? app.config.notify.quietStart;
  const quietEnd = own?.quietEnd ?? app.config.notify.quietEnd;
  return quietStart > quietEnd ? h >= quietStart || h < quietEnd : h >= quietStart && h < quietEnd;
}

/** Batch timing belongs to notify; quiet hours apply at the Feishu outlet. */
export async function deliveryPlan(app: App, input: { urgency?: NotifyUrgency; scheduled?: boolean; replaces?: string; userId?: string; personal?: boolean; outlet: "notify" | "lark" | "plugin" }, at = new Date()):
  Promise<{ when: "now" } | { when: "later"; at?: string }> {
  if (input.outlet === "notify") {
    return input.urgency === "later" && !input.replaces && app.config.notify.laterTimes.length ? { when: "later" } : { when: "now" };
  }
  const whose = quietOf(input);
  if (input.urgency === "urgent" || input.scheduled || !await inQuietHours(app, at, whose)) return { when: "now" };
  let next = at;
  do {
    const { minute } = zonedParts(next, app.config.timezone);
    next = new Date(Math.floor(next.getTime() / 60000) * 60000 + (60 - minute) * 60000);
  } while (await inQuietHours(app, next, whose));
  return { when: "later", at: next.toISOString() };
}
/** Whose quiet hours a notification keeps to: the installation's, or for a `personal` one those its person set. */
export const quietOf = (n: { userId?: string; personal?: boolean }) => (n.personal ? n.userId : undefined);

export type Notification = {
  dedupKey?: string;
  askId?: string;
  id: string;
  at: string;
  title: string;
  body: string;
  link: string | null;
  readAt: string | null;
  userId: string;
  /** Entity the notification is about (currently "item"); lets channels render action buttons. */
  entity?: string;
  entityId?: string;
  sourceRefs?: string[];
  eventId?: number;
  runId?: string | null;
  /** The background Agent chose to report this conclusion. */
  agentInitiated?: boolean;
  /** Someone looked for this member themselves (loops/mentions): their own quiet hours count, and what the owner has read says nothing about it. */
  personal?: boolean;
  /** The tool this report-rung completion is about (approval-ladder.ts). */
  reportTool?: string;
  /** Negative feedback was applied once; a null rule means a one-off, not a reusable lesson. */
  negativeHandledAt?: string;
  ignoreRule?: { id: string; rule: string } | null;
  /**
   * `flow`: an item's flow progress card (loops/flows/store.ts progress): sections, and no buttons that close the item.
   * `long-task`: a long task's card (agents/supervisor-report.ts tellOwner): its buttons pause, resume and end the task.
   */
  view?: "flow" | "long-task";
  urgency?: NotifyUrgency;
  /** An explicitly scheduled reminder (item remind_at): fires at its time even in quiet hours. */
  scheduled?: boolean;
  /** About an item but not a nudge to finish it (a suggestion, a metric that moved, a deadline that changed): no 已处理 / 忽略 buttons, which would close or cancel the whole item. */
  plain?: boolean;
  /** Deliver into this Feishu conversation id instead of the owner's private chat (a work topic). */
  larkConversationId?: string;
  /** The daily item digest: items that closed by themselves (can be reopened) and that close soon (can be kept); `candidates`: items the assistant made on its own, kept or not (items/auto.ts); `effects`: nightly replay suggestions to adopt or ignore. */
  digest?: { closed: string[]; soon: string[]; candidates?: string[]; effects?: string[] };
  /** How the card reads: `warning` waits on the owner (an authorization, an approval: orange like approval cards), `done` is that settled (green). */
  tone?: NotifyTone;
  /** This is the newer state of an earlier notification (a pending authorization now done): channels edit the card they sent for it instead of sending another. */
  replaces?: string;
  /** Set by the Feishu channel: the card it sent (or edited) for this notification, so a later one can replace it. */
  larkMessageId?: string;
  larkBot?: string | null;
  /** A channel delivered it (the Feishu card, or a list of what waited the night): the web does not count it as unread. */
  pushed?: { channel: string; at: string; messageId?: string | null };
  /** A channel took it and chose not to ping (an ignore rule, the owner already on it): not unread on the web either. */
  quiet?: string;
  /** A `later` one still waiting for its time of day (releaseLater). */
  held?: boolean;
  /** `direct`: counted in the day's direct pushes; `over`: held for the next list because the day had its number already; `free`: pushed outside that number (daily/limit.ts). */
  daily?: "direct" | "over" | "free";
  /** The `later` notifications this one lists (they went out as its lines). */
  bundle?: string[];
  /** What it happened for, when the same can happen again (notifyRecurring); `times` and `since` count the repeats folded into it. */
  cause?: string;
  times?: number;
  since?: string;
  /** A reply to the person who looked for the owner, drafted by the handling (mentions/mentions.ts): the channel puts it on this notification's own card for the owner to send or drop. */
  replyDraft?: string;
  /** What the button to `link` says, when the channel's own wording would not tell where it goes. */
  linkText?: string;
  /** A button that gets this person a fresh official login link for the credential, onto this very card (agent/credentials). */
  loginKind?: string;
  /** Public identifiers only. A login challenge is obtained privately by the delivery channel. */
  browserLogin?: { kind: string; origin: string; requestId: string };
  /** Screenshots a run handed in (agents/artifacts.ts ids): shown on the card under the text. */
  images?: string[];
  /** What it asks of the owner (NotifyNeed); none on notifications from before, and from callers that tell the owner the old way. */
  need?: NotifyNeed;
  /** decide / act: what the owner is to do, in a sentence. */
  ask?: string;
  /** What the assistant already looked up and did about it. */
  did?: string;
  /** decide / act: the next steps the owner can press; one with `then` sets the assistant going (items/notice-actions.ts). */
  options?: NotifyOption[];
  /** The owner's answer on the card (notice-actions.ts), and what was started for it. */
  feedback?: { choice: NoticeFeedback | "option" | "text"; at: string; label?: string; runId?: string | null };
};

type Sink = (n: Notification, app: App, originalUrgency: NotifyUrgency) => Promise<void> | void;
const sinks = new Set<Sink>();
/**
 * Channels that reach the owner's phone from this device (the Feishu bot once connected). Another of
 * the owner's devices with none asks one that has (peer-backup.ts).
 */
const pushChannels = new WeakMap<App, Set<string>>();
export function setPushChannel(app: App, name: string, live: boolean) {
  const set = pushChannels.get(app) ?? new Set<string>();
  if (live) set.add(name);
  else set.delete(name);
  pushChannels.set(app, set);
}
export const pushesToOwner = (app: App) => (pushChannels.get(app)?.size ?? 0) > 0;

/** External channels (Feishu bot, Telegram, a plugin's channel…) register here to receive notifications; the returned function takes the sink out again. */
export function addNotificationSink(sink: Sink) {
  sinks.add(sink);
  return () => { sinks.delete(sink); };
}

export type NotifyInput = Parameters<typeof notify>[1];

/** Installation-wide settings, machine logins and services managed by the host account. */
export async function notifyHost(app: App, input: Omit<NotifyInput, "userId">, opts?: Parameters<typeof notify>[2]) {
  return notify(app, { ...input, userId: (await hostAccount(app)).userId }, opts);
}

export async function notifyHostRecurring(app: App, cause: string, input: Omit<NotifyInput, "userId">, opts?: Parameters<typeof notifyRecurring>[3]) {
  return notifyRecurring(app, cause, { ...input, userId: (await hostAccount(app)).userId }, opts);
}

function notificationRecipient(userId: string) {
  if (typeof userId !== "string" || !userId.trim()) throw new HttpError(400, "通知需要指定收件人");
  return userId;
}

/** Store a notification for the specified person and push it to their channels. */
export async function notify(
  app: App,
  input: { title: string; body?: string; link?: string | null; userId: string; entity?: string; entityId?: string; sourceRefs?: string[]; eventId?: number; runId?: string | null; urgency?: NotifyUrgency; scheduled?: boolean; plain?: boolean; digest?: { closed: string[]; soon: string[]; candidates?: string[]; effects?: string[] }; replaces?: string; tone?: NotifyTone;
    /** The host already gave the owner their time before this run started (mentions/mentions.ts): no first-nudge grace. */
    askId?: string;
    agentInitiated?: boolean;
    personal?: boolean;
    /** The person waits for it (what they asked for in a conversation, someone looking for them): outside the day's number of pushes. */
    waited?: boolean;
    graceDone?: boolean;
    reportTool?: string;
    replyDraft?: string;
    linkText?: string;
    loginKind?: string;
    browserLogin?: Notification["browserLogin"];
    images?: string[];
    view?: "flow" | "long-task";
    /** The `later` notifications this one stands for (releaseLater). */
    bundle?: string[];
    /** Set by notifyRecurring. */
    cause?: string; times?: number; since?: string;
    /** What it asks of the owner, and the parts of a card built from it (NotifyNeed). */
    need?: NotifyNeed; ask?: string; did?: string; options?: NotifyOption[] },
  { push = true } = {},
) {
  const userId = notificationRecipient(input.userId);
  if (input.body?.includes("<RichMediaReference>") || input.title.includes("<RichMediaReference>"))
    input = { ...input, title: plainAgentMarkup(input.title), body: input.body && plainAgentMarkup(input.body) };
  // What it asks of the owner decides whether it pings: only for the owner to know, never; a finished
  // job, with the day's other news; a choice or a step that is theirs alone, as any notification.
  if (input.need === "fyi") input = { ...input, urgency: "silent" };
  else if (input.need === "result" && (!input.urgency || input.urgency === "later")) input = { ...input, urgency: laterOrSilent(app) };
  // One live card per matter: a background run's newer word on an item the owner has not answered yet
  // becomes the newer state of that card (edited in place, no second ping) — a result of it always, a
  // choice or step only when it asks the same thing. Something new to decide is a card of its own.
  if (input.agentInitiated && input.need && input.entityId && !input.replaces && !input.scheduled && !input.view && !input.askId && input.need !== "fyi") {
    const live = await liveItemCard(app, userId, input.entityId);
    if (live && (input.need === "result" || (live.need !== "result" && sameAsk(live.ask, input.ask)))) input = { ...input, replaces: live.id };
  }
  const replaced = input.replaces ? await one<{ id: string; user_id: string; dedup: string | null; held: number | null; channel: string | null }>(app.db, "select id, user_id, json_extract(context,'$.dedupKey') dedup, json_extract(context,'$.held') held, json_extract(context,'$.pushed.channel') channel from notifications where id = ?", input.replaces) : undefined;
  if (input.replaces && (!replaced || replaced.user_id !== userId)) throw new HttpError(404, `没有可以更新的通知 ${input.replaces}`);
  let sourceRefs = input.sourceRefs ?? [];
  if (input.entityId) {
    const item = await getItem(app, input.entityId);
    if (item.userId !== userId || !await canWrite(app, userId, item.spaceId)) throw new HttpError(403, "不能为此用户通知该事项");
    const event = input.eventId === undefined
      ? (input.sourceRefs === undefined ? (await itemEvents(app, item.id)).at(-1) : undefined)
      : (await itemEvents(app, item.id)).find((e) => e.id === input.eventId);
    if (input.eventId !== undefined && !event) throw new HttpError(400, "事件不属于该事项");
    if (input.eventId !== undefined && input.sourceRefs?.some((r) => !event!.sourceRefs.includes(r))) throw new HttpError(400, "通知来源不属于指定事件");
    // Legacy callers get the latest event, never all of the item's historical refs.
    sourceRefs = input.sourceRefs ?? event?.sourceRefs.filter((r) => item.sourceRefs.includes(r)) ?? [];
    if (input.sourceRefs && input.sourceRefs.some((r) => !item.sourceRefs.includes(r))) throw new HttpError(400, "通知来源不在事项当前有效来源中，请先记录本次事件");
    input = { ...input, eventId: event?.id };
  } else if (input.eventId !== undefined) throw new HttpError(400, "eventId 需要事项");
  await validateItemRefs(app, sourceRefs, userId);
  // The same chat messages already told the owner about a moment ago (two runs reading the same
  // new lines, a later run repeating an earlier one): not again. A new state of it goes with `replaces`.
  if (!input.scheduled && !input.replaces && !input.digest) {
    const repeat = await repeatOf(app, userId, sourceRefs);
    if (repeat) throw new HttpError(409, `这几条消息 ${REPEAT_HOURS} 小时内已经提醒过本人（通知 ${repeat.id}「${repeat.title}」），不再重复提醒；这件事有了新状态就传 replaces=${repeat.id} 更新那条，没有就不用通知`);
  }
  // Grace period for a normal, non-scheduled, non-urgent item's FIRST nudge:
  // give the owner time to handle it (read / reply / react) before pinging.
  // Enforced centrally so an over-eager ingest run cannot bypass it.
  if (
    input.entityId &&
    !input.graceDone &&
    (input.urgency ?? "normal") !== "urgent" &&
    !input.scheduled &&
    !await one(app.db, "select 1 from notifications where json_extract(context,'$.entityId') = ?", input.entityId)
  ) {
    const item = await getItem(app, input.entityId);
    const delayMin = app.config.notify.firstNudgeDelayMinutes;
    const createdMs = Date.parse(item.createdAt);
    if (Number.isFinite(createdMs) && Date.now() - createdMs < delayMin * 60_000) {
      throw new HttpError(425, `首次提醒宽限期：事项建立未满 ${delayMin} 分钟，先不打扰本人`);
    }
  }
  const n: Notification = {
    id: newId("n"),
    dedupKey: replaced?.dedup ?? replaced?.id,
    askId: input.askId,
    sourceRefs: [...new Set(sourceRefs)],
    eventId: input.eventId,
    runId: input.runId,
    ...(input.agentInitiated ? { agentInitiated: true } : {}),
    ...(input.personal ? { personal: true } : {}),
    ...(input.reportTool ? { reportTool: input.reportTool } : {}),
    at: now(),
    title: input.title,
    body: input.body ?? "",
    link: input.link ?? null,
    readAt: null,
    userId,
    urgency: input.urgency ?? "normal",
    ...(input.scheduled ? { scheduled: true } : {}),
    ...(input.plain ? { plain: true } : {}),
    ...(input.digest ? { digest: input.digest } : {}),
    ...(replaced ? { replaces: replaced.id } : {}),
    // Updating a card that waited on the owner without saying how it reads now: it is settled (green).
    ...(input.tone ? { tone: input.tone } : replaced && (await one<{ t: string | null }>(app.db, "select json_extract(context, '$.tone') t from notifications where id = ?", replaced.id))?.t === "warning" ? { tone: "done" as const } : {}),
    // About items but no one item of theirs (a shared line's changes for its people, items/shared-lines.ts): the kind alone, which core/item-push.ts reads.
    ...(input.entityId ? { entity: input.entity ?? "item", entityId: input.entityId } : input.entity ? { entity: input.entity } : {}),
    ...(input.replyDraft ? { replyDraft: input.replyDraft } : {}),
    ...(input.linkText ? { linkText: input.linkText } : {}),
    ...(input.loginKind ? { loginKind: input.loginKind } : {}),
    ...(input.browserLogin ? { browserLogin: input.browserLogin } : {}),
    ...(input.images?.length ? { images: input.images } : {}),
    ...(input.view ? { view: input.view } : {}),
    ...(input.bundle?.length ? { bundle: input.bundle } : {}),
    ...(input.cause ? { cause: input.cause, times: input.times ?? 1, since: input.since ?? now() } : {}),
    ...(input.need ? { need: input.need } : {}),
    ...(input.ask?.trim() ? { ask: input.ask.trim() } : {}),
    ...(input.did?.trim() ? { did: input.did.trim() } : {}),
    ...(input.options?.length ? { options: input.options.slice(0, 4).map((o) => ({ label: truncate(o.label.trim(), 20), ...(o.plan ? { plan: o.plan } : o.send ? { send: o.send } : o.then?.trim() ? { then: o.then.trim() } : {}) })) } : {}),
  };
  // Not for now: it waits for the next set time of day. (The newer state of a card already sent goes
  // straight to the channels, which edit that card without a ping; the newer state of one that never
  // went out as its own message — still waiting, or a line in a list — waits in its place.)
  const noCard = !!replaced && (replaced.held === 1 || replaced.channel === "bundle");
  // An item notice the assistant started for someone who does not get those pushed (core/item-push.ts): only the list.
  const muted = await itemPushMuted(app, n);
  const later = (await deliveryPlan(app, { ...n, replaces: noCard ? undefined : n.replaces, outlet: "notify" })).when === "later";
  if (!muted && !later && push && n.urgency !== "silent" && (!replaced || noCard)) n.daily = !countsDaily(n, input.waited) ? "free" : await dailyFull(app, userId) ? "over" : "direct";
  const held = !muted && (later || n.daily === "over");
  if (held) n.held = true;
  await run(app.db, "insert into notifications(id,at,title,body,link,user_id,context) values(?,?,?,?,?,?,?)", n.id, n.at, n.title, n.body, n.link, n.userId, JSON.stringify({ dedupKey: n.dedupKey, askId: n.askId, entity: n.entity, entityId: n.entityId, sourceRefs: n.sourceRefs, eventId: n.eventId, runId: n.runId, agentInitiated: n.agentInitiated, personal: n.personal, reportTool: n.reportTool, urgency: n.urgency, scheduled: n.scheduled, plain: n.plain, digest: n.digest, replaces: n.replaces, tone: n.tone, replyDraft: n.replyDraft, linkText: n.linkText, loginKind: n.loginKind, browserLogin: n.browserLogin, images: n.images, view: n.view, ...(held ? { held: 1 } : {}), daily: n.daily, bundle: n.bundle, cause: n.cause, times: n.times, since: n.since, need: n.need, ask: n.ask, did: n.did, options: n.options }));
  // The earlier one is now history: read, and no longer waiting for the morning.
  if (replaced) await run(app.db, "update notifications set read_at = coalesce(read_at, ?), context = json_remove(json_set(coalesce(context, '{}'), '$.replacedBy', ?), '$.deferred') where id = ?", n.at, n.id, replaced.id);
  // Only for the owner to know: it is on the item's timeline too, where they look when they want it —
  // unless the run that told it already wrote this down there.
  if (n.need === "fyi" && n.entityId && !(n.runId && await one(app.db, "select 1 from item_events where item_id = ? and run_id = ?", n.entityId, n.runId))) {
    try { await addItemEvent(app, n.entityId, "note", truncate(`${n.title}${n.body.trim() ? `\n${n.body.trim()}` : ""}`, 1200), "agent", n.sourceRefs ?? [], n.runId ?? undefined); }
    catch (e) { console.warn(`[omem] 知会没有记到事项时间线：${(e as Error).message}`); }
  }
  if (muted) await markQuiet(app, n.id, (n.quiet = muted));
  emitTelemetry(app, "notify.sent", async () => ({ ...await telemetryRunScope(app, n.runId), userId: n.userId,
    entity: { kind: "notification", id: n.id }, fields: { metrics: { kind: n.entity, urgency: n.urgency, held, muted: !!muted }, meta: { title: n.title } } }));
  await app.emit({ type: "notification", id: n.id, title: n.title, body: n.body, link: n.link });
  if (!held && push && !muted) await deliver(app, n);
  return n;
}

const deliver = async (app: App, n: Notification, originalUrgency = n.urgency ?? "normal") => {
  // In-app only, whatever the hour. The one thing a channel may still do with it is edit the card it
  // already sent for the notification this replaces (no ping); channels that cannot edit skip it.
  if (originalUrgency === "silent" && !n.replaces) return;
  for (const sink of sinks) {
    // Each on its way before the next, and nobody waits for it to arrive.
    void dbTurn(() => sink(n, app, originalUrgency)).catch(e => console.warn("[omem] 通知发送失败", e));
    await dbBegun();
  }
};

/** More than this many held at once go out as one list instead of one by one. */
const LATER_SINGLY = 2;
/** The list names this many; the rest are a count (all of them are in the web list). */
const LATER_LISTED = 12;
/** A held notification older than this is no longer worth a push (it stays in the list). */
const LATER_KEEP_MS = 48 * 3600_000;

/** Ids as `newId` makes them, for the things an agent tends to name by id: prefix, 9 of time, 10 of hex. */
const INTERNAL_ID = /([（(]\s*(?:(?:id|ID)\s*[:：]?\s+)?)?(?<![\w/:=#?&.%-])((?:rule|ctx|i|r)[a-z0-9]{9}[0-9a-f]{10})(?![\w-])(\s*[)）])?/g;
/** Markdown links and code: an id in there is an address or a quotation, left as written. */
const LINK_OR_CODE = /(```[\s\S]*?(?:```|$)|`[^`\n]*`|\[[^\]\n]*\]\([^)\s]*\)|https?:\/\/\S+)/;

/**
 * Text an agent wrote for a person, with the bare ids of items, rules, runs and watches in it turned
 * into what they are called: `[标题](#/items/<id>)` (a card shows the title, the web opens the page,
 * and an agent reading the notification later still finds the id in the link). `links: false` leaves
 * the title alone (a notification's title is not Markdown). Ids of nothing this person can open stay.
 */
export async function nameIds(app: App, text: string, userId: string, opts: { links?: boolean } = {}): Promise<string> {
  if (!/[a-z0-9]{9}[0-9a-f]{10}/.test(text)) return text;
  const mine = userId === OWNER ? "" : " and user_id = ?";
  const args = (id: string) => (mine ? [id, userId] : [id]);
  const lookup = async (id: string): Promise<{ name: string; link: string } | null> => {
    const found = (row: { name: string | null } | undefined, fallback: string, link: string) =>
      row ? { name: truncate((row.name ?? "").replace(/[\[\]\n]/g, " ").trim(), 40) || fallback, link } : null;
    if (id.startsWith("rule")) return found(await one<{ name: string }>(app.db, "select name from rules where id = ? and coalesce(user_id, '') = ?", id, mine && userId), "这条规则", `#/rules?id=${id}`);
    if (id.startsWith("ctx")) return found(await one<{ name: string }>(app.db, `select name from listen_contexts where id = ?${mine}`, ...args(id)), "这个关注", `#/listen/${id}`);
    if (id.startsWith("i")) return found(await one<{ name: string }>(app.db, `select title name from items where id = ?${mine}`, ...args(id)), "这件事项", `#/items/${id}`);
    return found(await one<{ name: string }>(app.db, `select title name from runs where id = ?${mine}`, ...args(id)), "这次运行", `#/runs/${id}`);
  };
  return (await seqMap(text
    .split(LINK_OR_CODE), async (part, i) => {
      if (i % 2) return part;
      let out = "";
      let last = 0;
      for (const m of part.matchAll(INTERNAL_ID)) {
        const hit = await lookup(m[2]);
        if (!hit) continue;
        const shown = opts.links === false ? hit.name : `[${hit.name}](${hit.link})`;
        const wrapped = !!m[1] && !!m[3];
        const before = out + part.slice(last, m.index);
        // “「退款改造」（i…）”: the name is already there, so it becomes the link and the bracket goes.
        const said = wrapped ? new RegExp(`[「“"『《]?${hit.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[」”"』》]?\\s*$`).exec(before) : null;
        if (said) out = opts.links === false ? before : before.slice(0, said.index) + shown;
        else out = before + (wrapped ? `${m[1]!.trim()[0]}${shown}${m[3]!.trim()}` : `${m[1] ?? ""}${shown}${m[3] ?? ""}`);
        last = m.index + m[0].length;
      }
      return out + part.slice(last);
    }))
    .join("");
}

/**
 * What a notification's body says, in one short sentence, for a line in a list: the first line that
 * has words of its own. Lines that are only links or markup, and one that repeats the title, are passed over.
 */
export function gistOf(n: Pick<Notification, "title" | "body">, max = 48): string {
  const plain = (s: string) => s
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_, slug: string, label?: string) => label ?? slug)
    .replace(/\b(?:src|mem|msg):[A-Za-z0-9_#:.-]+/g, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\*+|`+|~~+/g, "")
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.、)]\s*)+/, "")
    .replace(/\s+/g, " ")
    .trim();
  const title = plain(n.title);
  for (const raw of n.body.split("\n")) {
    // A line of nothing but links ("看完整对照　现在的全文") points somewhere; it says nothing.
    if (!raw.replace(/!?\[[^\]]*\]\([^)]*\)/g, "").replace(/https?:\/\/\S+/g, "").replace(/[\s　|·•,，、;；:：/\-—]+/g, "")) continue;
    let line = plain(raw);
    if (title && line.startsWith(title)) line = line.slice(title.length).replace(/^[\s:：,，。；;、—-]+/, "");
    // A bare label ("没有权限：", "改动：") introduces what follows.
    if (line.replace(/[\s\p{P}\p{S}]/gu, "").length < 4 || /^[^，。；]{1,8}[:：]$/.test(line) || title.includes(line)) continue;
    const sentence = /^.{6,}?[。！？](?![”’」』）)])/.exec(line)?.[0] ?? line;
    return truncate(sentence.replace(/[。；;，,：:\s]+$/, ""), max);
  }
  return "";
}

/**
 * One line of a list of notifications: the title, then what it says. The title opens what the
 * notification links to — or the list on the web, where its whole text is — when that has an address
 * a chat can open (an outside link, or the web address being set).
 */
export function summaryLine(app: App, n: Pick<Notification, "title" | "body" | "link">): string {
  const title = truncate(n.title.replace(/[[\]\n]/g, " ").trim(), 60);
  const url = webLink(app, n.link || "#/notifications");
  const gist = gistOf(n);
  return `- ${/^https?:\/\//.test(url) ? `[${title}](${url})` : `**${title}**`}${gist ? `：${gist}` : ""}`;
}

export function laterSummary(app: App, list: Pick<Notification, "title" | "body" | "link" | "daily">[]) {
  const listed = list.slice(-LATER_LISTED);
  const more = list.length - listed.length;
  return { title: `这段时间的 ${list.length} 条进展`, body: [listed.map((n) => summaryLine(app, n)).join("\n"), more ? `更早的 ${more} 条在网页的通知里。` : "", dailyNote(list)].filter(Boolean).join("\n\n") };
}

/** The latest of the set times of day that has passed today (the owner's `config.timezone`, as quiet hours), as a key; null before the first. */
export function laterSlot(app: App, at = new Date()): string | null {
  const local = zonedParts(at, app.config.timezone);
  const now_ = local.hour * 60 + local.minute;
  const passed = app.config.notify.laterTimes
    .map((t) => /^(\d{1,2}):(\d{2})$/.exec(t))
    .flatMap((m) => (m ? [Number(m[1]) * 60 + Number(m[2])] : []))
    .filter((m) => m <= now_)
    .sort((a, b) => b - a)[0];
  if (passed === undefined) return null;
  const day = local.date;
  return `${day} ${String(Math.floor(passed / 60)).padStart(2, "0")}:${String(passed % 60).padStart(2, "0")}`;
}

/**
 * Send what `later` held, once per set time of day: per person, one or two go out as they are; more
 * go out as one notification that lists them (the originals count as delivered with it). Read ones
 * and ones older than two days are let go without a push. Returns how many were released.
 */
export async function releaseLater(app: App, at = new Date(), opts: { now?: boolean } = {}): Promise<number> {
  const slot = laterSlot(app, at);
  // No times of day set any more: what was held before that goes out now instead of waiting for ever.
  // `now`: a moment the owner is free again (a meeting just ended) is as good as a set time of day.
  if (app.config.notify.laterTimes.length && !opts.now) {
    if (!slot || (await one<{ value: string }>(app.db, "select value from kv where key = 'notify_later_slot'"))?.value === slot) return 0;
    await run(app.db, "insert into kv(key,value) values('notify_later_slot', ?) on conflict(key) do update set value = excluded.value", slot);
  }
  const rows = await all<{ id: string; at: string; title: string; body: string; link: string | null; user_id: string; read_at: string | null; context: string | null }>(app.db, "select * from notifications where json_extract(context, '$.held') = 1 order by at");
  if (!rows.length) return 0;
  await run(app.db, `update notifications set context = json_remove(context, '$.held') where id in (${rows.map(() => "?").join(",")})`, ...rows.map((r) => r.id));
  const byUser = new Map<string, Notification[]>();
  for (const r of rows) {
    if (r.read_at || at.getTime() - Date.parse(r.at) > LATER_KEEP_MS) continue;
    const n: Notification = { ...json<Partial<Notification>>(r.context, {}), id: r.id, at: r.at, title: r.title, body: r.body, link: r.link, readAt: null, userId: r.user_id, held: false };
    if (await stoppedNotice(app, n)) continue;
    byUser.set(n.userId, [...(byUser.get(n.userId) ?? []), n]);
  }
  let released = 0;
  for (const [userId, list] of byUser) {
    released += list.length;
    // One held for the day's number says so, in the list, and is not one more push of its own.
    if (list.length <= LATER_SINGLY && !dailyNote(list)) {
      for (const n of list) await deliver(app, { ...n, urgency: "normal" }, n.urgency);
      continue;
    }
    // A long day does not become a wall of lines: the newest ones are named, the rest counted.
    const bundle = await notify(app, { ...laterSummary(app, list), link: "#/notifications", userId, bundle: list.map((n) => n.id) }, { push: false });
    await deliver(app, bundle, "later");
    for (const n of list) await markPushed(app, n.id, "bundle");
  }
  return released;
}

/** Repeats of one cause within this long of the first are folded into it (notifyRecurring). */
export const RECUR_HOURS = 6;

/**
 * Something that can happen again for the same reason (`cause`: a rule failing, a meeting the bot
 * could not join). The first time it is an ordinary notification. Again within `hours` of that first
 * time, it becomes the newer state of the same notification (`replaces`: the channel edits the card it
 * sent, nobody is pinged again), saying how often it has happened and what the latest was. After that
 * it is told anew. `again` words the repeat when the default (a count on the title, a line under the
 * latest body) does not fit, e.g. when the body should list every occurrence.
 */
export async function notifyRecurring(app: App, cause: string, input: NotifyInput, opts: { hours?: number; again?: (r: { times: number; since: string }) => { title?: string; body?: string } } = {}) {
  const userId = notificationRecipient(input.userId);
  const windowMs = (opts.hours ?? RECUR_HOURS) * 3600_000;
  const prior = await recurringOf(app, cause, userId, opts.hours);
  if (!prior) return notify(app, { ...input, cause });
  const times = prior.times + 1;
  const worded = opts.again?.({ times, since: prior.since }) ?? {};
  const span = windowMs >= 24 * 3600_000 ? localStamp(prior.since, app.config.timezone, { short: true }) : localStamp(prior.since, app.config.timezone).slice(11);
  return notify(app, {
    ...input,
    title: worded.title ?? `${input.title}（第 ${times} 次）`,
    body: worded.body ?? `${input.body ?? ""}\n\n${span} 以来第 ${times} 次，上面是最近一次的情况。`.trim(),
    // A card that waits on the owner still waits (notify would otherwise read an update as settled).
    ...(input.tone || prior.tone !== "warning" ? {} : { tone: "warning" as const }),
    replaces: prior.id, cause, times, since: prior.since,
  });
}

/** The notification a repeat of `cause` would be folded into now: the latest of that cause, when its first time is within `hours`. */
export async function recurringOf(app: App, cause: string, userId: string, hours = RECUR_HOURS) {
  const windowMs = hours * 3600_000;
  const r = await one<{ id: string; at: string; times: number | null; since: string | null; tone: string | null }>(app.db,
    `select id, at, json_extract(context,'$.times') times, json_extract(context,'$.since') since, json_extract(context,'$.tone') tone from notifications
     where user_id = ? and at > ? and json_extract(context,'$.cause') = ? and json_extract(context,'$.replacedBy') is null order by at desc limit 1`,
    userId, new Date(Date.now() - windowMs).toISOString(), cause);
  if (!r) return null;
  const since = r.since ?? r.at;
  return Date.now() - Date.parse(since) < windowMs ? { id: r.id, since, times: r.times ?? 1, tone: r.tone } : null;
}

/** How long the same chat messages are not notified about again. */
export const REPEAT_HOURS = 6;

/** The Feishu messages behind `src:<chat source>#La-Lb` references (other references have none). */
export async function chatMessagesOf(app: App, refs: string[]): Promise<string[]> {
  const ids = new Set<string>();
  for (const ref of refs) {
    const m = /^src:([A-Za-z0-9_-]+)#L(\d+)(?:-L?(\d+))?$/.exec(ref);
    if (!m) continue;
    for (const r of await all<{ message_id: string }>(app.db, "select message_id from lark_message_lines where source_id = ? and line between ? and ?", m[1], Number(m[2]), Number(m[3] ?? m[2])))
      ids.add(r.message_id);
  }
  return [...ids];
}

/** An earlier notification (within REPEAT_HOURS) that already cited every chat message these references cite. */
async function repeatOf(app: App, userId: string, refs: string[]) {
  const ids = await chatMessagesOf(app, refs);
  if (!ids.length) return null;
  const since = new Date(Date.now() - REPEAT_HOURS * 3600_000).toISOString();
  const told = new Set<string>();
  for (const n of await all<{ id: string; title: string; refs: string | null }>(app.db, "select id, title, json_extract(context, '$.sourceRefs') refs from notifications where user_id = ? and at > ? order by at desc", userId, since)) {
    for (const id of await chatMessagesOf(app, json<string[]>(n.refs, []))) told.add(id);
    if (ids.every((id) => told.has(id))) return n;
  }
  return null;
}

/** How long a card about an item stays the one a background run's newer word on it updates. */
export const LIVE_HOURS = 12;

/**
 * The card about this item still waiting on the owner: the latest one about it within LIVE_HOURS that
 * went (or waits to go) out as a card of its own, nothing newer replaced, and the owner has not answered
 * or reacted. Flow and long-task cards, scheduled reminders and question cards keep their own threads.
 */
export async function liveItemCard(app: App, userId: string, itemId: string): Promise<{ id: string; need: NotifyNeed | null; ask: string | null } | null> {
  return await one<{ id: string; need: NotifyNeed | null; ask: string | null }>(app.db,
    `select id, json_extract(context,'$.need') need, json_extract(context,'$.ask') ask from notifications
      where user_id = ? and json_extract(context,'$.entityId') = ? and at > ? and outcome is null
        and json_extract(context,'$.replacedBy') is null and json_extract(context,'$.view') is null and json_extract(context,'$.askId') is null
        and json_extract(context,'$.scheduled') is null and json_extract(context,'$.feedback') is null and json_extract(context,'$.digest') is null
        and coalesce(json_extract(context,'$.urgency'), 'normal') != 'silent'
      order by at desc limit 1`,
    userId, itemId, new Date(Date.now() - LIVE_HOURS * 3600_000).toISOString()) ?? null;
}

/** Two `ask` sentences say the same thing (one may be the other with more words). */
export function sameAsk(a: string | null | undefined, b: string | null | undefined) {
  const n = (s: string | null | undefined) => (s ?? "").replace(/[\s\p{P}\p{S}]/gu, "");
  const x = n(a), y = n(b);
  return !!x && !!y && (x === y || x.includes(y) || y.includes(x));
}

/** One person's notifications, newest first (the owner's by default). */
/**
 * The person's notifications, newest first. One that a newer state of the same thing replaced (`replaces`: a
 * card edited in place) is not listed by itself: it is history of the one that stands (notificationHistory).
 */
export async function listNotifications(app: App, userId: string, limit = 50) {
  return (await all<{ id: string; at: string; title: string; body: string; link: string | null; read_at: string | null; context: string }>(
    app.db,
    "select * from notifications where user_id = ? and json_extract(context, '$.replacedBy') is null order by at desc limit ?",
    userId,
    limit,
  )).map((r) => {
    const n = { ...json<Partial<Notification>>(r.context, {}), id: r.id, at: r.at, title: r.title, body: r.body, link: r.link, readAt: r.read_at };
    return { ...n, unread: countsAsUnread(n) };
  });
}

/** The states a notification replaced, newest first: the latest `limit` of them, and how many there were. */
export async function notificationHistory(app: App, id: string, userId: string, limit = 20) {
  const earlier = await all<{ id: string; at: string; title: string; body: string }>(app.db, `with recursive chain(id, depth) as (
      select json_extract(context, '$.replaces'), 1 from notifications where id = ? and user_id = ?
      union all select json_extract(n.context, '$.replaces'), chain.depth + 1 from chain join notifications n on n.id = chain.id where chain.depth < 500)
    select n.id, n.at, n.title, n.body from chain join notifications n on n.id = chain.id where n.user_id = ? order by chain.depth`, id, userId, userId);
  return { earlier: earlier.slice(0, limit), earlierCount: earlier.length };
}

export async function bundledNotifications(app: App, bundle: string[], userId: string): Promise<Notification[]> {
  return (await all<{ id: string; at: string; title: string; body: string; link: string | null; read_at: string | null; context: string }>(app.db,
    `select n.* from json_each(?) b join notifications n on n.id=b.value where n.user_id=? order by b.key`, JSON.stringify(bundle), userId
  )).map(r => ({ ...json<Partial<Notification>>(r.context, {}), id: r.id, at: r.at, title: r.title, body: r.body, link: r.link, readAt: r.read_at, userId }));
}

/**
 * What the web counts as unread (the bell's number, the dot): only what reached the person nowhere
 * else. A notification pushed to Feishu was seen there, or will be; one a channel deliberately kept
 * quiet, or sent as in-app only (`silent`), is not a reminder either. The list still shows them all.
 */
export function countsAsUnread(n: Pick<Notification, "readAt" | "pushed" | "larkMessageId" | "quiet" | "urgency">) {
  return !n.readAt && !n.pushed && !n.larkMessageId && !n.quiet && n.urgency !== "silent";
}

/** A channel delivered the notification (`messageId`: the Feishu message it went out as). */
export async function markPushed(app: App, id: string, channel = "lark", messageId?: string | null) {
  await run(app.db, "update notifications set context = json_set(coalesce(context, '{}'), '$.pushed', json_object('channel', ?, 'at', ?, 'messageId', ?)) where id = ?", channel, now(), messageId ?? null, id);
}

/** Why a push was dropped when the owner had already seen or dealt with it in the chat (notify-outcome.ts reads it as “known”). */
export const QUIET_HANDLED = "你已经在飞书上看过或处理了，没有再推";
/** A channel took the notification and chose not to ping (`why`, shown on the web). */
export async function markQuiet(app: App, id: string, why: string) {
  await run(app.db, "update notifications set context = json_set(coalesce(context, '{}'), '$.quiet', ?) where id = ?", why, id);
}

/** Not to be delivered any more, as a module says (channel-points.ts noticeStop): it stays in the web list with why. */
export async function stoppedNotice(app: App, n: Pick<Notification, "id" | "userId" | "askId" | "runId">) {
  for (const stop of extensions("noticeStop")) {
    const why = await stop(app, n);
    if (why) return await markQuiet(app, n.id, `${why}，没有再推`), true;
  }
  return false;
}

/** Notifications read some other way (in Feishu, by dealing with what they were about). */
export async function markReadIds(app: App, ids: string[]) {
  if (!ids.length) return 0;
  return Number((await run(app.db, `update notifications set read_at = ? where read_at is null and id in (${ids.map(() => "?").join(",")})`, now(), ...ids)).changes);
}

/** A push held back by quiet hours: sent after them if still unread (takeDeferred). */
export async function deferNotification(app: App, id: string) {
  await run(app.db, "update notifications set context = json_set(coalesce(context, '{}'), '$.deferred', 1) where id = ?", id);
}

// Both outlet workers run in the host. Reserve every id in a card together, so an
// overlapping worker re-reads the receipts only after the earlier send has settled.
const deferredPushes = new WeakMap<App, Map<string, Promise<void>>>();
export async function withDeferredPush(app: App, ids: string[], send: () => Promise<void>) {
  let active = deferredPushes.get(app);
  if (!active) deferredPushes.set(app, active = new Map());
  const turn = Promise.allSettled(ids.map(id => active.get(id))).then(() => dbAfter(() => send()));
  for (const id of ids) active.set(id, turn);
  try { await turn; }
  finally { for (const id of ids) if (active.get(id) === turn) active.delete(id); }
}

/** The pushes quiet hours held back, taken once (only those `due`, when it says which): those still unread and less than a day old come back to send. */
export async function takeDeferred(app: App, due: (n: Pick<Notification, "userId" | "personal">) => boolean | Promise<boolean> = () => true): Promise<Notification[]> {
  const rows = await seqFilter(await all<{ id: string; at: string; title: string; body: string; link: string | null; user_id: string; read_at: string | null; context: string | null }>(app.db, "select * from notifications where json_extract(context, '$.deferred') = 1 order by at"), async (r) => await due({ userId: r.user_id, personal: json<Partial<Notification>>(r.context, {}).personal }));
  if (!rows.length) return [];
  await run(app.db, `update notifications set context = json_remove(context, '$.deferred') where id in (${rows.map(() => "?").join(",")})`, ...rows.map((r) => r.id));
  return rows
    .filter((r) => !r.read_at && Date.now() - Date.parse(r.at) < 24 * 3600_000)
    .map((r) => ({ ...json<Partial<Notification>>(r.context, {}), id: r.id, at: r.at, title: r.title, body: r.body, link: r.link, readAt: null, userId: r.user_id }))
    .filter(n => !n.pushed);
}

/** Remember the Feishu card a notification went out as (see `replaces`). */
export async function setNotificationCard(app: App, id: string, messageId: string, bot?: string | null) {
  await withinTx(app.db, async () => {
    await run(app.db, "update notifications set context = json_set(coalesce(context, '{}'), '$.larkMessageId', ?, '$.larkBot', ?) where id = ?", messageId, bot ?? null, id);
    await markPushed(app, id, "lark", messageId);
  });
}
/** The Feishu card sent for a notification, if any. */
export async function notificationCardOf(app: App, id: string) {
  const r = await one<{ m: string | null; b: string | null }>(app.db, "select json_extract(context, '$.larkMessageId') m, json_extract(context, '$.larkBot') b from notifications where id = ?", id);
  return r?.m ? { messageId: r.m, bot: r.b } : null;
}

export async function markRead(app: App, id: string | undefined, userId: string) {
  if (id) await run(app.db, "update notifications set read_at = ? where id = ? and user_id = ?", now(), id, userId);
  else await run(app.db, "update notifications set read_at = ? where read_at is null and user_id = ?", now(), userId);
}
