import type { App } from "../../core/app.ts";
import { one, run, tx, dbTurn, dbBegun } from "../../core/db.ts";
import { notify, type Notification } from "./notify.ts";
import { json, now } from "../../core/util.ts";
import { isOwner } from "../identity/permissions.ts";
import { resetApprovalStreak, setRung } from "./approval-ladder.ts";

// A reaction event, a repeated delivery and the two-day outcome pass may meet while the model is
// still working. Keep one call in flight; completed work is recorded on the notification itself.
const learning = new WeakMap<App, Map<string, Promise<void>>>();

/** This person's current notification that went out as this card (same id precedence as outcomes). */
export async function notificationForReaction(app: App, userId: string, messageId: string) {
  return (await one<{ id: string }>(app.db, `select id from notifications where user_id = ?
    and coalesce(json_extract(context, '$.larkMessageId'), json_extract(context, '$.pushed.messageId')) = ?
    and json_extract(context, '$.replacedBy') is null order by at desc limit 1`, userId, messageId))?.id;
}

/** Apply a person's negative feedback on their own notification once, to them alone. Explicit ignore clicks share the existing model path. */
export function handleNegativeNotification(app: App, id: string, via: "reaction" | "ignore" = "reaction"): Promise<void> {
  let pending = learning.get(app);
  if (!pending) learning.set(app, pending = new Map());
  const existing = pending.get(id);
  if (existing) return existing;
  const work = dbTurn(() => applyNegative(app, id, via)).finally(() => pending.delete(id));
  pending.set(id, work);
  return work;
}

async function applyNegative(app: App, id: string, via: "reaction" | "ignore") {
  const row = await one<{ userId: string; title: string; body: string; context: string | null }>(app.db, "select user_id as \"userId\", title, body, context from notifications where id = ?", id);
  if (!row) return;
  const c = json<Partial<Notification>>(row.context, {});
  if (c.negativeHandledAt) return;
  // A member's teaches what they want to be told of those looking for them (有人找你); their other notices are not learnt from.
  if (!await isOwner(app, row.userId) && !c.personal) return;
  const at = now();
  if (c.reportTool) {
    // Do this before any model work: the very next call must wait for the owner again.
    await setRung(app, c.reportTool, "ask");
    await tx(app.db, async () => {
      await resetApprovalStreak(app, c.reportTool!);
      await run(app.db, "update notifications set context = json_set(coalesce(context, '{}'), '$.negativeHandledAt', ?) where id = ?", at, id);
      await notify(app, { userId: row.userId, title: "工具已改回每次先问你", body: `你对「${c.reportTool}」做完后的汇报表示了不满意，这个工具改回每次先问你。在 设置 → 安全 可以改回去。`, link: "#/settings?tab=security", urgency: "later" });
    });
    return;
  }
  // The reminder of a handling that answered the asker by itself: what is disliked may be the reply.
  // Replies of that kind go back to drafts (always safe); no ignore rule is drawn from an unclear signal —
  // from then on the draft card's own buttons say what was wrong.
  if (via === "reaction" && c.runId) {
    const { demoteReplyFor, demotedText, settingsLink } = await import("../../loops/mentions/reply-ladder.ts");
    const demoted = await demoteReplyFor(app, c.runId);
    if (demoted) {
      await tx(app.db, async () => {
        await run(app.db, "update notifications set context = json_set(coalesce(context, '{}'), '$.negativeHandledAt', ?) where id = ?", at, id);
        await notify(app, { userId: row.userId, title: "替你回复改回先给你看草稿", body: await demotedText(app, row.userId, demoted), link: await settingsLink(app, row.userId), urgency: "later" });
      });
      return;
    }
  }
  if (via === "reaction" && (c.urgency === "urgent" || !app.config.notify.learnFromReactions)) return;
  const { learnIgnoreFromNotification } = await import("./notify-ai-gate.ts");
  const rule = await learnIgnoreFromNotification(app, row);
  await tx(app.db, async () => {
    await run(app.db, "update notifications set context = json_set(coalesce(context, '{}'), '$.negativeHandledAt', ?, '$.ignoreRule', json(?)) where id = ?", at, JSON.stringify(rule ? { id: rule.id, rule: rule.rule } : null), id);
    if (rule && via === "reaction") await notify(app, { userId: row.userId, title: "已记下这类不再提醒", body: `你对「${row.title}」这条提醒表示了不满意，以后这类不再提醒：${rule.rule}。不对的话在通知页的忽略规则里删掉。`, link: "#/notifications", urgency: "later" });
  });
}

/** Event callbacks and the outcome pass leave model work in the background, but not what the very next call goes by. */
export async function queueNegativeNotification(app: App, id: string) {
  void dbTurn(() => handleNegativeNotification(app, id)).catch((e) => console.warn(`[omem] 通知负反馈处理失败：${(e as Error).message}`));
  await dbBegun();
}
