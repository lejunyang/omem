import { seqFlatMap, seqMap } from "../../../../core/seq.ts";
import { dbTurn, one } from "../../../../core/db.ts";
import type { Execution } from "../../../../kernel/agent/execution.ts";
import { cancelRun, type Run } from "../../../../kernel/agent/run/runs.ts";
import { answerAsk } from "../../../../kernel/asks/asks.ts";
import { readProposal } from "../../../../kernel/proposals/repository.ts";
import { decideProposal } from "../../../../kernel/proposals/service.ts";
import { generateWiki } from "../../../../context/wiki/generate.ts";
import type { PageBrief } from "../../../../context/wiki/jobs/pages.ts";
import { outlineProgress } from "../../../../context/wiki/outline/progress.ts";
import { OUTLINE_KIND, type OutlineChange, type Skipped } from "../../../../context/wiki/outline/schema.ts";
import { isNewWiki, sampleWrites } from "../../../../context/wiki/outline/state.ts";
import { getGeneration } from "../../../../context/wiki/verify.ts";
import { getSource } from "../../../../context/sources/store.ts";
import type { World } from "../inside.ts";
import { putMaterials, type Incoming } from "../intake.ts";
import { copyWiki } from "../wiki/copy.ts";
import { readIn } from "./ingest.ts";
import { byStep, settled, tidy, type Stop } from "./steps.ts";
import { batchWritten, written } from "./wiki-write.ts";

export type ZeroParams = {
  spaceId: string; userId: string; focus?: string; sourceSpaces?: string[]; ai?: Execution;
  /** Write no more than this many, in the order they were planned. How long it may take is the replay's `timeoutMs`. */
  pages?: number;
  /** Put in and read by 整理 first: for a library that starts out empty. */
  materials?: Incoming[];
};
/** `ingest` reading what was put in, `outline` drafting the sections, `samples` a page of each, `plan` the rest of the pages, `write` those, `organize` the folders. */
export type ZeroStep = "ingest" | "outline" | "samples" | "plan" | "write" | "organize";
/** By `pages`: the number it was given; the folders are put in order all the same. */
export type ZeroStop = Stop<ZeroStep>;

/**
 * A Wiki from nothing, for a space whose pages, sections, nominations, open questions and corrections were left out of
 * the data directory: the way a person would go who agrees to everything at once. The outline is kept as it was handed
 * in and then taken, the sample pages are answered with “go on”, the rest is planned and written, and the folders are
 * put in order until nothing is waiting. Whatever makes it stop, it hands in what there is, and says at which step.
 */
export async function wikiZero(world: World, { pages: most = Infinity, materials, ...params }: ZeroParams) {
  const { app, soon, done } = world;
  const { spaceId, userId } = params, batches: string[] = [], left: string[] = [];
  if (!await isNewWiki(app, spaceId)) throw new Error("这个空间已经有栏目或者页面，不是从头开始");
  let outline: OutlineChange | null = null, skipped: Skipped[] = [], plan: PageBrief[] | null = null, sources: Record<string, string> = {};

  const write = async (id: string, step: ZeroStep): Promise<ZeroStop | null> => {
    const planned = (await getGeneration(app, id))!.pages, room = most - (await seqFlatMap(batches, async b => (await getGeneration(app, b))!.pages)).length + left.length;
    batches.push(id);
    // Called off by hand is the one way a page is not tried again.
    for (const p of planned.slice(Math.max(0, room))) { left.push(p.slug); await cancelRun(app, p.runs[0]); }
    await batchWritten(app, id, soon, true);
    // With the samples alone at the limit, the rest is not even planned.
    return planned.length > room || (step === "samples" && planned.length === room) ? { step, by: "pages", why: `写到 ${most} 页的上限` } : null;
  };

  const stopped = await byStep<ZeroStep>(soon, materials ? "ingest" : "outline", async enter => {
    if (materials) {
      const put = await putMaterials(app, spaceId, materials);
      sources = Object.fromEntries(await seqMap(put.sourceIds, async id => [(await getSource(app, id)).uri, id]));
      await readIn(world, { spaceId, ...put });
      enter("outline");
    }
    const drafted = await done(await generateWiki(app, params));
    const proposal = (await readProposal(app.db, { kind: OUTLINE_KIND, id: drafted.output.outline as string }))!;
    outline = structuredClone(proposal.change as OutlineChange);
    // One turn: the sample pages over the limit are called off before any of them starts.
    let full = await dbTurn(async () => {
      const { state } = await decideProposal(app, { userId, runId: null }, proposal.ref, { action: "adopt", version: proposal.version });
      if (state !== "applied") throw new Error(`提纲没有采纳成功（${state}）`);
      enter("samples");
      return write(JSON.parse((await sampleWrites(app, spaceId))[0].input).generation, "samples");
    });
    if (!full) {
      enter("plan");
      await answerAsk(app, (await outlineProgress(app, spaceId, userId))!.askId!, { choice: 0, by: userId });
      const run = (await one<Pick<Run, "id">>(app.db, "select id from runs where kind = 'wiki-plan' and space_id = ? order by created_at desc limit 1", spaceId))!;
      ({ plan = null, skipped = [] } = (await done(run)).output as { plan?: PageBrief[]; skipped?: Skipped[] });
      // Nothing more worth a page is an answer too, and a page or two the planner touches up itself, without a plan.
      if (plan?.length) { enter("write"); full = await write(run.id, "write"); }
    }
    await settled(world, spaceId, ["wiki-plan", "wiki-write", "wiki-resolve", "wiki-organize"]);

    enter("organize");
    await tidy(world, spaceId, userId);
    return full;
  });
  return {
    outline: outline as OutlineChange | null, plan: plan as PageBrief[] | null, skipped, left, stopped,
    /** What was put in, by its address. */
    sources,
    pages: await seqFlatMap(batches, async (id, i) => (await written(app, (await getGeneration(app, id))!)).map(p => ({ ...p, sample: i === 0 }))),
    wiki: await copyWiki(app, spaceId),
  };
}
