import { seqMap } from "../../../../core/seq.ts";
import { setTimeout as sleep } from "node:timers/promises";
import type { App } from "../../../../core/app.ts";
import { relatedIds } from "../../../../core/spaces.ts";
import type { Execution } from "../../../../kernel/agent/execution.ts";
import { getRun } from "../../../../kernel/agent/run/runs.ts";
import { writePlanned, type PageBrief } from "../../../../context/wiki/jobs/pages.ts";
import { getGeneration, pageChecks, type Generation } from "../../../../context/wiki/verify.ts";
import type { World } from "../inside.ts";

export type WriteParams = { spaceId: string; userId: string; /** Pages of a plan, as `submit_plan` handed them in. */ pages: PageBrief[]; focus?: string; readSpaces?: string[]; ai?: Execution };

/** Waits until a batch of pages is written; `resolved`: and the questions they left open looked into. A page that was not written is tried once more by the batch itself. */
export async function batchWritten(app: App, id: string, signal: AbortSignal, resolved = false) {
  for (;;) {
    const batch = (await getGeneration(app, id))!;
    if (batch.reportedAt || (batch.resolveRunId && !resolved)) return batch;
    await sleep(500, undefined, { signal });
  }
}

/** How each page of a batch came out. */
export const written = (app: App, { spaceId, pages }: Generation) => seqMap(pages, async ({ slug, title, runs }) => {
  const last = await getRun(app, runs.at(-1)!), { published = false, summary } = last.output as { published?: boolean; summary?: string };
  // `check.status` “open”: published with findings the writer did not resolve.
  return { slug, title, runs, status: last.status, error: last.error, published, summary, check: (await pageChecks(app, spaceId, slug)).find(c => runs.includes(c.runId)) ?? null };
});

/** The pages of a plan written, examined, checked and published or not, as after a planning run. The questions they leave open are not looked into. */
export async function wikiWrite({ app, signal }: World, { spaceId, userId, pages, focus, ai, ...p }: WriteParams) {
  const readSpaces = p.readSpaces ?? [spaceId, ...await relatedIds(app, spaceId)];
  const { id } = await writePlanned(app, { spaceId, userId, pages, focus, readSpaces, ai, gate: !focus });
  return { pages: await written(app, await batchWritten(app, id, signal)) };
}
