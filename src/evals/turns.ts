import type { App } from "../core/app.ts";
import { all, one } from "../core/db.ts";
import { OWNER, scopeFor } from "../core/users.ts";
import { HttpError, json } from "../core/util.ts";
import { questionOf, type Question, type RunRow } from "../agents/replay.ts";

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

type CaseRun = RunRow & { user_id: string | null };
const ended = (r: RunRow) => r.status === "done" || r.status === "failed";
const joinedInto = (r: RunRow) => r.status === "cancelled" ? json<{ steeredInto?: string }>(r.output, {}).steeredInto : undefined;
const GAP = 6 * 3600_000;

export function resolveCaseRun(app: App, id: string, userId: string): CaseRun {
  const read = (id: string) => one<CaseRun>(app.db, "select * from runs where id = ? and coalesce(user_id, 'owner') = ?", id, userId);
  const r = read(id);
  if (!r) throw new HttpError(404, `没有这次运行：${id}`);
  const joined = joinedInto(r);
  if (!joined) return r;
  const target = read(joined);
  const conversation = json<{ conversationId?: string }>(r.input, {}).conversationId;
  return target && conversation && json<{ conversationId?: string }>(target.input, {}).conversationId === conversation ? target : r;
}

/** Original answers may also be in the search index. Keep them out of the re-run's transcript and reads. */
export function answerMessageIds(app: App, runIds: string[]): Set<string> {
  const ids = JSON.stringify(runIds);
  return new Set(all<{ id: string }>(app.db, `select id from messages where role = 'assistant' and run_id in (select value from json_each(?))
    union select message_id from lark_sent where run_id in (select value from json_each(?))`, ids, ids).map((r) => r.id));
}

/** Walk in run order, skipping absorbed messages. Any other non-question run is a boundary. */
export function caseQuestions(app: App, id: string, opts: CaseRange = {}, userId = OWNER): { anchor: Question; questions: Question[] } {
  const r = resolveCaseRun(app, id, userId);
  const spaces = scopeFor(app, userId, null);
  if (spaces && !spaces.includes(r.space_id ?? "personal")) throw new HttpError(404, `没有这次运行：${id}`);
  const anchor = r.kind === "ask" ? questionOf(app, r) : null;
  if (!anchor) throw new HttpError(400, "只能把助手回答过的问答收进评测集（唤醒、协调轮次和群里的批量消息不算）");
  if (!ended(r)) throw new HttpError(400, "这次问答还没结束，结束后再收");
  if (opts.scope === "turn") {
    if (opts.from || opts.to) throw new HttpError(400, "只收这一轮时不用指定起止运行");
    return { anchor, questions: [anchor] };
  }
  const rows = all<CaseRun>(app.db, `select * from runs where json_extract(input, '$.conversationId') = ?
    or (lane = ? and json_extract(input, '$.conversationId') is null) order by created_at, rowid`, anchor.conversationId, anchor.conversationId);
  const at = rows.findIndex((x) => x.id === r.id);
  const before: Question[] = [];
  const after: Question[] = [];
  const separated = (prev: Question, next: Question) => Date.parse(next.asOf) - Date.parse(prev.answerAt ?? prev.run.finished_at ?? prev.asOf) > GAP;
  for (const step of [-1, 1]) {
    let last = anchor;
    for (let i = at + step; i >= 0 && i < rows.length; i += step) {
      const row = rows[i];
      // Wakes, coordination, front-desk replies and turns folded into another are not questions: step over them.
      if (joinedInto(row) || row.kind !== "ask" || !ended(row)) continue;
      if ((row.user_id ?? OWNER) !== userId || (row.space_id ?? "personal") !== anchor.spaceId) break;
      const q = questionOf(app, row);
      if (!q) continue;
      if (step < 0 ? separated(q, last) : separated(last, q)) break;
      (step < 0 ? before : after).push(q);
      last = q;
    }
  }
  const segment = [...before.reverse(), anchor, ...after];
  const boundary = (id: string | undefined, fallback: number) => id === undefined ? fallback : segment.findIndex((q) => q.run.id === resolveCaseRun(app, id, userId).id);
  const from = boundary(opts.from, 0);
  const to = boundary(opts.to, segment.length - 1);
  if (from < 0 || to < from) throw new HttpError(400, "起止运行须在同一段会话内，起点不能晚于终点");
  return { anchor, questions: segment.slice(from, to + 1) };
}

export function previewCase(app: App, id: string, opts: CaseRange, userId: string) {
  const { anchor, questions } = caseQuestions(app, id, opts, userId);
  const head = (text: string) => Array.from(text).slice(0, 200).join("");
  return { kind: questions.length > 1 ? "session" : "ask", runId: anchor.run.id, turns: questions.map((q) => ({ runId: q.run.id, asOf: q.asOf, asker: q.asker ?? "本人", question: head(q.question), answer: head(q.answer) })) };
}

export function originalTurn(app: App, q: Question): EvalTurn {
  const { run: r } = q;
  const ms = r.started_at && r.finished_at ? Date.parse(r.finished_at) - Date.parse(r.started_at) : undefined;
  const emoji = all<{ emoji: string }>(app.db, "select emoji from feedback where run_id = ? and removed_at is null and on_bot = 1 and actor_kind = 'owner' order by at", r.id).map((x) => x.emoji);
  const original: Original = { answer: q.answer, ai: json(r.ai, null), ...(q.reaction.said ? { said: q.reaction.said } : {}), ...(emoji.length ? { emoji } : {}), ...(ms !== undefined ? { ms } : {}) };
  return { runId: r.id, asOf: q.asOf, asker: q.asker ?? "本人", question: q.question, original };
}
