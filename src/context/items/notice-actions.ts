import { queueCard } from "../../kernel/asks/actions/execute.ts";
import { seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { one, run, dbAfter } from "../../core/db.ts";
import { chatMessagesOf, markReadIds, type NoticeFeedback, type Notification } from "../../kernel/asks/notify.ts";
import { HttpError, json, newId, now, truncate } from "../../core/util.ts";
import { canWrite } from "../../core/users.ts";
import { decideNext } from "./work/lines.ts";
import { FEEDBACK } from "./notice.ts";
import { addItemEvent, getItem, isClosed, upsertItem } from "./store.ts";

/**
 * What the owner answers on an item notice's card (docs/v2/context/item-maintenance.md “事项通知”): a next step
 * (`options`, or their own words) sets the assistant going on it — a run of the main assistant on the
 * item, like a line's next step (items/lines.ts decideNext), whose result comes back as this card's
 * result; or a word on the notice itself from the feedback list. 这件事办完了 / 不用再跟这件事 settle the
 * item (what 已处理 / 忽略 did); the others are recorded as the notice's outcome (core/notify-outcome.ts),
 * which the runs that tell the owner things read back as “本人对以往提醒的反应”, so the same kind gets rarer
 * or better. Only a button bound to the reviewed notification approves an exact operation.
 */

/** Recorded as the notification's outcome right away (the two-day labelling leaves it alone then). */
const OUTCOME: Record<NoticeFeedback | "option" | "text", "acted" | "known" | "negative"> = { useful: "acted", known: "known", mute: "negative", wrong: "negative", done: "acted", drop: "acted", option: "acted", text: "acted" };

type Row = { id: string; title: string; body: string; user_id: string; context: string | null };

export type NoticeAnswer = { option: number; reviewed?: string } | { feedback: NoticeFeedback } | { text: string };

/**
 * The owner answered on a notice's card. `by`: the person who did (only the item's own person may);
 * `name`: how they are called on the card. Returns what the card says now, and the toast.
 */
export async function answerNotice(app: App, notificationId: string, itemId: string, answer: NoticeAnswer, by: string | null, name = "你"): Promise<{ toast: string; said: string; runId?: string }> {
  const row = await one<Row>(app.db, "select id, title, body, user_id, context from notifications where id = ?", notificationId);
  if (!row) throw new HttpError(404, "这条提醒已经不在了");
  const n = { ...json<Partial<Notification>>(row.context, {}), id: row.id, title: row.title, body: row.body, userId: row.user_id } as Notification;
  if (n.entityId !== itemId) throw new HttpError(400, "按钮与事项不匹配");
  const item = await getItem(app, itemId);
  if (!by || item.userId !== by || row.user_id !== by || !await canWrite(app, by, item.spaceId)) throw new HttpError(403, "只有这件事的本人能处理");
  if (n.feedback) throw new HttpError(409, "这张卡片已经处理过了");
  let said = "";
  let label = "";
  let runId: string | null = null;
  let choice: NoticeFeedback | "option" | "text";
  if ("option" in answer) {
    const o = n.options?.[answer.option];
    if (!o) throw new HttpError(400, "没有这个选项");
    choice = "option";
    label = o.label;
    if (o.plan) {
      if (answer.reviewed !== n.id || o.then || o.send || isClosed(item.status) || o.plan.scope.itemId !== itemId ||
          (n as { replacedBy?: string }).replacedBy) throw new HttpError(409, "请在有效的提醒上核对操作后确认");
      runId = await queueCard(app, by, { kind: "notice", id: n.id, option: answer.option }, o.plan);
      said = `${name}确认了「${o.label}」，已安排卡上的 ${o.plan.calls.length} 项操作。完成后告诉你结果。`;
    } else if (o.send) {
      if (answer.reviewed !== n.id || o.then || isClosed(item.status)) throw new HttpError(409, "请在最新提醒上核对群和正文后确认");
      const { approveSend } = await import("./notice-send/execute.ts");
      runId = await approveSend(app, item, n.id, answer.option);
      said = o.send.invite?.mode === "ask" ? `已确认，等${o.send.invite.name}同意代拉后再发。` : `已确认，正在处理发往「${o.send.name}」的提醒。`;
    } else if (o.then) {
      runId = await startStep(app, n, item.id, o.then, o.label, by);
      said = `${name}选了「${o.label}」，助手接着去做：${truncate(o.then, 120)}。做完把结果发给你。`;
    } else {
      await addItemEvent(app, item.id, "note", `本人在提醒上选了「${o.label}」：${truncate(n.title, 80)}`, "user", [], n.runId ?? undefined);
      said = `${name}选了「${o.label}」。`;
    }
  } else if ("text" in answer) {
    const text = answer.text.trim();
    if (!text) throw new HttpError(400, "写一句要助手做什么");
    choice = "text";
    label = truncate(text, 30);
    runId = await startStep(app, n, item.id, text, "", by);
    said = `助手照${name}写的接着做：${truncate(text, 120)}。做完把结果发给你。`;
  } else {
    const f = FEEDBACK.find((x) => x.value === answer.feedback);
    if (!f) throw new HttpError(400, "没有这个反馈");
    choice = f.value;
    label = f.text;
    said = f.said;
    if (f.value === "done" || f.value === "drop") {
      if (!isClosed(item.status)) await upsertItem(app, item.id, { status: f.value === "done" ? "done" : "cancelled", note: f.value === "done" ? `本人在提醒卡片上说这件事办完了` : `本人在提醒卡片上说不用再跟这件事` }, "user");
    } else if (f.value === "wrong") {
      // On the item's timeline, where the next run on it reads: the conclusion it told was wrong.
      await addItemEvent(app, item.id, "note", `本人说这条提醒的结论不对：「${truncate(n.title, 80)}」`, "user", [], n.runId ?? undefined);
    }
  }
  const at = now();
  await run(app.db, "update notifications set outcome = ?, outcome_at = ?, context = json_set(coalesce(context, '{}'), '$.feedback', json(?)) where id = ?",
    OUTCOME[choice], at, JSON.stringify({ choice, at, label, ...(runId ? { runId } : {}) }), n.id);
  await markReadIds(app, [n.id]);
  // 这类不用提醒: the same lesson 忽略 and a disliking reaction teach (an ignore rule the push consults).
  if (choice === "mute") {
    void import("../../kernel/asks/notify-reactions.ts")
      .then(({ handleNegativeNotification }) => dbAfter(() => handleNegativeNotification(app, n.id, "ignore")))
      .catch((e) => console.warn(`[omem] 学习免提醒规则失败：${(e as Error).message}`));
  }
  return { toast: choice === "option" || choice === "text" ? (runId ? "已交给助手" : "好的") : label, said, ...(runId ? { runId } : {}) };
}

/** Only the groups whose messages the notice actually cites. */
export async function noticeChats(app: App, refs: string[]) {
  const ids = await chatMessagesOf(app, refs);
  const chats = await seqMap(ids, async m => (await one<{ chat_id: string }>(app.db, "select chat_id from lark_messages where message_id = ?", m))?.chat_id);
  return [...new Set(chats.filter((c): c is string => !!c))];
}

/** The step the owner set going: one next step on the item, started at once (items/lines.ts decideNext). */
async function startStep(app: App, n: Notification, itemId: string, text: string, label: string, by: string): Promise<string | null> {
  const at = now();
  const id = newId("nx");
  const refs = (n.sourceRefs ?? []).filter((r) => /^(src|mem|msg):/.test(r));
  await run(app.db, "insert into item_next(id,item_id,text,why,refs,kind,status,run_id,created_at,updated_at) values(?,?,?,?,?,'read','open',?,?,?)",
    id, itemId, truncate(text.trim(), 200), truncate(`本人在提醒「${n.title}」上${label ? `选了「${label}」` : "写了这一步"}`, 400), JSON.stringify(refs), n.runId ?? null, at, at);
  // The chats the notice cites: where a reply it asks for goes (as a draft the owner confirms).
  const chats = await noticeChats(app, refs);
  return (await decideNext(app, id, "doing", by, "user", { id: n.id, label, title: n.title, ...(chats.length ? { chats } : {}) })).runId;
}
