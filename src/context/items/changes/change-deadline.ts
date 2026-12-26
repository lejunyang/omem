import { seqFlatMap } from "../../../core/seq.ts";
import { cancelAsk } from "../../../kernel/asks/asks.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { notifyChange } from "./change-notice.ts";
import { json, now } from "../../../core/util.ts";
import { refName } from "../work/evidence.ts";
import { getItem, upsertItem } from "../store.ts";

type Deadline = { id: string; item_id: string; due: string | null; summary: string; refs: string; ask_id: string | null };

export async function applyDeadline(app: App, c: Deadline, actor: "agent" | "user", runId?: string) {
  const item = await getItem(app, c.item_id), refs = json<string[]>(c.refs, []);
  const changed = item.dueAt !== c.due && !(item.dueAt?.includes("T") && c.due?.includes("T") && Date.parse(item.dueAt) === Date.parse(c.due));
  if (changed) await upsertItem(app, c.item_id, { dueAt: c.due, sourceRefs: refs, note: `${c.summary}（依据：${refs.join(" ")}）` }, actor, runId);
  await run(app.db, "update item_changes set status='merged',updated_at=? where id=?", now(), c.id);
  if (actor === "agent" && c.ask_id) await cancelAsk(app, c.ask_id, "截止时间已经更新");
  if (changed) for (const other of await all<{ id: string; ask_id: string | null }>(app.db, "select id,ask_id from item_changes where item_id=? and type='deadline' and status='asked' and id!=?", c.item_id, c.id)) {
    await run(app.db, "update item_changes set status='dismissed',updated_at=? where id=?", now(), other.id);
    if (other.ask_id) await cancelAsk(app, other.ask_id, "截止时间已经另外定了");
  }
  return changed;
}

/** A deadline moved earlier and now this close is one the owner has to act on; any other move is only written down. */
const SOON_MS = 24 * 3600_000;

/**
 * A deadline the assistant settled from what was said (a meeting, a flow's follow-up): the item's due
 * date changes and the change is on its timeline. The owner is told on the item's notice list without a
 * ping (docs/v2/context/item-maintenance.md “事项通知”); only a deadline moved earlier that is now less than a
 * day away is put to them, as something to act on.
 */
export async function decidedDeadline(app: App, c: Deadline, runId?: string) {
  const item = await getItem(app, c.item_id), refs = json<string[]>(c.refs, []);
  if (!await applyDeadline(app, c, "agent", runId)) return false;
  const title = `「${item.title}」截止时间变了`;
  const previous = await one<{ id: string }>(app.db, "select id from notifications where title=? and json_extract(context,'$.entityId')=? order by rowid desc limit 1", title, item.id);
  const before = item.dueAt ? Date.parse(item.dueAt) : NaN, after = c.due ? Date.parse(c.due) : NaN;
  const urgent = Number.isFinite(before) && Number.isFinite(after) && after < before && after - Date.now() < SOON_MS;
  // Cited after the sentence it supports, by who said it where (the card names an unnamed one the same way).
  const cited = (await seqFlatMap(refs.slice(0, 3), async ref => {
    const label = await refName(app, ref, item.userId);
    return label ? [`[${label}](${ref})`] : [];
  })).join(" ");
  const body = `${c.summary}${cited ? ` ${cited}` : ""}\n\n截止时间：${item.dueAt ?? "未定"} → ${c.due ?? "未定"}`;
  await notifyChange(app, {
    userId: item.userId, title, body, entity: "item", entityId: item.id, sourceRefs: refs, runId, link: `#/items/${item.id}`, ...(previous ? { replaces: previous.id } : {}),
    ...(urgent
      ? { need: "act" as const, ask: `截止时间提前到 ${c.due}，看一下来不来得及`, did: "按说的改了这件事的截止时间" }
      : { urgency: "silent" as const }),
  });
  return true;
}
