import { type CatalogNode, type CatalogRow, type Catalog, ROOT, DOC_URL, desc, type WikiData, type WikiKid, nodeTitle, greyParent, wikiKids, isWikiUri, rowOrder, nodeOrder, type Placement, type Chat, type Ctx, wikiToken, wikiSpaceOf, wikiHead, branchOf, addToChat, tokensOf, placeRow, chatsOf } from "./placement.ts";

/**
 * Nodes seen for the first time that nothing hangs under and nobody has a copy of (`catalogWikiChanged`
 * with `leaves`): they show greyed under their parent, and an unnamed knowledge base may take its title
 * from one. Each knowledge base of theirs this tree shows is built again (`rebuildHead`); a node whose
 * parent is shown outside its knowledge base's folder, or a key the tree has already, is a reason to drop it.
 */
export function addLeaves(cat: Catalog, w: WikiData, tokens: string[]): true | string {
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
/** Whether taking this change in needs the knowledge-base nodes. The caller reads them first: the tree itself is changed in one go. */
export const patchNeedsWiki = (cat: Catalog, id: string, row: CatalogRow | null) => {
  const old = cat.rows.get(id);
  return !(old && row && sameInputs(old, row)) && [old, row].some((r) => !!r && branchOf(r) === "wiki");
};
export function patchCatalog(cat: Catalog, id: string, row: CatalogRow | null, wiki: () => WikiData): Patched {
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
    addUncaptured(cat, w, made, ws => ws === headW ? headHost : hostFor(ws), add);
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

/** Follow only children of nodes in this space. Preserve wiki_nodes order and the original 64 passes:
 * a child before its parent in insertion order becomes eligible on the following pass. */
export function addUncaptured(cat: Catalog, w: WikiData, parents: Iterable<string>,
  hostFor: (space: string) => string | undefined, add: (node: Omit<CatalogNode, "sort">) => void) {
  const kids = wikiKids(w);
  const heap = new MinHeap<WikiKid>((a, b) => a.i - b.i);
  for (const k of parents) for (const c of kids.get(k) ?? []) heap.push(c);
  for (let round = 0; round < 64 && heap.size; round++) {
    const next: WikiKid[] = [];
    while (heap.size) {
      const c = heap.pop()!;
      const key = `wn:${c.n.token}`;
      if (cat.nodes.has(key)) continue;
      const from = hostFor(c.n.wiki_space_id!);
      add({ key, title: nodeTitle(c.n), kind: "wiki-node", parent: greyParent(c.n), uncaptured: true, ...(from ? { url: `${from}/wiki/${c.n.token}` } : {}) });
      for (const d of kids.get(key) ?? []) (d.i > c.i ? heap : next).push(d);
    }
    for (const d of next) heap.push(d);
  }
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
