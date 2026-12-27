import type { App } from "../../core/app.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { plainCitations } from "../../kernel/channels/common.ts";
import { deadlineReminder } from "./changes/deadline-check.ts";
import { validateItemRefs } from "./work/evidence.ts";
import { addItemEvent, dueReminders, itemEvents, reminderSchedule, upsertItem, type Item } from "./store.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";

/** priority 1 or a due date already past = time sensitive. */
export function itemIsUrgent(app: App, item: Item, at = new Date()): boolean {
  if (item.priority <= 1) return true;
  return !!item.dueAt && Date.parse(item.dueAt) <= at.getTime();
}

/**
 * Timed reminders are scheduled by the owner (or the assistant), so their push is never
 * "unread-gated": they are wanted by definition. At night only urgent/overdue ones push;
 * the rest are marked reminded at the next daytime run instead of re-pushing for days.
 * Nothing while the items module is off: the reminders keep their time and go out once it is on again.
 */
export async function deliverDueReminders(app: App, at = new Date()) {
  const delivered: Item[] = [];
  if (!moduleEnabled("items")) return delivered;
  for (const item of await dueReminders(app, at.toISOString())) {
    const valid: string[] = [], invalid: string[] = [];
    const schedule = await reminderSchedule(app, item);
    for (const ref of schedule.sourceRefs) {
      try { await validateItemRefs(app, [ref], item.userId); valid.push(ref); }
      catch { invalid.push(ref); }
    }
    const urgent = itemIsUrgent(app, item, at);
    try {
      // Explicitly scheduled: the owner chose the time, so it fires even in quiet hours;
      // urgent/overdue is marked so phone do-not-distrust (and future channels) can prioritise it.
      const precheck = await deadlineReminder(app, item, at, schedule.at);
      if (precheck === "hold") continue;
      if (precheck === "plain") await notify(app, { title: `提醒：${item.title}`, body: invalid.length ? plainCitations(item.detail) : item.detail, link: `#/items/${item.id}`, entity: "item", entityId: item.id, userId: item.userId, sourceRefs: valid, urgency: urgent ? "urgent" : "normal", scheduled: true });
      await addItemEvent(app, item.id, "reminded", precheck === "covered" ? "提醒已并入临期预查卡" : invalid.length ? "已按时提醒；部分来源已删除、行号失效或无访问权限，未作为通知链接" : "已按时提醒（含飞书操作卡片）", "agent", invalid);
      await upsertItem(app, item.id, { remindAt: null, status: item.status === "snoozed" ? "open" : item.status }, "agent");
      delivered.push(item);
    } catch (error) {
      // Keep its due time for retry when access recovers, but do not duplicate failure history.
      const text = `提醒未送达：${(error as Error).message}`;
      if ((await itemEvents(app, item.id)).at(-1)?.text !== text) await addItemEvent(app, item.id, "reminder-failed", text, "agent");
      console.warn(`[omem] ${item.id} ${text}`);
    }
  }
  return delivered;
}
