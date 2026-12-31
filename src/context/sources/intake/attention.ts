import { seqFilter } from "../../../core/seq.ts";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, one, run, tx, withinTx, stmt, apart, dbRead, dbAfter } from "../../../core/db.ts";
import { inBackground } from "../../../kernel/db/busy.ts";
import { HttpError, json, newId, now, sha256, truncate } from "../../../core/util.ts";
import { archiveCondition, matchesArchive, type ArchiveCondition } from "./archive.ts";
import { levelSql } from "./level-sql.ts";
import { RETRY_AFTER, seenBefore } from "../../shared/batch-results.ts";
import { hashOf, passageOf, quoteOf, locate } from "../links/anchor.ts";
import { catalog, catalogSourceChanged, nodePath, ROW_SQL, sourcesUnder, type Catalog, type CatalogRow } from "../catalog.ts";
import { timed } from "../../../kernel/base/diagnostics/loop-monitor.ts";
import { spacePredicate } from "../../../kernel/identity/permissions.ts";
import type { UpsertInput } from "../store.ts";
import type { ReadingTier } from "./reading-tier.ts";

/**
 * How much an original matters to the owner. Not every collected document or chat deserves the same
 * treatment: some are what the owner works from, some only need to be findable, some are noise.
 *
 * - focus      重点关注：read first and in depth when digesting, ranked higher in search.
 * - normal     一般关注（no level set）.
 * - reference  仅检索：history and background; searchable at a lower rank, never digested.
 * - ignore     忽略：left out of search and digestion; still readable by id and cited where it was.
 *
 * Who set it matters: the owner's choice stands; an agent may refine a level a rule or another agent
 * gave; rules only fill levels nobody chose. Line notes (`source_notes`) mark what inside a document
 * is outdated, wrong or the key part, so a half-stale document stays useful.
 */

export const LEVELS = ["focus", "normal", "reference", "ignore"] as const;
export type Level = (typeof LEVELS)[number];
export const LEVEL_LABELS: Record<Level, string> = { focus: "重点关注", normal: "一般关注", reference: "仅检索", ignore: "忽略" };
export type SetBy = "owner" | "member" | "agent" | "rule";

/** Search weight by level (ignore is filtered out before ranking). */
export const LEVEL_WEIGHT: Record<Level, number> = { focus: 1.6, normal: 1, reference: 0.55, ignore: 0 };
/** Weight of a hit that falls on lines marked outdated or wrong, and on lines marked key. */
export const NOTE_WEIGHT = { outdated: 0.5, wrong: 0.35, key: 1.3, note: 1, exclude: 0.2 } as const;

const RANK: Record<SetBy, number> = { rule: 0, agent: 1, member: 2, owner: 3 };

/** A deliberate “normal” has a setter even though its level is stored as null. */
export function ownLevelRank(r: { attention?: string | null; attention_by?: string | null }) {
  if (!r.attention && !r.attention_by) return -1;
  return RANK[(r.attention_by as SetBy | null) ?? "agent"] ?? 0;
}

type TierBy = "owner" | "member" | "proposal";
const TIER_RANK = { ...RANK, proposal: 1 };
export async function fixedReadingTier(app: App, id: string) {
  return (await one<{ tier: ReadingTier | null; by: TierBy | null; empty: number; digestEmpty: number; hint: string | null }>(app.db,
    `select reading_tier as tier, reading_tier_by as by, reading_empty as empty,
       reading_digest_empty as "digestEmpty", reading_store_hint as hint from sources where id = ?`, id))!;
}

export async function setReadingTier(app: App, id: string, tier: ReadingTier | null, by: TierBy) {
  const fixed = await fixedReadingTier(app, id);
  if (fixed.by && TIER_RANK[fixed.by] > TIER_RANK[by]) return false;
  await run(app.db, "update sources set reading_tier = ?, reading_tier_by = ?, reading_store_hint = null where id = ?", tier, tier && by, id);
  await app.emit({ type: "changed", entity: "source", id });
  return true;
}

/**
 * The level that counts for a source: its own, unless a folder above it (a catalog node, see
 * `setNodeLevel`) was set by someone who ranks higher — the owner's folder level beats an agent's
 * guess on one doc, while a doc's own level beats a folder level of the same or a lower rank.
 * `sources.node_level` holds the nearest folder level, kept up to date by `applyNodeLevels`.
 */
export function effectiveLevel(r: { attention?: string | null; attention_by?: string | null; node_level?: string | null; node_level_by?: string | null }): { level: Level; by: SetBy | null; inherited: boolean } {
  const own = { level: (r.attention as Level | null) ?? "normal", by: (r.attention_by as SetBy | null) ?? null, inherited: false };
  if (!r.node_level) return own;
  const nodeBy = (r.node_level_by as SetBy | null) ?? "agent";
  if (RANK[nodeBy] <= ownLevelRank(r)) return own;
  return { level: r.node_level as Level, by: nodeBy, inherited: true };
}

/**
 * Set the level of some sources. A lower-ranked setter never overrides a higher one (an agent cannot
 * undo the owner's choice). `null` clears it back to normal (owner only clears the owner's).
 */
export async function setAttention(app: App, ids: string[], level: Level | null, by: SetBy, opts: { reason?: string; runId?: string | null } = {}): Promise<{ changed: number; kept: number }> {
  let changed = 0;
  let kept = 0;
  const done: string[] = [];
  await withinTx(app.db, async () => {
    for (const id of new Set(ids)) {
      const row = await one<{ attention: string | null; attention_by: SetBy | null; attention_at: string | null }>(app.db, "select attention, attention_by, attention_at from sources where id = ?", id);
      if (!row) continue;
      if (row.attention_by && RANK[row.attention_by] > RANK[by]) {
        kept++;
        continue;
      }
      const value = level === "normal" ? null : level;
      const setter = level === null && by !== "owner" ? null : by;
      if (row.attention === value && row.attention_by === setter) continue;
      const at = new Date(Math.max(Date.now(), Date.parse(row.attention_at ?? '') + 1 || 0)).toISOString();
      await run(app.db, "update sources set attention = ?, attention_by = ?, attention_at = ?, attention_reason = ?, attention_run = ? where id = ?", value, setter, at, opts.reason ?? "", opts.runId ?? null, id);
      done.push(id);
      changed++;
    }
  });
  // The cached trees keep each source's level (the web tree filters by it): each one changed is taken in.
  for (const id of done) await catalogSourceChanged(app, id);
  if (changed) await app.emit({ type: "changed", entity: "source", id: ids[0] });
  return { changed, kept };
}

/** A source's own level (what `setAttention` set); `effective` also counts the folder level above it. */
export async function levelOf(app: App, id: string, effective = false): Promise<{ level: Level; by: SetBy | null; inherited?: boolean }> {
  const r = await one<{ attention: string | null; attention_by: SetBy | null; node_level: string | null; node_level_by: string | null }>(app.db, "select attention, attention_by, node_level, node_level_by from sources where id = ?", id);
  if (effective) return effectiveLevel(r ?? {});
  return { level: (r?.attention as Level | null) ?? "normal", by: r?.attention_by ?? null };
}

// ---- levels of whole folders ---------------------------------------------------------------------

export type NodeLevel = { spaceId: string; key: string; level: Level; by: SetBy; status: "active" | "confirmed" | "rejected"; reason: string; runId: string | null; at: string };
const toNodeLevel = (r: { space_id: string; node_key: string; level: string; by: string; status: string; reason: string; run_id: string | null; updated_at: string }): NodeLevel =>
  ({ spaceId: r.space_id, key: r.node_key, level: r.level as Level, by: r.by as SetBy, status: r.status as NodeLevel["status"], reason: r.reason, runId: r.run_id, at: r.updated_at });

export async function nodeLevels(app: App, spaceId: string, opts: { all?: boolean } = {}): Promise<NodeLevel[]> {
  return (await all<Parameters<typeof toNodeLevel>[0]>(app.db, `select * from source_node_levels where space_id = ? ${opts.all ? "" : "and status != 'rejected'"}`, spaceId)).map(toNodeLevel);
}

/**
 * Set the level of a catalog node: it holds for everything below it, including sources that arrive
 * later, unless a source has its own level from the same or a higher rank (`effectiveLevel`). An agent
 * never changes the owner's folder level, and does not set again a level the owner rejected there.
 * `null` clears it.
 */
export async function setNodeLevel(app: App, spaceId: string, key: string, level: Level | null, by: SetBy, opts: { reason?: string; runId?: string | null; future?: boolean } = {}) {
  const cat = await catalog(app, spaceId);
  // `future`: a node its sources will bring (a knowledge base mapped to the space before its first page is read).
  if (!cat.nodes.has(key) && !opts.future) throw new HttpError(404, `目录里没有这个节点：${key}（用 list_sources 看节点）`);
  const have = await one<{ level: string; by: SetBy; status: string; updated_at: string | null }>(app.db, "select level, by, status, updated_at from source_node_levels where space_id = ? and node_key = ?", spaceId, key);
  if (have && have.status !== "rejected" && RANK[have.by] > RANK[by]) return { changed: false, kept: true, sources: 0 };
  if (have?.status === "rejected" && by !== "owner" && have.level === (level ?? "normal")) return { changed: false, kept: true, rejected: true, sources: 0 };
  if (level === null) {
    if (!have) return { changed: false, kept: false, sources: 0 };
    await run(app.db, "delete from source_node_levels where space_id = ? and node_key = ?", spaceId, key);
  } else
    await run(app.db, `insert into source_node_levels(space_id, node_key, level, by, status, reason, run_id, updated_at) values(?,?,?,?,?,?,?,?)
      on conflict(space_id, node_key) do update set level = excluded.level, by = excluded.by, status = excluded.status, reason = excluded.reason, run_id = excluded.run_id, updated_at = excluded.updated_at`,
      spaceId, key, level, by, by === "owner" ? "confirmed" : "active", opts.reason ?? "", opts.runId ?? null, new Date(Math.max(Date.now(), Date.parse(have?.updated_at ?? '') + 1 || 0)).toISOString());
  const sources = (await applyNodeLevels(app, spaceId)).changed;
  await app.emit({ type: "changed", entity: "source", id: key, spaceId });
  return { changed: true, kept: false, sources };
}

/** The owner's call on a folder level an agent set: confirm (it becomes the owner's) or reject (removed, and the agent cannot set it again). */
export async function reviewNodeLevel(app: App, spaceId: string, key: string, decision: "confirm" | "reject") {
  const have = await one<{ level: string }>(app.db, "select level from source_node_levels where space_id = ? and node_key = ?", spaceId, key);
  if (!have) throw new HttpError(404, "这个节点没有定级");
  if (decision === "confirm") await run(app.db, "update source_node_levels set by = 'owner', status = 'confirmed', updated_at = ? where space_id = ? and node_key = ?", now(), spaceId, key);
  else await run(app.db, "update source_node_levels set status = 'rejected', updated_at = ? where space_id = ? and node_key = ?", now(), spaceId, key);
  await applyNodeLevels(app, spaceId);
  await app.emit({ type: "changed", entity: "source", id: key, spaceId });
}

/**
 * What places a source in the tree (catalog.ts buildCatalog reads exactly these of a row), as of the last
 * pass over it. Most changes of a source are new lines in a chat or new text in a document, which move
 * nothing: `scheduleNodeLevels` skips a source whose place is what the last pass saw.
 */
type Placed = Pick<CatalogRow, "kind" | "uri" | "chat_id" | "chat_kind" | "month" | "wiki_node" | "wiki_space" | "parent_url" | "token" | "url" | "date" | "captured_at">;
const placeOf = (spaceId: string, r: Placed) =>
  JSON.stringify([spaceId, r.kind, r.uri, r.chat_id, r.chat_kind, r.month, r.wiki_node, r.wiki_space, r.parent_url, r.token, r.url, (r.date ?? "").slice(0, 7), (r.captured_at ?? "").slice(0, 7)]);
const placed = new WeakMap<App, Map<string, string>>();

/** The folder level nearest above a source in the tree (none: null). */
export function nearestLevel(cat: Catalog, levels: Map<string, NodeLevel>, id: string): NodeLevel | null {
  if (!levels.size) return null;
  for (let k = cat.nodeOf.get(id); k; k = cat.nodes.get(k)?.parent) {
    const found = levels.get(k);
    if (found) return found;
  }
  return null;
}

async function nodeLevelChanges(app: App, spaceId: string, ids?: Iterable<string>) {
  const cat = await catalog(app, spaceId);
  const levels = new Map((await nodeLevels(app, spaceId)).map((l) => [l.key, l]));
  const rows = ids ? [...new Set(ids)].flatMap((id) => cat.rows.get(id) ?? []) : [...cat.rows.values()];
  let seen = placed.get(app);
  if (!seen) placed.set(app, (seen = new Map()));
  const changes = [];
  for (const r of rows) {
    seen.set(r.id, placeOf(spaceId, r));
    const found = nearestLevel(cat, levels, r.id);
    const level = found?.level ?? null;
    const by = found?.by ?? null;
    if (level === r.node_level && by === r.node_level_by) continue;
    // 目录树的行会就地更新。排队前单独记下这次看到的两个值。
    changes.push({ r, level, by, oldLevel: r.node_level, oldBy: r.node_level_by });
  }
  return changes;
}

async function writeNodeLevels(app: App, changes: Awaited<ReturnType<typeof nodeLevelChanges>>, scheduled: boolean) {
  const missed: CatalogRow[] = [];
  await tx(app.db, async () => {
    const up = scheduled
      ? stmt(app.db, `update sources set node_level = ?, node_level_by = ? where id = ?
          and node_level is not distinct from ? and node_level_by is not distinct from ?`)
      : stmt(app.db, "update sources set node_level = ?, node_level_by = ? where id = ?");
    for (const { r, level, by, oldLevel, oldBy } of changes) {
      if (!scheduled) await up.run(level, by, r.id);
      else if (!(await up.run(level, by, r.id, oldLevel, oldBy)).changes) {
        missed.push(r);
        continue;
      }
      r.node_level = level;
      r.node_level_by = by;
    }
  });
  return missed;
}

/** 设置、复核和采集交接沿用调用方的这一轮。 */
export async function applyNodeLevels(app: App, spaceId: string, ids?: Iterable<string>) {
  const changes = await nodeLevelChanges(app, spaceId, ids);
  await writeNodeLevels(app, changes, false);
  return { changed: changes.length };
}

/** One source as the tree reads it (catalog.ts ROW_SQL), with its space and whether it is deleted. */
export async function sourceRow(app: App, id: string) {
  return await one<CatalogRow & { space_id: string; deleted_at: string | null }>(app.db, `${ROW_SQL.replace("select id,", "select space_id, deleted_at, id,")} where id = ?`, id) ?? null;
}

/** Spaces waiting for a pass: the sources to look at, or every source of the space. */
const pending = new WeakMap<App, Map<string, Set<string> | "all">>();
/**
 * Sources arrived or moved in a space with folder levels: give them theirs shortly (several changes, one
 * pass). `sourceId`: the one source that changed; when it sits where the last pass saw it (or is gone),
 * nothing moved and there is no pass, else only that source is looked at again. `opts.whole`: the
 * cached tree could not take the change in place (catalog.ts patchCatalog), so other sources may have
 * moved with it: the whole space is passed over. `opts.row`: the source as already read by the caller.
 * `opts.moved`: the tree says it moved though nothing of its own changed (another source took its place).
 * `opts.except`: spaces left out of a pass over all (their trees were kept: nothing in them moved).
 */
export async function scheduleNodeLevels(app: App, spaceId?: string, sourceId?: string, opts: { row?: (Placed & { space_id: string; deleted_at: string | null }) | null; whole?: boolean; moved?: boolean; except?: ReadonlySet<string> } = {}) {
  let only: string | undefined;
  if (sourceId) {
    const r = opts.row !== undefined ? opts.row : await sourceRow(app, sourceId);
    if (r) {
      // A deleted source is passed over by nobody (the trees leave it out): when it comes back, it is passed.
      if (r.deleted_at) return void placed.get(app)?.delete(sourceId);
      if (!opts.moved && placed.get(app)?.get(sourceId) === placeOf(r.space_id, r)) return;
      spaceId = r.space_id;
      if (!opts.whole) only = sourceId;
    }
  }
  const spaces = spaceId ? [spaceId] : (await all<{ space_id: string }>(app.db, "select distinct space_id from source_node_levels")).map((r) => r.space_id).filter((s) => !opts.except?.has(s));
  let todo = pending.get(app);
  const fresh = await seqFilter(spaces, async (s) => (todo?.has(s) || await one(app.db, "select 1 from source_node_levels where space_id = ? limit 1", s)));
  if (!fresh.length) return;
  // The one there was may have gone off meanwhile.
  todo = pending.get(app);
  const started = !!todo;
  if (!todo) pending.set(app, (todo = new Map()));
  for (const s of fresh) {
    const have = todo.get(s);
    if (have === "all") continue;
    if (only) todo.set(s, (have ?? new Set()).add(only));
    else todo.set(s, "all");
  }
  if (started) return;
  const set = todo;
  setTimeout(() => apart(async () => {
    pending.delete(app);
    // One space per turn of the loop: a whole pass may build the space's tree (up to half a second on a
    // few thousand sources), and nine spaces in a row froze the service for seconds.
    const queue = [...set];
    const next = async () => {
      const item = queue.shift();
      if (item === undefined) return;
      const [s, which] = item;
      await timed(which === "all" ? "定时：目录关注程度" : "定时：目录关注程度（个别材料）", async () => {
        try {
          const { changes, basis } = await dbRead(async () => {
            const basis = JSON.stringify(await nodeLevels(app, s));
            return { basis, changes: await nodeLevelChanges(app, s, which === "all" ? undefined : which) };
          });
          if (!changes.length) return;
          const missed = await dbAfter(async () => JSON.stringify(await nodeLevels(app, s)) === basis ? await writeNodeLevels(app, changes, true) : null);
          // 算好以后目录的档位又变了：这份结果作废，重算。
          if (!missed) {
            if (which === "all") await scheduleNodeLevels(app, s);
            else for (const id of which) await scheduleNodeLevels(app, s, id, { moved: true });
            return;
          }
          // 缓存里的旧值也得换掉，否则下次仍会冲突。只排这份材料，位置没变也要重算。
          for (const r of missed) {
            const row = await sourceRow(app, r.id);
            if (!row) continue;
            r.node_level = row.node_level;
            r.node_level_by = row.node_level_by;
            await scheduleNodeLevels(app, row.space_id, r.id, { row, moved: true });
          }
        } catch (e) {
          console.warn(`[omem] 目录关注程度没有更新（${s}）：${(e as Error).message}`);
        }
      });
      if (queue.length) setTimeout(next, 200).unref?.();
    };
    await next();
  }), 3000).unref?.();
}

/** The pass waiting (`scheduleNodeLevelsLater`), and the spaces it may leave out. */
const later = new WeakMap<App, { timer: NodeJS.Timeout; except: Set<string> }>();
/** How long a pass that only makes sure (see `scheduleNodeLevelsLater`) may wait. */
export const LEVELS_LATER_MS = 10 * 60_000;
/**
 * Something changed that almost never moves a source (a knowledge-base node nobody has a copy of was
 * seen for the first time): every space with folder levels is passed over once, later, however many
 * such changes come in the meantime. A crawl sees thousands of these. `except`: spaces this change
 * could not reach (their trees were kept); a space is left out only when no change in the meantime
 * reached it.
 */
export function scheduleNodeLevelsLater(app: App, except: ReadonlySet<string> = new Set()) {
  const have = later.get(app);
  if (have) {
    for (const s of have.except) if (!except.has(s)) have.except.delete(s);
    return;
  }
  const t = setTimeout(() => {
    const done = later.get(app);
    later.delete(app);
    inBackground("重算目录关注程度", () => scheduleNodeLevels(app, undefined, undefined, { except: done?.except }));
  }, LEVELS_LATER_MS);
  t.unref?.();
  later.set(app, { timer: t, except: new Set(except) });
}

// ---- selecting many at once --------------------------------------------------------------------

export const sourceFilter = z.object({
  space: z.string().optional(),
  ids: z.array(z.string()).max(2000).optional(),
  kind: z.string().optional(),
  /** Sources of one captured chat (every monthly archive of it). */
  chat_id: z.string().optional(),
  title_contains: z.string().optional(),
  uri_prefix: z.string().optional(),
  /** Feishu wiki path or space name contains this. */
  wiki_path_contains: z.string().optional(),
  /** Everything below a catalog node of `space` (sources/catalog.ts keys, e.g. `wiki:<id>`, `chat:<chatId>`). */
  under: z.string().optional(),
  level: z.enum(LEVELS).optional(),
  updated_before: z.string().optional(),
  updated_after: z.string().optional(),
});
export type SourceFilter = z.infer<typeof sourceFilter>;

/** Where-clause for a filter over `sources s`; `spaces` limits to what the caller may read. `under` needs `app` and `space`. */
export async function filterSql(f: SourceFilter, spaces?: string[] | null, app?: App) {
  const where = ["s.deleted_at is null", "s.kind not in ('code','conversation','activity','work')"];
  const params: (string | number)[] = [];
  if (spaces) {
    where.push(`s.space_id in (${spaces.map(() => "?").join(",") || "''"})`);
    params.push(...spaces);
  }
  if (f.space) (where.push("s.space_id = ?"), params.push(f.space));
  if (f.ids) {
    where.push(f.ids.length ? `s.id in (${f.ids.map(() => "?").join(",")})` : "1 = 0");
    params.push(...f.ids);
  }
  if (f.kind) (where.push("s.kind = ?"), params.push(f.kind));
  if (f.chat_id) (where.push("json_extract(s.meta, '$.chatId') = ?"), params.push(f.chat_id));
  if (f.title_contains) (where.push("instr(s.title, ?) > 0"), params.push(f.title_contains));
  if (f.uri_prefix) (where.push("substr(s.uri, 1, ?) = ?"), params.push(f.uri_prefix.length, f.uri_prefix));
  if (f.wiki_path_contains)
    (where.push("(instr(coalesce(json_extract(s.meta, '$.wikiPath'), ''), ?) > 0 or instr(coalesce(json_extract(s.meta, '$.wikiSpaceName'), ''), ?) > 0)"), params.push(f.wiki_path_contains, f.wiki_path_contains));
  if (f.level) where.push(f.level === "normal" ? `${levelSql()} is null` : `${levelSql()} = '${f.level}'`);
  if (f.under) {
    if (!app || !f.space) throw new HttpError(400, "under 要和 space 一起给出");
    where.push("s.id in (select value from json_each(?))");
    params.push(JSON.stringify(sourcesUnder(await catalog(app, f.space), f.under)));
  }
  if (f.updated_before) (where.push("s.updated_at < ?"), params.push(f.updated_before));
  if (f.updated_after) (where.push("s.updated_at >= ?"), params.push(f.updated_after));
  return { sql: where.join(" and "), params };
}

export async function selectSources(app: App, f: SourceFilter, spaces?: string[] | null, limit = 5000) {
  const w = await filterSql(f, spaces, app);
  return all<{ id: string; space_id: string; kind: string; title: string; uri: string; attention: string | null; attention_by: string | null; updated_at: string; size: number }>(
    app.db,
    `select s.id, s.space_id, s.kind, s.title, s.uri, s.attention, s.attention_by, s.updated_at, length(s.text) size from sources s where ${w.sql} order by s.updated_at desc limit ?`,
    ...w.params,
    limit,
  );
}

/** Counts by level for a space (or all), for the sources page. */
export async function levelCounts(app: App, spaces?: string[] | null, space?: string) {
  const w = await filterSql({ space }, spaces);
  const rows = await all<{ attention: string | null; n: number }>(app.db, `select ${levelSql()} attention, count(*) n from sources s where ${w.sql} group by 1`, ...w.params);
  const out: Record<Level, number> = { focus: 0, normal: 0, reference: 0, ignore: 0 };
  for (const r of rows) out[(r.attention as Level | null) ?? "normal"] += r.n;
  return out;
}

// ---- rules ---------------------------------------------------------------------------------------

export const attentionRuleSchema = z.object({
  spaceId: z.string().min(1).optional(),
  name: z.string().trim().min(1).max(60),
  description: z.string().max(2000).default(""),
  enabled: z.boolean().default(true),
  level: z.enum(LEVELS),
  conditions: z.lazy(() => archiveCondition),
});
export type AttentionRule = z.infer<typeof attentionRuleSchema> & { id: string };

export async function listAttentionRules(app: App): Promise<AttentionRule[]> {
  return (await all<{ id: string; body: string }>(app.db, "select id, body from attention_rules order by rowid")).flatMap((r) => {
    const parsed = attentionRuleSchema.safeParse(json(r.body, {}));
    return parsed.success ? [{ ...parsed.data, id: r.id }] : [];
  });
}

export async function saveAttentionRule(app: App, input: unknown, id = newId("atr")) {
  const body = attentionRuleSchema.parse(input);
  await run(app.db, "insert into attention_rules(id, body) values(?, ?) on conflict(id) do update set body = excluded.body", id, JSON.stringify(body));
  return { ...body, id };
}

export async function deleteAttentionRule(app: App, id: string) {
  await run(app.db, "delete from attention_rules where id = ?", id);
}

/** The first enabled rule that matches (top-down). */
export async function matchAttention(app: App, input: Pick<UpsertInput, "kind" | "title" | "uri" | "text" | "meta"> & { spaceId?: string }, rulesGiven?: Awaited<ReturnType<typeof listAttentionRules>>): Promise<AttentionRule | null> {
  const rules = rulesGiven === undefined ? await listAttentionRules(app) : rulesGiven;
  return rules.find((r) => r.enabled && (!r.spaceId || r.spaceId === input.spaceId) && matchesArchive(r.conditions as ArchiveCondition, input as UpsertInput)) ?? null;
}

/** Give a stored source the level of the first matching rule, unless someone chose one. */
export async function applyAttentionRules(app: App, id: string, input: Pick<UpsertInput, "kind" | "title" | "uri" | "text" | "meta">, rulesGiven?: Awaited<ReturnType<typeof listAttentionRules>>) {
  const rules = rulesGiven === undefined ? await listAttentionRules(app) : rulesGiven;
  if (!rules.length) return;
  const r = await matchAttention(app, input, rules);
  const row = await one<{ attention_by: string | null }>(app.db, "select attention_by from sources where id = ?", id);
  if (!row || (row.attention_by && row.attention_by !== "rule")) return;
  await run(app.db, "update sources set attention = ?, attention_by = ? where id = ?", r && r.level !== "normal" ? r.level : null, r && r.level !== "normal" ? "rule" : null, id);
}

/** Apply the rules to material already stored (sources nobody chose a level for). */
export async function applyAttentionRulesToExisting(app: App, spaces: string[] | null) {
  const within = spacePredicate(spaces);
  const rules = await listAttentionRules(app);
  let changed = 0;
  const rows = await all<{ id: string; space_id: string; kind: string; title: string; uri: string; text: string; meta: string; attention: string | null }>(
    app.db,
    `select id, space_id, kind, title, uri, text, meta, attention from sources where deleted_at is null and kind not in ('code','conversation','activity','work') and (attention_by is null or attention_by = 'rule') and ${within.sql}`,
    ...within.params,
  );
  await tx(app.db, async () => {
    for (const s of rows) {
      const r = await matchAttention(app, { ...s, spaceId: s.space_id, kind: s.kind as UpsertInput["kind"], meta: json(s.meta, {}) }, rules);
      const level = r && r.level !== "normal" ? r.level : null;
      if (level === s.attention) continue;
      await run(app.db, "update sources set attention = ?, attention_by = ? where id = ?", level, level ? "rule" : null, s.id);
      changed++;
    }
  });
  return { checked: rows.length, changed };
}

// ---- notes on parts of a source ----------------------------------------------------------------
//
// A note marks lines (or the whole source) as outdated, wrong, key, a remark, or not to be searched.
// It is anchored to its passage (`quote`, `quote_hash`, sources/anchor.ts) and follows it when the
// document is read again; a passage that is gone makes the note stale. Agents' notes start `pending`
// and weigh at half strength until the owner confirms them; rejected notes weigh nothing, and the
// agent cannot add the same note again. The owner's notes are confirmed from the start.

/** Notes that still take part in ranking and counts. */
export const NOTE_ACTIVE_SQL = (a = "n") => `${a}.status != 'rejected' and ${a}.stale_at is null`;

export const NOTE_KINDS = ["outdated", "wrong", "key", "note", "exclude"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
export const NOTE_LABELS: Record<NoteKind, string> = { outdated: "已过时", wrong: "有误", key: "关键", note: "备注", exclude: "不检索" };
export type NoteStatus = "pending" | "reviewed" | "confirmed" | "rejected";
export type SourceNote = {
  id: number; sourceId: string; lineStart: number | null; lineEnd: number | null; kind: NoteKind; note: string; ref: string | null; by: string; runId: string | null; createdAt: string;
  quote: string | null; status: NoteStatus; staleAt: string | null;
  reviewedAt?: string | null; reviewedBy?: string | null; reviewNote?: string | null;
};
type NoteRow = { id: number; source_id: string; line_start: number | null; line_end: number | null; kind: string; note: string; ref: string | null; by: string; run_id: string | null; created_at: string; quote: string | null; quote_hash?: string | null; status: string; stale_at: string | null; reviewed_at: string | null; reviewed_by: string | null; review_note: string | null };

const toNote = (r: NoteRow): SourceNote => ({
  id: r.id, sourceId: r.source_id, lineStart: r.line_start, lineEnd: r.line_end, kind: r.kind as NoteKind, note: r.note, ref: r.ref, by: r.by, runId: r.run_id, createdAt: r.created_at,
  quote: r.quote, status: (r.status as NoteStatus) ?? "pending", staleAt: r.stale_at,
  reviewedAt: r.reviewed_at, reviewedBy: r.reviewed_by, reviewNote: r.review_note,
});

/**
 * Mark lines (or the whole source when no lines) as outdated / wrong / key / note / exclude, with what
 * to read instead. `quote` may stand in for the lines: the passage is found in the text.
 */
export async function addSourceNote(app: App, n: { sourceId: string; lineStart?: number | null; lineEnd?: number | null; quote?: string | null; kind: NoteKind; note: string; ref?: string | null; by: "owner" | "member" | "agent"; runId?: string | null }) {
  return withinTx(app.db, async () => {
    const src = await one<{ text: string }>(app.db, "select text from sources where id = ?", n.sourceId);
    if (!src) throw new HttpError(404, `材料不存在：${n.sourceId}`);
    let start = n.lineStart ?? null;
    let end = n.lineEnd ?? start;
    if (n.quote?.trim()) {
      const q = n.quote.replace(/\s+/g, " ").trim();
      const lines = src.text.split("\n");
      const at = lineOfQuote(lines, q, start ?? 1);
      if (!at) throw new HttpError(400, `quote 在材料里找不到：“${truncate(q, 40)}”。照原文抄一段（可以只抄开头）或改用 from/to 行号`);
      start = at;
      end = Math.max(at + lineSpan(lines, at, q) - 1, n.lineEnd && n.lineStart === at ? n.lineEnd : at);
    }
    if (start !== null && (end === null || end < start)) throw new HttpError(400, "行号范围不对");
    // The same range and kind is one note: a later judgement replaces the earlier one (an agent never replaces the owner's, nor adds back a rejected one).
    const same = await one<{ id: number; by: string; status: string }>(app.db, "select id, by, status from source_notes where source_id = ? and kind = ? and coalesce(line_start, 0) = ? and coalesce(line_end, 0) = ?", n.sourceId, n.kind, start ?? 0, end ?? 0);
    if (same && n.by !== "owner" && same.status === "rejected") return { id: same.id, kept: true, rejected: true, lineStart: start, lineEnd: end };
    if (same && RANK[same.by as SetBy] > RANK[n.by]) return { id: same.id, kept: true, lineStart: start, lineEnd: end };
    if (same) await run(app.db, "delete from source_notes where id = ?", same.id);
    const passage = start !== null ? passageOf(src.text, start, end ?? start) : "";
    const r = await run(app.db, "insert into source_notes(source_id, line_start, line_end, kind, note, ref, by, run_id, created_at, quote, quote_hash, status) values(?,?,?,?,?,?,?,?,?,?,?,?)",
      n.sourceId, start, end, n.kind, n.note, n.ref ?? null, n.by, n.runId ?? null, now(), start !== null ? quoteOf(passage) : null, start !== null ? hashOf(passage) : null, n.by !== "agent" ? "confirmed" : "pending");
    return { id: Number(r.lastInsertRowid), kept: false, lineStart: start, lineEnd: end };
  });
}

/** The line where a quote starts (whitespace ignored), nearest to `near`; it may continue over the next lines. */
function lineOfQuote(lines: string[], q: string, near: number) {
  const flat = lines.map((l) => l.replace(/\s+/g, " ").trim());
  let best: number | null = null;
  for (let i = 0; i < flat.length; i++) {
    if (!flat[i] || (best !== null && Math.abs(i + 1 - near) >= Math.abs(best - near))) continue;
    const window = flat.slice(i, i + 40).join(" ");
    if (window.startsWith(q) || flat[i].includes(q) || (q.startsWith(flat[i]) && window.startsWith(q.slice(0, Math.min(q.length, window.length))))) best = i + 1;
  }
  return best;
}
/** How many lines from `start` the quote covers. */
function lineSpan(lines: string[], start: number, q: string) {
  let len = 0;
  for (let i = start - 1, n = 1; i < lines.length; i++, n++) {
    len += lines[i].replace(/\s+/g, " ").trim().length + 1;
    if (len >= q.length) return n;
  }
  return 1;
}

export async function removeSourceNote(app: App, id: number, by: "owner" | "member" | "agent") {
  await withinTx(app.db, async () => {
    const r = await one<{ by: string }>(app.db, "select by from source_notes where id = ?", id);
    if (!r) throw new HttpError(404, "没有这条标注");
    if (RANK[r.by as SetBy] > RANK[by]) throw new HttpError(403, "本人加的标注只有本人能删");
    await run(app.db, "delete from source_notes where id = ?", id);
  });
}

/** The owner's call on an agent's note: confirmed notes weigh in full, rejected ones not at all. */
export async function reviewSourceNote(app: App, id: number, decision: "confirm" | "reject", by: "owner" | "member" = "owner") {
  const r = await one<{ source_id: string; by: SetBy }>(app.db, "select source_id, by from source_notes where id = ?", id);
  if (r && RANK[r.by] > RANK[by]) throw new HttpError(403, "这条标注由本人管理");
  if (!r) throw new HttpError(404, "没有这条标注");
  await run(app.db, "update source_notes set status = ? where id = ?", decision === "confirm" ? "confirmed" : "rejected", id);
  await app.emit({ type: "changed", entity: "source", id: r.source_id });
}

export async function sourceNotes(app: App, sourceId: string): Promise<SourceNote[]> {
  return (await all<NoteRow>(app.db, "select * from source_notes where source_id = ? order by coalesce(line_start, 0), id", sourceId)).map(toNote);
}

/** Notes of several sources that take part in ranking (not rejected, not stale). */
export async function notesOf(app: App, sourceIds: string[]): Promise<Map<string, SourceNote[]>> {
  const out = new Map<string, SourceNote[]>();
  if (!sourceIds.length) return out;
  const ids = [...new Set(sourceIds)];
  for (const r of await all<NoteRow>(app.db, `select * from source_notes n where n.source_id in (select value from json_each(?)) and ${NOTE_ACTIVE_SQL("n")}`, JSON.stringify(ids))) {
    const n = toNote(r);
    out.set(n.sourceId, [...(out.get(n.sourceId) ?? []), n]);
  }
  return out;
}

/** Notes that cover lines a..b of a source (whole-source notes always do). */
export const notesOn = (notes: SourceNote[] | undefined, a?: number, b?: number) =>
  (notes ?? []).filter((n) => n.lineStart === null || a === undefined || b === undefined || (n.lineStart <= b && (n.lineEnd ?? n.lineStart) >= a));

/** Only the active marker types, never the reviewer’s text, links or identity. */
export function noteWarning(notes: SourceNote[] | undefined, from?: number, to?: number) {
  const active = new Set(notesOn(notes, from, to).map(n => n.kind));
  const labels = (["wrong", "outdated", "exclude"] as const).filter(k => active.has(k)).map(k => NOTE_LABELS[k]);
  return labels.length ? "带“" + labels.join("”“") + "”标记" : undefined;
}

export const noteText = (n: SourceNote) =>
  `〔${NOTE_LABELS[n.kind]}${n.lineStart !== null ? ` L${n.lineStart}${n.lineEnd !== n.lineStart ? `-${n.lineEnd}` : ""}` : ""}${n.note ? `：${n.note}` : ""}${n.ref ? `；以 ${n.ref} 为准` : ""}${n.staleAt ? "；原文已改动，位置可能不对" : n.status === "reviewed" ? "；Agent 标的，另一个模型复核过" : n.by !== "owner" && n.status === "pending" ? n.reviewedAt ? "；复核拿不准，待本人确认" : "；Agent 标的，待本人确认" : ""}〕`;

/** How strongly a note acts: the owner's or a confirmed one fully, a reviewed one at 0.8, a pending one at half, rejected or stale ones not at all. */
export const noteStrength = (n: Pick<SourceNote, "by" | "status" | "staleAt">) =>
  n.staleAt || n.status === "rejected" ? 0 : n.by === "owner" || n.status === "confirmed" ? 1 : n.status === "reviewed" ? 0.8 : 0.5;

/**
 * A note's factor on a hit of lines a..b: `w ^ (strength × share)`, where share is the part of the hit's
 * lines it covers (at least 0.25, so one line in a long chunk still counts; a whole-source note is 1).
 * `drop`: the hit is left out — a passage the owner marks (or confirms) wrong or not to search covering
 * at least half of the hit, or the whole source.
 */
export function noteFactor(n: SourceNote, a?: number, b?: number): { factor: number; drop: boolean } {
  const strength = noteStrength(n);
  if (!strength || n.kind === "note") return { factor: 1, drop: false };
  let share = 1;
  if (n.lineStart !== null && a !== undefined && b !== undefined) {
    const overlap = Math.max(0, Math.min(b, n.lineEnd ?? n.lineStart) - Math.max(a, n.lineStart) + 1);
    share = Math.min(1, Math.max(0.25, overlap / Math.max(1, b - a + 1)));
  }
  if (strength === 1 && (n.kind === "wrong" || n.kind === "exclude") && (n.lineStart === null || share >= 0.5)) return { factor: 0, drop: true };
  return { factor: Math.pow(NOTE_WEIGHT[n.kind], strength * share), drop: false };
}

/**
 * Move notes with their passage after a document's text changed (`old` → `text`). A note whose passage
 * cannot be found is marked stale; one found again is no longer stale. Chats only grow and are skipped.
 */
export async function relocateNotes(app: App, sourceId: string, old: string, text: string) {
  const notes = await all<NoteRow>(app.db, "select * from source_notes where source_id = ? and line_start is not null", sourceId);
  let moved = 0, stale = 0;
  for (const n of notes) {
    const a = n.line_start!, b = n.line_end ?? a;
    const before = passageOf(old, a, b);
    // A note that had already drifted (stale) is looked for by its stored anchor, not by the lines it points at.
    const useStored = !!(n.stale_at && n.quote_hash);
    const hash = useStored ? n.quote_hash! : hashOf(before);
    const quote = useStored ? n.quote : quoteOf(before);
    const at = locate(text, { hash, quote, len: b - a + 1, near: a });
    if (at) {
      if (at.lineStart !== a || at.lineEnd !== b || n.stale_at) moved++;
      const now_ = passageOf(text, at.lineStart, at.lineEnd);
      await run(app.db, "update source_notes set line_start = ?, line_end = ?, quote = ?, quote_hash = ?, stale_at = null where id = ?", at.lineStart, at.lineEnd, quoteOf(now_), hashOf(now_), n.id);
    } else if (!n.stale_at) {
      await run(app.db, "update source_notes set stale_at = ?, quote = coalesce(quote, ?), quote_hash = coalesce(quote_hash, ?) where id = ?", now(), quoteOf(before), hashOf(before), n.id);
      stale++;
    }
  }
  return { moved, stale };
}

// ---- review: agents' judgements the owner has not looked at ---------------------------------------

/** Suggestions apply only to the exact agent decision checked, never to a newer/owner decision. */
export async function levelAuditReviews(app: App, spaceId: string) {
  return all<{ id: string; key: string; type: "source" | "node"; title: string; level: Level; suggestedLevel: Level; reviewReason: string; writtenAt: string }>(app.db, `
    select a.id, s.id key, 'source' type, s.title, a.level, a.suggested_level suggestedLevel, a.review_reason reviewReason, a.written_at writtenAt
    from quality_audits a join sources s on s.id = substr(a.target, 14) and a.target like 'level-source:%' and s.space_id = a.space_id
    where a.space_id = ? and a.category = 'level' and a.verdict = 'wrong' and a.resolved_at is null
      and s.attention_by = 'agent' and s.deleted_at is null and coalesce(s.attention_at, '') = a.written_at and coalesce(s.attention, 'normal') = a.level
    union all
    select a.id, l.node_key, 'node', l.node_key, a.level, a.suggested_level, a.review_reason, a.written_at
    from quality_audits a join source_node_levels l on l.node_key = substr(a.target, 12) and a.target like 'level-node:%' and l.space_id = a.space_id
    where a.space_id = ? and a.category = 'level' and a.verdict = 'wrong' and a.resolved_at is null
      and l.by = 'agent' and l.status = 'active' and coalesce(l.updated_at, '') = a.written_at and l.level = a.level`, spaceId, spaceId);
}

/** Both choices become the owner's decision; keeping a level also clears the ordinary folder queue. */
export async function reviewLevelAudit(app: App, spaceId: string, auditId: string, decision: "accept" | "keep") {
  const a = (await levelAuditReviews(app, spaceId)).find((r) => r.id === auditId);
  if (!a) throw new HttpError(409, "这条建议已处理，或原定级已变化，请刷新待复核");
  const level = decision === "accept" ? a.suggestedLevel : a.level;
  if (a.type === "source") await setAttention(app, [a.key], level, "owner", { reason: decision === "accept" ? a.reviewReason : "本人复核后保持原级别" });
  else await setNodeLevel(app, spaceId, a.key, level, "owner", { reason: decision === "accept" ? a.reviewReason : "本人复核后保持原级别" });
  await run(app.db, "update quality_audits set resolved_at = ? where id = ?", now(), a.id);
  await app.emit({ type: "changed", entity: "source", id: a.key, spaceId });
}

/** Count notes that shaped search results (device-local, for ordering the review list by impact). */
export async function countNoteHits(app: App, ids: number[]) {
  if (!ids.length) return;
  const at = now();
  await withinTx(app.db, async () => {
    const up = stmt(app.db, "insert into source_note_hits(note_id, n, at) values(?, 1, ?) on conflict(note_id) do update set n = n + 1, at = excluded.at");
    for (const id of new Set(ids)) await up.run(id, at);
  });
}

/**
 * What waits for the owner in a space: agents' notes that change ranking (outdated / wrong / not to
 * search) left uncertain by the reviewer, notes whose passage is gone, and folder levels agents set — each with its
 * impact (search hits it shaped; sources below a folder), largest first.
 */
export async function reviewQueue(app: App, spaceId: string, limit = 200) {
  // With the independent review turned off nothing would ever leave “not looked at yet”: they come straight to the owner, as before.
  const direct = app.config.notes.review.enabled ? 0 : 1;
  const notes = (await all<NoteRow & { title: string; hits: number | null }>(
    app.db,
    `select n.*, s.title, h.n hits from source_notes n join sources s on s.id = n.source_id left join source_note_hits h on h.note_id = n.id
     where s.space_id = ? and s.deleted_at is null and n.status != 'rejected'
       and ((n.status = 'pending' and n.by != 'owner' and (n.reviewed_at is not null or ? = 1) and n.kind in ('outdated', 'wrong', 'exclude')) or n.stale_at is not null)
     order by coalesce(h.n, 0) desc, n.created_at desc limit ?`,
    spaceId, direct, limit,
  )).map((r) => ({ ...toNote(r), title: r.title, hits: r.hits ?? 0 }));
  const cat = await catalog(app, spaceId);
  const suggestions = await levelAuditReviews(app, spaceId);
  const levels = (await nodeLevels(app, spaceId))
    .filter((l) => l.by === "agent" && l.status === "active" && cat.nodes.has(l.key))
    .map((l) => {
      const suggestion = suggestions.find((a) => a.type === "node" && a.key === l.key);
      return { ...l, type: "node" as const, title: cat.nodes.get(l.key)!.title, path: nodePath(cat, l.key), sources: sourcesUnder(cat, l.key).length,
        auditId: suggestion?.id, suggestedLevel: suggestion?.suggestedLevel, reviewReason: suggestion?.reviewReason };
    })
    .sort((a, b) => b.sources - a.sources);
  const documents = suggestions.filter((a) => a.type === "source").map((a) => ({
    key: a.key, type: "source" as const, title: a.title, path: nodePath(cat, cat.nodeOf.get(a.key) ?? '') || a.title,
    level: a.level, reason: "", sources: 1, at: a.writtenAt, auditId: a.id, suggestedLevel: a.suggestedLevel, reviewReason: a.reviewReason,
  }));
  const counts = (await one<{ pending: number; reviewed: number; rejected: number }>(app.db, `select
    coalesce(sum(n.status = 'pending' and n.reviewed_at is null), 0) pending,
    coalesce(sum(n.status = 'reviewed'), 0) reviewed,
    coalesce(sum(n.status = 'rejected' and n.reviewed_at is not null), 0) rejected
    from source_notes n join sources s on s.id = n.source_id
    where s.space_id = ? and s.deleted_at is null and n.by != 'owner'`, spaceId))!;
  const rejected = (await all<NoteRow & { title: string }>(app.db, `select n.*, s.title from source_notes n join sources s on s.id = n.source_id
    where s.space_id = ? and s.deleted_at is null and n.by != 'owner' and n.status = 'rejected'
      and n.reviewed_at >= ? order by n.reviewed_at desc`, spaceId, new Date(Date.now() - 14 * 86400_000).toISOString()))
    .map((r) => ({ ...toNote(r), title: r.title, hits: 0 }));
  return { notes, levels: [...levels, ...documents], counts, rejected };
}

/** Every agent note still waiting for a verdict, oldest first; `misses`: how many batches in a row left it out. */
export const notesAwaitingReview = (app: App) =>
  all<{ id: string; source_id: string; space_id: string; created_at: string; misses: number }>(app.db, `select cast(n.id as text) id, n.source_id, s.space_id, n.created_at, coalesce(b.misses, 0) misses
    from source_notes n join sources s on s.id = n.source_id left join batch_results b on b.task = 'note-review' and b.target = cast(n.id as text)
    where s.deleted_at is null and n.by != 'owner' and n.status = 'pending' and n.reviewed_at is null and n.stale_at is null order by n.created_at, n.id`);

type Candidate = NoteRow & { title: string; hash: string };
/** What a reviewer judges a note by: where it points, what it says and the text it is about. */
const versionOf = (r: Pick<Candidate, "source_id" | "kind" | "note" | "ref" | "line_start" | "quote_hash" | "hash">) =>
  sha256(JSON.stringify([r.source_id, r.kind, r.note, r.ref, r.line_start === null, r.quote_hash ?? r.hash]));
export const noteVersion = async (app: App, id: number) => versionOf((await one<Candidate>(app.db, "select n.*, s.hash from source_notes n join sources s on s.id = n.source_id where n.id = ?", id))!);

/**
 * Agent notes waiting for independent review: left out of the last batch first, then ranking judgements and search
 * impact. `limit` counts those to look at; one whose content was judged before comes along with that result (`last`).
 * Notes two batches in a row left out are not here: `ids` asks for exactly those (context/shared/batch-results.ts).
 */
export async function noteReviewCandidates(app: App, spaceId: string, limit: number, visible?: (sourceId: string) => boolean | Promise<boolean>, ids?: string[]) {
  const picked: (SourceNote & { title: string; passage: string; version: string; last?: "fine" | "changed" | "unsure" })[] = [];
  // A restricted note at the top must not permanently block the next readable one.
  const batch = Math.max(32, limit);
  for (let offset = 0, fresh = 0; fresh < limit; offset += batch) {
    const rows = await all<Candidate>(app.db, `select n.*, s.title, s.hash from source_notes n
      join sources s on s.id = n.source_id left join source_note_hits h on h.note_id = n.id
        left join batch_results b on b.task = 'note-review' and b.target = cast(n.id as text)
      where s.space_id = ? and s.deleted_at is null and n.by != 'owner' and n.status = 'pending'
        and n.reviewed_at is null and n.stale_at is null and case when coalesce(b.misses, 0) < ? then 0 else 1 end = ?
      order by coalesce(b.misses, 0) desc, (n.kind in ('wrong','outdated','exclude')) desc, coalesce(h.n, 0) desc, n.created_at, n.id limit ? offset ?`,
      spaceId, RETRY_AFTER, ids ? 1 : 0, batch, offset);
    for (const r of rows) {
      if (visible && !await visible(r.source_id) || ids && !ids.includes(String(r.id))) continue;
      const version = versionOf(r), last = await seenBefore(app, "note-review", spaceId, version);
      // The text is read only for the few picked that kept no quote: every pending note with its source's whole text would read the library through.
      const text = r.quote || last ? "" : (await one<{ text: string }>(app.db, "select text from sources where id = ?", r.source_id))?.text ?? "";
      picked.push({ ...toNote(r), title: r.title, version, last, passage: (r.quote || (r.line_start === null ? text : passageOf(text, r.line_start, r.line_end ?? r.line_start))).slice(0, 600) });
      if (!last && ++fresh === limit) break;
    }
    if (rows.length < batch) break;
  }
  return picked;
}

/** Agent notes settled before any review looked at them, of the last seven days: the passage or the material is gone, or a person decided. */
export async function notesSettledUnseen(app: App, spaceId: string) {
  return all<{ id: string; why: "gone" | "owner" }>(app.db, `select cast(n.id as text) id, case when n.status in ('confirmed','rejected') then 'owner' else 'gone' end why
    from source_notes n join sources s on s.id = n.source_id
    where s.space_id = ? and n.by = 'agent' and n.reviewed_at is null and n.created_at >= ?
      and (n.status in ('confirmed','rejected') or n.stale_at is not null or s.deleted_at is not null)
      and not exists (select 1 from batch_results b where b.task = 'note-review' and b.target = cast(n.id as text))
    order by n.id`, spaceId, new Date(Date.now() - 7 * 86400_000).toISOString());
}
