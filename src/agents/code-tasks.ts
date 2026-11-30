import { longTaskForRun, signalCodeWork } from "./supervisor-code.ts";
import { checkCheckpoint, checkTaskDuration } from "./drift.ts";
import { commitWorktree } from "./member-git.ts";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { App } from "../core/app.ts";
import { all, one, run } from "../core/db.ts";
import { fetchBranchAsync, git, resolveRef } from "../core/git.ts";
import { HttpError, newId, now, truncate, localStamp } from "../core/util.ts";
import { OWNER } from "../core/users.ts";
import type { FindingRow, LeadResult } from "./review.ts";
import { getRun, runUser, setRunOutput, type Run } from "./runs.ts";
import { lapseAsk } from "./asks.ts";
import type { WorktreeRef } from "./worktree-index.ts";
import { assertOwnRange, changeBase, withDiffBase } from "./code-branch.ts";
import { workDirOf } from "./workspaces.ts";

/**
 * A delegation driven by tasks instead of rounds (docs/v2/coding-loop.md): the work is a list of
 * tasks (T1, T2…), each with what “done” means, its own commits (`Omem-Task: T3` in the message)
 * and its own verification by the check that raised it. Rounds remain as batches: each coding round
 * takes the tasks still to do, and its checkpoint records the work branch afterwards, so any task
 * or any stretch between checkpoints can be looked at, or reverted, on its own.
 *
 * The host keeps the state, the budget and the Git work; splitting, judging and deciding stay with
 * the agents (code-loop.ts runs the reviews and decides what comes next).
 */

/**
 * disputed: the coder objects to a finding its check still insists on; review-lead rules (code-loop.ts).
 * Two states wait on someone, each on one party only: assistant — the assistant that started the work
 * (held up, failed too often, never reached, no ruling), which settles it or passes it on; owner — a
 * decision only the owner makes, always with options. Work started on the web has no assistant.
 */
export type TaskState = "todo" | "coding" | "verify" | "disputed" | "done" | "assistant" | "owner" | "wontdo" | "reverted";
/** build: split from the request; fix: from a review finding; owner: the owner's words; redo: again after a revert. */
export type TaskKind = "build" | "fix" | "owner" | "redo";
export type TaskNote = { at: string; by: string; text: string; kind: "coder" | "verify" | "owner" | "revert" | "lead" | "host" | "consult" | "assistant" };
export type CodeTask = {
  id: number;
  workId: string;
  seq: number;
  title: string;
  doneWhen: string;
  kind: TaskKind;
  /**
   * later: set aside (state wontdo) — not done, not holding the work up, taken up again by the next
   * delegation on the branch; follows: the task this one is a follow-up fix of (it did not come out
   * right or broke something); carried: the task of an earlier delegation it continues.
   */
  origin: { unmapped?: boolean; questionId?: string; startedAt?: string; finishedAt?: string; slow?: boolean; goal?: string; deadline?: string; findings?: number[]; note?: string; redoOf?: number; files?: string[]; later?: boolean; follows?: number; carried?: { work: string; seq: number }; decision?: string; item?: string };
  state: TaskState;
  question: string | null;
  options: string[];
  answer: string | null;
  /** The review check that verifies it (the one that raised its finding); none: the next stage review covers it. */
  verifier: string | null;
  coderRun: string | null;
  attempts: number;
  reverts: number;
  commits: Record<string, string[]>;
  checkpoint: number | null;
  notes: TaskNote[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};
export type Checkpoint = { seq: number; heads: Record<string, string>; tasks: number[]; by: string; label: string; createdAt: string };

export const TASK_STATE_LABEL: Record<TaskState, string> = { todo: "待做", coding: "编码中", verify: "待验证", disputed: "裁决中", done: "已完成", assistant: "等助手处理", owner: "等你决定", wontdo: "不做", reverted: "已回退" };
/** How a task's state reads: one set aside for later is not the same as one dropped. */
export const stateLabel = (t: Pick<CodeTask, "state" | "origin">) => (isLater(t) ? "以后再做" : TASK_STATE_LABEL[t.state]);
export const isLater = (t: Pick<CodeTask, "state" | "origin">) => t.state === "wontdo" && !!t.origin.later;
/**
 * How deep a chain of follow-up fixes may go on its own: a fix of a fix (depth 2) is still made; a
 * finding on that goes to the assistant, which decides whether the part is worth more rounds.
 */
export const MAX_FOLLOW_DEPTH = 2;
/** Code lines changed in a delegation from which the simplify check looks once without being asked. */
export const SIMPLIFY_LINES = 40;
/** Stage reviews that may go on finding only review fixes after the requirement was done, before the loop stops for the assistant. */
export const POLISH_STAGES = 3;
/** After this many failed tries (or rounds that never got to it) a task goes to the assistant that started the work. */
export const MAX_ATTEMPTS = 3;
/** How many times the assistant may send one task back to be done again before only the owner can. */
export const ASSISTANT_RETRIES = 2;

/**
 * What the loop keeps on the delegation's first run (`output.work`): the round it may go up to
 * without the owner (`until`) and the size of one budget, pause, the review sessions kept per check,
 * where the last stage review stopped, reverts waiting for the next round, each viewer's last seen
 * checkpoint, and the asks open for owner questions.
 */
export type WorkState = {
  /** The AI the owner switched the work to (continue_code_run's execution / review_execution): the rounds after it use it. */
  execution?: import("./execution.ts").Execution;
  reviewExecution?: import("./execution.ts").Execution;
  budget: number;
  /** owner: given when delegating (the coder's estimate does not replace it). */
  budgetBy?: "owner" | "coder";
  until: number;
  /** The round the owner last had a say at (renewBudget): how far the loop has gone on its own is counted from it. */
  since?: number;
  /** Why the loop last stopped at its rounds (code-loop.ts extendBudget), as told to the owner. */
  stopWhy?: string | null;
  paused?: string | null;
  sessions?: Record<string, { id: string; used?: number }>;
  stageAt?: number | null;
  stages?: number[];
  reverts?: RevertOp[];
  viewed?: Record<string, number>;
  asks?: Record<string, string>;
  /** A second look at the last stage by other models, beside the next round (code-overlap.ts); cleared when it is done. */
  look?: LookState | null;
  /** The model each check's second look uses in this work, chosen once so its session goes on. */
  lookAI?: Record<string, { profile: string; model?: string; effort?: string }>;
  /**
   * The requirement's own tasks were all done at this stage review (index into `stages`): from here
   * on what is left are review fixes, and the work can be delivered (pushed, tried) before they are.
   */
  deliverableAt?: number | null;
  /** The card that asked the owner, at that point, whether to push before the rest is done. */
  deliverAsk?: string | null;
  /** The stage review the loop last paused at because only review fixes went on (POLISH_STAGES). */
  polishAt?: number | null;
  /** Pushes while the work went on (deliverWork): what went out, to be tried before the work ends. */
  delivered?: { at: string; branches: { space: string; branch: string; head: string }[] }[];
};

/** The stage a second look reads (the reviewed round, its commits) and which checks look again. */
export type LookState = { run: string; round: number; stage: number; since?: Record<string, string>; heads: Record<string, string>; checks: { name: string; focus: string }[] };

/**
 * Something to take back before the next round codes, each as a commit of its own: a task's commits,
 * everything after a checkpoint, one file as it was at a revision, or one hunk of a diff.
 */
export type RevertOp = { reason: string; by: string } & (
  | { seq: number; checkpoint?: undefined; file?: undefined; patch?: undefined }
  | { checkpoint: number; seq?: undefined; file?: undefined; patch?: undefined }
  | { file: { space: string; path: string; rev: string }; seq?: undefined; checkpoint?: undefined; patch?: undefined }
  | { patch: { space: string; text: string }; seq?: undefined; checkpoint?: undefined; file?: undefined }
);

type Row = {
  id: number; work_id: string; seq: number; title: string; done_when: string; kind: TaskKind; origin: string; state: TaskState;
  question: string | null; options: string | null; answer: string | null; verifier: string | null; coder_run: string | null;
  attempts: number; reverts: number; commits: string; checkpoint: number | null; notes: string; created_by: string; created_at: string; updated_at: string;
};
const toTask = (r: Row): CodeTask => ({
  id: r.id, workId: r.work_id, seq: r.seq, title: r.title, doneWhen: r.done_when, kind: r.kind, origin: JSON.parse(r.origin), state: r.state,
  question: r.question, options: r.options ? JSON.parse(r.options) : [], answer: r.answer, verifier: r.verifier, coderRun: r.coder_run,
  attempts: r.attempts, reverts: r.reverts, commits: JSON.parse(r.commits), checkpoint: r.checkpoint, notes: JSON.parse(r.notes),
  createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

// ---- the work a run belongs to -------------------------------------------------------------------

/** The first run of the delegation a code or review run belongs to. */
export function workRootOf(app: App, runId: string): string {
  const r = getRun(app, runId);
  if (r.kind === "review" && typeof r.input.codeRunId === "string") return workRootOf(app, r.input.codeRunId);
  return String(r.input.continueFrom ?? r.id);
}

/**
 * What the owner knows the work by: the delegation's own title, which its first run carries. A later
 * round is titled by what it does (“交办第 3 轮：修改项 T2”), which five delegations a day share.
 */
export function workTitle(app: App, runId: string): string {
  const id = one<{ id: string }>(app.db, "select id from runs where id = ?", runId)?.id;
  if (!id) return "";
  return one<{ title: string }>(app.db, "select title from runs where id = ?", workRootOf(app, id))?.title ?? getRun(app, id).title;
}
/** “第 3 轮” for a later round of the work, nothing for its first: said in the text, not the title. */
export function roundText(r: Run): string {
  const n = Number((r.input as { round?: number }).round ?? 1);
  return n > 1 ? `第 ${n} 轮` : "";
}

/** Whether a delegation is driven by tasks (set when it was started; older ones keep rounds). */
export function isTaskWork(app: App, runId: string): boolean {
  const id = one<{ id: string }>(app.db, "select id from runs where id = ?", runId)?.id;
  if (!id) return false;
  return !!getRun(app, workRootOf(app, id)).input.taskMode;
}

export const taskLabel = (seq: number) => `T${seq}`;
/** “T3”, “t3”, “3” or 3. */
export function parseTaskRef(ref: string | number): number {
  const n = typeof ref === "number" ? ref : Number(/^\s*[Tt]?(\d+)\s*$/.exec(ref)?.[1]);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(400, `修改项编号写成 T1、T2 这样：${ref}`);
  return n;
}

export function workState(app: App, rootId: string): WorkState {
  const root = getRun(app, rootId);
  const w = root.output.work as WorkState | undefined;
  if (w) return w;
  const given = Number(root.input.maxRounds) || null;
  const budget = clampBudget(app, given);
  return { budget, until: budget, ...(given ? { budgetBy: "owner" as const } : {}) };
}
export function setWorkState(app: App, rootId: string, patch: Partial<WorkState>): WorkState {
  const next = { ...workState(app, rootId), ...patch };
  setRunOutput(app, rootId, { work: next });
  return next;
}

/** A budget in rounds: what was asked for, else what the coder estimated, never more than the cap. */
export function clampBudget(app: App, rounds: number | undefined | null) {
  const cap = app.config.agents.autoAdvance.codeRoundsMax;
  const n = rounds && Number.isFinite(rounds) ? Math.round(rounds) : app.config.agents.autoAdvance.codeRounds;
  return Math.max(1, Math.min(cap, n));
}

/** The coder's estimate of how many rounds the work takes, unless the owner gave a budget. */
export function estimateBudget(app: App, rootId: string, rounds: number) {
  const w = workState(app, rootId);
  if (w.budgetBy === "owner") return w;
  const budget = clampBudget(app, rounds);
  return setWorkState(app, rootId, { budget, budgetBy: "coder", until: w.until > w.budget ? Math.max(budget, w.until) : budget });
}

/** The owner acted (answered, added a task, said go on): from the current round there is a whole budget again. */
export function renewBudget(app: App, rootId: string, round: number) {
  const w = workState(app, rootId);
  return setWorkState(app, rootId, { until: Math.max(w.until, round + w.budget), paused: null, since: round, stopWhy: null });
}

// ---- tasks ----------------------------------------------------------------------------------------

export function listTasks(app: App, rootId: string): CodeTask[] {
  return ownCommits(app, rootId, recordedTasks(app, rootId));
}
/** Stored task history; listing progress does not inspect the live Git worktree. */
export function recordedTasks(app: App, rootId: string): CodeTask[] {
  return all<Row>(app.db, "select * from code_tasks where work_id = ? order by seq", rootId).map(toTask);
}
export function getTask(app: App, rootId: string, seq: number): CodeTask {
  const r = one<Row>(app.db, "select * from code_tasks where work_id = ? and seq = ?", rootId, seq);
  if (!r) throw new HttpError(404, `这次交办没有修改项 ${taskLabel(seq)}`);
  return ownCommits(app, rootId, [toTask(r)])[0];
}

/**
 * The first round of a delegation on a reused branch used to give its only task every commit
 * since the branch's old local commit, the ones its sync pulled from origin included. A commit
 * the comparison base already contains is not the work's: it is left out wherever tasks are read
 * (shown, reverted).
 */
function ownCommits(app: App, rootId: string, tasks: CodeTask[]): CodeTask[] {
  if (!tasks.some((t) => Object.values(t.commits).some((l) => l.length))) return tasks;
  const root = one<{ output: string }>(app.db, "select output from runs where id = ?", rootId);
  if (!root) return tasks;
  const wts = ((JSON.parse(root.output) as { worktrees?: WorktreeRef[] }).worktrees ?? []).map((w) => withDiffBase(app, rootId, w));
  for (const wt of wts) {
    const listed = [...new Set(tasks.flatMap((t) => t.commits[wt.space] ?? []))];
    const dir = wt.commits && wt.diffBase && listed.length ? gitDirOf(app, wt) : null;
    if (!dir) continue;
    const base = changeBase(dir, wt, tipRef(wt));
    const after = git(dir, ["rev-list", "--ignore-missing", "--stdin"], `${[...listed, `^${base}`].join("\n")}\n`);
    if (!after.ok) continue;
    const keep = new Set(after.stdout.split("\n").map((l) => l.trim()).filter(Boolean));
    for (const t of tasks) if (t.commits[wt.space]) t.commits[wt.space] = t.commits[wt.space].filter((c) => keep.has(c));
  }
  return tasks;
}

export type NewTask = { title: string; doneWhen?: string; kind: TaskKind; origin?: CodeTask["origin"]; state?: TaskState; question?: string; options?: string[]; verifier?: string | null };
export function addTask(app: App, rootId: string, t: NewTask, by: string): CodeTask {
  const seq = (one<{ n: number | null }>(app.db, "select max(seq) as n from code_tasks where work_id = ?", rootId)?.n ?? 0) + 1;
  const at = now();
  const task = !t.origin?.goal && t.kind !== "fix" ? longTaskForRun(app, rootId) : null;
  const origin = task ? { ...t.origin, goal: getRun(app, rootId).input.goal ?? task.goal } : t.origin;
  run(app.db, "insert into code_tasks(work_id, seq, title, done_when, kind, origin, state, question, options, verifier, created_by, created_at, updated_at) values(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    rootId, seq, truncate(t.title.trim(), 200), (t.doneWhen ?? "").trim(), t.kind, JSON.stringify(origin ?? {}), t.state ?? "todo", t.question ?? null, t.options?.length ? JSON.stringify(t.options) : null, t.verifier ?? null, by, at, at);
  app.emit({ type: "changed", entity: "code-task", id: rootId });
  return getTask(app, rootId, seq);
}

export type TaskPatch = Partial<Pick<CodeTask, "title" | "doneWhen" | "origin" | "state" | "question" | "options" | "answer" | "verifier" | "coderRun" | "attempts" | "reverts" | "commits" | "checkpoint">>;
export function updateTask(app: App, rootId: string, seq: number, patch: TaskPatch, note?: Omit<TaskNote, "at">): CodeTask {
  const t = getTask(app, rootId, seq);
  const next = { ...t, ...patch };
  const supervised = longTaskForRun(app, rootId);
  const newQuestion = next.state === "assistant" && (!next.origin.questionId || t.state !== "assistant" || next.question !== t.question || JSON.stringify(next.options) !== JSON.stringify(t.options));
  if (supervised && newQuestion) next.origin = { ...next.origin, questionId: newId("q") };
  if (supervised && next.state !== t.state) {
    if (next.state === "coding" && !t.origin.startedAt) next.origin = { ...next.origin, startedAt: now() };
    if (next.state === "done") next.origin = { ...next.origin, finishedAt: now() };
  }
  const notes = note ? [...t.notes, { at: now(), ...note }] : t.notes;
  run(app.db, "update code_tasks set title=?, done_when=?, origin=?, state=?, question=?, options=?, answer=?, verifier=?, coder_run=?, attempts=?, reverts=?, commits=?, checkpoint=?, notes=?, updated_at=? where id=?",
    next.title, next.doneWhen, JSON.stringify(next.origin), next.state, next.question, next.options.length ? JSON.stringify(next.options) : null, next.answer, next.verifier, next.coderRun, next.attempts, next.reverts, JSON.stringify(next.commits), next.checkpoint, JSON.stringify(notes), now(), t.id);
  app.emit({ type: "changed", entity: "code-task", id: rootId });
  const updated = getTask(app, rootId, seq);
  if (supervised) {
    const events: string[] = [];
    if (next.attempts >= MAX_ATTEMPTS && next.attempts > t.attempts) events.push(`已尝试 ${next.attempts} 次`);
    if (next.reverts > t.reverts || next.state === "reverted" && t.state !== "reverted") events.push("已回退");
    if (next.origin.follows !== t.origin.follows && followDepth(app, rootId, seq) > MAX_FOLLOW_DEPTH) events.push("跟进修复超过两层");
    if (!t.origin.slow && next.state !== t.state && next.state === "done") {
      const slow = checkTaskDuration(app, updated);
      if (slow) events.push(slow);
    }
    if (events.length || next.state === "done" && t.state !== "done")
      signalCodeWork(app, rootId, `T${seq} ${next.title}：${events.join("；") || "已完成"}`, !!events.length);
    if (newQuestion)
      signalCodeWork(app, rootId, `修改项问题 task:${updated.id}:${updated.origin.questionId} · T${seq} ${next.title}\n${next.question}\n${next.options.join(" / ")}`);
  }
  return updated;
}

/**
 * A task that did not come out right goes back to be done again; after MAX_ATTEMPTS it goes to the
 * initiating assistant to investigate; the rest of the work goes on.
 */
export function retryTask(app: App, rootId: string, seq: number, note: Omit<TaskNote, "at">): CodeTask {
  const t = getTask(app, rootId, seq);
  const attempts = t.attempts + 1;
  if (attempts >= MAX_ATTEMPTS) return toAssistant(app, rootId, seq, `改了 ${attempts} 次，验证还是没通过（每次的意见在“之前的情况”里）。`, note, { attempts });
  return updateTask(app, rootId, seq, { attempts, state: "todo" }, note);
}

/** The work reports to an assistant (it was delegated from a conversation), which settles what holds a task up. */
export function hasAssistant(app: App, rootId: string) {
  return !!(lastRound(app, rootId).output as { codeChain?: unknown }).codeChain || !!longTaskForRun(app, rootId);
}

/**
 * A task the coder and the checks cannot move on goes to the assistant that started the work, with
 * what happened (`why`, facts only); with no assistant (started on the web), to the owner.
 */
export function toAssistant(app: App, rootId: string, seq: number, why: string, note?: Omit<TaskNote, "at">, patch: TaskPatch = {}): CodeTask {
  if (hasAssistant(app, rootId)) return updateTask(app, rootId, seq, { ...patch, state: "assistant", question: why, options: [] }, note);
  return updateTask(app, rootId, seq, { ...patch, state: "owner", question: why, options: [RETRY_AS_ASKED] }, note);
}
const RETRY_AS_ASKED = "按原来的要求再做一次";

/**
 * Work that reported to no assistant (a study's fixes, a delegation from the web) asked the owner what an
 * assistant settles first. Once a follow-up takes the work on, those tasks go to it and the owner's cards
 * close; what the follow-up cannot settle it passes on to the owner. Returns how many tasks moved.
 */
export function handOwnerTasksToFollow(app: App, rootId: string) {
  if ((lastRound(app, rootId).output as { codeChain?: unknown }).codeChain || !longTaskForRun(app, rootId)) return 0;
  const asks = { ...(workState(app, rootId).asks ?? {}) };
  let moved = 0;
  for (const t of listTasks(app, rootId).filter(x => x.state === "owner")) {
    const card = asks[String(t.seq)];
    // An answer already given is the owner's: it is being applied.
    if (card && one(app.db, "select 1 from asks where id=? and status='answered'", card)) continue;
    if (card) lapseAsk(app, card, "交给跟进助手先判断");
    delete asks[String(t.seq)];
    updateTask(app, rootId, t.seq, { state: "assistant", options: t.options.filter(o => o !== RETRY_AS_ASKED) },
      { by: "host", kind: "host", text: "交给了跟进，这一项先由跟进助手判断" });
    moved++;
  }
  if (moved) setWorkState(app, rootId, { asks });
  return moved;
}

/**
 * The coder thinks a task needs the owner's call (a question with options): the assistant that
 * started the work looks first — it decides what the requirement, the review or the owner's earlier
 * words already settle, and passes on (settle_code_task owner) only what it cannot. Asking the owner
 * and waking the assistant for the same task at once had the assistant answer a card the owner had
 * just received. With no assistant (started on the web), the owner is asked.
 */
export function toDecide(app: App, rootId: string, seq: number, q: { question: string; options: string[]; why: string; from?: string }, note?: Omit<TaskNote, "at">): CodeTask {
  if (longTaskForRun(app, rootId)) return updateTask(app, rootId, seq, { state: "assistant", question: q.question, options: q.options }, note);
  if (!hasAssistant(app, rootId)) return updateTask(app, rootId, seq, { state: "owner", question: q.question, options: q.options }, note);
  // The assistant set this part aside ASSISTANT_OVERRULES times and it is raised again: the owner settles it.
  const overruled = overrules(app, rootId, seq);
  if (overruled >= ASSISTANT_OVERRULES) {
    return updateTask(app, rootId, seq, { state: "owner", question: `${q.question}\n\n（助手已经 ${overruled} 次驳回或放下这一处，${q.from ?? "评审"}仍要改；双方的理由在“之前的情况”里。）`, options: q.options }, note);
  }
  const proposed = `${q.from ?? "编码 Agent"}认为要本人决定：${q.question}\n给的做法：${q.options.join(" / ")}\n原因：${q.why}${overruled ? `\n你之前已经驳回或放下过这一处 ${overruled} 次（理由在“之前的情况”里）；再放下一次之后它再被提出就直接问本人。` : ""}\n\n先看原需求、本人之前的话、既有约定和评审意见能不能定：能定就 retry（写清怎么做）、later 或 skip（写理由）；确实要本人取舍才 owner（可以沿用上面的问题和做法）。`;
  return updateTask(app, rootId, seq, { state: "assistant", question: proposed, options: q.options }, note);
}

/** Times the assistant may set one part aside (skip / later) before it is raised to the owner when raised again. */
export const ASSISTANT_OVERRULES = 2;

/** What the assistant set aside on this part: its skip / later notes on the task and the ones it follows. */
export function overrules(app: App, rootId: string, seq: number): number {
  let n = 0;
  const seen = new Set<number>();
  for (let t: CodeTask | null = getTask(app, rootId, seq); t && !seen.has(t.seq); ) {
    seen.add(t.seq);
    n += t.notes.filter((x) => x.kind === "assistant" && /^(不做|以后再做)：/.test(x.text)).length;
    const up: number | undefined = t.origin.follows;
    t = up && one(app.db, "select 1 from code_tasks where work_id = ? and seq = ?", rootId, up) ? getTask(app, rootId, up) : null;
  }
  return n;
}

const NOT_REACHED = "轮编码 Agent 停下时还没做这一项";

/**
 * A round ended before its coder got to a task (no commit, no finish_task or report_task): not a try
 * that failed, so it waits for the next round as it was. A task left alone round after round is
 * stuck on something nobody said: it goes to whoever started the work, like one held up (blocked).
 */
export function notReached(app: App, rootId: string, seq: number, round: number): CodeTask {
  const t = getTask(app, rootId, seq);
  const note = { by: "host", kind: "host" as const, text: `第 ${round} ${NOT_REACHED}` };
  let times = 1;
  for (const n of [...t.notes].reverse()) {
    if (n.kind === "host" && n.text.endsWith(NOT_REACHED)) times++;
    else if (n.kind !== "host") break;
  }
  if (times < MAX_ATTEMPTS) return updateTask(app, rootId, seq, { state: "todo" }, note);
  return toAssistant(app, rootId, seq, `编码 Agent 连续 ${times} 轮都没做到这一项，也没有用 report_task 说明为什么：可能太大（该拆开）、说得不清楚，或者依赖别的项。`, note);
}

/** A finding taken up as a task: its check verifies it, the finding remembers the task. */
export function taskForFinding(app: App, rootId: string, f: { id: number; title: string; suggestion: string; owner_suggestion?: string | null; check_name: string; file_path: string | null }, by: string, owner?: { question: string; options: string[] }, goal?: string): CodeTask {
  const existing = one<{ task_id: number | null }>(app.db, "select task_id from review_findings where id = ?", f.id)?.task_id;
  if (existing) {
    const t = one<Row>(app.db, "select * from code_tasks where id = ?", existing);
    if (t && t.work_id === rootId) return toTask(t);
  }
  const t = addTask(app, rootId, {
    title: f.title,
    doneWhen: f.owner_suggestion?.trim() || f.suggestion,
    kind: "fix",
    origin: { findings: [f.id], ...(goal ? { goal } : longTaskForRun(app, rootId) ? { unmapped: true } : {}), ...(f.file_path ? { files: [f.file_path] } : {}) },
    verifier: f.check_name,
    ...(owner ? { state: "owner", question: owner.question, options: owner.options } : {}),
  }, by);
  if (t.origin.unmapped) signalCodeWork(app, rootId, `T${t.seq} ${t.title} 来源不明：评审问题 #${f.id} 未对应任务书目标`, true);
  run(app.db, "update review_findings set task_id = ?, decision = coalesce(decision, 'fix') where id = ?", t.id, f.id);
  return t;
}

/** States a later finding can still join: the task is not settled yet. */
export const JOINABLE: TaskState[] = ["todo", "coding", "verify", "disputed", "assistant", "owner"];

/**
 * A finding that restates a task the work already has (review-lead merged it there): the task
 * gains it, no second task asks the same. A settled task does not: a problem still there after
 * it is a new task.
 */
export function joinTask(app: App, rootId: string, findingId: number, seq: number): CodeTask {
  const t = getTask(app, rootId, seq);
  if (!JOINABLE.includes(t.state)) throw new HttpError(400, `${taskLabel(seq)} 现在是“${TASK_STATE_LABEL[t.state]}”，不能再并进去；问题还在就接受为新的一项，在 note 里写是哪一项没改好`);
  const findings = [...new Set([...(t.origin.findings ?? []), findingId])];
  run(app.db, "update code_tasks set origin = ?, updated_at = ? where id = ?", JSON.stringify({ ...t.origin, findings }), now(), t.id);
  run(app.db, "update review_findings set task_id = ?, decision = coalesce(decision, 'fix') where id = ?", t.id, findingId);
  app.emit({ type: "changed", entity: "code-task", id: rootId });
  return getTask(app, rootId, seq);
}

/** The work's tasks as checks and review-lead read them: label, state, title. */
export const taskList = (app: App, rootId: string) => listTasks(app, rootId).map((t) => `- ${taskLabel(t.seq)} [${stateLabel(t)}]${t.origin.follows ? `（接着 ${taskLabel(t.origin.follows)}）` : ""} ${t.title}${t.origin.goal ? `（任务书：${t.origin.goal}）` : t.origin.unmapped ? "（来源不明）" : ""}${setAsideWhy(t)}`).join("\n");

/** Why the assistant set a task aside, for the reviews: they raise it again only with something new. */
function setAsideWhy(t: CodeTask) {
  if (t.state !== "wontdo") return "";
  const n = [...t.notes].reverse().find((x) => x.kind === "assistant" && /^(不做|以后再做)：/.test(x.text));
  return n ? `（助手${n.text.startsWith("不做") ? "驳回" : "放下"}：${truncate(n.text.replace(/^[^：]+：/, ""), 160)}）` : "";
}

/** How many follow-up fixes deep a task is: 0 for one of its own, 1 for a fix of it, 2 for a fix of that… */
export function followDepth(app: App, rootId: string, seq: number): number {
  let depth = 0;
  const seen = new Set<number>();
  for (let t = getTask(app, rootId, seq); t.origin.follows && !seen.has(t.seq); depth++) {
    seen.add(t.seq);
    const next = one<Row>(app.db, "select * from code_tasks where work_id = ? and seq = ?", rootId, t.origin.follows);
    if (!next) return depth + 1;
    t = toTask(next);
  }
  return depth;
}

/** The lead sees the whole chain before deciding whether this spot needs a different approach. */
export function thirdFixText(app: App, rootId: string): string {
  const tasks = listTasks(app, rootId);
  const bySeq = new Map(tasks.map((t) => [t.seq, t]));
  const chains = tasks.filter((t) => followDepth(app, rootId, t.seq) >= 3).map((t) => {
    const chain: string[] = [];
    const seen = new Set<number>();
    for (let at: CodeTask | undefined = t; at && !seen.has(at.seq); at = at.origin.follows ? bySeq.get(at.origin.follows) : undefined) {
      seen.add(at.seq);
      chain.unshift(`${taskLabel(at.seq)} ${at.title}`);
    }
    return `- ${chain.join(" → ")}`;
  });
  return chains.length ? `## 已经修到第三次的位置\n\n${chains.join("\n")}` : "";
}

/** Set a task aside: it does not hold the work up, and the next delegation on the branch takes it up again. */
export function deferTask(app: App, rootId: string, seq: number, why: string, note: Omit<TaskNote, "at">): CodeTask {
  const t = getTask(app, rootId, seq);
  return updateTask(app, rootId, seq, { state: "wontdo", answer: why, origin: { ...t.origin, later: true } }, note);
}

/**
 * The tasks review-lead's ruling makes of a stage's findings (accepted ones; every open one when it
 * gave none): each a task its check verifies; set aside when the lead deferred it; a follow-up of the
 * task it names, and past MAX_FOLLOW_DEPTH handed to the assistant instead of coded again.
 */
export function tasksFromRuling(app: App, rootId: string, findings: (FindingRow & { check_name: string })[], lead: Pick<LeadResult, "by" | "owner" | "follows" | "goals">): CodeTask[] {
  const made: CodeTask[] = [];
  for (const f of findings) {
    const take = lead.by === "lead" ? f.state === "accepted" : f.state === "open" || f.state === "accepted";
    if (!take) continue;
    const owner = f.decision === "later" ? undefined : lead.owner?.[String(f.id)];
    const follows = lead.follows?.[String(f.id)];
    const existed = !!one(app.db, "select 1 from review_findings where id = ? and task_id is not null", f.id);
    const parent = follows && one(app.db, "select 1 from code_tasks where work_id=? and seq=?", rootId, follows) ? getTask(app, rootId, follows) : null;
    let t = taskForFinding(app, rootId, f, "review-lead", undefined, lead.goals?.[String(f.id)] ?? parent?.origin.goal);
    if (parent && parent.seq !== t.seq && !t.origin.follows) t = updateTask(app, rootId, t.seq, { origin: { ...t.origin, follows } });
    const lead_ = { by: "review-lead", kind: "lead" as const };
    if (existed && f.decision !== "later") {
      // Already a task (ruled before): left as it is.
    } else if (owner) {
      // review-lead's question for the owner: the assistant looks first (toDecide).
      t = toDecide(app, rootId, t.seq, { question: owner.question, options: owner.options, why: f.triage_note.trim() || f.title, from: "评审负责人" }, { ...lead_, text: `要本人决定：${owner.question}` });
    } else if (f.decision !== "later" && t.state === "todo" && overrules(app, rootId, t.seq)) {
      // Raised again on a part the assistant set aside: not coded behind its back.
      t = toDecide(app, rootId, t.seq, { question: `评审负责人又提出了你之前放下的这一处：${t.title}`, options: ["照评审的意见改", "不改"], why: f.triage_note.trim() || f.title, from: "评审负责人" }, { ...lead_, text: "又提出了助手放下过的这一处" });
    }
    if (f.decision === "later") {
      const why = f.triage_note.trim() || "和这次的需求关系不大";
      t = deferTask(app, rootId, t.seq, why, { by: "review-lead", kind: "lead", text: `以后再做：${why}` });
    } else if (t.state === "todo" && followDepth(app, rootId, t.seq) > MAX_FOLLOW_DEPTH) {
      const chain: number[] = [];
      for (let x = t; x.origin.follows && !chain.includes(x.origin.follows); x = getTask(app, rootId, x.origin.follows)) chain.unshift(x.origin.follows);
      t = toAssistant(app, rootId, t.seq, `这一处已经连着修了 ${chain.length} 层（${[...chain, t.seq].map(taskLabel).join(" → ")}），每次修完，评审又在新改的代码里找出问题。先判断它对这次的需求还重要吗：重要就想清楚换什么做法再 retry，换做法时可以给这一轮另选一个更强的编码 AI（execution），它从新的会话开始，不带着前几次修补的思路；只是现在的用法碰不到的边界情况，就 later 记成以后再做。`);
    }
    made.push(t);
  }
  return made;
}

// ---- commits and checkpoints ---------------------------------------------------------------------

/** Where a worktree's Git commands run now: the worktree while it exists, else the repository. */
export function gitDirOf(app: App, wt: WorktreeRef): string | null {
  if (existsSync(wt.path)) return wt.path;
  const root = one<{ root_path: string | null }>(app.db, "select root_path from spaces where id = ?", wt.space)?.root_path;
  return root ?? null;
}

export function commitTaskNumbers(message: string): number[] {
  const tasks = [...message.matchAll(/^Omem-Task:\s*(.+)$/gim)].flatMap((m) => [...m[1].matchAll(/[Tt]?(\d+)/g)].map((x) => Number(x[1])));
  return [...new Set(tasks)];
}

/** Commits from..to and the tasks their messages name (`Omem-Task: T3`, several allowed); `revert`: the host's revert of a task. */
export function commitsByTask(dir: string, from: string, to = "HEAD"): { sha: string; tasks: number[]; subject: string; revert: boolean }[] {
  const log = git(dir, ["log", "--reverse", "--format=%H%x1f%s%x1f%B%x1e", `${from}..${to}`]);
  if (!log.ok) return [];
  return log.stdout.split("\x1e").map((x) => x.trim()).filter(Boolean).map((entry) => {
    const [sha, subject, body] = entry.split("\x1f");
    return { sha, subject, tasks: commitTaskNumbers(body ?? ""), revert: /^Omem-Revert:/im.test(body ?? "") };
  });
}

export function listCheckpoints(app: App, rootId: string): Checkpoint[] {
  return all<{ seq: number; heads: string; tasks: string; by: string; label: string; created_at: string }>(app.db, "select * from code_checkpoints where work_id = ? order by seq", rootId)
    .map((r) => ({ seq: r.seq, heads: JSON.parse(r.heads), tasks: JSON.parse(r.tasks), by: r.by, label: r.label, createdAt: r.created_at }));
}

/** The commit each repository of the work starts from (checkpoint 0). */
export function startHeads(worktrees: WorktreeRef[]): Record<string, string> {
  return Object.fromEntries(worktrees.map((w) => [w.space, w.start ?? w.base]));
}

/** Where a work branch is now: its worktree's HEAD, else the branch (or the commits not yet put back on it). */
const tipRef = (wt: WorktreeRef) => (existsSync(wt.path) ? "HEAD" : wt.pending ?? `refs/heads/${wt.branch}`);

/** Checkpoint 0 for a diff up to `to` (default: where the branch is now): on a work branch, where its changes start (changeBase). */
function startAt(app: App, worktrees: WorktreeRef[], to: Record<string, string> = {}): Record<string, string> {
  const heads = startHeads(worktrees);
  for (const wt of worktrees) {
    const dir = wt.commits ? gitDirOf(app, wt) : null;
    if (dir) heads[wt.space] = changeBase(dir, wt, to[wt.space] ?? tipRef(wt));
  }
  return heads;
}

/**
 * Where the work branch is now, as a numbered checkpoint. A ref under refs/omem keeps its commits
 * alive whatever happens to the branch later (squash, rebase, revert).
 */
export function recordCheckpoint(app: App, rootId: string, worktrees: WorktreeRef[], by: string, tasks: number[], label: string, exactHeads?: Record<string, string>): Checkpoint | null {
  const heads: Record<string, string> = exactHeads ?? {};
  for (const wt of exactHeads ? [] : worktrees) {
    const dir = gitDirOf(app, wt);
    const h = dir ? git(dir, ["rev-parse", "HEAD"]).stdout.trim() : "";
    if (h) heads[wt.space] = h;
  }
  if (!Object.keys(heads).length) return null;
  const previous = listCheckpoints(app, rootId);
  const last = previous.at(-1);
  if (last && JSON.stringify(last.heads) === JSON.stringify(heads)) return last;
  const seq = (last?.seq ?? 0) + 1;
  run(app.db, "insert into code_checkpoints(work_id, seq, heads, tasks, by, label, created_at) values(?,?,?,?,?,?,?)", rootId, seq, JSON.stringify(heads), JSON.stringify(tasks), by, label, now());
  const task = longTaskForRun(app, rootId);
  for (const wt of worktrees) {
    const dir = gitDirOf(app, wt);
    if (task && dir && heads[wt.space]) {
      const base = wt.start ?? wt.base;
      checkCheckpoint(app, task, rootId, seq, wt.space, dir, last?.heads[wt.space] ?? base, heads[wt.space]);
    }
    if (dir && heads[wt.space]) git(dir, ["update-ref", `refs/omem/${rootId}/cp${seq}`, heads[wt.space]]);
  }
  return listCheckpoints(app, rootId).at(-1)!;
}

/**
 * Before a round codes: what changed on the work branch since the last checkpoint without a round
 * doing it — the owner's edits left in the worktree (committed as theirs, `Omem-By: owner`), commits
 * made on the branch elsewhere, what came in from origin — becomes a checkpoint of its own. It is
 * never counted as a task's change, and the coder is told to keep it. Uncommitted changes from a
 * failed round or an earlier attempt of this round are unfinished work and stay as they are.
 */
export function recordOutsideChanges(app: App, rootId: string, runId: string, worktrees: WorktreeRef[], identity: (dir: string) => string[], opts: { captureOwnerEdits: boolean; round: number }): { checkpoint: Checkpoint; files: string[]; owner: boolean } | null {
  const last = listCheckpoints(app, rootId).at(-1);
  if (!last) return null;
  let owner = false;
  if (opts.captureOwnerEdits) for (const wt of worktrees) {
    if (!existsSync(wt.path) || !git(wt.path, ["status", "--porcelain"]).stdout.trim()) continue;
    git(wt.path, ["add", "-A"]);
    if (git(wt.path, [...identity(wt.path), "commit", "-q", "--no-verify", "-m", `本人的修改（第 ${opts.round} 轮开始前在工作区里改的）\n\nOmem-By: owner`]).ok) owner = true;
  }
  const files: string[] = [];
  let moved = false;
  for (const wt of worktrees) {
    const at = last.heads[wt.space];
    const now = git(wt.path, ["rev-parse", "HEAD"]).stdout.trim();
    if (!at || !now || at === now) continue;
    moved = true;
    for (const f of git(wt.path, ["diff", "--name-only", at, now]).stdout.split("\n").filter(Boolean)) files.push(worktrees.length > 1 ? `${wt.space}/${f}` : f);
  }
  if (!moved) return null;
  const cp = recordCheckpoint(app, rootId, worktrees, owner ? "owner" : "branch", [], owner ? `本人的修改（第 ${opts.round} 轮开始前）` : `分支上的其他提交（第 ${opts.round} 轮开始前）`);
  return cp ? { checkpoint: cp, files, owner } : null;
}

/** The heads a checkpoint number stands for: 0 is where the work started. */
export function headsAt(app: App, rootId: string, worktrees: WorktreeRef[], seq: number | null | undefined, to?: Record<string, string>): Record<string, string> {
  if (!seq) return startAt(app, worktrees, to);
  const cp = listCheckpoints(app, rootId).find((c) => c.seq === seq);
  if (!cp) throw new HttpError(404, `没有检查点 ${seq}`);
  return { ...startHeads(worktrees), ...cp.heads };
}

/**
 * After a coding round: its commits go to the tasks they name (a round of one task takes them all),
 * then the round's tasks settle — finished ones to verification (or done, when the next stage review
 * covers them), untouched ones back to do with one more attempt — and a checkpoint is recorded.
 */
export function settleCodingRound(app: App, rootId: string, runId: string, worktrees: WorktreeRef[], round: number, helpers: string[] = []) {
  const before = listCheckpoints(app, rootId).at(-1);
  // The round's own tasks and its helpers' (code-helpers.ts).
  const coders = new Set([runId, ...helpers]);
  const roundTasks = listTasks(app, rootId).filter((t) => t.coderRun && coders.has(t.coderRun));
  const touched = new Set<number>();
  for (const wt of worktrees) {
    const dir = gitDirOf(app, wt);
    if (!dir) continue;
    // The first round has no checkpoint before it: its commits start after its sync (syncHead), not at the branch's old start.
    const from = before?.heads[wt.space] ?? wt.syncHead ?? wt.start ?? wt.base;
    for (const c of commitsByTask(dir, from)) {
      if (c.revert) continue;
      const named = c.tasks.length ? c.tasks : roundTasks.length === 1 ? [roundTasks[0].seq] : [];
      for (const seq of named) {
        const t = one<Row>(app.db, "select * from code_tasks where work_id = ? and seq = ?", rootId, seq);
        if (!t) continue;
        const task = toTask(t);
        const list = task.commits[wt.space] ?? [];
        if (!list.includes(c.sha)) updateTask(app, rootId, seq, { commits: { ...task.commits, [wt.space]: [...list, c.sha] } });
        touched.add(seq);
      }
    }
  }
  for (const t of roundTasks) {
    const task = getTask(app, rootId, t.seq);
    if (task.state === "coding") {
      if (touched.has(t.seq)) updateTask(app, rootId, t.seq, { state: task.verifier ? "verify" : "done" }, { by: "host", kind: "host", text: "有这一项的提交，但编码 Agent 没有用 finish_task 说明" });
      else notReached(app, rootId, t.seq, round);
    }
  }
  const finished = listTasks(app, rootId).filter((t) => t.coderRun && coders.has(t.coderRun) && ["verify", "done"].includes(t.state)).map((t) => t.seq);
  const cp = recordCheckpoint(app, rootId, worktrees, runId, finished, `第 ${round} 轮${finished.length ? `：${finished.map(taskLabel).join("、")}` : ""}`);
  if (cp) for (const seq of finished) if (getTask(app, rootId, seq).checkpoint === null) updateTask(app, rootId, seq, { checkpoint: cp.seq });
  return { checkpoint: cp, finished };
}

/**
 * A task the coder finished without committing (it forgot, or its sandbox cannot write the
 * repository's Git metadata): what is uncommitted in each worktree becomes this task's commit.
 * Returns the repositories committed in.
 */
export async function commitTask(app: App, actor: string, rootId: string, seq: number, worktrees: WorktreeRef[], identity: (dir: string) => string[]): Promise<string[]> {
  const t = getTask(app, rootId, seq);
  const made: string[] = [];
  const message = `${truncate(t.title, 72)}\n\nOmem-Task: ${taskLabel(seq)}`;
  for (const wt of worktrees) {
    if (await commitWorktree(app, actor, wt.space, wt.path, message, identity)) made.push(wt.space);
  }
  return made;
}

/**
 * The commits on the work branch since the last checkpoint that name `seq`, on the task now (the
 * round settles the rest at its end): its check verifies it while the round goes on (code-overlap.ts).
 */
export function attributeCommits(app: App, rootId: string, worktrees: WorktreeRef[], seq: number) {
  const before = listCheckpoints(app, rootId).at(-1);
  for (const wt of worktrees) {
    const dir = gitDirOf(app, wt);
    if (!dir) continue;
    const t = getTask(app, rootId, seq);
    const list = t.commits[wt.space] ?? [];
    const mine = commitsByTask(dir, before?.heads[wt.space] ?? wt.syncHead ?? wt.start ?? wt.base).filter((c) => !c.revert && c.tasks.includes(seq) && !list.includes(c.sha)).map((c) => c.sha);
    if (mine.length) updateTask(app, rootId, seq, { commits: { ...t.commits, [wt.space]: [...list, ...mine] } });
  }
}

// ---- diffs ----------------------------------------------------------------------------------------

/** `from` / `to`: the revisions the patch goes between (“恢复成改动前” restores a file to `from`; VS Code shows both sides). */
/** `at`: a checkout whose HEAD is `to` (an editor shows its files as the new side); none when the branch is not checked out. */
export type Patch = { space: string; patch: string; label?: string; from?: string; to?: string; at?: string };

/** The work's own worktree or any other of the repository where `tip` is what is checked out. */
function checkoutAt(dir: string, wt: WorktreeRef, tip: string): string | undefined {
  const list = git(dir, ["worktree", "list", "--porcelain"]).stdout.split(/\n\s*\n/).map((block) => ({ path: /^worktree (.+)$/m.exec(block)?.[1], head: /^HEAD ([0-9a-f]+)$/m.exec(block)?.[1] }));
  const at = list.filter((w) => w.path && w.head === tip);
  return (at.find((w) => w.path === wt.path) ?? at[0])?.path;
}

/** One task's change: its commits (one diff when they follow each other, else one per commit). */
function taskPatch(dir: string, shas: string[]): string {
  if (!shas.length) return "";
  const first = shas[0];
  const last = shas.at(-1)!;
  const span = git(dir, ["rev-list", "--count", `${first}^..${last}`]);
  if (span.ok && Number(span.stdout.trim()) === shas.length) return git(dir, ["diff", "--no-color", `${first}^`, last]).stdout;
  return shas.map((s) => git(dir, ["show", "--no-color", "--format=", s]).stdout).join("\n");
}

/** `to` of a patch whose right side is the workspace's files as they are (uncommitted edits included), and the `rev` fileAt reads them by. */
export const WORKTREE = "worktree";

/**
 * A workspace against a commit with what is not committed counted in (new files too), or null when
 * everything is committed. Taken through a copy of the index, so the workspace's own index — and
 * whoever is committing in it — is left alone.
 */
function looseDiff(path: string, from: string): string | null {
  if (!git(path, ["status", "--porcelain"]).stdout.trim()) return null;
  const gitDir = git(path, ["rev-parse", "--absolute-git-dir"]).stdout.trim();
  if (!gitDir) return null;
  const index = join(gitDir, `omem-view-index-${process.pid}`);
  try {
    if (existsSync(join(gitDir, "index"))) copyFileSync(join(gitDir, "index"), index);
    const env = { GIT_INDEX_FILE: index };
    if (!git(path, ["add", "-A"], undefined, env).ok) return null;
    const d = git(path, ["diff", "--cached", "--no-color", from], undefined, env);
    return d.ok ? d.stdout : null;
  } finally {
    rmSync(index, { force: true });
    rmSync(`${index}.lock`, { force: true });
  }
}

/**
 * The change a viewer asked for: some tasks, the stretch between two checkpoints, or everything
 * after the checkpoint they last looked at (`since: "viewed"`). Checkpoint 0 is the start.
 * `base`: the whole branch against another one (`origin/main`, fetched first), from where they part:
 * for reviewing everything the branch will bring, not only this work's rounds.
 * `work`: everything the work changed as it stands now — its commits and what sits uncommitted in
 * its workspace (a round still coding, an outside Agent that has not handed in) — for any delegation
 * or branch review, task-driven or not.
 */
export async function workPatches(app: App, rootId: string, worktrees: WorktreeRef[], sel: { tasks?: number[]; from?: number; to?: number; since?: "viewed"; base?: string; work?: boolean; userId?: string }): Promise<Patch[]> {
  const out: Patch[] = [];
  if (sel.work) {
    for (const wt of worktrees) {
      const dir = gitDirOf(app, wt);
      if (!dir) continue;
      // A branch review: the branch against where it left its base.
      if (wt.tip) {
        const patch = git(dir, ["diff", "--no-color", wt.base, wt.tip]).stdout;
        if (patch.trim()) out.push({ space: wt.space, patch, from: wt.base, to: wt.tip });
        continue;
      }
      const here = existsSync(wt.path);
      const tip = git(dir, ["rev-parse", "--verify", "--quiet", `${tipRef(wt)}^{commit}`]).stdout.trim();
      if (!tip) continue;
      const from = wt.commits ? changeBase(dir, wt, tip) : tip;
      const loose = here ? looseDiff(wt.path, from) : null;
      const patch = loose ?? git(dir, ["diff", "--no-color", from, tip]).stdout;
      if (patch.trim()) out.push({ space: wt.space, patch, from, to: loose === null ? tip : WORKTREE, at: here ? workDirOf(wt) : checkoutAt(dir, wt, tip) });
    }
    return out;
  }
  if (sel.base) {
    const lastHeads = headsAt(app, rootId, worktrees, listCheckpoints(app, rootId).at(-1)?.seq ?? 0);
    for (const wt of worktrees) {
      const dir = gitDirOf(app, wt);
      if (!dir) continue;
      if (sel.base.startsWith("origin/")) await fetchBranchAsync(dir, sel.base, 60_000);
      const base = resolveRef(dir, sel.base);
      if (!base) throw new HttpError(400, `${wt.space} 里没有分支 ${sel.base}`);
      const own = wt.branch ? git(dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${wt.branch}^{commit}`]).stdout.trim() : "";
      const tip = own || lastHeads[wt.space];
      const from = tip ? git(dir, ["merge-base", base.commit, tip]).stdout.trim() : "";
      if (!from) throw new HttpError(400, `${wt.space} 的工作分支和 ${sel.base} 没有共同的提交`);
      const patch = git(dir, ["diff", "--no-color", from, tip]).stdout;
      if (patch.trim()) out.push({ space: wt.space, patch, from, to: tip, at: checkoutAt(dir, wt, tip) });
    }
    return out;
  }
  if (sel.tasks?.length) {
    for (const seq of sel.tasks) {
      const t = getTask(app, rootId, seq);
      for (const wt of worktrees) {
        const dir = gitDirOf(app, wt);
        const shas = t.commits[wt.space] ?? [];
        const patch = dir ? taskPatch(dir, shas) : "";
        const from = dir && shas.length ? git(dir, ["rev-parse", `${shas[0]}^`]).stdout.trim() : "";
        if (patch.trim()) out.push({ space: wt.space, patch, label: `${taskLabel(seq)} ${t.title}`, ...(from ? { from, to: shas.at(-1)! } : {}) });
      }
    }
    return out;
  }
  const last = listCheckpoints(app, rootId).at(-1)?.seq ?? 0;
  const from = sel.since === "viewed" ? workState(app, rootId).viewed?.[sel.userId ?? OWNER] ?? 0 : sel.from ?? 0;
  const to = sel.to ?? last;
  const b = headsAt(app, rootId, worktrees, to);
  const a = headsAt(app, rootId, worktrees, from, b);
  for (const wt of worktrees) {
    const dir = gitDirOf(app, wt);
    if (!dir || !a[wt.space] || !b[wt.space] || a[wt.space] === b[wt.space]) continue;
    const patch = git(dir, ["diff", "--no-color", a[wt.space], b[wt.space]]).stdout;
    if (patch.trim()) out.push({ space: wt.space, patch, from: a[wt.space], to: b[wt.space] });
  }
  return out;
}

/**
 * A file as it was at a commit of one of the work's repositories (VS Code shows both sides of a task's
 * change from these). Missing at that commit: null. `rev` WORKTREE: the file in the work's workspace now.
 */
export function fileAt(app: App, worktrees: WorktreeRef[], space: string, path: string, rev: string): Buffer | null {
  const wt = worktrees.find((w) => w.space === space);
  const dir = wt && gitDirOf(app, wt);
  if (!dir) throw new HttpError(404, `这次交办没有改 ${space}`);
  if (rev === WORKTREE) {
    if (!existsSync(wt.path)) throw new HttpError(409, "这次交办的工作区已经释放了");
    if (path.split("/").includes("..") || path.startsWith("/") || isAbsolute(path) || /(^|\/)\.git(\/|$)/.test(path)) throw new HttpError(400, "文件路径不对");
    const top = git(wt.path, ["rev-parse", "--show-toplevel"]).stdout.trim() || workDirOf(wt);
    const file = join(top, path);
    if (!existsSync(file) || !statSync(file).isFile()) return null;
    // A link out of the workspace is not the work's file.
    const inside = relative(realpathSync(top), realpathSync(file));
    if (inside.startsWith("..") || isAbsolute(inside)) return null;
    return readFileSync(file);
  }
  if (!/^[0-9a-f]{7,64}$/.test(rev) || git(dir, ["cat-file", "-t", rev]).stdout.trim() !== "commit") throw new HttpError(400, `${rev} 不是这个仓库里的提交`);
  if (path.split("/").includes("..") || path.startsWith("/")) throw new HttpError(400, "文件路径不对");
  const shown = spawnSync("git", ["show", `${rev}:${path}`], { cwd: dir, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return shown.status === 0 ? shown.stdout : null;
}

// ---- reverts --------------------------------------------------------------------------------------

/**
 * A task to revert before the next round codes: automatically when its verification found it broke
 * something (once per task), or on the owner's word. The task goes back to do, with the reason.
 */
export function scheduleRevert(app: App, rootId: string, seq: number, reason: string, by: string, opts: { redo?: boolean } = {}) {
  const t = getTask(app, rootId, seq);
  if (!Object.values(t.commits).some((l) => l.length)) throw new HttpError(409, `${taskLabel(seq)} 还没有提交，没有可回退的`);
  const w = workState(app, rootId);
  if ((w.reverts ?? []).some((r) => r.seq === seq)) return t;
  setWorkState(app, rootId, { reverts: [...(w.reverts ?? []), { seq, reason, by } as RevertOp] });
  const redo = opts.redo ?? true;
  return updateTask(app, rootId, seq, { state: redo ? "todo" : "reverted" }, { by, kind: "revert", text: `${redo ? "回退后重做" : "回退"}：${reason}` });
}

/**
 * The owner takes back a stretch, a file or a hunk (the next round does it first, docs/v2/coding-loop.md §5).
 * Checked now so a mistake is refused at once: the checkpoint exists, the revision is a commit of
 * the repository, the patch is a Git diff of one of the work's repositories.
 */
export function scheduleWorkRevert(app: App, rootId: string, worktrees: WorktreeRef[], op: Omit<RevertOp, "by" | "reason"> & { reason?: string }, by: string) {
  const reason = op.reason?.trim() || "本人要求回退";
  let entry: RevertOp;
  if (op.checkpoint !== undefined) {
    if (!listCheckpoints(app, rootId).some((c) => c.seq === op.checkpoint) && op.checkpoint !== 0) throw new HttpError(404, `没有检查点 ${op.checkpoint}`);
    assertCheckpointRevert(app, worktrees, headsAt(app, rootId, worktrees, op.checkpoint));
    entry = { checkpoint: op.checkpoint, reason, by };
  } else if (op.file) {
    const wt = worktrees.find((w) => w.space === op.file!.space);
    const dir = wt && gitDirOf(app, wt);
    if (!dir) throw new HttpError(404, `这次交办没有改 ${op.file.space}`);
    if (!/^[0-9a-f]{7,64}$/.test(op.file.rev) || git(dir, ["cat-file", "-t", op.file.rev]).stdout.trim() !== "commit") throw new HttpError(400, `${op.file.rev} 不是这个仓库里的提交`);
    if (op.file.path.split("/").includes("..") || op.file.path.startsWith("/")) throw new HttpError(400, "文件路径不对");
    entry = { file: op.file, reason, by };
  } else if (op.patch) {
    if (!worktrees.some((w) => w.space === op.patch!.space)) throw new HttpError(404, `这次交办没有改 ${op.patch.space}`);
    if (!/^diff --git /.test(op.patch.text) || !/^@@ /m.test(op.patch.text)) throw new HttpError(400, "要回退的不是一段 Git 改动");
    entry = { patch: op.patch, reason, by };
  } else throw new HttpError(400, "要回退什么：检查点、文件或一段改动");
  const w = workState(app, rootId);
  return setWorkState(app, rootId, { reverts: [...(w.reverts ?? []), entry] });
}

/** How a pending revert reads to people (the run page, the coder). */
export function revertLabel(r: RevertOp) {
  if (r.seq !== undefined) return `回退 ${taskLabel(r.seq)}`;
  if (r.checkpoint !== undefined) return r.checkpoint ? `回到检查点 ${r.checkpoint}` : "回到开始的样子";
  if (r.file) return `把 ${r.file.path} 恢复成 ${r.file.rev.slice(0, 8)} 时的样子`;
  return `回退 ${/^diff --git a\/(\S+)/.exec(r.patch!.text)?.[1] ?? "一段改动"} 里的一段`;
}

function commitsInHistory(dir: string, commits: string[], head: string) {
  return commits.every(commit => git(dir, ["merge-base", "--is-ancestor", commit, head]).ok);
}

/**
 * Whether a task's change can be taken back alone: no later commit of the work touches its files.
 * Otherwise reverting it would take later work with it, so the fix goes forward instead.
 */
export function revertsCleanly(app: App, rootId: string, worktrees: WorktreeRef[], seq: number): boolean {
  const t = getTask(app, rootId, seq);
  for (const wt of worktrees) {
    const shas = t.commits[wt.space] ?? [];
    if (!shas.length) continue;
    const dir = gitDirOf(app, wt);
    if (!dir || !commitsInHistory(dir, shas, "HEAD")) return false;
    const files = new Set(shas.flatMap((s) => git(dir, ["show", "--name-only", "--format=", s]).stdout.split("\n").filter(Boolean)));
    const later = git(dir, ["log", "--name-only", "--format=", `${shas.at(-1)}..HEAD`]).stdout.split("\n").filter(Boolean);
    if (later.some((f) => files.has(f))) return false;
  }
  return true;
}

/**
 * Before the coder starts: revert the scheduled tasks' commits in the worktrees, one commit per task
 * (`Omem-Revert: T3`). One that does not apply cleanly is left alone and goes forward as a fix.
 */
export function applyReverts(app: App, rootId: string, worktrees: WorktreeRef[], log: (text: string) => void, identity: (dir: string) => string[]) {
  const w = workState(app, rootId);
  const pending = w.reverts ?? [];
  if (!pending.length) return [];
  const done: string[] = [];
  const commit = (dir: string, message: string) => git(dir, [...identity(dir), "commit", "-q", "--no-verify", "-m", message]).ok;
  for (const r of pending) {
    if (r.seq === undefined) {
      const ok = applyOtherRevert(app, rootId, worktrees, r, commit);
      log(ok ? `已${revertLabel(r)}` : `没能${revertLabel(r)}，改成一个修改项交给编码 Agent`);
      if (ok) done.push(revertLabel(r));
      continue;
    }
    const t = getTask(app, rootId, r.seq);
    let ok = true;
    let reason = "回退和后来的改动冲突";
    const made: { dir: string; head: string }[] = [];
    for (const wt of worktrees) {
      const shas = t.commits[wt.space] ?? [];
      if (!shas.length) continue;
      const dir = wt.path;
      const head = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
      if (!commitsInHistory(dir, shas, head)) {
        reason = "修改项的旧提交已不在当前分支历史中";
        ok = false;
        break;
      }
      const rev = git(dir, ["revert", "--no-commit", ...[...shas].reverse()]);
      if (!rev.ok) {
        git(dir, ["revert", "--abort"]);
        git(dir, ["reset", "-q", "--hard", head]);
        ok = false;
        break;
      }
      const c = git(dir, [...identity(dir), "commit", "-q", "--no-verify", "--allow-empty", "-m", `回退 ${taskLabel(t.seq)}：${truncate(t.title, 60)}\n\n${truncate(r.reason, 1500)}\n\nOmem-Revert: ${taskLabel(t.seq)}`]);
      if (!c.ok) { git(dir, ["reset", "-q", "--hard", head]); ok = false; break; }
      made.push({ dir, head });
    }
    if (!ok) {
      for (const m of made) git(m.dir, ["reset", "-q", "--hard", m.head]);
      updateTask(app, rootId, r.seq, {}, { by: "host", kind: "revert", text: `${reason}，没有回退；这一轮在现在的代码上改` });
      log(`${taskLabel(r.seq)}：${reason}，没有回退`);
      continue;
    }
    const kept = Object.fromEntries(Object.keys(t.commits).map((space) => [space, [] as string[]]));
    updateTask(app, rootId, r.seq, { commits: kept, reverts: t.reverts + 1 }, { by: "host", kind: "revert", text: `已回退之前的提交：${Object.values(t.commits).flat().map((s) => s.slice(0, 8)).join("、")}` });
    log(`已回退 ${taskLabel(r.seq)}「${truncate(t.title, 40)}」`);
    done.push(revertLabel(r));
  }
  setWorkState(app, rootId, { reverts: [] });
  return done;
}

/** Back to a checkpoint undoes only this delegation's commits (code-branch.ts assertOwnRange). */
function assertCheckpointRevert(app: App, worktrees: WorktreeRef[], heads: Record<string, string>) {
  for (const wt of worktrees) {
    const dir = wt.commits ? gitDirOf(app, wt) : null;
    if (dir && heads[wt.space]) assertOwnRange(dir, wt, heads[wt.space], tipRef(wt));
  }
}

/**
 * A checkpoint, a file or a hunk taken back, as one commit (`Omem-Revert: …`). Back to a checkpoint
 * reverses everything after it in one go, and the tasks done after it are marked reverted; a hunk
 * that no longer applies becomes a task for the coder, with the hunk and the reason.
 */
function applyOtherRevert(app: App, rootId: string, worktrees: WorktreeRef[], r: RevertOp, commit: (dir: string, message: string) => boolean): boolean {
  const trailer = `\n\n${truncate(r.reason, 1500)}\n\nOmem-Revert: ${revertLabel(r)}`;
  if (r.checkpoint !== undefined) {
    const heads = headsAt(app, rootId, worktrees, r.checkpoint);
    try {
      assertCheckpointRevert(app, worktrees, heads);
    } catch {
      return false;
    }
    let changed = false;
    for (const wt of worktrees) {
      const from = heads[wt.space];
      if (!from) continue;
      const diff = git(wt.path, ["diff", "--binary", from, "HEAD"]).stdout;
      if (!diff.trim()) continue;
      const applied = git(wt.path, ["apply", "-R", "--index", "-"], diff);
      if (!applied.ok || !commit(wt.path, `${revertLabel(r)}${trailer}`)) {
        git(wt.path, ["reset", "-q", "--hard", "HEAD"]);
        return false;
      }
      changed = true;
    }
    if (changed) for (const t of listTasks(app, rootId)) {
      if ((t.checkpoint ?? 0) > r.checkpoint && ["done", "verify"].includes(t.state)) updateTask(app, rootId, t.seq, { state: "reverted" }, { by: r.by, kind: "revert", text: `${revertLabel(r)}：${r.reason}` });
    }
    return true;
  }
  if (r.file) {
    const wt = worktrees.find((w) => w.space === r.file!.space);
    if (!wt) return false;
    const there = git(wt.path, ["cat-file", "-e", `${r.file.rev}:${r.file.path}`]).ok;
    const restored = there ? git(wt.path, ["checkout", r.file.rev, "--", r.file.path]) : git(wt.path, ["rm", "-q", "-f", "--ignore-unmatch", "--", r.file.path]);
    if (!restored.ok) return false;
    if (git(wt.path, ["diff", "--cached", "--quiet"]).ok) return true;
    if (!commit(wt.path, `${revertLabel(r)}${trailer}`)) { git(wt.path, ["reset", "-q", "--hard", "HEAD"]); return false; }
    return true;
  }
  const p = r.patch!;
  const wt = worktrees.find((w) => w.space === p.space);
  const text = p.text.endsWith("\n") ? p.text : `${p.text}\n`;
  const applied = wt ? git(wt.path, ["apply", "-R", "--3way", "--index", "-"], text) : null;
  if (wt && applied?.ok && commit(wt.path, `${revertLabel(r)}${trailer}`)) return true;
  if (wt) git(wt.path, ["reset", "-q", "--hard", "HEAD"]);
  // It no longer applies as it is: the coder takes it back by hand.
  addTask(app, rootId, { title: `按本人的要求回退：${revertLabel(r).replace(/^回退 /, "")}`, doneWhen: `把下面这段改动退回去（代码已经变过，按意思回退，不要整段覆盖）。原因：${r.reason}\n\n\`\`\`diff\n${truncate(text, 6000)}\n\`\`\``, kind: "owner", origin: { note: r.reason } }, r.by);
  return false;
}

// ---- for the coder -------------------------------------------------------------------------------

/** A task some round took but did not finish: that round failed, was stopped or cancelled. */
export function stranded(app: App, t: CodeTask) {
  if (t.state !== "coding" || !t.coderRun) return false;
  const status = one<{ status: string }>(app.db, "select status from runs where id = ?", t.coderRun)?.status;
  return !status || !["queued", "running"].includes(status);
}

/**
 * Tasks a round codes: the ones to do now, any a failed round left half done, and its own when the
 * same run starts over (a restart), marked as taken by this run.
 */
export function takeTasks(app: App, rootId: string, runId: string): CodeTask[] {
  const todo = listTasks(app, rootId).filter((t) => t.state === "todo" || (t.state === "coding" && (t.coderRun === runId || stranded(app, t))));
  for (const t of todo) updateTask(app, rootId, t.seq, { state: "coding", coderRun: runId });
  return todo.map((t) => getTask(app, rootId, t.seq));
}

/** What a task asks for, as the coder reads it: what done means, where it came from, how it went before. */
export function taskText(app: App, t: CodeTask) {
  const findings = (t.origin.findings ?? []).map((id) => one<{ title: string; detail: string; suggestion: string; owner_suggestion: string | null; file_path: string | null; line: number | null; check_name: string }>(app.db, "select f.title, f.detail, f.suggestion, f.owner_suggestion, f.file_path, f.line, r.check_name from review_findings f join reviews r on r.id = f.review_id where f.id = ?", id)).filter(Boolean);
  const tries = t.notes.filter((n) => ["verify", "revert", "host", "owner", "lead", "consult", "assistant"].includes(n.kind)).slice(-6);
  return [
    `### ${taskLabel(t.seq)} ${t.title}`,
    t.origin.goal ? `任务书目标：${t.origin.goal}` : t.origin.unmapped ? "来源不明：评审问题未对应任务书目标" : "",
    t.doneWhen ? `**完成标准**\n${t.doneWhen}` : "",
    ...findings.map((f) => [
      `评审问题 #${(t.origin.findings ?? [])[findings.indexOf(f)]}（${f!.check_name}${f!.file_path ? `，${f!.file_path}${f!.line ? `:${f!.line}` : ""}` : ""}）：${f!.title}`,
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
export function ownerQuestionText(app: App, t: CodeTask) {
  const said = t.notes.filter((n) => n.kind === "coder").at(-1);
  return [
    t.question ?? "",
    taskText(app, t).split("\n").slice(1).join("\n").trim(),
    said && !(t.question ?? "").includes(said.text.replace(/^[^：]{0,12}：/, "")) ? `**编码 Agent 最后的说明**\n${said.text}` : "",
  ].filter(Boolean).join("\n\n");
}

/** Owner of the work, for asks and notifications. */
export function workOwner(app: App, rootId: string, requestedBy?: string) {
  const owner = runUser(app, rootId);
  if (requestedBy && requestedBy !== OWNER && requestedBy !== owner) throw new HttpError(403, "只能继续自己的交办");
  return owner;
}

/**
 * Who the work waits on now, for the assistant's turn: the tasks it settles itself (each in full) and
 * the questions already with the owner (cards sent, not to be asked again).
 */
export function waitingText(app: App, rootId: string) {
  const tasks = listTasks(app, rootId);
  const mine = tasks.filter((t) => t.state === "assistant");
  const later = tasks.filter(isLater);
  const owner = tasks.filter((t) => t.state === "owner");
  return [
    mine.length ? `## 等你处理的修改项（${mine.length} 项，没有问本人）\n\n${mine.map((t) => `${truncate(taskText(app, t), 4000)}\n\n停下的原因：${t.question ?? ""}${retriesBy(t) ? `\n你已经让它重做过 ${retriesBy(t)} 次（最多 ${ASSISTANT_RETRIES} 次）。` : ""}`).join("\n\n")}` : "",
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
export function carryTasks(app: App, rootId: string, from: string[], opts: { viaAssistant?: boolean } = {}): { todo: CodeTask[]; later: CodeTask[] } {
  const out = { todo: [] as CodeTask[], later: [] as CodeTask[] };
  // One that waited on the owner there: with an assistant behind the new work, it looks first
  // (toDecide) — the old question may be settled by now, or be no decision at all (a tool the coder lacked).
  const waiting = (t: CodeTask) =>
    opts.viaAssistant
      ? { state: "assistant" as const, question: `上一次交办里这一项在等本人：${t.question ?? ""}

先看现在还是不是问题、是不是只有本人能定；能定的自己处理，真要本人定的再交给本人（带选项）。`, options: [] }
      : { state: "owner" as const, question: t.question ?? undefined, options: t.options };
  for (const old of [...from].reverse()) {
    for (const t of listTasks(app, old)) {
      if (t.notes.some((n) => n.kind === "host" && n.text.startsWith("接到交办")) || !(UNFINISHED.includes(t.state) || isLater(t))) continue;
      const later = isLater(t);
      const n = addTask(app, rootId, {
        title: t.title,
        doneWhen: truncate(taskText(app, t).split("\n").slice(1).join("\n").trim(), 4000),
        kind: t.kind,
        origin: { carried: { work: old, seq: t.seq }, ...(t.origin.files ? { files: t.origin.files } : {}), ...(t.origin.note ? { note: t.origin.note } : {}) },
        ...(t.state === "owner" && !later ? waiting(t) : {}),
      }, "host");
      // Its card on the old work is not the place to answer any more.
      if (t.state === "owner" && !later) {
        const oldAsk = (workState(app, old).asks ?? {})[String(t.seq)];
        if (oldAsk) lapseAsk(app, oldAsk, `这一项接到了交办 ${rootId}（${taskLabel(n.seq)}）`);
      }
      if (later) out.later.push(deferTask(app, rootId, n.seq, t.answer ?? "上一次交办记成以后再做", { by: "host", kind: "host", text: `上一次交办（${old} 的 ${taskLabel(t.seq)}）记成以后再做的` }));
      else out.todo.push(n);
      updateTask(app, old, t.seq, later ? {} : { state: "wontdo" }, { by: "host", kind: "host", text: `接到交办 ${rootId} 的 ${taskLabel(n.seq)}` });
    }
  }
  return out;
}

/**
 * The stage review the requirement's own tasks were last all done at (WorkState.deliverableAt), given
 * this one is `stage`: kept while they stay done, none while one is open again (the owner added to the
 * requirement), so reviews that only polish are counted from when it was done as it stands.
 */
export function deliverableStage(app: App, rootId: string, stage: number, checksPass: boolean): number | null {
  const own = listTasks(app, rootId).filter((t) => t.kind !== "fix");
  if (!own.length || !own.every((t) => ["done", "wontdo", "reverted"].includes(t.state))) return null;
  return workState(app, rootId).deliverableAt ?? (checksPass ? stage : null);
}

/**
 * What the delegation was for and how far it got, for the assistant's turn when the work stops: the
 * request as given, the requirement's own tasks against the review fixes, and how many rounds it took.
 */
export function goalText(app: App, rootId: string) {
  const root = getRun(app, rootId);
  const tasks = listTasks(app, rootId);
  const own = tasks.filter((t) => t.kind !== "fix");
  const fixes = tasks.filter((t) => t.kind === "fix");
  const count = (l: CodeTask[], f: (t: CodeTask) => boolean) => l.filter(f).length;
  const w = workState(app, rootId);
  const unfinished = own.filter((t) => !["done", "wontdo", "reverted"].includes(t.state));
  const progress = [
    `- 需求拆出的修改项：完成 ${count(own, (t) => t.state === "done")} / ${own.length}${unfinished.length ? `（没完成：${unfinished.map((t) => `${taskLabel(t.seq)}「${truncate(t.title, 60)}」`).join("、")}）` : ""}`,
    `- 评审提的修改项：${fixes.length} 项，完成 ${count(fixes, (t) => t.state === "done")}，以后再做 ${count(fixes, isLater)}，待做 ${count(fixes, (t) => t.state === "todo")}；其中修了又修的 ${count(fixes, (t) => !!t.origin.follows)} 项`,
    `- 第 ${lastRound(app, rootId).input.round ?? 1} 轮，阶段评审 ${(w.stages ?? []).length} 次${w.deliverableAt != null ? `（第 ${w.deliverableAt + 1} 次时需求就做完了）` : ""}${w.delivered?.length ? `；推送过 ${w.delivered.length} 次，最近 ${localStamp(w.delivered.at(-1)!.at, app.config.timezone)}` : ""}`,
  ];
  return `## 这次交办原来要的\n\n${truncate(String(root.input.task ?? root.title), 3000)}\n\n## 进展\n\n${progress.join("\n")}`;
}

/** Times the assistant sent the task back to be done again (settle_code_task retry). */
export const retriesBy = (t: CodeTask) => t.notes.filter((n) => n.kind === "assistant" && n.text.startsWith("重做")).length;

export function lastRound(app: App, rootId: string): Run {
  const r = one<{ id: string }>(app.db, "select id from runs where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?) order by created_at desc limit 1", rootId, rootId);
  return getRun(app, r!.id);
}
