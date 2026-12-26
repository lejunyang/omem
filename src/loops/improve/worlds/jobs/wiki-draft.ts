import { relatedIds } from "../../../../core/spaces.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { evalJudge } from "../../evals/config.ts";
import type { World } from "../inside.ts";
import { askedQuestions } from "../wiki/asked.ts";
import { draftPoints, draftQuestions, draftUnanswerable } from "../wiki/draft.ts";
import type { Exam } from "../wiki/exam.ts";
import { samplePassages } from "../wiki/materials.ts";
import { asker } from "../wiki/model.ts";

export type DraftParams = {
  spaceId: string;
  /** How many passages of the materials to go through for points; a passage gives up to a few. */
  points: number;
  /** Questions wanted: of those asked in the last `days` before the freezing, made up from the materials, and without an answer in them. */
  asked: { days: number; limit: number }; material: number; none: number;
  seed: number;
};

/**
 * The points and the questions of a frozen library, drafted for a person to look through. What was asked after the
 * freezing is not in the copy: that comes from `askedQuestions` on the library that went on, and the two are put together.
 */
export async function wikiDraft({ app, since, soon }: World, { spaceId, points, asked, material, none, seed }: DraftParams) {
  const { userId } = await hostAccount(app), judge = await evalJudge(app);
  if (!judge.profile) throw new Error(judge.error);
  const ask = await asker(app, judge.profile, spaceId, soon), spaces = [spaceId, ...await relatedIds(app, spaceId)];
  // Each from passages of its own: a question about a point that is on the list would only ask the same thing twice.
  const passages = await samplePassages(app, { spaces, userId, count: points + material + none, seed });
  const [drafted, made, unanswerable] = await Promise.all([
    draftPoints(app, passages.slice(0, points), ask),
    draftQuestions(app, passages.slice(points, points + material), ask),
    draftUnanswerable(app, passages.slice(points + material), ask, { spaces, userId }),
  ]);
  const { questions, conversations, seen } = await askedQuestions(app, { spaceId, userId, at: since, ...asked });
  return {
    points: drafted.items,
    exam: { questions: [...questions, ...made.items, ...unanswerable.items], conversations } satisfies Exam,
    /** Thrown away: lines that are not there, or a question the library does answer. `asked`: answers looked at for the asked ones. */
    refused: { points: drafted.refused, material: made.refused, none: unanswerable.refused }, asked: seen,
  };
}
