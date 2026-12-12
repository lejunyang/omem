import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { HttpError, newId, now, truncate, localStamp } from "../../core/util.ts";
import { addRunEvent, cancelRun, getRun, runUser, setRunOutput, updateQueuedRun, type Run } from "../../kernel/agent/run/runs.ts";
import type { QuotaWait } from "./code-recovery.ts";
import type { Execution } from "../../kernel/agent/execution.ts";
import { isTaskWork, renewBudget, workRootOf } from "./tasks/code-tasks.ts";
import { OWNER } from "../../core/users.ts";

/**
 * The owner (or the assistant on their word) steering a coding delegation while it runs, the way
 * one talks to a coding agent mid-task: a note to the coding Agent, the review the next rounds get,
 * or stopping it. A note reaches the coder at its next omem tool call; one it has not picked up by
 * the end of its turn is sent as a follow-up in the same session before the checks; a note that
 * comes after the coding goes with the next round's task.
 */

/** The owner's choice for a round's review and the rounds after it: a tier (lighter than before is fine), the exact checks, no requirement split, another model each round. */
/** `ais`: the AI per review check, `review-lead` or `split` from this round on (review.ts namedReviewAI). */
export type RoundReview = { tier?: string; checks?: string[]; split?: boolean; rotate?: boolean; ais?: Record<string, import("../../kernel/agent/execution.ts").Execution> };
export type CodeNote = { id: string; text: string; at: string; by: string; deliveredAt?: string; acceptedInRound?: boolean; item?: string };

const notesOf = (r: Run) => ((r.output.notes ?? []) as CodeNote[]);
export const pendingNotes = (app: App, runId: string) => notesOf(getRun(app, runId)).filter((n) => !n.deliveredAt);

export function markNotesDelivered(app: App, runId: string, taken: CodeNote[]) {
  const ids = new Set(taken.map((n) => n.id));
  const at = now();
  setRunOutput(app, runId, { notes: notesOf(getRun(app, runId)).map((n) => (ids.has(n.id) && !n.deliveredAt ? { ...n, deliveredAt: at } : n)) });
}

export function notesText(notes: CodeNote[], timeZone?: string) {
  return [
    notes.some(n => n.by === "supervisor") ? "## 工作期间收到的补充" : "## 本人在你工作期间补充的要求",
    "",
    ...notes.map((n) => `- ${localStamp(n.at, timeZone, { short: true })} ${n.by === "supervisor" ? "助手：" : ""}${n.text}`),
    "",
    "结合它们继续，不用停下重来；和原来的要求冲突时以这里为准。最后的说明里逐条交代怎么处理的。",
  ].join("\n");
}

/** The latest round of the delegation `runId` belongs to (any round, or the ask that started it). */
export function latestRound(app: App, runId: string): Run {
  const r = getRun(app, runId);
  if (r.kind === "review" && typeof r.input.codeRunId === "string") return latestRound(app, r.input.codeRunId);
  const chain = (r.output.codeChain ?? null) as { askRunId: string; lastCodeRunId: string | null } | null;
  if (chain?.lastCodeRunId) return getRun(app, chain.lastCodeRunId);
  if (r.kind === "code") {
    const root = String(r.input.continueFrom ?? r.id);
    const last = one<{ id: string }>(app.db, "select id from runs where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?) order by created_at desc, rowid desc limit 1", root, root);
    return getRun(app, last!.id);
  }
  throw new HttpError(400, "这不是一次编码交办");
}

/** Where a round is: coding (a note reaches the coder now), reviewing (the note waits for the next round), or ended. */
export function roundStage(r: Run): "queued" | "coding" | "review" | "ended" {
  if (r.status === "queued") return "queued";
  if (r.status !== "running") return "ended";
  return typeof r.output.coderSummary === "string" ? "review" : "coding";
}

/** Add the owner's words to the delegation's current round. */
export function addCodeNote(app: App, runId: string, text: string, by: string, item?: string) {
  const r = latestRound(app, runId);
  if ((r.input as { branches?: unknown }).branches) throw new HttpError(400, "分支评审不编码，没有编码 Agent 可以补充；要按评审修改用 continue_code_run 带 fix");
  if (r.output.appliedAt || r.output.discardedAt) throw new HttpError(409, "这次交办已经应用或丢弃，工作区已释放；新的要求请重新交办");
  const stage = roundStage(r);
  const note: CodeNote = { id: newId("note"), text: text.trim(), at: now(), by,
    ...(stage === "coding" || stage === "queued" ? { acceptedInRound: true } : {}), ...(item ? { item } : {}) };
  if (!note.text) throw new HttpError(400, "补充的内容不能为空");
  setRunOutput(app, r.id, { notes: [...notesOf(r), note] });
  if (by === OWNER && isTaskWork(app, r.id)) renewBudget(app, workRootOf(app, r.id), Number(r.input.round ?? 1));
  addRunEvent(app, r.id, "status", { text: `${by === "supervisor" ? "助手" : "本人"}补充：${truncate(note.text, 200)}${stage === "coding" ? "" : stage === "queued" ? "（这一轮开始编码时带上）" : "（编码已结束，下一轮带上）"}` });
  if (stage === "queued" && by !== "supervisor") endQuotaWait(app, r.id);
  return { runId: r.id, stage, note };
}

/**
 * The owner did something to a work whose round waits in the queue for a spent quota (code-stops.ts
 * quotaPlan): said go on, added words, picked another AI, pressed “接着做”. The wait is over: the round
 * tries now, its count of waits starting again, and waits once more only if the quota is still out.
 * `execution`: the AI it goes on with, in a new session.
 */
export function endQuotaWait(app: App, runId: string, execution?: Execution): boolean {
  const r = latestRound(app, runId);
  const waiting = r.output.quotaWait as QuotaWait | undefined;
  if (r.status !== "queued" || !waiting) return false;
  if (r.id !== runId && runUser(app, r.id) !== runUser(app, runId)) throw new HttpError(403, "只能恢复同一用户的额度等待");
  // Already on its way (the time came, or an earlier word of the owner's ended the wait).
  if (!execution && Date.parse(waiting.until) <= Date.now()) return true;
  const at = now();
  if (!updateQueuedRun(app, r.id, { notBefore: at, ...(execution ? { input: { ...r.input, execution, resumeSessionId: undefined } } : {}) })) return false;
  setRunOutput(app, r.id, { quotaWait: { ...waiting, tries: 0, until: at }, ...(execution ? { coderAttempt: null } : {}) });
  addRunEvent(app, r.id, "status", { text: execution ? "本人换了编码的 AI，不等额度恢复，现在就用它接着做" : "本人要它接着做，不等额度恢复的时间，现在就试" });
  return true;
}

/**
 * What the checks said about a round's tasks while its coder works on (code-overlap.ts): not fixed,
 * to be reverted, new from a second look. In memory: it lives as long as the round codes here.
 */
const feedback = new Map<string, string[]>();
export function addRoundFeedback(runId: string, line: string) {
  feedback.set(runId, [...(feedback.get(runId) ?? []), line]);
}
export function takeRoundFeedback(runId: string): string | null {
  const lines = feedback.get(runId);
  feedback.delete(runId);
  return lines?.length ? ["## 评审在你工作期间的反馈", "", ...lines, "", "这些项已经算在你这一轮里（要回退的除外）；结合它们继续，最后的说明里交代怎么处理的。"].join("\n") : null;
}

/** Notes for a running coder, appended to an omem tool result (steer.ts does the same for chat turns); the checks' feedback too. */
export function takeCodeSteering(app: App, runId: string): string | null {
  const r = one<{ kind: string; status: string }>(app.db, "select kind, status from runs where id = ?", runId);
  if (r?.kind !== "code" || r.status !== "running") return null;
  const run = getRun(app, runId);
  // The design is being written before coding (designs/work.ts): the owner's words wait for the coder.
  if (roundStage(run) !== "coding" || run.output.reviewStage === "design") return null;
  const notes = pendingNotes(app, runId);
  const checks = takeRoundFeedback(runId);
  if (!notes.length && !checks) return null;
  if (notes.length) {
    markNotesDelivered(app, runId, notes);
    addRunEvent(app, runId, "status", { text: `把 ${notes.length} 条本人补充交给了编码 Agent` });
  }
  if (checks) addRunEvent(app, runId, "status", { text: "把评审的反馈交给了编码 Agent" });
  return `\n\n---\n${[notes.length ? notesText(notes, app.config.timezone) : "", checks ?? ""].filter(Boolean).join("\n\n")}`;
}

/**
 * The review the delegation's rounds get from now on. The current round takes it too while its
 * review has not been planned yet; otherwise it starts with the next round.
 */
export function setRoundReview(app: App, runId: string, review: RoundReview) {
  const r = latestRound(app, runId);
  const current = r.status === "queued" || (r.status === "running" && !r.output.reviewPlan);
  const next = { ...((r.input.roundReview ?? {}) as RoundReview), ...review };
  // An empty tier is “back to choosing by the change”.
  if (!next.tier) delete next.tier;
  run(app.db, "update runs set input = json_set(input, '$.roundReview', json(?)) where id = ?", JSON.stringify(next), r.id);
  return { runId: r.id, current, review: next };
}

/** Stop the delegation's running round (coding or review) and anything queued for it; no automatic round follows. */
export function stopCodeWork(app: App, runId: string, reason: string, by: "owner" | "supervisor" = "owner") {
  const r = latestRound(app, runId);
  const reviews = all<{ id: string }>(app.db, "select id from runs where kind = 'review' and status in ('queued', 'running') and json_extract(input, '$.codeRunId') = ?", r.id).map((x) => x.id);
  // A second look at the last stage (code-overlap.ts) goes on beside the round; it stops with it.
  const root = String(r.input.continueFrom ?? r.id);
  reviews.push(...all<{ id: string }>(app.db, "select id from runs where kind = 'agent' and status = 'running' and json_extract(input, '$.workId') = ? and json_extract(input, '$.secondLookOf') is not null", root).map((x) => x.id));
  const live = [r.id, ...reviews].filter((id) => ["queued", "running"].includes(getRun(app, id).status));
  if (!live.length) return { runId: r.id, stopped: [] as string[] };
  setRunOutput(app, r.id, { [by === "supervisor" ? "stoppedBySupervisor" : "stoppedByOwner"]: reason.trim() || "本人要求停下" });
  for (const id of live) cancelRun(app, id);
  return { runId: r.id, stopped: live };
}
