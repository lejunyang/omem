import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { assistOn } from "../../kernel/identity/member-assist.ts";

/**
 * Whether the item notices the assistant starts by itself reach a person's Feishu. The owner's own switch
 * is `notify.itemPush.owner`; a member's is “推到飞书” of what the owner gives them (`members.assist`,
 * core/member-assist.ts), which the member may turn off for themselves. Off, they stay on the web list and
 * the item's timeline without a push and without counting as unread (like `silent`); the items, findings
 * and memories are made as before.
 *
 * Which notices: the ones background work on items sends on its own — 整理新材料, the patrol, an item's
 * follow-up and wrap-up, the deadline check, flows (their runs, and the host's notices about an item
 * outside any run, such as a flow's stage card or an item that changed), a line's next step done (its runs
 * go on the lane `line-next:<line>`), the daily item digest, and what a shared line tells its people (its
 * changes, an item of theirs put on it: items/shared-lines.ts). Not: anything a conversation, a rule, a
 * delegation or 有人找你 sends, questions and approval cards (`askId`), or a reminder at the time the person
 * set (`scheduled`). A member's routine runs count too (`input.routine`, items/member-routine.ts): his own
 * 关注 (channels/listen-member.ts) is work the assistant does for him unasked, like his line's next step.
 */
const ITEM_KINDS = new Set(["ingest", "heartbeat", "item-follow", "item-settle", "item-deadline-check", "flow-reconcile", "flow-blocker-check", "flow-review", "flow-stage", "flow-runner", "work-state"]);

export type ItemPushInput = { userId: string; runId?: string | null; entity?: string; digest?: unknown; scheduled?: boolean; askId?: string };

/** One of the notices the setting is about. */
export async function assistantItemNotice(app: App, n: Omit<ItemPushInput, "userId">): Promise<boolean> {
  if (n.askId || n.scheduled) return false;
  if (n.digest) return true;
  if (n.runId) {
    const r = await one<{ kind: string; lane: string | null; input: string | null }>(app.db, "select kind, lane, input from runs where id = ?", n.runId);
    if (r?.lane?.startsWith("line-next:")) return true;
    if (r?.input && routineInput(r.input)) return true;
    if (r?.kind) return ITEM_KINDS.has(r.kind);
  }
  return n.entity === "item";
}

function routineInput(input: string) {
  try {
    return (JSON.parse(input) as { routine?: unknown }).routine === true;
  } catch {
    return false;
  }
}

/** The person gets these pushed (the owner unless turned off; a member only when the owner gives it and they keep it). */
export const itemPushOn = (app: App, userId: string): Promise<boolean> => assistOn(app, userId, "push");

/** Why this notification is kept off the person's Feishu, or null when it goes out as usual. */
export async function itemPushMuted(app: App, n: ItemPushInput): Promise<string | null> {
  if (await itemPushOn(app, n.userId) || !await assistantItemNotice(app, n)) return null;
  return "助手自己发起的事项提醒没有设为推到飞书，只记在这里";
}
