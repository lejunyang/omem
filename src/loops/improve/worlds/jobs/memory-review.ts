import { seqMap } from "../../../../core/seq.ts";
import { all, run } from "../../../../core/db.ts";
import { now, sha256 } from "../../../../core/util.ts";
import { scheduleMemoryReview } from "../../../../context/memory/jobs/review.ts";
import { getMemory } from "../../../../context/memory/store.ts";
import type { World } from "../inside.ts";
import { embedMemories, putMemories, type Known } from "../memory/known.ts";

export type Verdict = "keep" | "rewrite" | "retract" | "unclear";
export type ReviewedMemory = { id: string; verdict: Verdict; note: string; /** What stands in its place: itself, its new wording, or the parts it was split into. */ now: string[] };
/** `memories` are put in with the rest of the library; `seed` decides the order the reviewer sees them in. */
export type MemoryReviewParams = { memories: Known[]; seed?: number };

/** The review of new memories, given these and no others: the rest of the library counts as reviewed. */
export async function memoryReview({ app, done }: World, { memories, seed = 1 }: MemoryReviewParams) {
  const at = now();
  await putMemories(app, memories.map(m => ({ ...m, status: "active" as const, createdBy: "agent", reviewedAt: null, reviewVerdict: null, reviewNote: null })));
  await run(app.db, "update memories set reviewed_at = ? where reviewed_at is null and id not in (select value from json_each(?))", at, JSON.stringify(memories.map(m => m.id)));
  await run(app.db, "update shadow_writes set verdict = 'unclear' where verdict is null");
  app.config.memory.review = { ...app.config.memory.review, enabled: true, citedPerDay: 0 };
  await embedMemories(app);
  // The batch is put in a random order before the reviewer sees it (jobs/review.ts): the same one every time here.
  let n = 0;
  const { random } = Math;
  Math.random = () => parseInt(sha256(`${seed}:${n++}`).slice(0, 8), 16) / 2 ** 32;
  const runs: string[] = [];
  try {
    for (let next; (next = await scheduleMemoryReview(app)).length;) for (const r of next) runs.push((await done(r)).id);
  } finally { Math.random = random; }
  if (!runs.length) throw new Error("没有起复核：空间没有主人，或者它的主人不能写记忆");
  const reviewed = await seqMap(memories, async ({ id }): Promise<ReviewedMemory> => {
    const m = await getMemory(app, id);
    // Its new version, and what was split off beside it: written anew, with its subject and its sources.
    const texts = (await all<{ content: string }>(app.db, "select content from memories where status = 'active' and (id = ? or (created_at >= ? and supersedes is null and subject = ? and source_refs = ?)) order by created_at, id",
      m.supersededBy ?? id, at, m.subject, JSON.stringify(m.sourceRefs))).map(r => r.content);
    return { id, verdict: (m.reviewVerdict ?? "unclear") as Verdict, note: m.reviewNote ?? "", now: texts };
  });
  return { runs, reviewed };
}
