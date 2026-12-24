import type { App } from "../../core/app.ts";
import { all, one, run, tx } from "../../core/db.ts";
import { HttpError, json, now, truncate } from "../../core/util.ts";
import { DECISION_SCENES } from "../../kernel/asks/decision-scenes.ts";
import { addRemindExample, dropRemindExample, listRemindExamples } from "../../kernel/asks/notify-lessons.ts";
import type { VerdictEntry } from "../../kernel/runs/handling.ts";
import { requireIntake } from "./enabled.ts";
import { defaultContext, getContext } from "./listen.ts";
import { recordCase } from "./watch-trial.ts";

/**
 * 判成“不用管”的消息和本人的一句“这条该提醒我”（数据页四个入口的结论那里）。标过的进三处：判断像不像“不用提醒”时一起给模型看的例子
 * （kernel/asks/notify-lessons.ts）、判断记录的事后标注（判断方案回放和门槛建议读它）、关注的案例（listen-coach 复盘读它）。
 */
const DAYS = 7, LIMIT = 100, MARKED = "本人标了“这条该提醒我”";
export type QuietMessage = { id: string; at: string; entry: VerdictEntry; chat: string; sender: string; text: string; why: string; runId: string | null; source: { id: string; line: number | null } | null; marked: boolean };
type Row = { message_id: string; actor: VerdictEntry; rule: string; run_id: string | null; at: string; chat_id: string; chat_name: string | null; sender_name: string; content: string; create_ms: number; source_id: string | null; line: number | null };

/** 这个人的、哪个入口都没提醒没答的消息；成员关注里的不算在本人的里面。一条消息只留最后一个入口的那行。 */
function quietRows(app: App, userId: string, q: { since?: string; messageId?: string }) {
  return all<Row>(app.db, `select h.message_id, h.actor, h.rule, h.run_id, h.at, m.chat_id, l.name chat_name, m.sender_name, m.content, m.create_ms, m.source_id, m.line
    from handled_messages h join lark_messages m on m.message_id = h.message_id left join lark_cursors l on l.chat_id = m.chat_id left join listen_contexts c on c.id = h.rule
    where h.verdict = 'quiet' and h.channel like 'handled:%' and (c.id is null or c.user_id = ?) and ${q.messageId ? "h.message_id = ?" : "h.at >= ?"}
      and not exists (select 1 from handled_messages o where o.message_id = h.message_id and o.verdict in ('notify','answered','owner'))
    order by h.at desc`, userId, q.messageId ?? q.since!);
}

/** 最近 7 天某个入口判成“不用管”的消息，新的在前。 */
export function quietMessages(app: App, userId: string, entry: VerdictEntry): { messages: QuietMessage[]; more: number } {
  requireIntake();
  const seen = new Map<string, Row>();
  for (const r of quietRows(app, userId, { since: new Date(Date.now() - DAYS * 86400_000).toISOString() })) if (r.actor === entry && !seen.has(r.message_id)) seen.set(r.message_id, r);
  const rows = [...seen.values()].slice(0, LIMIT), marked = new Set(listRemindExamples(app, userId).map((x) => x.id));
  const said = new Map(rows.length ? all<{ id: string; output: string | null }>(app.db, `select id, output from runs where id in (${rows.map(() => "?").join(",")})`, ...rows.map((r) => r.run_id ?? "")).map((r) => {
    const o = json<{ prefiltered?: string; stayQuiet?: string; triage?: { reason?: string }; summary?: string }>(r.output, {});
    return [r.id, o.prefiltered ?? o.stayQuiet ?? o.triage?.reason ?? o.summary ?? ""];
  }) : []);
  return {
    more: seen.size - rows.length,
    messages: rows.map((r) => ({
      id: r.message_id, at: new Date(r.create_ms).toISOString(), entry: r.actor, chat: r.chat_name ?? "", sender: r.sender_name, text: truncate(r.content, 500),
      why: truncate(said.get(r.run_id ?? "") ?? "", 300), runId: r.run_id, source: r.source_id ? { id: r.source_id, line: r.line } : null, marked: marked.has(r.message_id),
    })),
  };
}

/** 本人标上或取消“这条该提醒我”。 */
export function markRemind(app: App, userId: string, messageId: string, remind: boolean) {
  requireIntake();
  const rows = quietRows(app, userId, { messageId }), m = rows[0];
  if (!m) throw new HttpError(404, "没有这条判成“不用管”的消息");
  const at = now(), runs = [...new Set(rows.flatMap((r) => r.run_id ?? []))];
  tx(app.db, () => {
    if (remind) addRemindExample(app, userId, { id: messageId, text: `${m.chat_name ? `群「${m.chat_name}」里` : ""}${m.sender_name}：${truncate(m.content.replace(/\s+/g, " "), 200)}` });
    else dropRemindExample(app, userId, messageId);
    // 只改“不用提醒”“不用看”的那次判断：同一次运行里别的判断和这句话无关。
    for (const d of runs.length ? all<{ id: string; scene: string; taken: string; stop_choice: string | null }>(app.db, `select id, scene, taken, stop_choice from decisions where ref in (${runs.map(() => "?").join(",")}) and scene in ('triage','watch') and adopted = 1`, ...runs) : []) {
      if (d.taken !== (d.stop_choice ?? DECISION_SCENES[d.scene as "triage" | "watch"].risky)) continue;
      if (remind) run(app.db, "update decisions set label = 'needed', label_why = ?, labelled_at = ? where id = ?", MARKED, at, d.id);
      else run(app.db, "update decisions set label = null, label_why = null, labelled_at = null where id = ? and label_why = ?", d.id, MARKED);
    }
    for (const id of new Set(rows.map((r) => (r.actor === "watch" || r.actor === "situation") && getContext(app, r.rule)?.id || defaultContext(app).id))) {
      const mine = one<{ id: string }>(app.db, "select id from reply_samples where context_id = ? and instr(message_ids, ?) > 0 order by created_at desc limit 1", id, messageId)?.id;
      if (!remind) run(app.db, "update reply_samples set verdict = null, note = null where context_id = ? and instr(message_ids, ?) > 0 and note = ?", id, messageId, MARKED);
      else {
        const sample = mine ?? recordCase(app, getContext(app, id)!, { chatId: m.chat_id, chatName: m.chat_name ?? "", runId: null, asker: m.sender_name, ask: truncate(m.content, 800), replyTo: messageId });
        run(app.db, "update reply_samples set verdict = 'should-reply', note = ?, decided_at = coalesce(decided_at, ?) where id = ?", MARKED, at, sample);
      }
    }
  });
  return { marked: remind };
}
