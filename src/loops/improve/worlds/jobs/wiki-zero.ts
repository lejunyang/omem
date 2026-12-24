import { one } from "../../../../core/db.ts";
import type { Execution } from "../../../../kernel/agent/execution.ts";
import { cancelRun, createRun, type Run } from "../../../../kernel/agent/run/runs.ts";
import { answerAsk } from "../../../../kernel/asks/asks.ts";
import { readProposal } from "../../../../kernel/proposals/repository.ts";
import { decideProposal } from "../../../../kernel/proposals/service.ts";
import { generateWiki } from "../../../../context/wiki/generate.ts";
import type { PageBrief } from "../../../../context/wiki/jobs/pages.ts";
import { outlineProgress } from "../../../../context/wiki/outline/progress.ts";
import { OUTLINE_KIND, type OutlineChange, type Skipped } from "../../../../context/wiki/outline/schema.ts";
import { isNewWiki, sampleWrites } from "../../../../context/wiki/outline/state.ts";
import { getGeneration } from "../../../../context/wiki/verify.ts";
import type { World } from "../inside.ts";
import { copyWiki } from "../wiki/copy.ts";
import { batchWritten, written } from "./wiki-write.ts";

export type ZeroParams = {
  spaceId: string; userId: string; focus?: string; sourceSpaces?: string[]; ai?: Execution;
  /** Write no more than this many, in the order they were planned. How long it may take is the replay's `timeoutMs`. */
  pages?: number;
};
/** `outline` drafting the sections, `samples` a page of each, `plan` the rest of the pages, `write` those, `organize` the folders. */
export type ZeroStep = "outline" | "samples" | "plan" | "write" | "organize";
/** At which step it stopped, and by what: the number of pages it was given (the folders are put in order all the same), the time, or something that went wrong. */
export type ZeroStop = { step: ZeroStep; by: "pages" | "time" | "error"; why: string };

/**
 * A Wiki from nothing, for a space whose pages, sections, nominations, open questions and corrections were left out of
 * the data directory: the way a person would go who agrees to everything at once. The outline is kept as it was handed
 * in and then taken, the sample pages are answered with “go on”, the rest is planned and written, and the folders are
 * put in order until nothing is waiting. Whatever makes it stop, it hands in what there is, and says at which step.
 */
export async function wikiZero({ app, soon, done }: World, { pages: most = Infinity, ...params }: ZeroParams) {
  const { spaceId, userId } = params, batches: string[] = [], left: string[] = [];
  if (!isNewWiki(app, spaceId)) throw new Error("这个空间已经有栏目或者页面，不是从头开始");
  let outline: OutlineChange | null = null, skipped: Skipped[] = [], plan: PageBrief[] | null = null, step: ZeroStep = "outline", stopped: ZeroStop | null = null;
  const enter = (next: ZeroStep) => { soon.throwIfAborted(); step = next; };

  const write = async (id: string) => {
    const planned = getGeneration(app, id)!.pages, room = most - batches.flatMap(b => getGeneration(app, b)!.pages).length + left.length;
    batches.push(id);
    // Called off by hand is the one way a page is not tried again.
    for (const p of planned.slice(Math.max(0, room))) { left.push(p.slug); cancelRun(app, p.runs[0]); }
    await batchWritten(app, id, soon, true);
    // With the samples alone at the limit, the rest is not even planned.
    if (planned.length > room || (step === "samples" && planned.length === room)) stopped = { step, by: "pages", why: `写到 ${most} 页的上限` };
  };
  const running = () => one<Pick<Run, "id">>(app.db, "select id from runs where space_id = ? and kind in ('wiki-plan','wiki-write','wiki-resolve','wiki-organize') and status in ('queued','running') limit 1", spaceId);

  const work = async () => {
    const drafted = await done(generateWiki(app, params));
    const proposal = readProposal(app.db, { kind: OUTLINE_KIND, id: drafted.output.outline as string })!;
    outline = structuredClone(proposal.change as OutlineChange);
    const { state } = await decideProposal(app, { userId, runId: null }, proposal.ref, { action: "adopt", version: proposal.version });
    if (state !== "applied") throw new Error(`提纲没有采纳成功（${state}）`);

    enter("samples");
    await write(JSON.parse(sampleWrites(app, spaceId)[0].input).generation);
    if (!stopped) {
      enter("plan");
      await answerAsk(app, outlineProgress(app, spaceId, userId)!.askId!, { choice: 0, by: userId });
      const run = one<Pick<Run, "id">>(app.db, "select id from runs where kind = 'wiki-plan' and space_id = ? order by created_at desc limit 1", spaceId)!;
      ({ plan = null, skipped = [] } = (await done(run)).output as { plan?: PageBrief[]; skipped?: Skipped[] });
      // Nothing more worth a page is an answer too, and a page or two the planner touches up itself, without a plan.
      if (plan?.length) { enter("write"); await write(run.id); }
    }
    for (let r = running(); r; r = running()) await done(r);

    enter("organize");
    await done(createRun(app, { kind: "wiki-organize", spaceId, title: "整理 Wiki 目录", userId }));
    // It goes on by itself, a run a round, while there is something left to move.
    for (let r = running(); r; r = running()) await done(r);
  };
  const cut = new Promise<never>((_, fail) => soon.addEventListener("abort", () => fail(soon.reason), { once: true }));
  try { await Promise.race([work(), cut]); }
  catch (e) { stopped = soon.aborted ? { step, by: "time", why: "到时间了" } : { step, by: "error", why: (e as Error).message }; }
  return {
    outline: outline as OutlineChange | null, plan: plan as PageBrief[] | null, skipped, left, stopped: stopped as ZeroStop | null,
    pages: batches.flatMap((id, i) => written(app, getGeneration(app, id)!).map(p => ({ ...p, sample: i === 0 }))),
    wiki: copyWiki(app, spaceId),
  };
}
