import type { App } from "../../core/app.ts";
import { all, one, dbTurnAtFirstQuery } from "../../core/db.ts";
import { mark } from "../../kernel/base/diagnostics/loop-monitor.ts";
import { effectiveLevel, LEVELS, NOTE_ACTIVE_SQL, nodeLevels, scheduleNodeLevels, scheduleNodeLevelsLater, sourceRow, type Level } from "./intake/attention.ts";
import { type NodeKind, type CatalogNode, type CatalogRow, type Catalog, ROOT, type WikiRow, type WikiData, ROW_SQL, toRow, isWikiUri, nodeOrder, type Chat, type Ctx, addToChat, tokensOf, placeRow, branchOf, chatsOf } from "./catalog/placement.ts";
import { addLeaves, addUncaptured, patchCatalog, patchNeedsWiki, sourcesUnder } from "./catalog/patch.ts";

export { type NodeKind, type CatalogNode, type CatalogRow, type Catalog, ROOT, ROW_SQL } from "./catalog/placement.ts";
export { sourcesUnder, chainOf, nodePath } from "./catalog/patch.ts";

const caches = new WeakMap<App, Map<string, Catalog>>();
const listening = new WeakSet<App>();
/**
 * Changes nobody announced: a cached tree is compared with its space this often (how many sources, the latest
 * change), and built again whatever that says after an hour. Built every ten minutes, most trees came out the same.
 */
const CATALOG_CHECK_MS = 10 * 60_000, CATALOG_TTL_MS = 60 * 60_000;

// ---- counts for diag ----------------------------------------------------------------------------

const stats = {
  builds: 0, buildMs: 0, buildMaxMs: 0,
  /** Source changes applied to a cached tree in place: `same` changed nothing the tree shows. */
  patched: 0, same: 0,
  /** Source changes a cached tree could not take in place: the tree was dropped, by why. */
  dropped: {} as Record<string, number>,
  /** Whole trees dropped otherwise (a space or the knowledge-base tree changed, a folder level set). */
  cleared: 0,
  /** What dropped whole trees (`cleared`), and the last few drops with the space they hit ("*": all). */
  clearedBy: {} as Record<string, number>,
  recentClears: [] as { at: string; why: string; space: string }[],
  /** Cached trees compared with the database and kept. */
  checked: 0,
  /** Why a tree was built whole: none cached, the cached one was too old, or its space had changed. */
  buildsBy: {} as Record<string, number>,
  /** The whole `wiki_nodes` table read, and only the nodes written since. */
  wikiReads: 0, wikiPatched: 0,
};
/** For diag (core/peer-exec.ts): how often trees were built whole and how often a change was patched in. */
export function catalogStats() {
  return { ...stats, dropped: { ...stats.dropped }, clearedBy: { ...stats.clearedBy }, recentClears: [...stats.recentClears], buildsBy: { ...stats.buildsBy }, buildAvgMs: stats.builds ? Math.round(stats.buildMs / stats.builds) : 0 };
}
const drop = (why: string) => void (stats.dropped[why] = (stats.dropped[why] ?? 0) + 1);
const cleared = (why: string, space = "*") => {
  stats.cleared++;
  stats.clearedBy[why] = (stats.clearedBy[why] ?? 0) + 1;
  stats.recentClears.push({ at: new Date().toISOString(), why, space });
  if (stats.recentClears.length > 30) stats.recentClears.shift();
};

const wikiCaches = new WeakMap<App, WikiData>();

/** What was written while trees were being read: a tree it may be missing from is for this one look only. */
type Meanwhile = { all: boolean; spaces: Set<string>; sources: Set<string>; keys: Set<string>; wiki: boolean };
const reading = new WeakMap<App, Set<Meanwhile>>();
const told = (app: App, note: (m: Meanwhile) => void) => { for (const m of reading.get(app) ?? []) note(m); };
async function watching<T>(app: App, read: () => Promise<T>): Promise<[T, Meanwhile]> {
  const m: Meanwhile = { all: false, spaces: new Set(), sources: new Set(), keys: new Set(), wiki: false };
  const list = reading.get(app) ?? new Set();
  reading.set(app, list.add(m));
  try { return [await read(), m]; } finally { list.delete(m); }
}

/**
 * `wiki_nodes` / `wiki_spaces` were written: the next tree reads them again. Every space's tree reads the
 * whole table (tens of thousands of nodes after a crawl), and trees are built one space after another.
 */
export function wikiNodesChanged(app: App) {
  told(app, (m) => { m.wiki = true; });
  wikiCaches.delete(app);
}

async function wikiData(app: App): Promise<WikiData> {
  const hit = wikiCaches.get(app);
  if (hit && Date.now() - hit.at < CATALOG_CHECK_MS) return hit;
  stats.wikiReads++;
  // Both tree builders visit uncaptured siblings in insertion order, including after a title update.
  const at = Date.now();
  const [data, meanwhile] = await watching(app, async () => withNames(app, new Map((await all<WikiRow>(app.db, `${WIKI_ROW} order by rowid`)).map((r) => [r.token, r])), at));
  if (!meanwhile.wiki) wikiCaches.set(app, data);
  return data;
}

const WIKI_ROW = "select token, wiki_space_id, parent_token, title, obj_type, node_type, has_child, error from wiki_nodes";

/** These nodes were written: only they are read again (the whole table takes a fifth of a second, and a crawl writes some every second). */
async function wikiNodesWritten(app: App, tokens: string[]) {
  told(app, (m) => { m.wiki = true; });
  const hit = wikiCaches.get(app);
  if (!hit) return;
  // One already there keeps its place in the map, a new one goes last: the order of the table.
  const rows = tokens.length ? await all<WikiRow>(app.db, `${WIKI_ROW} where token in (select value from json_each(?)) order by rowid`, JSON.stringify([...new Set(tokens)])) : [];
  for (const r of rows) hit.wiki.set(r.token, r);
  stats.wikiPatched++;
  const data = await withNames(app, hit.wiki, hit.at);
  if (wikiCaches.get(app) === hit) wikiCaches.set(app, data);
}

async function withNames(app: App, wiki: Map<string, WikiRow>, at: number): Promise<WikiData> {
  const wikiNames = new Map((await all<{ id: string; name: string }>(app.db, "select id, name from wiki_spaces")).map((r) => [r.id, r.name]));
  // A knowledge base the owner is not a member of: Feishu gives neither its name nor the folders above
  // the shared pages (131006). It is titled by the top-most page known in it until the owner names it.
  const topPage = new Map<string, { title: string; depth: number }>();
  for (const n of wiki.values()) {
    if (!n.wiki_space_id || wikiNames.get(n.wiki_space_id) || !n.title) continue;
    let depth = 0;
    for (let p = n.parent_token; p && wiki.has(p) && depth < 64; p = wiki.get(p)!.parent_token) depth++;
    const best = topPage.get(n.wiki_space_id);
    if (!best || depth < best.depth || (depth === best.depth && n.title < best.title)) topPage.set(n.wiki_space_id, { title: n.title, depth });
  }
  return { wiki, wikiNames, topPage, at };
}

// ---- invalidation -------------------------------------------------------------------------------

/**
 * A change in the trees. Without `sourceId`, the cached trees go (all spaces, or one) and sources that
 * moved get their folder level again. With `sourceId`, see `catalogSourceChanged`.
 */
export async function catalogChanged(app: App, spaceId?: string, sourceId?: string, why = "其他") {
  if (sourceId && await catalogSourceChanged(app, sourceId)) return;
  // An id that is no source, with its space, is a folder whose level changed (attention.ts setNodeLevel and
  // the reviews of one): the level was passed down over this very tree, which shows nothing else of it.
  // Dropping it cost a build, and a whole pass to give the levels just given.
  if (spaceId && sourceId) return;
  cleared(why, spaceId);
  told(app, (m) => { if (spaceId) m.spaces.add(spaceId); else m.all = true; });
  const c = caches.get(app);
  if (spaceId) c?.delete(spaceId);
  else c?.clear();
  if (!sourceId) wikiNodesChanged(app);
  await scheduleNodeLevels(app, spaceId, sourceId);
}

/**
 * One source changed (sources/store.ts and the like; also a write that goes around them, which must say
 * so here): the cached trees take it in place (`patchCatalog`), or are dropped when they cannot. Only a
 * source whose place changed gets its folder level again; the whole space when its tree was dropped.
 * False when `sourceId` is no source this side knows of.
 */
export async function catalogSourceChanged(app: App, sourceId: string, opts: { gone?: boolean } = {}) {
  const c = caches.get(app);
  // `gone`: deleted from the table (sources/store.ts purgeSource), nothing to read.
  if (opts.gone) told(app, (m) => m.sources.add(sourceId));
  if (opts.gone && ![...(c?.values() ?? [])].some((cat) => cat.rows.has(sourceId))) return true;
  const row = opts.gone ? null : await sourceRow(app, sourceId);
  if (!row && ![...(c?.values() ?? [])].some((cat) => cat.rows.has(sourceId))) return false;
  const live = row && !row.deleted_at ? row : null;
  told(app, (m) => { m.sources.add(sourceId); if (live) m.spaces.add(live.space_id); });
  // Without a tree patched in place, other sources may have moved with this one (a chat's type):
  // the space is passed over whole, as before.
  let patched = false;
  const failed: string[] = [];
  for (const [space, cat] of c ?? []) {
    if (space !== live?.space_id && !cat.rows.has(sourceId)) continue;
    if (Date.now() - cat.builtAt >= CATALOG_TTL_MS) {
      c!.delete(space);
      continue;
    }
    const now = space === live?.space_id ? toRow(live) : null;
    const wiki = patchNeedsWiki(cat, sourceId, now) ? await wikiData(app) : null;
    const done = patchCatalog(cat, sourceId, now, () => wiki!);
    if (done === "same" || "others" in done) {
      stats[done === "same" ? "same" : "patched"]++;
      if (space === live?.space_id) patched = true;
      // A second copy of a page that now comes first (or no longer does) moved with it.
      if (done !== "same") for (const other of done.others) await scheduleNodeLevels(app, space, other, { moved: true });
    } else {
      drop(done.why);
      c!.delete(space);
      failed.push(space);
    }
  }
  if (row) await scheduleNodeLevels(app, row.space_id, sourceId, { row, whole: !patched });
  // A space it left (moved, deleted, purged) that could not take it in place either.
  for (const s of failed) if (s !== live?.space_id) await scheduleNodeLevels(app, s);
  return true;
}
/** A space changed (settings, parent, its code index, gone): its tree goes and its folder levels are made sure of. */
async function catalogSpaceChanged(app: App, spaceId: string) {
  told(app, (m) => m.spaces.add(spaceId));
  if (caches.get(app)?.delete(spaceId)) cleared(`空间变了（${spaceId}）`, spaceId);
  await scheduleNodeLevels(app, spaceId);
}

/**
 * What the trees show changed without moving any source that is there (a title; a node nobody has a
 * copy of seen for the first time): the cached trees go, and folder levels are only made sure of later.
 * `touched`: see `catalogWikiChanged`; without it every tree goes.
 */
export async function catalogRenamed(app: App, opts: { added?: boolean; touched?: WikiTouched } = {}) {
  if (opts.touched) return void await catalogWikiChanged(app, opts.touched, { added: opts.added });
  cleared("知识库节点");
  told(app, (m) => { m.all = true; });
  wikiNodesChanged(app);
  caches.get(app)?.clear();
  if (opts.added) scheduleNodeLevelsLater(app);
}

/**
 * Knowledge-base nodes that were written (lark-wiki.ts recordWikiNodes): `tokens` the nodes, `near` the
 * nodes they hang under now or did before and the nodes that hang under them, `spaces` the knowledge
 * bases they are in now or were in. `shift`: nodes whose copies and what is under them moved without
 * the node moving (seen for the first time, so a copy leaves 位置还没读取; a folder that could not be
 * read, or now can, so what is under it leaves or joins 无权限或未读取的上级).
 */
export type WikiTouched = { tokens: string[]; near: string[]; spaces: string[]; shift?: string[] };
/**
 * Knowledge-base nodes changed. A tree shows a node only as `wn:<token>` (a page's own node, a folder
 * above one, or a node nobody captured hanging under one of those or under its knowledge base), and a
 * knowledge base's title comes from its nodes: so only a tree holding one of the nodes, a node next to
 * them, or one of their knowledge bases can change. Those trees go; the others are kept as they are.
 * Folder levels: `moved` (sources under the nodes moved): the spaces whose trees went, and those with
 * no tree at hand, are passed over again now. Otherwise the sources under `shift` in the trees that went
 * are passed over, and spaces with no tree at hand later (`scheduleNodeLevelsLater`).
 */
export async function catalogWikiChanged(app: App, touched: WikiTouched, opts: { moved?: boolean; added?: boolean; leaves?: boolean; what?: string } = {}) {
  await wikiNodesWritten(app, touched.tokens);
  const keys = new Set([...touched.tokens, ...touched.near].map((t) => `wn:${t}`));
  for (const ws of touched.spaces) keys.add(`wiki:${ws}`);
  told(app, (m) => { for (const k of keys) m.keys.add(k); });
  const kept = new Set<string>();
  const moves: [string, CatalogRow][] = [];
  const c = caches.get(app);
  for (const [space, cat] of c ?? []) {
    const fresh = Date.now() - cat.builtAt < CATALOG_TTL_MS;
    const hit = [...keys].find((k) => cat.nodes.has(k));
    if (fresh && !hit) {
      kept.add(space);
      continue;
    }
    // A crawl finds pages nobody has a copy of, one call at a time: their knowledge base's folder is built again.
    if (fresh && opts.leaves) {
      const done = addLeaves(cat, await wikiData(app), touched.tokens);
      if (done === true) {
        stats.patched++;
        kept.add(space);
        continue;
      }
      drop(done);
    }
    c!.delete(space);
    // A tree past its time is built again when next asked for anyway: nothing to count or pass over.
    if (!fresh) continue;
    // For diag: what changed, and what of it this tree shows (a node or the knowledge base itself).
    if (!opts.leaves) cleared(`${opts.moved ? "知识库节点移动" : "知识库节点"}${opts.what ? `：${opts.what}` : ""}，树里有${hit!.startsWith("wiki:") ? "所在知识库" : touched.tokens.includes(hit!.slice(3)) ? "这个节点" : "相邻节点"}`, space);
    if (opts.moved) continue;
    // Known exactly from the tree that went: the others in it stay where they are.
    kept.add(space);
    for (const t of touched.shift ?? []) if (cat.nodes.has(`wn:${t}`)) for (const id of sourcesUnder(cat, `wn:${t}`)) moves.push([space, cat.rows.get(id)!]);
  }
  if (opts.moved) return void await scheduleNodeLevels(app, undefined, undefined, { except: kept });
  for (const [space, row] of moves) await scheduleNodeLevels(app, space, row.id, { row: { ...row, space_id: space, deleted_at: null }, moved: true });
  if (opts.added || touched.shift?.length) scheduleNodeLevelsLater(app, kept);
}

/** Follow source changes (once per app): cached trees take the change or are dropped, folder levels reach new sources. */
export function watchCatalog(app: App) {
  if (listening.has(app)) return;
  listening.add(app);
  app.events.on("event", (e) => dbTurnAtFirstQuery(async () => {
    // A space's own settings, parent or code index: only its own tree shows them.
    if (e.type === "changed" && e.entity === "space") await catalogSpaceChanged(app, e.id);
    else if (e.type === "changed" && e.entity === "source") await catalogChanged(app, e.spaceId, typeof e.id === "string" ? e.id : undefined, "材料事件里不是已知材料");
  }));
}

/** The tree of a space, built on first use and cached; source changes are patched in (`catalogChanged`). */
export async function catalog(app: App, spaceId: string): Promise<Catalog> {
  let cache = caches.get(app);
  if (!cache) caches.set(app, (cache = new Map()));
  watchCatalog(app);
  const hit = cache.get(spaceId), at = Date.now();
  const young = !!hit && at - hit.builtAt < CATALOG_TTL_MS;
  if (young && (at - hit.checkedAt < CATALOG_CHECK_MS || await sameSources(app, hit))) return hit;
  const by = !hit ? "没有缓存" : young ? "和材料对不上" : "缓存过期";
  stats.buildsBy[by] = (stats.buildsBy[by] ?? 0) + 1;
  const [built, m] = await watching(app, () => buildCatalog(app, spaceId));
  const missed = m.all || m.spaces.has(spaceId) || [...m.sources].some((id) => built.rows.has(id)) || [...m.keys].some((k) => built.nodes.has(k));
  if (!missed) cache.set(spaceId, built);
  return built;
}

/**
 * The tree holds as many sources as its space, up to the same latest change. Two subqueries on purpose: asked for in
 * one, SQLite takes the index without `updated_at` and reads every source's row (17 s for 45,000, against 25 ms).
 */
async function sameSources(app: App, cat: Catalog) {
  const now = (await one<{ n: number; last: string | null }>(app.db, `select (select count(*) from sources where space_id = ? and deleted_at is null) n,
    (select updated_at from sources where space_id = ? and deleted_at is null order by updated_at desc limit 1) last`, cat.spaceId, cat.spaceId))!;
  let last: string | null = null;
  for (const r of cat.rows.values()) if (last === null || r.updated_at > last) last = r.updated_at;
  if (now.n !== cat.rows.size || now.last !== last) return false;
  cat.checkedAt = Date.now();
  stats.checked++;
  return true;
}

export async function buildCatalog(app: App, spaceId: string): Promise<Catalog> {
  mark("目录树：整棵重建");
  const t0 = performance.now();
  const cat = await build(app, spaceId);
  const ms = performance.now() - t0;
  stats.builds++;
  stats.buildMs += ms;
  stats.buildMaxMs = Math.max(stats.buildMaxMs, Math.round(ms));
  return cat;
}

async function build(app: App, spaceId: string): Promise<Catalog> {
  // `rowOrder`, with the address test done once per source rather than once per comparison.
  const rows = (await all<CatalogRow>(app.db, `${ROW_SQL} where space_id = ? and deleted_at is null`, spaceId))
    .map((r) => ({ r, wiki: isWikiUri(r.uri) }))
    .sort((a, b) => (a.wiki !== b.wiki ? (a.wiki ? -1 : 1) : a.r.uri < b.r.uri ? -1 : a.r.uri > b.r.uri ? 1 : a.r.id < b.r.id ? -1 : a.r.id > b.r.id ? 1 : 0))
    .map((x) => x.r);
  // The nodes are read before the tree is put together (only when a page needs them).
  const w = rows.some((r) => branchOf(r) === "wiki") ? await wikiData(app) : undefined;
  const cat: Catalog = { spaceId, nodes: new Map(), children: new Map(), nodeOf: new Map(), rows: new Map(rows.map((r) => [r.id, r])), builtAt: Date.now(), checkedAt: Date.now() };
  const add = (n: Omit<CatalogNode, "sort"> & { sort?: string }) => {
    const have = cat.nodes.get(n.key);
    if (have) {
      // A placeholder first seen as someone's ancestor gets its real place and title later.
      if (n.sourceId && !have.sourceId) Object.assign(have, { sourceId: n.sourceId, title: n.title || have.title, uncaptured: false });
      return have;
    }
    const node: CatalogNode = { ...n, sort: n.sort ?? n.title };
    cat.nodes.set(n.key, node);
    const list = cat.children.get(n.parent);
    if (list) list.push(n.key);
    else cat.children.set(n.parent, [n.key]);
    return node;
  };

  const chats = new Map<string, Chat>();
  for (const r of rows) addToChat(chats, r);
  // Feishu docs by link token (parent links), and the host of each knowledge base (to capture greyed nodes).
  const byToken = new Map<string, CatalogRow>();
  for (const r of rows) for (const t of tokensOf(r)) byToken.set(t, r);
  const ctx: Ctx = { wiki: () => w!, chats, from: (t) => byToken.get(t) };
  const origins = new Map<string, string>();

  for (const r of rows) {
    const p = placeRow(r, ctx);
    if (p.origin && !origins.has(p.origin[0])) origins.set(p.origin[0], p.origin[1]);
    let parent = ROOT;
    for (const part of p.parts) {
      add({ ...part, parent });
      parent = part.key;
    }
    const own = p.wiki === "own" ? cat.nodes.get(p.leaf.key) : undefined;
    // The same node captured twice (a /docx/ and a /wiki/ copy): the second is a plain leaf beside it.
    if (own?.sourceId) add({ key: `src:${r.id}`, title: r.title, kind: "source", sourceId: r.id, parent: own.key });
    else add({ ...p.leaf, parent });
  }
  for (const n of cat.nodes.values()) if (n.sourceId) cat.nodeOf.set(n.sourceId, n.key);

  // Only placing a wiki page can create a parent for an uncaptured node.
  if (w) addUncaptured(cat, w, cat.nodes.keys(), ws => origins.get(ws), add);
  for (const list of cat.children.values()) list.sort((a, b) => nodeOrder(cat.nodes.get(a)!, cat.nodes.get(b)!));
  chatsOf.set(cat, chats);
  return cat;
}

// ---- one level of the tree, with counts --------------------------------------------------------

/**
 * `fold` is how the web tree is read (agents get the plain tree):
 * - ignored sources are left out and counted in `ignored`, unless a level or a keyword is asked for,
 *   so what the owner put aside does not sit between what is still read;
 * - knowledge bases showing one captured page and nothing beside it are gathered under `LOOSE`,
 *   each as that page, instead of a top-level folder per page.
 */
export type TreeFilter = { omittedSources?: Set<string>; hiddenSources?: Set<string>; kind?: string; level?: string; q?: string; fold?: boolean };
/** The folder of pages that are alone in their knowledge base (only in a folded tree; not a catalog node). */
export const LOOSE = "~loose";
const LOOSE_TITLE = "零散的知识库文档";
/** Fewer knowledge bases with a single page than this stay where they are. */
const LOOSE_MIN = 3;
export type TreeEntry = {
  key: string;
  title: string;
  kind: NodeKind | "loose";
  sourceId?: string;
  sourceKind?: string;
  /** Sources at or below this node (after the filter). */
  count: number;
  /** Of those, how many have each effective level. */
  levels: Record<Level, number>;
  /** Annotations on sources below. */
  notes: number;
  hasChildren: boolean;
  /** The level set on this node itself (folder level), or the source's own level for a source. */
  level?: { level: Level; by: string | null; status?: string; inherited?: boolean };
  uncaptured?: boolean;
  url?: string;
  updatedAt?: string;
  unnamed?: boolean;
  /** A knowledge-base directory filed under a space of its own (sources/kb-home.ts). */
  home?: string;
  /** Under `LOOSE`: the knowledge base the page is in, when Feishu gives its name. */
  from?: string;
};

const emptyLevels = (): Record<Level, number> => ({ focus: 0, normal: 0, reference: 0, ignore: 0 });

/** The children of a node (ROOT for the top), with counts under the filter; nodes with nothing left are dropped while filtering. */
export async function treeChildren(app: App, spaceId: string, key: string, f: TreeFilter = {}) {
  const cat = await catalog(app, spaceId);
  if (key !== ROOT && !cat.nodes.has(key) && !(key === LOOSE && f.fold)) return { path: [], nodes: [] as TreeEntry[], total: 0 };
  const q = f.q?.toLowerCase();
  // Ignored sources kept apart: they do not count, and a folder with nothing else is not shown.
  const aside = !!f.fold && !f.level && !q;
  const filtering = !!(f.kind || f.level || q || f.hiddenSources?.size);
  const notes = new Map((await all<{ source_id: string; n: number }>(app.db, `select n.source_id, count(*) n from source_notes n join sources s on s.id = n.source_id
    where s.space_id = ? and s.deleted_at is null and ${NOTE_ACTIVE_SQL("n")} group by 1`, spaceId)).map((r) => [r.source_id, r.n]));
  const stats = new Map<string, { count: number; levels: Record<Level, number>; notes: number }>();
  const emptied = new Set<string>();
  const counted = new Set<string>();
  let ignored = 0;
  for (const r of cat.rows.values()) {
    if (f.hiddenSources?.has(r.id)) continue;
    const eff = effectiveLevel(r).level;
    if (f.kind && r.kind !== f.kind) continue;
    // 浏览时已在 Wiki 显示的条目不计入任何一档。只去掉因此变空的目录，保留别处未采集的节点。
    const omitted = f.omittedSources?.has(r.id);
    if (omitted || aside && eff === "ignore") {
      if (!omitted) ignored++;
      for (let k = cat.nodeOf.get(r.id); k; k = cat.nodes.get(k)?.parent) emptied.add(k);
      continue;
    }
    if (f.level && eff !== f.level) continue;
    if (q && !r.title.toLowerCase().includes(q) && !r.uri.toLowerCase().includes(q)) continue;
    const n = notes.get(r.id) ?? 0;
    counted.add(r.id);
    for (let k: string | undefined = cat.nodeOf.get(r.id); k !== undefined; k = k === ROOT ? undefined : (cat.nodes.get(k)?.parent ?? ROOT)) {
      let s = stats.get(k);
      if (!s) stats.set(k, (s = { count: 0, levels: emptyLevels(), notes: 0 }));
      s.count++;
      s.levels[eff]++;
      s.notes += n;
    }
  }
  const total = (stats.get(ROOT)?.count ?? 0) + ignored;
  const levels = new Map((await nodeLevels(app, spaceId, { all: true })).map((l) => [l.key, l]));
  const visible = (k: string) => (filtering ? (stats.get(k)?.count ?? 0) > 0 : !emptied.has(k) || (stats.get(k)?.count ?? 0) > 0);
  const homes = new Map((await all<{ token: string; space_id: string }>(app.db, "select token, space_id from wiki_node_homes")).map((h) => [`wn:${h.token}`, h.space_id]));
  if ((f.hiddenSources?.size || emptied.has(key) && f.omittedSources?.size) && key !== LOOSE && !visible(key)) return { path: [], nodes: [], total: 0 };
  const entry = (k: string): TreeEntry => {
    const n = cat.nodes.get(k)!;
    const s = stats.get(k) ?? { count: 0, levels: emptyLevels(), notes: 0 };
    const row = n.sourceId ? cat.rows.get(n.sourceId) : undefined;
    const set = levels.get(k);
    const own = row ? effectiveLevel(row) : undefined;
    return {
      key: k,
      title: n.title,
      kind: n.kind,
      ...(n.sourceId ? { sourceId: n.sourceId, sourceKind: row?.kind, updatedAt: row?.updated_at } : {}),
      count: s.count,
      levels: s.levels,
      notes: s.notes,
      hasChildren: (cat.children.get(k) ?? []).some(visible),
      ...(set ? { level: { level: set.level, by: set.by, status: set.status } } : own && own.level !== "normal" ? { level: { level: own.level, by: own.by, inherited: own.inherited } } : {}),
      ...(n.uncaptured ? { uncaptured: true } : {}),
      ...(n.url ? { url: n.url } : {}),
      ...(n.unnamed ? { unnamed: true } : {}),
      ...(homes.has(k) ? { home: homes.get(k) } : {}),
    };
  };
  // A knowledge base that shows one page and nothing beside it: the key of that page's node. A level or
  // a space set on the way down keeps the folder, so it can still be changed there.
  const lonePage = (wikiKey: string) => {
    if (stats.get(wikiKey)?.count !== 1) return null;
    for (let k = wikiKey, depth = 0; depth < 64; depth++) {
      if (levels.has(k) || homes.has(k)) return null;
      if (counted.has(cat.nodes.get(k)?.sourceId ?? "")) return k;
      const kids = (cat.children.get(k) ?? []).filter(visible);
      if (kids.length !== 1) return null;
      k = kids[0];
    }
    return null;
  };
  const loose = new Map<string, string>();
  if (f.fold && !q && (key === ROOT || key === LOOSE)) {
    for (const k of cat.children.get(ROOT) ?? []) {
      const page = cat.nodes.get(k)!.kind === "wiki-space" && visible(k) ? lonePage(k) : null;
      if (page) loose.set(k, page);
    }
    if (loose.size < LOOSE_MIN) loose.clear();
  }
  if (key === LOOSE) {
    const nodes = [...loose].map(([wikiKey, page]) => {
      const kb = cat.nodes.get(wikiKey)!;
      return { ...entry(page), ...(kb.unnamed ? {} : { from: kb.title }) };
    }).sort((a, b) => a.title.localeCompare(b.title, "zh"));
    return { path: [{ key: LOOSE, title: LOOSE_TITLE }], nodes, total, ...(aside ? { ignored } : {}) };
  }
  const nodes: TreeEntry[] = [];
  let looseAt = -1;
  for (const k of cat.children.get(key) ?? []) {
    if (!visible(k)) continue;
    if (loose.has(k)) {
      if (looseAt < 0) looseAt = nodes.length;
      continue;
    }
    nodes.push(entry(k));
    if (loose.size && cat.nodes.get(k)!.kind === "wiki-space") looseAt = nodes.length;
  }
  if (loose.size) {
    const sum = { count: 0, levels: emptyLevels(), notes: 0 };
    for (const k of loose.keys()) {
      const s = stats.get(k)!;
      sum.count += s.count;
      sum.notes += s.notes;
      for (const l of LEVELS) sum.levels[l] += s.levels[l];
    }
    nodes.splice(looseAt, 0, { key: LOOSE, title: LOOSE_TITLE, kind: "loose", ...sum, hasChildren: true });
  }
  const path: { key: string; title: string }[] = [];
  for (let k: string | undefined = key; k; k = cat.nodes.get(k)?.parent) path.unshift({ key: k, title: cat.nodes.get(k)!.title });
  return { path, nodes, total, ...(aside ? { ignored } : {}) };
}
