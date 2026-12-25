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
  /** When it was last seen to hold what its space holds. */
  checkedAt: number;
};

export const ROOT = "";
const CHAT_TYPES: Record<string, string> = { group: "群聊", topic: "话题群", p2p: "单聊", bot: "机器人", other: "其他会话" };
export const KIND_GROUPS: Record<string, string> = {
  note: "笔记", work: "工作文件", conversation: "对话", activity: "活动", event: "日程", meeting: "会议与妙记", image: "图片", web: "网页", doc: "文档", code: "代码", chat: "聊天",
};
export const DOC_URL = /^https?:\/\/[^/]+\/(docx|wiki|docs)\/([A-Za-z0-9_-]+)/;
const hasScheme = (uri: string) => /^[a-z][a-z\d+.-]*:/i.test(uri) && !/^[a-z]:[\\/]/i.test(uri);
const MONTH = (d: string | null | undefined) => (d && /^\d{4}-\d{2}/.test(d) ? d.slice(0, 7) : "");
/** Sort descending by date: later months first. */
export const desc = (s: string) => [...s].map((c) => String.fromCharCode(0xffff - c.charCodeAt(0))).join("");

// ---- the knowledge-base tree, shared by every space ---------------------------------------------

export type WikiRow = { token: string; wiki_space_id: string | null; parent_token: string | null; title: string; obj_type: string | null; node_type: string | null; has_child: number | null; error: string | null };
export type WikiData = {
  wiki: Map<string, WikiRow>; wikiNames: Map<string, string>; topPage: Map<string, { title: string; depth: number }>; at: number;
  /** Nodes by the key of the node they hang under when nobody captured them, in the order of `wiki` (`wikiKids`). */
  kids?: Map<string, WikiKid[]>;
};
export type WikiKid = { n: WikiRow; i: number };

const spaceTitle = (w: WikiData, wsid: string) => {
  const t = w.topPage.get(wsid)?.title;
  return w.wikiNames.get(wsid) || (t ? `「${t.length > 30 ? t.slice(0, 29) + "…" : t}」所在的知识库` : "未加入的知识库");
};
export const nodeTitle = (n: WikiRow) => n.title || (n.error ? "（无权限查看的目录）" : "（还没读到标题的目录）");
/** The key a node nobody captured hangs under (`build`, the last loop). */
export const greyParent = (n: WikiRow) => (n.parent_token ? `wn:${n.parent_token}` : `wiki:${n.wiki_space_id}`);
export function wikiKids(w: WikiData) {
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

export const ROW_SQL = `select id, kind, uri, title, updated_at, captured_at, attention, attention_by, node_level, node_level_by, hash,
  json_extract(meta, '$.chatId') chat_id, coalesce(nullif(json_extract(meta, '$.chatKind'), ''), json_extract(meta, '$.chatMode')) chat_kind,
  json_extract(meta, '$.month') month, json_extract(meta, '$.fromMonth') from_month, json_extract(meta, '$.wikiNodeToken') wiki_node, json_extract(meta, '$.wikiSpaceId') wiki_space,
  json_extract(meta, '$.parentUrl') parent_url, json_extract(meta, '$.token') token, json_extract(meta, '$.url') url,
  coalesce(json_extract(meta, '$.start'), json_extract(meta, '$.date')) date
  from sources`;

const ROW_KEYS = ["id", "kind", "uri", "title", "updated_at", "captured_at", "attention", "attention_by", "node_level", "node_level_by", "hash", "chat_id", "chat_kind", "month", "from_month", "wiki_node", "wiki_space", "parent_url", "token", "url", "date"] as const;
export const toRow = (r: Record<string, unknown>) => Object.fromEntries(ROW_KEYS.map((k) => [k, r[k]])) as CatalogRow;

// ---- placing one source -------------------------------------------------------------------------

/**
 * The order sources are placed in: a /wiki/ copy first (so it is the node when a /docx/ copy of the same
 * doc exists), then by address. A node first made by an earlier source keeps that source's title, and
 * equal neighbours keep the order they were made in, so the order is fixed here, not left to the database.
 */
export const isWikiUri = (uri: string) => /\/wiki\//i.test(uri);
export const rowOrder = (a: CatalogRow, b: CatalogRow) => {
  const x = isWikiUri(a.uri), y = isWikiUri(b.uri);
  if (x !== y) return x ? -1 : 1;
  return a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};
const collator = new Intl.Collator("zh");
export const nodeOrder = (x: CatalogNode, y: CatalogNode) => (x.sort < y.sort ? -1 : x.sort > y.sort ? 1 : collator.compare(x.title, y.title));

type Part = { key: string; title: string; kind: NodeKind; sort?: string; url?: string; unnamed?: boolean };
type Leaf = Part & { sourceId: string };
/**
 * Where one source goes: its chain of folders from the top, and its own node. `wiki`: the node of a
 * knowledge-base page (`own`: a second copy of a page already placed becomes a plain leaf beside it).
 */
export type Placement = { parts: Part[]; leaf: Leaf; wiki?: "own" | "plain"; origin?: [string, string] };
export type Chat = { type: string; title: string; latest: string };
export type Ctx = { wiki: () => WikiData | Promise<WikiData>; chats: Map<string, Chat>; from: (token: string) => CatalogRow | undefined };

/** The knowledge-base page a source is a copy of (branch `wiki`). */
export const wikiToken = (r: CatalogRow) => {
  const docUrl = DOC_URL.exec(r.url ?? r.uri);
  return r.wiki_node || (docUrl?.[1] === "wiki" ? docUrl[2] : "");
};
export const wikiSpaceOf = (w: WikiData, r: CatalogRow, token: string) => w.wiki.get(token)?.wiki_space_id || r.wiki_space || "";
/** The top folder a knowledge-base page goes under: its knowledge base, or 位置还没读取 (kept per row and read of the nodes). */
const heads = new WeakMap<CatalogRow, { w: WikiData; head: string }>();
export const wikiHead = (w: WikiData, r: CatalogRow) => {
  const hit = heads.get(r);
  if (hit?.w === w) return hit.head;
  const wsid = wikiSpaceOf(w, r, wikiToken(r));
  const head = wsid ? `wiki:${wsid}` : "wiki:?";
  heads.set(r, { w, head });
  return head;
};

/** Which rule of the table at the top places a source. */
type Branch = "chat" | "wiki" | "drive" | "web" | "period" | "work" | "path" | "other";
export function branchOf(r: CatalogRow): Branch {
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
export function addToChat(chats: Map<string, Chat>, r: CatalogRow) {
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
export function tokensOf(r: CatalogRow | null | undefined): string[] {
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

export async function placeRow(r: CatalogRow, ctx: Ctx): Promise<Placement> {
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
      const w = await ctx.wiki();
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
export const chatsOf = new WeakMap<Catalog, Map<string, Chat>>();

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
