import type { App } from "./app.ts";
import { one } from "./db.ts";
import { OWNER } from "./users.ts";

/**
 * Whether the item notices the assistant starts by itself reach a person's Feishu (`notify.itemPush`,
 * the owner's setting: one switch for the owner, a default for members and a switch per member).
 * Off, they stay on the web list and the item's timeline without a push and without counting as
 * unread (like `silent`); the items, findings and memories are made as before.
 *
 * Which notices: the ones background work on items sends on its own — 整理新材料, the patrol, an item's
 * follow-up and wrap-up, the deadline check, flows (their runs, and the host's notices about an item
 * outside any run, such as a flow's stage card or an item that changed) and the daily item digest. Not:
 * anything a conversation, a rule, a delegation or 有人找你 sends, questions and approval cards (`askId`),
 * or a reminder at the time the person set (`scheduled`).
 */
const ITEM_KINDS = new Set(["ingest", "heartbeat", "item-follow", "item-settle", "item-deadline-check", "flow-reconcile", "flow-blocker-check", "flow-review", "flow-stage", "flow-runner", "work-state"]);

export type ItemPushInput = { userId: string; runId?: string | null; entity?: string; digest?: unknown; scheduled?: boolean; askId?: string };

/** One of the notices the setting is about. */
export function assistantItemNotice(app: App, n: Omit<ItemPushInput, "userId">): boolean {
  if (n.askId || n.scheduled) return false;
  if (n.digest) return true;
  if (n.runId) {
    const kind = one<{ kind: string }>(app.db, "select kind from runs where id = ?", n.runId)?.kind;
    if (kind) return ITEM_KINDS.has(kind);
  }
  return n.entity === "item";
}

/** The person gets these pushed (the owner unless turned off; a member only when the owner turned it on). */
export function itemPushOn(app: App, userId: string): boolean {
  const s = app.config.notify.itemPush;
  if (userId === OWNER) return s.owner;
  return s.people[userId] ?? s.members;
}

/** Why this notification is kept off the person's Feishu, or null when it goes out as usual. */
export function itemPushMuted(app: App, n: ItemPushInput): string | null {
  if (itemPushOn(app, n.userId) || !assistantItemNotice(app, n)) return null;
  return "助手自己发起的事项提醒没有设为推到飞书，只记在这里";
}
