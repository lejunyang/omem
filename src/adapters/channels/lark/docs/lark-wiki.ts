import { seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { LARK_WIKI_NODE_READ, LARK_WIKI_SPACE_READ } from "../../../../kernel/identity/features.ts";
import { asRuleLarkUser, type RuleLarkUser } from "../auth/lark-user.ts";
import { all, one, run, stmt, dbTurn } from "../../../../core/db.ts";
import { backgroundRows } from "../../../../context/search/read-process.ts";
import { notify } from "../../../../kernel/asks/notify.ts";
import { gonePlatformItem } from "../../../../kernel/identity/capture/blocks.ts";
import { can } from "../../../../kernel/identity/permissions.ts";
import { runBeneficiary } from "../../../../kernel/identity/run-subjects.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { HttpError, json, newId } from "../../../../core/util.ts";
import { asOwner } from "../identity/lark-auth.ts";
import { larkActing, larkCli } from "../lark-cli.ts";
import { scheduleNodeLevels } from "../../../../context/sources/intake/attention.ts";
import { catalogWikiChanged } from "../../../../context/sources/catalog.ts";
import { larkConfig } from "../module/config.ts";

/**
 * Feishu knowledge bases (wiki) read as the owner: a node's place in the tree and its children.
 *
 * A wiki page often serves as a table of contents whose pages are its child nodes, not links in
 * its text. `importLarkDocument` treats a page's children as links of the same level, so the
 * levels count from the doc first given (`docLinkDepth`), at most `docWikiChildren` per page and
 * `docMaxPerImport` docs per import. A whole knowledge base goes through a crawl: a queue kept in
 * the database, read breadth-first batch by batch (by a scheduled rule, an agent's wake-up, or all
 * at once in the background), so a restart or a pause does not lose its place.
 */

export type WikiNode = {
  spaceId: string;
  nodeToken: string;
  objToken: string;
  objType: string;
  nodeType: string;
  originNodeToken?: string;
  parentNodeToken?: string;
  title: string;
  hasChild: boolean;
};

function toNode(n: any): WikiNode {
  return {
    spaceId: String(n.space_id ?? ""),
    nodeToken: String(n.node_token ?? ""),
    objToken: String(n.obj_token ?? ""),
    objType: String(n.obj_type ?? ""),
    nodeType: String(n.node_type ?? "origin"),
    originNodeToken: n.origin_node_token || undefined,
    parentNodeToken: n.parent_node_token || undefined,
    title: String(n.title ?? ""),
    hasChild: !!n.has_child,
  };
}

/** A wiki node by node token, doc token or URL; null when the doc is not in a knowledge base. */
export async function wikiNode(app: App, token: string): Promise<WikiNode | null> {
  try {
    const v = await asOwner(app, "读取飞书知识库", () => larkCli(["wiki", "+node-get", "--node-token", token, "--as", "user", "--format", "json"], 60_000), { feature: "docs", alternatives: LARK_WIKI_NODE_READ });
    const d = v?.data ?? v;
    return toNode(d?.node ?? d);
  } catch (e) {
    // Not mounted in a knowledge base.
    if (/131014/.test((e as Error).message)) return null;
    throw e;
  }
}

export type WikiLocation = { node: WikiNode | null; spaceName?: string; parentTitle?: string; path?: string; errors: string[]; ancestors?: WikiNode[] };

/**
 * Keep nodes read from Feishu in `wiki_nodes` (the knowledge-base tree of sources/catalog.ts): the
 * node, its title and parent as Feishu has them now. `sourceId` links the omem copy of a doc; a node
 * nobody captured keeps a null source and shows greyed out. `error` marks the top of a chain whose
 * parent could not be read (no permission), so its subtree hangs under “（无权限的上级）”.
 */
export async function recordWikiNodes(app: App, listed: WikiNode[], opts: { sourceId?: string; spaceName?: string; error?: string | null } = {}) {
  // The title of a document someone deleted here stays out (identity/capture/blocks.ts).
  const nodes = await seqMap(listed, async (n) => (n.objToken && await gonePlatformItem(app, `lark:doc:${n.objToken}`) ? { ...n, title: "" } : n));
  const at = new Date().toISOString();
  const up = stmt(app.db, `insert into wiki_nodes(token, wiki_space_id, parent_token, title, obj_token, obj_type, node_type, has_child, source_id, checked_at, error)
    values(?,?,?,?,?,?,?,?,?,?,null) on conflict(token) do update set wiki_space_id = excluded.wiki_space_id, parent_token = excluded.parent_token,
    title = case when excluded.title != '' then excluded.title else wiki_nodes.title end, obj_token = excluded.obj_token, obj_type = excluded.obj_type,
    node_type = excluded.node_type, has_child = excluded.has_child, checked_at = excluded.checked_at, error = null,
    source_id = coalesce(excluded.source_id, wiki_nodes.source_id)`);
  // Reading a document's place again mostly finds it where it was: the trees are rebuilt (and folder
  // levels passed down again, a second per space on the main thread) only when a node is new or moved.
  // A node seen for the first time moves a source only when something already hangs under it (a chain that
  // was broken is now whole) or it comes with its copy (`sourceId`, below): a crawl listing pages nobody
  // has a copy of only changes what the trees show.
  const was = stmt(app.db, "select wiki_space_id, parent_token, title, error from wiki_nodes where token = ?");
  const children = stmt(app.db, "select token from wiki_nodes where parent_token = ?");
  let moved = false, renamed = false, added = false;
  // For diag (catalog.ts clearedBy): which kinds of change these were.
  const what = new Set<string>();
  // What the trees may show differently (sources/catalog.ts catalogWikiChanged): the nodes that changed,
  // the nodes they hang under (now and before) and those hanging under a node new here, their knowledge bases.
  const touched = { tokens: [] as string[], near: [] as string[], spaces: [] as string[], shift: [] as string[] };
  const touch = (n: WikiNode, old?: { wiki_space_id: string | null; parent_token: string | null }) => {
    touched.tokens.push(n.nodeToken);
    for (const t of [n.parentNodeToken, old?.parent_token]) if (t) touched.near.push(t);
    for (const ws of [n.spaceId, old?.wiki_space_id]) if (ws) touched.spaces.push(ws);
  };
  // The top of the chain whose parent could not be read (set below). The trees show only whether a node
  // has an error: the same unreadable parent read again every minute changes nothing they show.
  const top = nodes.at(-1);
  const errTop = opts.error && top?.parentNodeToken ? top.nodeToken : null;
  let errWas = false;
  // Judged against what was there before this call: the chain being written is its own nodes' parents.
  for (const n of nodes) {
    if (!n.nodeToken) continue;
    const old = await was.get(n.nodeToken) as { wiki_space_id: string | null; parent_token: string | null; title: string; error: string | null } | undefined;
    if (n.nodeToken === errTop) errWas = !!old?.error;
    const errFlip = !!old && !!old.error !== (n.nodeToken === errTop);
    if (!old) {
      const kids = await children.all(n.nodeToken) as { token: string }[];
      if (kids.length) moved = true;
      else added = true;
      what.add(kids.length ? "新节点（下面已有节点）" : "新节点");
      touched.near.push(...kids.map((k) => k.token));
      touched.shift.push(n.nodeToken);
      touch(n);
    } else if (old.wiki_space_id !== (n.spaceId || null) || old.parent_token !== (n.parentNodeToken ?? null)) (moved = true), touch(n, old), what.add("移动");
    else if ((n.title && n.title !== old.title) || errFlip) {
      renamed = true;
      touch(n, old);
      what.add(errFlip ? "读权限变了" : "改名");
      // Readable again, or no longer: what is under it leaves or joins 无权限或未读取的上级.
      if (errFlip) touched.shift.push(n.nodeToken);
    }
  }
  for (const n of nodes) {
    if (!n.nodeToken) continue;
    await up.run(n.nodeToken, n.spaceId || null, n.parentNodeToken ?? null, n.title, n.objToken || null, n.objType || null, n.nodeType || null, n.hasChild ? 1 : 0, null, at);
  }
  // The copy of a page and its chain, known together now: the space that holds the copy gets its levels again.
  const linked = !!opts.sourceId && !!nodes[0]?.nodeToken && Number((await run(app.db, "update wiki_nodes set source_id = ? where token = ? and source_id is not ?", opts.sourceId, nodes[0].nodeToken, opts.sourceId)).changes) > 0;
  const linkedSpace = (linked || (added && opts.sourceId)) ? (await one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", opts.sourceId!))?.space_id : undefined;
  if (errTop) {
    await run(app.db, "update wiki_nodes set error = ? where token = ?", opts.error!.slice(0, 300), errTop);
    // Unreadable before as well: counted above if it moved or was renamed, nothing else to show.
    if (!errWas) (renamed = true), touch(top!), touched.shift.push(errTop), what.add("上级读不了");
  }
  const space = nodes[0]?.spaceId;
  // A knowledge base seen for the first time, or its name learned: the trees show it.
  const spaceNamed = space ? await run(app.db, `insert into wiki_spaces(id, name, checked_at) values(?, ?, ?) on conflict(id) do update set
    name = excluded.name, checked_at = excluded.checked_at where excluded.name != '' and excluded.name != wiki_spaces.name`, space, opts.spaceName ?? "", at) : null;
  if (space && !Number(spaceNamed?.changes)) await run(app.db, "update wiki_spaces set checked_at = ? where id = ?", at, space);
  if (space && Number(spaceNamed?.changes)) (renamed = true), touched.spaces.push(space), what.add("知识库名");
  // Only the trees that show one of these go; a moved node gets the folder levels of their spaces again now.
  const whatText = [...what].join("、");
  if (moved) await catalogWikiChanged(app, touched, { moved: true, what: whatText });
  else {
    // Only pages nobody has a copy of, seen for the first time with nothing under them: patched in (catalog.ts addLeaves).
    const leaves = added && !renamed && !linkedSpace && !opts.sourceId;
    if (renamed || added) await catalogWikiChanged(app, touched, { added: added && !linkedSpace, leaves, what: whatText });
    // Only the copy moved (to its place under the nodes new here): its tree went above if it showed it.
    if (linkedSpace) await scheduleNodeLevels(app, linkedSpace, opts.sourceId, { moved: true });
  }
}
const locationCaches = new WeakMap<App, Map<string, { until: number; value: Promise<unknown> }>>();
export function clearWikiLocationCache(app: App) { locationCaches.delete(app); }
function cachedLocation<T>(app: App, key: string, read: () => Promise<T>): Promise<T> {
  let cache = locationCaches.get(app);
  if (!cache) locationCaches.set(app, cache = new Map());
  key = `${larkActing()?.userId ?? "owner"}:${key}`;
  const prior = cache.get(key);
  if (prior && prior.until > Date.now()) return prior.value as Promise<T>;
  if (cache.size > 2000) cache.clear();
  const value = read().catch(error => { cache!.delete(key); throw error; });
  cache.set(key, { until: Date.now() + 5 * 60_000, value });
  return value;
}

/** Resolve human-readable names; incomplete ancestor chains must never masquerade as full paths. */
export async function wikiLocation(app: App, token: string, known?: WikiNode | null): Promise<WikiLocation> {
  const node = known === undefined ? await wikiNode(app, token) : known;
  const result: WikiLocation = { node, errors: [] };
  if (!node) return result;
  try {
    result.spaceName = await cachedLocation(app, `space:${node.spaceId}`, async () => {
      const v = await asOwner(app, "读取飞书知识库名称", () => larkCli(["wiki", "spaces", "get", "--params", JSON.stringify({ space_id: node.spaceId }), "--as", "user", "--format", "json"]), { feature: "docs", alternatives: LARK_WIKI_SPACE_READ });
      const d = v?.data ?? v;
      const name = d?.space?.name ?? d?.name;
      if (typeof name !== "string" || !name.trim()) throw new Error("知识库没有返回名称");
      return name;
    });
  } catch (e) { result.errors.push((e as Error).message); }
  const ancestors: WikiNode[] = [];
  const seen = new Set([node.nodeToken]);
  let parent = node.parentNodeToken;
  try {
    while (parent) {
      if (seen.has(parent) || ancestors.length >= 64) throw new Error("无法确认完整目录层级");
      seen.add(parent);
      const token = parent;
      const n = await cachedLocation(app, `node:${token}`, () => wikiNode(app, token));
      if (!n || n.spaceId !== node.spaceId || !n.title.trim()) throw new Error("无法读取上级目录名称");
      ancestors.push(n);
      parent = n.parentNodeToken;
    }
    result.parentTitle = ancestors[0]?.title;
    result.path = ancestors.map(n => n.title).reverse().join(" / ");
  } catch (e) { result.errors.push((e as Error).message); }
  result.ancestors = ancestors;
  return result;
}

/** Child nodes of a node, up to `max` (pages of 50); an empty `nodeToken` lists the knowledge base's top-level nodes. */
export async function wikiChildren(app: App, node: Pick<WikiNode, "spaceId" | "nodeToken">, max: number): Promise<{ nodes: WikiNode[]; more: boolean }> {
  const nodes: WikiNode[] = [];
  let token = "";
  for (let page = 0; nodes.length < max && page < 200; page++) {
    const v = await asOwner(app, "读取飞书知识库的子页面", () =>
      larkCli(["wiki", "+node-list", "--space-id", node.spaceId, ...(node.nodeToken ? ["--parent-node-token", node.nodeToken] : []), "--page-size", "50", ...(token ? ["--page-token", token] : []), "--as", "user", "--format", "json"], 60_000),
      { feature: "docs", alternatives: LARK_WIKI_NODE_READ },
    );
    const d = v?.data ?? v;
    const page = ((d?.nodes ?? d?.items ?? []) as unknown[]).map(toNode);
    nodes.push(...page);
    // Children seen while listing are part of the tree too (greyed out until captured).
    try { await recordWikiNodes(app, page); } catch {}
    if (!d?.has_more || !d?.page_token) return { nodes: nodes.slice(0, max), more: nodes.length > max };
    token = String(d.page_token);
  }
  return { nodes: nodes.slice(0, max), more: true };
}

/** The node a child points at: a shortcut opens its origin. */
export function nodeUrl(origin: string, n: WikiNode) {
  return `${origin}/wiki/${n.nodeType === "shortcut" && n.originNodeToken ? n.originNodeToken : n.nodeToken}`;
}

/** Only docs are read; sheets, bases, mind notes and files in a knowledge base stay links. */
export const isReadableNode = (n: WikiNode) => n.objType === "docx" || n.objType === "doc";

/** Per person: whose Feishu the call is for (lark-cli.ts larkActing), the owner when nobody else. */
const personalSpaces = new Map<string, string>();
/** Space id of the personal document library (`my_library`) of the owner, or of the person this call is for. */
export async function personalLibrary(app: App): Promise<string> {
  const who = larkActing()?.userId ?? "owner";
  const known = personalSpaces.get(who);
  if (known) return known;
  const v = await asOwner(app, "查找个人文档库", () => larkCli(["wiki", "spaces", "get", "--params", JSON.stringify({ space_id: "my_library" }), "--as", "user", "--format", "json"], 60_000), { feature: "docs", alternatives: LARK_WIKI_SPACE_READ });
  const d = v?.data ?? v;
  const id = String(d?.space?.space_id ?? d?.space_id ?? "");
  if (!id) throw new Error("读不到个人文档库的空间 id");
  personalSpaces.set(who, id);
  return id;
}

// ---- crawls ------------------------------------------------------------------------------

/** Hand-over counters are kept under `${KEY}:<id>`. */
const KEY = "lark_wiki_crawls";
/** Each crawl under a key of its own, so a step of one crawl does not rewrite the others' queues. */
const ONE = "lark_wiki_crawl/";

type Entry = { url: string; depth: number; title?: string; node?: WikiNode };
export type WikiCrawl = {
  id: string;
  /** The member whose connection this rule's crawl uses, including after a restart. */
  reader?: RuleLarkUser;
  /** A rule can borrow a connection without giving its owner the result. */
  notifyUserId?: string;
  /** omem space the docs go into. */
  spaceId: string;
  root: string;
  rootTitle?: string;
  /** A whole knowledge base read from its top-level nodes (lark-knowledge.ts), not from one page. */
  wikiSpaceId?: string;
  /** Pages already captured in the space are passed over without reading them (their updates come from the docs check). */
  skipCaptured?: boolean;
  /** Pages passed over because the space already has them (with `skipCaptured`). */
  known?: number;
  /** Levels of children below the root to read. */
  depth: number;
  maxDocs: number;
  /** Docs per batch; a crawl with a batch pauses after each until continued. */
  batch: number | null;
  status: "running" | "paused" | "done" | "stopped";
  /** Why it paused on its own (a lost login, a missing permission, failures in a row); cleared when continued. */
  halted?: string;
  queue: Entry[];
  /** Node URLs already queued (never queued twice). */
  seen: string[];
  read: number;
  failed: number;
  /** Children not read: not docs, beyond the depth, or over maxDocs. */
  skipped: number;
  /** omem source ids read in this crawl, for understanding and for relinking. */
  ids: string[];
  errors: string[];
  startedAt: string;
  updatedAt: string;
  by?: string;
  /** Pages that fail are kept one by one in `lark_kb_failures` (crawls started before that are backfilled once). */
  tracked?: boolean;
};

async function crawls(app: App): Promise<WikiCrawl[]> {
  return (await all<{ value: string }>(app.db, "select value from kv where substr(key, 1, ?) = ?", ONE.length, ONE))
    .map((r) => json<WikiCrawl | null>(r.value, null))
    .filter((c): c is WikiCrawl => !!c)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}
async function load(app: App, id: string): Promise<WikiCrawl | null> {
  return json<WikiCrawl | null>((await one<{ value: string }>(app.db, "select value from kv where key = ?", ONE + id))?.value, null);
}
async function put(app: App, c: WikiCrawl) {
  c.updatedAt = new Date().toISOString();
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", ONE + c.id, JSON.stringify(c));
}

/** A crawl as the owner and agents see it (without the queue). */
export function crawlSummary(c: WikiCrawl) {
  const { queue, seen, ids, notifyUserId: _recipient, ...rest } = c;
  return { ...rest, queued: queue.length, docs: ids.length, errors: c.errors.slice(-5) };
}

export async function listCrawls(app: App) {
  return (await crawls(app)).map(crawlSummary);
}

export async function getCrawl(app: App, id: string) {
  const c = await load(app, id);
  if (!c) throw new HttpError(404, `没有这个知识库爬取：${id}`);
  return c;
}

/** Drop a finished or stopped crawl (its queue and hand-over counter). */
export async function forgetCrawl(app: App, id: string) {
  const c = await load(app, id);
  if (!c || c.status === "running" || c.status === "paused") return false;
  await run(app.db, "delete from kv where key in (?, ?)", ONE + id, `${KEY}:${id}`);
  return true;
}

/** Being read right now in this process (a background loop holds it). */
export const crawlBusy = (id: string) => driving.has(id) || looping.has(id);

/**
 * Start reading a whole knowledge base into a space: its top-level nodes are queued (read now, one
 * listing), and the crawl waits paused until it is continued batch by batch (lark-knowledge.ts reads
 * a share of the daily budget from it). Pages the space already has are passed over. An open crawl
 * of the same knowledge base into the same space is returned instead of a second one.
 */
export async function startSpaceCrawl(app: App, input: { spaceId: string; wikiSpaceId: string; title: string; origin: string; depth?: number; maxDocs?: number; batch: number; by?: string }) {
  const same = (await crawls(app)).find((c) => c.wikiSpaceId === input.wikiSpaceId && c.spaceId === input.spaceId && (c.status === "running" || c.status === "paused"));
  if (same) return crawlSummary(same);
  const depth = Math.max(0, Math.min(50, input.depth ?? 50));
  const { nodes, more } = await wikiChildren(app, { spaceId: input.wikiSpaceId, nodeToken: "" }, 5000);
  const queue = nodes.map((n) => ({ url: nodeUrl(input.origin, n), depth, title: n.title, node: n }));
  const at = new Date().toISOString();
  const c: WikiCrawl = {
    id: newId("wc"),
    notifyUserId: (await hostAccount(app)).userId,
    spaceId: input.spaceId,
    root: `${input.origin}/wiki/space/${input.wikiSpaceId}`,
    rootTitle: input.title,
    wikiSpaceId: input.wikiSpaceId,
    skipCaptured: true,
    known: 0,
    depth,
    maxDocs: Math.max(1, input.maxDocs ?? 100_000),
    batch: Math.max(1, input.batch),
    status: "paused",
    queue,
    seen: [...new Set(queue.map((e) => e.url))],
    read: 0,
    failed: 0,
    skipped: more ? 1 : 0,
    ids: [],
    errors: [],
    startedAt: at,
    updatedAt: at,
    by: input.by,
    tracked: true,
  };
  await put(app, c);
  return crawlSummary(c);
}

/**
 * Start reading a knowledge base (or a part of it) from a node: the node itself and its children
 * `depth` levels down, at most `maxDocs` docs. With `batch`, it stops after that many docs and waits
 * for `continueCrawl` (a rule's schedule, a wake-up); without, it keeps going in the background.
 */
export async function startCrawl(app: App, input: { spaceId: string; url: string; depth?: number; maxDocs?: number; batch?: number | null; by?: string }, opts: { background?: boolean } = {}) {
  const { normalizeDocUrl } = await import("./lark-docs.ts");
  const { url } = normalizeDocUrl(input.url);
  const node = await wikiNode(app, url);
  if (!node) throw new HttpError(400, "这篇文档不在知识库里：知识库爬取只能从知识库页面开始（普通文档的链接会按 docLinkDepth 跟随）");
  const actor = larkActing();
  const reader = actor?.ruleId && actor.runId ? { userId: actor.userId, ruleId: actor.ruleId, runId: actor.runId } : undefined;
  const same = (await crawls(app)).find((c) => c.root === url && c.spaceId === input.spaceId &&
    c.reader?.userId === reader?.userId && c.reader?.ruleId === reader?.ruleId && (c.status === "running" || c.status === "paused"));
  if (same) throw new HttpError(409, `这个知识库页面已经在爬取（${same.id}，${same.status === "paused" ? "已暂停，用 continue 继续" : "进行中"}）`);
  const cfg = larkConfig(app).capture;
  const c: WikiCrawl = {
    id: newId("wc"),
    reader,
    notifyUserId: actor?.runId ? await runBeneficiary(app, actor.runId) : actor?.userId ?? (await hostAccount(app)).userId,
    spaceId: input.spaceId,
    root: url,
    rootTitle: node.title,
    depth: Math.max(0, Math.min(50, input.depth ?? cfg.docLinkDepth)),
    maxDocs: Math.max(1, input.maxDocs ?? cfg.wikiCrawlMaxDocs),
    batch: input.batch ?? null,
    status: "running",
    queue: [{ url, depth: Math.max(0, Math.min(50, input.depth ?? cfg.docLinkDepth)), title: node.title }],
    seen: [url],
    read: 0,
    failed: 0,
    skipped: 0,
    ids: [],
    errors: [],
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    by: input.by,
    tracked: true,
  };
  await put(app, c);
  if (opts.background !== false) drive(app, c.id);
  return crawlSummary(c);
}

/** Continue a paused crawl (its next batch), or a running one interrupted by a restart. */
export async function continueCrawl(app: App, id: string, opts: { batch?: number | null; maxDocs?: number; background?: boolean } = {}) {
  const c = await getCrawl(app, id);
  const actor = larkActing();
  if (c.reader?.ruleId !== actor?.ruleId || (c.reader && c.reader.userId !== actor?.userId))
    throw new HttpError(403, "请在原规则里换成开始爬取时的身份再继续");
  if (c.status === "done" || c.status === "stopped") throw new HttpError(409, `这个爬取已经${c.status === "done" ? "完成" : "停止"}`);
  if (opts.batch !== undefined) c.batch = opts.batch;
  if (opts.maxDocs) c.maxDocs = opts.maxDocs;
  c.status = "running";
  delete c.halted;
  await put(app, c);
  if (opts.background !== false) drive(app, id);
  return crawlSummary(c);
}

/** The crawl's earlier failures have their rows now (lark-knowledge.ts `backfillFailures`). */
export async function markCrawlTracked(app: App, id: string) {
  const c = await getCrawl(app, id);
  if (c.tracked) return;
  c.tracked = true;
  // Not a step of the crawl: a finished one keeps the time it finished (a new walk starts a week after).
  await run(app.db, "update kv set value = ? where key = ?", JSON.stringify(c), ONE + c.id);
}

export async function stopCrawl(app: App, id: string) {
  const c = await getCrawl(app, id);
  c.status = "stopped";
  await put(app, c);
  return crawlSummary(c);
}

/** At startup: crawls that were running carry on. */
export async function resumeCrawls(app: App) {
  for (const c of await crawls(app)) if (c.status === "running") drive(app, c.id);
}

const driving = new Set<string>();
/** Crawls whose queue a loop holds right now, whoever started it (the background drive, a batch awaited by the nightly reading). */
const looping = new Set<string>();
/** The page each crawl is reading now (not kept: for the diagnosis of a reading that seems to stand still). */
const onPage = new Map<string, { title: string; url: string; since: number }>();
export const crawlPage = (id: string) => onPage.get(id) ?? null;

/** Errors no page of a crawl gets past (lark-cli.ts wording, old and new): the crawl pauses on them. */
export const CRAWL_HALT = /缺少飞书权限|登录不可用|没有可用的飞书个人登录|已撤回同意或账号不可用|token_missing|need_user_authorization|不接受你的授权|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|请检查登录和网络/i;
/** This many failures in a row pause a crawl too: something is wrong beyond the pages. */
const FAILED_IN_ROW = 10;
const UNSUPPORTED_DOCUMENT_TYPE = /unsupported document type|\b3380002\b/i;

function drive(app: App, id: string) {
  if (driving.has(id)) return;
  driving.add(id);
  void dbTurn(() => crawlLoop(app, id))
    .catch((e) => console.warn(`[omem] 知识库爬取 ${id} 出错：${(e as Error).message}`))
    .finally(() => driving.delete(id));
}

/** Read queued nodes one by one until the batch, the queue or `maxDocs` runs out. Only purely local skips share a checkpoint. */
export async function crawlLoop(app: App, id: string) {
  const c = await getCrawl(app, id);
  looping.add(id);
  try {
    if (!c.reader) return await readCrawl(app, id);
    return await asRuleLarkUser(app, c.reader, () => readCrawl(app, id), { feature: "docs" });
  } catch (e) {
    if (!c.reader) throw e;
    const current = await getCrawl(app, id);
    if (current.status !== "running") return current;
    current.status = "paused";
    current.halted = (e as Error).message.slice(0, 300);
    await put(app, current);
    return current;
  } finally {
    looping.delete(id);
  }
}

/** 只合并本地就能判定的叶子。下一页要读正文、列子页或重试时，先保存进度。 */
async function walkLocalLeaves(app: App, c: WikiCrawl, left: number,
  captured: typeof import("./import.ts").wikiPageCaptured) {
  const start = performance.now();
  let advanced = 0;
  while (advanced < Math.min(31, left, c.queue.length) && performance.now() - start < 180) {
    const entry = c.queue[advanced], node = entry.node;
    if (!node || node.hasChild) break;
    if (isReadableNode(node)) {
      // 留给逐页流程处理未收录的原件和查询失败。预查本身既不远程读取，也不算失败。
      if (!await captured(app, c, entry.url, node).catch(() => false)) break;
      c.known = (c.known ?? 0) + 1;
    } else c.skipped++;
    await clearFailure(app, c.spaceId, entry.url, "page");
    advanced++;
  }
  c.queue.splice(0, advanced);
  return advanced;
}

async function readCrawl(app: App, id: string) {
  const { wikiPageCaptured, importLarkDocument, relinkParent } = await import("./import.ts");
  let inBatch = 0;
  let steps = 0;
  let failedInRow = 0;
  for (;;) {
    const c = await getCrawl(app, id);
    if (c.status !== "running") return c;
    if (!c.queue.length || c.read >= c.maxDocs) return finish(app, c);
    // Pages passed over (already there, not docs) cost a listing each: one batch walks a bounded number of them too.
    if (c.batch && (inBatch >= c.batch || (c.skipCaptured && steps >= c.batch * 20 + 100))) {
      c.status = "paused";
      await put(app, c);
      await handOver(app, c, false);
      return c;
    }
    const entry = c.queue[0];
    // A missing permission, a lost login or a broken network fails every remaining page the same way:
    // pause with this page still queued (it is read when the crawl goes on), not a failure each.
    const halt = async (e: unknown, page?: WikiNode | null) => {
      const message = (e as Error).message;
      if (!CRAWL_HALT.test(message)) {
        // Whole branches can consist of old documents. Record each format error and still list
        // its children. Leave the counter for other failures (including listing failures) intact.
        if (page?.objType === "doc" && UNSUPPORTED_DOCUMENT_TYPE.test(message) && failureKind(message) === "unsupported") return false;
        if (++failedInRow < FAILED_IN_ROW) return false;
      }
      c.status = "paused";
      c.halted = message.slice(0, 300);
      c.errors.push(c.halted);
      if (c.errors.length > 50) c.errors.splice(0, c.errors.length - 50);
      await put(app, c);
      return true;
    };
    let node: WikiNode | null = null;
    let local = false;
    try {
      // Children come with their node; only the root is looked up.
      node = entry.node ?? (await wikiNode(app, entry.url));
      if (node && !isReadableNode(node)) {
        c.skipped++;
        local = true;
      } else if (c.skipCaptured && node && await wikiPageCaptured(app, c, entry.url, node)) {
        c.known = (c.known ?? 0) + 1;
        local = true;
      } else {
        // Only this page: its children come from the queue, its links stay links (or local copies).
        onPage.set(id, { title: entry.title ?? node?.title ?? "", url: entry.url, since: Date.now() });
        const r = await importLarkDocument(app, c.spaceId, entry.url, { depth: 0, wikiChildren: false }).finally(() => onPage.delete(id));
        if (!c.ids.includes(r.id)) c.ids.push(r.id);
        c.read++;
        inBatch++;
        failedInRow = 0;
        // Earlier pages that link to this one now point at the local copy.
        if (r.status === "created" && c.ids.length > 1) {
          const token = new URL(entry.url).pathname.split("/").pop()!;
          const title = (await one<{ title: string }>(app.db, "select title from sources where id = ?", r.id))?.title ?? entry.title ?? "";
          const others = c.ids.filter((x) => x !== r.id);
          // Reads every other page's text, for each page read: in the read process. Without an answer the links stay links.
          const linking = await backgroundRows<{ id: string }>(app, "wiki-crawl-links", "select id from sources where id in (select value from json_each(?)) and instr(text, ?) > 0", [JSON.stringify(others), token])
            .catch((e) => { console.warn("[omem] 抓知识库时没查出哪些页链接到新读的这页：", (e as Error).message); return []; });
          for (const p of linking) await relinkParent(app, p.id, entry.url, r.id, title);
        }
      }
      // Read, already there, or not a doc: whatever kept it from being read before is over.
      await clearFailure(app, c.spaceId, entry.url, "page");
    } catch (e) {
      if (await halt(e, node)) return c;
      c.failed++;
      if (c.errors.length < 50) c.errors.push(`${entry.title ?? entry.url}：${(e as Error).message.slice(0, 200)}`);
      await noteFailure(app, c, entry, node, "page", (e as Error).message);
    }
    // A page that could not be read still leads to its children (one with no access may have readable ones).
    // A shortcut's children belong to its origin, which is in the tree elsewhere.
    if (node?.hasChild && node.nodeType !== "shortcut") {
      if (entry.depth <= 0) c.skipped++;
      else {
        try {
          const origin = new URL(entry.url).origin;
          const room = Math.max(0, c.maxDocs - c.read - c.queue.length + 1);
          const { nodes, more } = await wikiChildren(app, node, room);
          const seen = new Set(c.seen);
          for (const n of nodes) {
            const url = nodeUrl(origin, n);
            if (seen.has(url)) continue;
            seen.add(url);
            c.seen.push(url);
            c.queue.push({ url, depth: entry.depth - 1, title: n.title, node: n });
          }
          if (more) c.skipped++;
          await clearFailure(app, c.spaceId, entry.url, "children");
        } catch (e) {
          if (await halt(e)) return c;
          c.failed++;
          if (c.errors.length < 50) c.errors.push(`${entry.title ?? entry.url} 的子页面：${(e as Error).message.slice(0, 200)}`);
          await noteFailure(app, c, entry, node, "children", (e as Error).message);
        }
      }
    }
    c.queue.shift();
    steps++;
    const left = c.batch ? c.batch * 20 + 100 - steps : Infinity;
    const next = c.queue[0]?.node;
    if (local && c.skipCaptured && entry.node && !entry.node.hasChild && left > 0 && next && !next.hasChild) {
      // 中断时只会重查本地已收录状态。逐页的读取、列目录和错误仍各自落盘。
      steps += await walkLocalLeaves(app, c, left, wikiPageCaptured);
      await dbTurn(async () => {
        const latest = await getCrawl(app, id);
        if (latest.status !== "running" || latest.updatedAt !== c.updatedAt) return;
        if (latest.tracked) c.tracked = true;
        await put(app, c);
      });
    } else await put(app, c);
  }
}

/**
 * Why a page could not be read, in the groups the owner sees: the login was gone or lacks a scope,
 * the owner has no access to the page, a kind lark-cli cannot read, the page is gone, the network.
 * `unknown`: a failure from before reasons were kept (lark-knowledge.ts `backfillFailures`).
 */
export const FAILURE_KINDS = ["login", "permission", "unsupported", "gone", "network", "unknown", "other"] as const;
export type FailureKind = (typeof FAILURE_KINDS)[number];
export function failureKind(message: string): FailureKind {
  if (/token_missing|need_user_authorization|登录不可用|没有可用的飞书个人登录|已撤回同意|不接受你的授权|缺少飞书权限|请检查登录/i.test(message)) return "login";
  if (/no permission|lacks? (view|read)|permission denied|forbidden|无权限|没有权限|3380004|131006|1770032/i.test(message)) return "permission";
  if (UNSUPPORTED_DOCUMENT_TYPE.test(message) || message.includes("不支持")) return "unsupported";
  if (/not found|not exist|已删除|已被删除|deleted|131005|1770002/i.test(message)) return "gone";
  if (/ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|timed? ?out|超时/i.test(message)) return "network";
  return "other";
}

const tokenOf = (url: string) => {
  try {
    return new URL(url).pathname.split("/").pop() || null;
  } catch {
    return null;
  }
};

/** One row per page a crawl could not read (`part`: the page itself, or the listing of its children), kept until it is read. */
async function noteFailure(app: App, c: WikiCrawl, entry: Entry, node: WikiNode | null, part: "page" | "children", message: string) {
  try {
    await run(app.db, `insert into lark_kb_failures(space_id, url, part, kb_id, crawl_id, token, title, kind, error, tries, at) values(?,?,?,?,?,?,?,?,?,1,?)
      on conflict(space_id, url, part) do update set kb_id = coalesce(excluded.kb_id, lark_kb_failures.kb_id), crawl_id = excluded.crawl_id,
      title = case when excluded.title != '' then excluded.title else lark_kb_failures.title end, kind = excluded.kind, error = excluded.error,
      tries = lark_kb_failures.tries + 1, at = excluded.at, retry_at = null`,
      c.spaceId, entry.url, part, c.wikiSpaceId ?? (node?.spaceId || null), c.id, node?.nodeToken || tokenOf(entry.url), entry.title ?? node?.title ?? "",
      failureKind(message), message.slice(0, 300), new Date().toISOString());
  } catch (e) {
    console.warn(`[omem] 没记下知识库页面读取失败的原因：${(e as Error).message}`);
  }
}
async function clearFailure(app: App, spaceId: string, url: string, part: "page" | "children") {
  try {
    await run(app.db, "delete from lark_kb_failures where space_id = ? and url = ? and part = ?", spaceId, url, part);
  } catch {}
}

/**
 * Put pages back at the head of a crawl's queue (pages that failed, tried again): a finished crawl
 * opens again, paused, and reads them with its next batch. Not while the crawl is being read — the
 * loop holds its own copy of the queue.
 */
export async function requeueCrawl(app: App, id: string, entries: { url: string; title?: string; node?: WikiNode }[]) {
  const c = await getCrawl(app, id);
  if (c.status === "stopped") throw new HttpError(409, "这个爬取已经停止");
  if (driving.has(id) || looping.has(id)) throw new HttpError(409, "这个知识库正在读，等这一批读完再重试");
  const queued = new Set(c.queue.map((e) => e.url));
  const seen = new Set(c.seen);
  const add: Entry[] = [];
  for (const e of entries) {
    if (queued.has(e.url)) continue;
    queued.add(e.url);
    if (!seen.has(e.url)) {
      seen.add(e.url);
      c.seen.push(e.url);
    }
    add.push({ url: e.url, depth: c.depth, title: e.title, node: e.node });
  }
  if (!add.length) return 0;
  c.queue.unshift(...add);
  if (c.status === "done") c.status = "paused";
  await put(app, c);
  return add.length;
}

async function finish(app: App, c: WikiCrawl) {
  c.skipped += c.queue.length;
  c.queue = [];
  c.status = "done";
  await put(app, c);
  await handOver(app, c, true);
  return c;
}

/** Docs read so far go to understanding; the owner hears once when the crawl is done. */
async function handOver(app: App, c: WikiCrawl, done: boolean) {
  const handed = json<Record<string, number>>((await one<{ value: string }>(app.db, "select value from kv where key = ?", `${KEY}:${c.id}`))?.value, {});
  const fresh = c.ids.slice(handed.n ?? 0);
  // A whole knowledge base (lark-knowledge.ts) is read at its own pace: what was read waits there for the nightly digest.
  const deferred = !!c.wikiSpaceId && c.by === "lark-knowledge";
  if (fresh.length) {
    // Folder levels (a knowledge base set to “only searchable”) reach the new pages before deciding what to digest.
    if (await one(app.db, "select 1 from source_node_levels where space_id = ? limit 1", c.spaceId)) await (await import("../../../../context/sources/intake/attention.ts")).applyNodeLevels(app, c.spaceId);
    if (deferred) await (await import("./lark-knowledge.ts")).deferDigest(app, c.wikiSpaceId!, c.spaceId, fresh);
    else {
      const { scheduleIngest } = await import("../../../../kernel/agent/jobs.ts");
      await scheduleIngest(app, c.spaceId, fresh, `飞书知识库《${c.rootTitle ?? c.root}》`);
    }
  }
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", `${KEY}:${c.id}`, JSON.stringify({ n: c.ids.length }));
  if (!done) return;
  const recipient = c.notifyUserId ?? (c.reader ? null : (await hostAccount(app)).userId);
  if (recipient && await can(app, recipient, "space.read", c.spaceId))
    await notify(app, {
      userId: recipient,
      title: `飞书知识库读取完成：《${c.rootTitle ?? c.root}》`,
      body: `读了 ${c.read} 篇${c.known ? `，${c.known} 篇空间里已有、没再读` : ""}${c.failed ? `，${c.failed} 篇失败` : ""}${c.skipped ? `，${c.skipped} 个页面没读（不是文档、超出层数或总量）` : ""}，${deferred ? "读到的按每晚的节奏交给整理" : "已交给整理"}。`,
      urgency: "silent",
    });
}
