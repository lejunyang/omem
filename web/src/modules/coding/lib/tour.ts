import { splitPatch, type DiffEntry } from "../../../lib/patch.ts";

/** The code tour of a delegation or branch review, as GET /api/runs/:id/tour gives it (src/loops/coding/tour/format.ts). */
export type TourRange = { space: string; file: string; start?: number; end?: number; side?: "old" };
export type TourWhy = { source: "record" | "self" | "guess" | "none"; text: string; quote?: string; label?: string; ref?: string };
export type TourShape = { verdict: "needed" | "merge" | "remove" | "ask"; text: string };
export type TourSegment = TourRange & { what: string; why: TourWhy[]; shape?: TourShape };
export type TourStep = { id: string; title: string; about?: string; tags: string[]; segments: TourSegment[] };
export type TourSkim = TourRange & { reason: "moved" | "generated" | "binary" | "docs" | "tests" | "wiring"; note?: string; by: "host" | "agent" };
export type Tour = {
  runId: string; codeRunId: string; round: number; at: string; early: boolean;
  background: { problem: string; why: TourWhy[]; compare: { what: string; before: string; after: string }[]; watch: { text: string; step?: string }[]; missing: string[] };
  steps: TourStep[]; skim: TourSkim[]; missed: TourRange[]; lines: number; covered: number;
};
export type TourView = {
  mode: "off" | "manual"; why: string | null; running: { id: string; status: string } | null; reviewing: boolean; stale: boolean;
  tour: Tour | null; patches: { space: string; patch: string }[];
};

/** Where a reason comes from, told apart by words as well as colour. */
export const WHY: Record<TourWhy["source"], { text: string; cls: string; title: string }> = {
  record: { text: "有记录", cls: "ok", title: "需求、方案、提交说明、注释或测试里有原话" },
  self: { text: "编码者自述", cls: "accent", title: "编码 Agent 做这一项时自己写的，不是别人提的要求" },
  guess: { text: "推测", cls: "warn", title: "从代码看出来的，没有找到原话" },
  none: { text: "没有记录", cls: "danger", title: "行为变了，但哪里都没说为什么" },
};
export const SHAPE: Record<TourShape["verdict"], { text: string; cls: string }> = {
  needed: { text: "必要", cls: "ok" }, merge: { text: "可以合并", cls: "warn" }, remove: { text: "可以删", cls: "warn" }, ask: { text: "值得问一句", cls: "danger" },
};
export const SKIM: Record<TourSkim["reason"], string> = { moved: "原样搬动", generated: "生成的", binary: "没有文字", docs: "文档", tests: "测试", wiring: "照规矩接线" };

export const rangeName = (r: TourRange) => `${r.file}${r.start ? `:${r.start}${r.end && r.end !== r.start ? `–${r.end}` : ""}` : ""}`;
export const filesOf = (patches: TourView["patches"]) => new Map(patches.flatMap((p) => splitPatch(p.patch).map((f) => [`${p.space}:${f.name}`, f] as const)));

/**
 * A file's patch cut down to one range with a few lines around it, as a patch of its own. A line
 * taken out sits where it was: before the next line that stayed.
 */
export function slicePatch(f: DiffEntry, r: TourRange, around = 3): string[] {
  if (!r.start) return f.lines;
  const end = r.end ?? r.start, old = r.side === "old";
  const first = f.lines.findIndex((l) => l.startsWith("@@ "));
  if (first < 0) return f.lines;
  const out = f.lines.slice(0, first);
  let o = 0, n = 0;
  let hunk: { o: number; n: number; rows: string[] } | null = null;
  const close = () => {
    if (hunk) {
      const count = (sign: string) => hunk!.rows.filter((l) => l[0] !== sign && l[0] !== "\\").length;
      out.push(`@@ -${hunk.o},${count("+")} +${hunk.n},${count("-")} @@`, ...hunk.rows);
    }
    hunk = null;
  };
  for (const l of f.lines.slice(first)) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (m) {
      close();
      o = Number(m[1]) + (m[2] === "0" ? 1 : 0);
      n = Number(m[3]) + (m[4] === "0" ? 1 : 0);
      continue;
    }
    if (l === "") continue;
    const at = old ? o : n;
    // Unchanged lines only at the edges; code taken out right after the range belongs to it.
    const near = l[0] === "+" || l[0] === "-" ? at >= r.start && at <= end + (l[0] === "-" && !old ? 1 : 0) : at >= r.start - around && at <= end + around;
    if (near) (hunk ??= { o, n, rows: [] }).rows.push(l);
    else close();
    if (l[0] !== "+" && l[0] !== "\\") o++;
    if (l[0] !== "-" && l[0] !== "\\") n++;
  }
  close();
  return out;
}
