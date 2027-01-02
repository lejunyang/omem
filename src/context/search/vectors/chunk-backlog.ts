import type { App } from "../../../core/app.ts";
import { all, dbBackend, one } from "../../../core/db.ts";
import type { Refused } from "./encode-refused.ts";

export type PendingChunk = { id: number; space_id: string; title: string; path: string; text: string };

/** 每这么多段里有一段留给这个空间最旧的。 */
const SHARE = 8;
/** 轮到哪个空间了，每个空间取过几段。 */
const turns = new WeakMap<App, { last: string; taken: Map<string, number> }>();

/** `after` 之后第一个还有积压的空间。评审和交办的工作区（`wt-…`）不算向量，见 embeddings.ts `embedPending`。 */
async function spaceAfter(app: App, after: string, spaces?: readonly string[]) {
  const only = spaces ? ` and s.id in (${spaces.map(() => "?").join(",") || "null"})` : "";
  return (await one<{ id: string }>(app.db, `select s.id from spaces s where s.id > ? and s.id not like 'wt-%'${only}
    and exists (select 1 from chunks c indexed by chunks_unembedded where c.embedding is null and c.space_id = s.id) order by s.id limit 1`, after, ...(spaces ?? [])))?.id;
}

// 空间写成一段范围、按两列排，才会沿 (space_id, id) 的索引走。写成等值时 PostgreSQL 倒着扫主键，
// 积压在前面的空间要先扫过后来写进别的空间的几十万行。MySQL 只能写成等值：8.0.35 起，两头相等的一段
// 倒着读出来是正着的（Bug #119198，8.4.11 和 9.7.2 才修好）。只取编号，被退的积多了也翻得过去。
const inSpace = (app: App) => dbBackend(app.db) === "mysql" ? "space_id = ?1" : "space_id >= ?1 and space_id <= ?1";
const newest = async (app: App, space: string, n: number) => (await all<{ id: number }>(app.db,
  `select id from chunks indexed by chunks_unembedded where embedding is null and ${inSpace(app)} order by space_id desc, id desc limit ?2`, space, n)).map((r) => r.id);
const oldest = async (app: App, space: string, before: number, n: number) => (await all<{ id: number }>(app.db,
  `select id from chunks indexed by chunks_unembedded where embedding is null and ${inSpace(app)} and id < ?2 order by space_id, id limit ?3`, space, before, n)).map((r) => r.id);

/**
 * 下一批没有向量的片段：有积压的空间一个一个轮，一个不够就接着取下一个；同一空间里新写的先，留一小份给最旧的。
 * 被退的按编号记。SQLite 会把删掉的最大编号再发一次，顶上来的那一段要等到原来那条该再试的时候。
 */
export async function nextChunks(app: App, limit: number, refused: Refused, spaces?: readonly string[]): Promise<PendingChunk[]> {
  let at = turns.get(app);
  if (!at) turns.set(app, (at = { last: "", taken: new Map() }));
  const ids: number[] = [], seen = new Set<string>();
  while (ids.length < limit) {
    const space: string | undefined = await spaceAfter(app, at.last, spaces) ?? await spaceAfter(app, "", spaces);
    if (!space || seen.has(space)) break;
    seen.add(space);
    at.last = space;
    const want = limit - ids.length, before = at.taken.get(space) ?? 0, old = Math.floor((before + want) / SHARE) - Math.floor(before / SHARE);
    at.taken.set(space, before + want);
    const part = want - old + refused.size, fresh = await newest(app, space, part), whole = fresh.length < part;
    const aged = whole || !old ? [] : await oldest(app, space, fresh.at(-1) ?? Number.MAX_SAFE_INTEGER, old + refused.size);
    const again = ids.length ? undefined : refused.due([...fresh, ...aged], String);
    if (again !== undefined) { ids.push(again); break; }
    ids.push(...refused.fresh(fresh, String).slice(0, whole ? want : want - old), ...refused.fresh(aged, String).slice(0, old));
  }
  return ids.length ? all<PendingChunk>(app.db, `select id, space_id, title, path, text from chunks where id in (${ids.map(() => "?").join(",")})`, ...ids) : [];
}
