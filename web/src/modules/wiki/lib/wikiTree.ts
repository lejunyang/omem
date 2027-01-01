/** The Wiki folder tree as the navigation shows it (src/context/wiki/store.ts buildNav makes the nodes). */
export type NavNode = {
  slug?: string; title: string; folder?: string; count?: number; stale?: number; keywords?: string; children: NavNode[];
  /** 目录对应的栏目、放在它下面的几类记录。`opens`：点开是这一栏自己的一页。`keep`：还没有页面也留着。 */
  section?: string; records?: { folder: string; title?: string }[]; opens?: true; keep?: true;
};
export type NavRow = { key: string; depth: number; node: NavNode; open: boolean; isFolder: boolean };

/** 一栏自己那一页的路径。 */
export const sectionPath = (id: string) => `~sections/${id}`;
export const sectionOf = (slug: string) => /^~sections\/([a-z0-9-]+)$/.exec(slug)?.[1];
/** 点名字打开的是什么：写了字段或现查内容的栏目打开它自己那一页，别的打开页面。 */
export const navTarget = (n: NavNode) => (n.opens && n.section ? sectionPath(n.section) : n.slug);

/** Folder paths above a page: `a/b/c` → `a`, `a/b`. */
export function ancestors(slug: string): string[] {
  const parts = slug.split("/");
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

/** 记录地址不随栏目移动。显示时沿提纲找到它的实际父目录。 */
export function navAncestors(nodes: NavNode[], current: string): string[] {
  const route = ancestors(current);
  if (!current.startsWith("~")) return route;
  const section = sectionOf(current);
  if (section) {
    const above = (list: NavNode[]): string[] | undefined => {
      for (const n of list) {
        if (n.section === section) return [];
        const rest = above(n.children);
        if (rest) return [n.folder!, ...rest];
      }
    };
    return above(nodes) ?? [];
  }
  const root = current.split("/")[0];
  function find(list: NavNode[]): string[] | undefined {
    for (const node of list) {
      if (!node.folder) continue;
      if (node.folder === root) return [];
      if (node.folder.startsWith("~")) continue;
      const nested = find(node.children);
      if (nested) return [node.folder, ...nested];
    }
  }
  return [...find(nodes) ?? [], ...route];
}

/** 按提纲指定的位置插入记录，同一条只出现一次。没有对应的可见栏目时保留在顶层。 */
export function withRecordFolders(nodes: NavNode[], records: NavNode[]): NavNode[] {
  const available = new Map(records.map(n => [n.folder!, n]));
  const present = (node: NavNode) => !!node.slug || !!node.keep || !!node.children.length;
  function place(node: NavNode): NavNode {
    if (!node.folder) return node;
    const shown: NavNode[] = [];
    for (const { folder, title } of node.records ?? []) {
      const r = available.get(folder);
      if (!r) continue;
      shown.push(title ? { ...r, title } : r);
      available.delete(folder);
    }
    let extra = shown.reduce((n, row) => n + (row.count ?? 0), 0);
    const children = node.children.map(child => {
      const r = place(child);
      extra += (r.count ?? 0) - (child.count ?? 0);
      return r;
    });
    return { ...node, count: (node.count ?? 0) + extra, children: [...shown, ...children.filter(present)] };
  }
  return [...nodes.map(place).filter(present), ...available.values()];
}

/** 小型目录没有提纲时展开顶层。有提纲的空间先展示完整的栏目顺序。 */
export function defaultOpen(nodes: NavNode[], current: string, total: number): Set<string> {
  const out = new Set(navAncestors(nodes, current));
  if (total <= 60 && !nodes.some(n => n.section)) for (const n of nodes) if (n.folder && !n.folder.startsWith("~")) out.add(n.folder);
  return out;
}

/**
 * The visible rows, depth first. A folder shows its children when it is open; while filtering,
 * only what matches (and the folders on the way to it) is listed and every folder shows its matches.
 */
export function flattenNav(nodes: NavNode[], open: Set<string>, filter = ""): NavRow[] {
  const f = filter.trim().toLowerCase();
  const matches = (n: NavNode) => n.title.toLowerCase().includes(f) || (n.slug ?? "").toLowerCase().includes(f) ||
    (n.folder ?? "").toLowerCase().includes(f) || !!n.keywords?.includes(f);
  // Whether the node or anything below it matches; a folder that matches itself keeps all its pages.
  const keep = new Map<NavNode, boolean>();
  const mark = (n: NavNode): boolean => {
    const below = n.children.map(mark).some(Boolean);
    const k = !f || matches(n) || below;
    keep.set(n, k);
    return k;
  };
  nodes.forEach(mark);
  const rows: NavRow[] = [];
  const walk = (list: NavNode[], depth: number, parentMatches: boolean) => {
    for (const n of list) {
      if (!keep.get(n) && !parentMatches) continue;
      const isFolder = n.folder !== undefined;
      const self = !f || matches(n);
      const isOpen = isFolder && (f ? true : open.has(n.folder!));
      rows.push({ key: isFolder ? `d:${n.folder}` : `p:${n.slug}`, depth, node: n, open: isOpen, isFolder });
      if (isOpen) walk(n.children, depth + 1, parentMatches || (!!f && self && isFolder));
    }
  };
  walk(nodes, 0, false);
  return rows;
}
