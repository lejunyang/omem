import { splitPatch, type DiffEntry } from "../../../lib/patch.ts";

/** The code tour of a delegation or branch review, as GET /api/runs/:id/tour gives it (src/loops/coding/tour/format.ts). */
export type TourRange = { space: string; file: string; start?: number; end?: number; side?: "old" };
export type TourWhy = { source: "record" | "self" | "guess" | "none"; text: string; quote?: string; label?: string; ref?: string };
export type TourShape = { verdict: "needed" | "merge" | "remove" | "ask"; text: string };
export type TourSegment = TourRange & { what: string; why: TourWhy[]; shape?: TourShape; ask?: string[] };
export type TourStep = { id: string; title: string; about?: string; tags: string[]; segments: TourSegment[] };
export type TourSkim = TourRange & { reason: "moved" | "generated" | "binary" | "docs" | "tests" | "wiring"; note?: string; by: "host" | "agent" };
export type Tour = {
  runId: string; codeRunId: string; round: number; at: string; early: boolean;
  background: { problem: string; why: TourWhy[]; compare: { what: string; before: string; after: string }[]; watch: { text: string; step?: string }[]; missing: string[] };
  steps: TourStep[]; skim: TourSkim[]; missed: TourRange[]; lines: number; covered: number;
};
export type TourView = {
  mode: "off" | "manual" | "auto"; /** Written by itself past this size, or always when asked for with the work; `lines` and `files` once it was measured. */ auto: { minLines: number; minFiles: number; always: boolean; lines: number | null; files: number | null } | null;
  why: string | null; running: { id: string; status: string } | null; reviewing: boolean; stale: boolean;
  tour: Tour | null; patches: { space: string; patch: string }[]; branchReview: boolean; notes: TourNotes | null;
};
/** What this reader marked, asked and noted (src/loops/coding/tour/notes.ts). `key`: the piece it belongs to now, null once that code is gone. */
export type TourQuestion = { id: string; at: string; text: string; key: string | null; where: TourRange | null; kept: boolean; conversationId: string; answer: { state: "waiting" | "answered" | "failed"; text: string } };
export type TourItem = { id: string; kind: "fix" | "ask"; text: string; key: string | null; where: TourRange | null; sent: string | null };
/** What came of taking a piece back in a copy and running the repository's check (src/loops/coding/tour/trial.ts). `broken`: it fails either way. `old`: an earlier version of the code. */
export type TourTrial = { id: string; key: string; scope: "tests" | "full"; command: string; state: "waiting" | "passes" | "fails" | "broken" | "failed"; text: string; output: string | null; old: boolean };
export const TRY = { remove: "试着删掉", restore: "试着放回去", undo: "试着改回原样" };
export type TourNotes = { step: string | null; draft: string | null; conversationId: string | null; pieces: { step: string; index: number; key: string; read: boolean; trial: keyof typeof TRY | null }[]; questions: TourQuestion[]; trials: TourTrial[]; items: TourItem[] };
export type NotesChange =
  | { do: "step"; step: string } | { do: "read"; key: string; on: boolean } | { do: "add"; kind: TourItem["kind"]; text: string; key?: string }
  | { do: "edit"; id: string; text: string } | { do: "remove"; id: string } | { do: "keep"; id: string; on: boolean }
  | { do: "sent"; ids: string[]; run: string } | { do: "draft"; text: string };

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
const placed = (x: TourItem, name: (r: TourRange) => string) => (x.where ? `${name(x.where)}：` : "");
/** What the reader noted, as the request of the next round. Questions are answered there, not turned into changes. */
export function roundText(items: TourItem[], name: (r: TourRange) => string): string {
  const fixes = items.filter((x) => x.kind === "fix"), asks = items.filter((x) => x.kind === "ask");
  // The first line names the task this becomes.
  const brief = fixes.slice(0, 3).map((x) => x.text.replace(/\s+/g, " ").slice(0, 30)).join("；");
  return [
    fixes.length ? `读完代码导读后要改 ${fixes.length} 处（${brief}）：\n\n${fixes.map((x, i) => `[${i + 1}] ${placed(x, name)}${x.text}`).join("\n\n")}` : "",
    asks.length ? `下面几个问题在交结果的说明里逐条回答，不一定要改代码：\n\n${asks.map((x) => `- ${placed(x, name)}${x.text}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}
/** The same for a colleague's branch: comments to copy, one for each place. omem sends none of them. */
export const commentsText = (items: TourItem[], name: (r: TourRange) => string) =>
  items.map((x) => `${x.where ? `\`${name(x.where)}\`\n` : ""}${x.text}`).join("\n\n");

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
