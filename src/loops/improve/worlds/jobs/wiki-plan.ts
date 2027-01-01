import type { Execution } from "../../../../kernel/agent/execution.ts";
import type { Run } from "../../../../kernel/agent/run/runs.ts";
import { readProposal } from "../../../../kernel/proposals/repository.ts";
import { generateWiki } from "../../../../context/wiki/generate.ts";
import type { PageBrief } from "../../../../context/wiki/jobs/pages.ts";
import { OUTLINE_KIND, type OutlineChange, type Skipped } from "../../../../context/wiki/outline/schema.ts";
import { writeSections } from "../../../../context/wiki/outline/sections.ts";
import { isNewWiki } from "../../../../context/wiki/outline/state.ts";
import type { World } from "../inside.ts";

export type PlanParams = { spaceId: string; userId: string; focus?: string; sourceIds?: string[]; sourceSpaces?: string[]; ai?: Execution };

const planned = ({ output }: Run) => {
  const { plan, skipped = [], reuse } = output as { plan?: PageBrief[]; skipped?: Skipped[]; reuse?: unknown };
  // Asked to touch up a page or two, the planner writes them itself and hands in no plan.
  return { plan: plan ?? null, skipped, reuse };
};

/**
 * Planning up to the page plan, nothing written from it. A space with neither outline nor pages gets an outline
 * proposed first: kept as it was handed in, then taken as it is, and planned on. Taking it here only writes the
 * sections; the sample pages a person would look at next are writing, and that is `wiki-write`.
 */
export async function wikiPlan({ app, done }: World, params: PlanParams) {
  const { spaceId, userId } = params, plan = async (more: { outline?: boolean; planned?: OutlineChange["sections"][number]["pages"] }) => done(await generateWiki(app, { ...params, ...more, autoWrite: false }));
  // 回放评估的是从空库起草提纲再选题的完整流程。普通的只读规划不会替空库起草提纲。
  const first = await plan({ outline: await isNewWiki(app, spaceId) }), id = first.output.outline as string | undefined;
  if (!id) return { outline: null, ...planned(first) };
  const outline = (await readProposal(app.db, { kind: OUTLINE_KIND, id }))!.change as OutlineChange;
  await writeSections(app, spaceId, outline.sections.map(({ pages, ...s }, i) => ({ ...s, order: i + 1 })), userId, "采纳提纲提议");
  return { outline, ...planned(await plan({ planned: outline.sections.flatMap(s => s.pages) })) };
}
