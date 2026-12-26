import type { App } from "../../../core/app.ts";
import { all, one, type SqlParams } from "../../../core/db.ts";
import { accessibleSpaces } from "../../../core/users.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { compareProposals, decodeProposalCursor, encodeProposalCursor, ProposalConflictError } from "../../../kernel/proposals/repository.ts";
import type { Proposal, ProposalCaller, ProposalKind, ProposalQuery } from "../../../kernel/proposals/types.ts";
import { authorizeSpecProposal, decideSpecProposal, nextFile, specProposalFromRow, type SpecProposal, type SpecProposalRow } from "../spec-proposals.ts";
import { readSpecFile, visibleSpecs } from "../spec.ts";

const kindId = "uidesign.spec";
type Change = Pick<SpecProposal, "spec" | "file" | "target" | "change">;

function adapt(row: SpecProposalRow): Proposal {
  const p = specProposalFromRow(row);
  return {
    ref: { kind: kindId, id: p.id }, from: { level: "space", spaceId: p.space }, to: { level: "space", spaceId: p.space },
    title: `设计规范 ${p.spec}：${p.target}`, change: { spec: p.spec, file: p.file, target: p.target, change: p.change } satisfies Change,
    origin: { type: p.runId ? "agent" : "human", userId: p.createdBy || null, runId: p.runId },
    evidence: { refs: p.evidence }, state: p.status === "accepted" ? "applied" : p.status, nativeState: p.status,
    version: sha256(JSON.stringify(row)), decision: null,
    decided: p.decidedBy && p.decidedAt ? { by: p.decidedBy, at: p.decidedAt } : null,
    expiresAt: null, undoUntil: null,
    resultRefs: p.status === "accepted" ? [`uidesign-spec:${p.spec}/${p.file}`, ...(p.commit ? [`commit:${p.commit}`] : [])] : [],
    createdAt: p.createdAt,
  };
}

async function readRow(app: App, id: string, caller: ProposalCaller) {
  const row = await one<SpecProposalRow>(app.db, "select * from uidesign_spec_proposals where id=?", id);
  if (!row) throw new HttpError(404, "提议不存在");
  await authorizeSpecProposal(app, { spec: row.spec, space: row.space_id }, caller.userId);
  return row;
}

async function list(app: App, query: ProposalQuery, caller: ProposalCaller) {
  if (query.kind !== undefined && query.kind !== kindId) return { entries: [], next: null };
  const spaces = await accessibleSpaces(app, caller.userId), specs = await visibleSpecs(app, caller.userId);
  const where: string[] = [], params: SqlParams = [];
  if (spaces) {
    if (!spaces.length) return { entries: [], next: null };
    where.push(`space_id in (${spaces.map(() => "?").join(",")})`); params.push(...spaces);
  }
  if (specs) {
    if (!specs.size) return { entries: [], next: null };
    where.push(`spec in (${[...specs].map(() => "?").join(",")})`); params.push(...specs);
  }
  if (query.space !== undefined) { where.push("space_id=?"); params.push(query.space); }
  if (query.state !== undefined) { where.push("status=?"); params.push(query.state === "applied" ? "accepted" : query.state); }
  if (query.cursor !== undefined) {
    const cursor = decodeProposalCursor(query.cursor);
    where.push("(created_at < ? or (created_at = ? and (? < ? or (? = ? and id > ?))))");
    params.push(cursor.createdAt, cursor.createdAt, cursor.kind, kindId, cursor.kind, kindId, cursor.id);
  }
  const rows = await all<SpecProposalRow>(app.db, `select * from uidesign_spec_proposals ${where.length ? `where ${where.join(" and ")}` : ""}
    order by created_at desc,id limit ?`, ...params, query.limit + 1);
  const entries = rows.map(adapt).sort(compareProposals);
  return { entries: entries.slice(0, query.limit), next: entries.length > query.limit ? encodeProposalCursor(entries[query.limit - 1]) : null };
}

async function validate(app: App, proposal: Proposal, caller: ProposalCaller) {
  const row = await readRow(app, proposal.ref.id, caller);
  await authorizeSpecProposal(app, { spec: row.spec, space: row.space_id }, caller.userId, true);
  if (adapt(row).version !== proposal.version) throw new ProposalConflictError(proposal.ref);
  if (row.status !== "pending") throw new HttpError(409, "提议已处理");
}

/** Kept under module/: the spec module's root already has 25 source files. */
export const uiDesignSpecProposalKind: ProposalKind = {
  id: kindId, label: "设计规范改动", list,
  async read(app, id, caller) {
    const row = await readRow(app, id, caller), proposal = adapt(row);
    return { proposal, diff: await this.preview(app, proposal),
      actions: row.status === "pending" && await can(app, caller.userId, "uidesign.spec.edit") ? ["adopt", "reject"] : [],
      originView: specProposalFromRow(row) };
  },
  decision: () => null, validate,
  async preview(app, proposal) {
    const row = await one<SpecProposalRow>(app.db, "select * from uidesign_spec_proposals where id=?", proposal.ref.id);
    if (!row) throw new HttpError(404, "提议不存在");
    // The original table has no file snapshot. Replaying an accepted append would show a second copy.
    if (row.status !== "pending") return [];
    const next = nextFile(app, row.spec, specProposalFromRow(row).change);
    return [{ label: `${row.spec}/${next.file}`, before: readSpecFile(app, row.spec, next.file), after: next.content }];
  },
  async adopt(app, proposal, caller) {
    await validate(app, proposal, caller);
    await decideSpecProposal(app, proposal.ref.id, caller.userId, true);
    return adapt(await readRow(app, proposal.ref.id, caller));
  },
  async reject(app, proposal, caller, note) {
    await validate(app, proposal, caller);
    await decideSpecProposal(app, proposal.ref.id, caller.userId, false, note);
    return adapt(await readRow(app, proposal.ref.id, caller));
  },
  summary: proposal => ({ text: proposal.title,
    link: `#/uidesign/specs/${encodeURIComponent((proposal.change as Change).spec)}` }),
};
