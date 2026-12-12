import type { App } from "../../../core/app.ts";
import { all, one, run, tx } from "../../../core/db.ts";
import { OWNER } from "../../../core/users.ts";
import { newId, now } from "../../../core/util.ts";
import { isClosed } from "../store.ts";
import { anchorItemEvent } from "../../sources/links/cite-anchors.ts";

/**
 * Progress on an item found by a run that may read the item but not write it (`propose_item_update`,
 * agents/tools.ts: the 整理 of another space sees news about an item kept elsewhere). It used to wait
 * for someone to review it; nobody did, and it piled up as things waiting for the owner. It takes effect
 * by default now for the owner's own items: the host puts the note and its references (checked when it
 * was proposed) on the item's timeline, saying which space's 整理 it came from. A member's stay a proposal
 * for whoever may write the item to resolve (`resolve_item_proposal`), as the capabilities of members are
 * checked there. The item's fields and status are not touched,
 * so the run still has no say over the item itself. Progress for an item already closed is not merged
 * (and does not reopen it). Every row keeps how it was settled (`resolved_by = 'host'`), and a note that
 * does not belong can be taken off with `repair_item_association`.
 */
type Row = { id: string; item_id: string; user_id: string; from_space: string; note: string; source_refs: string; created_at: string };

const spaceName = (app: App, id: string) => one<{ name: string }>(app.db, "select name from spaces where id = ?", id)?.name ?? id;

/** Settle one pending proposal: `apply` when its item is still alive, `reject` when it has closed or is gone. */
export function settleItemUpdate(app: App, id: string): "apply" | "reject" | null {
  const p = one<Row>(app.db, "select id,item_id,user_id,from_space,note,source_refs,created_at from item_update_proposals where id = ? and status = 'pending'", id);
  if (!p || p.user_id !== OWNER) return null;
  const item = one<{ id: string; status: string; user_id: string | null; source_refs: string; space_id: string }>(app.db, "select id,status,user_id,source_refs,space_id from items where id = ?", p.item_id);
  const alive = !!item && !isClosed(item.status) && (item.user_id ?? "owner") === p.user_id;
  const at = now();
  tx(app.db, () => {
    if (alive) {
      const refs = JSON.parse(p.source_refs) as string[];
      const merged = [...new Set([...(JSON.parse(item!.source_refs || "[]") as string[]), ...refs])];
      run(app.db, "update items set source_refs = ?, updated_at = ? where id = ?", JSON.stringify(merged), at, item!.id);
      // Dated when the progress was found, so an old one does not count as fresh activity.
      anchorItemEvent(app, run(app.db, "insert into item_events(item_id,at,kind,text,source_refs,actor) values(?,?,?,?,?,'agent')", item!.id, p.created_at, "note", `${p.note}\n（「${spaceName(app, p.from_space)}」空间的整理记下的进展）`, JSON.stringify(refs)).lastInsertRowid);
    }
    run(app.db, "update item_update_proposals set status = ?, applied_at = ?, resolution = ?, resolved_by = 'host' where id = ?",
      alive ? "apply" : "reject", at, alive ? "默认并入：记在事项时间线上" : "事项已经结束或不在了，没有并入", p.id);
  });
  if (alive) app.emit({ type: "changed", entity: "item", id: item!.id, spaceId: item!.space_id });
  return alive ? "apply" : "reject";
}

/**
 * Hand in progress on an item (checks of who may are the caller's: agents/tools.ts routeItemProgress).
 * The same item, note and references again is not recorded twice (`duplicate`, with the earlier id);
 * otherwise it is settled at once as above: `apply`, `reject`, or `pending` for a member's item.
 */
export function submitItemUpdate(app: App, p: { itemId: string; userId: string; fromSpace: string; runId: string | null; note: string; refs: string[] }): { id: string; outcome: "duplicate" | "apply" | "reject" | "pending" } {
  const sourceRefs = JSON.stringify([...new Set(p.refs)].sort());
  const old = one<{ id: string }>(app.db, "select id from item_update_proposals where item_id=? and user_id=? and note=? and source_refs=? and status in ('pending','apply')", p.itemId, p.userId, p.note, sourceRefs);
  if (old) return { id: old.id, outcome: "duplicate" };
  const id = newId("ip");
  run(app.db, "insert into item_update_proposals(id,item_id,user_id,from_space,run_id,note,source_refs,created_at) values(?,?,?,?,?,?,?,?)", id, p.itemId, p.userId, p.fromSpace, p.runId, p.note, sourceRefs, now());
  const settled = settleItemUpdate(app, id);
  return { id, outcome: settled ?? "pending" };
}

/** Everything still pending, oldest first (the sweep; the first one after an upgrade clears what piled up). */
export function settleItemUpdates(app: App, limit = 400) {
  const out = { applied: 0, rejected: 0 };
  for (const { id } of all<{ id: string }>(app.db, "select id from item_update_proposals where status = 'pending' and user_id = ? order by created_at limit ?", OWNER, limit)) {
    const r = settleItemUpdate(app, id);
    if (r === "apply") out.applied++;
    else if (r === "reject") out.rejected++;
  }
  return out;
}
