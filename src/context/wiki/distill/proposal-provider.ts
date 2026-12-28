import type { App } from "../../../core/app.ts";
import { all, one, type SqlParams } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { capabilityAccess } from "../../../kernel/identity/capabilities.ts";
import { compareProposals, decodeProposalCursor, encodeProposalCursor, ProposalConflictError } from "../../../kernel/proposals/repository.ts";
import type { Proposal, ProposalCaller, ProposalKind, ProposalQuery, ProposalState } from "../../../kernel/proposals/types.ts";
import { contentVersion } from "../../items/choices.ts";
import { decideNomination, type NominationRow } from "./nominations.ts";

type Row = NominationRow & { run_user: string | null };
const kindId = "distill.nomination";
const states: Record<NominationRow["status"], ProposalState> = {
  owner: "pending", pending: "processing", insufficient: "processing", written: "applied", merged: "applied", rejected: "rejected",
};
const select = `select n.*,r.user_id run_user from distill_nominations n left join runs r on r.id=n.run_id`;
// The original HTTP routes are installation-owner-only. Generic reads keep that boundary.
async function authorized(app: App, caller: ProposalCaller) {
  const access = await capabilityAccess(app, caller.userId, null);
  return access.active && access.preset === "owner";
}
function adapt(row: Row): Proposal {
  const { run_user, ...native } = row;
  return {
    ref: { kind: kindId, id: row.id }, from: { level: "space", spaceId: row.origin_space ?? row.space_id },
    to: { level: "space", spaceId: row.space_id }, title: row.conclusion,
    change: { kind: row.kind, target: row.target, detail: row.detail, why: row.why },
    origin: { type: row.run_id ? "agent" : "host", userId: run_user, runId: row.run_id },
    evidence: { refs: JSON.parse(row.refs) }, state: states[row.status], nativeState: row.status,
    version: contentVersion(JSON.stringify(native)), decision: null, decided: null, expiresAt: null, undoUntil: null,
    resultRefs: row.status === "written" || row.status === "merged" ? JSON.parse(row.result) : [], createdAt: row.created_at,
  };
}
async function readRow(app: App, id: string, caller: ProposalCaller) {
  if (!await authorized(app, caller)) throw new HttpError(403, "你不能查看知识更新建议");
  const row = await one<Row>(app.db, `${select} where n.id=?`, id);
  if (!row) throw new HttpError(404, "没有这条提名");
  return row;
}
async function current(app: App, entry: Proposal, caller: ProposalCaller) {
  if (entry.ref.kind !== kindId) throw new HttpError(400, "沉淀提议种类不匹配");
  const row = await readRow(app, entry.ref.id, caller);
  if (adapt(row).version !== entry.version) throw new ProposalConflictError(entry.ref);
  if (row.status !== "owner") throw new HttpError(409, "这条提名不在等待人工决定");
  return row;
}
async function list(app: App, query: ProposalQuery, caller: ProposalCaller) {
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 201) throw new HttpError(400, "提议提供方每批条数须为 1–201");
  if (query.kind !== undefined && query.kind !== kindId || !await authorized(app, caller)) return { entries: [], next: null };
  const where: string[] = [], params: SqlParams = [];
  if (query.state !== undefined) {
    const native = (Object.keys(states) as NominationRow["status"][]).filter(state => states[state] === query.state);
    if (!native.length) return { entries: [], next: null };
    where.push(`n.status in (${native.map(() => "?").join(",")})`); params.push(...native);
  }
  if (query.space !== undefined) { where.push("(n.origin_space=? or n.space_id=?)"); params.push(query.space, query.space); }
  if (query.cursor !== undefined) {
    const cursor = decodeProposalCursor(query.cursor);
    where.push("(n.created_at < ? or (n.created_at=? and (? < ? or (?=? and n.id > ?))))");
    params.push(cursor.createdAt, cursor.createdAt, cursor.kind, kindId, cursor.kind, kindId, cursor.id);
  }
  const entries = (await all<Row>(app.db, `${select} ${where.length ? `where ${where.join(" and ")}` : ""} order by n.created_at desc,n.id limit ?`, ...params, query.limit + 1))
    .map(adapt).sort(compareProposals);
  return { entries: entries.slice(0, query.limit), next: entries.length > query.limit ? encodeProposalCursor(entries[query.limit - 1]) : null };
}

/** Export only. Approval queues writing; the original writer reports the result. */
export const distillNominationProposalKind: ProposalKind = {
  id: kindId, label: "知识更新建议", list,
  async read(app, id, caller) {
    const row = await readRow(app, id, caller), proposal = adapt(row);
    return { proposal, diff: await this.preview(app, proposal), actions: row.status === "owner" ? ["adopt", "reject"] : [],
      originView: { origin: row.origin, by: row.by, note: row.note, batchRun: row.batch_run, writeRun: row.write_run, existing: JSON.parse(row.existing) } };
  },
  decision: () => null,
  async validate(app, entry, caller) { await current(app, entry, caller); },
  async preview(_app, entry) { return [{ label: "沉淀草稿", before: null, after: (entry.change as { detail: string }).detail }]; },
  async adopt(app, entry, caller) {
    await current(app, entry, caller);
    await decideNomination(app, entry.ref.id, { status: "pending" });
    return adapt(await readRow(app, entry.ref.id, caller));
  },
  async reject(app, entry, caller, note) {
    await current(app, entry, caller);
    await decideNomination(app, entry.ref.id, { status: "rejected", note });
    return adapt(await readRow(app, entry.ref.id, caller));
  },
  summary: entry => ({ text: entry.title, link: "#/data" }),
};
