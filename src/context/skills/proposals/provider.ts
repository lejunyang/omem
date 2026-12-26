import { setImmediate } from "node:timers/promises";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { personalSpaceId } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { findSkill } from "../../../kernel/agent/prompt/specs.ts";
import { decisionMakers } from "../../../kernel/identity/decisions.ts";
import { applyProposal, rejectProposal } from "../../profiles/proposals/apply.ts";
import { proposalExpiresAt } from "../../profiles/proposals/store.ts";
import { compareProposals, decodeProposalCursor, encodeProposalCursor } from "../../../kernel/proposals/repository.ts";
import type { Proposal, ProposalCaller, ProposalDetail, ProposalKind, ProposalQuery, ProposalState } from "../../../kernel/proposals/types.ts";
import { authorizeShare, checkShare, SHARE_ALL, shareDecision } from "../share/review.ts";
import { offeredVersion, shareSchema, type SkillShare } from "../share/schema.ts";

type Row = {
  id: string; title: string; body: string; status: ProposalState; run_id: string | null;
  created_at: string; resolved_at: string | null; resolved_by: string | null;
  review_id: string | null; review_context: string | null;
};
type Review = { shareProposal: string; shareVersion: string; answerPolicy: { users: string[] } };

function reviewOf(row: Row) {
  const context = row.review_context ? JSON.parse(row.review_context) as Review : null;
  return context?.shareProposal === row.id ? { id: row.review_id!, context } : null;
}

function visibility(app: App, caller: ProposalCaller) {
  const targets = new Map<string, boolean>();
  return async (row: Row, share: SkillShare) => {
    if (share.from === caller.userId) return true;
    if (!targets.has(share.to)) targets.set(share.to, (await decisionMakers(app, shareDecision(share.to))).includes(caller.userId));
    const review = reviewOf(row);
    return targets.get(share.to) && (!review || review.context.answerPolicy.users.includes(caller.userId));
  };
}

function adapt(row: Row, s: SkillShare, caller: ProposalCaller): Proposal {
  const own = s.from === caller.userId;
  const { sourceVersion: _, ...published } = s;
  return {
    ref: { kind: "skill.share", id: row.id },
    from: { level: "personal", userId: s.from, spaceId: personalSpaceId(s.from) },
    to: s.to === SHARE_ALL ? { level: "library" } : { level: "space", spaceId: s.to },
    title: row.title, change: own ? s : published,
    origin: { type: row.run_id ? "agent" : "human", userId: s.from, runId: own ? row.run_id : null },
    evidence: { refs: [] }, state: row.status, nativeState: row.status, version: offeredVersion(s),
    decision: shareDecision(s.to),
    decided: (row.status === "applied" || row.status === "rejected") && row.resolved_by && row.resolved_at ? { by: row.resolved_by, at: row.resolved_at } : null,
    expiresAt: proposalExpiresAt(row.created_at),
    undoUntil: null, resultRefs: row.status === "applied" ? [`skill:${s.name}`] : [], createdAt: row.created_at,
  };
}

async function readRow(app: App, id: string, caller: ProposalCaller) {
  const row = await one<Row>(app.db, `select p.id,p.title,p.body,p.status,p.run_id,p.created_at,p.resolved_at,p.resolved_by,
    a.id as review_id,a.context as review_context from profile_proposals p left join asks a
    on a.status='pending' and replace(a.context,' ','') like '%"shareProposal":"' || p.id || '"%'
    where p.kind='share' and p.id=?`, id);
  if (!row) throw new HttpError(404, "没有这份技能分享提议");
  const share = shareSchema.parse(JSON.parse(row.body));
  if (!await visibility(app, caller)(row, share)) throw new HttpError(403, "你不能查看这份技能分享提议");
  return { row, share, proposal: adapt(row, share, caller) };
}

async function current(app: App, proposal: Proposal, caller: ProposalCaller) {
  if (proposal.ref.kind !== "skill.share") throw new HttpError(400, "技能提议种类不匹配");
  const value = await readRow(app, proposal.ref.id, caller);
  if (value.proposal.version !== proposal.version) throw new HttpError(409, "技能提议内容已变，请重新打开");
  if (value.row.status !== "pending") throw new HttpError(409, "这份技能提议已经处理过");
  await authorizeShare(app, value.row.id, value.share, caller.userId);
  return value;
}

async function list(app: App, query: ProposalQuery, caller: ProposalCaller) {
  // Merged lists request one extra entry beyond their public limit of 200.
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 201) throw new HttpError(400, "提议提供方每批条数须为 1–201");
  if (query.kind && query.kind !== "skill.share") return { entries: [], next: null };
  const visible = visibility(app, caller), entries: Proposal[] = [];
  let cursor = query.cursor ? decodeProposalCursor(query.cursor) : null;
  for (;;) {
    // Fixed SQL keeps the original-table adapter portable; credentials are read with each batch.
    const rows = await all<Row>(app.db, `select p.id,p.title,p.body,p.status,p.run_id,p.created_at,p.resolved_at,p.resolved_by,
      a.id as review_id,a.context as review_context from profile_proposals p left join asks a
      on a.status='pending' and replace(a.context,' ','') like '%"shareProposal":"' || p.id || '"%'
      where p.kind='share' and (? is null or p.status=?)
      and (? is null or p.created_at < ? or (p.created_at=? and (? < 'skill.share' or (?='skill.share' and p.id > ?))))
      order by p.created_at desc,p.id limit 200`, query.state ?? null, query.state ?? null,
    cursor?.createdAt ?? null, cursor?.createdAt ?? null, cursor?.createdAt ?? null, cursor?.kind ?? null, cursor?.kind ?? null, cursor?.id ?? null);
    for (const row of rows) {
      const share = shareSchema.parse(JSON.parse(row.body));
      if (!await visible(row, share)) continue;
      const p = adapt(row, share, caller);
      if (query.space && p.from.level === "personal" && p.from.spaceId !== query.space && share.to !== query.space) continue;
      entries.push(p);
      if (entries.length > query.limit) break;
    }
    if (entries.length > query.limit || rows.length < 200) break;
    const last = rows[rows.length - 1];
    cursor = { createdAt: last.created_at, kind: "skill.share", id: last.id };
    await setImmediate();
  }
  entries.sort(compareProposals);
  return { entries: entries.slice(0, query.limit), next: entries.length > query.limit ? encodeProposalCursor(entries[query.limit - 1]) : null };
}

/** Original-table adapter. Assembly owns registration; loading this file does not register it. */
export const skillShareProposalKind: ProposalKind = {
  id: "skill.share", label: "技能分享",
  promotions: [{ from: "personal", to: "space" }, { from: "personal", to: "library" }],
  list,
  async read(app, id, caller): Promise<ProposalDetail> {
    const { row, share, proposal } = await readRow(app, id, caller);
    const actions: ProposalDetail["actions"] = [];
    if (row.status === "pending") {
      try { await authorizeShare(app, id, share, caller.userId); actions.push("adopt", "reject"); }
      catch (error) { if (!(error instanceof HttpError) || (error.status !== 403 && error.status !== 409)) throw error; }
    }
    const review = reviewOf(row);
    return { proposal, diff: await this.preview(app, proposal), actions, originView: proposal.origin,
      ...(review ? { review: { askId: review.id, version: review.context.shareVersion } } : {}) };
  },
  decision(_app, proposal) { return shareDecision(shareSchema.parse(proposal.change).to); },
  async validate(app, proposal, caller) { await checkShare(app, (await current(app, proposal, caller)).share); },
  async preview(app, proposal) {
    const s = shareSchema.parse(proposal.change);
    return [{ label: "技能正文", before: findSkill(app, s.name)?.body ?? null, after: s.body }];
  },
  async adopt(app, proposal, caller) {
    await current(app, proposal, caller);
    await applyProposal(app, proposal.ref.id, caller.userId);
    return (await readRow(app, proposal.ref.id, caller)).proposal;
  },
  async reject(app, proposal, caller, note) {
    await current(app, proposal, caller);
    await rejectProposal(app, proposal.ref.id, caller.userId, note);
    return (await readRow(app, proposal.ref.id, caller)).proposal;
  },
  summary(proposal) { return { text: proposal.title, link: `#/evolution?entry=${encodeURIComponent(`proposal:${proposal.ref.id}`)}` }; },
};
