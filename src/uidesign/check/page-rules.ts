import type { Finding, Probe, Spec } from "../types.ts";

/**
 * The page check (docs/v2/ui-design.md §8.3): the hard rules of a spec over a page, or a Figma frame,
 * read as a tree with its computed styles (`Probe`). A pure function: the same code for a probe from
 * the browser extension, from the host's headless browser and from Figma's node tree.
 *
 * Not written yet: this is the entry the tools, the prototype's versions and the review item call.
 */
export type PageCheckOptions = {
  /** Only these rules (default: every rule the spec has on). */
  rules?: string[];
  /** At most this many findings per rule (the rest are counted in `more`). */
  perRule?: number;
};
export type PageCheckResult = { findings: Finding[]; more: Record<string, number>; nodes: number };

export function checkProbe(_probe: Probe, _spec: Spec, _opts: PageCheckOptions = {}): PageCheckResult {
  return { findings: [], more: {}, nodes: 0 };
}
