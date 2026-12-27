import { dbTurn } from "../../../../core/db.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { resolveRunProfile } from "../../../../kernel/agent/run/runner.ts";
import { isNewWiki } from "../../../../context/wiki/outline/state.ts";
import { evalJudge, type EvalAI } from "../../evals/config.ts";
import { EvalSlots } from "../../evals/pairing.ts";
import type { World } from "../inside.ts";
import { embedMemories } from "../memory/known.ts";
import { spoilCarried } from "../memory/spoil.ts";
import { copyWiki, placeWiki, type WikiCopy } from "../wiki/copy.ts";
import { findPages, type Answered, type Question } from "../wiki/exam.ts";
import { holdoutMarker } from "../wiki/holdout.ts";
import { asker, AT_ONCE, modelFinder, modelInPage, modelMarker } from "../wiki/model.ts";
import { placePoints, type Point } from "../wiki/points.ts";
import { READS, readerAnswer, type Reads } from "../wiki/reader.ts";

export type ExamParams = {
  spaceId: string; reads: Reads;
  /** Who answers and who looks for the page: the same one in every exam that is to be compared. The marking is the evaluation's judge's (settings → agents.roles `eval-judge`). */
  ai: EvalAI;
  questions: Question[];
  /** A Wiki written elsewhere (`wiki-zero` hands it in), put here first, into a library without pages. Left out, the one that is here is read. */
  wiki?: WikiCopy;
  points?: Point[];
  /** 写作结束后，按读者实际打开的页和材料核对依据。 */
  holdout?: { userId: string };
  /** Of the memories that would come with one of these questions, the ones that hold a value are made wrong first. */
  wrong?: { seed: number };
};

/**
 * The exam: every question answered from the Wiki alone, or from the materials alone to hold it against, or from the
 * materials with what was made of them, to see what that is worth, and marked.
 * Of a Wiki also which page one would open by the directory, and in which pages the points are.
 */
export async function wikiExam({ app, soon }: World, { spaceId, reads, ai, questions, wiki: given, points = [], wrong, holdout }: ExamParams) {
  const { userId } = holdout ?? await hostAccount(app), judge = await evalJudge(app);
  // The answers would come back without a mark, after all the work.
  if (!judge.profile) throw new Error(judge.error);
  if (holdout && (given ? reads !== "wiki" || given.spaceId !== spaceId : reads !== "materials")) throw new Error("留出题只能读同一空间刚写好的 Wiki 或只看原始材料");
  if (given && !await isNewWiki(app, spaceId)) throw new Error("这个空间已经有栏目或者页面，放进另一份会混在一起");
  if (given) await placeWiki(app, given, userId);
  if (READS[reads].some(p => p === "memories")) await embedMemories(app);
  const spoiled = wrong ? await spoilCarried(app, questions.map(q => ({ id: q.id, text: q.question, spaceId, userId, chat: true, want: [] })), wrong.seed) : [];
  const ask = await asker(app, judge.profile, spaceId, soon), mark = modelMarker(app, ask), slots = new EvalSlots(AT_ONCE);
  const written = holdout && given ? await copyWiki(app, spaceId) : undefined;
  const check = holdout && await holdoutMarker(app, spaceId, userId, ask, written);
  const answers = await Promise.all(questions.map(async (q): Promise<Answered> => dbTurn(async () => {
    const readsSeen: string[] = [];
    const answered = await slots.run(soon, () => readerAnswer(app, q, { spaceId, reads, ai, signal: soon, ...(check && { observe: { userId, readsSeen } }) }))
      .catch(e => { if (soon.aborted) return { id: q.id, from: q.from, answer: null, error: "没轮到，时间到了", opened: [], ms: 0, tokens: null }; throw e; });
    if (check) {
      try { return await check(q, answered, readsSeen); }
      catch (e) { return { ...answered, marked: null, error: soon.aborted ? "判卷超时" : `判卷失败：${(e as Error).message}` }; }
    }
    return { ...answered, marked: answered.answer === null ? null : await mark(q, answered.answer) };
  })));
  if (reads !== "wiki") return { reads, answers, spoiled };
  if (written) return { reads, answers, spoiled, wiki: written, found: [], points: [] };
  const wiki = await copyWiki(app, spaceId), reader = await resolveRunProfile(app, { userId, actor: { role: "assistant" }, profileId: ai.profile, model: ai.model, effort: ai.effort });
  const [found, placed] = await Promise.all([
    findPages(wiki, questions, modelFinder(await asker(app, reader, spaceId, soon), wiki)),
    placePoints(wiki, points, modelInPage(await asker(app, judge.profile, spaceId, soon))),
  ]);
  return { reads, answers, spoiled, found, points: placed, wiki };
}
