/**
 * The code tour (导读) as `GET /api/runs/:id/tour` gives it (src/loops/coding/tour/format.ts, notes.ts), and
 * the words the editor shows it in: the same as on the web page (web/src/modules/coding/lib/tour.ts).
 * Nothing here needs VS Code.
 */
export type Range = { space: string; file: string; start?: number; end?: number; side?: "old" };
export type Why = { source: "record" | "self" | "guess" | "none"; text: string; quote?: string; label?: string };
export type Shape = { verdict: "needed" | "merge" | "remove" | "ask"; text: string };
export type Segment = Range & { what: string; why: Why[]; shape?: Shape; ask?: string[] };
export type Step = { id: string; title: string; about?: string; tags: string[]; segments: Segment[] };
export type Skim = Range & { reason: "moved" | "generated" | "binary" | "docs" | "tests" | "wiring"; note?: string };
export type Background = { problem: string; why: Why[]; compare: { what: string; before: string; after: string }[]; watch: { text: string }[]; missing: string[] };
export type Tour = { runId: string; at: string; early: boolean; background: Background; steps: Step[]; skim: Skim[]; missed: Range[] };
export type Piece = { step: string; index: number; key: string; read: boolean };
export type Question = { id: string; text: string; key: string | null; kept: boolean; conversationId: string; answer: { state: "waiting" | "answered" | "failed"; text: string } };
export type Note = { id: string; kind: "fix" | "ask"; text: string; key: string | null; where: Range | null; sent: string | null };
/** What came of taking a piece back in a copy and running the repository's check there. */
export type Trial = { id: string; key: string; command: string; state: "waiting" | "passes" | "fails" | "broken" | "failed"; text: string; output: string | null; old: boolean };
/** What this reader marked, asked and noted; the web page reads and writes the same. */
export type Notes = { step: string | null; conversationId: string | null; pieces: Piece[]; questions: Question[]; items: Note[]; trials?: Trial[] };
export type Change = { do: "step"; step: string } | { do: "read"; key: string; on: boolean } | { do: "add"; kind: Note["kind"]; text: string; key?: string } | { do: "remove"; id: string } | { do: "keep"; id: string; on: boolean } | { do: "sent"; ids: string[]; run: string };
export type TourPatch = { space: string; patch: string; from?: string; to?: string; at?: string };
export type TourView = {
  mode: "off" | "manual" | "auto"; why: string | null; running: { id: string; status: string } | null; reviewing: boolean; stale: boolean;
  branchReview: boolean; tour: Tour | null; patches: TourPatch[]; notes: Notes | null;
};

export const WHY: Record<Why["source"], string> = { record: "有记录", self: "编码者自述", guess: "推测", none: "没有记录" };
const SHAPE: Record<Shape["verdict"], string> = { needed: "必要", merge: "可以合并", remove: "可以删", ask: "值得问一句" };
export const SKIM: Record<Skim["reason"], string> = { moved: "原样搬动", generated: "生成的", binary: "没有文字", docs: "文档", tests: "测试", wiring: "照规矩接线" };

const lines = (r: Range) => (r.start ? `${r.start}${r.end && r.end !== r.start ? `–${r.end}` : ""}` : "");
export const rangeName = (r: Range, multi = false) => `${multi ? `${r.space}/` : ""}${r.file}${r.start ? `:${lines(r)}` : ""}`;
/** The file's own name and the lines, for a narrow row. */
export const shortName = (r: Range) => `${r.file.split("/").pop()}${r.start ? `:${lines(r)}` : ""}${r.side ? "（删掉的）" : ""}`;

/** Quoted words keep their lines; a fence or heading in them stays words. */
const quoted = (w: Why) => (w.quote ? `\n\n${w.quote.split("\n").map((l) => `> ${l.replace(/^(\s*)([#`>~|-])/, "$1\\$2")}`).join("\n")}${w.label ? `\n>\n> 出自 ${w.label}` : ""}` : "");
const whyText = (w: Why) => `**${WHY[w.source]}** ${w.text}${quoted(w)}`;
/** What a piece of code does and why, and who said so. */
export const explain = (s: Segment) => [s.what, ...s.why.map(whyText), s.shape ? `**写法：${SHAPE[s.shape.verdict]}** ${s.shape.text}` : ""].filter(Boolean).join("\n\n");
export const backgroundText = (b: Background) => [
  `**要解决什么**\n\n${b.problem}`, ...b.why.map(whyText),
  b.compare.length ? `**改动前后**\n\n${b.compare.map((c) => `- ${c.what}：以前${c.before}；现在${c.after}`).join("\n")}` : "",
  b.watch.length ? `**先看这几处**\n\n${b.watch.map((w) => `- ${w.text}`).join("\n")}` : "",
  b.missing.length ? `**要求了，代码里没有**\n\n${b.missing.map((m) => `- ${m}`).join("\n")}` : "",
].filter(Boolean).join("\n\n");

/** A longer fence than any in the output, so that stays words. */
export const trialText = (t: Trial) => `${t.text}${t.old ? "试的是更早一版代码。" : ""}${t.output ? `\n\n\`\`\`\`\`\`text\n${t.output.slice(-2500).replace(/`{6,}/g, "`````")}\n\`\`\`\`\`\`` : ""}`;

/** What the reader noted, as the request of the next round. Questions are answered there, not turned into changes. */
export function roundText(items: Note[], multi: boolean): string {
  const at = (x: Note) => (x.where ? `${rangeName(x.where, multi)}：` : "");
  const fixes = items.filter((x) => x.kind === "fix"), asks = items.filter((x) => x.kind === "ask");
  // The first line names the task this becomes.
  const brief = fixes.slice(0, 3).map((x) => x.text.replace(/\s+/g, " ").slice(0, 30)).join("；");
  return [
    fixes.length ? `读完代码导读后要改 ${fixes.length} 处（${brief}）：\n\n${fixes.map((x, i) => `[${i + 1}] ${at(x)}${x.text}`).join("\n\n")}` : "",
    asks.length ? `下面几个问题在交结果的说明里逐条回答，不一定要改代码：\n\n${asks.map((x) => `- ${at(x)}${x.text}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

/** The line of the new file that now stands where a line of the old one was: what was taken out is shown beside it. */
export function newLine(section: string, old: number): number {
  let o = 0, n = 0, shift = 0;
  for (const l of section.split("\n")) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (m) {
      o = Number(m[1]) + (m[2] === "0" ? 1 : 0);
      n = Number(m[3]) + (m[4] === "0" ? 1 : 0);
      if (o > old) break;
      continue;
    }
    if (!o || !/^[ +-]/.test(l)) continue;
    if (l[0] !== "+" && o === old) return n;
    if (l[0] !== "+") o++;
    if (l[0] !== "-") n++;
    shift = n - o;
  }
  return Math.max(1, old + shift);
}
