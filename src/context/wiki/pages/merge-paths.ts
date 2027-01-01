/** 只跟踪搬动前确实存在的两页。提议的内容、版本、决定人和问题卡都不改。 */
import type { App } from "../../../core/app.ts";
import { all, one, setKv } from "../../../core/db.ts";
import { HttpError, now, sha256, stableJson } from "../../../core/util.ts";
import type { Merge } from "../proposals/merge.ts";
import { isWikiKnowledgePage } from "./kind.ts";
import { resolveSlug } from "./storage.ts";

type Address = { original: string; keep: string; merge: string; keepCreatedAt: string };
type Addresses = Record<string, Address | null>;
const key = (space: string) => "wiki-merge-addresses:" + space;
const signature = (c: Merge) => sha256(stableJson(c));
const invalid = () => new HttpError(409, "原来的两页已变化或旧地址已被占用，请重新核对页面");

async function read(app: App, space: string): Promise<Addresses> {
  const row = await one<{ value: string }>(app.db, "select value from kv where key=?", key(space));
  return row ? JSON.parse(row.value) : {};
}

async function locate(app: App, c: Merge, entry: Address | null | undefined): Promise<Address | null> {
  if (entry === null || entry && entry.original !== signature(c)) return null;
  const { spaceId: space } = c, { keep, merge } = entry ?? c;
  if (keep === merge || await resolveSlug(app, space, c.keep) !== keep || await resolveSlug(app, space, c.merge) !== merge) return null;
  const rows = await all<{ slug: string; kind: string; created_at: string }>(app.db,
    `select slug,kind,created_at from pages where space_id=? and slug in (?,?) and visibility='space'
      and not exists(select 1 from erasure_items where kind='page' and ref=pages.id and state in ('rewrite','masked','hidden'))`, space, keep, merge);
  if (rows.length !== 2 || !rows.every(p => isWikiKnowledgePage(space, p.slug, p.kind))) return null;
  const keepCreatedAt = rows.find(r => r.slug === keep)?.created_at;
  if (!keepCreatedAt || entry && keepCreatedAt !== entry.keepCreatedAt || rows.find(r => r.slug === merge)?.created_at !== c.mergeCreatedAt) return null;
  return { original: signature(c), keep, merge, keepCreatedAt };
}

/** 与页面移动共用事务。失效的提议不会因原路径后来被占用而复活。过期记录在下次移动时移出。 */
export async function followPendingMerges(app: App, space: string, moves: ReadonlyMap<string, string>) {
  const previous = await read(app, space), next: Addresses = {};
  const destinations = new Set(moves.values());
  for (const row of await all<{ id: string; state: string; change: string }>(app.db,
    `select id,state,change from proposals where kind='wiki.promote' and
      (state in ('draft','pending','processing') or (state='applied' and undo_until>?))`, now())) {
    const c = JSON.parse(row.change) as Merge;
    if (c.action !== "merge" || c.spaceId !== space || c.combined) continue;
    const saved = previous[row.id];
    if (saved !== undefined) next[row.id] = saved;
    // 已采纳的要保留采纳时的归档文件位置。
    if (row.state === "applied" || saved === null || ![c.keep, c.merge, saved?.keep, saved?.merge]
      .some(p => p && (moves.has(p) || destinations.has(p)))) continue;
    const current = await locate(app, c, saved);
    next[row.id] = current && { ...current, keep: moves.get(current.keep) ?? current.keep, merge: moves.get(current.merge) ?? current.merge };
  }
  if (stableJson(next) !== stableJson(previous)) await setKv(app.db, key(space), JSON.stringify(next));
}

export async function currentArchivePair(app: App, id: string, change: Merge) {
  const found = await locate(app, change, (await read(app, change.spaceId))[id]);
  return found && { ...change, keep: found.keep, merge: found.merge };
}

export async function archivedPair(app: App, id: string, c: Merge) {
  const original = (await read(app, c.spaceId))[id];
  if (original === undefined) return c;
  if (!original || original.original !== signature(c)) throw invalid();
  const keep = await resolveSlug(app, c.spaceId, original.keep);
  if (!keep || await resolveSlug(app, c.spaceId, original.merge) !== keep ||
    !await one(app.db, "select 1 from pages where space_id=? and slug=? and created_at=? and visibility='space'",
      c.spaceId, keep, original.keepCreatedAt)) throw invalid();
  return { ...c, keep, merge: original.merge };
}
