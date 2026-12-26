import { seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, run, tx } from "../../core/db.ts";
import { HttpError, json, now, truncate } from "../../core/util.ts";
import { DECISION_SCENES } from "../../kernel/asks/decision-scenes.ts";
import { addRemindExample, dropRemindExample, listRemindExamples } from "../../kernel/asks/notify-lessons.ts";
import { quietRows, type QuietRow, type VerdictEntry } from "../../kernel/runs/handling.ts";
import { requireIntake } from "./enabled.ts";
import { defaultContext, getContext, listContexts } from "./listen.ts";
import { casesForMessage } from "./listen-cases.ts";
import { recordCase } from "./watch-trial.ts";

/**
 * 判成“不用管”的消息和本人的一句“这条该提醒我”（数据页四个入口的结论那里）。标过的进三处：判断像不像“不用提醒”时一起给模型看的例子
 * （kernel/asks/notify-lessons.ts）、判断记录的事后标注（判断方案回放和门槛建议读它）、关注的案例（listen-coach 复盘读它）。
 */
const DAYS = 7, LIMIT = 100, MARKED = "本人标了“这条该提醒我”";
export type QuietMessage = { id: string; at: string; entry: VerdictEntry; chat: string; sender: string; text: string; why: string; runId: string | null; source: { id: string; line: number | null } | null; marked: boolean };

/** 这个人的：成员关注里的不算在本人的里面。 */
async function theirs(app: App, userId: string, q: Parameters<typeof quietRows>[1]) {
  const others = new Set((await listContexts(app)).filter((c) => c.userId !== userId).map((c) => c.id));
  return (await quietRows(app, q)).filter((r) => !others.has(r.rule));
}

/** 最近 7 天某个入口判成“不用管”的消息，新的在前。 */
export async function quietMessages(app: App, userId: string, entry: VerdictEntry): Promise<{ messages: QuietMessage[]; more: number }> {
  requireIntake();
  const seen = new Map<string, QuietRow>();
  for (const r of await theirs(app, userId, { since: new Date(Date.now() - DAYS * 86400_000).toISOString() })) if (r.actor === entry && !seen.has(r.message_id)) seen.set(r.message_id, r);
  const rows = [...seen.values()].slice(0, LIMIT), marked = new Set((await listRemindExamples(app, userId)).map((x) => x.id));
  const said = new Map(rows.length ? (await all<{ id: string; output: string | null }>(app.db, `select id, output from runs where id in (${rows.map(() => "?").join(",")})`, ...rows.map((r) => r.run_id ?? ""))).map((r) => {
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
export async function markRemind(app: App, userId: string, messageId: string, remind: boolean) {
  requireIntake();
  const rows = await theirs(app, userId, { messageId }), m = rows[0];
  if (!m) throw new HttpError(404, "没有这条判成“不用管”的消息");
  const at = now(), runs = [...new Set(rows.flatMap((r) => r.run_id ?? []))];
  await tx(app.db, async () => {
    if (remind) await addRemindExample(app, userId, { id: messageId, text: `${m.chat_name ? `群「${m.chat_name}」里` : ""}${m.sender_name}：${truncate(m.content.replace(/\s+/g, " "), 200)}` });
    else await dropRemindExample(app, userId, messageId);
    // 一次判断或一个案例可以涵盖多条消息，最后一条取消时才撤掉共用的标注。
    const remaining = new Set(remind ? [] : (await listRemindExamples(app, userId)).map(x => x.id));
    const keep = new Set(remaining.size && runs.length ? (await all<{ run_id: string }>(app.db,
      `select run_id from handled_messages where message_id in (${[...remaining].map(() => "?").join(",")}) and verdict = 'quiet' and run_id is not null`,
      ...remaining)).map(r => r.run_id) : []);
    // 只改“不用提醒”“不用看”的那次判断：同一次运行里别的判断和这句话无关。
    for (const d of runs.length ? await all<{ id: string; ref: string; scene: string; taken: string; stop_choice: string | null }>(app.db, `select id, ref, scene, taken, stop_choice from decisions where ref in (${runs.map(() => "?").join(",")}) and scene in ('triage','watch') and adopted = 1`, ...runs) : []) {
      if (keep.has(d.ref) || d.taken !== (d.stop_choice ?? DECISION_SCENES[d.scene as "triage" | "watch"].risky)) continue;
      if (remind) await run(app.db, "update decisions set label = 'needed', label_why = ?, labelled_at = ? where id = ?", MARKED, at, d.id);
      else await run(app.db, "update decisions set label = null, label_why = null, labelled_at = null where id = ? and label_why = ?", d.id, MARKED);
    }
    for (const id of new Set(await seqMap(rows, async (r) => (r.actor === "watch" || r.actor === "situation") && (await getContext(app, r.rule))?.id || (await defaultContext(app)).id))) {
      const samples = await casesForMessage(app, id, messageId);
      if (!remind) {
        for (const sample of samples) {
          if (sample.messageIds.some(mid => remaining.has(mid))) continue;
          await run(app.db, "update reply_samples set verdict = null, note = null where id = ? and note = ?", sample.id, MARKED);
        }
      } else {
        const sample = samples[0]?.id ?? await recordCase(app, (await getContext(app, id))!, { chatId: m.chat_id, chatName: m.chat_name ?? "", runId: null, asker: m.sender_name, ask: truncate(m.content, 800), replyTo: messageId });
        await run(app.db, "update reply_samples set verdict = 'should-reply', note = ?, decided_at = coalesce(decided_at, ?) where id = ?", MARKED, at, sample);
      }
    }
  });
  return { marked: remind };
}
