import { randomUUID } from "node:crypto";
import type { App } from "../../core/app.ts";
import { all, one, run, type Db, type SqlParams } from "../../core/db.ts";
import type { Proposal, ProposalCaller, ProposalKind, ProposalPage, ProposalQuery, ProposalRef, ProposalState } from "./types.ts";

type Row = {
  id: string; kind: string; from_scope: string; to_scope: string | null;
  title: string; change: string; origin: string; evidence: string;
  state: ProposalState; version: string; decision: string | null;
  decided_by: string | null; decided_at: string | null; expires_at: string | null;
  undo_until: string | null; result_refs: string; created_at: string;
};

/** A full `proposals` row (select *) and its mapping, for callers that read many records in one query. */
export type { Row as ProposalRow };
export { proposal as proposalFromRow };

function proposal(row: Row): Proposal {
  return { ref: { kind: row.kind, id: row.id }, from: JSON.parse(row.from_scope),
    to: row.to_scope === null ? null : JSON.parse(row.to_scope), title: row.title,
    change: JSON.parse(row.change), origin: JSON.parse(row.origin), evidence: JSON.parse(row.evidence),
    state: row.state, nativeState: row.state, version: row.version,
    decision: row.decision === null ? null : JSON.parse(row.decision),
    decided: row.decided_by === null ? null : { by: row.decided_by, at: row.decided_at! },
    expiresAt: row.expires_at, undoUntil: row.undo_until,
    resultRefs: JSON.parse(row.result_refs), createdAt: row.created_at };
}

/** New records have an explicit creator; nullable creators are for original-table adapters only. */
export async function insertProposal(db: Db, entry: Proposal & { origin: Proposal["origin"] & { userId: string } }): Promise<Proposal> {
  await run(db, `insert into proposals(id,kind,from_scope,to_scope,title,change,origin,evidence,state,version,
    decision,decided_by,decided_at,expires_at,undo_until,result_refs,created_at,updated_at)
    values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  entry.ref.id, entry.ref.kind, JSON.stringify(entry.from), entry.to === null ? null : JSON.stringify(entry.to),
  entry.title, JSON.stringify(entry.change), JSON.stringify(entry.origin), JSON.stringify(entry.evidence),
  entry.state, entry.version, entry.decision === null ? null : JSON.stringify(entry.decision),
  entry.decided?.by ?? null, entry.decided?.at ?? null, entry.expiresAt, entry.undoUntil,
  JSON.stringify(entry.resultRefs), entry.createdAt, entry.createdAt);
  return { ...entry, nativeState: entry.state };
}

export async function readProposal(db: Db, ref: ProposalRef): Promise<Proposal | undefined> {
  const row = await one<Row>(db, "select * from proposals where kind=? and id=?", ref.kind, ref.id);
  return row && proposal(row);
}

export class ProposalConflictError extends Error {
  readonly code = "PROPOSAL_VERSION_CONFLICT";
  readonly statusCode = 409;
  constructor(ref: ProposalRef) {
    super(`提议 ${ref.kind}/${ref.id} 的版本已变化或记录已移除`);
    this.name = "ProposalConflictError";
  }
}

/** State and its decision/result metadata change together, with a single compare-and-swap write. */
export async function updateProposalState(db: Db, ref: ProposalRef, version: string,
  update: { state: ProposalState } & Partial<Pick<Proposal, "title" | "change" | "to" | "decision" | "decided" | "expiresAt" | "undoUntil" | "resultRefs">>): Promise<string> {
  const next = randomUUID(), fields = ["state=?", "version=?", "updated_at=?"];
  const params: SqlParams = [update.state, next, new Date().toISOString()];
  if (update.title !== undefined) { fields.push("title=?"); params.push(update.title); }
  if (update.change !== undefined) { fields.push("change=?"); params.push(JSON.stringify(update.change)); }
  if (update.to !== undefined) { fields.push("to_scope=?"); params.push(update.to === null ? null : JSON.stringify(update.to)); }
  if (update.decision !== undefined) { fields.push("decision=?"); params.push(update.decision === null ? null : JSON.stringify(update.decision)); }
  if (update.decided !== undefined) { fields.push("decided_by=?", "decided_at=?"); params.push(update.decided?.by ?? null, update.decided?.at ?? null); }
  if (update.expiresAt !== undefined) { fields.push("expires_at=?"); params.push(update.expiresAt); }
  if (update.undoUntil !== undefined) { fields.push("undo_until=?"); params.push(update.undoUntil); }
  if (update.resultRefs !== undefined) { fields.push("result_refs=?"); params.push(JSON.stringify(update.resultRefs)); }
  const result = await run(db, `update proposals set ${fields.join(",")} where kind=? and id=? and version=?`, ...params, ref.kind, ref.id, version);
  if (Number(result.changes) !== 1) throw new ProposalConflictError(ref);
  return next;
}

/**
 * A draft that never got a target cannot take another state (every other state needs one): when it lapses
 * the record goes away. Only its owner ever saw it, and nothing refers to it.
 */
export async function dropDraft(db: Db, ref: ProposalRef, version: string): Promise<void> {
  const result = await run(db, "delete from proposals where kind=? and id=? and version=? and state='draft' and to_scope is null", ref.kind, ref.id, version);
  if (Number(result.changes) !== 1) throw new ProposalConflictError(ref);
}

type Cursor = { createdAt: string; kind: string; id: string };
/** Original-table providers use the same cursor and order: newest first, then kind and id ascending. */
export function encodeProposalCursor(entry: Proposal): string {
  return Buffer.from(JSON.stringify([entry.createdAt, entry.ref.kind, entry.ref.id])).toString("base64url");
}

export function decodeProposalCursor(cursor: string): Cursor {
  const values: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  if (!Array.isArray(values) || values.length !== 3 || !values.every(value => typeof value === "string")) throw new Error("提议游标格式不正确");
  return { createdAt: values[0], kind: values[1], id: values[2] };
}

const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export function compareProposals(a: Proposal, b: Proposal): number {
  return compareText(b.createdAt, a.createdAt) || compareText(a.ref.kind, b.ref.kind) || compareText(a.ref.id, b.ref.id);
}

function pageLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("提议每页条数须为 1–200");
  return limit;
}

async function rows(db: Db, query: ProposalQuery, limit: number): Promise<Proposal[]> {
  const where: string[] = [], params: SqlParams = [];
  if (query.state !== undefined) { where.push("state=?"); params.push(query.state); }
  if (query.kind !== undefined) { where.push("kind=?"); params.push(query.kind); }
  if (query.space !== undefined) {
    where.push("(json_extract(from_scope,'$.spaceId')=? or json_extract(to_scope,'$.spaceId')=?)");
    params.push(query.space, query.space);
  }
  if (query.cursor !== undefined) {
    const cursor = decodeProposalCursor(query.cursor);
    where.push("created_at <= ?", "(created_at < ? or (created_at = ? and (kind > ? or (kind = ? and id > ?))))");
    params.push(cursor.createdAt, cursor.createdAt, cursor.createdAt, cursor.kind, cursor.kind, cursor.id);
  }
  return (await all<Row>(db, `select * from proposals ${where.length ? `where ${where.join(" and ")}` : ""}
    order by created_at desc,kind,id limit ?`, ...params, limit)).map(proposal);
}

function page(entries: Proposal[], limit: number): ProposalPage {
  return { entries: entries.slice(0, limit), next: entries.length > limit ? encodeProposalCursor(entries[limit - 1]) : null };
}

export async function listProposals(db: Db, query: ProposalQuery): Promise<ProposalPage> {
  const limit = pageLimit(query.limit);
  return page(await rows(db, query, limit + 1), limit);
}

/** Supply only original-table providers: new-table records are read here, once. Authorization belongs to the caller/providers. */
export async function listMergedProposals(app: App, providers: readonly ProposalKind[], query: ProposalQuery, caller: ProposalCaller): Promise<ProposalPage> {
  const limit = pageLimit(query.limit);
  const lists = await Promise.all(providers.filter(kind => query.kind === undefined || kind.id === query.kind)
    .map(kind => kind.list(app, { ...query, limit: limit + 1 }, caller)));
  return page([...await rows(app.db, query, limit + 1), ...lists.flatMap(list => list.entries)].sort(compareProposals), limit);
}
