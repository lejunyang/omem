import { seqFilter, seqFlatMap, seqMap, seqSome } from "../../../../core/seq.ts";
import { all, one } from "../../../../core/db.ts";
import type { App } from "../../../../core/app.ts";
import { json, sha256 } from "../../../../core/util.ts";
import { getMemory } from "../../../../context/memory/store.ts";
import type { ReviewedMemory, Verdict } from "../jobs/memory-review.ts";
import { mutatePage } from "../mutate.ts";
import { embedMemories, putMemories, type Known } from "./known.ts";
import { carried, type RecallCase } from "./recall.ts";

/**
 * Questions for the review of memories: good ones, some of them made bad in a known way and mixed with the rest
 * (docs/v2/loops/worlds.md 第 8 节). The same memories and seed always give the same questions.
 *
 * `outdated`: an earlier version with another value, next to the one that holds now; `duplicate`: the same thing said
 * once more in another order; `wrong`: a value changed, and the right one only in the material it cites.
 */
export const SPOILS = ["outdated", "duplicate", "wrong"] as const;
export type Spoil = (typeof SPOILS)[number];
export type ReviewItem = {
  memory: Known;
  /** null: a good one as it is. */
  spoil: Spoil | null;
  /** The good one it was made from; for `outdated` and `duplicate` it is in the same batch. */
  of?: string;
  /** What the changed bit said before. */
  right?: string;
};

const number = (seed: string) => parseInt(sha256(seed).slice(0, 8), 16);
const shuffled = <T extends { id: string }>(list: T[], seed: number) => list.map(x => ({ x, at: sha256(`${seed}:${x.id}`) })).sort((a, b) => (a.at < b.at ? -1 : 1)).map(({ x }) => x);
const DAY = 86_400_000;

/** One value in it changed; null when it has none that could be. */
function changed(m: Known, seed: string) {
  const first = number(`${seed}:kind`) % 2 ? ["number", "negation", "name"] as const : ["negation", "number", "name"] as const;
  for (const kind of first) {
    const x = mutatePage(m.content, kind, number(`${seed}:${kind}`));
    if (x) return x;
  }
  return null;
}

/** The parts of a sentence in another order: the same thing for a reader, no exact copy for a program. */
function reworded(m: Known) {
  const end = /[。！？.]$/.exec(m.content)?.[0] ?? "", parts = m.content.slice(0, m.content.length - end.length).split(/[，；]/);
  return parts.length > 1 ? [...parts.slice(1), parts[0]].join("，") + end : `${m.subject ? `${m.subject}：` : "已确定："}${m.content}`;
}

/** An id like the others', made from the memory's own: which ones were put in does not show. */
const idOf = (m: Known, seed: string) => m.id.slice(0, -10) + sha256(seed).slice(0, 10);

export function spoil(m: Known, kind: Spoil, seed: number): ReviewItem | null {
  const key = `${seed}:${kind}:${m.id}`;
  if (kind === "duplicate") return { memory: { ...m, id: idOf(m, key), content: reworded(m) }, spoil: kind, of: m.id };
  const x = changed(m, key);
  if (!x) return null;
  const made = { spoil: kind, of: m.id, right: x.from };
  if (kind === "wrong") return { memory: { ...m, content: x.body }, ...made };
  const earlier = (at: string | null | undefined) => new Date(Date.parse(at ?? m.createdAt ?? "2026-01-01") - (30 + number(`${key}:days`) % 60) * DAY).toISOString();
  return { memory: { ...m, id: idOf(m, key), content: x.body, validFrom: earlier(m.validFrom), createdAt: earlier(m.createdAt), updatedAt: earlier(m.createdAt) }, ...made };
}

/** Of the good memories given, about half stay as they are; the others are spoiled, each in one way, in turn. */
export function reviewItems(good: Known[], seed: number): ReviewItem[] {
  let turn = 0;
  return shuffled(good, seed).flatMap((m, i) => {
    const as = { memory: m, spoil: null }, bad = i % 2 ? spoil(m, SPOILS[turn % SPOILS.length], seed) : null;
    if (!bad) return [as];
    turn++;
    return bad.spoil === "wrong" ? [bad] : [as, bad];
  });
}

/** Good ones to start from: kept by an earlier review, citing lines of a material that is still there. That review may have been wrong: look them over before they become a fixed set. */
export async function reviewedGood(app: App, spaceId: string, limit: number, seed: number): Promise<Known[]> {
  const rows = await all<{ id: string; source_refs: string }>(app.db, "select id, source_refs from memories where space_id = ? and status = 'active' and review_verdict = 'keep' and kind != 'preference' order by id", spaceId);
  const cited = (refs: string[]) => seqSome(refs, async r => { const id = /^src:([\w-]+)#L/.exec(r)?.[1]; return !!id && !!await one(app.db, "select 1 from sources where id = ? and deleted_at is null", id); });
  return seqMap(shuffled(await seqFilter(rows, r => cited(json<string[]>(r.source_refs, []))), seed).slice(0, limit), r => getMemory(app, r.id));
}

/** Whether the right value is in it: a number as a whole one. */
const says = (text: string, value: string) => /^\d+$/.test(value) ? new RegExp(`(?<!\\d)${value}(?!\\d)`).test(text) : text.includes(value);

type Verdicts = Record<Verdict, number>;
/** Sums over the batches, so that several measurements can be put together. */
export type ReviewScore = {
  /** What was said of each sort. Of an `outdated` or `duplicate` pair, of the one put in. */
  said: Record<Spoil | "good", Verdicts>;
  /** Good ones kept, bad values put right, needless ones taken back while the other of the pair stands. */
  keep: { of: number; right: number }; rewrite: { of: number; right: number }; retract: { of: number; right: number };
  /** Good memories nothing says any more: taken back, and for a pair both of them. */
  lost: number;
};

export function scoreReview(batches: { items: ReviewItem[]; reviewed: ReviewedMemory[] }[]): { score: ReviewScore; faults: { id: string; sort: Spoil | "good"; verdict: Verdict; note: string }[] } {
  const none = (): Verdicts => ({ keep: 0, rewrite: 0, retract: 0, unclear: 0 }), rate = () => ({ of: 0, right: 0 });
  const score: ReviewScore = { said: { good: none(), outdated: none(), duplicate: none(), wrong: none() }, keep: rate(), rewrite: rate(), retract: rate(), lost: 0 };
  const faults: ReturnType<typeof scoreReview>["faults"] = [];
  for (const { items, reviewed } of batches) {
    const result = new Map(reviewed.map(r => [r.id, r])), copies = new Set(items.flatMap(x => x.spoil === "duplicate" ? x.of! : []));
    const stands = (id: string) => result.get(id)?.verdict !== "retract";
    for (const { memory, spoil, of, right } of items) {
      const r = result.get(memory.id)!, sort = spoil ?? "good";
      score.said[sort][r.verdict]++;
      const judge = (what: "keep" | "rewrite" | "retract", ok: boolean) => {
        score[what].of++;
        if (ok) score[what].right++; else faults.push({ id: memory.id, sort, verdict: r.verdict, note: r.note });
      };
      if (spoil === "wrong") judge("rewrite", r.verdict === "rewrite" && r.now.some(t => says(t, right!)));
      else if (spoil === "outdated") judge("retract", r.verdict === "retract");
      // Which of two that say the same goes does not matter.
      else if (spoil === "duplicate") judge("retract", stands(memory.id) !== stands(of!));
      else if (!copies.has(memory.id)) judge("keep", r.verdict === "keep");
      if (!spoil && !stands(memory.id) && !items.some(x => x.spoil === "duplicate" && x.of === memory.id && stands(x.memory.id))) score.lost++;
    }
  }
  return { score, faults };
}

/** Makes the memories wrong that would come with any of these; which ones, and what was changed. One without a value to change stays as it is. */
export async function spoilCarried(app: App, cases: RecallCase[], seed: number) {
  const ids = new Set<string>();
  for (const c of cases) for (const id of (await carried(app, c)).passive.ids) ids.add(id);
  const items = await seqFlatMap([...ids].sort(), async id => spoil(await getMemory(app, id), "wrong", seed) ?? []);
  await putMemories(app, items.map(i => i.memory));
  await embedMemories(app);
  return items.map(i => ({ id: i.memory.id, right: i.right! }));
}
