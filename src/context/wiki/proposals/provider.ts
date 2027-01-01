import { seqMap } from "../../../core/seq.ts";
import { checkKind } from "../../../kernel/modules/plugins/catalog/formats.ts";
import { mermaidIssues } from "../checks.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { libraryLanding, promotionDecision } from "../../../kernel/proposals/library-target.ts";
import { listVisibleProposals, readProposalDetail } from "../../../kernel/proposals/service.ts";
import type { Level, ProposalKind } from "../../../kernel/proposals/types.ts";
import { HttpError, newId, now } from "../../../core/util.ts";
import { deletePage, readPage, resolveSlug, writePage } from "../pages/storage.ts";
import { applyCombination, undoCombination } from "../pages/combined.ts";
import { archivedPair, currentArchivePair } from "../pages/merge-paths.ts";
import { mergePage, restoreMergedPage } from "../pages/merge.ts";
import { combinedVisible } from "./combined.ts";
import { checkedCombined, isWikiMerge, mergeDescription, validateMerge } from "./merge.ts";
import { checkedPromotion, destinationBody, promotionSource, promotionTarget, publishedExcerpt, spaceSource,
  wikiBodyVersion, wikiPromotionChange, wikiPromotionSchema } from "./promotion.ts";

/** File-backed kind: write through the Wiki entry, then let the service settle the kernel record. */
export const wikiPromotionProposalKind: ProposalKind = {
  id: "wiki.promote", label: "Wiki 页晋升", store: "proposals", schema: wikiPromotionSchema,
  promotions: [{ from: "personal", to: "space" }, { from: "space", to: "library" }], librarySpace: true,
  async create(app, input, caller) {
    const { source: ref, to, content } = wikiPromotionSchema.parse(input);
    const [, spaceId, slug] = /^page:([^/]+)\/(.+)$/.exec(ref)!;
    let source, from: Level, targetSpaceId: string;
    if (to.level === "library") {
      // Space → library: lands in the configured library space (409 without one), adopted by settings managers.
      source = await spaceSource(app, spaceId, slug, caller.userId);
      targetSpaceId = await libraryLanding(app, spaceId);
      from = { level: "space", spaceId };
    } else {
      source = await promotionSource(app, spaceId, slug, caller.userId);
      if (!await can(app, caller.userId, "wiki.view", to.spaceId)) throw new HttpError(403, "请选择你能读的目标空间");
      targetSpaceId = to.spaceId;
      from = { level: "personal", userId: caller.userId, spaceId };
    }
    const { excerpt, draft, ...inputBody } = content;
    const { body, linksVersion } = await destinationBody(app, targetSpaceId, inputBody);
    const target = await promotionTarget(app, targetSpaceId, body.slug);
    body.meta = { ...body.meta, kind: body.meta.kind ?? target?.meta.kind ?? "page",
      summary: body.meta.summary ?? target?.meta.summary };
    return { ref: { kind: this.id, id: newId("p") }, from, to,
      title: `将「${body.meta.title}」${target ? "合入" : "晋升到"}${to.level === "library" ? "全库" : "团队空间"}`,
      change: { body, linksVersion, sourceSlug: source.slug, sourceVersion: wikiBodyVersion(source), targetSpaceId, excerpt,
        target: target ? { slug: target.slug, version: wikiBodyVersion(target), meta: target.meta, body: target.body } : null },
      origin: { type: caller.runId ? "agent" : "human", userId: caller.userId, runId: caller.runId },
      evidence: { refs: [], published: [publishedExcerpt(source, excerpt)] }, state: draft ? "draft" : "pending",
      nativeState: draft ? "draft" : "pending", version: "", decision: null, decided: null,
      expiresAt: null, undoUntil: null, resultRefs: [], createdAt: now() };
  },
  list: (app, query, caller) => listVisibleProposals(app, caller, { ...query, kind: "wiki.promote" }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind: "wiki.promote", id }),
  recheckReaders: p => isWikiMerge(p.change) && !!p.change.combined,
  visibleTo: (app, userId, proposals) => seqMap(proposals, async p =>
    !isWikiMerge(p.change) || await combinedVisible(app, userId, p.change)),
  decision: (_app, p) => isWikiMerge(p.change) ? { action: "space.manage", spaceId: p.change.spaceId } : promotionDecision(p.to),
  async validate(app, p, caller) {
    if (isWikiMerge(p.change)) { await validateMerge(app, p.change, p.to, p, caller.userId); return; }
    const { change } = await checkedPromotion(app, p);
    const { slug, meta, body } = change.body;
    const issues = [...await mermaidIssues(body), ...await checkKind(app, change.targetSpaceId, caller.userId, meta.kind,
      { slug, title: meta.title, body })];
    if (issues.length) throw new HttpError(422, issues.map(i => i.text).join("\n"));
  },
  async preview(app, p, caller) {
    if (isWikiMerge(p.change)) {
      const c = p.change.combined;
      if (!c) {
        const pair = await currentArchivePair(app, p.ref.id, p.change);
        return [{ label: "仅归档并保留别名", before: null, after: mergeDescription(pair ?? p.change) }];
      }
      return [{ label: "合并理由与旧页去向", before: null, after: mergeDescription(p.change) },
        { label: "整合后的标题", before: null, after: c.title },
        { label: "摘要", before: null, after: c.summary },
        { label: "整合后的正文", before: null, after: c.body }];
    }
    const change = wikiPromotionChange.parse(p.change);
    return [{ label: p.to?.level === "library" ? "全库 Wiki 页" : "团队 Wiki 页", before: change.target?.body ?? null, after: change.body.body }];
  },
  async adopt(app, p, caller) {
    if (isWikiMerge(p.change)) {
      const { spaceId } = p.change;
      let keep = p.change.keep;
      if (p.change.combined) {
        const prepared = await checkedCombined(app, p.change, p, caller.userId);
        await applyCombination(app, spaceId, prepared, p.ref.id);
      } else {
        const pair = await validateMerge(app, p.change, p.to, p, caller.userId);
        if (!pair) throw new HttpError(409, "归档目标已变化");
        keep = pair.keep;
        await mergePage(app, spaceId, keep, pair.merge, p.ref.id);
      }
      return { ...p, resultRefs: [`page:${spaceId}/${keep}`], undoUntil: new Date(Date.now() + 7 * 86400_000).toISOString() };
    }
    // Recheck immediately before the synchronous file write, after the service's async validation.
    const { change, target } = await checkedPromotion(app, p);
    const result = await writePage(app, change.targetSpaceId, change.body.slug, change.body,
      { base: target?.revision, actor: "user", runId: null, replaceAsks: true, message: `user: 晋升 Wiki 页 ${change.targetSpaceId}/${change.body.slug}` });
    return { ...p, resultRefs: [`page:${result.id}`], undoUntil: new Date(Date.now() + 7 * 86400_000).toISOString() };
  },
  async undo(app, p, caller) {
    if (isWikiMerge(p.change)) {
      if (p.change.combined) await undoCombination(app, p.change, p.ref.id, caller.userId);
      else {
        const { spaceId, keep, merge, mergeCreatedAt } = await archivedPair(app, p.ref.id, p.change);
        await restoreMergedPage(app, spaceId, keep, merge, p.ref.id, mergeCreatedAt);
      }
      return { ...p, state: "withdrawn", resultRefs: [], undoUntil: null };
    }
    const { body, target, targetSpaceId } = wikiPromotionChange.parse(p.change);
    const current = await resolveSlug(app, targetSpaceId, body.slug) === body.slug ? await readPage(app, targetSpaceId, body.slug) : null;
    if (!current || current.body !== body.body)
      throw new HttpError(409, "晋升成果已被修改、移动或删除，不能撤销；请在目标空间处理最新版本");
    if (target) await writePage(app, targetSpaceId, target.slug, target, { base: current.revision, actor: "user", runId: null, replaceAsks: true,
      message: `user: 撤销 Wiki 页合入 ${targetSpaceId}/${target.slug}` });
    else await deletePage(app, targetSpaceId, body.slug);
    return { ...p, state: "withdrawn", resultRefs: p.resultRefs, undoUntil: null };
  },
  summary: p => ({ text: isWikiMerge(p.change) ? mergeDescription(p.change) : p.title, link: "#/evolution" }),
};
