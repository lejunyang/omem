import type { App } from "../../../core/app.ts";
import { embeddingStatus, encodeAll } from "../../../context/search/vectors/embeddings.ts";
import { prepareSkillVectors } from "../../../context/skills/skill-suggest.ts";

/**
 * Every vector a run would find in the library it was frozen from: of passages, memories, what pages and memories are
 * asked, reading results, and skills. Without the last a run is told of all skills instead of the few that fit; without the others it
 * searches by words alone. Ends when none is missing, and says so when the model gives up on the way.
 */
export async function embedWorld(app: App) {
  await encodeAll(app, 64);
  const status = await embeddingStatus(app), skills = await prepareSkillVectors(app);
  if (status.pending || !skills && app.config.agents.skillSuggest.enabled) throw new Error(`向量没有算完：还差 ${status.pending} 条${skills ? "" : "和技能说明"}（${JSON.stringify(status).slice(0, 300)}）`);
}
