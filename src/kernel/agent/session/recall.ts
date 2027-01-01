import { dbLater, dbTurn } from "../../../core/db.ts";
import type { App } from "../../../core/app.ts";
import { ABOUT_CHARS, type LessonSet } from "../run/lessons.ts";
import type { PreparedRun, RoleRunInput } from "../run/runner.ts";
import { addRunEvent } from "../run/runs.ts";
import { citedHits, noteRecallGate, passiveBlock, passiveRecall, vectorsKeptToSpaces } from "../../../context/memory/passive.ts";
import { skillBlock, suggestSkills } from "../../../context/skills/skill-suggest.ts";
import { recallPurpose, recordRecalls } from "../../../context/memory/recall-stats.ts";
import { setOff } from "../run/set-off.ts";
import { runUser } from "../../identity/run-subjects.ts";
import { ABOUT_NOTHING, aboutTask, aboutTurn, turnWords } from "./about.ts";
import { leadsForTask, leadsForTurn, type TurnLead } from "./leads.ts";
import type { TurnContext } from "./turn-context.ts";
import { chatSettings, type Thread, type ThreadMessage } from "./threads.ts";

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
    const hits = await suggestSkills(app, { text, sourceSpace: prep.skillSuggest.sourceSpace, exclude: seen, outside: prep.skillSuggest.outside, trace: (t) => dbLater(() => addRunEvent(app, runId, "skills", { about: "turn", ...t })) });
    for (const h of hits) seen.add(h.name);
    return hits;
  } catch (e) {
    console.warn("[omem] 自动带上相近的技能失败：", (e as Error).message);
    return [];
  }
}

/**
 * What a turn starts from besides the message, looked up side by side: the memories and the materials close to what it
 * is about (about.ts), and the skills close to what was `said` (empty when nobody said anything). `focus`: the item's
 * own section, which names some materials already. A vector provider kept to some spaces is sent the message alone: the
 * item, an earlier answer or the talk around it may come from others.
 */
export async function recallForTurn(app: App, runId: string, threadId: string, prep: PreparedRun,
  turn: { said: string; continuing: boolean; thread: Thread; messages: ThreadMessage[]; context: TurnContext; focus?: string }) {
  const { said, continuing } = turn;
  const about = !said.trim() ? ABOUT_NOTHING : aboutTurn(vectorsKeptToSpaces(app) ? { text: said } : await turnWords(app, turn.thread, turn.messages, turn.context, await runUser(app, runId)));
  const told = [turn.focus, ...turn.messages.map((m) => m.text + JSON.stringify(m.meta))].join("\n");
  const { section } = turn.thread.key ? await chatSettings(app, turn.thread.channel, turn.thread.key.split("#")[0]) : {};
  const [hits, skillHits, leads] = await Promise.all([
    dbTurn(() => passiveForTurn(app, runId, threadId, prep, about.about, continuing)),
    skillsForTurn(app, runId, threadId, prep, said, continuing),
    leadsForTurn(app, runId, threadId, prep, { ...about, told, continuing, section }),
  ]);
  return { hits, skillHits, leads };
}

/** The kinds of run whose tasks go on to use what is listed (docs/v2/context/recall.md §4). */
const LEAD_TASKS: ReadonlySet<string> = new Set(["agent", "flow-stage"]);

/**
 * What a task starts from besides its text, for the runs that answer or act: memories its instructions did not carry
 * (`told`), and materials close to the task as it was handed over (`run.input`) and to what set it off. A later turn of the same run — its answer
 * looked over, or sent back — is about nothing new and gets no more of those. The roles that keep the knowledge in order
 * look things up themselves, and a replay arm is given its own (replay.ts). A comparison run sees the same and is not counted.
 */
export async function recallForTask(app: App, input: Pick<RoleRunInput, "runId" | "role" | "task" | "shadow" | "replay" | "resumeSessionId"> & { spec?: { name: string } },
  run: { kind?: string; input: Record<string, unknown> }, base: PreparedRun, told: LessonSet) {
  const recall = base.recall, runId = input.runId && !input.shadow ? input.runId : null;
  if (!recall || input.replay || recallPurpose(input.spec?.name ?? input.role) !== "answer") return { hits: [], leads: [] as TurnLead[] };
  const by = { runId, profile: base.profile.id, spec: recall.agent ?? undefined };
  if (runId) await recordRecalls(app, told.ids, { ...by, via: "lesson" });
  const near = passiveRecall(app, { text: input.task.slice(0, ABOUT_CHARS), sourceSpaces: [recall.sourceSpace], spaces: recall.spaces, userId: recall.userId, spec: recall.own, home: recall.sourceSpace, exclude: new Set(told.ids), trace: runId ? (t) => dbLater(() => noteRecallGate(app, runId, "task", t)) : undefined })
    .catch((e) => {
      console.warn("[omem] 给任务带上相关记忆失败：", (e as Error).message);
      return [];
    });
  const task = LEAD_TASKS.has(run.kind ?? "") && typeof run.input.task === "string" && input.task.includes(run.input.task) ? run.input.task : "";
  const [hits, leads] = await Promise.all([near, leadsForTask(app, runId, base, { ...aboutTask(task, setOff(run.kind, run.input)), told: input.task, continuing: !!input.resumeSessionId, section: typeof run.input.section === "string" ? run.input.section : undefined })]);
  if (runId) await recordRecalls(app, hits.map((h) => h.memory.id), { ...by, via: "passive" });
  return { hits, leads };
}

/** Memories close to what the turn is about, for this turn (empty when none pass the gate). */
export async function passiveForTurn(app: App, runId: string, threadId: string, prep: PreparedRun, text: string, continuing: boolean) {
  if (!prep.recall || !text.trim()) return [];
  // A new agent session starts from what its instructions already carry (the preferences and the
  // profile's own experience, runner.standingLessons): those are not repeated, the rest may come.
  const seen = (continuing && passiveSeen.get(threadId)) || new Set<string>(prep.lessonIds);
  passiveSeen.set(threadId, seen);
  try {
    const hits = await passiveRecall(app, { text, sourceSpaces: [prep.recall.sourceSpace], spaces: prep.recall.spaces, userId: prep.recall.userId, spec: prep.recall.own, home: prep.recall.sourceSpace, exclude: seen, trace: (t) => dbLater(() => noteRecallGate(app, runId, "turn", t)) });
    for (const h of hits) seen.add(h.memory.id);
    await recordRecalls(app, hits.map((h) => h.memory.id), { runId, profile: prep.profile.id, spec: prep.recall.agent ?? undefined, via: "passive" });
    return hits;
  } catch (e) {
    console.warn("[omem] 自动带上相关记忆失败：", (e as Error).message);
    return [];
  }
}

/** This turn's memories as the registered memory.passive injection gets them: citations read as they are now, when the message is written. */
export async function turnHits(app: App, hits: Awaited<ReturnType<typeof passiveForTurn>>) {
  return citedHits(app, hits);
}

/** The old wording of the two turn sections; sessions now take them from the registered injections (context-inputs.ts turnRecalled), the injection tests compare against this. */
export async function recalledForTurn(app: App, hits: Awaited<ReturnType<typeof passiveForTurn>>, skillHits: Awaited<ReturnType<typeof skillsForTurn>>, withTools: boolean, tools: ReadonlySet<string>) {
  return [await passiveBlock(hits, "这条消息", withTools, app), withTools && tools.has("read_skill") ? skillBlock(skillHits) : ""].filter(Boolean).join("\n\n");
}
