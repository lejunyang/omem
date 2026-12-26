import { all } from "../../../../core/db.ts";
import { now } from "../../../../core/util.ts";
import { updateQueuedRun } from "../../../../kernel/agent/run/runs.ts";
import { scheduleIngest } from "../../../../context/sources/jobs/ingest.ts";
import type { World } from "../inside.ts";

export type IngestParams = { spaceId: string; sourceIds: string[]; /** Chats: the line to read from, by source; otherwise from where the last run stopped. */ from?: Record<string, number> };

/** Material taken in as if it had just come: one 整理 per space it is in, and what it nominated and wrote is in the products. */
export async function ingest(world: World, params: IngestParams) {
  const runs = await readIn(world, params);
  if (!runs) throw new Error("这些材料不会被整理读：只供检索、已经读过，或者空间关了自动整理");
  return { runs };
}

/** null: none of it is read by 整理 (kept for searching only, read already, or the space has it turned off). */
export async function readIn({ app, since, done }: World, { spaceId, sourceIds, from }: IngestParams) {
  if (!await scheduleIngest(app, spaceId, sourceIds, "", { soon: true, from })) return null;
  const finished = new Map<string, { id: string; spaceId: string | null; summary: unknown; quiet: boolean }>();
  // What a run did not get to is read by the next one.
  for (;;) {
    const runs = (await all<{ id: string }>(app.db, "select id from runs where kind = 'ingest' and created_at >= ?", since)).filter(r => !finished.has(r.id));
    if (!runs.length) return [...finished.values()];
    // It waits a little for more material; none is coming.
    for (const { id } of runs) await updateQueuedRun(app, id, { notBefore: now() });
    await Promise.all(runs.map(async r => { const { id, spaceId, output } = await done(r); finished.set(r.id, { id, spaceId, summary: output.summary, quiet: output.quiet === true }); }));
  }
}
