import type { App } from "../../../core/app.ts";
import { all, one, run, tx } from "../../../core/db.ts";
import { OWNER } from "../../../core/users.ts";
import { HttpError, newId, now } from "../../../core/util.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { inScope } from "../../../kernel/tools/scope.ts";
import { requireItem } from "../access.ts";
import { validateItemRefs } from "../work/evidence.ts";
import { CLOSED_STATUSES, isClosed } from "../store.ts";
import { anchorItemEvent } from "../../sources/links/cite-anchors.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";

/**
 * Progress on an item found by a run that may read the item but not write it (`propose_item_update`,
 * agents/tools.ts: the 整理 of another space sees news about an item kept elsewhere). It used to wait
 * for someone to review it; nobody did, and it piled up as things waiting for the owner. It takes effect
 * by default for the owner's own items: the host puts the note and its references (checked when it
 * was proposed) on the item's timeline, saying which space's 整理 it came from. A member's stay a proposal
 * for whoever may write the item to resolve (`resolve_item_proposal`), as the capabilities of members are
 * checked there. The item's fields and status are not touched,
 * so the run still has no say over the item itself. Progress for an item already closed is not merged
 * (and does not reopen it), whoever it belongs to: nothing is left to decide. Every row keeps how it was settled (`resolved_by = 'host'`), and a note that
 * does not belong can be taken off with `repair_item_association`.
 */
type Row = { id: string; item_id: string; user_id: string; from_space: string; note: string; source_refs: string; created_at: string };

const spaceName = async (app: App, id: string) => (await one<{ name: string }>(app.db, "select name from spaces where id = ?", id))?.name ?? id;

/** Settle one pending proposal: `apply` when its item is still alive, `reject` when it has closed or is gone. */
export async function settleItemUpdate(app: App, id: string): Promise<"apply" | "reject" | null> {
  const p = await one<Row>(app.db, "select id,item_id,user_id,from_space,note,source_refs,created_at from item_update_proposals where id = ? and status = 'pending'", id);
  if (!p) return null;
  const item = await one<{ id: string; status: string; user_id: string | null; source_refs: string; space_id: string }>(app.db, "select id,status,user_id,source_refs,space_id from items where id = ?", p.item_id);
  const over = !item || isClosed(item.status);
  if (p.user_id !== OWNER && !over) return null;
  const alive = !over && (item.user_id ?? "owner") === p.user_id;
  const at = now();
  await tx(app.db, async () => {
    if (alive) {
      const refs = JSON.parse(p.source_refs) as string[];
      const merged = [...new Set([...(JSON.parse(item!.source_refs || "[]") as string[]), ...refs])];
      await run(app.db, "update items set source_refs = ?, updated_at = ? where id = ?", JSON.stringify(merged), at, item!.id);
      // Dated when the progress was found, so an old one does not count as fresh activity.
      await anchorItemEvent(app, (await run(app.db, "insert into item_events(item_id,at,kind,text,source_refs,actor) values(?,?,?,?,?,'agent')", item!.id, p.created_at, "note", `${p.note}\n（「${await spaceName(app, p.from_space)}」空间的整理记下的进展）`, JSON.stringify(refs))).lastInsertRowid);
    }
    await run(app.db, "update item_update_proposals set status = ?, applied_at = ?, resolution = ?, resolved_by = 'host' where id = ?",
      alive ? "apply" : "reject", at, alive ? "默认并入：记在事项时间线上" : "事项已经结束或不在了，没有并入", p.id);
  });
  if (alive) await app.emit({ type: "changed", entity: "item", id: item!.id, spaceId: item!.space_id });
  return alive ? "apply" : "reject";
}

/**
 * Hand in progress on an item (checks of who may are the caller's: agents/tools.ts routeItemProgress).
 * The same item, note and references again is not recorded twice (`duplicate`, with the earlier id);
 * otherwise it is settled at once as above: `apply`, `reject`, or `pending` for a member's item.
 */
export async function submitItemUpdate(app: App, p: { itemId: string; userId: string; fromSpace: string; runId: string | null; note: string; refs: string[] }): Promise<{ id: string; outcome: "duplicate" | "apply" | "reject" | "pending" }> {
  const sourceRefs = JSON.stringify([...new Set(p.refs)].sort());
  const old = await one<{ id: string }>(app.db, "select id from item_update_proposals where item_id=? and user_id=? and note=? and source_refs=? and status in ('pending','apply')", p.itemId, p.userId, p.note, sourceRefs);
  if (old) return { id: old.id, outcome: "duplicate" };
  const id = newId("ip");
  await run(app.db, "insert into item_update_proposals(id,item_id,user_id,from_space,run_id,note,source_refs,created_at) values(?,?,?,?,?,?,?,?)", id, p.itemId, p.userId, p.fromSpace, p.runId, p.note, sourceRefs, now());
  const settled = await settleItemUpdate(app, id);
  return { id, outcome: settled ?? "pending" };
}

/** What the host settles of everything still pending, oldest first: the owner's, and a member's whose item has closed since. Nothing while the items module is off. */
export async function settleItemUpdates(app: App, limit = 400) {
  const out = { applied: 0, rejected: 0 };
  if (!moduleEnabled("items")) return out;
  for (const { id } of await all<{ id: string }>(app.db, `select p.id from item_update_proposals p left join items i on i.id = p.item_id where p.status = 'pending'
    and (p.user_id = ? or i.id is null or i.status in (select value from json_each(?))) order by p.created_at limit ?`, OWNER, JSON.stringify(CLOSED_STATUSES), limit)) {
    const r = await settleItemUpdate(app, id);
    if (r === "apply") out.applied++;
    else if (r === "reject") out.rejected++;
  }
  return out;
}

/** The original tool and the unified provider share the same resource and scope checks. */
export async function checkItemUpdate(ctx: ToolContext & { userId: string }, proposalId: string) {
  const p = await one<{ id: string; item_id: string; user_id: string; from_space: string; note: string; source_refs: string; status: string }>(ctx.app.db, "select * from item_update_proposals where id=?", proposalId);
  if (!p || p.user_id !== ctx.userId) throw new HttpError(404, "提案不存在");
  const item = await requireItem(ctx.app, p.item_id, p.user_id, "write");
  await inScope(ctx, p.from_space, "提案"); await inScope(ctx, item.spaceId, "事项", "items.edit");
  if (p.status !== "pending") throw new HttpError(409, "提案已处理");
  if (item.userId !== p.user_id) throw new HttpError(403, "提案目标用户不匹配");

  return { p, item };
}

/** Append progress or reject it; the proposal remains in its original table. */
export async function resolveItemUpdate(ctx: ToolContext & { userId: string }, a: { proposal_id: string; action: "apply" | "reject"; reason: string }) {
  const { p, item } = await checkItemUpdate(ctx, a.proposal_id);
  const sourceRefs = JSON.parse(p.source_refs) as string[];
  if (a.action === "apply") await validateItemRefs(ctx.app, sourceRefs, p.user_id, ctx.spaces);
  await tx(ctx.app.db, async () => {
    if (a.action === "apply") {
      await run(ctx.app.db, "update items set source_refs=?,updated_at=? where id=?", JSON.stringify([...new Set([...item.sourceRefs, ...sourceRefs])]), now(), item.id);
      await anchorItemEvent(ctx.app, (await run(ctx.app.db, "insert into item_events(item_id,at,kind,text,source_refs,actor) values(?,?,?,?,?,?)", item.id, now(), "note", `${p.note}\n复核：${a.reason}（提案 ${p.id}）`, JSON.stringify(sourceRefs), ctx.actor)).lastInsertRowid);
    }
    await run(ctx.app.db, "update item_update_proposals set status=?, applied_at=?, resolution=?, resolved_by=?, resolved_run_id=? where id=?", a.action, now(), a.reason, ctx.userId, ctx.runId, p.id);
  });
  if (a.action === "apply") await ctx.app.emit({ type: "changed", entity: "item", id: item.id, spaceId: item.spaceId });
  return `已${a.action === "apply" ? "应用" : "驳回"}提案 ${p.id}：${a.reason}`;
}
