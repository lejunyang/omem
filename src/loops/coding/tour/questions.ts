import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { HttpError, newId, now, truncate } from "../../../core/util.ts";
import { receive } from "../../../kernel/agent/session/inbox.ts";
import type { Run } from "../../../kernel/agent/run/runs.ts";
import { fileChanges, rangeText } from "./changes.ts";
import type { Segment, Step, Why } from "./format.ts";
import { changeNotes, notesOf, piecesOf, type Notes, type Question } from "./notes.ts";
import type { Saved } from "./store.ts";
import type { Trial } from "./trial.ts";

/**
 * Questions put to a piece of the code tour (docs/v2/loops/coding/code-tour.md §6): one conversation per reader and
 * work, so each question knows the ones before it, and every message carries the code it is about, what the
 * tour says there and where it took its reasons from. The answers stay in that conversation, an ordinary one.
 */
const SOURCE: Record<Why["source"], string> = { record: "有记录", self: "编码者自述", guess: "推测", none: "没有记录" };
const CODE_SHOWN = 12_000;

/** The changed blocks of a piece, as a diff. */
function codeOf(saved: Saved, seg: Segment): string {
  const f = fileChanges(saved.patches).find((x) => x.space === seg.space && x.path === seg.file);
  const from = seg.start ?? 1, to = seg.end ?? Infinity;
  return (f?.blocks ?? []).filter((b) => (seg.side === "old" ? b.oldStart <= to && b.oldEnd >= from : b.newStart <= to && Math.max(b.newEnd, b.newStart) >= from))
    .map((b) => [`@@ 改动前 ${b.oldStart} 行起，改动后 ${b.newStart} 行起 @@`, ...b.removed.map((l) => `-${l}`), ...b.added.map((l) => `+${l}`)].join("\n")).join("\n");
}
/** What came of trying the change without this code; the output's end says which check minds. */
const tried = (trials: Trial[]) => trials.map((t) => (t.state === "waiting" ? `宿主${t.text}，结果会显示在这段代码下面，不用自己去跑，也不要猜结果。` : `宿主真的试过：${t.text}${t.old ? "（试的是更早一版代码）" : ""}（命令：${t.command}）${t.output ? `\n\`\`\`\n${truncate(t.output.slice(-2000), 2000)}\n\`\`\`` : ""}`)).join("\n\n");
function about(saved: Saved, step: Step | undefined, seg: Segment | undefined, trials: Trial[] = []): string {
  const { background: b, steps } = saved.tour, multi = saved.tour.repos.length > 1;
  return [
    `这次改动要解决的：${b.problem}`,
    step ? `第 ${steps.indexOf(step) + 1} 步：${step.title}${step.about ? `。${step.about}` : ""}` : "",
    seg ? [
      `代码：${rangeText(seg, multi)}`, `\`\`\`diff\n${truncate(codeOf(saved, seg), CODE_SHOWN)}\n\`\`\``, `导读说它做什么：${seg.what}`,
      `导读说的原因：\n${seg.why.map((w) => `- ${SOURCE[w.source]}：${w.text}${w.quote ? `（原文「${w.quote}」，出自${w.label}${w.ref ? `，${w.ref}` : ""}）` : ""}`).join("\n")}`,
      seg.shape ? `导读对写法的看法：${seg.shape.text}` : "", tried(trials),
    ].filter(Boolean).join("\n\n") : "",
  ].filter(Boolean).join("\n\n");
}

/** `last`: the round whose code the reader is looking at. `stale`: the code went on after the tour. */
export async function askTour(app: App, o: { root: Run; last: Run; saved: Saved; userId: string; text: string; key?: string; stale: boolean; trials?: Trial[] }) {
  const { root, last, saved, userId } = o;
  const piece = o.key ? piecesOf(saved).find((p) => p.key === o.key) : undefined;
  if (o.key && !piece) throw new HttpError(409, "导读已经重写，这段代码不在里面了，刷新后再问");
  const notes = notesOf(app, root.id, userId);
  const open = notes.conversationId && await one<{ id: string }>(app.db, "select id from conversations where id = ?", notes.conversationId);
  const where = piece ? `代码导读里的 ${rangeText(piece.seg, saved.tour.repos.length > 1)}` : "代码导读";
  const r = await receive(app, {
    userId, channel: "web", spaceId: root.spaceId ?? undefined, conversationId: open ? open.id : newId("c"),
    // A question is never taken for a command of the chat.
    text: `${o.text.startsWith("/") ? "问：" : ""}${o.text}\n\n（问的是「${root.title}」${where}。要看更多时，用 read_run ${last.id} 看任务、改动和评审，用 read_source 看代码${o.stale ? "；导读写好以后代码又改过，以现在的代码为准" : ""}。只回答，不改代码，也不开始新一轮。）`,
    context: about(saved, piece && saved.tour.steps.find((s) => s.id === piece.step), piece?.seg, o.trials), contextLabel: "代码导读里",
  });
  if (!r.messageId) throw new HttpError(409, r.reply ?? "这个问题没有发出去，再试一次");
  const q: Question = { id: newId("tq"), at: now(), text: o.text, messageId: r.messageId, conversationId: r.thread.id, ...(piece ? { place: piece.place } : {}) };
  changeNotes(app, root.id, userId, (n) => { n.conversationId = r.thread.id; n.questions.push(q); });
  return q.id;
}

export type Answer = { state: "waiting" | "answered" | "failed"; text: string };
/** What came back to each question so far, out of the conversation it was asked in. */
export async function answersOf(app: App, notes: Notes): Promise<Record<string, Answer>> {
  const out: Record<string, Answer> = {};
  for (const id of new Set(notes.questions.map((q) => q.conversationId))) {
    const rows = await all<{ id: string; role: string; text: string; run_id: string | null; meta: string | null }>(app.db, "select id, role, text, run_id, meta from messages where conversation_id = ? order by created_at, id", id);
    const replies = rows.filter((m) => m.role === "assistant").map((m) => ({ text: m.text, meta: JSON.parse(m.meta ?? "{}") as { replyTo?: string[]; interim?: boolean; failed?: boolean } }))
      .filter((m) => !m.meta.interim && Array.isArray(m.meta.replyTo));
    for (const q of notes.questions.filter((x) => x.conversationId === id)) {
      const reply = replies.filter((m) => m.meta.replyTo!.includes(q.messageId)).at(-1);
      if (reply) { out[q.id] = { state: reply.meta.failed ? "failed" : "answered", text: reply.text }; continue; }
      const runId = rows.find((m) => m.id === q.messageId)?.run_id;
      const status = runId ? (await one<{ status: string }>(app.db, "select status from runs where id = ?", runId))?.status : undefined;
      const lost = !rows.length ? "提问的会话已经删除。" : status === "failed" || status === "cancelled" ? "这一问没有答完，可以再问一次。" : "";
      out[q.id] = { state: lost ? "failed" : "waiting", text: lost };
    }
  }
  return out;
}
