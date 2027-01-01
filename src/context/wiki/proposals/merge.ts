import type { App } from "../../../core/app.ts";
import { all, dbTurn } from "../../../core/db.ts";
import { HttpError, newId, zonedParts, zoneMidnight } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { submitHostProposal } from "../../../kernel/proposals/service.ts";
import type { Level, Proposal } from "../../../kernel/proposals/types.ts";
import { isWikiKnowledgePage } from "../checks.ts";
import { currentArchivePair } from "../pages/merge-paths.ts";
import { resolveSlug } from "../pages/storage.ts";
import { mergeAccess, prepareCombined, type Combined, type CombinedInput } from "./combined.ts";
import { pageDuplicates } from "./duplicates.ts";

const NIGHTLY_PAIRS_PER_SPACE = 3;
const KIND = "wiki.promote";

export type Merge = {
  combined?: Combined;
  action: "merge";
  spaceId: string;
  keep: string;
  merge: string;
  mergeCreatedAt: string;
  reason: string;
  headings: string[];
};

export function isWikiMerge(change: unknown): change is Merge {
  return (change as Merge | null)?.action === "merge";
}

export function mergeDescription({ merge, keep, reason, headings, combined }: Merge) {
  if (combined) return [`整合正文并保留「${combined.title}」[[${keep}]]。归档 [[${merge}]]，旧链接和未决问题转到保留页。`, reason].join("\n\n");
  return [`留下 [[${keep}]]，将 [[${merge}]] 改为它的别名。`, reason,
    `这页独有的段落标题（${merge}）\n${headings.length ? headings.map(h => `- ${h}`).join("\n") : "无"}`,
    "采纳只改别名。需要保留的内容，请先手工补到留下的页面。"].join("\n\n");
}

export async function validateMerge(app: App, change: Merge, to: Level | null, proposal: Proposal, user: string) {
  const { spaceId } = change;
  if (to?.level === "library" || to?.spaceId !== spaceId) throw new HttpError(400, "只能合并同一空间的页面");
  if (change.combined) {
    await checkedCombined(app, change, proposal, user);
    return;
  }
  // 既允许手工补充保留页，又不能把对旧两页的决定套到后来占用同名地址的页面上。
  const pair = await currentArchivePair(app, proposal.ref.id, change);
  if (!pair) throw new HttpError(409, "原来的两页已不再是独立的 Wiki 知识页");
  if (await pendingCombination(app, spaceId, pair.keep, pair.merge))
    throw new HttpError(409, "已有整合正文的提议，请先处理该稿，不能只归档原页");
  return pair;
}

async function publicPair(app: App, space: string, keep: string, merge: string) {
  const pages = await all<{ slug: string; kind: string }>(app.db,
    `select slug,kind from pages where space_id=? and slug in (?,?) and visibility='space'
      and not exists(select 1 from erasure_items where kind='page' and ref=pages.id and state in ('rewrite','masked','hidden'))`, space, keep, merge);
  return pages.length === 2 && pages.every(page => isWikiKnowledgePage(space, page.slug, page.kind));
}

/** 旧的仅归档提议可以被整合稿取代。两份整合稿不能同时改动一页。 */
async function pendingCombination(app: App, spaceId: string, keep: string, merge: string, except?: string) {
  for (const row of await all<{ id: string; change: string }>(app.db,
    "select id,change from proposals where kind=? and state in ('draft','pending','processing')", KIND)) {
    if (row.id === except) continue;
    const change = JSON.parse(row.change);
    if (isWikiMerge(change) && change.combined && change.spaceId === spaceId &&
      [change.merge, change.keep].some(s => s === keep || s === merge)) return { id: row.id, change };
  }
}

export async function checkedCombined(app: App, change: Merge, proposal: Proposal, user: string) {
  const { spaceId, keep, merge, reason, combined } = change;
  if (!combined || !proposal.origin.userId || proposal.from.level === "library" || proposal.from.spaceId !== spaceId
    || !proposal.to || proposal.to.level === "library" || proposal.to.spaceId !== spaceId)
    throw new HttpError(400, "只能整合同一空间的页面");
  await mergeAccess(app, spaceId, user);
  const prepared = await prepareCombined(app, { ...combined, spaceId, keep, merge, reason, userId: proposal.origin.userId }, combined);
  if (prepared.home.level !== proposal.from.level || proposal.to.level !== proposal.from.level
    || await pendingCombination(app, spaceId, keep, merge, proposal.ref.id))
    throw new HttpError(409, "空间归属已变化或页面已有待决定的整合稿");
  return prepared;
}

export async function proposeCombinedPage(app: App, input: CombinedInput): Promise<{ id: string }> {
  return dbTurn(async () => {
    const { spaceId, userId, keep, merge } = input;
    const prepared = await prepareCombined(app, input);
    const existing = await pendingCombination(app, spaceId, keep, merge);
    if (existing) {
      if (existing.change.keep === keep && existing.change.merge === merge && existing.change.combined?.afterHash === prepared.combined.afterHash
        && existing.change.combined.keepHash === input.keepHash && existing.change.combined.mergeHash === input.mergeHash
        && existing.change.reason === input.reason.trim()) return { id: existing.id };
      throw new HttpError(409, "页面已有待决定的整合稿，请先处理原提议");
    }
    const level: Level = prepared.home.level === "personal" ? { level: "personal", userId, spaceId } : { level: "space", spaceId };
    const change: Merge = { action: "merge", spaceId, keep, merge, mergeCreatedAt: prepared.merge.createdAt, headings: [],
      reason: input.reason.trim(), combined: prepared.combined };
    const p = await submitHostProposal(app, userId, {
      ref: { kind: KIND, id: newId("p") }, from: level, to: level, change,
      title: `整合正文：将「${prepared.merge.meta.title}」并入「${prepared.combined.title}」`,
      evidence: { refs: [`page:${spaceId}/${merge}`, `page:${spaceId}/${keep}`] },
    });
    return { id: p.ref.id };
  });
}

const pairKey = (spaceId: string, a: string, b: string) => `${spaceId}/${[a, b].sort().join("\n")}`;

/** 每晚按空间计数。调换保留方向仍是同一对。 */
export async function proposePageMerges(app: App) {
  const at = Date.now();
  const since = zoneMidnight(zonedParts(at, app.config.timezone).date, app.config.timezone).toISOString();
  const counts = new Map<string, number>();
  const seen = new Set<string>();
  for (const row of await all<{ change: string; created_at: string }>(app.db,
    `select change, created_at from proposals where kind = ?
     and (state in ('draft','pending','rejected','expired') or created_at >= ?)`, KIND, since)) {
    const change = JSON.parse(row.change);
    if (!isWikiMerge(change)) continue;
    const { spaceId, keep, merge } = change;
    if (row.created_at >= since) counts.set(spaceId, (counts.get(spaceId) ?? 0) + 1);
    seen.add(pairKey(spaceId, keep, merge));
    // 拒绝和已过期的同一对页，换了目录也不反复提醒。这里不据此授权采纳。
    const a = await resolveSlug(app, spaceId, keep), b = await resolveSlug(app, spaceId, merge);
    if (a && b && a !== b) seen.add(pairKey(spaceId, a, b));
  }
  const duplicatePairs = await pageDuplicates(app, at);
  const spaces = await all<{ id: string; kind: string; owner_id: string }>(app.db,
    `select id, kind, owner_id from spaces where kind <> 'worktree'
     and id in (select space_id from pages group by space_id having count(*) >= 2) order by id`);
  for (const { id: spaceId, kind, owner_id: ownerId } of spaces) {
    let remaining = NIGHTLY_PAIRS_PER_SPACE - (counts.get(spaceId) ?? 0);
    if (remaining <= 0 || !await can(app, ownerId, "wiki.view", spaceId)) continue;
    const scope: Level = kind === "personal" ? { level: "personal", spaceId, userId: ownerId } : { level: "space", spaceId };
    for await (const { keepTitle, mergeTitle, ...pair } of duplicatePairs(spaceId)) {
      const key = pairKey(spaceId, pair.keep, pair.merge);
      if (seen.has(key) || !await publicPair(app, spaceId, pair.keep, pair.merge)
        || await pendingCombination(app, spaceId, pair.keep, pair.merge)) continue;
      seen.add(key);
      const change: Merge = { action: "merge", spaceId, ...pair };
      await submitHostProposal(app, ownerId, {
        ref: { kind: KIND, id: newId("p") }, from: scope, to: scope,
        title: `仅归档并保留别名：将「${mergeTitle}」(${pair.merge}) 合并到「${keepTitle}」(${pair.keep})`, change,
        evidence: { refs: [`page:${spaceId}/${pair.merge}`, `page:${spaceId}/${pair.keep}`] },
      });
      if (--remaining === 0) break;
    }
  }
}
