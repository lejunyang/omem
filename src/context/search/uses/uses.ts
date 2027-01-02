import type { App } from "../../../core/app.ts";
import { all, one, run, tx, withinTx } from "../../../core/db.ts";
import { json, now } from "../../../core/util.ts";
import { runDataSince } from "../../../kernel/base/retention.ts";
import { searchRows } from "../read-process.ts";
import { registerRowKind } from "../rows/kinds.ts";
import { nearRows } from "../rows/near.ts";
import { indexItems } from "../rows/store.ts";
import { nearPassages } from "../vectors/near-passages.ts";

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

// An item is a turn and has a row for each thing it searched with, so that a turn counts once, by the one nearest the question.
// In no space: a question may be about any, and a provider kept to some of them is given none.
registerRowKind({
  kind: "uses",
  label: "以往用过",
  versions: "select run_id id, '1' version from search_uses",
  items: async (app, ids) => {
    const turns = new Map<string, { at: string; texts: string[] }>();
    for (const r of await all<{ run_id: string; at: string; text: string }>(app.db, "select run_id, at, text from search_uses where run_id in (select value from json_each(?)) order by id", JSON.stringify(ids))) {
      const turn = turns.get(r.run_id) ?? { at: r.at, texts: [] };
      turn.texts.push(r.text);
      turns.set(r.run_id, turn);
    }
    return [...turns].map(([id, { at, texts }]) => ({ id, kind: "uses", spaceId: "", at, title: "", rows: texts.map((text) => ({ part: "used" as const, text })) }));
  },
});

/** One turn's searches, once it is over. A turn that cited and opened nothing says nothing. */
export async function recordUses(app: App, use: SearchUse) {
  const cited = [...new Set(use.cited)].slice(0, PER_TURN);
  const opened = [...new Set(use.opened)].filter((id) => !cited.includes(id)).slice(0, PER_TURN);
  if (!cited.length && !opened.length) return;
  await withinTx(app.db, async () => {
    const at = now(), had = new Set((await all<{ text: string }>(app.db, "select text from search_uses where run_id = ?", use.runId)).map((r) => r.text));
    for (const text of new Set(use.texts.map((t) => t.trim().slice(0, 500)).filter(Boolean)))
      if (!had.has(text)) await run(app.db, "insert into search_uses(run_id, user_id, conversation_id, origin, at, text, cited, opened) values(?,?,?,?,?,?,?,?)",
        use.runId, use.userId, use.conversationId, use.origin ?? null, at, text, JSON.stringify(cited), JSON.stringify(opened));
    await indexItems(app, "uses", [use.runId]);
  });
}
/** After the words of these were changed where they are kept. */
export const reindexUses = async (app: App, ids: readonly number[]) =>
  indexItems(app, "uses", (await all<{ run_id: string }>(app.db, "select distinct run_id from search_uses where id in (select value from json_each(?))", JSON.stringify(ids))).map((r) => r.run_id));

/** The experience arm only compares a reader's own identified turns. No text or answers are read here. */
export const hasExperience = async (app: App, reader: string, at: string) => !!await one(app.db,
  `select 1 from search_uses u where user_id = ? and at < ? and conversation_id is not null and conversation_id != ''
    and exists (select 1 from search_rows r where r.kind = 'uses' and r.item = u.run_id and r.embedding is not null) limit 1`, reader, at);

export type UseOptions = {
  limit: number; spaces?: readonly string[];
  /** This conversation's own turns are left out: what they used is in it already. */
  conversationId?: string | null;
  /** Only what came from this place, this near at least. */
  from?: { origin: string; near: number };
  /** Evaluation: as it stood then, and only other conversations of this reader. */
  past?: { at: string; reader: string };
};

/** Materials used before, each by the passage of it nearest the question now, the most used first. */
export async function useMatches(app: App, q: Float32Array, o: UseOptions): Promise<number[]> {
  const { from, past } = o, at = past?.at ?? now(), most: string[] = [], params: string[] = [];
  const keep = (sql: string, ...values: string[]) => { most.push(sql); params.push(...values); };
  if (past) keep("user_id = ? and at < ? and conversation_id is not null and conversation_id != ''", past.reader, past.at);
  if (o.conversationId) keep("conversation_id is not ?", o.conversationId);
  // One place's turns are few and looked up; the others let nearly all through, so only the nearest are asked about.
  const [near] = await nearRows(app, q, {
    lanes: [{ kinds: ["uses"], parts: ["used"], limit: NEIGHBOURS }], floor: from?.near ?? NEAR,
    among: from && { sql: "select run_id from search_uses where origin = ?", params: [from.origin] },
    keep: most.length ? { sql: `select run_id id from search_uses where run_id in (select value from json_each(?)) and ${most.join(" and ")}`, params } : undefined,
  });
  // Nothing much like it was asked before: what the less alike ones used would be a guess.
  if (!near.length || (!from && near[0].score < NEAREST)) return [];
  const used = new Map((await searchRows<{ run_id: string; text: string; at: string; cited: string; opened: string }>(app, "uses.turns",
    "select run_id, text, at, cited, opened from search_uses where run_id in (select value from json_each(?)) and at < ?", JSON.stringify(near.map((n) => n.item)), at)).map((u) => [`${u.run_id} ${u.text}`, u]));
  const weights = new Map<string, number>();
  for (const n of near) {
    const u = used.get(`${n.item} ${n.text}`);
    if (!u) continue;
    const age = (Date.parse(at) - Date.parse(u.at)) / 86400_000;
    const w = Math.max(0.05, n.score - 0.3) ** 4 * 0.5 ** (age / HALF_LIFE_DAYS);
    const cited = json<string[]>(u.cited, []);
    for (const id of cited) weights.set(id, (weights.get(id) ?? 0) + w);
    for (const id of json<string[]>(u.opened, [])) if (!cited.includes(id)) weights.set(id, (weights.get(id) ?? 0) + w * OPENED);
  }
  const ranked = [...weights].sort((a, b) => b[1] - a[1]).map(([id]) => id);
  const open = new Set((await searchRows<{ id: string }>(app, "uses.sources", `select id from sources where id in (select value from json_each(?)) and deleted_at is null${o.spaces ? " and space_id in (select value from json_each(?))" : ""}`,
    JSON.stringify(ranked), ...(o.spaces ? [JSON.stringify(o.spaces)] : []))).map((r) => r.id));
  const sources = ranked.filter((id) => open.has(id)).slice(0, o.limit);
  const passages = new Map((await nearPassages(app, q, sources)).map((p) => [p.sourceId, p.chunkId]));
  return sources.flatMap((id) => passages.get(id) ?? []);
}

/** Materials a conversation's earlier turns cited or opened. */
export const usedIn = async (app: App, conversationId: string) =>
  new Set((await all<{ cited: string; opened: string }>(app.db, "select cited, opened from search_uses where conversation_id = ?", conversationId))
    .flatMap((r) => [...json<string[]>(r.cited, []), ...json<string[]>(r.opened, [])]));

/** Kept as long as the searches themselves (kernel/base/retention.ts). */
export async function pruneUses(app: App, at = Date.now()): Promise<number> {
  const old = await all<{ id: number; run_id: string }>(app.db, "select id, run_id from search_uses where at < ? order by at limit 2000", runDataSince(at));
  if (old.length) await tx(app.db, async () => {
    await run(app.db, "delete from search_uses where id in (select value from json_each(?))", JSON.stringify(old.map((u) => u.id)));
    await indexItems(app, "uses", old.map((u) => u.run_id));
  });
  return old.length;
}
