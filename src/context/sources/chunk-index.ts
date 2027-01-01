import type { App } from "../../core/app.ts";
import { all, dbTurn, one, run, stmt, tx } from "../../core/db.ts";
import { seqEach } from "../../core/seq.ts";
import { json } from "../../core/util.ts";
import { sourceDisplaySchema } from "../../kernel/modules/plugins/catalog/formats.ts";
import { textIndex, type TextRecord } from "../search/text-index.ts";
import { terms } from "../search/tokenize.ts";
import { vectorIndex } from "../search/vectors/vectors.ts";
import { CHAT_CUT, chunkSource, cutChat, type Chunk, type LineRange } from "./chunk.ts";

/**
 * The stored segments of a source (`chunks` and their full-text entries), and how a chat's follow its text: what did
 * not change keeps its row, with the vector made for it. All but what the background does (`planRecut`, `recutSome`)
 * runs inside the caller's transaction.
 */
export type Indexed = { id: string; spaceId: string; kind: string; uri: string; title: string };

/** What storing a source whole makes of it. */
export function chunksOf(s: Omit<Indexed, "id" | "spaceId"> & { text: string; meta?: Record<string, unknown> }) {
  const display = s.meta?.parser && s.meta.display ? sourceDisplaySchema.safeParse(s.meta.display).data : undefined;
  return chunkSource(s.kind, s.uri, s.title, s.text, display);
}

type Words = Pick<TextRecord, "titleTerms" | "bodyTerms">;
const wordsOf = (s: Indexed, c: Chunk): Words => ({ titleTerms: terms(`${s.title} ${c.title} ${c.path} ${s.uri}`), bodyTerms: terms(c.text) });

/** `ord`: in place of the ones it had before, in a chat whose segments are still numbered one by one. */
export async function addChunks(app: App, s: Indexed, chunks: readonly Chunk[], ord?: number, words: readonly Words[] = chunks.map((c) => wordsOf(s, c))): Promise<number[]> {
  const add = stmt(app.db, "insert into chunks(source_id,space_id,ord,kind,title,path,line_start,line_end,text,at) values(?,?,?,?,?,?,?,?,?,?)");
  const ids: number[] = [];
  await seqEach(chunks, async (c, i) => {
    // `ord` only says what comes first, by id where it is the same. A chat's segments are replaced in the middle: by line, none of the others moves.
    const r = await add.run(s.id, s.spaceId, ord ?? (s.kind === "chat" ? c.lineStart : i), c.kind, c.title, c.path, c.lineStart, c.lineEnd, c.text, c.at ?? null);
    ids.push(Number(r.lastInsertRowid));
  });
  await (await textIndex(app)).put("chunk", ids.map((id, i) => ({ id: String(id), spaceId: s.spaceId, ...words[i] })));
  return ids;
}

async function forget(app: App, ids: number[]) {
  vectorIndex().forget(ids);
  await (await textIndex(app)).remove("chunk", ids.map(String));
}
export async function clearChunks(app: App, sourceId: string) {
  await forget(app, (await all<{ id: number }>(app.db, "select id from chunks where source_id = ?", sourceId)).map((r) => r.id));
  await run(app.db, "delete from chunks where source_id = ?", sourceId);
}
async function dropChunks(app: App, rows: readonly Stored[]) {
  if (!rows.length) return;
  await forget(app, rows.map((r) => r.id));
  const drop = stmt(app.db, "delete from chunks where id = ?");
  for (const r of rows) await drop.run(r.id);
}

type Stored = { id: number; ord: number; space_id: string; kind: string; title: string; line_start: number; line_end: number; at: string | null };
const storedOf = (app: App, id: string) => all<Stored>(app.db, "select id, ord, space_id, kind, title, line_start, line_end, at from chunks where source_id = ? order by line_start, id", id);
const lastTwo = async (app: App, id: string) => (await all<Stored>(app.db, "select id, ord, space_id, kind, title, line_start, line_end, at from chunks where source_id = ? order by ord desc, id desc limit 2", id)).reverse();

/** What stays of the stored segments and what does not, and what of `wanted` is not stored yet. The same segment: on the same lines, and word for word. */
async function compare(app: App, id: string, stored: readonly Stored[], wanted: readonly Chunk[]) {
  const on = (from: number, to: number) => `${from}-${to}`, at = new Map<string, Chunk[]>();
  for (const c of wanted) at.set(on(c.lineStart, c.lineEnd), [...at.get(on(c.lineStart, c.lineEnd)) ?? [], c]);
  const near = stored.filter((r) => at.has(on(r.line_start, r.line_end)));
  // By their place in the chat, which is what the index has.
  const [first, last] = near.reduce(([a, b], r) => [Math.min(a, r.ord), Math.max(b, r.ord)], [Infinity, -Infinity]);
  const said = new Map((near.length ? await all<{ id: number; text: string }>(app.db, "select id, text from chunks where source_id = ? and ord between ? and ?", id, first, last) : []).map((r) => [r.id, r.text]));
  const missing = new Set(wanted), kept = new Map<Stored, Chunk>();
  for (const r of near) {
    const same = at.get(on(r.line_start, r.line_end))!.find((c) => missing.has(c) && c.title === r.title && c.text === said.get(r.id));
    if (same) { missing.delete(same); kept.set(r, same); }
  }
  return { kept, stale: stored.filter((r) => !kept.has(r)), missing: [...missing] };
}

/**
 * Follow a chat from `before` to `text`: the segments with a changed line in them are cut again, and the last one when
 * lines came after it. That holds for one of an earlier cut too: what is not touched stays as it was cut, until the
 * background gets to it. False (nothing done) when lines were taken out, or what is stored is not of `before`: the
 * caller rebuilds it whole.
 */
export async function patchChat(app: App, s: Indexed, before: string, text: string): Promise<boolean> {
  const old = before.split("\n"), lines = text.split("\n");
  if (lines.length < old.length) return false;
  // changed[k]: how many of the first k lines differ.
  const changed = new Int32Array(old.length + 1);
  for (let k = 0; k < old.length; k++) changed[k + 1] = changed[k] + (old[k] === lines[k] ? 0 : 1);
  const edited = changed[old.length] > 0;
  // For new lines the last two do: a busy chat has thousands of segments, and a line comes every minute.
  const rows = await (edited ? storedOf : lastTwo)(app, s.id), last = rows.at(-1);
  if (!last || last.line_end > old.length || rows.some((r) => r.space_id !== s.spaceId || r.kind !== "message" || r.title !== s.title)) return false;
  // Lines that no segment holds are blank. Words on one of them now: only after the last can they go on from what is there.
  if (old.slice(last.line_end).some((l) => l.trim())) return false;
  let held = 0;
  if (edited) for (const r of rows) {
    if (changed[Math.max(held, r.line_start - 1)] > changed[held]) return false;
    held = Math.max(held, r.line_end);
  }
  const grew = lines.length > old.length || changed[old.length] > changed[last.line_end];
  // Two on one line are pieces of one message: nothing is added to them.
  const open = grew && rows.at(-2)?.line_start !== last.line_start;
  const again: { rows: Stored[]; after: LineRange | null; to: number; ord?: number }[] = [];
  const range = (r: Stored): LineRange => [r.line_start, r.line_end], ordOf = (r: Stored) => (r.ord === r.line_start ? undefined : r.ord);
  rows.forEach((r, i) => {
    const at = again.at(-1), part = at && at.rows.at(-1) === rows[i - 1] ? at : null;
    // In a chat half cut again a segment of the earlier cut may still lie over some of the present one.
    const under = !!part && r.line_end <= part.to;
    if (changed[r.line_end] === changed[r.line_start - 1] && !under && !(open && r === last)) return;
    if (part) { part.rows.push(r); part.to = Math.max(part.to, r.line_end); }
    else again.push({ rows: [r], after: i ? range(rows[i - 1]) : null, to: r.line_end, ord: ordOf(r) });
  });
  if (grew) {
    if (again.at(-1)?.rows.at(-1) !== last) again.push({ rows: [], after: range(last), to: 0, ord: ordOf(last) });
    again.at(-1)!.to = lines.length;
  }
  for (const part of again) {
    const { stale, missing } = await compare(app, s.id, part.rows, cutChat(lines, s.title, part.after, part.to));
    await dropChunks(app, stale);
    await addChunks(app, s, missing, part.ord);
  }
  return true;
}

// Chats of an earlier cut are those with a lower `chat_cut` than CHAT_CUT, so far only 0. They are told by the index
// `sources_chat_cut`, which has all it takes: the same columns of the row itself are stored behind the whole text.
export const chatsToRecut = async (app: App) => (await one<{ n: number }>(app.db, "select count(*) n from sources where kind = 'chat' and deleted_at is null and chat_cut = 0"))!.n;
/** The one with the latest message, of those not in `except`. */
export const nextToRecut = async (app: App, except: ReadonlySet<string> = new Set()) =>
  (await all<{ id: string }>(app.db, "select id from sources where kind = 'chat' and deleted_at is null and chat_cut = 0 order by updated_at desc limit ?", except.size + 1)).find((r) => !except.has(r.id))?.id;

/** What is left to do of a chat, as it was when it was read. */
export type Recut = { chat: Indexed; hash: string; updatedAt: string; kept: Map<Stored, Chunk>; stale: Stored[]; missing: Chunk[] };
/** Told from what is there, so that a restart loses nothing. Null: there is nothing to do. */
export async function planRecut(app: App, id: string): Promise<Recut | null> {
  const r = await one<{ space_id: string; uri: string; title: string; hash: string; text: string; meta: string; updated_at: string }>(app.db, "select space_id, uri, title, hash, text, meta, updated_at from sources where id = ? and kind = 'chat' and deleted_at is null and chat_cut = 0", id);
  if (!r) return null;
  const chat = { id, spaceId: r.space_id, kind: "chat", uri: r.uri, title: r.title };
  const { chunks } = chunksOf({ ...chat, text: r.text, meta: json(r.meta, {}) });
  return { chat, hash: r.hash, updatedAt: r.updated_at, ...await compare(app, id, await storedOf(app, id), chunks) };
}

/**
 * The latest `most` of the segments that are missing, for the earlier ones on their lines: every line is in a segment
 * all along. Their ids, and whether that was all; null when the chat is no longer as it was read.
 */
export async function recutSome(app: App, plan: Recut, most: number): Promise<{ added: number[]; done: boolean } | null> {
  const { chat, missing } = plan;
  let first = Math.max(0, missing.length - most);
  while (first && missing[first - 1].lineStart === missing[first].lineStart) first--;
  // The words of a segment are worked out before others have to wait for the writing.
  const now = missing.slice(first), words = now.map((c) => wordsOf(chat, c)), from = first ? now[0].lineStart : 0;
  const gone = plan.stale.filter((r) => r.line_start >= from), stay = [...plan.kept].filter(([r]) => r.line_start >= from);
  const added = await dbTurn(() => tx(app.db, async () => {
    if (!await one(app.db, `select 1 from sources where id = ? and hash = ? and space_id = ? and uri = ? and title = ?
      and exists (select 1 from sources indexed by sources_chat_cut where kind = 'chat' and deleted_at is null and chat_cut = 0 and updated_at = ? and id = ?)`, chat.id, plan.hash, chat.spaceId, chat.uri, chat.title, plan.updatedAt, chat.id)) return null;
    await dropChunks(app, gone);
    const ids = await addChunks(app, chat, now, undefined, words);
    // What stays as it is gets what it did not have.
    for (const [r, c] of stay) if (r.ord !== c.lineStart || (c.at && !r.at)) await run(app.db, "update chunks set ord = ?, at = ? where id = ?", c.lineStart, c.at ?? null, r.id);
    if (!first) await run(app.db, "update sources set chat_cut = ? where id = ?", CHAT_CUT, chat.id);
    return ids;
  }));
  if (!added) return null;
  missing.length = first;
  plan.stale = plan.stale.filter((r) => r.line_start < from);
  for (const [r] of stay) plan.kept.delete(r);
  return { added, done: !first };
}
