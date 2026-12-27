import { seqFilter, seqMap } from "../../../core/seq.ts";
import { runUser } from "../../../kernel/identity/run-subjects.ts";
import type { SourcePassage } from "../../../kernel/agent/runs/events.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { accessibleSpaces, OWNER } from "../../../core/users.ts";
import { json, now, truncate, localStamp } from "../../../core/util.ts";
import { chatOfLines, FINDING_KIND_LABELS, parseLineRef, refsVisible, type FindingKind, type LineRef } from "../../sources/findings.ts";
import { ingestReadRanges } from "../../sources/store.ts";
import { itemScope } from "../access.ts";
import { getItem, isClosed, listItems, upsertItem, type Item, type ItemKind } from "../store.ts";
import { descendantIds, lineLike } from "../tree.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { changeLines, workChanges } from "../../work/changes.ts";

/**
 * Items close themselves, so the owner never has to tick off what they already handled, and is never
 * asked which of them may go.
 *
 * - Expiry: an open item with no progress for its kind's period (todo 14 days, decision 7, …)
 *   becomes "expired" — not done: nobody said it was. Progress is the owner touching it or
 *   new evidence on its timeline; agent notes without evidence do not hold it open. A due or
 *   reminder time still ahead holds it; a reminder expires a day after its time. New evidence
 *   reopens it (items/store.ts), and the owner can reopen it from the items page.
 * - Before it goes: a day ahead the item role looks at each once (expiringForReview). One that still
 *   has something coming is kept with the evidence for it; one worth keeping but not now is put aside
 *   (`snoozed`, 以后再说: no reminders, a much longer period, LATER_DAYS); the rest expire as scheduled.
 *   Nothing of this goes on a card: what expired is on the items page.
 * - Handled elsewhere: when 整理 found the owner replying, a result or a decision about it
 *   (owner_reply / result / decision findings), when the owner said something afterwards in its
 *   source chat that no 整理 read, or reacted to the message, the item role (item-follow, 收尾) reads that and
 *   closes it as done with the reason (a DONE reaction closes it without a model). Each piece of
 *   evidence is judged once.
 *   What the assistant follows by itself (candidates, items/auto.ts) is looked at the same way.
 * - Items already past their deadline when this arrived (the backlog) wait for the owner to
 *   look at the preview and apply it once, rather than vanishing on the first sweep.
 * - Work lines, and top-level items shown as lines (tree.ts lineLike), take part in neither: they
 *   are watched first and end by themselves (items/lifecycle.ts); the digest reports those too.
 */

const DAY = 86_400_000;
/** An item put aside (以后再说) stays this long without progress before it expires. */
export const LATER_DAYS = 90;
/** The event that says the item role looked at an item before it expired (once per stretch without progress). */
const REVIEWED = "expiry-review";
export const kindLabel: Record<ItemKind, string> = { todo: "待办", decision: "待决定", watch: "关注", waiting: "等待回复", reminder: "提醒", line: "工作线" };

const kv = async (app: App, key: string) => (await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value ?? null;
const setKv = (app: App, key: string, value: string) => run(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", key, value);

function day(app: App, iso: string) {
  return new Intl.DateTimeFormat("zh-CN", { timeZone: app.config.timezone, month: "numeric", day: "numeric" }).format(new Date(iso));
}

// Ignore an unreadable old date without losing the other time or interrupting the sweep.
function instant(value: string | null) {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : -Infinity;
}

/** Neither an overdue deadline nor an early reminder cancels a later appointment. */
export function latestSchedule(dueAt: string | null, remindAt: string | null) {
  const due = instant(dueAt), reminder = instant(remindAt);
  return due > reminder ? { at: due, label: "截止" } : { at: reminder, label: "提醒" };
}

/** New evidence or a person's action after creation restarts the period, including on a restored reminder. */
async function activity(app: App, item: Pick<Item, "id" | "createdAt">) {
  const row = await one<{ progress: string | null; reminded: string | null }>(app.db,
    `select max(case when kind not in ('created','reminded','reminder-failed') and (actor = 'user' or source_refs != '[]') then at end) progress,
      max(case when kind = 'reminded' then at end) reminded from item_events where item_id = ?`, item.id);
  const lastActivity = row?.progress && row.progress > item.createdAt ? row.progress : item.createdAt;
  return { lastActivity, progress: instant(row?.progress ?? null), reminded: instant(row?.reminded ?? null) };
}

export async function lastActivity(app: App, item: Pick<Item, "id" | "createdAt">): Promise<string> {
  return (await activity(app, item)).lastActivity;
}

/** text: why it closes then, e.g. “7 天没有新进展（关注的默认期限）”. */
export type Expiry = { at: string; text: string };

/** When an open item expires, and why then. Null for closed items or when expiry is off. */
export async function itemExpiry(app: App, item: Item, managedItems?: ReadonlySet<string>): Promise<Expiry | null> {
  return (await expiryInfo(app, item, managedItems))?.expiry ?? null;
}

async function expiryInfo(app: App, item: Item, managedItems?: ReadonlySet<string>) {
  const cfg = app.config.items;
  // A candidate waits for the owner's answer instead (items/auto.ts sweepCandidates).
  if (!cfg.expiry || isClosed(item.status) || item.status === "candidate") return null;
  // A watch opened for a long task stays available while the supervisor waits for a decision.
  const managed = managedItems ? managedItems.has(item.id) : item.kind === "watch"
    && await one(app.db, "select 1 from long_tasks where item_id=? and status in ('draft','active','paused')", item.id);
  // A work line (or a top-level item shown as one) never expires: its lifecycle ends it (items/lifecycle.ts).
  if (managed || await lineLike(app, item)) return null;
  const { lastActivity, progress, reminded } = await activity(app, item);
  const expires = (at: number, text: string) => ({ lastActivity, expiry: { at: new Date(at).toISOString(), text } });
  const scheduled = latestSchedule(item.dueAt, item.remindAt);
  const later = item.status === "snoozed";
  const days = cfg.days;
  // Delivery clears remindAt. Its event keeps the same grace period on ordinary tasks too.
  const anchor = Math.max(scheduled.at, reminded);
  const label = reminded > scheduled.at ? "提醒" : scheduled.label;
  if (item.kind === "reminder" && !later && Number.isFinite(anchor)) {
    return expires(Math.max(anchor, progress) + days.reminder * DAY, progress > anchor
      ? `${days.reminder} 天没有新进展` : `${label}时间过后 ${days.reminder} 天`);
  }
  // Put aside for later: kept much longer, still not forever.
  const normal = days[item.kind === "reminder" || item.kind === "line" ? "todo" : item.kind];
  const period = later ? Math.max(LATER_DAYS, normal) : normal;
  const base = Date.parse(lastActivity) + period * DAY;
  const held = anchor + DAY;
  if (held > base) return expires(held, `${label}时间过后 1 天`);
  return expires(base, later ? `放着 ${period} 天没有新进展` : `${period} 天没有新进展（${kindLabel[item.kind]}的默认期限）`);
}

/** When expiry began on this library; deadlines before it are the backlog. */
export async function expirySince(app: App) {
  return await kv(app, "item_expiry_since") ?? "1970-01-01T00:00:00.000Z";
}
export const backlogApplied = async (app: App) => await kv(app, "item_expiry_backlog") !== null;

export type DueItem = { item: Item; expiry: Expiry; lastActivity: string; backlog: boolean };

/** These items have their own lifecycle in situations or long tasks. */
async function managedItemIds(app: App) {
  return new Set((await all<{ item_id: string }>(app.db,
    "select item_id from situation_instances where status='active' union all select item_id from long_tasks where status in ('draft','active','paused')")).map(i => i.item_id));
}

/** Open items whose deadline has passed (`within` days ahead to include those about to). */
export async function dueItems(app: App, opts: { at?: Date; withinDays?: number; spaceIds?: string[]; userId?: string; viewer?: string } = {}): Promise<DueItem[]> {
  const at = (opts.at ?? new Date()).getTime() + (opts.withinDays ?? 0) * DAY;
  const since = await expirySince(app);
  const backlog = await backlogApplied(app);
  const out: DueItem[] = [];
  const managedItems = await managedItemIds(app);
  for (const item of await listItems(app, { status: "active", userId: opts.userId, viewer: opts.viewer, spaceIds: opts.spaceIds, limit: 100_000 })) {
    const info = await expiryInfo(app, item, managedItems);
    if (!info || Date.parse(info.expiry.at) > at) continue;
    out.push({ item, ...info, backlog: !backlog && info.expiry.at < since });
  }
  return out.sort((a, b) => a.expiry.at.localeCompare(b.expiry.at));
}

/** The backlog the owner closed by hand is told apart, so the next digest does not report it as news. */
async function expire(app: App, d: DueItem, by: "sweep" | "backlog" = "sweep") {
  await upsertItem(app, d.item.id, { status: "expired", note: `${by === "backlog" ? "本人收尾积压" : "自动过期"}：${d.expiry.text}，最后一次进展在 ${day(app, d.lastActivity)}。有新进展会重新打开，也可以在事项页恢复。` }, "agent");
}

/** The hourly sweep: expire what is due, except the backlog the owner has not reviewed yet. Nothing while the items module is off. */
export async function expireDue(app: App, at = new Date()) {
  if (!moduleEnabled("items")) return [];
  if (!app.config.items.expiry) return [];
  const due = (await dueItems(app, { at })).filter((d) => !d.backlog);
  for (const d of due) await expire(app, d);
  return due.map((d) => d.item.id);
}

/** Apply the review only to the viewer's current backlog. A stale selection must not reopen a finished item. */
export async function applyBacklog(app: App, viewer: string, keep: string[] = []) {
  if (await backlogApplied(app)) return [];
  const selected = new Set(keep);
  const expired: string[] = [];
  for (const d of await dueItems(app, await itemScope(app, viewer))) {
    if (!d.backlog) continue;
    if (selected.has(d.item.id)) await keepItem(app, d.item.id, "user");
    else {
      await expire(app, d, "backlog");
      expired.push(d.item.id);
    }
  }
  await setKv(app, "item_expiry_backlog", now());
  return expired;
}

// ------------------------------------------------------------ looked at before it goes

/**
 * Items of a person that expire within a day and were not looked at since their last progress: the
 * the item role judges each once (jobs.ts sweepItems) — still alive, put aside for later, or let go.
 */
export async function expiringForReview(app: App, opts: { at?: Date; userId?: string; limit?: number } = {}): Promise<DueItem[]> {
  if (!moduleEnabled("items")) return [];
  if (!app.config.items.expiry) return [];
  return (await seqFilter(await dueItems(app, { at: opts.at, withinDays: 1, userId: opts.userId }), async (d) => !d.backlog && !await one(app.db, "select 1 from item_events where item_id = ? and kind = ? and at >= ?", d.item.id, REVIEWED, d.lastActivity)))
    .slice(0, opts.limit ?? 20);
}

/** The look happened (whatever it decided, or failed to): not looked at again until the item moves. */
export async function markExpiryReviewed(app: App, itemId: string, runId?: string) {
  await run(app.db, "insert into item_events(item_id,at,kind,text,source_refs,actor,run_id) values(?,?,?,?,'[]','agent',?)", itemId, now(), REVIEWED, "到期前看过一次", runId ?? null);
}

/**
 * What 整理 recorded lately that bears on an item about to expire, each with its references: findings
 * about it or an item under it, and findings tied to no item in its source chats (same topic when both
 * have one) since its last progress. Background (`info`) is left out. Empty → the item role reads the
 * source as before.
 */
export async function recentFindings(app: App, item: Item, since: string, limit = 5): Promise<{ own: SettleFinding[]; chat: SettleFinding[] }> {
  const cols = "id, source_id, kind, item_id, summary, refs, created_at";
  const own = await all<FindingRow>(app.db,
    `select ${cols} from source_findings where item_id in (select value from json_each(?)) and kind != 'info' and superseded_at is null and retracted = 0
      order by created_at desc, id desc limit 50`, JSON.stringify(await itemTree(app, item)));
  const places = new Map<string, string | null>();
  for (const r of lineRefs(item.sourceRefs)) {
    const { chatId, threadId } = await chatOfLines(app, r.sourceId, r.from, r.to);
    if (chatId && !places.has(chatId)) places.set(chatId, threadId);
  }
  const chat: FindingRow[] = [];
  for (const [chatId, threadId] of places)
    for (const r of await all<FindingRow & { thread_id: string | null }>(app.db,
      `select ${cols}, thread_id from source_findings where chat_id = ? and item_id is null and kind != 'info' and superseded_at is null and retracted = 0 and created_at >= ?
        order by created_at desc, id desc limit 50`, chatId, since))
      if (!threadId || !r.thread_id || r.thread_id === threadId) chat.push(r);
  const cache = new Map<string, boolean>();
  const pick = async (rows: FindingRow[]) => seqMap((await seqFilter(rows, (r) => refsVisible(app, item.userId, json<string[]>(r.refs, []), null, cache))).slice(0, limit), (r) => toSettleFinding(app, r));
  return { own: await pick(own), chat: await pick(chat) };
}

export async function expiringTask(app: App, ds: DueItem[]) {
  const tz = app.config.timezone;
  return (await seqMap(ds, async (d) => {
    const i = d.item;
    const auto = (await one<{ text: string }>(app.db, "select text from item_events where item_id = ? and kind = 'auto' order by id limit 1", i.id))?.text;
    const last = (await all<{ at: string; text: string; actor: string }>(app.db, "select at, text, actor from item_events where item_id = ? and kind not in ('reminded','reminder-failed',?) order by id desc limit 3", i.id, REVIEWED)).reverse();
    const found = await recentFindings(app, i, d.lastActivity);
    return [
      `### ${i.id} [${i.kind}/${i.status}] ${i.title}`,
      `建于 ${localStamp(i.createdAt, tz)}；最后一次进展 ${localStamp(d.lastActivity, tz)}；${d.expiry.text}，${localStamp(d.expiry.at, tz)} 过期${i.waitingOn ? `；等待 ${i.waitingOn}` : ""}${i.sourceRefs.length ? `；来源 ${i.sourceRefs.slice(0, 4).join(" ")}` : ""}`,
      i.detail ? `详情：${truncate(i.detail, 300)}` : "",
      auto ? `助手自己建的：${truncate(auto.split("\n").slice(0, 2).join("；"), 300)}` : "",
      last.length ? `时间线最后几条：\n${last.map((e) => `- ${localStamp(e.at, tz).slice(5)}（${e.actor === "user" ? "本人" : "助手"}）${truncate(e.text.split("\n")[0], 160)}`).join("\n")}` : "",
      found.own.length ? `这件事最近的整理结果（新的在前）：\n${found.own.map((f) => findingLine(f, i)).join("\n")}` : "",
      found.chat.length ? `来源会话在最后一次进展之后的整理结果（没关联事项，看是不是这件事；新的在前）：\n${found.chat.map((f) => `- ${f.id} [${f.kind} ${FINDING_KIND_LABELS[f.kind] ?? ""}] ${truncate(f.summary, 200)} ${f.refs.slice(0, 3).join(" ")}`).join("\n")}` : "",
    ].filter(Boolean).join("\n");
  })).join("\n\n");
}

/** "Keep it": counts as progress, so its period starts again; an expired item opens again. */
export async function keepItem(app: App, id: string, actor: "user" | "agent" = "user") {
  const item = await getItem(app, id);
  const reopen = isClosed(item.status);
  return upsertItem(app, id, { note: reopen ? "本人恢复了这个事项" : "本人保留：期限从现在重新计算", ...(reopen ? { status: item.kind === "waiting" ? "waiting" : "open" } : {}) }, actor);
}

// ------------------------------------------------------------ handled elsewhere

/** 整理结果 (sources/findings.ts) that can say an item was dealt with. */
const SETTLE_KINDS = ["owner_reply", "result", "decision"] as const;
/** Owner lines a queued or running 整理 will read are waited for this long, then read as they are. */
const INGEST_WAIT_MS = 12 * 3600_000;
const MAX_FINDINGS = 8;
const MAX_SEEN = 300;

export type SettleFinding = { id: string; kind: FindingKind; summary: string; refs: string[]; itemId: string | null; itemTitle: string | null };
export type OwnerLine = { atMs: number; text: string; ref: string };
/**
 * `findings`: the 整理结果 about it since the last look (the evidence, each citing its lines), `seen` the ids
 * to remember as judged. `lines`: the owner's later lines no 整理 has read (its fallback), `latestMs` how
 * far those have been looked at. `reactions`: the owner's emoji on the cited message. `since`: the last look, or when it was made.
 */
export type Candidate = { item: Item; lines: OwnerLine[]; latestMs: number; reactions: string[]; findings: SettleFinding[]; seen: string[]; more?: number; since: string };

const isDoneReaction = (r: string) => /^(DONE|CHECKMARK|CHECK|已完成)$/i.test(r);

type FindingRow = { id: string; source_id: string; kind: string; item_id: string | null; summary: string; refs: string; created_at: string };
const lineRefs = (refs: string[]) => refs.map(parseLineRef).filter((r): r is LineRef => !!r);
const overlaps = (a: LineRef, b: LineRef) => a.sourceId === b.sourceId && a.from <= b.to && a.to >= b.from;

/** The item and everything under it, in the spaces its person may read (as loops/flows/follow/places.ts treeOf). */
const itemTree = async (app: App, item: Item) => [item.id, ...await descendantIds(app, item.id, await accessibleSpaces(app, item.userId) ?? undefined)];

async function toSettleFinding(app: App, r: FindingRow): Promise<SettleFinding> {
  const title = r.item_id ? (await one<{ title: string }>(app.db, "select title from items where id = ?", r.item_id))?.title ?? null : null;
  return { id: r.id, kind: r.kind as FindingKind, summary: r.summary, refs: json<string[]>(r.refs, []), itemId: r.item_id, itemTitle: title };
}

/**
 * The current 整理结果 that may say this item was dealt with, not judged yet: those 整理 tied to it (or
 * to an item under it), and those it tied to nothing that cite the owner's later lines in its source
 * chat. One that only restates the lines the item came from is not evidence. Only what the item's
 * person may see; newest last.
 */
async function freshFindings(app: App, item: Item, ownerLines: OwnerLine[], seen: Set<string>): Promise<FindingRow[]> {
  const kinds = JSON.stringify(SETTLE_KINDS);
  const rows = await all<FindingRow>(app.db,
    `select id, source_id, kind, item_id, summary, refs, created_at from source_findings
      where item_id in (select value from json_each(?)) and kind in (select value from json_each(?)) and superseded_at is null and retracted = 0
      order by created_at desc, id desc limit 100`, JSON.stringify(await itemTree(app, item)), kinds);
  const owner = lineRefs(ownerLines.map((l) => l.ref));
  for (const source of new Set(owner.map((r) => r.sourceId)))
    for (const r of await all<FindingRow>(app.db,
      `select id, source_id, kind, item_id, summary, refs, created_at from source_findings
        where source_id = ? and item_id is null and kind in (select value from json_each(?)) and superseded_at is null and retracted = 0
        order by created_at desc, id desc limit 100`, source, kinds))
      if (lineRefs(json<string[]>(r.refs, [])).some((a) => owner.some((b) => overlaps(a, b)))) rows.push(r);
  const origin = lineRefs(item.sourceRefs);
  const cache = new Map<string, boolean>();
  const out = new Map<string, FindingRow>();
  for (const r of rows) {
    if (seen.has(r.id) || out.has(r.id)) continue;
    const refs = json<string[]>(r.refs, []);
    const cited = lineRefs(refs);
    if (cited.length && cited.every((a) => origin.some((b) => a.sourceId === b.sourceId && a.from >= b.from && a.to <= b.to))) continue;
    if (!await refsVisible(app, item.userId, refs, null, cache)) continue;
    out.set(r.id, r);
  }
  return [...out.values()].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
}

/**
 * Which of the owner's later lines no finished 整理 has read: those it did read speak through its
 * findings. `waiting`: some are in a 整理 batch still queued or running (not for longer than
 * INGEST_WAIT_MS), so the lines wait for it rather than being read twice.
 */
async function unreadOwnerLines(app: App, lines: OwnerLine[], userId: string): Promise<{ unread: OwnerLine[]; waiting: boolean }> {
  const ranges = new Map<string, [number, number][]>();
  const pending = new Map<string, number | null>();
  const unread: OwnerLine[] = [];
  let waiting = false;
  for (const l of lines) {
    const ref = parseLineRef(l.ref);
    if (!ref) { unread.push(l); continue; }
    if (!ranges.has(ref.sourceId)) ranges.set(ref.sourceId, await ingestReadRanges(app, ref.sourceId, userId));
    if (ranges.get(ref.sourceId)!.some(([a, b]) => a <= ref.from && ref.from <= b)) continue;
    if (!pending.has(ref.sourceId)) {
      // The earliest line a queued or running 整理 batch reads of this chat.
      const starts = (await seqFilter(await all<{ id: string; user_id: string | null; input: string }>(app.db,
        "select id, user_id, input from runs where kind = 'ingest' and status in ('queued','running') and exists(select 1 from json_each(input, '$.sourceIds') where value = ?)", ref.sourceId), async (r) => (r.user_id ?? await runUser(app, r.id)) === userId))
        .map((r) => json<{ sourceStarts?: Record<string, number> }>(r.input, {}).sourceStarts?.[ref.sourceId] ?? 1);
      pending.set(ref.sourceId, starts.length ? Math.min(...starts) : null);
    }
    const start = pending.get(ref.sourceId);
    if (start != null && ref.from >= start && Date.now() - l.atMs < INGEST_WAIT_MS) { waiting = true; continue; }
    unread.push(l);
  }
  return { unread, waiting };
}

/**
 * Open items that may have been dealt with since the last look, each with its evidence:
 * - 整理结果 (owner_reply, result, decision) about it or an item under it, or about the owner's later
 *   lines in its source chat; each is judged once (`item_checks.findings`).
 * - The owner's later lines in the same chat/topic that no 整理 has read (the chat is only kept
 *   searchable or ignored, its batch failed, the space does not digest), as before (`evidence_ms`).
 * - Reactions on the cited message (read through lark-cli, at most once a day per item and
 *   `maxReactionChecks` per sweep). DONE closes right away.
 */
export async function handledCandidates(app: App, opts: { maxReactionChecks?: number; userId?: string } = {}): Promise<Candidate[]> {
  if (!moduleEnabled("items")) return [];
  if (!app.config.items.infer) return [];
  const { ownerFollowUp, ownerReactions } = await import("../../../kernel/asks/notify-gate.ts");
  const since = await expirySince(app);
  const backlog = await backlogApplied(app);
  let reactionChecks = opts.maxReactionChecks ?? 15;
  const out: Candidate[] = [];
  const managedItems = await managedItemIds(app);
  for (const item of [...await listItems(app, { status: "active", userId: opts.userId, limit: 100_000 }), ...await listItems(app, { status: "candidate", userId: opts.userId, limit: 1000 })]) {
    if (managedItems.has(item.id)) continue;
    if (!backlog && item.createdAt < since) continue;
    // A line is not closed by one reply in its chat: its lifecycle ends it (items/lifecycle.ts).
    if (await lineLike(app, item)) continue;
    const chatRefs = item.sourceRefs.filter((r) => r.startsWith("src:"));
    const f = chatRefs.length ? await ownerFollowUp(app, chatRefs, 1000, item.userId) : null;
    const check = await one<{ checked_at: string; evidence_ms: number; reactions_at: string | null; findings: string }>(app.db, "select checked_at, evidence_ms, reactions_at, findings from item_checks where item_id = ?", item.id);
    let reactions: string[] = [];
    if (f?.triggers.length) {
      const ids = f.triggers.map((t) => t.messageId).filter((x): x is string => !!x);
      // Reactions are read with the owner's lark-cli: the owner's own items only.
      const reactionsDue = item.userId === OWNER && ids.length && reactionChecks > 0 && Date.now() - Date.parse(item.createdAt) > 3600_000 && (!check?.reactions_at || Date.now() - Date.parse(check.reactions_at) > DAY);
      if (reactionsDue) {
        reactionChecks--;
        for (const id of ids.slice(0, 3)) reactions.push(...((await ownerReactions(app, id)) ?? []));
        await run(app.db, "insert into item_checks(item_id, checked_at, evidence_ms, reactions_at) values(?,?,0,?) on conflict(item_id) do update set reactions_at = excluded.reactions_at", item.id, now(), now());
        const done = reactions.find(isDoneReaction);
        if (done) {
          await upsertItem(app, item.id, { status: "done", note: `推断已处理：本人对来源消息回了 ${done} 表情。不对的话在事项页恢复。` }, "agent");
          continue;
        }
      }
    }
    const fresh = await freshFindings(app, item, f?.lines ?? [], new Set(json<string[]>(check?.findings ?? "[]", [])));
    const shown = fresh.slice(-MAX_FINDINGS);
    // The owner's later lines 整理 has not read: judged as they are, each once (evidence_ms).
    let lines: OwnerLine[] = [];
    let latestMs = check?.evidence_ms ?? 0;
    if (f?.lines.length) {
      const { unread, waiting } = await unreadOwnerLines(app, f.lines, item.userId);
      const newer = waiting ? [] : unread.filter((l) => l.atMs > latestMs);
      if (newer.length) {
        lines = newer.slice(-6);
        latestMs = newer.at(-1)!.atMs;
      }
    }
    if (shown.length || lines.length || reactions.length)
      out.push({ item, lines, latestMs, reactions, findings: await seqMap(shown, (r) => toSettleFinding(app, r)), seen: fresh.map((r) => r.id), since: check?.checked_at ?? item.createdAt, ...(fresh.length > shown.length ? { more: fresh.length - shown.length } : {}) });
  }
  return out;
}

/** Remember that this evidence was looked at, so the same lines and findings are not judged again. */
export async function markChecked(app: App, c: { item: { id: string }; latestMs: number; seen?: string[] }) {
  const before = json<string[]>((await one<{ findings: string }>(app.db, "select findings from item_checks where item_id = ?", c.item.id))?.findings ?? "[]", []);
  const findings = [...new Set([...before, ...(c.seen ?? [])])].slice(-MAX_SEEN);
  await run(
    app.db,
    `insert into item_checks(item_id, checked_at, evidence_ms, findings) values(?,?,?,?) on conflict(item_id) do update set checked_at = excluded.checked_at,
      evidence_ms = max(item_checks.evidence_ms, excluded.evidence_ms), findings = excluded.findings`,
    c.item.id,
    now(),
    c.latestMs,
    JSON.stringify(findings),
  );
}

const findingLine = (f: SettleFinding, item: Item) => {
  const about = f.itemId === item.id ? "" : f.itemId ? `（下面的事项 ${f.itemId}${f.itemTitle ? `「${truncate(f.itemTitle, 40)}」` : ""}）` : "（整理没关联事项，引用的是本人之后在来源会话里的话）";
  return `- ${f.id} [${f.kind} ${FINDING_KIND_LABELS[f.kind] ?? ""}] ${truncate(f.summary, 200)}${about} ${f.refs.slice(0, 3).join(" ")}`;
};

export async function candidatesTask(app: App, cs: Candidate[], reads?: SourcePassage[]) {
  return (await seqMap(cs, async (c) => {
      const i = c.item;
      for (const line of c.lines) {
        const ref = parseLineRef(line.ref);
        if (ref) reads?.push({ source: ref.sourceId, from: ref.from, to: ref.to });
      }
      const fmt = (ms: number) => localStamp(ms, app.config.timezone);
      const { changes } = await workChanges(app, { userId: i.userId, spaces: [i.spaceId], since: c.since, limit: 6, newest: true, kinds: ["item", "flow"], alone: true, items: [i.id] });
      return [
        `### ${i.id} [${i.kind}/${i.status}] ${i.title}`,
        `建于 ${localStamp(i.createdAt, app.config.timezone)}${i.waitingOn ? `；等待 ${i.waitingOn}` : ""}${i.dueAt ? `；截止 ${i.dueAt}` : ""}${i.sourceRefs.length ? `；来源 ${i.sourceRefs.join(" ")}` : ""}`,
        i.detail ? `详情：${truncate(i.detail, 300)}` : "",
        changes.length ? `${fmt(Date.parse(c.since))} 以后事项上记下的变化（查全了，早的在前）：\n${changeLines(app, changes)}` : "",
        c.reactions.length ? `本人对来源消息回了表情：${c.reactions.join("、")}` : "",
        c.findings.length ? `整理结果（整理读过原话后记下的；依据是每条的引用，要细看用 read_source 读引用前后几行）：\n${c.findings.map((f) => findingLine(f, i)).join("\n")}${c.more ? `\n（还有 ${c.more} 条更早的，需要时用 read_findings 读）` : ""}` : "",
        c.lines.length ? `本人之后在同一会话里说的话（这几行没有经过整理）：\n${c.lines.map((l) => `- ${fmt(l.atMs)} ${truncate(l.text, 200)}（${l.ref}）`).join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    }))
    .join("\n\n");
}

// ------------------------------------------------------------------ digest

/**
 * What closed by itself since the last digest, for one person: a record they can undo, not a question.
 * What is about to expire is not announced (the item role looked at it, expiringForReview). Nothing to
 * say → null (no notification); so while the items module is off.
 */
export async function digestFor(app: App, userId: string, at = new Date()) {
  if (!moduleEnabled("items")) return null;
  const last = await kv(app, `item_digest:${userId}`) ?? new Date(at.getTime() - DAY).toISOString();
  const closed = await all<{ id: string; title: string; status: string; text: string }>(
    app.db,
    `select i.id, i.title, i.status, e.text from items i join item_events e on e.item_id = i.id
      where i.user_id = ? and i.status in ('expired', 'done', 'cancelled') and i.closed_at > ? and e.actor = 'agent'
        and e.id = (select max(id) from item_events where item_id = i.id)
        and (e.text like '自动过期%' or e.text like '推断%' or e.text like '${LINE_ENDED}%')
      order by i.closed_at`,
    userId,
    last,
  );
  return closed.length ? { since: last, closed } : null;
}

export async function markDigestSent(app: App, userId: string, at = new Date()) {
  if (!moduleEnabled("items")) return;
  await setKv(app, `item_digest:${userId}`, at.toISOString());
}

/** A line that ended by itself (items/lifecycle.ts) says so with this, so the digest offers to reopen it. */
export const LINE_ENDED = "工作线自动结束";
export const isLineEnded = (c: { text: string }) => c.text.startsWith(LINE_ENDED);

/** One line per item, ready for a card or the in-app notification. */
export function digestBody(app: App, d: NonNullable<Awaited<ReturnType<typeof digestFor>>>) {
  const lines = d.closed.filter(isLineEnded);
  const expired = d.closed.filter((c) => c.status === "expired" && !isLineEnded(c));
  const handled = d.closed.filter((c) => c.status !== "expired" && !isLineEnded(c));
  return [
    lines.length ? `**工作线已结束（${lines.length}）**\n${lines.map((c) => `- ${c.title}：${truncate(c.text.split("\n")[0].replace(new RegExp(`^${LINE_ENDED}：`), "").replace(/。?不对的话.*$/, ""), 80)}`).join("\n")}` : "",
    handled.length ? `**看起来已经处理了（${handled.length}）**\n${handled.map((c) => `- ${c.title}：${truncate(c.text.split("\n")[0].replace(/^推断(已处理|不再需要)：/, "").replace(/。?不对的话在事项页恢复。$/, ""), 80)}`).join("\n")}` : "",
    expired.length ? `**没有新进展，已自动过期（${expired.length}）**\n${expired.map((c) => `- ${c.title}`).join("\n")}` : "",
    "这些我已经收掉了，不用你做什么；有收错的在事项页点“恢复”。",
  ]
    .filter(Boolean)
    .join("\n\n");
}

