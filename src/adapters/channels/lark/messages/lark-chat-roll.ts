import { seqSome } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { one, run, tx } from "../../../../core/db.ts";
import { json, newId, now, sha256 } from "../../../../core/util.ts";
import { originKeyOf, sourceLineCount } from "../../../../context/sources/store.ts";

/**
 * A busy chat's live source (`lark:<chatId>`) is put aside as history when a new month begins, so the
 * live one stays small: every message rewrites the live source's text, and a chat kept whole for a
 * year was rewritten 18 MB at a time.
 *
 * Putting aside moves no line. The live source keeps its id, its text and its line numbers and only
 * gets a history address (`lark:<chatId>@<month>`, `…@<month>~2` when that month already has one, such
 * as the part a history backfill fetched), so every `src:<id>#L…` already written, `lark_messages` /
 * `lark_message_lines`, ingest cursors and notes still point at the same lines. A new, empty live
 * source takes the chat's address with the old one's settings: space and route, level, visibility and
 * viewers, first-capture time. Splitting an existing source by month would renumber cited lines, so a
 * chat captured whole over many months is put aside whole (`meta.fromMonth` – `meta.month`).
 *
 * Small chats are left as they are: rewriting them costs little, and each roll makes a new source.
 */
export const CHAT_ROLL = {
  /** A live chat this long (lines) is put aside when a message of a later month arrives. */
  lines: 2000,
};

const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);
const LIVE_URI = /^lark:(oc_[\w-]+)$/;

/** The month of the last (`desc`) or first (`asc`) line of a source that has a structured message, or null. */
async function lineMonth(app: App, sourceId: string, dir: "asc" | "desc"): Promise<string | null> {
  const r = dir === "desc"
    ? await one<{ create_ms: number }>(app.db, "select create_ms from lark_messages where source_id = ? and line is not null order by line desc limit 1", sourceId)
      ?? await one<{ create_ms: number }>(app.db, "select m.create_ms from lark_message_lines l join lark_messages m on m.message_id = l.message_id where l.source_id = ? order by l.line desc limit 1", sourceId)
    : await one<{ create_ms: number }>(app.db, "select create_ms from lark_messages where source_id = ? and line is not null order by line limit 1", sourceId)
      ?? await one<{ create_ms: number }>(app.db, "select m.create_ms from lark_message_lines l join lark_messages m on m.message_id = l.message_id where l.source_id = ? order by l.line limit 1", sourceId);
  return r && Number.isFinite(r.create_ms) ? monthOf(r.create_ms) : null;
}

/** The newest month a live chat source has (kept in `meta.lastMonth` by persistChatMessages, else read from its lines). */
export async function liveLastMonth(app: App, source: { id: string; meta: Record<string, unknown> }): Promise<string | null> {
  const m = source.meta.lastMonth;
  return typeof m === "string" && /^\d{4}-\d{2}$/.test(m) ? m : await lineMonth(app, source.id, "desc");
}

/**
 * Whether a batch about to be written to this live chat source should start a new one: some message
 * not stored yet is of a later month than the source's newest, and the source is long. Returns the
 * newest month the source has (the messages up to it still go there), or null.
 */
export async function rollDue(app: App, source: { id: string; uri: string; meta: Record<string, unknown> }, messages: { message_id: string; create_time: string }[]): Promise<string | null> {
  if (!LIVE_URI.test(source.uri)) return null;
  const last = await liveLastMonth(app, source);
  if (!last) return null;
  const later = await seqSome(messages, async (m) => {
    const ms = /^\d+$/.test(m.create_time) ? Number(m.create_time) : Date.parse(m.create_time);
    return Number.isFinite(ms) && monthOf(ms) > last && !await one(app.db, "select 1 from lark_messages where message_id = ?", m.message_id);
  });
  return later && await sourceLineCount(app, source.id) >= CHAT_ROLL.lines ? last : null;
}

/** What a live chat source is called as history in this space: the next free address of its last month, and its marks. Null when it is not one or its months are unknown. */
async function asHistory(app: App, s: { id: string; uri: string; meta: Record<string, unknown> }, space: string) {
  const chat = LIVE_URI.exec(s.uri)?.[1], last = chat && await liveLastMonth(app, s);
  if (!last) return null;
  const first = await lineMonth(app, s.id, "asc");
  let uri = `lark:${chat}@${last}`;
  for (let n = 2; await one(app.db, "select 1 from sources where space_id = ? and uri = ?", space, uri); n++) uri = `lark:${chat}@${last}~${n}`;
  const meta: Record<string, unknown> = { ...s.meta, history: true, month: last, rolledAt: now() };
  delete meta.lastMonth;
  if (first && first < last) meta.fromMonth = first;
  return { uri, meta };
}

/** When the messages of this copy were sent, first to last. One that came from another device says its copy on the message alone. */
const sentBetween = async (app: App, id: string) => (await one<{ first: number | null; last: number | null }>(app.db, `select min(at) first, max(at) last from (
  select m.create_ms at from lark_message_lines l join lark_messages m on m.message_id = l.message_id where l.source_id = ?
  union all select create_ms from lark_messages where source_id = ? and line is not null)`, id, id))!;

/** Two parts of one chat that were kept apart (kernel/channels/material-points.ts): the earlier as history beside the later, the live one. */
export async function pastBeside(app: App, part: string, live: string) {
  const row = async (id: string) => (await one<{ id: string; space_id: string; uri: string; meta: string }>(app.db, "select id, space_id, uri, meta from sources where id = ?", id))!;
  const s = await row(part), there = await row(live), ends = (await sentBetween(app, part)).last, begins = (await sentBetween(app, live)).first;
  const past = ends === null || begins === null ? null : await asHistory(app, { ...s, meta: json(s.meta, {}) }, there.space_id);
  return past && ends! > begins! ? "overlap" as const : past;
}

/**
 * Put a live chat source aside as history and start an empty live one in its place (see above).
 * Returns both ids, or null when it is not a live chat source or its months are unknown.
 */
export async function rollChatSource(app: App, sourceId: string): Promise<{ archived: string; live: string; uri: string } | null> {
  type Row = { id: string; space_id: string; kind: string; uri: string; title: string; mime: string | null; meta: string; captured_at: string; deleted_at: string | null;
    attention: string | null; attention_by: string | null; attention_at: string | null; attention_reason: string | null; node_level: string | null; node_level_by: string | null; visibility: string; origin_key: string | null; chat_cut: number };
  const s = await one<Row>(app.db, `select id, space_id, kind, uri, title, mime, meta, captured_at, deleted_at, attention, attention_by, attention_at, attention_reason,
    node_level, node_level_by, visibility, origin_key, chat_cut from sources where id = ?`, sourceId);
  if (!s || s.kind !== "chat" || s.deleted_at) return null;
  const meta = json<Record<string, unknown>>(s.meta, {});
  const past = await asHistory(app, { id: s.id, uri: s.uri, meta }, s.space_id);
  if (!past) return null;
  const { uri } = past;
  // The new live source starts with nothing read and no month; the old one is labelled by its months.
  const liveMeta = { ...meta };
  for (const k of ["lastMonth", "appendedFrom", "history", "month", "fromMonth", "rolledAt"]) delete liveMeta[k];
  const live = newId("s");
  const at = now();
  await tx(app.db, async () => {
    // Title, text and chunks stay: the lines are where they were, and the chat's name is still its name.
    await run(app.db, "update sources set uri = ?, meta = ?, origin_key = ? where id = ?", uri, JSON.stringify(past.meta), originKeyOf({ kind: "chat", uri }), s.id);
    await run(app.db, `insert into sources(id, space_id, kind, uri, title, mime, hash, text, meta, captured_at, updated_at, origin_key,
        attention, attention_by, attention_at, attention_reason, node_level, node_level_by, visibility, chat_cut) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      live, s.space_id, "chat", s.uri, s.title, s.mime, sha256(""), "", JSON.stringify(liveMeta), s.captured_at, at, s.origin_key,
      s.attention, s.attention_by, s.attention_at, s.attention_reason ?? "", s.node_level, s.node_level_by, s.visibility, s.chat_cut);
    // Where captures of this address land, and how it was filed, carry over to the new live source.
    await run(app.db, "update source_locations set uri = ? where source_id = ? and uri = ?", uri, s.id, s.uri);
    await run(app.db, `insert into source_locations(origin_space, uri, source_id) select l.origin_space, ?, ? from source_locations l where l.source_id = ? and l.uri = ?
      and not exists (select 1 from source_locations x where x.origin_space = l.origin_space and x.uri = ?)`, s.uri, live, s.id, uri, s.uri);
    await run(app.db, `insert into source_routes(source_id, origin_space, mode, reason, rule_id, decision_hash, pending, ingest, verdict, suggested)
      select ?, origin_space, mode, reason, rule_id, decision_hash, pending, ingest, verdict, suggested from source_routes where source_id = ?`, live, s.id);
    await run(app.db, "insert into source_viewers(source_id, user_id, evidence, at) select ?, user_id, evidence, at from source_viewers where source_id = ?", live, s.id);
    await run(app.db, "insert into source_access(source_id, user_id, allowed, checked_at) select ?, user_id, allowed, checked_at from source_access where source_id = ?", live, s.id);
    // Items that follow this chat by its source follow the new live one too (the old one keeps its lines).
    await run(app.db, `insert into item_materials(item_id, kind, ref, label, meta, added_by, created_at)
      select m.item_id, m.kind, ?, m.label, '{}', m.added_by, ? from item_materials m where m.kind = 'source' and m.ref = ?
        and not exists (select 1 from item_materials x where x.item_id = m.item_id and x.kind = 'source' and x.ref = ?)`, live, at, s.id, live);
  });
  await app.emit({ type: "changed", entity: "source", id: s.id, spaceId: s.space_id });
  await app.emit({ type: "changed", entity: "source", id: live, spaceId: s.space_id });
  console.log(`[omem] 群聊材料 ${s.title}（${s.id}）放进历史档 ${uri}（行号不变），之后的消息记到新材料 ${live}`);
  return { archived: s.id, live, uri };
}
