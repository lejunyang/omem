import type { App } from "../../core/app.ts";
import { all, one, type SqlParams } from "../../core/db.ts";
import { accessibleSpaces } from "../../core/users.ts";
import { HttpError, sha256 } from "../../core/util.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { compareProposals, decodeProposalCursor, encodeProposalCursor, ProposalConflictError } from "../../kernel/proposals/repository.ts";
import type { Proposal, ProposalCaller, ProposalKind, ProposalQuery } from "../../kernel/proposals/types.ts";
import { authorizeMockProposal, decideProposal, previewProposal } from "./proposals.ts";

type Row = {
  id: string; set_id: string; space_id: string; base_revision: number; changes: string; guards: string; result: string;
  status: "pending" | "accepted" | "rejected"; run_id: string | null; conversation_id: string | null; created_at: string;
};
const kindId = "mock.change";

function adapt(row: Row): Proposal {
  const result = JSON.parse(row.result);
  const changes = JSON.parse(row.changes) as Awaited<ReturnType<typeof previewProposal>>["changes"];
  return {
    ref: { kind: kindId, id: row.id }, from: { level: "space", spaceId: row.space_id }, to: { level: "space", spaceId: row.space_id },
    title: `Mock：${result.name}`, change: changes,
    origin: { type: "agent", userId: null, runId: row.run_id },
    evidence: { refs: [...new Set(changes.flatMap(change => change.from.kind === "code" ? [change.from.ref] : change.from.kind === "sample" ? [change.from.pageUrl] : []))] },
    state: row.status === "accepted" ? "applied" : row.status, nativeState: row.status,
    version: sha256(JSON.stringify(row)), decision: null, decided: null, expiresAt: null, undoUntil: null,
    resultRefs: row.status === "accepted" ? [`mock:${row.set_id}`] : [], createdAt: row.created_at,
  };
}

async function readRow(app: App, id: string, caller: ProposalCaller) {
  const row = await one<Row>(app.db, "select * from mock_proposals where id=?", id);
  if (!row) throw new HttpError(404, "提议不存在");
  await authorizeMockProposal(app, row.space_id, caller.userId);
  return row;
}

async function list(app: App, query: ProposalQuery, caller: ProposalCaller) {
  if (query.kind !== undefined && query.kind !== kindId) return { entries: [], next: null };
  const spaces = await accessibleSpaces(app, caller.userId), where: string[] = [], params: SqlParams = [];
  if (spaces) {
    if (!spaces.length) return { entries: [], next: null };
    where.push(`space_id in (${spaces.map(() => "?").join(",")})`); params.push(...spaces);
  }
  if (query.space !== undefined) { where.push("space_id=?"); params.push(query.space); }
  if (query.state !== undefined) { where.push("status=?"); params.push(query.state === "applied" ? "accepted" : query.state); }
  if (query.cursor !== undefined) {
    const cursor = decodeProposalCursor(query.cursor);
    where.push("(created_at < ? or (created_at = ? and (? < ? or (? = ? and id > ?))))");
    params.push(cursor.createdAt, cursor.createdAt, cursor.kind, kindId, cursor.kind, kindId, cursor.id);
  }
  const rows = await all<Row>(app.db, `select * from mock_proposals ${where.length ? `where ${where.join(" and ")}` : ""}
    order by created_at desc,id limit ?`, ...params, query.limit + 1);
  const entries = rows.map(adapt).sort(compareProposals);
  return { entries: entries.slice(0, query.limit), next: entries.length > query.limit ? encodeProposalCursor(entries[query.limit - 1]) : null };
}

async function validate(app: App, proposal: Proposal, caller: ProposalCaller) {
  const row = await readRow(app, proposal.ref.id, caller);
  await authorizeMockProposal(app, row.space_id, caller.userId, true);
  if (adapt(row).version !== proposal.version) throw new ProposalConflictError(proposal.ref);
  if (row.status !== "pending") throw new HttpError(409, "提议已处理");
}

/** Original-table adapter; the module's implementation entry registers the kind. */
export const mockChangeProposalKind: ProposalKind = {
  id: kindId, label: "Mock 改动", list,
  async read(app, id, caller) {
    const row = await readRow(app, id, caller), proposal = adapt(row);
    return { proposal, diff: await this.preview(app, proposal),
      actions: row.status === "pending" && await can(app, caller.userId, "sources.edit", row.space_id) ? ["adopt", "reject"] : [],
      originView: await previewProposal(app, row.set_id, id) };
  },
  decision: () => null, validate,
  async preview(app, proposal) {
    const row = await one<Row>(app.db, "select * from mock_proposals where id=?", proposal.ref.id);
    if (!row) throw new HttpError(404, "提议不存在");
    const base = await one<{ snapshot: string }>(app.db, "select snapshot from mock_set_revisions where set_id=? and revision=?", row.set_id, row.base_revision);
    return [{ label: "Mock 集", before: base ? JSON.stringify(JSON.parse(base.snapshot), null, 2) : null,
      after: JSON.stringify(JSON.parse(row.result), null, 2) }];
  },
  async adopt(app, proposal, caller) {
    await validate(app, proposal, caller);
    const row = await readRow(app, proposal.ref.id, caller);
    await decideProposal(app, row.set_id, row.id, caller.userId, true);
    return adapt(await readRow(app, row.id, caller));
  },
  async reject(app, proposal, caller, _note) {
    await validate(app, proposal, caller);
    const row = await readRow(app, proposal.ref.id, caller);
    await decideProposal(app, row.set_id, row.id, caller.userId, false);
    return adapt(await readRow(app, row.id, caller));
  },
  summary: proposal => ({ text: proposal.title, link: null }),
};
