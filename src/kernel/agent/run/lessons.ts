import { seqMap } from "../../../core/seq.ts";
import { loadRole } from "../load-role.ts";
import { spacesWithCapability } from "../../identity/capabilities.ts";
import type { App } from "../../../core/app.ts";
import type { RoleName } from "../../../core/config.ts";
import { ownFolderNote } from "../../../context/memory/folders.ts";
import { all } from "../../../core/db.ts";
import { personalSpaceId } from "../../../core/users.ts";
import { now } from "../../../core/util.ts";
import { DEFAULT_SPEC_TOOLS, type AgentSpec } from "../prompt/specs.ts";
import { expandTools } from "../../../agents/tool-help.ts";
import { idleMemoriesAside } from "../../../context/memory/idle.ts";
import { nearRows, scanRows } from "../../../context/search/rows/near.ts";
import { embeddingSpaces, embedQuery } from "../../../context/search/vectors/embeddings.ts";
import { asOfContent, memoryWhere, type RunView } from "../../../loops/improve/replay-view.ts";
import { citeText } from "../../../context/sources/links/cite-anchors.ts";
import { privateFilter } from "../../identity/visibility/private.ts";

/**
 * Self-improvement loop: preferences the owner stated and lessons distilled by
 * the dreamer (experience memories) are handed to every future run.
 */
type Lesson = { id: string; kind: string; subject: string; content: string; agent: string | null };

/**
 * Whose own memories a run carries besides the shared ones: its profile's or its role's (`assistant` for the main
 * assistant), and every check's in a review session that covers several (review/sessions.ts).
 */
export const ownNames = (r: { role: string; spec?: { name: string } | null; checks?: readonly string[] }): string[] =>
  r.spec ? [r.spec.name] : r.checks?.length ? [...r.checks] : [r.role];

/** `own`: whose own memories count besides the shared ones (`ownNames`). */
async function lessonRows(app: App, spaceId: string, userId: string, own: readonly string[], view?: RunView) {
  // With review on, only memories the reviewer (or the owner) accepted are handed to every run:
  // a bad lesson repeated in every prompt costs more than a missing one.
  const vetted = app.config.memory.review.enabled ? "and (created_by = 'user' or review_verdict = 'keep')" : "";
  // A replay arm: the lessons as they stood at the question's time, minus what its variant leaves out.
  const w = memoryWhere(view, "memories");
  const allowed = await spacesWithCapability(app, userId, "memories.view");
  const readable = await privateFilter(app, userId, "memories");
  const mine = `agent in (${own.map(() => "?").join(",")})`;
  return (await all<Lesson>(
    app.db,
    // A profile's own experience goes with it whatever space it runs in (an investigator learns from
    // the on-call groups of one project space and is called from the personal space).
    `select id, kind, subject, content, agent from memories where ${view ? w.sql : "status = 'active'"} ${vetted} ${allowed ? "and space_id in (select value from json_each(?))" : ""} and (agent is null or ${mine}) and (
       (kind = 'preference' and space_id in (?, ?) and coalesce(user_id, 'owner') = ?) or (kind = 'experience' and (space_id = ? or ${mine}))
     ) and ${readable.sql} order by kind = 'preference' desc, agent is not null desc, updated_at desc limit 2000`,
    ...(view ? w.params : []),
    ...(allowed ? [JSON.stringify(allowed)] : []),
    ...own,
    personalSpaceId(userId),
    spaceId,
    userId,
    spaceId,
    ...own,
    ...readable.params,
  )).map((r) => ({ ...r, content: asOfContent(view, r.content) }));
}

/**
 * An experience carries its id: the run cites the ones its conclusion rests on (which is how the
 * recall accounting learns they were used) and can correct one that turns out wrong. Preferences
 * are how to work, not something to cite.
 */
const lessonLines = (rows: Lesson[], own: readonly string[]) => {
  const lines = rows.map((r) => `- ${r.kind === "preference" ? "偏好" : `经验 mem:${r.id}`}${!r.agent ? "" : own.length > 1 ? `（${r.agent} 专用）` : "（本档案）"}${r.subject ? `（${r.subject}）` : ""}：${r.content}`);
  if (rows.some((r) => r.kind === "experience")) lines.push("结论用到了哪条经验，照常写它的 mem:<id>；发现哪条不对，用这个编号更正。");
  return lines.join("\n");
};

/** The preferences and experience a run is told, and which memories those are (passive recall and the recall accounting leave them out or count them). */
export type LessonSet = { text: string; ids: string[]; recallNote?: string };

/** Join the precomputed lessons and the folder hint, using the run's actual recall capability. */
export function formatLessons(told: LessonSet, canRecall: boolean): string {
  return [told.text, canRecall && told.recallNote].filter(Boolean).join("\n\n");
}

/** Preferences a conversation carries whatever it turns out to be about. */
const STANDING_PREFS = 60;
/**
 * How much of a profile's own experience a run is told: the closest to its task, or for a conversation,
 * having no task yet, the newest. The rest it looks up by folder, or passive recall brings it when a
 * message or task is close to it.
 */
const OWN_TOLD = 12;
const OWN_PREFS = 16;
/**
 * Shared preferences and experience a task run is told: the closest to the task, at most this many.
 * Like its own experience, only those at or above `memory.lessonFloor` (a summary of a chat is not told how
 * the owner wants refunds calculated because that happened to be the least distant of what there is). On 40 real
 * tasks the ones below it were a quarter of what was told and 2 of the 61 that would have changed a step; telling
 * only the closest three or four would have lost half of those (docs/v2/context/recall.md).
 */
const TASK_LESSONS = 8;
/** A task can be a whole diff; what it is about is at its start. */
export const ABOUT_CHARS = 2000;
/**
 * A task this short reads like a question, and a memory whose question (search/asks) is close to it is let in by that.
 * Against a longer task a question only orders: of 83 memories let in that way on real tasks, one was of any use.
 */
const ASKED_CHARS = 200;

async function lessonSet(app: App, rows: Lesson[], own: readonly string[], left: number, canRecall: boolean, userId: string, view?: RunView): Promise<LessonSet> {
  const folders: string[] = [];
  if (left > 0 && canRecall) {
    const allowed = await spacesWithCapability(app, userId, "memories.view");
    for (const name of own) folders.push(await ownFolderNote(app, name, 12, allowed));
  }
  const where = folders.filter(Boolean).join("\n");
  const note = where ? `你自己的经验还有 ${left} 条没列在这里，按目录放着；做到相关的事时用 recall(folder="目录", query="关键词") 查：\n${where}` : "";
  // The citations of what is told read as they are now (sources/cite-anchors.ts); a replay arm's as they stood then.
  const told = view ? rows : await seqMap(rows, async (r) => ({ ...r, content: await citeText(app, `mem:${r.id}`, r.content, { footer: false }) }));
  return { text: lessonLines(told, own), recallNote: note, ids: rows.map((r) => r.id) };
}

/**
 * With no task in view (a conversation's standing context): every preference, and the profile's own
 * experience while it is small. Shared experience and whatever did not fit reach a turn through
 * passive recall (sessions.ts), which is told these ids so it does not repeat them.
 */
export async function standingLessons(app: App, spaceId: string, userId: string, own: readonly string[], canRecall: boolean): Promise<LessonSet> {
  const rows = await lessonRows(app, spaceId, userId, own);
  const prefs = rows.filter((r) => r.kind === "preference").slice(0, STANDING_PREFS);
  const exp = rows.filter((r) => r.kind === "experience" && r.agent);
  const shown = own.flatMap((n) => exp.filter((r) => r.agent === n).slice(0, OWN_TOLD));
  return lessonSet(app, [...prefs, ...shown], own, exp.length - shown.length, canRecall, userId);
}

/** How long a run being prepared waits for the idle memories. */
const IDLE_WAIT_MS = 10_000;

/**
 * For a task: the profile's or role's own preferences, and of its own experience and the shared lessons
 * the closest to the task (cosine on memory vectors; the newest without vectors). A coder is not told
 * how the owner swipes back on a phone, and an investigator with hundreds of cases is told the ones
 * like this one, not the last ones it wrote.
 * A session of several review checks is told as much of each one's own as that check would be alone.
 */
async function taskLessons(app: App, spaceId: string, userId: string, own: readonly string[], description: string, task: string, canRecall: boolean, view?: RunView): Promise<LessonSet> {
  const rows = await lessonRows(app, spaceId, userId, own, view);
  const mine = rows.filter((r) => r.agent);
  const exp = mine.filter((r) => r.kind === "experience");
  const shared = rows.filter((r) => !r.agent);
  const expOf = (name: string) => exp.filter((r) => r.agent === name);
  const q = shared.length || exp.length ? await embedQuery(app, `${description}\n${task}`.slice(0, ABOUT_CHARS), "query", [spaceId]).catch(() => null) : null;
  // Their vectors are read in the search process, behind whatever its lane is doing: after a restart that is
  // loading every vector, for minutes on a large library. No answer in time (or the process gone) is no reason
  // for the run not to start (one taken back after a restart failed here): they are then read right here.
  const about = { lanes: (["body", "ask"] as const).map(part => ({ kinds: ["memory"], parts: [part], limit: rows.length })), spaces: embeddingSpaces(app, null) ?? undefined, history: !!view,
    among: { sql: "select value from json_each(?)", params: [JSON.stringify(rows.map(r => r.id))] } };
  const [said, asked] = (q ? await nearRows(app, q, about).catch(() => scanRows(app.db, q, about)).catch((e) => {
    console.warn("[omem] 挑经验时没查到向量，按新旧挑：", (e as Error).message);
  }) : undefined)?.map(lane => new Map(lane.map(h => [h.item, h.score]))) ?? [];
  const floor = app.config.memory.lessonFloor;
  // The run is waiting: without an answer in time nothing is left out as idle.
  const idle = new Set((await idleMemoriesAside(app, rows, view?.asOf ?? now(), IDLE_WAIT_MS).catch((e) => {
    console.warn("[omem] 挑经验时没查到哪些一直没用上，这次不按它筛：", (e as Error).message);
    return [];
  })).map(r => r.id));
  const eligible = (r: Lesson) => !idle.has(r.id);
  /** `near` is what lets one in: what it says, or against a short task (or without a vector of its own yet) a question it answers. */
  const closest = (list: Lesson[], n: number) => {
    if (!q) return list.filter(eligible).slice(0, n);
    const scored = list.flatMap((r) => {
      const body = said?.get(r.id) ?? -Infinity, question = asked?.get(r.id) ?? -Infinity, s = Math.max(body, question);
      return s === -Infinity ? [] : [{ r, s, near: body === -Infinity || task.length <= ASKED_CHARS ? s : body }];
    });
    // No vectors yet (just written, or the model changed): the newest, as without a model.
    if (!scored.length) return list.filter(eligible).slice(0, n);
    return scored.filter((x) => x.near >= floor && eligible(x.r)).sort((a, b) => b.s - a.s).slice(0, n).map((x) => x.r);
  };
  const told = own.flatMap((n) => closest(expOf(n), OWN_TOLD));
  const prefs = own.flatMap((n) => mine.filter((r) => r.agent === n && r.kind === "preference" && eligible(r)).slice(0, OWN_PREFS));
  return lessonSet(app, [...prefs, ...told, ...closest(shared, TASK_LESSONS)], own, exp.length - told.length, canRecall, userId, view);
}

type LessonInput = { role: RoleName; spec?: AgentSpec; checks?: readonly string[]; spaceId: string; userId: string; task: string; replay?: ReplayArm };

/** The lessons that bear on a task run (a conversation gets the standing ones instead, see prepareRun). */
export async function lessonsOfTask(app: App, input: LessonInput): Promise<LessonSet> {
  if (input.role === "guest") return { text: "", ids: [] };
  const own = ownNames(input);
  const tools = input.spec ? (input.spec.tools.length ? expandTools(input.spec.tools) : DEFAULT_SPEC_TOOLS) : own.flatMap((n) => loadRole(n, app).tools);
  return taskLessons(app, input.spec?.space && !input.spaceId ? input.spec.space : input.spaceId, input.userId, own,
    input.spec?.description ?? loadRole(input.role, app).description, input.task, tools.includes("recall"), input.replay?.view);
}

/** The ids of the lessons a task run is told (a replay records what the original run had in view). */
export async function lessonIdsForTask(app: App, input: LessonInput) {
  return (await lessonsOfTask(app, input)).ids;
}

export async function lessonsForTask(app: App, input: LessonInput) {
  const told = await lessonsOfTask(app, input);
  return formatLessons(told, true);
}

/**
 * A replay arm: it answers a past question as of its time (`view`), with only these read-only tools,
 * the backend in read-only mode, only the extra MCP servers marked `readOnly`, and the clock set to
 * the question's time. An evaluation arm (evals/run.ts) is one whose view also carries its case's
 * frozen evidence and recording; `roleText` runs it on another version of its role's instructions.
 */
export type ReplayArm = { view: RunView; tools: string[]; roleText?: string; injection?: { collect: Set<string> } | { omit: string } };
