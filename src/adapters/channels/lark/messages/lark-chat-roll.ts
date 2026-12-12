import type { App } from "../../../../core/app.ts";
import { one, run, tx } from "../../../../core/db.ts";
import { json, newId, now, sha256 } from "../../../../core/util.ts";
import { originKeyOf, sourceLineCount } from "../../../../context/sources/store.ts";
import { readProcess } from "../../../../context/search/read-process.ts";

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
  /** One this long that spans months is put aside by the startup pass even within the current month. */
  capLines: 20_000,
};

const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);
const LIVE_URI = /^lark:(oc_[\w-]+)$/;

/** The month of the last (`desc`) or first (`asc`) line of a source that has a structured message, or null. */
function lineMonth(app: App, sourceId: string, dir: "asc" | "desc"): string | null {
  const r = dir === "desc"
    ? one<{ create_ms: number }>(app.db, "select create_ms from lark_messages where source_id = ? and line is not null order by line desc limit 1", sourceId)
      ?? one<{ create_ms: number }>(app.db, "select m.create_ms from lark_message_lines l join lark_messages m on m.message_id = l.message_id where l.source_id = ? order by l.line desc limit 1", sourceId)
    : one<{ create_ms: number }>(app.db, "select create_ms from lark_messages where source_id = ? and line is not null order by line limit 1", sourceId)
      ?? one<{ create_ms: number }>(app.db, "select m.create_ms from lark_message_lines l join lark_messages m on m.message_id = l.message_id where l.source_id = ? order by l.line limit 1", sourceId);
  return r && Number.isFinite(r.create_ms) ? monthOf(r.create_ms) : null;
}

/** The newest month a live chat source has (kept in `meta.lastMonth` by persistChatMessages, else read from its lines). */
export function liveLastMonth(app: App, source: { id: string; meta: Record<string, unknown> }): string | null {
  const m = source.meta.lastMonth;
  return typeof m === "string" && /^\d{4}-\d{2}$/.test(m) ? m : lineMonth(app, source.id, "desc");
}

/**
 * Whether a batch about to be written to this live chat source should start a new one: some message
 * not stored yet is of a later month than the source's newest, and the source is long. Returns the
 * newest month the source has (the messages up to it still go there), or null.
 */
export function rollDue(app: App, source: { id: string; uri: string; meta: Record<string, unknown> }, messages: { message_id: string; create_time: string }[]): string | null {
  if (!LIVE_URI.test(source.uri)) return null;
  const last = liveLastMonth(app, source);
  if (!last) return null;
  const later = messages.some((m) => {
    const ms = /^\d+$/.test(m.create_time) ? Number(m.create_time) : Date.parse(m.create_time);
    return Number.isFinite(ms) && monthOf(ms) > last && !one(app.db, "select 1 from lark_messages where message_id = ?", m.message_id);
  });
  return later && sourceLineCount(app, source.id) >= CHAT_ROLL.lines ? last : null;
}

/**
 * Put a live chat source aside as history and start an empty live one in its place (see above).
 * Returns both ids, or null when it is not a live chat source or its months are unknown.
 */
export function rollChatSource(app: App, sourceId: string): { archived: string; live: string; uri: string } | null {
  type Row = { id: string; space_id: string; kind: string; uri: string; title: string; mime: string | null; meta: string; captured_at: string; deleted_at: string | null;
    attention: string | null; attention_by: string | null; attention_at: string | null; attention_reason: string | null; node_level: string | null; node_level_by: string | null; visibility: string; origin_key: string | null };
  const s = one<Row>(app.db, `select id, space_id, kind, uri, title, mime, meta, captured_at, deleted_at, attention, attention_by, attention_at, attention_reason,
    node_level, node_level_by, visibility, origin_key from sources where id = ?`, sourceId);
  const chat = s && LIVE_URI.exec(s.uri)?.[1];
  if (!s || !chat || s.kind !== "chat" || s.deleted_at) return null;
  const meta = json<Record<string, unknown>>(s.meta, {});
  const last = liveLastMonth(app, { id: s.id, meta });
  if (!last) return null;
  const first = lineMonth(app, s.id, "asc");
  let uri = `lark:${chat}@${last}`;
  for (let n = 2; one(app.db, "select 1 from sources where space_id = ? and uri = ?", s.space_id, uri); n++) uri = `lark:${chat}@${last}~${n}`;
  // The new live source starts with nothing read and no month; the old one is labelled by its months.
  const liveMeta = { ...meta };
  for (const k of ["lastMonth", "appendedFrom", "history", "month", "fromMonth", "rolledAt"]) delete liveMeta[k];
  const archivedMeta: Record<string, unknown> = { ...meta, history: true, month: last, rolledAt: now() };
  delete archivedMeta.lastMonth;
  if (first && first < last) archivedMeta.fromMonth = first;
  const live = newId("s");
  const at = now();
  tx(app.db, () => {
    // Title, text and chunks stay: the lines are where they were, and the chat's name is still its name.
    run(app.db, "update sources set uri = ?, meta = ?, origin_key = ? where id = ?", uri, JSON.stringify(archivedMeta), originKeyOf({ kind: "chat", uri }), s.id);
    run(app.db, `insert into sources(id, space_id, kind, uri, title, mime, hash, text, meta, captured_at, updated_at, origin_key,
        attention, attention_by, attention_at, attention_reason, node_level, node_level_by, visibility) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      live, s.space_id, "chat", s.uri, s.title, s.mime, sha256(""), "", JSON.stringify(liveMeta), s.captured_at, at, s.origin_key,
      s.attention, s.attention_by, s.attention_at, s.attention_reason ?? "", s.node_level, s.node_level_by, s.visibility);
    // Where captures of this address land, and how it was filed, carry over to the new live source.
    run(app.db, "update source_locations set uri = ? where source_id = ? and uri = ?", uri, s.id, s.uri);
    run(app.db, `insert into source_locations(origin_space, uri, source_id) select l.origin_space, ?, ? from source_locations l where l.source_id = ? and l.uri = ?
      and not exists (select 1 from source_locations x where x.origin_space = l.origin_space and x.uri = ?)`, s.uri, live, s.id, uri, s.uri);
    run(app.db, `insert into source_routes(source_id, origin_space, mode, reason, rule_id, decision_hash, pending, ingest, verdict, suggested)
      select ?, origin_space, mode, reason, rule_id, decision_hash, pending, ingest, verdict, suggested from source_routes where source_id = ?`, live, s.id);
    run(app.db, "insert into source_viewers(source_id, user_id, evidence, at) select ?, user_id, evidence, at from source_viewers where source_id = ?", live, s.id);
    run(app.db, "insert into source_access(source_id, user_id, allowed, checked_at) select ?, user_id, allowed, checked_at from source_access where source_id = ?", live, s.id);
    // Items that follow this chat by its source follow the new live one too (the old one keeps its lines).
    run(app.db, `insert into item_materials(item_id, kind, ref, label, meta, added_by, created_at)
      select m.item_id, m.kind, ?, m.label, '{}', m.added_by, ? from item_materials m where m.kind = 'source' and m.ref = ?
        and not exists (select 1 from item_materials x where x.item_id = m.item_id and x.kind = 'source' and x.ref = ?)`, live, at, s.id, live);
  });
  app.emit({ type: "changed", entity: "source", id: s.id, spaceId: s.space_id });
  app.emit({ type: "changed", entity: "source", id: live, spaceId: s.space_id });
  console.log(`[omem] 群聊材料 ${s.title}（${s.id}）放进历史档 ${uri}（行号不变），之后的消息记到新材料 ${live}`);
  return { archived: s.id, live, uri };
}

// ---- existing large chats ------------------------------------------------------------------

const PROGRESS = "chat_roll_migration";
type Progress = { done?: string; skipped: string[] };
const progress = (app: App): Progress => json<Progress>(one<{ value: string }>(app.db, "select value from kv where key = ?", PROGRESS)?.value, { skipped: [] });
const saveProgress = (app: App, p: Progress) => tx(app.db, () => {
  run(app.db, "delete from kv where key = ?", PROGRESS);
  run(app.db, "insert into kv(key, value) values(?, ?)", PROGRESS, JSON.stringify(p));
});

/**
 * Live chat sources to put aside now: long ones whose newest month is over, and very long ones that
 * span months. Line counts read every live chat's text, so they are counted in the read-only process.
 */
export async function rollCandidates(app: App, month = monthOf(Date.now())): Promise<string[]> {
  const rows = await readProcess(app).request<{ id: string; n: number }[]>({ op: "sql", params: ["\n", CHAT_ROLL.lines], sql:
    `select id, n from (select id, length(text) - length(replace(text, ?, '')) + 1 n from sources
      where kind = 'chat' and deleted_at is null and uri like 'lark:oc\\_%' escape '\\' and uri not like '%@%' and uri not like '%/%') c
      where n >= ? order by id` });
  const skipped = new Set(progress(app).skipped);
  return rows.filter((r) => {
    if (skipped.has(r.id)) return false;
    const s = one<{ meta: string }>(app.db, "select meta from sources where id = ?", r.id);
    if (!s) return false;
    const last = liveLastMonth(app, { id: r.id, meta: json(s.meta, {}) });
    if (!last) return false;
    if (last < month) return true;
    const first = lineMonth(app, r.id, "asc");
    return r.n >= CHAT_ROLL.capLines && !!first && first < last;
  }).map((r) => r.id);
}

/**
 * One pass over existing chats, a few at a time with the event loop free in between (a roll is a
 * handful of row writes, but finding the months reads indexes per chat). Resumable: a chat put aside
 * is no longer a candidate, and one that could not be is remembered and left. Returns how many rolled.
 */
export async function runChatRollMigration(app: App, opts: { batch?: number; pauseMs?: number; month?: string } = {}): Promise<number> {
  const p = progress(app);
  if (p.done) return 0;
  const ids = await rollCandidates(app, opts.month);
  let rolled = 0;
  for (let i = 0; i < ids.length; i += opts.batch ?? 3) {
    for (const id of ids.slice(i, i + (opts.batch ?? 3))) {
      try {
        if (rollChatSource(app, id)) rolled++;
        else p.skipped.push(id);
      } catch (e) {
        console.warn(`[omem] 把群聊材料 ${id} 留作历史失败：${(e as Error).message}`);
        p.skipped.push(id);
      }
    }
    saveProgress(app, { skipped: p.skipped.slice(-500) });
    await new Promise((r) => setTimeout(r, opts.pauseMs ?? 2000));
  }
  // New chats grow past the threshold later; persistChatMessages rolls those at the next month.
  saveProgress(app, { done: now(), skipped: p.skipped.slice(-500) });
  return rolled;
}

/** Started a few minutes after startup (main.ts), once; a pass cut short by a restart starts over from what is left. */
export function startChatRollMigration(app: App, delayMs = 5 * 60_000) {
  if (progress(app).done) return;
  setTimeout(() => {
    runChatRollMigration(app).then(
      (n) => { if (n) console.log(`[omem] 已把 ${n} 个大群聊材料留作历史，之后的消息记到新的材料里`); },
      (e) => console.warn("[omem] 拆分大群聊材料失败：", (e as Error).message),
    );
  }, delayMs).unref();
}
