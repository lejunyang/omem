import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, type Db, iterate, one, run } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import { type ClassRule, matchesClassRule } from "../../../kernel/modules/context-classes.ts";
import { readProcess } from "../read-process.ts";
import { terms } from "../tokenize.ts";
import { type Encode, type Refused, storeBatch } from "./encode-refused.ts";
import { pack, storedScore } from "./vector-codec.ts";

/**
 * Materials by what was noted when they were read (docs/v2/context/recall.md). The lines of a chat seldom hold the
 * words a question is put in; the one sentence written about them (整理结果, sources/findings.ts) does. The question
 * is compared with those sentences, and what comes back is the passage with the lines one cites.
 */
const DAYS = 90;
/** Less alike than this says nothing. */
const NEAR = 0.45;
const CURRENT = "superseded_at is null and retracted = 0";
/** A sentence as it is shown, ahead of the lines themselves, with the day they were read. */
export const NOTED = "整理结果（";
const since = (at = Date.now()) => new Date(at - DAYS * 86_400_000).toISOString();
/** A provider kept to some spaces is given those of their materials only. */
const inSpaces = (spaces?: readonly string[]) => (spaces ? ` and exists(select 1 from sources s where s.id = source_findings.source_id and s.space_id in (${spaces.map(() => "?").join(",") || "null"}))` : "");

const waiting = (spaces?: readonly string[]) => `from source_findings where embedding is null and ${CURRENT} and created_at >= ?${inSpaces(spaces)}`;
export const pendingFindings = async (app: App, spaces?: readonly string[]) => (await one<{ n: number }>(app.db, `select count(*) n ${waiting(spaces)}`, since(), ...(spaces ?? [])))!.n;
export const embeddedFindings = async (app: App, spaces?: readonly string[]) =>
  (await one<{ n: number }>(app.db, `select count(*) n from source_findings where embedding is not null and ${CURRENT}${inSpaces(spaces)}`, ...(spaces ?? [])))!.n;
export const anyFindings = async (app: App) => !!await one(app.db, `select 1 from source_findings where embedding is not null and ${CURRENT} limit 1`);

/** The newest `limit` without a vector (embeddings.ts `embedPendingFindings`); once none is left, those too old to be looked at give theirs back. */
export async function embedFindings(app: App, spaces: readonly string[] | undefined, limit: number, refused: Refused, encode: Encode): Promise<number> {
  const left = await all<{ id: string; topic: string | null; summary: string }>(app.db, `select id, topic, summary ${waiting(spaces)} order by created_at desc limit ?`, since(), ...(spaces ?? []), limit + refused.size);
  if (!left.length) {
    await run(app.db, `update source_findings set embedding = null where id in (select id from source_findings where embedding is not null and ${CURRENT} and created_at < ? limit 500)`, since());
    return 0;
  }
  const said = (r: { topic: string | null; summary: string }) => (r.topic ? `${r.topic}\n${r.summary}` : r.summary);
  const rows = refused.pick(left, said, limit);
  const vectors = rows.length ? await encode(rows.map(said)) : null;
  if (!vectors) return 0;
  return storeBatch(app, refused, rows, said, vectors, (r, v) => run(app.db, "update source_findings set embedding = ? where id = ? and coalesce(topic, '') = ? and summary = ?", pack(v), r.id, r.topic ?? "", r.summary));
}

export type FindingOptions = {
  limit: number; spaces?: readonly string[];
  /** Only these materials, and these kinds of them; not of a subclass that is off (search/context-off.ts). */
  sourceIds?: readonly string[]; kinds?: readonly string[]; closed?: readonly ClassRule[];
};
/** The passage with the lines it cites. `said`: the sentence, unless it cites another material too: whoever asks may not be allowed to read that one. */
export type FindingHit = { chunkId: number; score: number; said?: string };
type Lines = { from: number; to: number };

/** In the read process. */
export async function scanFindings(db: Db, q: Float32Array, o: FindingOptions): Promise<FindingHit[]> {
  if (o.spaces?.length === 0) return [];
  const only = o.sourceIds && new Set(o.sourceIds), asked = new Map<string, boolean>();
  const covered = async (id: string) => {
    let ok = asked.get(id);
    if (ok === undefined) {
      const s = await one<{ space_id: string; kind: string; uri: string }>(db, "select space_id, kind, uri from sources where id = ? and deleted_at is null", id);
      ok = !!s && (!only || only.has(id)) && (!o.spaces || o.spaces.includes(s.space_id)) && (!o.kinds || o.kinds.includes(s.kind)) && !o.closed?.some((r) => matchesClassRule(r, s));
      asked.set(id, ok);
    }
    return ok;
  };
  // Several say something about the same passage: more are kept than are given back.
  const keep = o.limit * 4, near: { id: string; source: string; score: number }[] = [];
  const cut = () => { near.sort((a, b) => b.score - a.score); near.length = Math.min(near.length, keep); };
  let floor = NEAR;
  for await (const r of iterate<{ id: string; source_id: string; embedding: Uint8Array }>(db, `select id, source_id, embedding from source_findings where embedding is not null and ${CURRENT} and created_at >= ?`, since())) {
    const score = storedScore(q, r.embedding);
    if (score < floor || !await covered(r.source_id)) continue;
    near.push({ id: r.id, source: r.source_id, score });
    if (near.length >= keep * 4) { cut(); floor = near[near.length - 1].score; }
  }
  cut();
  if (!near.length) return [];
  const ids = JSON.stringify(near.map((n) => n.id));
  const rows = new Map((await all<{ id: string; refs: string; summary: string; created_at: string }>(db, "select id, refs, summary, created_at from source_findings where id in (select value from json_each(?))", ids)).map((r) => [r.id, r]));
  // Where the lines are now (sources/links/cite-anchors.ts). Changed since, or gone: the sentence is about what no longer stands there.
  const placed = new Map((await all<{ holder: string; source_id: string; line_start: number; line_end: number; cur_start: number | null; cur_end: number | null; state: string }>(db,
    "select holder, source_id, line_start, line_end, cur_start, cur_end, state from cite_anchors where holder in (select 'sf:' || value from json_each(?))", ids)).map((a) => [`${a.holder.slice(3)} ${a.source_id} ${a.line_start}-${a.line_end}`, a]));
  const passages = new Map<string, { id: number; line_start: number; line_end: number }[]>();
  const holding = async (source: string, at: Lines, said: string) => {
    if (!passages.has(source)) passages.set(source, await all(db, "select id, line_start, line_end from chunks where source_id = ? order by ord, id", source));
    let best: number[] = [], most = 0;
    for (const c of passages.get(source)!) {
      const lines = Math.min(at.to, c.line_end) - Math.max(at.from, c.line_start) + 1;
      if (lines > most) { best = [c.id]; most = lines; } else if (lines > 0 && lines === most) best.push(c.id);
    }
    if (best.length < 2) return best[0];
    // Two that overlap, or the pieces of one long message: the one with the words of the sentence.
    const words = new Set(terms(said));
    const shared = await seqMap(best, async (id) => new Set(terms((await one<{ text: string }>(db, "select text from chunks where id = ?", id))?.text ?? "").filter((t) => words.has(t))).size);
    return best[shared.indexOf(Math.max(...shared))];
  };
  const found = new Map<number, FindingHit>();
  for (const n of near) {
    if (found.size >= o.limit) break;
    const row = rows.get(n.id)!, refs = json<string[]>(row.refs, []).flatMap((r) => { const m = /^src:([\w-]+)#L(\d+)(?:-L?(\d+))?$/.exec(r); return m ? [{ source: m[1], from: Number(m[2]), to: Number(m[3] ?? m[2]) }] : []; });
    const own = refs.find((r) => r.source === n.source);
    if (!own) continue;
    const at = placed.get(`${n.id} ${own.source} ${own.from}-${own.to}`);
    if (at?.state === "changed" || at?.state === "gone") continue;
    const chunkId = await holding(n.source, at?.state === "moved" && at.cur_start && at.cur_end ? { from: at.cur_start, to: at.cur_end } : own, row.summary);
    if (chunkId !== undefined && !found.has(chunkId))
      found.set(chunkId, { chunkId, score: n.score, ...(refs.every((r) => r.source === n.source) ? { said: `${NOTED}${row.created_at.slice(5, 10)}）：${row.summary.replace(/\s+/g, " ").trim()}` } : {}) });
  }
  return [...found.values()];
}

export const findingMatches = (app: App, q: Float32Array, options: FindingOptions) =>
  readProcess(app, "vector").request<FindingHit[]>({ op: "finding-vectors", vector: q, options }, 30_000);
