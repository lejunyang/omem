import { seqFilter, seqFlatMap, seqMap, seqSome } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, tx } from "../../core/db.ts";
import { getSpace, listSpaces } from "../../core/spaces.ts";
import { can, isOwner } from "../../kernel/identity/permissions.ts";
import { spaceJobUser } from "../../kernel/identity/space-jobs.ts";
import { readableSourceQuery } from "../../kernel/identity/visibility.ts";
import { privateFilter } from "../../kernel/identity/visibility/private.ts";
import { HttpError, now } from "../../core/util.ts";
import { effectiveLevel } from "../sources/intake/attention.ts";
import { levelSql } from "../sources/intake/level-sql.ts";
import { citeCounts } from "../sources/links/cites.ts";
import { docTokens } from "../sources/links/doc-links.ts";
import { tightKinds } from "./distill/page-sources.ts";
import { allowsPageWriting, wikiWritesItself } from "./auto-writing.ts";
import { generateWiki } from "./generate.ts";
import { outlineHeld } from "./outline/state.ts";

const DAY = 86400_000;
const MIN_COVERAGE_SCORE = 1;
/** 推测来的页面名额收紧，或者设成只写有人问过的时：只凭最近改过的不补，要有人贴过、引用过，或者本人标过重点又刚改过。 */
const TIGHT_COVERAGE_SCORE = 3;
const RETRY_DAYS = 30;
const RECENT_DAYS = 90;
const POST_WEIGHT = 1, PEOPLE_WEIGHT = 2, CITE_WEIGHT = 3, ITEM_WEIGHT = 3, OWNER_WEIGHT = 2, RECENT_WEIGHT = 1;
// 分数 = 贴链接次数 + 2×发帖人数 + 3×引用次数 + 3×关联事项数 + 本人定级×2 + 近90天修改×1。
const important = `s.space_id = ? and s.kind in ('doc','web','note') and s.deleted_at is null
  and ${levelSql()} = 'focus'
  and not exists (select 1 from source_notes n where n.source_id = s.id and n.line_start is null
    and n.kind in ('exclude','wrong') and n.stale_at is null and n.status != 'rejected' and (n.by = 'owner' or n.status = 'confirmed'))`;
const uncited = "not exists (select 1 from page_cites pc where pc.source_id = s.id)";

/** Reuse the same read scope for one request's totals and ranked candidates. */
export async function coverageFor(app: App, spaceId: string, userId: string) {
  if (!await can(app, userId, "sources.view", spaceId)) return null;
  const allowed = await isOwner(app, userId) ? null : await readableSourceQuery(app, userId, spaceId);
  const own = await privateFilter(app, userId, "s");
  const where = {
    sql: `${important} and ${own.sql}${allowed ? ` and s.id in (${allowed.sql})` : ""}`,
    params: [spaceId, ...own.params, ...(allowed?.params ?? [])],
  };
  return {
    totals: () => coverage(app, where),
    uncovered: (limit: number) => uncovered(app, where, limit),
  };
}

type CoverageFilter = { sql: string; params: (string | number)[] };

async function coverage(app: App, where: CoverageFilter) {
  return (await one<{ total: number; covered: number }>(app.db,
    `select count(*) total, coalesce(sum(case when ${uncited} then 0 else 1 end), 0) covered from sources s where ${where.sql}`, ...where.params))!;
}

export type Uncovered = {
  sourceId: string; title: string; updatedAt: string; score: number;
  posts: number; people: number; cites: number; items: number; ownerSet: boolean; recent: boolean;
};

/** No source text, runs or chunks: indexed links/cites and one set pass over item references. */
async function uncovered(app: App, where: CoverageFilter, limit: number): Promise<Uncovered[]> {
  if (limit <= 0) return [];
  const at = Date.now();
  const rows = await all<{ id: string; title: string; uri: string; meta: string; updated_at: string; attention: string | null; attention_by: string | null; node_level: string | null; node_level_by: string | null }>(app.db,
    `select s.id, s.title, s.uri, s.meta, s.updated_at, s.attention, s.attention_by, s.node_level, s.node_level_by
     from sources s where ${where.sql} and ${uncited} and not exists
     (select 1 from wiki_coverage_tries t where t.space_id = s.space_id and t.source_id = s.id and (t.at > ? or t.at >= s.updated_at))`,
    ...where.params, new Date(at - RETRY_DAYS * DAY).toISOString());
  if (!rows.length) return [];
  const ids = JSON.stringify(rows.map((r) => r.id));
  // Both the /wiki/ node token and the underlying /docx/ token can name the same original.
  const tokens = rows.flatMap((r) => {
    const meta = JSON.parse(r.meta) as { documentId?: string; wikiNodeToken?: string };
    return [...new Set([...docTokens(r.uri), meta.documentId, meta.wikiNodeToken].filter((t): t is string => !!t))].map((token) => ({ id: r.id, token }));
  });
  const links = new Map((await all<{ id: string; posts: number; people: number }>(app.db,
    `with tokens as (select json_extract(value, '$.id') id, json_extract(value, '$.token') token from json_each(?))
     select t.id, count(distinct l.message_id) posts,
       count(distinct case when m.sender_kind in ('user','owner') then nullif(m.sender_id, '') end) people
     from tokens t join lark_doc_links l on l.token = t.token
     left join lark_messages m on m.message_id = l.message_id group by t.id`, JSON.stringify(tokens))).map((r) => [r.id, r]));
  const items = new Map((await all<{ source_id: string; n: number }>(app.db,
    `with refs as materialized (
       select i.id item_id, case when j.type = 'object' then coalesce(json_extract(j.value, '$.sourceId'), json_extract(j.value, '$.id'), json_extract(j.value, '$.ref')) else j.value end ref
       from items i, json_each(i.source_refs) j where i.status != 'cancelled' and i.source_refs != '[]'
     ), normalized as (
       select item_id, case when ref like 'src:%' then substr(ref, 5, instr(substr(ref,5) || '#', '#') - 1) else ref end source_id from refs
       union select m.item_id, m.ref from item_materials m join items i on i.id = m.item_id where m.kind = 'source' and i.status != 'cancelled'
     ) select source_id, count(distinct item_id) n from normalized where source_id in (select value from json_each(?)) group by source_id`, ids)).map((r) => [r.source_id, r.n]));
  const counts = await citeCounts(app, rows.map((r) => r.id));
  return rows.map((r): Uncovered => {
    const posts = links.get(r.id)?.posts ?? 0, people = links.get(r.id)?.people ?? 0;
    const cites = counts.get(r.id) ?? 0, itemCount = items.get(r.id) ?? 0;
    const ownerSet = effectiveLevel(r).by === 'owner';
    const recent = Date.parse(r.updated_at) >= at - RECENT_DAYS * DAY;
    return { sourceId: r.id, title: r.title, updatedAt: r.updated_at, posts, people, cites, items: itemCount, ownerSet, recent,
      score: posts * POST_WEIGHT + people * PEOPLE_WEIGHT + cites * CITE_WEIGHT + itemCount * ITEM_WEIGHT + Number(ownerSet) * OWNER_WEIGHT + Number(recent) * RECENT_WEIGHT };
  }).sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt) || a.sourceId.localeCompare(b.sourceId)).slice(0, limit);
}

/** Manual runs use the same candidates, retry window and per-space cap; autoOrganize and `wiki.autoWrite` gate nightly runs only. */
export async function runCoverage(app: App, opts: { nightly: true } | { spaceId: string; userId: string }) {
  const { coverage: { nightly, perSpace }, distill: { writing } } = app.config.wiki;
  const auto = "nightly" in opts;
  if (auto && !wikiWritesItself(app)) return [];
  const spaces = auto ? await seqFilter(await listSpaces(app), async s => allowsPageWriting(s) &&
    (writing.personal || s.kind !== "personal") && s.settings.autoOrganize !== false && !await outlineHeld(app, s.id)) : [await getSpace(app, opts.spaceId)];
  if (!auto && ["repo", "worktree"].includes(spaces[0].kind)) throw new HttpError(400, "代码空间不运行重点文档补写");
  // 夜里补写的页面由规划或写作的运行建，来由都是推测；这类名额收紧时一晚少写一半（distill/page-sources.ts）。本人手动补写的不受影响。
  const tight = auto && await seqSome(["wiki-plan", "wiki-write"], async kind => (await tightKinds(app)).has(kind));
  const budget = auto ? (tight ? Math.ceil(nightly / 2) : nightly) : perSpace;
  if (!budget || !perSpace) return [];
  const chosen = (await seqFlatMap(spaces.filter(s => !["repo", "worktree"].includes(s.kind)), async ({ id: spaceId }) => {
    const userId = auto ? await spaceJobUser(app, spaceId) : opts.userId;
    const reader = userId && await can(app, userId, "wiki.write", spaceId) ? await coverageFor(app, spaceId, userId) : null;
    if (!userId || !reader) {
      if (!auto) throw new HttpError(403, "补写需要查看材料和写入 Wiki 的权限");
      return [];
    }
    return (await reader.uncovered(perSpace)).filter(doc => doc.score >= (tight || (auto && writing.askedOnly) ? TIGHT_COVERAGE_SCORE : MIN_COVERAGE_SCORE)).map(doc => ({ ...doc, spaceId, userId }));
  }))
    .sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt) || a.sourceId.localeCompare(b.sourceId)).slice(0, budget);
  const groups = new Map<string, { userId: string; sourceIds: string[] }>();
  for (const doc of chosen) {
    const group = groups.get(doc.spaceId) ?? { userId: doc.userId, sourceIds: [] };
    group.sourceIds.push(doc.sourceId);
    groups.set(doc.spaceId, group);
  }
  return seqMap([...groups], ([spaceId, { userId, sourceIds }]) => tx(app.db, async () => {
    const generation = await generateWiki(app, { spaceId, sourceIds, userId, autoWrite: true, auto,
      focus: "只规划这几份重点文档涉及的内容。有同题页就补进去并引用材料，缺页时把新页列入 submit_plan，交给写作角色。" });
    for (const id of sourceIds) await run(app.db, "insert into wiki_coverage_tries(space_id,source_id,at,generation_id) values(?,?,?,?)", spaceId, id, now(), generation.id);
    return { spaceId, sourceIds, generationId: generation.id };
  }));
}
