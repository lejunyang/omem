import { seqFlatMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, type Db, iterate, one, run } from "../../../core/db.ts";
import { json, now } from "../../../core/util.ts";
import { runDataSince } from "../../../kernel/base/retention.ts";
import { readProcess } from "../read-process.ts";
import { type Encode, type Refused, storeBatch } from "../vectors/encode-refused.ts";
import { pack, storedScore } from "../vectors/vector-codec.ts";

/**
 * What earlier questions came to rest on (docs/v2/context/recall.md): the words a turn searched with, and
 * the materials its answer cited or opened on the way. The next question put alike is told of them first,
 * whoever asked then; who may read each of them is settled for the person asking now, like any search result.
 * `origin`: the group, the rule or the item of a flow it came from (kernel/agent/session/about.ts), whose next one
 * opens with what its earlier ones used (opening/opening.ts).
 */
export type SearchUse = { runId: string; userId: string; conversationId: string | null; origin?: string | null; texts: readonly string[]; cited: readonly string[]; opened: readonly string[] };

/** Past questions looked at, how near the furthest may be and the nearest must be, and what one opened material counts next to a cited one. */
const NEIGHBOURS = 16;
const NEAR = 0.5;
const NEAREST = 0.6;
const OPENED = 0.3;
const HALF_LIFE_DAYS = 30;
const PER_TURN = 12;

/** One turn's searches, once it is over. A turn that cited and opened nothing says nothing. */
export async function recordUses(app: App, use: SearchUse) {
  const cited = [...new Set(use.cited)].slice(0, PER_TURN);
  const opened = [...new Set(use.opened)].filter((id) => !cited.includes(id)).slice(0, PER_TURN);
  if (!cited.length && !opened.length) return;
  const at = now(), had = new Set((await all<{ text: string }>(app.db, "select text from search_uses where run_id = ?", use.runId)).map((r) => r.text));
  for (const text of new Set(use.texts.map((t) => t.trim().slice(0, 500)).filter(Boolean)))
    if (!had.has(text)) await run(app.db, "insert into search_uses(run_id, user_id, conversation_id, origin, at, text, cited, opened) values(?,?,?,?,?,?,?,?)",
      use.runId, use.userId, use.conversationId, use.origin ?? null, at, text, JSON.stringify(cited), JSON.stringify(opened));
}

/** The newest `limit` texts without a vector (embeddings.ts `embedPendingUses`). A provider kept to some spaces gets none: a question may be about any. */
export async function embedUses(app: App, spaces: readonly string[] | undefined, limit: number, refused: Refused, encode: Encode): Promise<number> {
  if (spaces) return 0;
  const said = (r: { text: string }) => r.text;
  const rows = refused.pick(await all<{ id: number; text: string }>(app.db, "select id, text from search_uses where embedding is null order by id desc limit ?", limit + refused.size), said, limit);
  const vectors = rows.length ? await encode(rows.map(said)) : null;
  if (!vectors) return 0;
  return storeBatch(app, refused, rows, said, vectors, (r, v) => run(app.db, "update search_uses set embedding = ? where id = ? and text = ?", pack(v), r.id, r.text));
}
export const pendingUses = async (app: App, spaces?: readonly string[]) => (spaces ? 0 : (await one<{ n: number }>(app.db, "select count(*) n from search_uses where embedding is null"))!.n);

export const anyUses = async (app: App) => !!await one(app.db, "select 1 from search_uses where embedding is not null limit 1");

/** The experience arm only compares a reader's own identified turns. No text or answers are read here. */
export const hasExperience = async (app: App, reader: string, at: string) => !!await one(app.db,
  "select 1 from search_uses where user_id = ? and at < ? and conversation_id is not null and conversation_id != '' and embedding is not null limit 1", reader, at);

export type UseOptions = { reader?: string; limit: number; at: string; spaces?: readonly string[]; /** This conversation's own turns are left out: what they used is in it already. */ conversationId?: string | null; /** Only what came from this place, this near at least. */ from?: { origin: string; near: number } };
/** A material used before, by the passage of it nearest the question now. */
export type UseHit = { sourceId: string; chunkId: number; score: number };

/** In the read process. */
export async function scanUses(db: Db, q: Float32Array, opts: UseOptions): Promise<UseHit[]> {
  if (opts.spaces?.length === 0) return [];
  const near: { id: number; run: string; score: number }[] = [], { from } = opts;
  for await (const r of iterate<{ id: number; run_id: string; embedding: Uint8Array }>(db,
    `select id, run_id, embedding from search_uses where ${opts.reader ? "user_id = ? and conversation_id is not null and conversation_id != '' and " : ""}${from ? "origin = ? and " : ""}embedding is not null and at < ? and conversation_id is not ?`, ...(opts.reader ? [opts.reader] : []), ...(from ? [from.origin] : []), opts.at, opts.conversationId ?? "")) {
    const score = storedScore(q, r.embedding);
    if (score >= (from?.near ?? NEAR)) near.push({ id: r.id, run: r.run_id, score });
  }
  near.sort((a, b) => b.score - a.score);
  // Nothing much like it was asked before: what the less alike ones used would be a guess.
  if (!near.length || (!from && near[0].score < NEAREST)) return [];
  // A turn counts once, by the search of it nearest the question.
  const turns = new Map<string, (typeof near)[number]>();
  for (const n of near) {
    if (!turns.has(n.run)) turns.set(n.run, n);
    if (turns.size >= NEIGHBOURS) break;
  }
  const weights = new Map<string, number>();
  const used = new Map((await all<{ id: number; at: string; cited: string; opened: string }>(db, "select id, at, cited, opened from search_uses where id in (select value from json_each(?))",
    JSON.stringify([...turns.values()].map((t) => t.id)))).map((r) => [r.id, r]));
  for (const t of turns.values()) {
    const u = used.get(t.id)!;
    const age = (Date.parse(opts.at) - Date.parse(u.at)) / 86400_000;
    const w = Math.max(0.05, t.score - 0.3) ** 4 * 0.5 ** (age / HALF_LIFE_DAYS);
    const cited = json<string[]>(u.cited, []);
    for (const id of cited) weights.set(id, (weights.get(id) ?? 0) + w);
    for (const id of json<string[]>(u.opened, [])) if (!cited.includes(id)) weights.set(id, (weights.get(id) ?? 0) + w * OPENED);
  }
  const ranked = [...weights].sort((a, b) => b[1] - a[1]);
  const open = new Set((await all<{ id: string; space_id: string }>(db, "select id, space_id from sources where id in (select value from json_each(?)) and deleted_at is null",
    JSON.stringify(ranked.map(([id]) => id)))).filter((r) => !opts.spaces || opts.spaces.includes(r.space_id)).map((r) => r.id));
  return seqFlatMap(ranked.filter(([id]) => open.has(id)).slice(0, opts.limit), async ([sourceId, score]) => {
    let best: { id: number; score: number } | null = null;
    for await (const c of iterate<{ id: number; embedding: Uint8Array | null }>(db, "select id, embedding from chunks where source_id = ? order by ord", sourceId)) {
      const s = storedScore(q, c.embedding);
      if (!best || s > best.score) best = { id: c.id, score: s };
    }
    return best ? [{ sourceId, chunkId: best.id, score }] : [];
  });
}

export const useMatches = (app: App, q: Float32Array, opts: UseOptions) =>
  readProcess(app, "vector").request<UseHit[]>({ op: "search-uses", vector: q, options: opts }, 30_000);

/** Materials a conversation's earlier turns cited or opened. */
export const usedIn = async (app: App, conversationId: string) =>
  new Set((await all<{ cited: string; opened: string }>(app.db, "select cited, opened from search_uses where conversation_id = ?", conversationId))
    .flatMap((r) => [...json<string[]>(r.cited, []), ...json<string[]>(r.opened, [])]));

/** Kept as long as the searches themselves (kernel/base/retention.ts). */
export const pruneUses = async (app: App, at = Date.now()) =>
  Number((await run(app.db, "delete from search_uses where id in (select id from search_uses where at < ? order by at limit 2000)", runDataSince(at))).changes);
