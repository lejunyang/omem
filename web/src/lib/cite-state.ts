/**
 * What the citation drawer says about a citation opened from a material (docs/v2/context/cite-anchors.md §5),
 * from the `cite` that `GET /api/sources/:id?holder=…` returns (src/context/sources/links/cite-anchors.ts `citeView`).
 */
export type CiteState = "same" | "moved" | "changed" | "gone";
export type CiteView = {
  holder: string;
  /** current: a Wiki page, a memory, a profile fact (re-checked when the passage changes); record: a design's version, a review finding, a chat's finding. */
  class: "current" | "record" | null;
  state: CiteState;
  /** The lines the material names. */
  lines: [number, number];
  /** Where the passage is now (same / moved), else null. */
  current: [number | null, number | null] | null;
  /** `git:<提交>:<路径>` for code read from a commit. */
  version: string | null;
  /** The passage as cited (kept text, or the file at that commit); null when it cannot be had. */
  snapshot: string | null;
  truncated: boolean;
  /** The passage's beginning, as cited. */
  quote: string;
  checkedAt?: string;
};

const range = (a: number, b: number) => (a === b ? `L${a}` : `L${a}–${b}`);

/** The commit a `git:` version names, short. */
export function citeCommit(version: string | null | undefined): string | null {
  const m = /^git:([0-9a-f]{7,64}):/.exec(version ?? "");
  return m ? m[1].slice(0, 10) : null;
}

/** The status line at the top of the drawer, or null when the passage is where it was. */
export function citeNotice(c: CiteView): { tone: "info" | "warn" | "danger"; text: string } | null {
  if (c.state === "moved" && c.current?.[0] && c.current[1]) return { tone: "info", text: `位置已更新：原 ${range(c.lines[0], c.lines[1])}，现 ${range(c.current[0], c.current[1])}` };
  if (c.state === "changed") return c.class === "record" ? { tone: "warn", text: "材料已改" } : { tone: "warn", text: "材料已改，等复查" };
  if (c.state === "gone") return { tone: "danger", text: "材料已删" };
  return null;
}

/** The lines to set off and read around: where the passage is now when it moved, else the lines cited. */
export function citeSpan(c: CiteView | null | undefined, from?: number, to?: number): { from?: number; to?: number } {
  if (c?.state === "moved" && c.current?.[0] && c.current[1]) return { from: c.current[0], to: c.current[1] };
  return { from, to: to ?? from };
}

/** Per material, how many of its citations moved, changed or are gone (`GET /api/cite-anchors/summary`, lib/cite-marks.ts). */
export type CiteCounts = { moved: number; changed: number; gone: number };

/** The mark's tooltip, or null when nothing a reader should look at (only moved citations are followed silently). */
export function citeMarkTitle(c: CiteCounts | null | undefined): string | null {
  if (!c || c.changed + c.gone === 0) return null;
  const parts = [c.changed ? `${c.changed} 处材料已改` : "", c.gone ? `${c.gone} 处材料已删` : "", c.moved ? `${c.moved} 处只是挪了位置` : ""].filter(Boolean);
  return `引用的材料变了：${parts.join("，")}`;
}

/** One of a material's citations that is not where it was (`GET /api/cite-anchors?holder=`, src/context/sources/links/cite-anchors.ts `holderCiteList`). */
export type CiteListed = {
  sourceId: string;
  /** Null when the source is gone. */
  title: string | null;
  uri: string | null;
  lines: [number, number];
  /** Where a moved passage is now. */
  current: [number, number] | null;
  state: Exclude<CiteState, "same">;
  /** The passage as cited can be shown. */
  kept: boolean;
};

/** A row of the mark's popover: the source's name and what became of the lines cited. */
export function citeRow(c: CiteListed): { name: string; lines: string; tone: "info" | "warn" | "danger" } {
  const name = c.title || c.uri?.split(/[\/]/).pop() || c.sourceId;
  const cited = range(c.lines[0], c.lines[1]);
  if (c.state === "moved" && c.current) return { name, lines: `${cited} → ${range(c.current[0], c.current[1])}`, tone: "info" };
  if (c.state === "changed") return { name, lines: `${cited} · 材料已改`, tone: "warn" };
  return { name, lines: `${cited} · 材料已删`, tone: "danger" };
}

/** The popover's order: what a reader should look at (changed, gone) before what only moved. */
export const citeRowOrder = (list: CiteListed[]) => [...list].sort((a, b) => Number(a.state === "moved") - Number(b.state === "moved"));
