import { can } from "../../../kernel/identity/permissions.ts";
import { listVisibleProposals, readProposalDetail } from "../../../kernel/proposals/service.ts";
import { registerProposalKind } from "../../../kernel/proposals/registry.ts";
import { libraryLanding, promotionDecision } from "../../../kernel/proposals/library-target.ts";
import type { Level, ProposalKind } from "../../../kernel/proposals/types.ts";
import { HttpError, newId, now } from "../../../core/util.ts";
import { getMemory, rememberInTransaction, retractInTransaction, supersedeInTransaction } from "../store.ts";
import { checkedPromotion, memoryPromotionChange, memoryPromotionSchema, memoryVersion,
  promotionSource, promotionTarget, publishedExcerpt, spaceSource } from "./promotion.ts";

/** Kernel-table kind: the service owns persistence, visibility, questions and settlement. */
export const memoryPromotionProposalKind: ProposalKind = {
  id: "memory.promote", label: "记忆晋升", store: "proposals", schema: memoryPromotionSchema,
  promotions: [{ from: "personal", to: "space" }, { from: "space", to: "library" }], librarySpace: true,
  async create(app, input, caller) {
    const { source: ref, to, content } = memoryPromotionSchema.parse(input);
    let source, from: Level, targetSpaceId: string;
    if (to.level === "library") {
      // Space → library: lands in the configured library space (409 without one), adopted by settings managers.
      source = await spaceSource(app, ref.slice(4), caller.userId);
      targetSpaceId = await libraryLanding(app, source.spaceId);
      from = { level: "space", spaceId: source.spaceId };
    } else {
      source = await promotionSource(app, ref.slice(4), caller.userId);
      if (!await can(app, caller.userId, "memories.view", to.spaceId)) throw new HttpError(403, "请选择你能读的目标空间");
      targetSpaceId = to.spaceId;
      from = { level: "personal", userId: caller.userId, spaceId: source.spaceId };
    }
    const target = await promotionTarget(app, targetSpaceId, content.subject);
    const { excerpt, draft, ...body } = content;
    const published = publishedExcerpt(source, excerpt);
    const where = to.level === "library" ? "全库" : "团队空间";
    return { ref: { kind: this.id, id: newId("p") }, from, to,
      title: `将「${body.subject}」${target ? "更正到" : "晋升到"}${where}`,
      change: { body, sourceId: source.id, sourceVersion: memoryVersion(source), targetSpaceId, excerpt,
        target: target ? { id: target.id, version: memoryVersion(target), content: target.content } : null },
      origin: { type: caller.runId ? "agent" : "human", userId: caller.userId, runId: caller.runId },
      evidence: { refs: body.sourceRefs, published: [published] }, state: draft ? "draft" : "pending", nativeState: draft ? "draft" : "pending",
      version: "", decision: null, decided: null, expiresAt: null, undoUntil: null, resultRefs: [], createdAt: now() };
  },
  list: (app, query, caller) => listVisibleProposals(app, caller, { ...query, kind: "memory.promote" }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind: "memory.promote", id }),
  decision: (_app, p) => promotionDecision(p.to),
  async validate(app, p) { await checkedPromotion(app, p); },
  async preview(_app, p) {
    const change = memoryPromotionChange.parse(p.change);
    return [{ label: p.to?.level === "library" ? "全库记忆" : "团队记忆", before: change.target?.content ?? null, after: change.body.content }];
  },
  async commit(app, p, _caller, action, note) {
    if (action === "adopt") {
      // Recheck after the async validation, under the same transaction as the result and record.
      const { change, sourceRefs, target } = await checkedPromotion(app, p);
      const input = { ...change.body, spaceId: change.targetSpaceId, sourceRefs, userId: null, agent: null, createdBy: "user" as const };
      const result = target ? await supersedeInTransaction(app, target.id, input) : await rememberInTransaction(app, input);
      return { resultRefs: [`mem:${result.id}`], undoUntil: new Date(Date.now() + 7 * 86400_000).toISOString() };
    }
    if (action === "undo") {
      const result = await getMemory(app, p.resultRefs[0].slice(4));
      const { body } = memoryPromotionChange.parse(p.change);
      if (result.status !== "active" || result.content !== body.content || result.subject !== body.subject || result.kind !== body.kind)
        throw new HttpError(409, "晋升成果已被更正或撤回，不能撤销；请在目标空间处理最新版本");
      await retractInTransaction(app, result.id, note);
      return { resultRefs: p.resultRefs, undoUntil: null };
    }
  },
  summary: p => ({ text: p.title, link: "#/evolution" }),
};

registerProposalKind("memory", memoryPromotionProposalKind);
