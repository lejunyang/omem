import { seqFlatMap, seqSome } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, iterate, one, run, tx } from "../../core/db.ts";
import { json, now } from "../../core/util.ts";
import { resolveIdentity } from "../../core/users.ts";
import { storedChannelSemantics, type StoredChannelSemantics } from "../channels/stored-semantics.ts";
import { QUIET_HANDLED } from "./notify.ts";
import { queueNegativeNotification } from "./notify-reactions.ts";

export type Outcome = "negative" | "acted" | "known" | "read" | "unread" | "bundled";
export type OutcomeStats = { sent: number; acted: number; known: number; read: number; unread: number; negative: number };
type Context = { urgency?: string; replacedBy?: string; bundle?: string[]; pushed?: { channel?: string; messageId?: string }; larkMessageId?: string; entityId?: string; sourceRefs?: string[]; quiet?: string; runId?: string };
type Row = { id: string; at: string; read_at: string | null; context: string | null; outcome: Outcome };
const empty = (): OutcomeStats => ({ sent: 0, acted: 0, known: 0, read: 0, unread: 0, negative: 0 });

/** 数据页按通知或运行日期汇总提醒。精读结束时只查刚读过的这一批。 */
export async function runNotices(app: App, query: { by: "notice"; userId: string; start: string; end: string }
  | { by: "run"; start: string; end: string } | { by: "id"; runId: string }) {
  const { by } = query;
  const [start, end] = by === "id" ? [null, null] : [query.start, query.end];
  // 用文本表达式和 JSON 表达式比较，SQLite 才能走 notifications_run。
  return all<{ id: string; at: string; outcome: string | null; run_id: string; user_id: string; entity_id: string | null }>(app.db,
    `with notices as not materialized (
      select id, at, outcome, user_id, json_extract(context, '$.runId') run_id, json_extract(context, '$.entityId') entity_id from notifications
      where coalesce(json_extract(context, '$.urgency'), '') != 'silent' and json_extract(context, '$.replacedBy') is null and json_extract(context, '$.bundle') is null
        and coalesce(outcome, '') != 'bundled')
     select * from notices where ? = 'notice' and user_id = ? and at >= ? and at < ?
     union all
     select n.* from runs r cross join notices n where ? = 'run' and r.created_at >= ? and r.created_at < ? and n.run_id = (r.id || '')
     union all
     select * from notices where run_id = ?`, by, by === "notice" ? query.userId : null, start, end, by, start, end, by === "id" ? query.runId : null);
}

/** Resolve only cited source IDs: primary-key lookups, never a scan of the source library. */
async function chats(app: App, refs: string[] = []) {
  const ids = [...new Set(refs.flatMap((ref) => /^src:([\w-]+)(?:#|$)/.exec(ref)?.[1] ?? []))];
  return seqFlatMap(ids, async (id) => {
    const s = await one<{ id: string; title: string; uri: string; meta: string }>(app.db, "select id, title, uri, meta from sources where id = ? and kind = 'chat'", id);
    if (!s) return [];
    const chatId = json<{ chatId?: string }>(s.meta, {}).chatId ?? /^lark:(oc_[^/#]+)/.exec(s.uri)?.[1];
    return [{ id: s.id, title: s.title, chatId }];
  });
}

/**
 * Whether the owner wrote in the chat between two times (inclusive): a message sent for them (it carries the
 * signature, read as stored, the Feishu module on or off) is not theirs. Read until the first one that is.
 */
async function ownerWrote(app: App, stored: StoredChannelSemantics | null, chatId: string, from: number, to: number) {
  for await (const r of iterate<{ content: string }>(app.db, "select content from lark_messages where chat_id = ? and create_ms >= ? and create_ms <= ? and sender_kind = 'owner' and msg_type in ('text','post') and trim(content) != ''", chatId, from, to))
    if (!stored?.isSyntheticOwnerMessage(app, { text: r.content })) return true;
  return false;
}

/** One bounded pass after the owner has had two days to react. First matching rule wins. */
export async function labelOutcomes(app: App, { limit = 300 } = {}) {
  const at = now();
  const negative: string[] = [];
  const rows = await all<Row>(app.db, `select id, at, read_at, context from notifications indexed by notifications_outcome_pending
    where outcome is null and at < ? and user_id = 'owner'
      and coalesce(json_extract(context, '$.urgency'), '') != 'silent'
      and json_extract(context, '$.replacedBy') is null and json_extract(context, '$.bundle') is null
    order by at limit ?`, new Date(Date.now() - 48 * 3600_000).toISOString(), Math.max(0, Math.min(300, Math.floor(limit))));
  const stored = storedChannelSemantics("lark");
  await tx(app.db, async () => { for (const n of rows) {
    const c = json<Context>(n.context, {});
    const message = c.larkMessageId ?? c.pushed?.messageId;
    const until = new Date(Date.parse(n.at) + 24 * 3600_000).toISOString();
    let outcome: Outcome;
    if (c.pushed?.channel === "bundle" && c.quiet !== QUIET_HANDLED) outcome = "bundled";
    else if (message && await one(app.db, "select 1 from feedback where message_id = ? and actor_kind = 'owner' and polarity = 'negative' and removed_at is null limit 1", message)) outcome = "negative";
    else {
      const acted = (message && (
        await seqSome(await all<{ handled_at: string; handled_by: string | null }>(app.db, "select handled_at, handled_by from card_interactions where message_id = ? and handled_at is not null", message), async (r) => {
          const time = Date.parse(r.handled_at.includes("T") ? r.handled_at : `${r.handled_at.replace(" ", "T")}Z`);
          return time >= Date.parse(n.at) && time <= Date.parse(until) && (r.handled_by === "owner" || await resolveIdentity(app, "lark", r.handled_by) === "owner");
        }) ||
        await one(app.db, "select 1 from feedback where message_id = ? and actor_kind = 'owner' and polarity in ('positive','ack') and removed_at is null and at >= ? and at <= ? limit 1", message, n.at, until)
      )) || (c.entityId && await one(app.db, "select 1 from item_events where item_id = ? and actor = 'user' and at >= ? and at <= ? limit 1", c.entityId, n.at, until)) ||
        await seqSome(await chats(app, c.sourceRefs), async (s) => s.chatId && await ownerWrote(app, stored, s.chatId, Date.parse(n.at), Date.parse(until)));
      outcome = acted ? "acted" : c.quiet === QUIET_HANDLED ? "known" : n.read_at ? "read" : "unread";
    }
    await run(app.db, "update notifications set outcome = ?, outcome_at = ? where id = ? and outcome is null", outcome, at, n.id);
    // Catching up a reaction the event handler missed, not replaying old history: a dislike from long
    // ago (everything unlabelled is labelled on the first run) does not turn into a rule today.
    if (outcome === "negative" && Date.parse(n.at) > Date.now() - 7 * 86400_000) negative.push(n.id);
  } });
  for (const id of negative) await queueNegativeNotification(app, id);
  return rows.length;
}

/** `userId`: whose notifications (the owner's by default). */
async function labelled(app: App, days: number, userId: string) {
  return all<Row>(app.db, "select id, at, context, outcome from notifications where user_id = ? and outcome is not null and at >= ?", userId, new Date(Date.now() - days * 86400_000).toISOString());
}
/** One sent as part of a list tells nothing about itself: it counts neither as sent nor as any reaction. */
function count(s: OutcomeStats, outcome: Outcome) {
  if (outcome === "bundled") return;
  s.sent++;
  s[outcome]++;
}
async function senderOf(app: App, c: Context) {
  return c.runId ? (await one<{ kind: string }>(app.db, "select kind from runs where id = ?", c.runId))?.kind ?? "host" : "host";
}
export async function outcomeStats(app: App, { days = 30, sender, sourceId, userId }: { days?: number; sender?: string; sourceId?: string; userId: string }): Promise<OutcomeStats> {
  const stats = empty();
  for (const n of await labelled(app, days, userId)) {
    const c = json<Context>(n.context, {});
    if (sender && await senderOf(app, c) !== sender) continue;
    if (sourceId && !(await chats(app, c.sourceRefs)).some((s) => s.id === sourceId)) continue;
    count(stats, n.outcome);
  }
  return stats;
}
export async function outcomeBreakdown(app: App, userId: string, days = 30) {
  const senders = new Map<string, OutcomeStats>();
  const sources = new Map<string, OutcomeStats & { sourceId: string; title: string }>();
  for (const n of await labelled(app, days, userId)) {
    const c = json<Context>(n.context, {});
    const sender = await senderOf(app, c);
    if (!senders.has(sender)) senders.set(sender, empty());
    count(senders.get(sender)!, n.outcome);
    for (const s of await chats(app, c.sourceRefs)) {
      if (!sources.has(s.id)) sources.set(s.id, { sourceId: s.id, title: s.title, ...empty() });
      count(sources.get(s.id)!, n.outcome);
    }
  }
  return { days, senders: [...senders].map(([sender, stats]) => ({ sender, ...stats })).sort((a, b) => b.sent - a.sent), sources: [...sources.values()].sort((a, b) => b.sent - a.sent).slice(0, 20) };
}
export function outcomeLine(stats: OutcomeStats) {
  return stats.sent < 5 ? "" : `近 30 天发了 ${stats.sent} 条：本人处理了 ${stats.acted} 条，本人先一步已经知道 ${stats.known} 条，只看了 ${stats.read} 条，没看 ${stats.unread} 条，表示过反感 ${stats.negative} 条`;
}
