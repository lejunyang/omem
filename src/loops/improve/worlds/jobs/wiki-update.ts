import { seqMap } from "../../../../core/seq.ts";
import { all, run } from "../../../../core/db.ts";
import { createRun, waitForRun } from "../../../../kernel/agent/run/runs.ts";
import { callList } from "../../../../kernel/agent/run/run-calls.ts";
import { getSource } from "../../../../context/sources/store.ts";
import { nextBatch, settleWrites, startBatch, WAIT_MS, type NominationRow } from "../../../../context/wiki/distill.ts";
import { PAGE_WAITS, pagesWait } from "../../../../context/wiki/outline/state.ts";
import { APPEND_ONLY, resolveSlug, staleDetail } from "../../../../context/wiki/store.ts";
import { BATCH } from "../../../../context/wiki/upkeep.ts";
import type { World } from "../inside.ts";
import { putMaterials, type Incoming } from "../intake.ts";
import { copyWiki, type WikiCopy } from "../wiki/copy.ts";
import { ingest, readIn } from "./ingest.ts";
import { byStep, tidy, type Stop } from "./steps.ts";

export type UpdateParams = {
  spaceId: string; userId: string;
  /** What came in, or changed. */
  materials: Incoming[];
  /** The folders too, as it goes when this is one of many weeks. */
  organize?: boolean;
};
/** `ingest` reading what came in, `check` the pages that cite what changed, `write` the pages nominated on the way, `organize` the folders. */
export type UpdateStep = "ingest" | "check" | "write" | "organize";
/** A page that cites what changed, after it was looked at: `left` when neither rewritten nor confirmed. */
export type CheckedPage = { slug: string; how: "changed" | "confirmed" | "left" };

/** Of a space's nominations only those for its pages, and none that waited when the library was frozen: these are somebody else's work. */
const NOT_OURS = "status = 'pending' and batch_run is null and";

/**
 * A Wiki that is there, after some material came in or changed: 整理 reads it, the pages that cite it are checked, the
 * pages nominated on the way are planned and written. The ways are the service's own; only its waiting is left out (the
 * half hour a change has to be quiet, a page nobody opened, two days for a nomination to find company, so many runs a day).
 */
export async function wikiUpdate(world: World, { spaceId, userId, materials, organize }: UpdateParams) {
  const { app, soon, done } = world, before = await copyWiki(app, spaceId), checked: CheckedPage[] = [];
  let sources: Record<string, string> = {}, read: Awaited<ReturnType<typeof ingest>>["runs"] = [];
  const known = new Set((await all<{ id: string }>(app.db, "select id from distill_nominations")).map(n => n.id));
  await run(app.db, `update distill_nominations set status = 'owner' where ${NOT_OURS} 1`);

  const stopped = await byStep<UpdateStep>(soon, "ingest", async (enter): Promise<Stop<UpdateStep> | null> => {
    const put = await putMaterials(app, spaceId, materials), came = new Set(put.sourceIds);
    sources = Object.fromEntries(await seqMap(put.sourceIds, async id => [(await getSource(app, id)).uri, id]));
    read = await readIn(world, { spaceId, ...put }) ?? [];

    enter("check");
    const text = async () => new Map((await copyWiki(app, spaceId)).pages.map(p => [p.slug, p.body]));
    const due = (await staleDetail(app, spaceId)).filter(p => p.sources.some(s => came.has(s.id) && !APPEND_ONLY.has(s.kind))).map(p => p.slug);
    for (let i = 0; i < due.length; i += BATCH) {
      const pages = due.slice(i, i + BATCH), was = await text();
      const lint = await done(await createRun(app, { kind: "wiki-lint", spaceId, userId, title: `检查受影响页面（${pages.length} 页）`, input: { pages, auto: true } }));
      const now = await text(), confirmed = new Set(await seqMap((await callList(app, lint.id)).filter(c => c.name === "confirm_page" && !c.isError), c => resolveSlug(app, spaceId, String((c.args as { page?: string }).page))));
      for (const slug of pages) checked.push({ slug, how: now.get(slug) !== was.get(slug) ? "changed" : confirmed.has(slug) ? "confirmed" : "left" });
    }

    enter("write");
    for (;;) {
      await run(app.db, `update distill_nominations set status = 'owner' where ${NOT_OURS} (space_id <> ? or kind not in ('case', 'knowledge'))`, spaceId);
      const next = await nextBatch(app, Date.now() + WAIT_MS);
      if (!next) break;
      const batch = await done(await startBatch(app, next, userId));
      for (const { id } of await all<{ id: string }>(app.db, "select id from runs where parent_id = ? and kind = 'wiki-write'", batch.id)) await waitForRun(app, id);
      await settleWrites(app);
    }

    if (organize) { enter("organize"); await tidy(world, spaceId, userId); }
    return null;
  });
  const wait = await pagesWait(app, spaceId);
  return {
    before, wiki: await copyWiki(app, spaceId) as WikiCopy, checked, read, stopped,
    /** What was put in, by its address: a library that starts from nothing gives it an id of its own. */
    sources,
    nominations: (await all<NominationRow>(app.db, "select * from distill_nominations where space_id = ? order by created_at, id", spaceId)).filter(n => !known.has(n.id))
      .map(({ id, kind, topic, conclusion, status, note }) => ({ id, kind, topic, conclusion, status, note })),
    /** Why pages nominated were not written at all: this space has no outline yet, or its sample pages wait to be looked at. */
    waits: wait && PAGE_WAITS[wait],
    /** What a person said was wrong, which must not come back. */
    corrections: await all<{ id: string; wrong: string; right: string }>(app.db, `select id, wrong, "right" from page_corrections where space_id = ? order by at, id`, spaceId),
  };
}
