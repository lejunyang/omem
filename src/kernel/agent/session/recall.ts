import type { App } from "../../../core/app.ts";
import type { PreparedRun } from "../run/runner.ts";
import { addRunEvent } from "../run/runs.ts";
import { citedHits, noteRecallGate, passiveBlock, passiveRecall } from "../../../context/memory/passive.ts";
import { skillBlock, suggestSkills } from "../../../context/skills/skill-suggest.ts";
import { recordRecalls } from "../../../context/memory/recall-stats.ts";

/** Memories passive recall already put in front of a thread's current agent session. */
const passiveSeen = new Map<string, Set<string>>();

/** Skills whose descriptions a thread's current agent session was already given. */
const skillSeen = new Map<string, Set<string>>();

/** Skills close to what the person just said, when the instructions list skills by name only (skill-suggest.ts). */
export async function skillsForTurn(app: App, runId: string, threadId: string, prep: PreparedRun, text: string, continuing: boolean) {
  if (!prep.skillSuggest || !text.trim()) return [];
  const seen = (continuing && skillSeen.get(threadId)) || new Set<string>(prep.skillSuggest.told);
  skillSeen.set(threadId, seen);
  try {
    const hits = await suggestSkills(app, { text, sourceSpace: prep.skillSuggest.sourceSpace, exclude: seen, outside: prep.skillSuggest.outside, trace: (t) => addRunEvent(app, runId, "skills", { about: "turn", ...t }) });
    for (const h of hits) seen.add(h.name);
    return hits;
  } catch (e) {
    console.warn("[omem] 自动带上相近的技能失败：", (e as Error).message);
    return [];
  }
}

/** Memories close to what the person just said, for this turn (empty when none pass the gate). */
export async function passiveForTurn(app: App, runId: string, threadId: string, prep: PreparedRun, text: string, continuing: boolean) {
  if (!prep.recall || !text.trim()) return [];
  // A new agent session starts from what its instructions already carry (the preferences and the
  // profile's own experience, runner.standingLessons): those are not repeated, the rest may come.
  const seen = (continuing && passiveSeen.get(threadId)) || new Set<string>(prep.lessonIds);
  passiveSeen.set(threadId, seen);
  try {
    const hits = await passiveRecall(app, { text, sourceSpaces: [prep.recall.sourceSpace], spaces: prep.recall.spaces, userId: prep.recall.userId, spec: prep.recall.own, exclude: seen, trace: (t) => noteRecallGate(app, runId, "turn", t) });
    for (const h of hits) seen.add(h.memory.id);
    recordRecalls(app, hits.map((h) => h.memory.id), { runId, profile: prep.profile.id, spec: prep.recall.agent ?? undefined, via: "passive" });
    return hits;
  } catch (e) {
    console.warn("[omem] 自动带上相关记忆失败：", (e as Error).message);
    return [];
  }
}

/** This turn's memories as the registered memory.passive injection gets them: citations read as they are now, when the message is written. */
export function turnHits(app: App, hits: Awaited<ReturnType<typeof passiveForTurn>>) {
  return citedHits(app, hits);
}

/** The old wording of the two turn sections; sessions now take them from the registered injections (context-inputs.ts turnRecalled), the injection tests compare against this. */
export function recalledForTurn(app: App, hits: Awaited<ReturnType<typeof passiveForTurn>>, skillHits: Awaited<ReturnType<typeof skillsForTurn>>, withTools: boolean, tools: ReadonlySet<string>) {
  return [passiveBlock(hits, "这条消息", withTools, app), withTools && tools.has("read_skill") ? skillBlock(skillHits) : ""].filter(Boolean).join("\n\n");
}
