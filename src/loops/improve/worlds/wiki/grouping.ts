import { folderOf } from "../../../../context/wiki/store.ts";
import { grouped, type WikiCopy } from "./copy.ts";
import type { Placed } from "./points.ts";

/** Which group each thing is in. What a group is called says nothing: only what is put together counts. */
export type Groups = ReadonlyMap<string, string>;

/**
 * Whether two directories put the same things together, over the things both have: the adjusted Rand index, 1 for the
 * same grouping, 0 for no more alike than chance would have it (below chance is 0 too). null with fewer than two things.
 */
export function agreement(a: Groups, b: Groups): number | null {
  const items = [...a.keys()].filter(k => b.has(k)), pairs = (n: number) => n * (n - 1) / 2;
  if (items.length < 2) return null;
  const together = (keyOf: (k: string) => string) => grouped(items, keyOf).reduce((sum, g) => sum + pairs(g.length), 0);
  const inA = together(k => a.get(k)!), inB = together(k => b.get(k)!), both = together(k => JSON.stringify([a.get(k), b.get(k)]));
  const chance = inA * inB / pairs(items.length), most = (inA + inB) / 2;
  // Both put everything in one group, or each thing in its own: the same grouping, and nothing to adjust by.
  return most === chance ? 1 : Math.max(0, (both - chance) / (most - chance));
}

/** How far several runs on the same input agree with one another: the mean over every two of them. */
export function stability(runs: readonly Groups[]): number | null {
  const each = runs.flatMap((a, i) => runs.slice(i + 1).map(b => agreement(a, b))).filter(x => x !== null);
  return each.length ? each.reduce((sum, x) => sum + x, 0) / each.length : null;
}

/** The things are the materials, each in the folder of the page that cites it most: two runs share no page, but they had the same materials. */
export function byMaterial({ pages }: WikiCopy): Groups {
  const cited = new Map<string, Map<string, number>>();
  for (const { slug, cites } of pages) for (const { source } of cites) {
    const at = cited.get(source) ?? new Map<string, number>();
    cited.set(source, at.set(slug, (at.get(slug) ?? 0) + 1));
  }
  // The most citations, then the first path, so that the same Wiki always gives the same groups.
  return new Map([...cited].map(([source, at]) => [source, folderOf([...at].sort(([a, n], [b, m]) => m - n || (a < b ? -1 : 1))[0][0])]));
}

/** The things are the points that were written, each in the folder of the first page it is in; to hold against another run, or against the groups a person gave. */
export const byPoint = (points: readonly Placed[]): Groups => new Map(points.filter(p => p.pages.length).map(p => [p.id, folderOf(p.pages[0])]));
export const givenGroups = (points: readonly { id: string; group?: string }[]): Groups => new Map(points.filter(p => p.group).map(p => [p.id, p.group!]));
