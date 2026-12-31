import type { App } from "../../../core/app.ts";
import { all, one, run, setKv, withinTx } from "../../../core/db.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { HttpError, json, newId, sha256, zoneMidnight, zonedParts } from "../../../core/util.ts";
import { inQuietHours } from "../../../kernel/asks/notify.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import { workdaysSince } from "../../../kernel/runs/work-hours.ts";
import { itemAccess } from "../access.ts";
import { findItem, isClosed } from "../store.ts";
import { unableSince } from "./member-progress.ts";
import { DAY, NO_ANSWER, progressQuestions } from "./team-line-results.ts";

/** Each channel names the decision from the existing business record. Wording, channel and chat are never keys. */
export type Target = { userId: string; itemId: string; spaceId?: string; key?: string; lastProgressAt?: string };
const PROGRESS = "progress";
export function decisionOf(key?: string) {
  // A line's normal question uses the time of the last progress as its draft key. It is still asking for progress.
  return key && /^(signal|waiting|upstream|stage):/.test(key) ? sha256(key) : PROGRESS;
}
const pair = (userId: string, itemId: string, decision: string) => JSON.stringify([userId, itemId, decision]);
export const reminderKey = (t: Target) => pair(t.userId, t.itemId, decisionOf(t.key));
const PREFIX = "item-reminder:";
export const reminderCause = (t: Target) => PREFIX + reminderKey(t);
const last = (a: string | undefined, b: string) => a && a > b ? a : b;

export const lookBack = (app: App, now: number, progress: string[] = []) =>
  Math.min(now - (2 * app.config.work.teamLines.repeatDays + 14) * DAY, ...progress.map(p => Date.parse(p)));

/** Original questions and notifications remain the receipts. A draft occupies room only while it can still be sent. */
export async function askedSoFar(app: App, now: number, since: number, waiting: boolean, person?: string) {
  const { repeatDays } = app.config.work.teamLines;
  const midnight = zoneMidnight(zonedParts(now, app.config.timezone).date, app.config.timezone).toISOString();
  const recent = new Set<string>(), ignored = new Map<string, string>(), counts = new Map<string, number>(), dropped = new Set<string>();
  const count = (userId: string) => counts.set(userId, (counts.get(userId) ?? 0) + 1);
  const sinceIso = new Date(since).toISOString(), at = new Date(now).toISOString();
  const days = new Map<string, number>();
  const fresh = async (time: string) => {
    if (!days.has(time)) days.set(time, await workdaysSince(app, time, now));
    return days.get(time)! < repeatDays;
  };
  for (const q of await progressQuestions(app, since, now + 1, person, true)) {
    const { context: c, user_id: user } = q;
    if (q.status === "cancelled" && c.lapsedAs !== NO_ANSWER) continue;
    const id = pair(user, c.progressItem, c.decision ?? PROGRESS);
    if (q.created_at >= midnight) count(user);
    // “现在说不了” has its own explicit three-day pause, shared across all decisions on this item.
    if (q.choice === 0 && q.status === "answered") continue;
    if (q.status === "pending" || await fresh(last(q.answered_at ?? undefined, q.created_at))) recent.add(id);
    if (c.lapsedAs === NO_ANSWER) ignored.set(id, last(ignored.get(id), q.created_at));
  }
  const rows = await all<{ user_id: string; at: string; context: string }>(app.db,
    `select user_id,at,context from notifications where at>=? and at<=? and user_id=coalesce(?,user_id)
      and context like '%item-reminder:%'`, sinceIso, at, person ?? null);
  for (const row of rows) {
    const n = json<{ cause?: string; since?: string }>(row.context, {});
    if (!n.cause?.startsWith(PREFIX)) continue;
    const time = n.since || row.at;
    if (time > at) continue;
    if (time >= midnight) count(row.user_id);
    if (await fresh(time)) recent.add(n.cause.slice(PREFIX.length));
  }
  if (waiting) for (const gate of extensions("groupNudges")) for (const d of await gate.drafted(app, sinceIso)) {
    if (person && person !== d.userId) continue;
    if (d.waiting && d.at >= midnight) count(d.userId);
    if (d.waiting) recent.add(reminderKey(d));
    if (d.dropped) dropped.add(JSON.stringify([d.itemId, d.userId, d.key]));
  }
  return { recent, ignored, counts, dropped };
}

export async function askable(app: App, userId: string) {
  const member = await findUser(app, userId);
  return activeUser(member) && member.kind === "person" && member.role !== "observer";
}

export async function reminderAllowed(app: App, t: Target, at: Date, group: boolean) {
  if (!contextActive("items") || !await askable(app, t.userId)) return false;
  const item = await findItem(app, t.itemId);
  if (!item || t.spaceId && item.spaceId !== t.spaceId || isClosed(item.status) || item.status === "candidate" || closedClassOf("items", item)) return false;
  if (group && (item.visibility === "private" || await inQuietHours(app, at, t.userId))) return false;
  if (!await itemAccess(app, t.userId, item, "read")) {
    const { viewerOf, changeFilter } = await import("./member-work.ts");
    if (!await changeFilter(app, await viewerOf(app, t.userId))(item.id)) return false;
  }
  if (await one(app.db, "select 1 from item_events where item_id=? and kind='request' limit 1", item.id)) {
    const [scope] = extensions("requestReviewScope");
    try { if (!scope || !await scope(app, item)) return false; }
    catch (e) { if (e instanceof HttpError) return false; throw e; }
  }
  if (await unableSince(app, t.itemId, t.userId, at.getTime())) return false;
  if (decisionOf(t.key) === PROGRESS) {
    const { holdingProgress } = await import("../commitments/store.ts");
    if (await holdingProgress(app, item, t.userId, at)) return false;
  }
  return true;
}

type History = Awaited<ReturnType<typeof askedSoFar>>;
export function repeated(h: History, t: Target) {
  const key = reminderKey(t);
  return h.recent.has(key) || (h.ignored.get(key) ?? "") > (t.lastProgressAt ?? "") ||
    h.dropped.has(JSON.stringify([t.itemId, t.userId, t.key]));
}

/** Re-read at delivery. Edited or merged text is indivisible, so stop the whole batch if one part is no longer due. */
export async function blocked(app: App, targets: Target[], at: Date, group: boolean) {
  const user = targets[0]?.userId, now = Math.max(Date.now(), at.getTime());
  at = new Date(now);
  if (!user || targets.some(t => t.userId !== user)) return "请核对收件人";
  const h = await askedSoFar(app, now, lookBack(app, now, targets.flatMap(t => t.lastProgressAt ? [t.lastProgressAt] : [])), false, user);
  const count = h.counts.get(user) ?? 0;
  if (count + targets.length > app.config.work.teamLines.perPersonDay) return `今天已经问过他 ${count} 件了`;
  for (const t of targets) {
    if (repeated(h, t)) return "同一件事已经问过或有了答复，先看原记录";
    if (!await reminderAllowed(app, t, at, group)) return "当前不宜再问，请先核对进展、时间和权限";
    h.recent.add(reminderKey(t));
  }
  return null;
}

/** Serialize the last check and send per recipient, including other local processes. Never hold a DB transaction over the channel. */
export async function delivering<T>(app: App, user: string, fn: () => Promise<T>) {
  const key = "item-reminder-lock:" + user;
  const value = new Date(Date.now() + 10 * 60_000).toISOString() + newId("lock");
  const held = await withinTx(app.db, async () => {
    await run(app.db, "delete from kv where key=? and value<?", key, new Date().toISOString());
    await setKv(app.db, key, value, false);
    return !!await one(app.db, "select 1 from kv where key=? and value=?", key, value);
  });
  if (!held) return undefined;
  try { return await fn(); }
  finally { await run(app.db, "delete from kv where key=? and value=?", key, value); }
}
