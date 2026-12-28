import { seqFindIndex } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { runSubjects } from "../../../kernel/identity/run-subjects.ts";
import { isToolOwner } from "../../../kernel/identity/tools.ts";
import { findThread } from "../../../kernel/agent/session/threads.ts";
import { scopeFor } from "../../../core/users.ts";
import { HttpError, json } from "../../../core/util.ts";
import { questionOf, type Question, type RunRow } from "../replay.ts";
import { exampleRun, exampleReader, type HistoryRow } from "../study-user.ts";

export type CaseRange = { scope?: "session" | "turn"; from?: string; to?: string };
export type Original = {
  answer: string;
  ai?: { profile: string; model?: string; effort?: string } | null;
  said?: string;
  emoji?: string[];
  ms?: number;
  /** The original session's first confirmed solution, or null if judged but not resolved. */
  resolvedAt?: number | null;
};
export type EvalTurn = { runId: string; asOf: string; asker: string; question: string; original: Original };

const ended = (r: RunRow) => r.status === "done" || r.status === "failed";
const joinedInto = (r: RunRow) => r.status === "cancelled" ? json<{ steeredInto?: string }>(r.output, {}).steeredInto : undefined;
/** Rounds further apart than this are never one case. */
const GAP = 6 * 3600_000;
/** The default case: the rounds around the chosen one with no pause longer than this, usually one matter. */
const PAUSE = 3600_000;

export async function resolveCaseRun(app: App, id: string, userId: string): Promise<HistoryRow> {
  const r = await exampleRun(app, id, userId);
  const joined = joinedInto(r);
  if (!joined) return r;
  const target = await exampleRun(app, joined, userId);
  const conversation = json<{ conversationId?: string }>(r.input, {}).conversationId;
  return target && conversation && json<{ conversationId?: string }>(target.input, {}).conversationId === conversation ? target : r;
}

/** Original answers may also be in the search index. Keep them out of the re-run's transcript and reads. */
export async function answerMessageIds(app: App, runIds: string[]): Promise<Set<string>> {
  const ids = JSON.stringify(runIds);
  return new Set((await all<{ id: string }>(app.db, `select id from messages where role = 'assistant' and run_id in (select value from json_each(?))
    union select message_id from lark_sent where run_id in (select value from json_each(?))`, ids, ids)).map((r) => r.id));
}

/** Walk in run order, skipping absorbed messages. Any other non-question run is a boundary. */
export async function caseQuestions(app: App, id: string, opts: CaseRange = {}, userId: string): Promise<{ anchor: Question; questions: Question[]; segment: Question[]; suggested: [number, number] }> {
  const r = await resolveCaseRun(app, id, userId);
  const conversationId = json<{ conversationId?: string }>(r.input, {}).conversationId;
  const host = isToolOwner(userId);
  if (!host && (!conversationId || (await findThread(app, conversationId))?.userId !== userId ||
      (await runSubjects(app, r.id)).identityId !== userId)) throw new HttpError(404, "没有这次问答");
  const spaces = await scopeFor(app, userId, null);
  if (spaces && !spaces.includes(r.space_id ?? "personal")) throw new HttpError(404, `没有这次运行：${id}`);
  const anchor = r.kind === "ask" ? await questionOf(app, r, userId) : null;
  if (!anchor) throw new HttpError(400, "只能把助手回答过的问答收进评测集（唤醒、协调轮次和群里的批量消息不算）");
  if (!ended(r)) throw new HttpError(400, "这次问答还没结束，结束后再收");
  if (opts.scope === "turn") {
    if (opts.from || opts.to) throw new HttpError(400, "只收这一轮时不用指定起止运行");
    return { anchor, questions: [anchor], segment: [anchor], suggested: [0, 0] };
  }
  const rows = await all<HistoryRow>(app.db, `select * from runs where json_extract(input, '$.conversationId') = ?
    or (lane = ? and json_extract(input, '$.conversationId') is null) order by created_at, rowid`, anchor.conversationId, anchor.conversationId);
  const at = rows.findIndex((x) => x.id === r.id);
  const before: Question[] = [];
  const after: Question[] = [];
  const pause = (prev: Question, next: Question) => Date.parse(next.asOf) - Date.parse(prev.answerAt ?? prev.run.finished_at ?? prev.asOf);
  const separated = (prev: Question, next: Question) => pause(prev, next) > GAP;
  const readable = await exampleReader(app, userId);
  for (const step of [-1, 1]) {
    let last = anchor;
    for (let i = at + step; i >= 0 && i < rows.length; i += step) {
      const row = rows[i];
      // Wakes, coordination, front-desk replies and turns folded into another are not questions: step over them.
      if (joinedInto(row) || row.kind !== "ask" || !ended(row)) continue;
      if (!await readable(row) || !host && (await runSubjects(app, row.id)).identityId !== userId || (row.space_id ?? "personal") !== anchor.spaceId) break;
      const q = await questionOf(app, row, userId);
      if (!q) continue;
      if (step < 0 ? separated(q, last) : separated(last, q)) break;
      (step < 0 ? before : after).push(q);
      last = q;
    }
  }
  const segment = [...before.reverse(), anchor, ...after];
  // Without bounds, a case is the rounds around this one with no long pause: a question asked hours
  // later in the same chat is usually another matter, though it can still be picked within the segment.
  const here = before.length;
  let start = here, end = here;
  while (start > 0 && pause(segment[start - 1], segment[start]) <= PAUSE) start--;
  while (end < segment.length - 1 && pause(segment[end], segment[end + 1]) <= PAUSE) end++;
  const boundary = async (id: string | undefined, fallback: number) => id === undefined ? fallback : await seqFindIndex(segment, async (q) => q.run.id === (await resolveCaseRun(app, id, userId)).id);
  const from = await boundary(opts.from, start);
  const to = await boundary(opts.to, end);
  if (from < 0 || to < from) throw new HttpError(400, "起止运行须在同一段会话内，起点不能晚于终点");
  return { anchor, questions: segment.slice(from, to + 1), segment, suggested: [start, end] };
}

export async function previewCase(app: App, id: string, opts: CaseRange, userId: string) {
  const { anchor, questions, segment, suggested } = await caseQuestions(app, id, opts, userId);
  const head = (text: string) => Array.from(text).slice(0, 200).join("");
  // Bounds given: what would go in. None: every round that may be picked, and which ones go in by default.
  const listed = opts.from || opts.to || opts.scope === "turn" ? questions : segment;
  return { kind: questions.length > 1 ? "session" : "ask", runId: anchor.run.id, turns: listed.map((q) => ({ runId: q.run.id, asOf: q.asOf, asker: q.asker ?? "本人", question: head(q.question), answer: head(q.answer) })),
    ...(listed === segment ? { suggested: { from: suggested[0], to: suggested[1] } } : {}) };
}

export async function originalTurn(app: App, q: Question): Promise<EvalTurn> {
  const { run: r } = q;
  const ms = r.started_at && r.finished_at ? Date.parse(r.finished_at) - Date.parse(r.started_at) : undefined;
  const emoji = (await all<{ emoji: string }>(app.db, "select emoji from feedback where run_id = ? and removed_at is null and on_bot = 1 and actor_kind = 'owner' order by at", r.id)).map((x) => x.emoji);
  const original: Original = { answer: q.answer, ai: json(r.ai, null), ...(q.reaction.said ? { said: q.reaction.said } : {}), ...(emoji.length ? { emoji } : {}), ...(ms !== undefined ? { ms } : {}) };
  return { runId: r.id, asOf: q.asOf, asker: q.asker ?? "本人", question: q.question, original };
}
