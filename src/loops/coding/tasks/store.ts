import { seqFilter, seqMap } from "../../../core/seq.ts";
import { longTaskForRun, signalCodeWork } from "../../supervise/supervisor-code.ts";
import { checkCheckpoint, checkTaskDuration } from "../../improve/drift.ts";
import { commitWorktree } from "../../../kernel/agent/git/member-git.ts";
import { existsSync } from "node:fs";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { git } from "../../../core/git.ts";
import { HttpError, newId, now, truncate, sameJson } from "../../../core/util.ts";
import type { FindingRow, LeadResult } from "../review/review.ts";
import { getRun, setRunOutput, type Run } from "../../../kernel/agent/run/runs.ts";
import { lapseAsk } from "../../../kernel/asks/asks.ts";
import type { WorktreeRef } from "../branch/worktree-index.ts";
import { changeBase, withDiffBase } from "../branch/code-branch.ts";
import { type TaskState, type TaskKind, type TaskNote, type CodeTask, type Checkpoint, TASK_STATE_LABEL, stateLabel, MAX_FOLLOW_DEPTH, MAX_ATTEMPTS, type WorkState } from "./state.ts";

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
export async function workRootOf(app: App, runId: string): Promise<string> {
  const r = await getRun(app, runId);
  if (r.kind === "review" && typeof r.input.codeRunId === "string") return workRootOf(app, r.input.codeRunId);
  return String(r.input.continueFrom ?? r.id);
}

/**
 * What the owner knows the work by: the delegation's own title, which its first run carries. A later
 * round is titled by what it does (“交办第 3 轮：修改项 T2”), which five delegations a day share.
 */
export async function workTitle(app: App, runId: string): Promise<string> {
  const id = (await one<{ id: string }>(app.db, "select id from runs where id = ?", runId))?.id;
  if (!id) return "";
  return (await one<{ title: string }>(app.db, "select title from runs where id = ?", await workRootOf(app, id)))?.title ?? (await getRun(app, id)).title;
}
/** “第 3 轮” for a later round of the work, nothing for its first: said in the text, not the title. */
export function roundText(r: Run): string {
  const n = Number((r.input as { round?: number }).round ?? 1);
  return n > 1 ? `第 ${n} 轮` : "";
}

/** Whether a delegation is driven by tasks (set when it was started; older ones keep rounds). */
export async function isTaskWork(app: App, runId: string): Promise<boolean> {
  const id = (await one<{ id: string }>(app.db, "select id from runs where id = ?", runId))?.id;
  if (!id) return false;
  return !!(await getRun(app, await workRootOf(app, id))).input.taskMode;
}

export const taskLabel = (seq: number) => `T${seq}`;
/** “T3”, “t3”, “3” or 3. */
export function parseTaskRef(ref: string | number): number {
  const n = typeof ref === "number" ? ref : Number(/^\s*[Tt]?(\d+)\s*$/.exec(ref)?.[1]);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(400, `修改项编号写成 T1、T2 这样：${ref}`);
  return n;
}

export async function workState(app: App, rootId: string): Promise<WorkState> {
  const root = await getRun(app, rootId);
  const w = root.output.work as WorkState | undefined;
  if (w) return w;
  const given = Number(root.input.maxRounds) || null;
  const budget = clampBudget(app, given);
  return { budget, until: budget, ...(given ? { budgetBy: "owner" as const } : {}) };
}
export async function setWorkState(app: App, rootId: string, patch: Partial<WorkState>): Promise<WorkState> {
  const next = { ...await workState(app, rootId), ...patch };
  await setRunOutput(app, rootId, { work: next });
  return next;
}

/** A budget in rounds: what was asked for, else what the coder estimated, never more than the cap. */
export function clampBudget(app: App, rounds: number | undefined | null) {
  const cap = app.config.agents.autoAdvance.codeRoundsMax;
  const n = rounds && Number.isFinite(rounds) ? Math.round(rounds) : app.config.agents.autoAdvance.codeRounds;
  return Math.max(1, Math.min(cap, n));
}

/** The coder's estimate of how many rounds the work takes, unless the owner gave a budget. */
export async function estimateBudget(app: App, rootId: string, rounds: number) {
  const w = await workState(app, rootId);
  if (w.budgetBy === "owner") return w;
  const budget = clampBudget(app, rounds);
  return setWorkState(app, rootId, { budget, budgetBy: "coder", until: w.until > w.budget ? Math.max(budget, w.until) : budget });
}

/** The owner acted (answered, added a task, said go on): from the current round there is a whole budget again. */
export async function renewBudget(app: App, rootId: string, round: number) {
  const w = await workState(app, rootId);
  return setWorkState(app, rootId, { until: Math.max(w.until, round + w.budget), paused: null, since: round, stopWhy: null });
}

// ---- tasks ----------------------------------------------------------------------------------------
export async function listTasks(app: App, rootId: string): Promise<CodeTask[]> {
  return ownCommits(app, rootId, await recordedTasks(app, rootId));
}
/** Stored task history; listing progress does not inspect the live Git worktree. */
export async function recordedTasks(app: App, rootId: string): Promise<CodeTask[]> {
  return (await all<Row>(app.db, "select * from code_tasks where work_id = ? order by seq", rootId)).map(toTask);
}
export async function getTask(app: App, rootId: string, seq: number): Promise<CodeTask> {
  const r = await one<Row>(app.db, "select * from code_tasks where work_id = ? and seq = ?", rootId, seq);
  if (!r) throw new HttpError(404, `这次交办没有修改项 ${taskLabel(seq)}`);
  return (await ownCommits(app, rootId, [toTask(r)]))[0];
}

/**
 * The first round of a delegation on a reused branch used to give its only task every commit
 * since the branch's old local commit, the ones its sync pulled from origin included. A commit
 * the comparison base already contains is not the work's: it is left out wherever tasks are read
 * (shown, reverted).
 */
async function ownCommits(app: App, rootId: string, tasks: CodeTask[]): Promise<CodeTask[]> {
  if (!tasks.some((t) => Object.values(t.commits).some((l) => l.length))) return tasks;
  const root = await one<{ output: string }>(app.db, "select output from runs where id = ?", rootId);
  if (!root) return tasks;
  const wts = await seqMap((JSON.parse(root.output) as { worktrees?: WorktreeRef[] }).worktrees ?? [], (w) => withDiffBase(app, rootId, w));
  for (const wt of wts) {
    const listed = [...new Set(tasks.flatMap((t) => t.commits[wt.space] ?? []))];
    const dir = wt.commits && wt.diffBase && listed.length ? await gitDirOf(app, wt) : null;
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
export async function addTask(app: App, rootId: string, t: NewTask, by: string): Promise<CodeTask> {
  const seq = ((await one<{ n: number | null }>(app.db, "select max(seq) as n from code_tasks where work_id = ?", rootId))?.n ?? 0) + 1;
  const at = now();
  const task = !t.origin?.goal && t.kind !== "fix" ? await longTaskForRun(app, rootId) : null;
  const origin = task ? { ...t.origin, goal: (await getRun(app, rootId)).input.goal ?? task.goal } : t.origin;
  await run(app.db, "insert into code_tasks(work_id, seq, title, done_when, kind, origin, state, question, options, verifier, created_by, created_at, updated_at) values(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    rootId, seq, truncate(t.title.trim(), 200), (t.doneWhen ?? "").trim(), t.kind, JSON.stringify(origin ?? {}), t.state ?? "todo", t.question ?? null, t.options?.length ? JSON.stringify(t.options) : null, t.verifier ?? null, by, at, at);
  await app.emit({ type: "changed", entity: "code-task", id: rootId });
  return getTask(app, rootId, seq);
}

export type TaskPatch = Partial<Pick<CodeTask, "title" | "doneWhen" | "origin" | "state" | "question" | "options" | "answer" | "verifier" | "coderRun" | "attempts" | "reverts" | "commits" | "checkpoint">>;
export async function updateTask(app: App, rootId: string, seq: number, patch: TaskPatch, note?: Omit<TaskNote, "at">): Promise<CodeTask> {
  const t = await getTask(app, rootId, seq);
  const next = { ...t, ...patch };
  const supervised = await longTaskForRun(app, rootId);
  const newQuestion = next.state === "assistant" && (!next.origin.questionId || t.state !== "assistant" || next.question !== t.question || !sameJson(next.options, t.options));
  if (supervised && newQuestion) next.origin = { ...next.origin, questionId: newId("q") };
  if (supervised && next.state !== t.state) {
    if (next.state === "coding" && !t.origin.startedAt) next.origin = { ...next.origin, startedAt: now() };
    if (next.state === "done") next.origin = { ...next.origin, finishedAt: now() };
  }
  const notes = note ? [...t.notes, { at: now(), ...note }] : t.notes;
  await run(app.db, "update code_tasks set title=?, done_when=?, origin=?, state=?, question=?, options=?, answer=?, verifier=?, coder_run=?, attempts=?, reverts=?, commits=?, checkpoint=?, notes=?, updated_at=? where id=?",
    next.title, next.doneWhen, JSON.stringify(next.origin), next.state, next.question, next.options.length ? JSON.stringify(next.options) : null, next.answer, next.verifier, next.coderRun, next.attempts, next.reverts, JSON.stringify(next.commits), next.checkpoint, JSON.stringify(notes), now(), t.id);
  await app.emit({ type: "changed", entity: "code-task", id: rootId });
  const updated = await getTask(app, rootId, seq);
  if (supervised) {
    const events: string[] = [];
    if (next.attempts >= MAX_ATTEMPTS && next.attempts > t.attempts) events.push(`已尝试 ${next.attempts} 次`);
    if (next.reverts > t.reverts || next.state === "reverted" && t.state !== "reverted") events.push("已回退");
    if (next.origin.follows !== t.origin.follows && await followDepth(app, rootId, seq) > MAX_FOLLOW_DEPTH) events.push("跟进修复超过两层");
    if (!t.origin.slow && next.state !== t.state && next.state === "done") {
      const slow = await checkTaskDuration(app, updated);
      if (slow) events.push(slow);
    }
    if (events.length || next.state === "done" && t.state !== "done")
      await signalCodeWork(app, rootId, `T${seq} ${next.title}：${events.join("；") || "已完成"}`, !!events.length);
    if (newQuestion)
      await signalCodeWork(app, rootId, `修改项问题 task:${updated.id}:${updated.origin.questionId} · T${seq} ${next.title}\n${next.question}\n${next.options.join(" / ")}`);
  }
  return updated;
}

/**
 * A task that did not come out right goes back to be done again; after MAX_ATTEMPTS it goes to the
 * initiating assistant to investigate; the rest of the work goes on.
 */
export async function retryTask(app: App, rootId: string, seq: number, note: Omit<TaskNote, "at">): Promise<CodeTask> {
  const t = await getTask(app, rootId, seq);
  const attempts = t.attempts + 1;
  if (attempts >= MAX_ATTEMPTS) return toAssistant(app, rootId, seq, `改了 ${attempts} 次，验证还是没通过（每次的意见在“之前的情况”里）。`, note, { attempts });
  return updateTask(app, rootId, seq, { attempts, state: "todo" }, note);
}

/** The work reports to an assistant (it was delegated from a conversation), which settles what holds a task up. */
export async function hasAssistant(app: App, rootId: string) {
  return !!((await lastRound(app, rootId)).output as { codeChain?: unknown }).codeChain || !!await longTaskForRun(app, rootId);
}

/**
 * A task the coder and the checks cannot move on goes to the assistant that started the work, with
 * what happened (`why`, facts only); with no assistant (started on the web), to the owner.
 */
export async function toAssistant(app: App, rootId: string, seq: number, why: string, note?: Omit<TaskNote, "at">, patch: TaskPatch = {}): Promise<CodeTask> {
  if (await hasAssistant(app, rootId)) return updateTask(app, rootId, seq, { ...patch, state: "assistant", question: why, options: [] }, note);
  return updateTask(app, rootId, seq, { ...patch, state: "owner", question: why, options: [RETRY_AS_ASKED] }, note);
}
const RETRY_AS_ASKED = "按原来的要求再做一次";

/**
 * Work that reported to no assistant (a study's fixes, a delegation from the web) asked the owner what an
 * assistant settles first. Once a follow-up takes the work on, those tasks go to it and the owner's cards
 * close; what the follow-up cannot settle it passes on to the owner. Returns how many tasks moved.
 */
export async function handOwnerTasksToFollow(app: App, rootId: string) {
  if (((await lastRound(app, rootId)).output as { codeChain?: unknown }).codeChain || !await longTaskForRun(app, rootId)) return 0;
  const asks = { ...((await workState(app, rootId)).asks ?? {}) };
  let moved = 0;
  for (const t of (await listTasks(app, rootId)).filter(x => x.state === "owner")) {
    const card = asks[String(t.seq)];
    // An answer already given is the owner's: it is being applied.
    if (card && await one(app.db, "select 1 from asks where id=? and status='answered'", card)) continue;
    if (card) await lapseAsk(app, card, "交给跟进助手先判断");
    delete asks[String(t.seq)];
    await updateTask(app, rootId, t.seq, { state: "assistant", options: t.options.filter(o => o !== RETRY_AS_ASKED) },
      { by: "host", kind: "host", text: "交给了跟进，这一项先由跟进助手判断" });
    moved++;
  }
  if (moved) await setWorkState(app, rootId, { asks });
  return moved;
}

/**
 * The coder thinks a task needs the owner's call (a question with options): the assistant that
 * started the work looks first — it decides what the requirement, the review or the owner's earlier
 * words already settle, and passes on (settle_code_task owner) only what it cannot. Asking the owner
 * and waking the assistant for the same task at once had the assistant answer a card the owner had
 * just received. With no assistant (started on the web), the owner is asked.
 */
export async function toDecide(app: App, rootId: string, seq: number, q: { question: string; options: string[]; why: string; from?: string }, note?: Omit<TaskNote, "at">): Promise<CodeTask> {
  if (await longTaskForRun(app, rootId)) return updateTask(app, rootId, seq, { state: "assistant", question: q.question, options: q.options }, note);
  if (!await hasAssistant(app, rootId)) return updateTask(app, rootId, seq, { state: "owner", question: q.question, options: q.options }, note);
  // The assistant set this part aside ASSISTANT_OVERRULES times and it is raised again: the owner settles it.
  const overruled = await overrules(app, rootId, seq);
  if (overruled >= ASSISTANT_OVERRULES) {
    return updateTask(app, rootId, seq, { state: "owner", question: `${q.question}\n\n（助手已经 ${overruled} 次驳回或放下这一处，${q.from ?? "评审"}仍要改；双方的理由在“之前的情况”里。）`, options: q.options }, note);
  }
  const proposed = `${q.from ?? "编码 Agent"}认为要本人决定：${q.question}\n给的做法：${q.options.join(" / ")}\n原因：${q.why}${overruled ? `\n你之前已经驳回或放下过这一处 ${overruled} 次（理由在“之前的情况”里）；再放下一次之后它再被提出就直接问本人。` : ""}\n\n先看原需求、本人之前的话、既有约定和评审意见能不能定：能定就 retry（写清怎么做）、later 或 skip（写理由）；确实要本人取舍才 owner（可以沿用上面的问题和做法）。`;
  return updateTask(app, rootId, seq, { state: "assistant", question: proposed, options: q.options }, note);
}

/** Times the assistant may set one part aside (skip / later) before it is raised to the owner when raised again. */
export const ASSISTANT_OVERRULES = 2;

/** What the assistant set aside on this part: its skip / later notes on the task and the ones it follows. */
export async function overrules(app: App, rootId: string, seq: number): Promise<number> {
  let n = 0;
  const seen = new Set<number>();
  for (let t: CodeTask | null = await getTask(app, rootId, seq); t && !seen.has(t.seq); ) {
    seen.add(t.seq);
    n += t.notes.filter((x) => x.kind === "assistant" && /^(不做|以后再做)：/.test(x.text)).length;
    const up: number | undefined = t.origin.follows;
    t = up && await one(app.db, "select 1 from code_tasks where work_id = ? and seq = ?", rootId, up) ? await getTask(app, rootId, up) : null;
  }
  return n;
}

const NOT_REACHED = "轮编码 Agent 停下时还没做这一项";

/**
 * A round ended before its coder got to a task (no commit, no finish_task or report_task): not a try
 * that failed, so it waits for the next round as it was. A task left alone round after round is
 * stuck on something nobody said: it goes to whoever started the work, like one held up (blocked).
 */
export async function notReached(app: App, rootId: string, seq: number, round: number): Promise<CodeTask> {
  const t = await getTask(app, rootId, seq);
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
export async function taskForFinding(app: App, rootId: string, f: { id: number; title: string; suggestion: string; owner_suggestion?: string | null; check_name: string; file_path: string | null }, by: string, owner?: { question: string; options: string[] }, goal?: string): Promise<CodeTask> {
  const existing = (await one<{ task_id: number | null }>(app.db, "select task_id from review_findings where id = ?", f.id))?.task_id;
  if (existing) {
    const t = await one<Row>(app.db, "select * from code_tasks where id = ?", existing);
    if (t && t.work_id === rootId) return toTask(t);
  }
  const t = await addTask(app, rootId, {
    title: f.title,
    doneWhen: f.owner_suggestion?.trim() || f.suggestion,
    kind: "fix",
    origin: { findings: [f.id], ...(goal ? { goal } : await longTaskForRun(app, rootId) ? { unmapped: true } : {}), ...(f.file_path ? { files: [f.file_path] } : {}) },
    verifier: f.check_name,
    ...(owner ? { state: "owner", question: owner.question, options: owner.options } : {}),
  }, by);
  if (t.origin.unmapped) await signalCodeWork(app, rootId, `T${t.seq} ${t.title} 来源不明：评审问题 #${f.id} 未对应任务书目标`, true);
  await run(app.db, "update review_findings set task_id = ?, decision = coalesce(decision, 'fix') where id = ?", t.id, f.id);
  return t;
}

/** States a later finding can still join: the task is not settled yet. */
export const JOINABLE: TaskState[] = ["todo", "coding", "verify", "disputed", "assistant", "owner"];

/**
 * A finding that restates a task the work already has (review-lead merged it there): the task
 * gains it, no second task asks the same. A settled task does not: a problem still there after
 * it is a new task.
 */
export async function joinTask(app: App, rootId: string, findingId: number, seq: number): Promise<CodeTask> {
  const t = await getTask(app, rootId, seq);
  if (!JOINABLE.includes(t.state)) throw new HttpError(400, `${taskLabel(seq)} 现在是“${TASK_STATE_LABEL[t.state]}”，不能再并进去；问题还在就接受为新的一项，在 note 里写是哪一项没改好`);
  const findings = [...new Set([...(t.origin.findings ?? []), findingId])];
  await run(app.db, "update code_tasks set origin = ?, updated_at = ? where id = ?", JSON.stringify({ ...t.origin, findings }), now(), t.id);
  await run(app.db, "update review_findings set task_id = ?, decision = coalesce(decision, 'fix') where id = ?", t.id, findingId);
  await app.emit({ type: "changed", entity: "code-task", id: rootId });
  return getTask(app, rootId, seq);
}

/** The work's tasks as checks and review-lead read them: label, state, title. */
export const taskList = async (app: App, rootId: string) => (await listTasks(app, rootId)).map((t) => `- ${taskLabel(t.seq)} [${stateLabel(t)}]${t.origin.follows ? `（接着 ${taskLabel(t.origin.follows)}）` : ""} ${t.title}${t.origin.goal ? `（任务书：${t.origin.goal}）` : t.origin.unmapped ? "（来源不明）" : ""}${setAsideWhy(t)}`).join("\n");

/** Why the assistant set a task aside, for the reviews: they raise it again only with something new. */
function setAsideWhy(t: CodeTask) {
  if (t.state !== "wontdo") return "";
  const n = [...t.notes].reverse().find((x) => x.kind === "assistant" && /^(不做|以后再做)：/.test(x.text));
  return n ? `（助手${n.text.startsWith("不做") ? "驳回" : "放下"}：${truncate(n.text.replace(/^[^：]+：/, ""), 160)}）` : "";
}

/** How many follow-up fixes deep a task is: 0 for one of its own, 1 for a fix of it, 2 for a fix of that… */
export async function followDepth(app: App, rootId: string, seq: number): Promise<number> {
  let depth = 0;
  const seen = new Set<number>();
  for (let t = await getTask(app, rootId, seq); t.origin.follows && !seen.has(t.seq); depth++) {
    seen.add(t.seq);
    const next = await one<Row>(app.db, "select * from code_tasks where work_id = ? and seq = ?", rootId, t.origin.follows);
    if (!next) return depth + 1;
    t = toTask(next);
  }
  return depth;
}

/** The lead sees the whole chain before deciding whether this spot needs a different approach. */
export async function thirdFixText(app: App, rootId: string): Promise<string> {
  const tasks = await listTasks(app, rootId);
  const bySeq = new Map(tasks.map((t) => [t.seq, t]));
  const chains = (await seqFilter(tasks, async (t) => await followDepth(app, rootId, t.seq) >= 3)).map((t) => {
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
export async function deferTask(app: App, rootId: string, seq: number, why: string, note: Omit<TaskNote, "at">): Promise<CodeTask> {
  const t = await getTask(app, rootId, seq);
  return updateTask(app, rootId, seq, { state: "wontdo", answer: why, origin: { ...t.origin, later: true } }, note);
}

/**
 * The tasks review-lead's ruling makes of a stage's findings (accepted ones; every open one when it
 * gave none): each a task its check verifies; set aside when the lead deferred it; a follow-up of the
 * task it names, and past MAX_FOLLOW_DEPTH handed to the assistant instead of coded again.
 */
export async function tasksFromRuling(app: App, rootId: string, findings: (FindingRow & { check_name: string })[], lead: Pick<LeadResult, "by" | "owner" | "follows" | "goals">): Promise<CodeTask[]> {
  const made: CodeTask[] = [];
  for (const f of findings) {
    const take = lead.by === "lead" ? f.state === "accepted" : f.state === "open" || f.state === "accepted";
    if (!take) continue;
    const owner = f.decision === "later" ? undefined : lead.owner?.[String(f.id)];
    const follows = lead.follows?.[String(f.id)];
    const existed = !!await one(app.db, "select 1 from review_findings where id = ? and task_id is not null", f.id);
    const parent = follows && await one(app.db, "select 1 from code_tasks where work_id=? and seq=?", rootId, follows) ? await getTask(app, rootId, follows) : null;
    let t = await taskForFinding(app, rootId, f, "review-lead", undefined, lead.goals?.[String(f.id)] ?? parent?.origin.goal);
    if (parent && parent.seq !== t.seq && !t.origin.follows) t = await updateTask(app, rootId, t.seq, { origin: { ...t.origin, follows } });
    const lead_ = { by: "review-lead", kind: "lead" as const };
    if (existed && f.decision !== "later") {
      // Already a task (ruled before): left as it is.
    } else if (owner) {
      // review-lead's question for the owner: the assistant looks first (toDecide).
      t = await toDecide(app, rootId, t.seq, { question: owner.question, options: owner.options, why: f.triage_note.trim() || f.title, from: "评审负责人" }, { ...lead_, text: `要本人决定：${owner.question}` });
    } else if (f.decision !== "later" && t.state === "todo" && await overrules(app, rootId, t.seq)) {
      // Raised again on a part the assistant set aside: not coded behind its back.
      t = await toDecide(app, rootId, t.seq, { question: `评审负责人又提出了你之前放下的这一处：${t.title}`, options: ["照评审的意见改", "不改"], why: f.triage_note.trim() || f.title, from: "评审负责人" }, { ...lead_, text: "又提出了助手放下过的这一处" });
    }
    if (f.decision === "later") {
      const why = f.triage_note.trim() || "和这次的需求关系不大";
      t = await deferTask(app, rootId, t.seq, why, { by: "review-lead", kind: "lead", text: `以后再做：${why}` });
    } else if (t.state === "todo" && await followDepth(app, rootId, t.seq) > MAX_FOLLOW_DEPTH) {
      const chain: number[] = [];
      for (let x = t; x.origin.follows && !chain.includes(x.origin.follows); x = await getTask(app, rootId, x.origin.follows)) chain.unshift(x.origin.follows);
      t = await toAssistant(app, rootId, t.seq, `这一处已经连着修了 ${chain.length} 层（${[...chain, t.seq].map(taskLabel).join(" → ")}），每次修完，评审又在新改的代码里找出问题。先判断它对这次的需求还重要吗：重要就想清楚换什么做法再 retry，换做法时可以给这一轮另选一个更强的编码 AI（execution），它从新的会话开始，不带着前几次修补的思路；只是现在的用法碰不到的边界情况，就 later 记成以后再做。`);
    }
    made.push(t);
  }
  return made;
}

// ---- commits and checkpoints ---------------------------------------------------------------------

/** Where a worktree's Git commands run now: the worktree while it exists, else the repository. */
export async function gitDirOf(app: App, wt: WorktreeRef): Promise<string | null> {
  if (existsSync(wt.path)) return wt.path;
  const root = (await one<{ root_path: string | null }>(app.db, "select root_path from spaces where id = ?", wt.space))?.root_path;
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

export async function listCheckpoints(app: App, rootId: string): Promise<Checkpoint[]> {
  return (await all<{ seq: number; heads: string; tasks: string; by: string; label: string; created_at: string }>(app.db, "select * from code_checkpoints where work_id = ? order by seq", rootId))
    .map((r) => ({ seq: r.seq, heads: JSON.parse(r.heads), tasks: JSON.parse(r.tasks), by: r.by, label: r.label, createdAt: r.created_at }));
}

/** The commit each repository of the work starts from (checkpoint 0). */
export function startHeads(worktrees: WorktreeRef[]): Record<string, string> {
  return Object.fromEntries(worktrees.map((w) => [w.space, w.start ?? w.base]));
}

/** Where a work branch is now: its worktree's HEAD, else the branch (or the commits not yet put back on it). */
export const tipRef = (wt: WorktreeRef) => (existsSync(wt.path) ? "HEAD" : wt.pending ?? `refs/heads/${wt.branch}`);

/** Checkpoint 0 for a diff up to `to` (default: where the branch is now): on a work branch, where its changes start (changeBase). */
async function startAt(app: App, worktrees: WorktreeRef[], to: Record<string, string> = {}): Promise<Record<string, string>> {
  const heads = startHeads(worktrees);
  for (const wt of worktrees) {
    const dir = wt.commits ? await gitDirOf(app, wt) : null;
    if (dir) heads[wt.space] = changeBase(dir, wt, to[wt.space] ?? tipRef(wt));
  }
  return heads;
}

/**
 * Where the work branch is now, as a numbered checkpoint. A ref under refs/omem keeps its commits
 * alive whatever happens to the branch later (squash, rebase, revert).
 */
export async function recordCheckpoint(app: App, rootId: string, worktrees: WorktreeRef[], by: string, tasks: number[], label: string, exactHeads?: Record<string, string>): Promise<Checkpoint | null> {
  const heads: Record<string, string> = exactHeads ?? {};
  for (const wt of exactHeads ? [] : worktrees) {
    const dir = await gitDirOf(app, wt);
    const h = dir ? git(dir, ["rev-parse", "HEAD"]).stdout.trim() : "";
    if (h) heads[wt.space] = h;
  }
  if (!Object.keys(heads).length) return null;
  const previous = await listCheckpoints(app, rootId);
  const last = previous.at(-1);
  if (last && sameJson(last.heads, heads)) return last;
  const seq = (last?.seq ?? 0) + 1;
  await run(app.db, "insert into code_checkpoints(work_id, seq, heads, tasks, by, label, created_at) values(?,?,?,?,?,?,?)", rootId, seq, JSON.stringify(heads), JSON.stringify(tasks), by, label, now());
  const task = await longTaskForRun(app, rootId);
  for (const wt of worktrees) {
    const dir = await gitDirOf(app, wt);
    if (task && dir && heads[wt.space]) {
      const base = wt.start ?? wt.base;
      await checkCheckpoint(app, task, rootId, seq, wt.space, dir, last?.heads[wt.space] ?? base, heads[wt.space]);
    }
    if (dir && heads[wt.space]) git(dir, ["update-ref", `refs/omem/${rootId}/cp${seq}`, heads[wt.space]]);
  }
  return (await listCheckpoints(app, rootId)).at(-1)!;
}

/**
 * Before a round codes: what changed on the work branch since the last checkpoint without a round
 * doing it — the owner's edits left in the worktree (committed as theirs, `Omem-By: owner`), commits
 * made on the branch elsewhere, what came in from origin — becomes a checkpoint of its own. It is
 * never counted as a task's change, and the coder is told to keep it. Uncommitted changes from a
 * failed round or an earlier attempt of this round are unfinished work and stay as they are.
 */
export async function recordOutsideChanges(app: App, rootId: string, runId: string, worktrees: WorktreeRef[], identity: (dir: string) => string[], opts: { captureOwnerEdits: boolean; round: number }): Promise<{ checkpoint: Checkpoint; files: string[]; owner: boolean } | null> {
  const last = (await listCheckpoints(app, rootId)).at(-1);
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
  const cp = await recordCheckpoint(app, rootId, worktrees, owner ? "owner" : "branch", [], owner ? `本人的修改（第 ${opts.round} 轮开始前）` : `分支上的其他提交（第 ${opts.round} 轮开始前）`);
  return cp ? { checkpoint: cp, files, owner } : null;
}

/** The heads a checkpoint number stands for: 0 is where the work started. */
export async function headsAt(app: App, rootId: string, worktrees: WorktreeRef[], seq: number | null | undefined, to?: Record<string, string>): Promise<Record<string, string>> {
  if (!seq) return startAt(app, worktrees, to);
  const cp = (await listCheckpoints(app, rootId)).find((c) => c.seq === seq);
  if (!cp) throw new HttpError(404, `没有检查点 ${seq}`);
  return { ...startHeads(worktrees), ...cp.heads };
}

/**
 * After a coding round: its commits go to the tasks they name (a round of one task takes them all),
 * then the round's tasks settle — finished ones to verification (or done, when the next stage review
 * covers them), untouched ones back to do with one more attempt — and a checkpoint is recorded.
 */
export async function settleCodingRound(app: App, rootId: string, runId: string, worktrees: WorktreeRef[], round: number, helpers: string[] = []) {
  const before = (await listCheckpoints(app, rootId)).at(-1);
  // The round's own tasks and its helpers' (code-helpers.ts).
  const coders = new Set([runId, ...helpers]);
  const roundTasks = (await listTasks(app, rootId)).filter((t) => t.coderRun && coders.has(t.coderRun));
  const touched = new Set<number>();
  for (const wt of worktrees) {
    const dir = await gitDirOf(app, wt);
    if (!dir) continue;
    // The first round has no checkpoint before it: its commits start after its sync (syncHead), not at the branch's old start.
    const from = before?.heads[wt.space] ?? wt.syncHead ?? wt.start ?? wt.base;
    for (const c of commitsByTask(dir, from)) {
      if (c.revert) continue;
      const named = c.tasks.length ? c.tasks : roundTasks.length === 1 ? [roundTasks[0].seq] : [];
      for (const seq of named) {
        const t = await one<Row>(app.db, "select * from code_tasks where work_id = ? and seq = ?", rootId, seq);
        if (!t) continue;
        const task = toTask(t);
        const list = task.commits[wt.space] ?? [];
        if (!list.includes(c.sha)) await updateTask(app, rootId, seq, { commits: { ...task.commits, [wt.space]: [...list, c.sha] } });
        touched.add(seq);
      }
    }
  }
  for (const t of roundTasks) {
    const task = await getTask(app, rootId, t.seq);
    if (task.state === "coding") {
      if (touched.has(t.seq)) await updateTask(app, rootId, t.seq, { state: task.verifier ? "verify" : "done" }, { by: "host", kind: "host", text: "有这一项的提交，但编码 Agent 没有用 finish_task 说明" });
      else await notReached(app, rootId, t.seq, round);
    }
  }
  const finished = (await listTasks(app, rootId)).filter((t) => t.coderRun && coders.has(t.coderRun) && ["verify", "done"].includes(t.state)).map((t) => t.seq);
  const cp = await recordCheckpoint(app, rootId, worktrees, runId, finished, `第 ${round} 轮${finished.length ? `：${finished.map(taskLabel).join("、")}` : ""}`);
  if (cp) for (const seq of finished) if ((await getTask(app, rootId, seq)).checkpoint === null) await updateTask(app, rootId, seq, { checkpoint: cp.seq });
  return { checkpoint: cp, finished };
}

/**
 * A task the coder finished without committing (it forgot, or its sandbox cannot write the
 * repository's Git metadata): what is uncommitted in each worktree becomes this task's commit.
 * Returns the repositories committed in.
 */
export async function commitTask(app: App, actor: string, rootId: string, seq: number, worktrees: WorktreeRef[], identity: (dir: string) => string[]): Promise<string[]> {
  const t = await getTask(app, rootId, seq);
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
export async function attributeCommits(app: App, rootId: string, worktrees: WorktreeRef[], seq: number) {
  const before = (await listCheckpoints(app, rootId)).at(-1);
  for (const wt of worktrees) {
    const dir = await gitDirOf(app, wt);
    if (!dir) continue;
    const t = await getTask(app, rootId, seq);
    const list = t.commits[wt.space] ?? [];
    const mine = commitsByTask(dir, before?.heads[wt.space] ?? wt.syncHead ?? wt.start ?? wt.base).filter((c) => !c.revert && c.tasks.includes(seq) && !list.includes(c.sha)).map((c) => c.sha);
    if (mine.length) await updateTask(app, rootId, seq, { commits: { ...t.commits, [wt.space]: [...list, ...mine] } });
  }
}

export async function lastRound(app: App, rootId: string): Promise<Run> {
  const r = await one<{ id: string }>(app.db, "select id from runs where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?) order by created_at desc limit 1", rootId, rootId);
  return getRun(app, r!.id);
}
