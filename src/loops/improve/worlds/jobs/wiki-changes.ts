import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { evalJudge } from "../../evals/config.ts";
import type { World } from "../inside.ts";
import type { Material } from "../intake.ts";
import { draftRealChanges, makeChanges } from "../wiki/changes.ts";
import { asker } from "../wiki/model.ts";

/** Questions for keeping the Wiki up: `made` changes put into documents the pages cite, and what `real` material that came later changes, by a model's word. */
export async function wikiChanges({ app, soon }: World, { spaceId, made, real = [] }: { spaceId: string; made?: { count: number; seed: number }; real?: Material[] }) {
  const cases = made ? await makeChanges(app, { spaceId, userId: (await hostAccount(app)).userId, ...made }) : [];
  if (!real.length) return { cases };
  const judge = await evalJudge(app);
  if (!judge.profile) throw new Error(judge.error);
  return { cases: [...cases, ...await draftRealChanges(app, spaceId, real, await asker(app, judge.profile, spaceId, soon))] };
}
