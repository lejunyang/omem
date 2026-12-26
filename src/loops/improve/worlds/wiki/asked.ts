import { seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all, one } from "../../../../core/db.ts";
import { canonicalSourceId } from "../../../../context/sources/links/duplicates.ts";
import { versionAt } from "../../../../context/sources/versions.ts";
import { extractCites } from "../../../../context/wiki/store.ts";
import { signalOf } from "../../replay.ts";
import { TIME_CUT_KINDS, visibleLines } from "../../replay-view.ts";
import { questionOf } from "../../replay/questions.ts";
import { ownsExample, type HistoryRow } from "../../study-user.ts";
import type { Exam, Question } from "./exam.ts";
import { linesOf } from "./materials.ts";

export type AskedScope = { spaceId: string; userId: string; /** The moment the library was frozen. */ at: string; /** How far to either side of it. */ days: number; limit: number };

/** A long message is a log or a document that was pasted, not a question. */
const QUESTION_CHARS = 500;

/** A material's lines as they stood at a moment, null for a line that was not there yet; null when that cannot be told any more. */
async function linesAt(app: App, id: string, at: string): Promise<(string | null)[] | null> {
  const s = await one<{ kind: string; captured_at: string; updated_at: string }>(app.db, "select kind, captured_at, updated_at from sources where id = ?", id);
  // A record of a conversation has what was answered in it, and is not in the library that is examined.
  if (!s || s.captured_at > at || s.kind === "conversation") return null;
  const was = await versionAt(app, id, at), grows = TIME_CUT_KINDS.has(s.kind);
  // Of code no earlier text is kept: it says “now” whatever has changed since.
  if (!was || (was === "now" && s.updated_at > at && !grows)) return null;
  const lines = was === "now" ? await linesOf(app, id) : was.text.split("\n");
  if (!lines || !grows) return lines;
  const there = await visibleLines(app, { asOf: at }, id, lines.join("\n"));
  return lines.map((l, i) => there[i] ? l : null);
}

/** Where the lines an answer cited stand at the moment of freezing: in the same place, or further up or down with the same words. */
async function citeAt(app: App, cite: { ref: string; lineStart: number | null; lineEnd: number | null }, answeredAt: string, at: string): Promise<string | null> {
  if (cite.lineStart === null) return null;
  const id = await canonicalSourceId(app, cite.ref), then = await linesAt(app, id, answeredAt), frozen = then && await linesAt(app, id, at);
  const said = then?.slice(cite.lineStart - 1, cite.lineEnd!);
  if (!frozen || !said?.length || said.length <= cite.lineEnd! - cite.lineStart || said.some(l => l === null) || !said.join("").trim()) return null;
  const same = (from: number) => said.every((l, i) => frozen[from + i] === l);
  const from = same(cite.lineStart - 1) ? cite.lineStart - 1 : frozen.findIndex((_, i) => same(i));
  return from < 0 ? null : `src:${id}#L${from + 1}-L${from + said.length}`;
}

/**
 * Questions somebody asked in this space around the freezing whose answer the materials had at that moment: every
 * passage the answer cites was there then in the same words, and nobody corrected it. Only the first question of a
 * conversation, which is understood without the rest. Those asked after the freezing come first: no page can have been
 * written from them. `seen`: how many answers were looked at.
 */
export async function askedQuestions(app: App, { spaceId, userId, at, days, limit }: AskedScope): Promise<Exam & { seen: number }> {
  const moment = Date.parse(at), day = (n: number) => new Date(moment + n * 86_400_000).toISOString();
  const runs = (await all<{ id: string; created_at: string }>(app.db, "select id, created_at from runs where kind = 'ask' and space_id = ? and status = 'done' and created_at >= ? and created_at < ?", spaceId, day(-days), day(days)))
    .sort((a, b) => Number(a.created_at < at) - Number(b.created_at < at) || Math.abs(Date.parse(a.created_at) - moment) - Math.abs(Date.parse(b.created_at) - moment) || (a.id < b.id ? -1 : 1));
  const questions: Question[] = [], conversations = new Set<string>(), texts = new Set<string>();
  let seen = 0;
  for (const { id } of runs) {
    if (questions.length === limit) break;
    const run = (await one<HistoryRow>(app.db, "select * from runs where id = ?", id))!, q = await ownsExample(app, run, userId) ? await questionOf(app, run, userId) : null, question = q?.question.trim();
    if (!q || !question || q.context || question.length > QUESTION_CHARS || texts.has(question)) continue;
    seen++;
    const cites = extractCites(q.answer);
    // What it took from a memory is not in the materials.
    if (!["normal", "positive"].includes(await signalOf(app, q, null) ?? "") || !cites.length || /\bmem:/.test(q.answer)) continue;
    const there = await seqMap(cites, c => citeAt(app, c, q.answerAt ?? run.finished_at!, at));
    if (there.some(c => c === null)) continue;
    texts.add(question);
    if (q.conversationId) conversations.add(q.conversationId);
    questions.push({ id: `a${questions.length + 1}`, question, answer: q.answer, cites: [...new Set(there as string[])], from: "asked", at: q.asOf });
  }
  return { questions, conversations: [...conversations], seen };
}
