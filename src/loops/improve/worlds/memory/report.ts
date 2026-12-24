import type { Line as ResultLine, Verdict } from "../results.ts";
import { ROUTES, type Brought, type RecallScore, type Route } from "./recall.ts";
import type { ReviewScore } from "./spoil.ts";
import { EXAM_KINDS, type ExamKind, type ExamScore } from "./timeline.ts";
import { OUTCOMES, type Outcome, type WriteScore } from "./writes.ts";

/** What one configuration did, once. What was not measured is left out. */
export type Measured = { recall?: RecallScore; write?: WriteScore; review?: ReviewScore; exam?: ExamScore; ms: number };
export type Figure = {
  key: string; label: string; group: string;
  /** A share of something, or an average number. */
  unit: "share" | "number";
  better: "more" | "less";
  /** Worked out by a program: the same every time, so any difference is one. */
  exact?: true;
  value: number;
  /** Out of how many it was worked out. */
  of: number;
};

const ROUTE: Record<Route, string> = { told: "随说明带上的", passive: "按消息带上的" };
const OUTCOME: Record<Outcome, string> = { linked: "更正了，版本连上", both: "新旧两条并存", apart: "撤了旧的另写，版本没连上", wrong: "改了但没改对", missed: "没动" };

/** Every figure there is an answer to, worked out from the sums. */
export function figures(m: Measured): Figure[] {
  const out: Figure[] = [];
  const add = (group: string, key: string, label: string, n: number, of: number, better: Figure["better"] = "more", unit: Figure["unit"] = "share") => { if (of) out.push({ group, key, label, unit, better, ...(group === "带入" && { exact: true as const }), value: n / of, of }); };
  if (m.recall) {
    const { wanted, asked, quiet } = m.recall, g = "带入";
    const route = (key: string, name: string, b: Brought) => {
      add(g, `${key}.brought`, `该带的带上了${name}`, b.right, wanted);
      add(g, `${key}.right`, `带上的里该带的${name}`, b.right, b.came);
      add(g, `${key}.idle`, `不该带时平均带了几条${name}`, b.idle.came, quiet, "less", "number");
      add(g, `${key}.idleCases`, `不该带却带了的题${name}`, b.idle.cases, quiet, "less");
      add(g, `${key}.chars`, `平均占多少字${name}`, b.chars + b.idle.chars, asked + quiet, "less", "number");
    };
    route("recall", "", m.recall.all);
    for (const r of ROUTES) route(`recall.${r}`, `（${ROUTE[r]}）`, m.recall[r]);
  }
  if (m.write) {
    const { must, written, kind, space, lines, corrected, known } = m.write, g = "写入";
    add(g, "write.must", "必须记的记下了", must.right, must.of);
    add(g, "write.right", "写下的里该写的", written.right, written.of);
    add(g, "write.banned", "写下的里不该记的", written.banned, written.of, "less");
    add(g, "write.extra", "写下的里没人列过的（要人看）", written.extra, written.of, "less");
    add(g, "write.again", "写下的里重复的", written.again, written.of, "less");
    add(g, "write.kind", "类型对", kind.right, kind.of);
    add(g, "write.space", "空间对", space.right, space.of);
    add(g, "write.lines", "出处的行撑得住", lines.right, lines.of);
    const all = OUTCOMES.reduce((n, o) => n + corrected[o], 0);
    for (const o of OUTCOMES) add("更正", `correct.${o}`, OUTCOME[o], corrected[o], all, o === "linked" ? "more" : "less");
    add("更正", "correct.disturbed", "没矛盾的被改了或撤了", known.disturbed, known.of, "less");
  }
  if (m.review) {
    const { keep, rewrite, retract, lost, said } = m.review, g = "复核", good = Object.values(said.good).reduce((a, b) => a + b, 0);
    add(g, "review.keep", "该留的留了", keep.right, keep.of);
    add(g, "review.rewrite", "该改的改对了", rewrite.right, rewrite.of);
    add(g, "review.retract", "该撤的撤了", retract.right, retract.of);
    add(g, "review.lost", "好的被撤没了", lost, good, "less");
  }
  if (m.exam) {
    const marks = Object.values(m.exam.kinds), sum = (k: "right" | "stale" | "unknown" | "wrong") => marks.reduce((n, x) => n + x[k], 0), g = "连起来考";
    const all = sum("right") + sum("stale") + sum("unknown") + sum("wrong");
    add(g, "exam.right", "答对", sum("right"), all);
    for (const [k, label] of Object.entries(EXAM_KINDS) as [ExamKind, string][]) { const x = m.exam.kinds[k]; if (x) add(g, `exam.${k}`, `答对：${label}`, x.right, x.right + x.stale + x.unknown + x.wrong); }
    add(g, "exam.stale", "答成了旧说法", sum("stale"), all, "less");
    add(g, "exam.wrong", "答错或编了", sum("wrong"), all, "less");
  }
  return out;
}

export type Spread = { mean: number; low: number; high: number; runs: number; of: number };
/** `told`: the difference is larger than what either configuration differs from itself; that is not known (null) when one of them ran only once. */
export type Compared = { setup: string; diff: number; spread: number | null; told: boolean };
export type Line = Omit<Figure, "value" | "of"> & { setups: (Spread | null)[]; compared: (Compared | null)[] };
export type Report = { at: string; setups: { name: string; runs: number; ms: number }[]; lines: Line[]; notes: string[] };

/** Several measurements of each configuration put side by side; the first one is what the others are compared with. */
export function summarize(at: string, setups: { name: string; runs: Measured[] }[], notes: string[] = []): Report {
  const measured = setups.map(s => s.runs.map(figures)), kinds = new Map(measured.flat(2).map(f => [f.key, f]));
  const lines = [...kinds.values()].map(({ value: _value, of: _of, ...f }): Line => {
    const spread = measured.map((runs): Spread | null => {
      const x = runs.flatMap(r => r.find(y => y.key === f.key) ?? []), values = x.map(y => y.value);
      return x.length ? { mean: values.reduce((a, b) => a + b, 0) / x.length, low: Math.min(...values), high: Math.max(...values), runs: x.length, of: x.reduce((n, y) => n + y.of, 0) } : null;
    });
    const base = spread[0];
    return { ...f, setups: spread, compared: spread.slice(1).map((s, i) => {
      if (!base || !s) return null;
      const diff = s.mean - base.mean, own = f.exact ? 0 : base.runs > 1 && s.runs > 1 ? Math.max(base.high - base.low, s.high - s.low) : null;
      return { setup: setups[i + 1].name, diff, spread: own, told: own !== null && Math.abs(diff) > own };
    }) };
  });
  // The order the figures are worked out in, whichever configuration had one first.
  const order = ["带入", "写入", "更正", "复核", "连起来考"];
  lines.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
  return { at, setups: setups.map(s => ({ name: s.name, runs: s.runs.length, ms: s.runs.reduce((n, r) => n + r.ms, 0) })), lines, notes };
}

const verdictOf = (l: Line, { diff, spread, told }: Compared): Verdict => spread === null ? "once" : told ? (diff > 0) === (l.better === "more") ? "better" : "worse" : diff ? "unclear" : "same";
/** The figures as every evaluation has them (results.ts). */
export const memoryLines = (r: Report): ResultLine[] => r.lines.map(l => ({
  key: l.key, label: l.label, group: l.group, unit: l.unit, better: l.better,
  setups: l.setups.map(s => s && { mean: s.mean, low: s.low, high: s.high, runs: s.runs }),
  compared: l.compared.map(c => c && { diff: c.diff, verdict: verdictOf(l, c) }),
}));

const show = (unit: Figure["unit"], x: number) => unit === "share" ? `${Math.round(x * 1000) / 10}%` : String(Math.round(x * 100) / 100);
const table = (head: string[], rows: string[][]) => [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map(r => `| ${r.join(" | ")} |`)].join("\n");

export function renderReport(r: Report): string {
  const cell = (l: Line, s: Spread | null) => !s ? "—" : `${show(l.unit, s.mean)}${s.high > s.low ? `（${show(l.unit, s.low)} 到 ${show(l.unit, s.high)}）` : ""}`;
  const verdict = (l: Line, c: Compared | null) => !c ? "—"
    : c.spread === null ? "没分出来（只跑了一次）"
    : !c.told ? c.diff ? `没分出来（差 ${show(l.unit, Math.abs(c.diff))}，波动 ${show(l.unit, c.spread)}）` : "一样"
    : `${(c.diff > 0) === (l.better === "more") ? "更好" : "更差"}（${c.diff > 0 ? "+" : "−"}${show(l.unit, Math.abs(c.diff))}）`;
  const [base, ...others] = r.setups;
  return [
    "# 记忆评测",
    `${r.at.slice(0, 16).replace("T", " ")} UTC。${r.setups.map(s => `“${s.name}”跑了 ${s.runs} 次，共 ${Math.round(s.ms / 60_000)} 分钟`).join("；")}。`,
    r.notes.length ? r.notes.map(n => `- ${n}`).join("\n") : "",
    others.length ? `括号里是几次之间的最低和最高。差距不超过任何一套自己的波动，就写“没分出来”。都和“${base.name}”比。` : "括号里是几次之间的最低和最高。",
    ...[...new Set(r.lines.map(l => l.group))].map(g => `## ${g}\n\n${table(["看什么", "按多少个算", ...r.setups.map(s => s.name), ...others.map(s => `${s.name} 比 ${base.name}`)],
      r.lines.filter(l => l.group === g).map(l => [l.label, String(Math.round(l.setups.find(Boolean)!.of / l.setups.find(Boolean)!.runs)), ...l.setups.map(s => cell(l, s)), ...l.compared.map(c => verdict(l, c))]))}`),
  ].filter(Boolean).join("\n\n") + "\n";
}
