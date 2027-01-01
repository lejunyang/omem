import { seqFilter, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { HttpError, truncate, localStamp } from "../../../core/util.ts";
import { OWNER } from "../../../core/users.ts";
import { getRun, runUser } from "../../../kernel/agent/run/runs.ts";
import { lapseAsk } from "../../../kernel/asks/asks.ts";
import { breaksText } from "../code-lessons.ts";
import { type TaskState, type CodeTask, isLater, ASSISTANT_RETRIES } from "./state.ts";
import { taskLabel, workState, listTasks, getTask, addTask, updateTask, deferTask, lastRound } from "./store.ts";

export {
  type TaskState, type TaskKind, type TaskNote, type CodeTask, type Checkpoint, TASK_STATE_LABEL, stateLabel, isLater, MAX_FOLLOW_DEPTH, POLISH_STAGES,
  MAX_ATTEMPTS, ASSISTANT_RETRIES, type WorkState, type LookState, type RevertOp,
} from "./state.ts";
export {
  workRootOf, workTitle, roundText, isTaskWork, taskLabel, parseTaskRef, workState, setWorkState, clampBudget, estimateBudget, renewBudget, listTasks, recordedTasks,
  getTask, type NewTask, addTask, type TaskPatch, updateTask, retryTask, hasAssistant, toAssistant, handOwnerTasksToFollow, toDecide, ASSISTANT_OVERRULES, overrules,
  notReached, taskForFinding, JOINABLE, joinTask, taskList, followDepth, thirdFixText, deferTask, tasksFromRuling, gitDirOf, commitTaskNumbers, commitsByTask,
  listCheckpoints, startHeads, recordCheckpoint, recordOutsideChanges, headsAt, settleCodingRound, commitTask, attributeCommits, lastRound,
} from "./store.ts";
export { type Patch, WORKTREE, workPatches, fileAt, checkoutOf } from "./patches.ts";
export { scheduleRevert, scheduleWorkRevert, revertLabel, revertsCleanly, applyReverts } from "./reverts.ts";

/**
 * A delegation driven by tasks instead of rounds (docs/v2/loops/coding/coding-loop.md): the work is a list of
 * tasks (T1, T2…), each with what “done” means, its own commits (`Omem-Task: T3` in the message)
 * and its own verification by the check that raised it. Rounds remain as batches: each coding round
 * takes the tasks still to do, and its checkpoint records the work branch afterwards, so any task
 * or any stretch between checkpoints can be looked at, or reverted, on its own.
 *
 * The host keeps the state, the budget and the Git work; splitting, judging and deciding stay with
 * the agents (code-loop.ts runs the reviews and decides what comes next).
 */

// ---- for the coder -------------------------------------------------------------------------------

/** A task some round took but did not finish: that round failed, was stopped or cancelled. */
export async function stranded(app: App, t: CodeTask) {
  if (t.state !== "coding" || !t.coderRun) return false;
  const status = (await one<{ status: string }>(app.db, "select status from runs where id = ?", t.coderRun))?.status;
  return !status || !["queued", "running"].includes(status);
}

/**
 * Tasks a round codes: the ones to do now, any a failed round left half done, and its own when the
 * same run starts over (a restart), marked as taken by this run.
 */
export async function takeTasks(app: App, rootId: string, runId: string): Promise<CodeTask[]> {
  const todo = await seqFilter(await listTasks(app, rootId), async (t) => t.state === "todo" || (t.state === "coding" && (t.coderRun === runId || await stranded(app, t))));
  for (const t of todo) await updateTask(app, rootId, t.seq, { state: "coding", coderRun: runId });
  return seqMap(todo, (t) => getTask(app, rootId, t.seq));
}

/** What a task asks for, as the coder reads it: what done means, where it came from, how it went before. */
export async function taskText(app: App, t: CodeTask) {
  const findings = (await seqMap(t.origin.findings ?? [], (id) => one<{ title: string; detail: string; evidence: string; suggestion: string; owner_suggestion: string | null; file_path: string | null; line: number | null; check_name: string }>(app.db, "select f.title, f.detail, f.evidence, f.suggestion, f.owner_suggestion, f.file_path, f.line, r.check_name from review_findings f join reviews r on r.id = f.review_id where f.id = ?", id))).filter(Boolean);
  const tries = t.notes.filter((n) => ["verify", "revert", "host", "owner", "lead", "consult", "assistant"].includes(n.kind)).slice(-6);
  return [
    `### ${taskLabel(t.seq)} ${t.title}`,
    t.origin.goal ? `任务书目标：${t.origin.goal}` : t.origin.unmapped ? "来源不明：评审问题未对应任务书目标" : "",
    t.doneWhen ? `**完成标准**\n${t.doneWhen}` : "",
    ...findings.map((f) => [
      `评审问题 #${(t.origin.findings ?? [])[findings.indexOf(f)]}（${f!.check_name}${f!.file_path ? `，${f!.file_path}${f!.line ? `:${f!.line}` : ""}` : ""}${breaksText(f!)}）：${f!.title}`,
      f!.detail ? truncate(f!.detail, 2500) : "",
      f!.owner_suggestion?.trim() ? `建议（本人改写，以此为准）：${f!.owner_suggestion.trim()}` : f!.suggestion ? `建议：${f!.suggestion}` : "",
    ].filter(Boolean).join("\n")),
    // The owner's words are often what the task was written from: shown again only when they say more.
    t.createdBy !== "supervisor" && t.origin.note && !(t.doneWhen ?? "").includes(t.origin.note.trim()) ? `**本人的原话**\n${t.origin.note}` : "",
    t.answer ? `**本人的决定**\n${t.answer}` : "",
    tries.length ? `**之前的情况**\n${tries.map((n) => `- ${n.text}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

/**
 * What the owner reads when a task waits on them, as plainly as a review finding: the question, then
 * the task in full (what done means, the finding it came from, each try and what was said about it)
 * and what the coder said last.
 */
export async function ownerQuestionText(app: App, t: CodeTask) {
  const said = t.notes.filter((n) => n.kind === "coder").at(-1);
  return [
    t.question ?? "",
    (await taskText(app, t)).split("\n").slice(1).join("\n").trim(),
    said && !(t.question ?? "").includes(said.text.replace(/^[^：]{0,12}：/, "")) ? `**编码 Agent 最后的说明**\n${said.text}` : "",
  ].filter(Boolean).join("\n\n");
}

/** Owner of the work, for asks and notifications. */
export async function workOwner(app: App, rootId: string, requestedBy?: string) {
  const owner = await runUser(app, rootId);
  if (requestedBy && requestedBy !== OWNER && requestedBy !== owner) throw new HttpError(403, "只能继续自己的交办");
  return owner;
}

/**
 * Who the work waits on now, for the assistant's turn: the tasks it settles itself (each in full) and
 * the questions already with the owner (cards sent, not to be asked again).
 */
export async function waitingText(app: App, rootId: string) {
  const tasks = await listTasks(app, rootId);
  const mine = tasks.filter((t) => t.state === "assistant");
  const later = tasks.filter(isLater);
  const owner = tasks.filter((t) => t.state === "owner");
  return [
    mine.length ? `## 等你处理的修改项（${mine.length} 项，没有问本人）\n\n${(await seqMap(mine, async (t) => `${truncate(await taskText(app, t), 4000)}\n\n停下的原因：${t.question ?? ""}${retriesBy(t) ? `\n你已经让它重做过 ${retriesBy(t)} 次（最多 ${ASSISTANT_RETRIES} 次）。` : ""}`)).join("\n\n")}` : "",
    owner.length ? `## 在等本人决定的修改项（${owner.length} 项，卡片已经发给本人，不要再问）\n\n${owner.map((t) => `- ${taskLabel(t.seq)}「${t.title}」：${truncate(t.question ?? "", 300)}`).join("\n")}` : "",
    later.length ? `## 记成以后再做的（${later.length} 项，不挡这次交付，同一分支的下一次交办会接上）\n\n${later.map((t) => `- ${taskLabel(t.seq)}「${t.title}」`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

const UNFINISHED: TaskState[] = ["todo", "coding", "verify", "disputed", "assistant", "owner"];

/**
 * A new delegation on a branch carries on what earlier confirmed ones there left: their unfinished
 * tasks to do again, those set aside staying set aside (in view, so reviews do not raise them anew,
 * and the owner can take one up). Each old task notes where it went and is carried once.
 */
export async function carryTasks(app: App, rootId: string, from: string[], opts: { viaAssistant?: boolean } = {}): Promise<{ todo: CodeTask[]; later: CodeTask[] }> {
  const out = { todo: [] as CodeTask[], later: [] as CodeTask[] };
  // One that waited on the owner there: with an assistant behind the new work, it looks first
  // (toDecide) — the old question may be settled by now, or be no decision at all (a tool the coder lacked).
  const waiting = (t: CodeTask) =>
    opts.viaAssistant
      ? { state: "assistant" as const, question: `上一次交办里这一项在等本人：${t.question ?? ""}

先看现在还是不是问题、是不是只有本人能定；能定的自己处理，真要本人定的再交给本人（带选项）。`, options: [] }
      : { state: "owner" as const, question: t.question ?? undefined, options: t.options };
  for (const old of [...from].reverse()) {
    for (const t of await listTasks(app, old)) {
      if (t.notes.some((n) => n.kind === "host" && n.text.startsWith("接到交办")) || !(UNFINISHED.includes(t.state) || isLater(t))) continue;
      const later = isLater(t);
      const n = await addTask(app, rootId, {
        title: t.title,
        doneWhen: truncate((await taskText(app, t)).split("\n").slice(1).join("\n").trim(), 4000),
        kind: t.kind,
        origin: { carried: { work: old, seq: t.seq }, ...(t.origin.files ? { files: t.origin.files } : {}), ...(t.origin.note ? { note: t.origin.note } : {}) },
        ...(t.state === "owner" && !later ? waiting(t) : {}),
      }, "host");
      // Its card on the old work is not the place to answer any more.
      if (t.state === "owner" && !later) {
        const oldAsk = ((await workState(app, old)).asks ?? {})[String(t.seq)];
        if (oldAsk) await lapseAsk(app, oldAsk, `这一项接到了交办 ${rootId}（${taskLabel(n.seq)}）`);
      }
      if (later) out.later.push(await deferTask(app, rootId, n.seq, t.answer ?? "上一次交办记成以后再做", { by: "host", kind: "host", text: `上一次交办（${old} 的 ${taskLabel(t.seq)}）记成以后再做的` }));
      else out.todo.push(n);
      await updateTask(app, old, t.seq, later ? {} : { state: "wontdo" }, { by: "host", kind: "host", text: `接到交办 ${rootId} 的 ${taskLabel(n.seq)}` });
    }
  }
  return out;
}

/**
 * The stage review the requirement's own tasks were last all done at (WorkState.deliverableAt), given
 * this one is `stage`: kept while they stay done, none while one is open again (the owner added to the
 * requirement), so reviews that only polish are counted from when it was done as it stands.
 */
export async function deliverableStage(app: App, rootId: string, stage: number, checksPass: boolean): Promise<number | null> {
  const own = (await listTasks(app, rootId)).filter((t) => t.kind !== "fix");
  if (!own.length || !own.every((t) => ["done", "wontdo", "reverted"].includes(t.state))) return null;
  return (await workState(app, rootId)).deliverableAt ?? (checksPass ? stage : null);
}

/**
 * What the delegation was for and how far it got, for the assistant's turn when the work stops: the
 * request as given, the requirement's own tasks against the review fixes, and how many rounds it took.
 */
export async function goalText(app: App, rootId: string) {
  const root = await getRun(app, rootId);
  const tasks = await listTasks(app, rootId);
  const own = tasks.filter((t) => t.kind !== "fix");
  const fixes = tasks.filter((t) => t.kind === "fix");
  const count = (l: CodeTask[], f: (t: CodeTask) => boolean) => l.filter(f).length;
  const w = await workState(app, rootId);
  const unfinished = own.filter((t) => !["done", "wontdo", "reverted"].includes(t.state));
  const progress = [
    `- 需求拆出的修改项：完成 ${count(own, (t) => t.state === "done")} / ${own.length}${unfinished.length ? `（没完成：${unfinished.map((t) => `${taskLabel(t.seq)}「${truncate(t.title, 60)}」`).join("、")}）` : ""}`,
    `- 评审提的修改项：${fixes.length} 项，完成 ${count(fixes, (t) => t.state === "done")}，以后再做 ${count(fixes, isLater)}，待做 ${count(fixes, (t) => t.state === "todo")}；其中修了又修的 ${count(fixes, (t) => !!t.origin.follows)} 项`,
    `- 第 ${(await lastRound(app, rootId)).input.round ?? 1} 轮，阶段评审 ${(w.stages ?? []).length} 次${w.deliverableAt != null ? `（第 ${w.deliverableAt + 1} 次时需求就做完了）` : ""}${w.delivered?.length ? `；推送过 ${w.delivered.length} 次，最近 ${localStamp(w.delivered.at(-1)!.at, app.config.timezone)}` : ""}`,
  ];
  return `## 这次交办原来要的\n\n${truncate(String(root.input.task ?? root.title), 3000)}\n\n## 进展\n\n${progress.join("\n")}`;
}

/** Times the assistant sent the task back to be done again (settle_code_task retry). */
export const retriesBy = (t: CodeTask) => t.notes.filter((n) => n.kind === "assistant" && n.text.startsWith("重做")).length;
