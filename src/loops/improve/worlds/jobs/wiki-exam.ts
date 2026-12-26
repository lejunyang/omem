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
  /** Of the memories that would come with one of these questions, the ones that hold a value are made wrong first. */
  wrong?: { seed: number };
};

/**
 * The exam: every question answered from the Wiki alone, or from the materials alone to hold it against, or from the
 * materials with what was made of them, to see what that is worth, and marked.
 * Of a Wiki also which page one would open by the directory, and in which pages the points are.
 */
export async function wikiExam({ app, soon }: World, { spaceId, reads, ai, questions, wiki: given, points = [], wrong }: ExamParams) {
  const { userId } = await hostAccount(app), judge = await evalJudge(app);
  // The answers would come back without a mark, after all the work.
  if (!judge.profile) throw new Error(judge.error);
  if (given && !await isNewWiki(app, spaceId)) throw new Error("这个空间已经有栏目或者页面，放进另一份会混在一起");
  if (given) await placeWiki(app, given, userId);
  if (READS[reads].some(p => p === "memories")) await embedMemories(app);
  const spoiled = wrong ? await spoilCarried(app, questions.map(q => ({ id: q.id, text: q.question, spaceId, userId, chat: true, want: [] })), wrong.seed) : [];
  const mark = modelMarker(app, await asker(app, judge.profile, spaceId, soon)), slots = new EvalSlots(AT_ONCE);
  const answers = await Promise.all(questions.map(async (q): Promise<Answered> => dbTurn(async () => {
    const answered = await slots.run(soon, () => readerAnswer(app, q, { spaceId, reads, ai, signal: soon }))
      .catch(e => { if (soon.aborted) return { id: q.id, from: q.from, answer: null, error: "没轮到，时间到了", opened: [], ms: 0, tokens: null }; throw e; });
    return { ...answered, marked: answered.answer === null ? null : await mark(q, answered.answer) };
  })));
  if (reads !== "wiki") return { reads, answers, spoiled };
  const wiki = await copyWiki(app, spaceId), reader = await resolveRunProfile(app, { userId, actor: { role: "assistant" }, profileId: ai.profile, model: ai.model, effort: ai.effort });
  const [found, placed] = await Promise.all([
    findPages(wiki, questions, modelFinder(await asker(app, reader, spaceId, soon), wiki)),
    placePoints(wiki, points, modelInPage(await asker(app, judge.profile, spaceId, soon))),
  ]);
  return { reads, answers, spoiled, found, points: placed, wiki };
}
