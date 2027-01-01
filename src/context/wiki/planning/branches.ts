import type { App } from "../../../core/app.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import { ROOT, type CatalogNode } from "../../sources/catalog.ts";
import { materialTree } from "../reader.ts";

type Progress = { total: number; opened: number; unread: number; changed: number; cited: number };
export type PlanningBranch = Progress & {
  under: string; title: string; hasChildren: boolean; samples: string[];
};
export type PlanningBranches = Progress & {
  sourceSpace: string; under?: string; branches: PlanningBranch[]; after?: string;
};
type Tree = Awaited<ReturnType<typeof materialTree>>;
type Readers = string | readonly string[];

const readerList = (who: Readers) => typeof who === "string" ? [who] : who;

function describe(tree: Tree, node: CatalogNode): PlanningBranch {
  const children = tree.children(node.key);
  const samples = new Set<string>();
  for (const child of children.sort(tree.largest)) {
    const name = tree.label(child);
    if (name && name !== "…") samples.add(name);
    if (samples.size === 3) break;
  }
  return {
    ...tree.stats(node.key), under: tree.handle(node.key), title: tree.label(node) || "未命名目录",
    hasChildren: children.some(tree.isFolder), samples: [...samples],
  };
}

/** Skip a chain of wrappers until a meaningful choice, keeping a terminal folder for flat libraries.
 * Counts include a directory's own original and loose documents, not just the branches on this page. */
export async function planningBranches(app: App, userId: Readers, wikiSpace: string, sourceSpace: string,
  q: { under?: string; after?: string; limit?: number } = {}): Promise<PlanningBranches> {
  const tree = await materialTree(app, readerList(userId), sourceSpace, wikiSpace);
  const key = tree.resolve(q.under);
  const rows = tree.branches(key);
  const version = sha256(JSON.stringify([wikiSpace, sourceSpace, key, rows.map(r => r.key)])).slice(0, 16);
  const offset = q.after ? Number(q.after.split(".")[1]) : 0;
  if (q.after && (!Number.isSafeInteger(offset) || offset < 1 || offset >= rows.length || q.after !== `${version}.${offset}`))
    throw new HttpError(409, "材料目录或查询条件已变，请去掉 after 重新列出");
  const limit = Math.max(1, Math.min(100, Math.trunc(q.limit ?? 30)));
  const branches = rows.slice(offset, offset + limit).map(node => describe(tree, node));
  const next = offset + branches.length;
  return {
    sourceSpace, ...(key !== ROOT && { under: q.under }), ...tree.stats(key), branches,
    ...(next < rows.length && { after: `${version}.${next}` }),
  };
}

/** A handle alone never grants access. Resolve a whole proposal against the same filtered tree. */
export async function planningBranchDetails(app: App, userId: Readers, wikiSpace: string, sourceSpace: string,
  handles: readonly string[]): Promise<Map<string, PlanningBranch>> {
  const wanted = new Set(handles), result = new Map<string, PlanningBranch>();
  if (!wanted.size) return result;
  const tree = await materialTree(app, readerList(userId), sourceSpace, wikiSpace);
  for (const k of tree.counts.keys()) {
    if (k === ROOT) continue;
    const node = tree.tree.nodes.get(k)!;
    if (!tree.isFolder(node)) continue;
    const handle = tree.handle(k);
    if (!wanted.delete(handle)) continue;
    result.set(handle, describe(tree, node));
    if (!wanted.size) break;
  }
  return result;
}

export async function planningBranchDetail(app: App, userId: Readers, wikiSpace: string, sourceSpace: string, under: string): Promise<PlanningBranch> {
  const branch = (await planningBranchDetails(app, userId, wikiSpace, sourceSpace, [under])).get(under);
  if (!branch) throw new HttpError(404, "找不到可读分支，请重新查看目录");
  return branch;
}
