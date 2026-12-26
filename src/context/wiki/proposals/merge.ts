import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { HttpError, newId, zonedParts, zoneMidnight } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { submitHostProposal } from "../../../kernel/proposals/service.ts";
import type { Level } from "../../../kernel/proposals/types.ts";
import { isWikiKnowledgePage } from "../checks.ts";
import { pageDuplicates } from "./duplicates.ts";

const NIGHTLY_PAIRS_PER_SPACE = 3;
const KIND = "wiki.promote";

type Merge = {
  action: "merge";
  spaceId: string;
  keep: string;
  merge: string;
  mergeCreatedAt: string;
  reason: string;
  headings: string[];
};

export function isWikiMerge(change: unknown): change is Merge {
  return (change as Merge).action === "merge";
}

export function mergeDescription({ merge, keep, reason, headings }: Merge) {
  return [`留下 [[${keep}]]，将 [[${merge}]] 改为它的别名。`, reason,
    `这页独有的段落标题（${merge}）\n${headings.length ? headings.map(h => `- ${h}`).join("\n") : "无"}`,
    "采纳只改别名。需要保留的内容，请先手工补到留下的页面。"].join("\n\n");
}

export async function validateMerge(app: App, { spaceId, keep, merge }: Merge, to: Level | null) {
  if (to?.level === "library" || to?.spaceId !== spaceId) throw new HttpError(400, "只能合并同一空间的页面");
  // 同一页可能在另一条提议中先被合并。保留页的正文可以在采纳前手工补充。
  const pages = await all<{ slug: string; kind: string }>(app.db,
    "select slug, kind from pages where space_id = ? and slug in (?, ?)", spaceId, keep, merge);
  if (pages.length !== 2 || !pages.every(page => isWikiKnowledgePage(spaceId, page.slug, page.kind)))
    throw new HttpError(409, "原来的两页已不再是独立的 Wiki 知识页");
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
      if (seen.has(key)) continue;
      seen.add(key);
      const change: Merge = { action: "merge", spaceId, ...pair };
      await submitHostProposal(app, ownerId, {
        ref: { kind: KIND, id: newId("p") }, from: scope, to: scope,
        title: `将「${mergeTitle}」(${pair.merge}) 合并到「${keepTitle}」(${pair.keep})`, change,
        evidence: { refs: [`page:${spaceId}/${pair.merge}`, `page:${spaceId}/${pair.keep}`] },
      });
      if (--remaining === 0) break;
    }
  }
}
