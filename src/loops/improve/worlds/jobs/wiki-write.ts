import { setTimeout as sleep } from "node:timers/promises";
import { relatedIds } from "../../../../core/spaces.ts";
import type { Execution } from "../../../../kernel/agent/execution.ts";
import { getRun } from "../../../../kernel/agent/run/runs.ts";
import { writePlanned, type PageBrief } from "../../../../context/wiki/jobs/pages.ts";
import { getGeneration, pageChecks } from "../../../../context/wiki/verify.ts";
import type { World } from "../inside.ts";

export type WriteParams = { spaceId: string; userId: string; /** Pages of a plan, as `submit_plan` handed them in. */ pages: PageBrief[]; focus?: string; readSpaces?: string[]; ai?: Execution };

/** The pages of a plan written, examined, checked and published or not, as after a planning run. The questions they leave open are not looked into. */
export async function wikiWrite({ app, signal }: World, { spaceId, userId, pages, focus, readSpaces = [spaceId, ...relatedIds(app, spaceId)], ai }: WriteParams) {
  const { id } = await writePlanned(app, { spaceId, userId, pages, focus, readSpaces, ai, gate: !focus });
  // A page that was not written is tried once more by the generation itself.
  const over = () => { const g = getGeneration(app, id)!; return g.reportedAt || g.resolveRunId ? g : null; };
  let generation = over();
  while (!generation) { await sleep(500, undefined, { signal }); generation = over(); }
  return { pages: generation.pages.map(({ slug, title, runs }) => {
    const last = getRun(app, runs.at(-1)!), { published = false, summary } = last.output as { published?: boolean; summary?: string };
    // `check.status` “open”: published with findings the writer did not resolve.
    return { slug, title, runs, status: last.status, error: last.error, published, summary, check: pageChecks(app, spaceId, slug).find(c => runs.includes(c.runId)) ?? null };
  }) };
}
