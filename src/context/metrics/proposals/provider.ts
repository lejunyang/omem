import { HttpError, newId, now, sha256 } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { libraryLanding, promotionDecision } from "../../../kernel/proposals/library-target.ts";
import { listVisibleProposals, readProposalDetail } from "../../../kernel/proposals/service.ts";
import type { Level, ProposalKind } from "../../../kernel/proposals/types.ts";
import { getSource, sourceText } from "../../sources/store.ts";
import { deletedWorkWrites, replaceWorkFile, undoWorkFile, workGuard, workUri } from "../../sources/work.ts";
import { parseDefinition } from "../definitions.ts";
import { checkedPromotion, metricPromotionChange, metricPromotionSchema, metricVersion,
  promotionSource, promotionTarget, publishedExcerpt, spaceSource } from "./promotion.ts";

/** The service owns records and decisions; work writes finish before its asynchronous settlement. */
export const metricPromotionProposalKind: ProposalKind = {
  id: "metric.promote", label: "口径晋升", store: "proposals", schema: metricPromotionSchema,
  promotions: [{ from: "personal", to: "space" }, { from: "space", to: "library" }], librarySpace: true,
  async create(app, input, caller) {
    const { source: ref, to, content } = metricPromotionSchema.parse(input);
    let source, from: Level, targetSpaceId: string;
    if (to.level === "library") {
      // Space → library: lands in the configured library space (409 without one), adopted by settings managers.
      source = await spaceSource(app, ref.slice(4), caller.userId);
      targetSpaceId = await libraryLanding(app, source.spaceId);
      from = { level: "space", spaceId: source.spaceId };
    } else {
      source = await promotionSource(app, ref.slice(4), caller.userId);
      if (!await can(app, caller.userId, "sources.view", to.spaceId)) throw new HttpError(403, "请选择你能读的目标空间");
      targetSpaceId = to.spaceId;
      from = { level: "personal", userId: caller.userId, spaceId: source.spaceId };
    }
    const { excerpt, draft, ...submitted } = content;
    const body = { ...submitted, path: workUri(submitted.path).slice(5) };
    const target = await promotionTarget(app, targetSpaceId, source, body);
    const old = target ? await getSource(app, target.id) : null;
    const deletedWrites = old ? 0 : await deletedWorkWrites(app, targetSpaceId, body.path);
    const published = await publishedExcerpt(app, source, excerpt);
    return { ref: { kind: this.id, id: newId("p") }, from, to,
      title: `将「${parseDefinition(body.path, body.text).object}」${target ? "合入" : "晋升到"}${to.level === "library" ? "全库" : "团队空间"}`,
      change: { body, sourceId: source.id, sourceVersion: metricVersion(source), targetSpaceId, excerpt, ...(deletedWrites ? { deletedWrites } : {}),
        target: old ? { ...await workGuard(app, old.id), path: old.uri.slice(5), title: old.title, text: await sourceText(app, old.id) } : null },
      origin: { type: caller.runId ? "agent" : "human", userId: caller.userId, runId: caller.runId },
      evidence: { refs: body.sourceRefs, published: [published] }, state: draft ? "draft" : "pending", nativeState: draft ? "draft" : "pending",
      version: "", decision: null, decided: null, expiresAt: null, undoUntil: null, resultRefs: [], createdAt: now() };
  },
  list: (app, query, caller) => listVisibleProposals(app, caller, { ...query, kind: "metric.promote" }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind: "metric.promote", id }),
  decision: (_app, p) => promotionDecision(p.to),
  async validate(app, p) { await checkedPromotion(app, p); },
  async preview(_app, p) {
    const change = metricPromotionChange.parse(p.change);
    return [{ label: p.to?.level === "library" ? "全库口径" : "团队口径", before: change.target?.text ?? null, after: change.body.text }];
  },
  async adopt(app, p) {
    const { change } = await checkedPromotion(app, p);
    // 采纳的是正文。内容相同就保留目标原有的标题，撤销时也不用多算一次写入。
    const title = change.target?.hash === sha256(change.body.text) ? change.target.title : parseDefinition(change.body.path, change.body.text).object;
    const result = await replaceWorkFile(app, { spaceId: change.targetSpaceId, path: change.body.path,
      title, text: change.body.text, expected: change.target });
    return { ...p, resultRefs: [`src:${result.id}`], undoUntil: new Date(Date.now() + 7 * 86400_000).toISOString() };
  },
  async undo(app, p) {
    const { body, target, targetSpaceId, deletedWrites } = metricPromotionChange.parse(p.change);
    const hash = sha256(body.text);
    await undoWorkFile(app, { spaceId: targetSpaceId, path: body.path, expected: { id: p.resultRefs[0].slice(4),
      hash, writes: target?.hash === hash ? target.writes : (target?.writes ?? deletedWrites ?? 0) + 1 }, before: target });
    return { ...p, state: "withdrawn", undoUntil: null };
  },
  summary: p => ({ text: p.title, link: "#/evolution" }),
};
