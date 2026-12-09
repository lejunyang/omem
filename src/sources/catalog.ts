import type { App } from "../core/app.ts";
import { all } from "../core/db.ts";
import { syncSpan } from "../core/loop-monitor.ts";
import { effectiveLevel, LEVELS, NOTE_ACTIVE_SQL, nodeLevels, scheduleNodeLevels, scheduleNodeLevelsLater, sourceRow, type Level } from "./attention.ts";

/**
 * Where each original sits: a chain of nodes per kind, so every space can be browsed as a tree and
 * levels can be set on a whole folder (sources/attention.ts). Node keys are stable, titles may change.
 *
 * | kind                         | chain                                                              |
 * |------------------------------|--------------------------------------------------------------------|
 * | code, files with a path      | `dir:<a>` → `dir:<a/b>` → the file                                  |
 * | Feishu knowledge-base docs   | `wiki:<space>` → `wn:<node>` … → `wn:<this doc>` (a doc is a node)  |
 * | Feishu docs outside one      | `lark-drive` → `from:<doc that linked it>` or `lark-drive:direct`  |
 * | chats                        | `chat:<type>` → `chat:<chatId>` → each month; images under `chat:<chatId>:images` |
 * | web pages                    | `site:<host>` → `site:<host>/<first path segment>`                 |
 * | meetings, calendar, minutes  | `kind:<kind>` → year → month                                       |
 * | work files in a folder       | `kind:work` → `work-dir:<a>` → `work-dir:<a/b>` → the file (folders before months) |
 * | 「关注」's work files          | `work-dir:关注` (top level) → `work-dir:关注/<one>` → the file       |
 * | notes, other work files, the rest | `kind:<kind>` → month                                         |
 *
 * Knowledge-base nodes come from `wiki_nodes` (lark-wiki.ts `recordWikiNodes`), including nodes nobody
 * captured: they show greyed out and can be captured on click. The tree of a space is built in
 * memory from one query and cached; a source that changes is patched into the cached tree
 * (`patchCatalog`), and only what cannot be patched exactly makes the tree be built again.
 */

export type NodeKind = "group" | "dir" | "wiki-space" | "wiki-node" | "chat-type" | "chat" | "images" | "site" | "period" | "source";
export type CatalogNode = {
  key: string;
  title: string;
  kind: NodeKind;
  parent: string;
  sourceId?: string;
  /** A knowledge-base node with no copy in this space (shown greyed out). */
  uncaptured?: boolean;
  /** Feishu link to capture an uncaptured node, or to open it. */
  url?: string;
  /** A knowledge base whose name Feishu does not give (the owner is not a member): titled by a page in it. */
  unnamed?: boolean;
  /** Sort key within the parent (ascending). */
  sort: string;
};
export type CatalogRow = {
  id: string;
  kind: string;
  uri: string;
  title: string;
  updated_at: string;
  captured_at: string;
  attention: string | null;
  attention_by: string | null;
  node_level: string | null;
  node_level_by: string | null;
  hash: string;
  chat_id: string | null;
  chat_kind: string | null;
  month: string | null;
  /** A chat put aside whole over several months (channels/lark-chat-roll.ts): its first month. */
  from_month?: string | null;
  wiki_node: string | null;
  wiki_space: string | null;
  parent_url: string | null;
  token: string | null;
  url: string | null;
  date: string | null;
};
export type Catalog = {
  spaceId: string;
  nodes: Map<string, CatalogNode>;
  children: Map<string, string[]>;
  /** Source id → its own node key. */
  nodeOf: Map<string, string>;
  rows: Map<string, CatalogRow>;
  builtAt: number;
};

export const ROOT = "";
const CHAT_TYPES: Record<string, string> = { group: "群聊", topic: "话题群", p2p: "单聊", bot: "机器人", other: "其他会话" };
const KIND_GROUPS: Record<string, string> = {
  note: "笔记", work: "工作文件", conversation: "对话", activity: "活动", event: "日程", meeting: "会议与妙记", image: "图片", web: "网页", doc: "文档", code: "代码", chat: "聊天",
};
const DOC_URL = /^https?:\/\/[^/]+\/(docx|wiki|docs)\/([A-Za-z0-9_-]+)/;
const hasScheme = (uri: string) => /^[a-z][a-z\d+.-]*:/i.test(uri) && !/^[a-z]:[\\/]/i.test(uri);
const MONTH = (d: string | null | undefined) => (d && /^\d{4}-\d{2}/.test(d) ? d.slice(0, 7) : "");
/** Sort descending by date: later months first. */
const desc = (s: string) => [...s].map((c) => String.fromCharCode(0xffff - c.charCodeAt(0))).join("");

const caches = new WeakMap<App, Map<string, Catalog>>();
const listening = new WeakSet<App>();
/** A cached tree is built again from the database at least this often (changes nobody announced). */
const CATALOG_TTL_MS = 10 * 60_000;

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
  /** Why a tree was built whole: none cached, or the cached one was too old. */
  buildsBy: {} as Record<string, number>,
  wikiReads: 0,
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

// ---- the knowledge-base tree, shared by every space ---------------------------------------------

type WikiRow = { token: string; wiki_space_id: string | null; parent_token: string | null; title: string; obj_type: string | null; node_type: string | null; has_child: number | null; error: string | null };
type WikiData = {
  wiki: Map<string, WikiRow>; wikiNames: Map<string, string>; topPage: Map<string, { title: string; depth: number }>; at: number;
  /** Nodes by the key of the node they hang under when nobody captured them, in the order of `wiki` (`wikiKids`). */
  kids?: Map<string, WikiKid[]>;
};
type WikiKid = { n: WikiRow; i: number };
const wikiCaches = new WeakMap<App, WikiData>();

/**
 * `wiki_nodes` / `wiki_spaces` were written: the next tree reads them again. Every space's tree reads the
 * whole table (tens of thousands of nodes after a crawl), and trees are built one space after another.
 */
export function wikiNodesChanged(app: App) {
  wikiCaches.delete(app);
}

function wikiData(app: App): WikiData {
  const hit = wikiCaches.get(app);
  if (hit && Date.now() - hit.at < CATALOG_TTL_MS) return hit;
  stats.wikiReads++;
  const wiki = new Map(all<WikiRow>(app.db, "select token, wiki_space_id, parent_token, title, obj_type, node_type, has_child, error from wiki_nodes").map((r) => [r.token, r]));
  const wikiNames = new Map(all<{ id: string; name: string }>(app.db, "select id, name from wiki_spaces").map((r) => [r.id, r.name]));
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
  const data = { wiki, wikiNames, topPage, at: Date.now() };
  wikiCaches.set(app, data);
  return data;
}
const spaceTitle = (w: WikiData, wsid: string) => {
  const t = w.topPage.get(wsid)?.title;
  return w.wikiNames.get(wsid) || (t ? `「${t.length > 30 ? t.slice(0, 29) + "…" : t}」所在的知识库` : "未加入的知识库");
};
const nodeTitle = (n: WikiRow) => n.title || (n.error ? "（无权限查看的目录）" : "（还没读到标题的目录）");
/** The key a node nobody captured hangs under (`build`, the last loop). */
const greyParent = (n: WikiRow) => (n.parent_token ? `wn:${n.parent_token}` : `wiki:${n.wiki_space_id}`);
function wikiKids(w: WikiData) {
  if (w.kids) return w.kids;
  const kids = new Map<string, WikiKid[]>();
  let i = 0;
  for (const n of w.wiki.values()) {
    const at = i++;
    if (!n.wiki_space_id) continue;
    const list = kids.get(greyParent(n));
    if (list) list.push({ n, i: at });
    else kids.set(greyParent(n), [{ n, i: at }]);
  }
  return (w.kids = kids);
}

// ---- invalidation -------------------------------------------------------------------------------

/**
 * A change in the trees. Without `sourceId`, the cached trees go (all spaces, or one) and sources that
 * moved get their folder level again. With `sourceId`, see `catalogSourceChanged`.
 */
export function catalogChanged(app: App, spaceId?: string, sourceId?: string, why = "其他") {
  if (sourceId && catalogSourceChanged(app, sourceId)) return;
  // An id that is no source, with its space, is a folder whose level changed (attention.ts setNodeLevel and
  // the reviews of one): the level was passed down over this very tree, which shows nothing else of it.
  // Dropping it cost a build, and a whole pass to give the levels just given.
  if (spaceId && sourceId) return;
  cleared(why, spaceId);
  const c = caches.get(app);
  if (spaceId) c?.delete(spaceId);
  else c?.clear();
  if (!sourceId) wikiNodesChanged(app);
  scheduleNodeLevels(app, spaceId, sourceId);
}

/**
 * One source changed (sources/store.ts and the like; also a write that goes around them, which must say
 * so here): the cached trees take it in place (`patchCatalog`), or are dropped when they cannot. Only a
 * source whose place changed gets its folder level again; the whole space when its tree was dropped.
 * False when `sourceId` is no source this side knows of.
 */
export function catalogSourceChanged(app: App, sourceId: string, opts: { gone?: boolean } = {}) {
  const c = caches.get(app);
  // `gone`: deleted from the table (sources/store.ts purgeSource), nothing to read.
  if (opts.gone && ![...(c?.values() ?? [])].some((cat) => cat.rows.has(sourceId))) return true;
  const row = opts.gone ? null : sourceRow(app, sourceId);
  if (!row && ![...(c?.values() ?? [])].some((cat) => cat.rows.has(sourceId))) return false;
  const live = row && !row.deleted_at ? row : null;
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
    const done = patchCatalog(cat, sourceId, space === live?.space_id ? toRow(live) : null, () => wikiData(app));
    if (done === "same" || "others" in done) {
      stats[done === "same" ? "same" : "patched"]++;
      if (space === live?.space_id) patched = true;
      // A second copy of a page that now comes first (or no longer does) moved with it.
      if (done !== "same") for (const other of done.others) scheduleNodeLevels(app, space, other, { moved: true });
    } else {
      drop(done.why);
      c!.delete(space);
      failed.push(space);
    }
  }
  if (row) scheduleNodeLevels(app, row.space_id, sourceId, { row, whole: !patched });
  // A space it left (moved, deleted, purged) that could not take it in place either.
  for (const s of failed) if (s !== live?.space_id) scheduleNodeLevels(app, s);
  return true;
}
/** A space changed (settings, parent, its code index, gone): its tree goes and its folder levels are made sure of. */
function catalogSpaceChanged(app: App, spaceId: string) {
  if (caches.get(app)?.delete(spaceId)) cleared(`空间变了（${spaceId}）`, spaceId);
  scheduleNodeLevels(app, spaceId);
}

/**
 * What the trees show changed without moving any source that is there (a title; a node nobody has a
 * copy of seen for the first time): the cached trees go, and folder levels are only made sure of later.
 * `touched`: see `catalogWikiChanged`; without it every tree goes.
 */
export function catalogRenamed(app: App, opts: { added?: boolean; touched?: WikiTouched } = {}) {
  if (opts.touched) return void catalogWikiChanged(app, opts.touched, { added: opts.added });
  cleared("知识库节点");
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
export function catalogWikiChanged(app: App, touched: WikiTouched, opts: { moved?: boolean; added?: boolean; leaves?: boolean; what?: string } = {}) {
  wikiNodesChanged(app);
  const keys = new Set([...touched.tokens, ...touched.near].map((t) => `wn:${t}`));
  for (const ws of touched.spaces) keys.add(`wiki:${ws}`);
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
      const done = addLeaves(cat, wikiData(app), touched.tokens);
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
  if (opts.moved) return void scheduleNodeLevels(app, undefined, undefined, { except: kept });
  for (const [space, row] of moves) scheduleNodeLevels(app, space, row.id, { row: { ...row, space_id: space, deleted_at: null }, moved: true });
  if (opts.added || touched.shift?.length) scheduleNodeLevelsLater(app, kept);
}

/**
 * Nodes seen for the first time that nothing hangs under and nobody has a copy of (`catalogWikiChanged`
 * with `leaves`): they show greyed under their parent, and an unnamed knowledge base may take its title
 * from one. Each knowledge base of theirs this tree shows is built again (`rebuildHead`); a node whose
 * parent is shown outside its knowledge base's folder, or a key the tree has already, is a reason to drop it.
 */
function addLeaves(cat: Catalog, w: WikiData, tokens: string[]): true | string {
  const heads = new Set<string>();
  for (const t of tokens) {
    const n = w.wiki.get(t);
    if (!n?.wiki_space_id || cat.nodes.has(`wn:${t}`)) return "知识库新节点";
    const head = `wiki:${n.wiki_space_id}`;
    const parent = greyParent(n);
    if (cat.nodes.has(head)) heads.add(head);
    if (!cat.nodes.has(parent)) continue;
    let k: string | undefined = parent;
    while (k && k !== head && k !== ROOT) k = cat.nodes.get(k)?.parent;
    if (k !== head) return "知识库互相挂靠";
  }
  for (const head of heads) {
    const done = rebuildHead(cat, head, w, "", null);
    if (typeof done === "string") return done;
    if (done.length) return "知识库新节点";
  }
  return true;
}

/** Follow source changes (once per app): cached trees take the change or are dropped, folder levels reach new sources. */
export function watchCatalog(app: App) {
  if (listening.has(app)) return;
  listening.add(app);
  app.events.on("event", (e) => {
    // A space's own settings, parent or code index: only its own tree shows them.
    if (e.type === "changed" && e.entity === "space") catalogSpaceChanged(app, e.id);
    else if (e.type === "changed" && e.entity === "source") catalogChanged(app, e.spaceId, typeof e.id === "string" ? e.id : undefined, "材料事件里不是已知材料");
  });
}

/** The tree of a space, built on first use and cached; source changes are patched in (`catalogChanged`). */
export function catalog(app: App, spaceId: string): Catalog {
  let cache = caches.get(app);
  if (!cache) caches.set(app, (cache = new Map()));
  watchCatalog(app);
  const hit = cache.get(spaceId);
  if (hit && Date.now() - hit.builtAt < CATALOG_TTL_MS) return hit;
  const by = hit ? "缓存过期" : "没有缓存";
  stats.buildsBy[by] = (stats.buildsBy[by] ?? 0) + 1;
  const built = buildCatalog(app, spaceId);
  cache.set(spaceId, built);
  return built;
}

export const ROW_SQL = `select id, kind, uri, title, updated_at, captured_at, attention, attention_by, node_level, node_level_by, hash,
  json_extract(meta, '$.chatId') chat_id, coalesce(nullif(json_extract(meta, '$.chatKind'), ''), json_extract(meta, '$.chatMode')) chat_kind,
  json_extract(meta, '$.month') month, json_extract(meta, '$.fromMonth') from_month, json_extract(meta, '$.wikiNodeToken') wiki_node, json_extract(meta, '$.wikiSpaceId') wiki_space,
  json_extract(meta, '$.parentUrl') parent_url, json_extract(meta, '$.token') token, json_extract(meta, '$.url') url,
  coalesce(json_extract(meta, '$.start'), json_extract(meta, '$.date')) date
  from sources`;

const ROW_KEYS = ["id", "kind", "uri", "title", "updated_at", "captured_at", "attention", "attention_by", "node_level", "node_level_by", "hash", "chat_id", "chat_kind", "month", "from_month", "wiki_node", "wiki_space", "parent_url", "token", "url", "date"] as const;
const toRow = (r: Record<string, unknown>) => Object.fromEntries(ROW_KEYS.map((k) => [k, r[k]])) as CatalogRow;

// ---- placing one source -------------------------------------------------------------------------

/**
 * The order sources are placed in: a /wiki/ copy first (so it is the node when a /docx/ copy of the same
 * doc exists), then by address. A node first made by an earlier source keeps that source's title, and
 * equal neighbours keep the order they were made in, so the order is fixed here, not left to the database.
 */
const isWikiUri = (uri: string) => /\/wiki\//i.test(uri);
const rowOrder = (a: CatalogRow, b: CatalogRow) => {
  const x = isWikiUri(a.uri), y = isWikiUri(b.uri);
  if (x !== y) return x ? -1 : 1;
  return a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};
const collator = new Intl.Collator("zh");
const nodeOrder = (x: CatalogNode, y: CatalogNode) => (x.sort < y.sort ? -1 : x.sort > y.sort ? 1 : collator.compare(x.title, y.title));

type Part = { key: string; title: string; kind: NodeKind; sort?: string; url?: string; unnamed?: boolean };
type Leaf = Part & { sourceId: string };
/**
 * Where one source goes: its chain of folders from the top, and its own node. `wiki`: the node of a
 * knowledge-base page (`own`: a second copy of a page already placed becomes a plain leaf beside it).
 */
type Placement = { parts: Part[]; leaf: Leaf; wiki?: "own" | "plain"; origin?: [string, string] };
type Chat = { type: string; title: string; latest: string };
type Ctx = { wiki: () => WikiData; chats: Map<string, Chat>; from: (token: string) => CatalogRow | undefined };

/** The knowledge-base page a source is a copy of (branch `wiki`). */
const wikiToken = (r: CatalogRow) => {
  const docUrl = DOC_URL.exec(r.url ?? r.uri);
  return r.wiki_node || (docUrl?.[1] === "wiki" ? docUrl[2] : "");
};
const wikiSpaceOf = (w: WikiData, r: CatalogRow, token: string) => w.wiki.get(token)?.wiki_space_id || r.wiki_space || "";
/** The top folder a knowledge-base page goes under: its knowledge base, or 位置还没读取 (kept per row and read of the nodes). */
const heads = new WeakMap<CatalogRow, { w: WikiData; head: string }>();
const wikiHead = (w: WikiData, r: CatalogRow) => {
  const hit = heads.get(r);
  if (hit?.w === w) return hit.head;
  const wsid = wikiSpaceOf(w, r, wikiToken(r));
  const head = wsid ? `wiki:${wsid}` : "wiki:?";
  heads.set(r, { w, head });
  return head;
};

/** Which rule of the table at the top places a source. */
type Branch = "chat" | "wiki" | "drive" | "web" | "period" | "work" | "path" | "other";
function branchOf(r: CatalogRow): Branch {
  if (r.kind === "chat" || (r.kind === "image" && /^lark:oc_[\w-]+\//.test(r.uri))) return "chat";
  const docUrl = r.kind === "doc" ? DOC_URL.exec(r.url ?? r.uri) : null;
  if (docUrl) return r.wiki_node || docUrl[1] === "wiki" ? "wiki" : "drive";
  if (r.kind === "web" || /^https?:\/\//.test(r.uri)) return "web";
  if (r.kind === "event" || r.kind === "meeting") return "period";
  if (r.kind === "work" && r.uri.startsWith("work/") && r.uri.slice("work/".length).split("/").filter(Boolean).length > 1) return "work";
  if ((r.kind === "code" || r.kind === "doc") && !hasScheme(r.uri) && /[\\/]/.test(r.uri)) return "path";
  return "other";
}

/** A chat's type and best name, from its sources in `rowOrder` (some archives only have the raw id as title). */
function addToChat(chats: Map<string, Chat>, r: CatalogRow) {
  if (r.kind !== "chat" || !r.chat_id) return;
  const c = chats.get(r.chat_id) ?? { type: "", title: "", latest: "" };
  const t = chatType(r.chat_kind);
  if (!c.type || (c.type === "other" && t !== "other")) c.type = t;
  const name = r.title.replace(/（\d{4}-\d{2}( 历史)?）$/, "").trim();
  if (name && !/^oc_[\w-]+$/.test(name) && (!c.title || r.updated_at > c.latest)) c.title = name;
  if (r.updated_at > c.latest) c.latest = r.updated_at;
  chats.set(r.chat_id, c);
}
/** Feishu doc link tokens of a source (`parentUrl` of another doc names it by one). */
function tokensOf(r: CatalogRow | null | undefined): string[] {
  if (!r || r.kind !== "doc") return [];
  const m = DOC_URL.exec(r.url ?? r.uri);
  return [...(m ? [m[2]] : []), ...(r.token ? [r.token] : [])];
}

function chatChain(ctx: Ctx, chatId: string): Part[] {
  const c = ctx.chats.get(chatId) ?? { type: "other", title: "", latest: "" };
  return [
    { key: `chat:${c.type}`, title: CHAT_TYPES[c.type] ?? c.type, kind: "chat-type", sort: `4${Object.keys(CHAT_TYPES).indexOf(c.type)}` },
    { key: `chat:${chatId}`, title: c.title || chatId, kind: "chat", sort: desc(c.latest) },
  ];
}
function wikiChain(w: WikiData, token: string, wsid: string): Part[] {
  const up: WikiRow[] = [];
  const seen = new Set([token]);
  let orphan = false;
  for (let p = w.wiki.get(token)?.parent_token; p; ) {
    const n = w.wiki.get(p);
    if (!n || seen.has(p) || up.length > 64) {
      orphan = true;
      break;
    }
    seen.add(p);
    up.push(n);
    p = n.parent_token;
  }
  const top = up.at(-1) ?? w.wiki.get(token);
  if (top?.error) orphan = true;
  return [
    { key: `wiki:${wsid}`, title: spaceTitle(w, wsid), kind: "wiki-space", sort: `1${spaceTitle(w, wsid)}`, ...(w.wikiNames.get(wsid) ? {} : { unnamed: true }) },
    ...(orphan ? [{ key: `wiki:${wsid}:orphan`, title: "（无权限或未读取的上级）", kind: "group" as const, sort: "￿" }] : []),
    ...up.reverse().map((n) => ({ key: `wn:${n.token}`, title: nodeTitle(n), kind: "wiki-node" as const })),
  ];
}

function placeRow(r: CatalogRow, ctx: Ctx): Placement {
  const leaf: Leaf = { key: `src:${r.id}`, title: r.title, kind: "source", sourceId: r.id };
  const month = MONTH(r.date) || MONTH(r.captured_at);
  const branch = branchOf(r);
  if (branch === "chat") {
    const chatId = r.kind === "chat" ? r.chat_id : r.uri.slice(5, r.uri.indexOf("/"));
    if (!chatId) return { parts: [{ key: "chat:other", title: CHAT_TYPES.other, kind: "chat-type", sort: "49" }], leaf };
    if (r.kind === "image") return { parts: [...chatChain(ctx, chatId), { key: `chat:${chatId}:images`, title: "图片", kind: "images", sort: "￿" }], leaf: { ...leaf, sort: desc(r.captured_at) } };
    // A month put aside a second time (`…@2026-11~2`) or a chat put aside whole over months says so.
    const part = /~(\d+)$/.exec(r.uri)?.[1];
    const label = r.month ? `${r.from_month ? `${r.from_month} 至 ` : ""}${r.month}${part ? `（${part}）` : ""}` : "最近";
    return { parts: chatChain(ctx, chatId), leaf: { ...leaf, title: label, sort: r.month ? `1${desc(r.month)}${part ? desc(part.padStart(4, "0")) : "\uffff"}` : "0" } };
  }
  if (branch === "wiki" || branch === "drive") {
    const docUrl = DOC_URL.exec(r.url ?? r.uri)!;
    const token = r.wiki_node || (docUrl[1] === "wiki" ? docUrl[2] : "");
    if (token) {
      const w = ctx.wiki();
      const wsid = wikiSpaceOf(w, r, token);
      const own: Leaf = { key: `wn:${token}`, title: r.title, kind: "wiki-node", sourceId: r.id };
      if (wsid) return { parts: wikiChain(w, token, wsid), leaf: own, wiki: "own", origin: [wsid, (r.url ?? r.uri).replace(/^(https?:\/\/[^/]+).*$/, "$1")] };
      return { parts: [{ key: "wiki:?", title: "知识库（位置还没读取）", kind: "group", sort: "2" }], leaf: own, wiki: "plain" };
    }
    const from = r.parent_url ? ctx.from(DOC_URL.exec(r.parent_url)?.[2] ?? "") : undefined;
    const group: Part = from && from.id !== r.id
      ? { key: `from:${from.id}`, title: `由《${from.title}》链接`, kind: "group" }
      : r.parent_url
        ? { key: "lark-drive:linked", title: "由别处的链接导入", kind: "group", sort: "￿" }
        : { key: "lark-drive:direct", title: "直接导入", kind: "group", sort: "0" };
    return { parts: [{ key: "lark-drive", title: "飞书云文档", kind: "group", sort: "3" }, group], leaf };
  }
  if (branch === "web") {
    let host = "", seg = "";
    try {
      const u = new URL(r.url ?? r.uri);
      host = u.host;
      seg = u.pathname.split("/").filter(Boolean)[0] ?? "";
    } catch {}
    return {
      parts: [
        { key: `site:${host || "?"}`, title: host || "网页", kind: "site", sort: `5${host}` },
        ...(seg && seg !== (r.url ?? r.uri).split("/").pop() ? [{ key: `site:${host}/${seg}`, title: decodeSafe(seg), kind: "site" as const }] : []),
      ],
      leaf,
    };
  }
  if (branch === "period") {
    return {
      parts: [
        { key: `kind:${r.kind}`, title: KIND_GROUPS[r.kind], kind: "group", sort: `6${r.kind}` },
        ...(month ? [
          { key: `kind:${r.kind}:${month.slice(0, 4)}`, title: `${month.slice(0, 4)} 年`, kind: "period" as const, sort: desc(month.slice(0, 4)) },
          { key: `kind:${r.kind}:${month}`, title: `${Number(month.slice(5))} 月`, kind: "period" as const, sort: desc(month) },
        ] : []),
      ],
      leaf: { ...leaf, sort: desc(r.date ?? r.captured_at) },
    };
  }
  if (branch === "work") {
    // A work file in a folder (数据/口径/…, 数据/查数, weekly, …) sits in its folders under 工作文件, folders
    // before the months of the loose ones. 「关注」's own files (channels/listen-cases.ts playbookPath) have
    // their own top-level folder: 关注 → each one → its files.
    const parts = r.uri.slice("work/".length).split("/").filter(Boolean);
    const watch = parts[0] === "关注";
    const dirs = parts.slice(0, -1).map((p, i) => ({ key: `work-dir:${parts.slice(0, i + 1).join("/")}`, title: p, kind: "dir" as const, sort: watch && !i ? "6关注" : `0${p}` }));
    return { parts: watch ? dirs : [{ key: "kind:work", title: KIND_GROUPS.work, kind: "group", sort: "7work" }, ...dirs], leaf: { ...leaf, title: r.title || parts.at(-1)!, sort: `1${parts.at(-1)}` } };
  }
  if (branch === "path") {
    const parts = r.uri.replace(/\\/g, "/").split("/").filter(Boolean);
    return { parts: parts.slice(0, -1).map((p, i) => ({ key: `dir:${parts.slice(0, i + 1).join("/")}`, title: p, kind: "dir" as const, sort: `0${p}` })), leaf: { ...leaf, title: parts.at(-1) ?? r.title, sort: `1${parts.at(-1)}` } };
  }
  const kind = r.kind;
  return {
    parts: [
      { key: `kind:${kind}`, title: KIND_GROUPS[kind] ?? kind, kind: "group", sort: `7${kind}` },
      ...(month && ["note", "work", "conversation", "activity", "image"].includes(kind) ? [{ key: `kind:${kind}:${month}`, title: month, kind: "period" as const, sort: desc(month) }] : []),
    ],
    leaf: { ...leaf, sort: kind === "doc" ? r.title : desc(r.updated_at) },
  };
}

// ---- the whole tree -----------------------------------------------------------------------------

/** What a built tree keeps besides its nodes, for patching it (`patchCatalog`). */
const chatsOf = new WeakMap<Catalog, Map<string, Chat>>();

export function buildCatalog(app: App, spaceId: string): Catalog {
  return syncSpan("目录树：整棵重建", () => {
    const t0 = performance.now();
    const cat = build(app, spaceId);
    const ms = performance.now() - t0;
    stats.builds++;
    stats.buildMs += ms;
    stats.buildMaxMs = Math.max(stats.buildMaxMs, Math.round(ms));
    return cat;
  });
}

function build(app: App, spaceId: string): Catalog {
  // `rowOrder`, with the address test done once per source rather than once per comparison.
  const rows = all<CatalogRow>(app.db, `${ROW_SQL} where space_id = ? and deleted_at is null`, spaceId)
    .map((r) => ({ r, wiki: isWikiUri(r.uri) }))
    .sort((a, b) => (a.wiki !== b.wiki ? (a.wiki ? -1 : 1) : a.r.uri < b.r.uri ? -1 : a.r.uri > b.r.uri ? 1 : a.r.id < b.r.id ? -1 : a.r.id > b.r.id ? 1 : 0))
    .map((x) => x.r);
  let w: WikiData | undefined;
  const cat: Catalog = { spaceId, nodes: new Map(), children: new Map(), nodeOf: new Map(), rows: new Map(rows.map((r) => [r.id, r])), builtAt: Date.now() };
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
  const ctx: Ctx = { wiki: () => (w ??= wikiData(app)), chats, from: (t) => byToken.get(t) };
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

  // Knowledge-base nodes nobody captured, below captured ones or at the top of a knowledge base in this tree.
  const wiki = ctx.wiki().wiki;
  for (let round = 0, grew = true; grew && round < 64; round++) {
    grew = false;
    for (const n of wiki.values()) {
      if (cat.nodes.has(`wn:${n.token}`) || !n.wiki_space_id) continue;
      const parent = n.parent_token ? `wn:${n.parent_token}` : `wiki:${n.wiki_space_id}`;
      if (!cat.nodes.has(parent)) continue;
      const origin = origins.get(n.wiki_space_id);
      add({ key: `wn:${n.token}`, title: nodeTitle(n), kind: "wiki-node", parent, uncaptured: true, ...(origin ? { url: `${origin}/wiki/${n.token}` } : {}) });
      grew = true;
    }
  }
  for (const list of cat.children.values()) list.sort((a, b) => nodeOrder(cat.nodes.get(a)!, cat.nodes.get(b)!));
  chatsOf.set(cat, chats);
  return cat;
}

// ---- one source into a cached tree --------------------------------------------------------------

/** `same`: nothing the tree shows changed; `others`: sources besides this one whose place changed with it. */
type Patched = "same" | { others: string[] } | { why: string };

/**
 * Take one source's change (`row`: as it is now in this space; null: gone from it) into a built tree in
 * place, leaving it exactly as `buildCatalog` would build it now. What depends on more than the source
 * itself is checked: a chat's name and type come from all its archives; a doc linked from others names
 * their folder. A knowledge-base page is placed by building its knowledge base's folder again from the
 * tree's own rows (`rebuildHead`), the way `build` does, so every order the build has is kept there.
 * Where the result could depend on the order sources are placed in and this cannot follow it — a folder
 * made by different sources with different titles (`chat:other`), equal neighbours in a folder whose
 * order is the order they were made in, knowledge bases sharing nodes — it does not try: the tree is
 * dropped and built again.
 */
function patchCatalog(cat: Catalog, id: string, row: CatalogRow | null, wiki: () => WikiData): Patched {
  const old = cat.rows.get(id);
  if (!old && !row) return "same";
  if (old && row && sameInputs(old, row)) {
    cat.rows.set(id, row);
    return "same";
  }
  // Another doc's folder is named after this one (`from:`): it would move or be renamed with it.
  const tokens = new Set([...tokensOf(old), ...tokensOf(row)]);
  if (tokens.size)
    for (const r of cat.rows.values())
      if (r.id !== id && r.parent_url && tokens.has(DOC_URL.exec(r.parent_url)?.[2] ?? "")) return { why: "被别的文档链接" };
  const before = old ? chainOf(cat, id) : [];
  if (before.includes("chat:other")) return { why: "其他会话" };
  const oldWiki = !!old && branchOf(old) === "wiki", newWiki = !!row && branchOf(row) === "wiki";

  if (row) cat.rows.set(id, row);
  else cat.rows.delete(id);
  if (old && !oldWiki && !removeLeaf(cat, id)) return { why: "同级排序相同" };
  const chats = chatsOf.get(cat);
  if (!chats) return { why: "没有会话汇总" };
  for (const chatId of new Set([old, row].flatMap((r) => (r?.kind === "chat" && r.chat_id ? [r.chat_id] : [])))) {
    const why = refreshChat(cat, chats, chatId);
    if (why) return { why };
  }
  // Knowledge-base folders before the rest: a copy that leaves one may have been a leaf of the same key there.
  const others: string[] = [];
  // Only the title of a page changed (the common case): its node is renamed where it is.
  const kept = oldWiki && newWiki ? retitlePage(cat, old!, row!, wiki) : false;
  if (typeof kept === "string") return { why: kept };
  if (!kept && (oldWiki || newWiki)) {
    const w = wiki();
    for (const head of new Set([...(oldWiki ? [wikiHead(w, old!)] : []), ...(newWiki ? [wikiHead(w, row!)] : [])])) {
      const done = rebuildHead(cat, head, w, id, oldWiki ? old! : null);
      if (typeof done === "string") return { why: done };
      others.push(...done);
    }
  }
  if (row && !newWiki) {
    const ctx: Ctx = { wiki: () => { throw new Error("not a knowledge-base page"); }, chats, from: (t) => fromOf(cat, t) };
    const p = placeRow(row, ctx);
    if (p.wiki || p.parts.some((x) => x.key === "chat:other")) return { why: "其他会话" };
    const why = addPlacement(cat, p);
    if (why) return { why };
  }
  return { others };
}

/**
 * A knowledge-base page whose place is what it was (same address, node and knowledge base): what can
 * differ is its title, which is its node's title and sort key, or its leaf's beside the node it is a
 * second copy of. A node an earlier page made as a folder above it keeps that folder's sort key and
 * takes the title only when there is one. False when the page has no node of its own here (a second
 * copy under 位置还没读取); a reason when its new place among equal neighbours depends on the build order.
 */
function retitlePage(cat: Catalog, old: CatalogRow, row: CatalogRow, wiki: () => WikiData): boolean | string {
  if (old.uri !== row.uri || old.url !== row.url || old.wiki_node !== row.wiki_node || old.wiki_space !== row.wiki_space) return false;
  const key = cat.nodeOf.get(row.id);
  const node = key ? cat.nodes.get(key) : undefined;
  if (!key || node?.sourceId !== row.id) return false;
  let title = row.title, sort = row.title;
  if (key.startsWith("wn:")) {
    // Made first as a folder of a page placed before this one (a page below it that is no second copy of it).
    const folder = sourcesUnder(cat, key).some((s) => {
      if (s === row.id) return false;
      const own = cat.nodeOf.get(s);
      if (own === `src:${s}` && cat.nodes.get(own)?.parent === key) return false;
      return rowOrder(cat.rows.get(s)!, row) < 0;
    });
    if (folder) {
      const n = wiki().wiki.get(key.slice(3));
      if (!n) return false;
      title = row.title || nodeTitle(n);
      sort = node.sort;
    }
  }
  if (node.title === title && node.sort === sort) return true;
  // Only this node moves among its neighbours: equal ones it leaves keep their order; where it lands, it must have none.
  detach(cat, key, false);
  node.title = title;
  node.sort = sort;
  return insert(cat, node) || "同级排序相同";
}

class Tangled extends Error {}

/**
 * Build one knowledge base's folder (`wiki:<id>`, or `wiki:?`) of a tree again from the tree's rows and
 * the knowledge-base nodes, the way `build` does: its pages in `rowOrder`, each with its chain, then the
 * nodes nobody captured, round by round in the order of `wiki_nodes`. Inside the folder that makes the
 * same nodes in the same order, so equal neighbours keep the build's order too. It holds while the folder
 * shares nothing with the rest of the tree; otherwise (a page filed under another knowledge base's node,
 * a node that leaves and would hang greyed elsewhere, greyed nodes elsewhere whose link comes from this
 * folder's first page) it says why. `patched`/`was`: the source that changed and how it was before.
 * Returns the other sources whose place changed (a second copy of a page that now comes first).
 */
function rebuildHead(cat: Catalog, head: string, w: WikiData, patched: string, was: CatalogRow | null): string[] | string {
  const headW = head === "wiki:?" ? null : head.slice("wiki:".length);
  // In `rowOrder`, the address test done once per page (as `build` does).
  const mine = [...cat.rows.values()]
    .filter((r) => branchOf(r) === "wiki" && wikiHead(w, r) === head)
    .map((r) => ({ r, wiki: isWikiUri(r.uri) }))
    .sort((a, b) => (a.wiki !== b.wiki ? (a.wiki ? -1 : 1) : a.r.uri < b.r.uri ? -1 : a.r.uri > b.r.uri ? 1 : a.r.id < b.r.id ? -1 : a.r.id > b.r.id ? 1 : 0))
    .map((x) => x.r);

  // The folder as it is: every node in it belongs to a page of this knowledge base.
  const old = new Set<string>();
  for (const stack = cat.nodes.has(head) ? [head] : []; stack.length; ) {
    const k = stack.pop()!;
    old.add(k);
    for (const c of cat.children.get(k) ?? []) stack.push(c);
  }
  for (const k of old) {
    const s = cat.nodes.get(k)!.sourceId;
    if (!s || s === patched) continue;
    const r = cat.rows.get(s);
    if (!r || branchOf(r) !== "wiki" || wikiHead(w, r) !== head) return "知识库互相挂靠";
  }
  // ...and the page that changed was in it (a page's chain may run through another knowledge base's
  // folder made first: then its node is there, and building this folder alone would leave it behind).
  // Pages still here whose nodes are elsewhere run into those nodes below (`add`).
  const wasKey = was && wikiHead(w, was) === head ? cat.nodeOf.get(patched) : undefined;
  if (wasKey && !old.has(wasKey)) return "知识库互相挂靠";
  const hostOf = (r: CatalogRow | undefined) => (r ? (r.url ?? r.uri).replace(/^(https?:\/\/[^/]+).*$/, "$1") : undefined);
  // `build` takes the link of greyed nodes from the first page of their knowledge base (`origins`).
  const stayed = mine.find((r) => r.id !== patched);
  const firstBefore = was && wikiHead(w, was) === head && (!stayed || rowOrder(was, stayed) < 0) ? was : stayed;
  const originBefore = headW ? hostOf(firstBefore) : undefined;
  const headHost = headW ? hostOf(mine[0]) : undefined;
  const chainBefore = new Map(mine.map((r) => [r.id, cat.nodeOf.get(r.id)]));

  for (const k of old) {
    const n = cat.nodes.get(k)!;
    if (n.sourceId && cat.nodeOf.get(n.sourceId) === k) cat.nodeOf.delete(n.sourceId);
    cat.nodes.delete(k);
    cat.children.delete(k);
  }
  if (old.size) detachKey(cat, ROOT, head);

  const made = new Set<string>();
  const lists = new Map<string, string[]>();
  let top: CatalogNode | undefined;
  const add = (n: Omit<CatalogNode, "sort"> & { sort?: string }) => {
    const have = cat.nodes.get(n.key);
    if (have) {
      if (!made.has(n.key)) throw new Tangled();
      if (n.sourceId && !have.sourceId) Object.assign(have, { sourceId: n.sourceId, title: n.title || have.title, uncaptured: false });
      return;
    }
    const node: CatalogNode = { ...n, sort: n.sort ?? n.title };
    if (n.parent === ROOT) {
      if (n.key !== head) throw new Tangled();
      top = node;
    } else if (!made.has(n.parent)) throw new Tangled();
    else {
      const list = lists.get(n.parent);
      if (list) list.push(n.key);
      else lists.set(n.parent, [n.key]);
    }
    cat.nodes.set(n.key, node);
    made.add(n.key);
  };
  const ctx: Ctx = { wiki: () => w, chats: new Map(), from: () => undefined };
  // Hosts of the other knowledge bases, for greyed nodes of theirs that hang in this folder (rare).
  let hosts: Map<string, string> | undefined;
  const hostFor = (ws: string) => {
    if (!hosts) {
      hosts = new Map();
      for (const r of [...cat.rows.values()].filter((r) => branchOf(r) === "wiki").sort(rowOrder)) {
        const rw = wikiSpaceOf(w, r, wikiToken(r));
        if (rw && !hosts.has(rw)) hosts.set(rw, hostOf(r)!);
      }
    }
    return hosts.get(ws);
  };
  try {
    for (const r of mine) {
      const p = placeRow(r, ctx);
      let parent = ROOT;
      for (const part of p.parts) {
        add({ ...part, parent });
        parent = part.key;
      }
      const own = p.wiki === "own" ? cat.nodes.get(p.leaf.key) : undefined;
      if (own?.sourceId) add({ key: `src:${r.id}`, title: r.title, kind: "source", sourceId: r.id, parent: own.key });
      else add({ ...p.leaf, parent });
    }
    // Nodes nobody captured, as `build` adds them: a round goes through `wiki_nodes` in order, and a node is
    // added when what it hangs under is there by then (one added earlier in the same round counts).
    const kids = wikiKids(w);
    const heap = new MinHeap<WikiKid>((a, b) => a.i - b.i);
    for (const k of made) for (const c of kids.get(k) ?? []) heap.push(c);
    let next: WikiKid[] = [];
    for (let round = 0; round < 64 && heap.size; round++) {
      while (heap.size) {
        const c = heap.pop()!;
        const key = `wn:${c.n.token}`;
        if (cat.nodes.has(key)) continue;
        const ws = c.n.wiki_space_id!;
        const from = ws === headW ? headHost : hostFor(ws);
        add({ key, title: nodeTitle(c.n), kind: "wiki-node", parent: greyParent(c.n), uncaptured: true, ...(from ? { url: `${from}/wiki/${c.n.token}` } : {}) });
        for (const d of kids.get(key) ?? []) (d.i > c.i ? heap : next).push(d);
      }
      for (const d of next) heap.push(d);
      next = [];
    }
  } catch (e) {
    if (e instanceof Tangled) return "知识库互相挂靠";
    throw e;
  }
  // A node that left the folder may hang greyed under what is still there elsewhere.
  for (const k of old) if (!made.has(k) && k.startsWith("wn:")) {
    const n = w.wiki.get(k.slice(3));
    if (n?.wiki_space_id && cat.nodes.has(greyParent(n))) return "知识库互相挂靠";
  }
  // The first page of the knowledge base changed host: its greyed nodes in other folders would change link.
  if (headW && headHost !== originBefore)
    for (const n of cat.nodes.values())
      if (n.uncaptured && !made.has(n.key) && w.wiki.get(n.key.slice(3))?.wiki_space_id === headW) return "知识库互相挂靠";

  for (const [parent, list] of lists) cat.children.set(parent, list.sort((a, b) => nodeOrder(cat.nodes.get(a)!, cat.nodes.get(b)!)));
  for (const k of made) {
    const n = cat.nodes.get(k)!;
    if (n.sourceId) cat.nodeOf.set(n.sourceId, k);
  }
  // Where it sits among the top folders depends on when it was made there: only without an equal neighbour.
  if (top && !insert(cat, top)) return "同级排序相同";
  return mine.filter((r) => r.id !== patched && cat.nodeOf.get(r.id) !== chainBefore.get(r.id)).map((r) => r.id);
}

/** A min-heap (the next node of a round in `wiki_nodes` order). */
class MinHeap<T> {
  private items: T[] = [];
  private less: (a: T, b: T) => number;
  constructor(less: (a: T, b: T) => number) { this.less = less; }
  get size() { return this.items.length; }
  push(x: T) {
    const a = this.items;
    a.push(x);
    for (let i = a.length - 1; i > 0; ) {
      const p = (i - 1) >> 1;
      if (this.less(a[i], a[p]) >= 0) break;
      [a[i], a[p]] = [a[p], a[i]];
      i = p;
    }
  }
  pop() {
    const a = this.items;
    const top = a[0];
    const last = a.pop();
    if (a.length && last !== undefined) {
      a[0] = last;
      for (let i = 0; ; ) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < a.length && this.less(a[l], a[m]) < 0) m = l;
        if (r < a.length && this.less(a[r], a[m]) < 0) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]];
        i = m;
      }
    }
    return top;
  }
}

/** Whether a source changed nothing `buildCatalog` reads of it (its level and text aside). */
function sameInputs(a: CatalogRow, b: CatalogRow) {
  for (const k of ["kind", "uri", "title", "captured_at", "chat_id", "chat_kind", "month", "from_month", "wiki_node", "wiki_space", "parent_url", "token", "url", "date"] as const)
    if (a[k] !== b[k]) return false;
  // The time of the last change orders loose notes and names a chat; elsewhere it is not read.
  return a.updated_at === b.updated_at || !((b.kind === "chat" && b.chat_id) || (branchOf(b) === "other" && b.kind !== "doc"));
}

/** The doc a link token names, as `buildCatalog` finds it (the last in `rowOrder` holding the token). */
function fromOf(cat: Catalog, token: string) {
  let best: CatalogRow | undefined;
  if (token) for (const r of cat.rows.values()) if (r.kind === "doc" && tokensOf(r).includes(token) && (!best || rowOrder(r, best) > 0)) best = r;
  return best;
}

/** A chat's name and type again from its archives; its node follows. A reason when it cannot. */
function refreshChat(cat: Catalog, chats: Map<string, Chat>, chatId: string): string | null {
  const next = new Map<string, Chat>();
  for (const r of [...cat.rows.values()].filter((r) => r.kind === "chat" && r.chat_id === chatId).sort(rowOrder)) addToChat(next, r);
  const was = chats.get(chatId), now = next.get(chatId);
  if (now) chats.set(chatId, now);
  else chats.delete(chatId);
  const node = cat.nodes.get(`chat:${chatId}`);
  if (!node) return null;
  // Another type puts every archive and image of the chat under another folder.
  if (was?.type !== now?.type || !now) return "会话类型变了";
  const title = now.title || chatId, sort = desc(now.latest);
  if (node.title === title && node.sort === sort) return null;
  detach(cat, node.key, false);
  node.title = title;
  node.sort = sort;
  return insert(cat, node) ? null : "同级排序相同";
}

/** Equal (same sort key and title) to a neighbour: their order is the order they were made in. */
function tied(cat: Catalog, key: string) {
  const node = cat.nodes.get(key)!;
  const list = cat.children.get(node.parent) ?? [];
  const i = list.indexOf(key);
  return (i > 0 && nodeOrder(cat.nodes.get(list[i - 1])!, node) === 0) || (i >= 0 && i < list.length - 1 && nodeOrder(node, cat.nodes.get(list[i + 1])!) === 0);
}
/** Put a node into its parent's list where the sort puts it; false when it ties with a neighbour. */
function insert(cat: Catalog, node: CatalogNode) {
  cat.nodes.set(node.key, node);
  let list = cat.children.get(node.parent);
  if (!list) cat.children.set(node.parent, (list = []));
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (nodeOrder(cat.nodes.get(list[mid])!, node) <= 0) lo = mid + 1;
    else hi = mid;
  }
  list.splice(lo, 0, node.key);
  return !tied(cat, node.key);
}
/** Take a key out of a parent's list (the node itself may be gone already). */
function detachKey(cat: Catalog, parent: string, key: string) {
  const list = cat.children.get(parent);
  const i = list ? list.indexOf(key) : -1;
  if (i < 0) return;
  list!.splice(i, 1);
  if (!list!.length) cat.children.delete(parent);
}
/** Take a node out of its parent's list (and out of the tree unless `keep` is false). */
function detach(cat: Catalog, key: string, remove = true) {
  const node = cat.nodes.get(key)!;
  const list = cat.children.get(node.parent);
  if (list) {
    list.splice(list.indexOf(key), 1);
    if (!list.length) cat.children.delete(node.parent);
  }
  if (remove) cat.nodes.delete(key);
}
/** Take a source's own node out, and the folders left empty above it. False when the result is not certain. */
function removeLeaf(cat: Catalog, id: string) {
  const key = cat.nodeOf.get(id);
  if (!key || cat.children.has(key)) return false;
  let k = cat.nodes.get(key)!.parent;
  cat.nodeOf.delete(id);
  detach(cat, key);
  while (k !== ROOT && !cat.children.has(k)) {
    const n = cat.nodes.get(k)!;
    if (n.sourceId || n.kind === "wiki-node" || n.kind === "wiki-space") return false;
    detach(cat, k);
    k = n.parent;
  }
  // Folders still there may now be made by a later source: among equal neighbours that moves them.
  for (; k !== ROOT; k = cat.nodes.get(k)!.parent) if (tied(cat, k)) return false;
  return true;
}
/** Add a source's chain and own node to the tree. A reason when it cannot be done exactly. */
function addPlacement(cat: Catalog, p: Placement): string | null {
  let parent = ROOT;
  for (const part of p.parts) {
    const want: CatalogNode = { ...part, parent, sort: part.sort ?? part.title };
    const have = cat.nodes.get(part.key);
    if (have) {
      // Folders of the same key are made alike whoever makes them (`chat:other` aside, refused above).
      if (have.parent !== want.parent || have.title !== want.title || have.kind !== want.kind || have.sort !== want.sort || have.sourceId || have.uncaptured || have.url !== want.url || !!have.unnamed !== !!want.unnamed) return "目录节点不一致";
      if (tied(cat, have.key)) return "同级排序相同";
    } else if (!insert(cat, want)) return "同级排序相同";
    parent = part.key;
  }
  if (cat.nodes.has(p.leaf.key)) return "节点已存在";
  const leaf: CatalogNode = { ...p.leaf, parent, sort: p.leaf.sort ?? p.leaf.title };
  if (!insert(cat, leaf)) return "同级排序相同";
  cat.nodeOf.set(p.leaf.sourceId, p.leaf.key);
  return null;
}

function chatType(kind: string | null) {
  return kind && CHAT_TYPES[kind] ? kind : kind ? "other" : "group";
}
function decodeSafe(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Every source below a node (the node's own source included). */
export function sourcesUnder(cat: Catalog, key: string): string[] {
  const out: string[] = [];
  const stack = [key];
  while (stack.length) {
    const k = stack.pop()!;
    const n = cat.nodes.get(k);
    if (n?.sourceId) out.push(n.sourceId);
    for (const c of cat.children.get(k) ?? []) stack.push(c);
  }
  return out;
}

/** The chain of node keys from the top down to a source's own node. */
export function chainOf(cat: Catalog, sourceId: string): string[] {
  const out: string[] = [];
  for (let k = cat.nodeOf.get(sourceId); k; k = cat.nodes.get(k)?.parent) out.unshift(k);
  return out;
}

/** Readable path of a node (“知识库 / 目录 / 文档”). */
export function nodePath(cat: Catalog, key: string): string {
  const out: string[] = [];
  for (let k: string | undefined = key; k; k = cat.nodes.get(k)?.parent) out.unshift(cat.nodes.get(k)?.title ?? k);
  return out.join(" / ");
}

// ---- one level of the tree, with counts --------------------------------------------------------

/**
 * `fold` is how the web tree is read (agents get the plain tree):
 * - ignored sources are left out and counted in `ignored`, unless a level or a keyword is asked for,
 *   so what the owner put aside does not sit between what is still read;
 * - knowledge bases showing one captured page and nothing beside it are gathered under `LOOSE`,
 *   each as that page, instead of a top-level folder per page.
 */
export type TreeFilter = { hiddenSources?: Set<string>; kind?: string; level?: string; q?: string; fold?: boolean };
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
export function treeChildren(app: App, spaceId: string, key: string, f: TreeFilter = {}) {
  const cat = catalog(app, spaceId);
  if (key !== ROOT && !cat.nodes.has(key) && !(key === LOOSE && f.fold)) return { path: [], nodes: [] as TreeEntry[], total: 0 };
  const q = f.q?.toLowerCase();
  // Ignored sources kept apart: they do not count, and a folder with nothing else is not shown.
  const aside = !!f.fold && !f.level && !q;
  const filtering = !!(f.kind || f.level || q || f.hiddenSources?.size);
  const notes = new Map(all<{ source_id: string; n: number }>(app.db, `select n.source_id, count(*) n from source_notes n join sources s on s.id = n.source_id
    where s.space_id = ? and s.deleted_at is null and ${NOTE_ACTIVE_SQL("n")} group by 1`, spaceId).map((r) => [r.source_id, r.n]));
  const stats = new Map<string, { count: number; levels: Record<Level, number>; notes: number }>();
  const emptied = new Set<string>();
  const counted = new Set<string>();
  let ignored = 0;
  for (const r of cat.rows.values()) {
    if (f.hiddenSources?.has(r.id)) continue;
    const eff = effectiveLevel(r).level;
    if (f.kind && r.kind !== f.kind) continue;
    if (aside && eff === "ignore") {
      ignored++;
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
  const levels = new Map(nodeLevels(app, spaceId, { all: true }).map((l) => [l.key, l]));
  const visible = (k: string) => (filtering ? (stats.get(k)?.count ?? 0) > 0 : !emptied.has(k) || (stats.get(k)?.count ?? 0) > 0);
  const homes = new Map(all<{ token: string; space_id: string }>(app.db, "select token, space_id from wiki_node_homes").map((h) => [`wn:${h.token}`, h.space_id]));
  if (f.hiddenSources?.size && key !== LOOSE && !visible(key)) return { path: [], nodes: [], total: 0 };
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
