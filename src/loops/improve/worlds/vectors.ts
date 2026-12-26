import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { embeddingStatus, embedPending, embedPendingAsks, embedPendingFindings, embedPendingMemories, embedPendingPages, embedPendingUses } from "../../../context/search/vectors/embeddings.ts";
import { pendingFindings } from "../../../context/search/vectors/finding-vectors.ts";
import { pendingPages } from "../../../context/search/vectors/page-vectors.ts";
import { prepareSkillVectors } from "../../../context/skills/skill-suggest.ts";

const BATCH = 64;
const waiting = async (app: App) => (await one<{ n: number }>(app.db, `select (select count(*) from chunks where embedding is null and space_id not like 'wt-%')
  + (select count(*) from memories where embedding is null and status = 'active') + (select count(*) from ask_vectors where embedding is null) + (select count(*) from search_uses where embedding is null) n`))!.n + await pendingPages(app) + await pendingFindings(app);

/**
 * Every vector a run would find in the library it was frozen from: of passages, memories, what pages and memories are
 * asked, reading results, and skills. Without the last a run is told of all skills instead of the few that fit; without the others it
 * searches by words alone. Ends when none is missing, and says so when the model gives up on the way.
 */
export async function embedWorld(app: App) {
  for (const step of [embedPending, embedPendingMemories, embedPendingAsks, embedPendingPages, embedPendingUses, embedPendingFindings]) while (await step(app, BATCH)) { /* a batch at a time */ }
  const left = await waiting(app), skills = await prepareSkillVectors(app);
  // Asks whose memory is no longer in use are never embedded.
  const idle = (await one<{ n: number }>(app.db, "select count(*) n from ask_vectors a join memories m on a.target_type = 'memory' and m.id = a.target_id where a.embedding is null and m.status <> 'active'"))!.n;
  if (left > idle || !skills && app.config.agents.skillSuggest.enabled) throw new Error(`向量没有算完：还差 ${left - idle} 条${skills ? "" : "和技能说明"}（${JSON.stringify(await embeddingStatus(app)).slice(0, 300)}）`);
}
