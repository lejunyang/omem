import type { App } from "../../../core/app.ts";
import { all, one, type SqlParams } from "../../../core/db.ts";
import { accessibleSpaces } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { capabilityAccess } from "../../../kernel/identity/capabilities.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { compareProposals, decodeProposalCursor, encodeProposalCursor, ProposalConflictError } from "../../../kernel/proposals/repository.ts";
import type { Proposal, ProposalCaller, ProposalKind, ProposalQuery, ProposalState } from "../../../kernel/proposals/types.ts";
import { contentVersion } from "../choices.ts";
import { checkItemUpdate, resolveItemUpdate } from "./update-proposals.ts";

type Row = {
  id: string; item_id: string; user_id: string; from_space: string; run_id: string | null;
  note: string; source_refs: string; status: "pending" | "apply" | "reject"; created_at: string;
  applied_at: string | null; resolution: string | null; resolved_by: string | null;
  resolved_run_id: string | null; item_space: string; run_user: string | null;
};
const kindId = "item.update";
const states: Record<Row["status"], ProposalState> = { pending: "pending", apply: "applied", reject: "rejected" };
const select = `select p.*,i.space_id item_space,r.user_id run_user from item_update_proposals p
  join items i on i.id=p.item_id left join runs r on r.id=p.run_id`;

async function visibility(app: App, caller: ProposalCaller) {
  const access = await capabilityAccess(app, caller.userId), scope = await accessibleSpaces(app, caller.userId);
  const where = ["(p.user_id=? or ?=1)"], params: SqlParams = [caller.userId, access.active && access.preset === "owner" ? 1 : 0];
  const restrict = (column: string, spaces: string[] | null) => {
    if (spaces === null) return;
    where.push(spaces.length ? `${column} in (${spaces.map(() => "?").join(",")})` : "1=0");
    params.push(...spaces);
  };
  restrict("i.space_id", access.range("items.view", true));
  restrict("p.from_space", scope);
  restrict("i.space_id", scope);
  return { where, params, scope };
}
function adapt(row: Row): Proposal {
  return {
    ref: { kind: kindId, id: row.id }, from: { level: "space", spaceId: row.from_space }, to: { level: "space", spaceId: row.item_space },
    title: row.note, change: { itemId: row.item_id, note: row.note },
    origin: { type: row.run_id ? "agent" : "human", userId: row.run_user, runId: row.run_id },
    evidence: { refs: JSON.parse(row.source_refs) }, state: states[row.status], nativeState: row.status,
    version: contentVersion(JSON.stringify([row.id, row.item_id, row.user_id, row.from_space, row.run_id, row.note, row.source_refs,
      row.status, row.created_at, row.applied_at, row.resolution, row.resolved_by, row.resolved_run_id])),
    decision: null, decided: row.resolved_by && row.resolved_by !== "host" && row.applied_at ? { by: row.resolved_by, at: row.applied_at } : null,
    expiresAt: null, undoUntil: null, resultRefs: row.status === "apply" ? [`item:${row.item_id}`] : [], createdAt: row.created_at,
  };
}
async function readRow(app: App, id: string, caller: ProposalCaller) {
  const { where, params } = await visibility(app, caller);
  const row = await one<Row>(app.db, `${select} where p.id=? and ${where.join(" and ")}`, id, ...params);
  if (!row) throw new HttpError(404, "没有这条事项更新提议");
  return row;
}
async function context(app: App, row: Row, caller: ProposalCaller): Promise<ToolContext & { userId: string }> {
  return { app, userId: caller.userId, runId: caller.runId, actor: caller.runId ? "agent" : "user",
    spaceId: row.from_space, spaces: await accessibleSpaces(app, caller.userId), tools: null };
}
async function current(app: App, entry: Proposal, caller: ProposalCaller) {
  if (entry.ref.kind !== kindId) throw new HttpError(400, "事项提议种类不匹配");
  const row = await readRow(app, entry.ref.id, caller);
  if (adapt(row).version !== entry.version) throw new ProposalConflictError(entry.ref);
  const ctx = await context(app, row, caller);
  await checkItemUpdate(ctx, row.id);
  return { row, ctx };
}
async function list(app: App, query: ProposalQuery, caller: ProposalCaller) {
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 201) throw new HttpError(400, "提议提供方每批条数须为 1–201");
  if (query.kind !== undefined && query.kind !== kindId) return { entries: [], next: null };
  const { where, params } = await visibility(app, caller);
  // Waiting ones are for whose item it is: the installation owner reads others' once settled, and does not have them piling up.
  where.push("(p.status<>'pending' or p.user_id=?)"); params.push(caller.userId);
  if (query.state !== undefined) {
    const native = (Object.keys(states) as Row["status"][]).find(state => states[state] === query.state);
    if (!native) return { entries: [], next: null };
    where.push("p.status=?"); params.push(native);
  }
  if (query.space !== undefined) { where.push("(p.from_space=? or i.space_id=?)"); params.push(query.space, query.space); }
  if (query.cursor !== undefined) {
    const cursor = decodeProposalCursor(query.cursor);
    where.push("(p.created_at < ? or (p.created_at=? and (? < ? or (?=? and p.id > ?))))");
    params.push(cursor.createdAt, cursor.createdAt, cursor.kind, kindId, cursor.kind, kindId, cursor.id);
  }
  const entries = (await all<Row>(app.db, `${select} where ${where.join(" and ")} order by p.created_at desc,p.id limit ?`, ...params, query.limit + 1))
    .map(adapt).sort(compareProposals);
  return { entries: entries.slice(0, query.limit), next: entries.length > query.limit ? encodeProposalCursor(entries[query.limit - 1]) : null };
}

/** Export only; assembly registers the original-table adapter. */
export const itemUpdateProposalKind: ProposalKind = {
  id: kindId, label: "事项更新", list,
  async read(app, id, caller) {
    const row = await readRow(app, id, caller), proposal = adapt(row);
    const actions: ("adopt" | "reject")[] = [];
    if (row.status === "pending") {
      try { await checkItemUpdate(await context(app, row, caller), id); actions.push("adopt", "reject"); }
      catch (error) { if (!(error instanceof HttpError) || ![403, 404, 409].includes(error.status)) throw error; }
    }
    return { proposal, diff: await this.preview(app, proposal), actions,
      originView: { itemId: row.item_id, fromSpace: row.from_space, resolution: row.resolution } };
  },
  decision: () => null,
  async validate(app, entry, caller) {
    const { row, ctx } = await current(app, entry, caller);
    const { validateItemRefs } = await import("../work/evidence.ts");
    await validateItemRefs(app, JSON.parse(row.source_refs), caller.userId, ctx.spaces);
  },
  async preview(_app, entry) { return [{ label: "追加进展", before: null, after: (entry.change as { note: string }).note }]; },
  async adopt(app, entry, caller) {
    const { ctx } = await current(app, entry, caller);
    await resolveItemUpdate(ctx, { proposal_id: entry.ref.id, action: "apply", reason: "采纳事项更新提议" });
    return adapt(await readRow(app, entry.ref.id, caller));
  },
  async reject(app, entry, caller, note) {
    const { ctx } = await current(app, entry, caller);
    await resolveItemUpdate(ctx, { proposal_id: entry.ref.id, action: "reject", reason: note });
    return adapt(await readRow(app, entry.ref.id, caller));
  },
  summary: entry => ({ text: entry.title, link: `#/items/${encodeURIComponent((entry.change as { itemId: string }).itemId)}` }),
};
