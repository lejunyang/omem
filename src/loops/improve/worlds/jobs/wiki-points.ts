import { dbTurn } from "../../../../core/db.ts";
import { evalJudge } from "../../evals/config.ts";
import type { World } from "../inside.ts";
import type { WikiCopy } from "../wiki/copy.ts";
import { asker, modelInPage } from "../wiki/model.ts";
import { placePoints, type Point } from "../wiki/points.ts";

/** Which pages of a Wiki say what: asked of the evaluation's judge, about Wikis handed in, so that a replay can be judged again without being run again. */
export async function wikiPoints({ app, soon }: World, { spaceId, sets }: { spaceId: string; sets: { wiki: WikiCopy; points: Point[] }[] }) {
  const judge = await evalJudge(app);
  if (!judge.profile) throw new Error(judge.error);
  const inPage = modelInPage(await asker(app, judge.profile, spaceId, soon));
  return { sets: await Promise.all(sets.map(s => dbTurn(() => placePoints(s.wiki, s.points, inPage)))) };
}
