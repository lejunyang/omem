import { HttpError, newId, now } from "../../../core/util.ts";
import { libraryLanding, promotionDecision } from "../../../kernel/proposals/library-target.ts";
import { listVisibleProposals, readProposalDetail } from "../../../kernel/proposals/service.ts";
import type { Proposal, ProposalKind } from "../../../kernel/proposals/types.ts";
import { entriesShownTo, SHARE_KIND, shownEntryWhere } from "./access.ts";
import { getEntry, insertEntry, liveEntry, markRevoked } from "./entries.ts";
import { checkedShare, reshareSource, shareSource, shareTarget, sourceShareChange, sourceShareSchema } from "./promotion.ts";

const UNDO_DAYS = 7;

/**
 * Sharing a personal material with a team space (kernel-table kind), and sharing such an entry onward
 * to the library when the original's owner allowed it. Adopting adds one share entry pointing at the
 * same original; nothing is copied. Undo, within the window, closes the entry this adoption made; the
 * sharer can still take a share back later on the entry itself (access.ts revokeEntry).
 */
export const sourceShareProposalKind: ProposalKind = {
  id: SHARE_KIND, label: "材料分享", store: "proposals", schema: sourceShareSchema,
  promotions: [{ from: "personal", to: "space" }, { from: "space", to: "library" }], librarySpace: true,
  async create(app, input, caller) {
    const { source: ref, to, content } = sourceShareSchema.parse(input);
    if (to.level === "library") {
      // Space → library: `source` names the team-space entry; its space's manager proposes, the owner's
      // `reshare: "library"` must allow it, and settings managers adopt it into the configured library space.
      const { source, entry } = await reshareSource(app, ref.slice(4), caller.userId);
      const targetSpaceId = await libraryLanding(app, entry.spaceId);
      const existing = await liveEntry(app, source.id, targetSpaceId);
      if (existing) throw new HttpError(409, `这份材料已经在全库里（条目 src:${existing.id}）`);
      return { ref: { kind: this.id, id: newId("p") }, from: { level: "space", spaceId: entry.spaceId }, to,
        title: `再分享材料「${source.title}」到全库`,
        change: { sourceId: source.id, targetSpaceId, continuous: true, reshare: "space", title: source.title, kind: source.kind, viaEntry: entry.id },
        origin: { type: caller.runId ? "agent" : "human", userId: caller.userId, runId: caller.runId },
        evidence: { refs: [] }, state: content.draft ? "draft" : "pending", nativeState: content.draft ? "draft" : "pending",
        version: "", decision: null, decided: null, expiresAt: null, undoUntil: null, resultRefs: [], createdAt: now() };
    }
    const source = await shareSource(app, ref.slice(4), caller.userId);
    await shareTarget(app, caller.userId, to.spaceId, source);
    const existing = await liveEntry(app, source.id, to.spaceId);
    if (existing) throw new HttpError(409, `这份材料已经分享到这个空间（条目 src:${existing.id}）`);
    return { ref: { kind: this.id, id: newId("p") }, from: { level: "personal", userId: caller.userId, spaceId: source.spaceId }, to,
      title: `分享材料「${source.title}」到团队空间`,
      change: { sourceId: source.id, targetSpaceId: to.spaceId, continuous: true, reshare: content.reshare, title: source.title, kind: source.kind },
      origin: { type: caller.runId ? "agent" : "human", userId: caller.userId, runId: caller.runId },
      evidence: { refs: [] }, state: content.draft ? "draft" : "pending", nativeState: content.draft ? "draft" : "pending",
      version: "", decision: null, decided: null, expiresAt: null, undoUntil: null, resultRefs: [], createdAt: now() };
  },
  /**
   * Besides the proposer and the decider, only someone who may read the material through the entry now
   * sees the record: its title and kind are the original's. Before adopting, after undo, once the entry
   * is revoked or the original deleted, or while Feishu has not answered for them: hidden.
   */
  async visibleTo(app, userId, proposals) {
    const entryOf = (p: Proposal) => p.state === "applied" ? p.resultRefs[0]?.slice(4) : undefined;
    const shown = await entriesShownTo(app, userId, proposals.flatMap(p => entryOf(p) ?? []));
    return proposals.map(p => shown.has(entryOf(p) ?? ""));
  },
  /** The same rule before the list's LIMIT, so a reader kept out of many shares does not read past them. */
  visibleWhere: shownEntryWhere,
  list: (app, query, caller) => listVisibleProposals(app, caller, { ...query, kind: SHARE_KIND }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind: SHARE_KIND, id }),
  decision: (_app, p) => promotionDecision(p.to),
  madeFrom: p => [`src:${sourceShareChange.parse(p.change).sourceId}`],
  async validate(app, p) { await checkedShare(app, p); },
  async preview(_app, p) {
    const change = sourceShareChange.parse(p.change);
    if (p.to?.level === "library") return [{ label: "分享材料", before: null,
      after: `「${change.title}」（${change.kind}）：经团队空间的条目再分享到全库，全体成员可读；仍是同一份原件，原件之后的更新跟着可见，原件的受限和飞书权限照旧` }];
    return [{ label: "分享材料", before: null, after: `「${change.title}」（${change.kind}）：持续共享整份原件，原件之后的更新跟着对目标空间可见` +
      (change.reshare === "library" ? "；允许目标空间管理者再分享到全库" : "") }];
  },
  async commit(app, p, caller, action, note) {
    if (action === "adopt") {
      const { change, source, ownerId } = await checkedShare(app, p);
      const entry = await insertEntry(app, { spaceId: change.targetSpaceId, sourceId: source.id, proposalId: p.ref.id, createdBy: ownerId });
      return { resultRefs: [`src:${entry.id}`], undoUntil: new Date(Date.now() + UNDO_DAYS * 86400_000).toISOString() };
    }
    if (action === "undo") {
      const entry = await getEntry(app, p.resultRefs[0]?.slice(4) ?? "");
      if (!entry || entry.proposalId !== p.ref.id) throw new HttpError(409, "这个条目不是这次采纳建立的，不能撤销这次采纳；请在条目上撤销");
      if (!await markRevoked(app, entry.id, caller.userId, note || "撤销了这次采纳")) throw new HttpError(409, "条目已经撤销");
      return { resultRefs: p.resultRefs, undoUntil: null };
    }
  },
  summary: p => ({ text: p.title, link: "#/evolution" }),
};
