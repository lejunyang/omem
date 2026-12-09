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
  wikiReads: 0,
};
/** For diag (core/peer-exec.ts): how often trees were built whole and how often a change was patched in. */
export function catalogStats() {
  return { ...stats, dropped: { ...stats.dropped }, buildAvgMs: stats.builds ? Math.round(stats.buildMs / stats.builds) : 0 };
}
const drop = (why: string) => void (stats.dropped[why] = (stats.dropped[why] ?? 0) + 1);

// ---- the knowledge-base tree, shared by every space ---------------------------------------------

type WikiRow = { token: string; wiki_space_id: string | null; parent_token: string | null; title: string; obj_type: string | null; node_type: string | null; has_child: number | null; error: string | null };
type WikiData = { wiki: Map<string, WikiRow>; wikiNames: Map<string, string>; topPage: Map<string, { title: string; depth: number }>; at: number };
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

// ---- invalidation -------------------------------------------------------------------------------

/**
 * A change in the trees. Without `sourceId`, the cached trees go (all spaces, or one) and sources that
 * moved get their folder level again. With `sourceId`, see `catalogSourceChanged`.
 */
export function catalogChanged(app: App, spaceId?: string, sourceId?: string) {
  // An id that is no source is a folder whose level changed (setNodeLevel): its tree is dropped as before.
  if (spaceId && sourceId && catalogSourceChanged(app, sourceId)) return;
  stats.cleared++;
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
    const done = patchCatalog(cat, sourceId, space === live?.space_id ? toRow(live) : null);
    if (done === true || done === "same") {
      stats[done === true ? "patched" : "same"]++;
      if (space === live?.space_id) patched = true;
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
/**
 * What the trees show changed without moving any source that is there (a title; a node nobody has a
 * copy of seen for the first time): the cached trees go, and folder levels are only made sure of later.
 */
export function catalogRenamed(app: App, opts: { added?: boolean } = {}) {
  stats.cleared++;
  wikiNodesChanged(app);
  caches.get(app)?.clear();
  if (opts.added) scheduleNodeLevelsLater(app);
}

/** Follow source changes (once per app): cached trees take the change or are dropped, folder levels reach new sources. */
export function watchCatalog(app: App) {
  if (listening.has(app)) return;
  listening.add(app);
  app.events.on("event", (e) => {
    if (e.type === "changed" && (e.entity === "source" || e.entity === "space")) catalogChanged(app, e.entity === "source" ? e.spaceId : undefined, e.entity === "source" && typeof e.id === "string" ? e.id : undefined);
  });
}

/** The tree of a space, built on first use and cached; source changes are patched in (`catalogChanged`). */
export function catalog(app: App, spaceId: string): Catalog {
  let cache = caches.get(app);
  if (!cache) caches.set(app, (cache = new Map()));
  watchCatalog(app);
  const hit = cache.get(spaceId);
  if (hit && Date.now() - hit.builtAt < CATALOG_TTL_MS) return hit;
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
      const node = w.wiki.get(token);
      const wsid = node?.wiki_space_id || r.wiki_space || "";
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

type Patched = true | "same" | { why: string };

/**
 * Take one source's change (`row`: as it is now in this space; null: gone from it) into a built tree in
 * place, leaving it exactly as `buildCatalog` would build it now. What depends on more than the source
 * itself is checked: a chat's name and type come from all its archives; a doc linked from others names
 * their folder; a knowledge-base page claims a node others hang under, and its greyed children follow.
 * Where the result could depend on the order sources are placed in — knowledge-base pages, a folder
 * made by different sources with different titles (`chat:other`), equal neighbours in a folder whose
 * order is the order they were made in — it does not try: the tree is dropped and built again.
 */
function patchCatalog(cat: Catalog, id: string, row: CatalogRow | null): Patched {
  const old = cat.rows.get(id);
  if (!old && !row) return "same";
  if (old && row && sameInputs(old, row)) {
    cat.rows.set(id, row);
    return "same";
  }
  if ((old && branchOf(old) === "wiki") || (row && branchOf(row) === "wiki")) return { why: "知识库文档" };
  // Another doc's folder is named after this one (`from:`): it would move or be renamed with it.
  const tokens = new Set([...tokensOf(old), ...tokensOf(row)]);
  if (tokens.size)
    for (const r of cat.rows.values())
      if (r.id !== id && r.parent_url && tokens.has(DOC_URL.exec(r.parent_url)?.[2] ?? "")) return { why: "被别的文档链接" };
  const before = old ? chainOf(cat, id) : [];
  if (before.includes("chat:other")) return { why: "其他会话" };

  if (row) cat.rows.set(id, row);
  else cat.rows.delete(id);
  if (old && !removeLeaf(cat, id)) return { why: "同级排序相同" };
  const chats = chatsOf.get(cat);
  if (!chats) return { why: "没有会话汇总" };
  for (const chatId of new Set([old, row].flatMap((r) => (r?.kind === "chat" && r.chat_id ? [r.chat_id] : [])))) {
    const why = refreshChat(cat, chats, chatId);
    if (why) return { why };
  }
  if (row) {
    const ctx: Ctx = { wiki: () => { throw new Error("not a knowledge-base page"); }, chats, from: (t) => fromOf(cat, t) };
    const p = placeRow(row, ctx);
    if (p.wiki || p.parts.some((x) => x.key === "chat:other")) return { why: "其他会话" };
    const why = addPlacement(cat, p);
    if (why) return { why };
  }
  return true;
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
